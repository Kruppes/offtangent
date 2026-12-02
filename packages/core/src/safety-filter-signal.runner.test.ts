/**
 * Review R3, blocker 2: complete SSE events through the REAL Responses
 * adapter, the runtime and the TurnRunner. A named `event: error` whose JSON
 * has no `type`, and an event whose JSON is split over several `data:` lines
 * (WHATWG SSE: joined with "\n"), both delivered with a chunk boundary in the
 * middle of a line, must end as one `cause: refusal` turn error without a
 * retry action, one provider request, no auth recovery, no retry, and no
 * provider text in history or logs.
 * Ported from the reviewer probe r3/responses-runner.probe.test.ts.
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'
import { createAgentRuntime } from './agent-runtime.js'
import type { ResponseChunk } from './agent-runtime-types.js'
import { initDatabase } from './database.js'
import { TurnRunner } from './turn-runner.js'

type Body = Record<string, unknown> & { messages: Array<{ role: string; content: unknown }> }
type Call = { id: string; name: string; args: Record<string, unknown> }

let tmpDir: string
let previous: Record<string, string | undefined> = {}
let server: http.Server
let origin: string
let received: Body[] = []
let script: Array<(res: http.ServerResponse) => void> = []
let onToolRun: (() => Promise<void>) | null = null

function sse(res: http.ServerResponse, opts: { calls?: Call[]; text?: string }) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const frame = (delta: Record<string, unknown>, finish: string | null) => `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', created: 1, model: 'local-test', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  if (opts.calls) {
    res.write(frame({
      role: 'assistant',
      content: null,
      tool_calls: opts.calls.map((c, index) => ({ index, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    }, null))
    res.write(frame({}, 'tool_calls'))
  } else {
    res.write(frame({ role: 'assistant', content: opts.text ?? 'ok' }, null))
    res.write(frame({}, 'stop'))
  }
  res.end('data: [DONE]\n\n')
}

function shellTool(): AgentTool {
  return {
    name: 'shell', label: 'Synthetic shell', description: 'Synthetic shell (test only).',
    parameters: Type.Object({ command: Type.Optional(Type.String()) }),
    execute: async () => {
      if (onToolRun) await onToolRun()
      return { content: [{ type: 'text' as const, text: 'shell ran' }], details: {} }
    },
  }
}

beforeEach(async () => {
  onToolRun = null
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sse-refusal-runner-'))
  fs.mkdirSync(path.join(tmpDir, 'config'), { recursive: true })
  previous = { DATA_DIR: process.env.DATA_DIR, WORKSPACE_DIR: process.env.WORKSPACE_DIR }
  process.env.DATA_DIR = tmpDir
  process.env.WORKSPACE_DIR = path.join(tmpDir, 'workspace')
  received = []
  script = []
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => { raw += c.toString('utf8') })
    req.on('end', () => {
      try { received.push(JSON.parse(raw) as Body) } catch { received.push({ messages: [] }) }
      const next = script.shift()
      if (next) next(res)
      else sse(res, { text: 'continued' })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

const model = () => ({
  id: 'local-test', name: 'Local test', api: 'openai-completions' as const, provider: 'openai',
  baseUrl: `${origin}/v1`, reasoning: false, input: ['text' as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 8192,
})

async function collect(stream: AsyncIterable<ResponseChunk>): Promise<ResponseChunk[]> {
  const out: ResponseChunk[] = []
  for await (const c of stream) out.push(c)
  return out
}

function setup(api: 'openai-responses' | 'openai-completions' = 'openai-responses') {
  const db = initDatabase(':memory:')
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'u1', 'h', 'admin')").run()
  db.prepare("INSERT INTO sessions (id, user_id, agent_id) VALUES ('s-steer', 1, 'main')").run()
  const runtime = createAgentRuntime({
    model: { ...model(), api }, apiKey: 'test-key', db, tools: [shellTool()], memoryDir: path.join(tmpDir, 'memory'),
    agentId: 'main', getCurrentToolUserId: () => 1,
  })
  runtime.refreshSystemPrompt('web', undefined, 'main', 's-steer')
  return { db, runtime }
}


const MARK = 'PRIVATE_DIAGNOSTIC_R3'
/** Writes the frame in two chunks, split in the middle of a line. */
function writeFrames(res: http.ServerResponse, frame: string, at = Math.floor(frame.length / 2)) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(frame.slice(0, at))
  setTimeout(() => res.end(frame.slice(at)), 10)
}
function asFrame(type: string, fields: object) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}
const named = JSON.stringify({ code: 'content_filter', message: MARK })
const multiline = `event: error\ndata: {"type":"error",\ndata: "code":"content_filter","message":"${MARK}"}\n\n`
const cases: Array<[string, string, number?]> = [
  ['error', asFrame('error', { code: 'content_filter', message: MARK })],
  ['response.failed', asFrame('response.failed', { response: { status: 'failed', error: { code: 'content_filter', message: MARK } } })],
  ['SDK named event without JSON type', `event: error\ndata: ${named}\n\n`],
  ['multiline SSE data', multiline],
  ['named event, CRLF line ends split between CR and LF', `event: error\r\ndata: ${named}\r\n\r\n`, `event: error\r\ndata: ${named}\r`.length],
  ['multiline data split inside the field name', multiline, multiline.indexOf('data: "code"') + 2],
  // Review R4, blocker 2: a comment / unknown field longer than the buffer
  // bound (split across chunks by writeFrames) must not drop the event.
  ['large comment before named error data', `event: error\n:${'c'.repeat(1_050_000)}\ndata: ${JSON.stringify({ type: 'error', code: 'content_filter', message: MARK })}\n\n`],
  ['large unknown field before named error data', `event: error\nx-pad: ${'c'.repeat(1_050_000)}\ndata: ${JSON.stringify({ type: 'error', code: 'content_filter', message: MARK })}\n\n`],
]

