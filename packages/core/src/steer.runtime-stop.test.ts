/**
 * Review 2026-11-22 round 3, deploy condition (b): does the stop of the REAL
 * interactive runtime (pi-agent loop, openai-completions against a local fake
 * server, no mock of AgentRuntime) settle every accepted steer promise, also
 * when the provider hangs?
 *
 * Findings pinned here:
 * - provider hangs before answering the follow-up request (no headers): the
 *   abort settles the steer `false` promptly;
 * - provider hangs mid-stream (headers and a first frame, then silence): the
 *   steer already counted as delivered (`true`), the abort ends the stream;
 * - a tool that ignores the abort signal keeps the run (and the steer promise)
 *   open after the abort, until the tool returns or the inactivity watchdog
 *   (AXIOM_TURN_INACTIVITY_MS, default 20 min) fires. This is why the
 *   TurnRunner / Telegram side must not wait on that promise once a stop came
 *   (fix of the deploy condition, variant (a)).
 * Synthetic data only, no cloud call.
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'
import { createAgentRuntime } from './agent-runtime.js'
import type { ResponseChunk } from './agent-runtime-types.js'
import { initDatabase } from './database.js'
import type { SteerOffer } from './steer.js'

type Handler = (res: http.ServerResponse) => void
let tmpDir: string
let previous: Record<string, string | undefined> = {}
let server: http.Server
let origin: string
let requests = 0
let script: Handler[] = []
let onToolRun: (() => Promise<void>) | null = null
const openResponses = new Set<http.ServerResponse>()

const frame = (delta: Record<string, unknown>, finish: string | null) => `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', created: 1, model: 'local-test', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

function toolCallAnswer(res: http.ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  res.write(frame({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'shell', arguments: '{"command":"ls"}' } }] }, null))
  res.write(frame({}, 'tool_calls'))
  res.end('data: [DONE]\n\n')
}

beforeEach(async () => {
  onToolRun = null
  requests = 0
  script = []
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-runtime-stop-'))
  fs.mkdirSync(path.join(tmpDir, 'config'), { recursive: true })
  previous = { DATA_DIR: process.env.DATA_DIR, WORKSPACE_DIR: process.env.WORKSPACE_DIR }
  process.env.DATA_DIR = tmpDir
  process.env.WORKSPACE_DIR = path.join(tmpDir, 'workspace')
  server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      requests++
      openResponses.add(res)
      res.on('close', () => openResponses.delete(res))
      const next = script.shift()
      if (next) next(res)
      else {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(frame({ role: 'assistant', content: 'ok' }, null))
        res.write(frame({}, 'stop'))
        res.end('data: [DONE]\n\n')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  for (const res of openResponses) res.destroy()
  server.closeAllConnections?.()
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

function setup() {
  const db = initDatabase(':memory:')
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'u1', 'h', 'admin')").run()
  db.prepare("INSERT INTO sessions (id, user_id, agent_id) VALUES ('s-stop', 1, 'main')").run()
  const tool: AgentTool = {
    name: 'shell', label: 'Synthetic shell', description: 'Synthetic shell (test only).',
    parameters: Type.Object({ command: Type.Optional(Type.String()) }),
    execute: async () => {
      if (onToolRun) await onToolRun()
      return { content: [{ type: 'text' as const, text: 'shell ran' }], details: {} }
    },
  }
  const runtime = createAgentRuntime({
    model: {
      id: 'local-test', name: 'Local test', api: 'openai-completions' as const, provider: 'openai',
      baseUrl: `${origin}/v1`, reasoning: false, input: ['text' as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 8192,
    },
    apiKey: 'test-key', db, tools: [tool], memoryDir: path.join(tmpDir, 'memory'),
    agentId: 'main', getCurrentToolUserId: () => 1,
  })
  runtime.refreshSystemPrompt('web', undefined, 'main', 's-stop')
  return runtime
}

const SETTLE_TIMEOUT = Symbol('settle-timeout')
function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof SETTLE_TIMEOUT> {
  return Promise.race([promise, new Promise<typeof SETTLE_TIMEOUT>(resolve => setTimeout(() => resolve(SETTLE_TIMEOUT), ms))])
}
async function until(predicate: () => boolean, ms = 5000) {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
async function drain(stream: AsyncIterable<ResponseChunk>): Promise<ResponseChunk[]> {
  const out: ResponseChunk[] = []
  for await (const c of stream) out.push(c)
  return out
}

describe('real AgentRuntime: stop settles an accepted steer (review3 deploy condition b)', () => {
  it('provider hangs before answering the follow-up request: abort settles the steer false', async () => {
    const runtime = setup()
    script.push(toolCallAnswer)
    script.push(() => { /* never answers: no headers, no body */ })
    let offer: SteerOffer | null = null
    onToolRun = async () => { offer = runtime.offerSteer!('s-stop', 'Zwischenruf', 1) }
    const run = drain(runtime.streamPrompt('los', 's-stop'))
    await until(() => requests === 2)
    expect(offer).toMatchObject({ accepted: true })
    const settled = (offer as unknown as Extract<SteerOffer, { accepted: true }>).settled
    expect(await within(settled, 100)).toBe(SETTLE_TIMEOUT) // open while the provider hangs
    runtime.abort({ sessionId: 's-stop' })
    expect(await within(settled, 2000)).toBe(false)
    expect(await within(run, 2000)).not.toBe(SETTLE_TIMEOUT)
  })

  it('provider hangs mid-stream: the steer was delivered (true) and the abort ends the stream', async () => {
    const runtime = setup()
    script.push(toolCallAnswer)
    script.push((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(frame({ role: 'assistant', content: 'halb' }, null)) // then silence
    })
    let offer: SteerOffer | null = null
    onToolRun = async () => { offer = runtime.offerSteer!('s-stop', 'Zwischenruf', 2) }
    const run = drain(runtime.streamPrompt('los', 's-stop'))
    await until(() => requests === 2)
    const settled = (offer as unknown as Extract<SteerOffer, { accepted: true }>).settled
    expect(await within(settled, 2000)).toBe(true)
    runtime.abort({ sessionId: 's-stop' })
    expect(await within(run, 2000)).not.toBe(SETTLE_TIMEOUT)
  })

  it('a tool that ignores the abort keeps the steer promise open after the stop (why the callers must not wait on it)', async () => {
    const runtime = setup()
    script.push(toolCallAnswer)
    let releaseTool!: () => void
    let offer: SteerOffer | null = null
    onToolRun = async () => {
      offer = runtime.offerSteer!('s-stop', 'Zwischenruf', 3)
      await new Promise<void>(resolve => { releaseTool = resolve }) // ignores the abort signal
    }
    const run = drain(runtime.streamPrompt('los', 's-stop'))
    await until(() => offer !== null)
    const settled = (offer as unknown as Extract<SteerOffer, { accepted: true }>).settled
    runtime.abort({ sessionId: 's-stop' })
    // Open after the stop: only the tool's return or the inactivity watchdog ends it.
    expect(await within(settled, 300)).toBe(SETTLE_TIMEOUT)
    releaseTool()
    expect(await within(settled, 2000)).toBe(false)
    expect(await within(run, 12_000)).not.toBe(SETTLE_TIMEOUT)
  }, 20_000)
})
