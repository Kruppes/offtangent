/**
 * Review R2, blocker 4: an OpenAI Responses / Codex SSE `error` or
 * `response.failed` event with `code: content_filter` must end as
 * `safety_refusal`, through the REAL pi-ai adapters and Offtangent's stream
 * wrapper (buildStreamFn), without editing node_modules.
 * Based on the reviewer probe r2/adapter.probe.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { stream as responsesStream } from '@earendil-works/pi-ai/api/openai-responses'
import { stream as codexStream } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { buildStreamFn } from './provider-config.js'
import { errorTextClass } from './log-safe-error.js'
import { isContentFilterSseEvent, SseEventReader } from './safety-filter-signal.js'

const baseModel = {
  name: 'local fixture', reasoning: false, input: ['text'], contextWindow: 10000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
const responsesModel = { ...baseModel, id: 'gpt-5', provider: 'openai', api: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1' }
const codexModel = { ...baseModel, id: 'gpt-5', provider: 'openai-codex', api: 'openai-codex-responses', baseUrl: 'http://127.0.0.1:1/backend-api' }

function fakeCodexJwt(): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  return `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-fixture' } })}.sig`
}

function sse(type: string, event: object): Response {
  return new Response(`event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const refusalCases = [
  ['error', { code: 'content_filter', message: 'Fixture request declined' }],
  ['response.failed', { response: { status: 'failed', error: { code: 'content_filter', message: 'Fixture request declined' } } }],
] as const

// A non-filter failure whose message QUOTES a refusal sentence stays what it is.
const counterCases = [
  ['error', { code: 'server_error', message: 'quoted example: "The model refused to complete the request"' }],
  ['response.failed', { response: { status: 'failed', error: { code: 'server_error', message: 'quoted "Cyber safeguards flagged this message"' } } }],
] as const

async function run(api: 'responses' | 'codex', type: string, event: object) {
  let requests = 0
  const customFetch = async () => { requests++; return sse(type, event) }
  const impl = (api === 'responses' ? responsesStream : codexStream) as never
  const streamFn = buildStreamFn({ textVerbosity: undefined, transport: 'sse' } as never, impl)
  const model = api === 'responses' ? responsesModel : codexModel
  const apiKey = api === 'responses' ? 'local-fixture' : fakeCodexJwt()
  const message = await streamFn(model as never, { messages: [{ role: 'user', content: 'Synthetic local test', timestamp: 0 }] } as never,
    { apiKey, maxRetries: 0, fetch: customFetch, transport: 'sse' } as never).result()
  return { requests, message, cls: errorTextClass(message.errorMessage, message.rawStopReason) }
}

describe('SSE content_filter code reaches safety_refusal (review R2, blocker 4)', () => {
  for (const api of ['responses', 'codex'] as const) {
    for (const [type, event] of refusalCases) {
      it(`${api}: ${type} with code content_filter -> safety_refusal`, async () => {
        const { requests, message, cls } = await run(api, type, event)
        expect(requests).toBe(1)
        expect(message.stopReason).toBe('error')
        expect(message.rawStopReason).toBe('content_filter')
        expect(cls).toBe('safety_refusal')
      })
    }
    for (const [type, event] of counterCases) {
      it(`${api}: ${type} with another code quoting a refusal is not a refusal`, async () => {
        const { message, cls } = await run(api, type, event)
        expect(message.stopReason).toBe('error')
        expect(message.rawStopReason).not.toBe('content_filter')
        expect(cls).not.toBe('safety_refusal')
      })
    }
  }
})

describe('SseEventReader: complete SSE events (review R3, blocker 2)', () => {
  function read(chunks: string[]) {
    const events: Array<[string, string]> = []
    const reader = new SseEventReader((name, data) => { events.push([name, data]) })
    for (const c of chunks) reader.push(c)
    reader.end()
    return events
  }
  it('joins several data lines of one event with a newline and keeps the event name', () => {
    expect(read(['event: error\ndata: {"a":1,\ndata: "b":2}\n\n'])).toEqual([['error', '{"a":1,\n"b":2}']])
  })
  it('survives chunk boundaries inside a line, inside the field name and between CR and LF', () => {
    const text = 'event: error\r\ndata: {"code":"content_filter"}\r\n\r\n'
    const all = [...Array(text.length).keys()].map(i => read([text.slice(0, i), text.slice(i)]))
    for (const events of all) expect(events).toEqual([['error', '{"code":"content_filter"}']])
    expect(read(text.split(''))).toEqual([['error', '{"code":"content_filter"}']])
  })
  it('ignores comments, resets the name per event and drops an unterminated last event', () => {
    expect(read([': ping\n\nevent: a\ndata: 1\n\ndata: 2\n\ndata: 3'])).toEqual([['a', '1'], ['', '2']])
  })
  it('review R4, blocker 2: a comment or unknown field over the buffer bound is skipped, not an overflow', () => {
    const data = 'data: {"type":"error","code":"content_filter"}\n\n'
    const comment = `:${'c'.repeat(1_050_000)}\n`
    expect(read([`event: error\n${comment}${data}`])).toEqual([['error', '{"type":"error","code":"content_filter"}']])
    // The comment spread over many chunks, the first chunk ending right after the colon.
    const chunks = ['event: error\n:', ...Array.from({ length: 105 }, () => 'c'.repeat(10_000)), `\n${data}`]
    expect(read(chunks)).toEqual([['error', '{"type":"error","code":"content_filter"}']])
    // An unknown field (also split inside its name) and id/retry lines are dropped the same way.
    expect(read(['event: error\nx-p', `ad: ${'c'.repeat(1_050_000)}\nid: 1\nretry: 5\n${data}`])).toEqual([['error', '{"type":"error","code":"content_filter"}']])
    // Counter-check: oversized data still discards its own event, the next one is read.
    expect(read([`event: error\ndata: ${'d'.repeat(1_050_000)}\n\n${data}`])).toEqual([['', '{"type":"error","code":"content_filter"}']])
  })
  it('a named error event without JSON type and a multi-line event are content-filter events', () => {
    expect(isContentFilterSseEvent('error', '{"code":"content_filter","message":"x"}')).toBe(true)
    expect(isContentFilterSseEvent('error', '{"type":"error",\n"code":"content_filter"}')).toBe(true)
    expect(isContentFilterSseEvent('response.failed', '{"response":{"error":{"code":"content_filter"}}}')).toBe(true)
    expect(isContentFilterSseEvent('error', '{"code":"server_error","message":"quoted content_filter"}')).toBe(false)
    expect(isContentFilterSseEvent('', '{"code":"content_filter"}')).toBe(false)
    expect(isContentFilterSseEvent('message', '{"type":"response.output_text.delta","delta":"content_filter"}')).toBe(false)
  })
})