describe('Responses SSE refusal through runtime and TurnRunner (review R3, blocker 2)', () => {
  for (const [name, frame, at] of cases) {
    it(`Responses Runtime -> TurnRunner: ${name}`, async () => {
      const { db, runtime } = setup()
      const logs: string[] = []
      const spies = (['log', 'warn', 'error'] as const).map(k => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')) }))
      try {
        script.push(res => writeFrames(res, frame, at))
        const retry = vi.fn(async function* () { yield { type: 'done' as const } })
        const recover = vi.fn(async () => true)
        const runner = new TurnRunner({ db, retryPolicy: { enabled: true, maxRetries: 1 }, recoverAuth: recover, getAgent: () => ({
          sendMessage: (_u: number, text: string) => runtime.streamPrompt(text, 's-steer'), retryTurn: retry, abort() {},
        }) } as never)
        runner.startTurn({ userId: 1, sessionId: 's-steer', explicitSessionId: 's-steer', text: 'Synthetic Responses test', source: 'web' })
        await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false), { timeout: 3000 })
        const history = db.prepare('SELECT role, content, metadata FROM chat_messages WHERE session_id = ?').all('s-steer') as { metadata: string | null }[]
        const errors = history.flatMap(row => row.metadata && JSON.parse(row.metadata).kind === 'turn_error' ? [JSON.parse(row.metadata)] : [])
        expect(JSON.stringify({ history, logs })).not.toContain(MARK)
        expect(received).toHaveLength(1)
        expect(recover).not.toHaveBeenCalled()
        expect(retry).not.toHaveBeenCalled()
        expect(errors).toEqual([expect.objectContaining({ cause: 'refusal', retryable: false, error: expect.stringContaining('safety_refusal') })])
        expect(errors[0].retryActionId).toBeUndefined()
      } finally { for (const spy of spies) spy.mockRestore(); db.close() }
    })
  }

  it('counter-check: a named error event with another code stays a non-refusal', async () => {
    const { db, runtime } = setup()
    const spies = (['log', 'warn', 'error'] as const).map(k => vi.spyOn(console, k).mockImplementation(() => {}))
    try {
      script.push(res => writeFrames(res, `event: error\ndata: ${JSON.stringify({ code: 'server_error', message: 'quoted "content_filter" sample' })}\n\n`))
      const chunks: ResponseChunk[] = []
      for await (const c of runtime.streamPrompt('Synthetic counter-check', 's-steer')) chunks.push(c)
      const error = chunks.find(c => c.type === 'error')
      expect(error).toBeDefined()
      expect(error?.safetyRefusal).not.toBe(true)
    } finally { for (const spy of spies) spy.mockRestore(); db.close() }
  })
})
