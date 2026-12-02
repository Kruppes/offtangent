/**
 * Review R2 (2026-11-22, safety_refusal), blocker 1: a steer that rode in a
 * model request the provider's safety filter declined terminally settles
 * `refused`. It is persisted as such and never sent again: not by the gate
 * fallback, not by the reserved placeholder, not by the boot recovery. A
 * steer that never reached a request, or one whose request failed for another
 * reason, still runs as a turn of its own. Based on the reviewer's probe
 * (reviews/2026-11-22-safety-refusal/r2/steer.probe.test.ts), real runtime
 * against a local HTTP stub.
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { SAFETY_REFUSAL_NOTICE } from './log-safe-error.js'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'
import { createAgentRuntime } from './agent-runtime.js'
import type { ResponseChunk } from './agent-runtime-types.js'
import { initDatabase } from './database.js'
import { SteerSlot } from './steer.js'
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's1d-steer-e2e-'))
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

function setup() {
  const db = initDatabase(':memory:')
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'u1', 'h', 'admin')").run()
  db.prepare("INSERT INTO sessions (id, user_id, agent_id) VALUES ('s-steer', 1, 'main')").run()
  const runtime = createAgentRuntime({
    model: model(), apiKey: 'test-key', db, tools: [shellTool()], memoryDir: path.join(tmpDir, 'memory'),
    agentId: 'main', getCurrentToolUserId: () => 1,
    // Pin the transport retry (chat: at most one) so the tests below do not
    // depend on the settings.json of the machine they run on (review N4).
    // The TurnRunner's own retryPolicy below only governs the turn level.
    retryPolicy: { enabled: true, maxRetries: 3 },
  })
  runtime.refreshSystemPrompt('web', undefined, 'main', 's-steer')
  return { db, runtime }
}

/** All text the model got in user messages of one request. */
function userTexts(body: Body): string[] {
  return body.messages.filter(m => m.role === 'user').map((m) => {
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) return (m.content as Array<{ text?: string }>).map(p => p.text ?? '').join('')
    return ''
  })
}

function refuse400(res: http.ServerResponse) {
  res.statusCode = 400
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'The model refused to complete the request' } }))
}

function fail503(res: http.ServerResponse) {
  res.statusCode = 503
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ error: { type: 'server_error', message: 'upstream unavailable' } }))
}

async function steerIntoSecondRequest(second: (res: http.ServerResponse) => void, opts: {
  /** false: legacy persona-barrier chain instead of the strand chain. */
  strandChain?: boolean
  /** A second, independent message submitted during the tool batch (queued behind the steer). */
  followUp?: string
  /** Runs once the steer is offered, before request 2 is answered. */
  afterSteer?: (runner: TurnRunner) => void
  /** /stop reaches the runtime and aborts the request in flight (production wiring). */
  realAbort?: boolean
  /** Further scripted answers after `second` (e.g. a transport retry of request 2). */
  then?: Array<(res: http.ServerResponse) => void>
} = {}) {
  const { db, runtime } = setup()
  const strand = opts.strandChain === false ? {} : { explicitSessionId: 's-steer' }
  script.push(res => sse(res, { calls: [{ id: 'call-1', name: 'shell', args: {} }] }))
  script.push(second)
  for (const next of opts.then ?? []) script.push(next)
  const runner = new TurnRunner({ db, retryPolicy: { enabled: false }, getAgent: () => ({
    sendMessage: (_u: string, text: string) => runtime.streamPrompt(text, 's-steer'),
    offerSteer: (_a: string, sid: string, text: string, id: number | null, opts: unknown) => runtime.offerSteer!(sid, text, id, opts as never),
    abort: (scope: unknown) => { if (opts.realAbort) runtime.abort(scope as never) },
  }) as never })
  const submitted = 'Synthetic steer review canary'
  const user = db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content) VALUES ('s-steer', 1, 'user', ?)").run(submitted)
  const messageId = Number(user.lastInsertRowid)
  let steer: any
  let followUp: any = null
  onToolRun = async () => {
    steer = runner.submitUserMessage({ userId: 1, sessionId: 's-steer', ...strand, text: submitted, source: 'web', messageId })
    if (opts.followUp) {
      const row = db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content) VALUES ('s-steer', 1, 'user', ?)").run(opts.followUp)
      followUp = runner.submitUserMessage({ userId: 1, sessionId: 's-steer', ...strand, text: opts.followUp, source: 'web', messageId: Number(row.lastInsertRowid) })
    }
    opts.afterSteer?.(runner)
  }
  runner.startTurn({ userId: 1, sessionId: 's-steer', ...strand, text: 'Synthetic initial review prompt', source: 'web' })
  await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false), { timeout: 3000 })
  expect(steer?.mode).toBe('steered')
  const fallback = await steer.fallback
  // A fallback turn (if any) runs to its end before the requests are read.
  await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false), { timeout: 3000 })
  const carrying = received.map(b => userTexts(b).join(' ').includes(submitted))
  const meta = JSON.parse((db.prepare('SELECT metadata FROM chat_messages WHERE id = ?').get(messageId) as { metadata: string }).metadata) as Record<string, unknown>
  const notices = db.prepare("SELECT content FROM chat_messages WHERE json_extract(metadata, '$.cause') = 'refusal'").all() as Array<{ content: string }>
  return { db, runner, carrying, meta, notices, fallback, messageId, followUp, submitted }
}

describe('steer x safety refusal (review R2, blocker 1)', () => {
  it('a steer already included in a provider-refused request is not sent again', async () => {
    const { db, runner, carrying, meta, notices, fallback } = await steerIntoSecondRequest(refuse400)
    try {
      // Request 1: no steer; request 2 carries it and is refused; no request 3.
      expect(carrying).toEqual([false, true])
      expect(fallback).toBeNull()
      expect(meta).toMatchObject({ steer: true, steerRefused: true })
      expect(meta.steerDelivered).toBeUndefined()
      expect(meta.queued).toBeUndefined()
      // The fixed notice exactly once.
      expect(notices).toHaveLength(1)
      expect(notices[0]!.content).toContain(SAFETY_REFUSAL_NOTICE)
      // Boot recovery after a restart does not send it again either.
      expect(runner.recoverUndeliveredSteers()).toBe(0)
      await new Promise(res => setTimeout(res, 50))
      expect(received).toHaveLength(2)
    } finally { db.close() }
  })

  it('counter-check: a steer whose request failed for another reason (503) still runs as a turn of its own', async () => {
    // The 503 persists past the single transport retry of a chat request
    // (provider-config: 1 transport retry under the turn retry), so the turn
    // fails; TurnRunner retry is off here.
    const { db, carrying, meta, notices, fallback } = await steerIntoSecondRequest(fail503, { then: [fail503] })
    try {
      expect(fallback).not.toBeNull()
      // Request 2 and its transport retry both carry the steer, then the fallback turn.
      expect(carrying).toEqual([false, true, true, true])
      expect(meta.steerRefused).toBeUndefined()
      expect(notices).toHaveLength(0)
    } finally { db.close() }
  })

  it('a single transient 503 is absorbed by the transport retry: the steer lands in the same turn', async () => {
    const { db, carrying, meta, notices, fallback } = await steerIntoSecondRequest(fail503)
    try {
      expect(fallback).toBeNull()
      // Request 2 (503) and its transport retry (200) carry the steer; no fallback turn.
      expect(carrying).toEqual([false, true, true])
      expect(meta.steerRefused).toBeUndefined()
      expect(notices).toHaveLength(0)
    } finally { db.close() }
  })

  it('boot recovery: a persisted refused steer is skipped, a not-sent steer is requeued', () => {
    const { db } = setup()
    try {
      const runner = new TurnRunner({ db, retryPolicy: { enabled: false }, getAgent: () => null as never })
      const insert = db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, metadata) VALUES ('s-steer', 1, 'user', ?, ?)")
      insert.run('refused steer', JSON.stringify({ steer: true, turnId: 't1', steerRefused: true }))
      const open = Number(insert.run('open steer', JSON.stringify({ steer: true, turnId: 't1' })).lastInsertRowid)
      const spy = vi.spyOn(runner, 'startTurn').mockImplementation(() => ({ turnId: 'x' }) as never)
      expect(runner.recoverUndeliveredSteers()).toBe(1)
      expect(spy).toHaveBeenCalledTimes(1)
      const recovered = JSON.parse((db.prepare('SELECT metadata FROM chat_messages WHERE id = ?').get(open) as { metadata: string }).metadata)
      expect(recovered).toMatchObject({ queued: true, steerRecovered: true })
    } finally { db.close() }
  })

  it('SteerSlot: armed + refused run settles refused; unarmed or pending stays not_sent', async () => {
    const armed = new SteerSlot()
    armed.toolStarted()
    const a = armed.offer('armed') as { accepted: true; settled: Promise<boolean>; outcome: Promise<string> }
    const block = armed.batchFinished(false)!
    const message = { role: 'user', content: block }
    armed.attachMessage(message)
    armed.contextAssembled([message])
    armed.runEnded({ refused: true })
    expect(await a.outcome).toBe('refused')
    expect(await a.settled).toBe(true)

    const unarmed = new SteerSlot()
    unarmed.toolStarted()
    const u = unarmed.offer('unarmed') as { accepted: true; settled: Promise<boolean>; outcome: Promise<string> }
    unarmed.batchFinished(false)
    unarmed.runEnded({ refused: true })
    expect(await u.outcome).toBe('not_sent')
    expect(await u.settled).toBe(false)

    const pending = new SteerSlot()
    pending.toolStarted()
    const p = pending.offer('pending') as { accepted: true; settled: Promise<boolean>; outcome: Promise<string> }
    pending.runEnded({ refused: true })
    expect(await p.outcome).toBe('not_sent')

    const plainEnd = new SteerSlot()
    plainEnd.toolStarted()
    const e = plainEnd.offer('armed, other error') as { accepted: true; settled: Promise<boolean>; outcome: Promise<string> }
    const b2 = plainEnd.batchFinished(false)!
    const m2 = { role: 'user', content: b2 }
    plainEnd.attachMessage(m2)
    plainEnd.contextAssembled([m2])
    plainEnd.runEnded()
    expect(await e.outcome).toBe('not_sent')
  })
})

/** The last user text of one request: what that request asks the model. */
function lastUserText(body: Body): string {
  const texts = userTexts(body)
  return texts[texts.length - 1] ?? ''
}

describe('steer x safety refusal x chains and /stop (review R2, blocker 1, send-path matrix)', () => {
  it('strand chain: a message queued behind the refused steer runs once; the steer is not asked again', async () => {
    const { db, runner, meta, notices, followUp, submitted } = await steerIntoSecondRequest(refuse400, { followUp: 'Independent follow-up' })
    try {
      expect(followUp?.mode).toBe('queued')
      await vi.waitFor(() => expect(received).toHaveLength(3), { timeout: 3000 })
      await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false), { timeout: 3000 })
      await new Promise(res => setTimeout(res, 50))
      // Request 3 is the follow-up, nothing else follows.
      expect(received).toHaveLength(3)
      expect(lastUserText(received[2]!)).toContain('Independent follow-up')
      expect(lastUserText(received[2]!)).not.toContain(submitted)
      // Only request 2 ever asked the steer.
      expect(received.map(b => lastUserText(b).includes(submitted))).toEqual([false, true, false])
      expect(meta).toMatchObject({ steer: true, steerRefused: true })
      expect(notices).toHaveLength(1)
      expect(runner.recoverUndeliveredSteers()).toBe(0)
    } finally { db.close() }
  })

  it('persona barrier chain (no explicit strand): the refused steer is not sent again either', async () => {
    const { db, runner, carrying, meta, notices, fallback } = await steerIntoSecondRequest(refuse400, { strandChain: false })
    try {
      expect(carrying).toEqual([false, true])
      expect(fallback).toBeNull()
      expect(meta).toMatchObject({ steer: true, steerRefused: true })
      expect(notices).toHaveLength(1)
      expect(runner.recoverUndeliveredSteers()).toBe(0)
      await new Promise(res => setTimeout(res, 50))
      expect(received).toHaveLength(2)
    } finally { db.close() }
  })

  it('/stop after the refusal aborts nothing and re-sends nothing; a new message afterwards runs alone', async () => {
    const { db, runner, submitted } = await steerIntoSecondRequest(refuse400)
    try {
      expect(received).toHaveLength(2)
      expect(runner.abortTurnInSession(1, 's-steer')).toBe(false)
      const row = db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content) VALUES ('s-steer', 1, 'user', 'after stop')").run()
      const next = runner.submitUserMessage({ userId: 1, sessionId: 's-steer', explicitSessionId: 's-steer', text: 'after stop', source: 'web', messageId: Number(row.lastInsertRowid) })
      expect(next.mode).toBe('started')
      await vi.waitFor(() => expect(received).toHaveLength(3), { timeout: 3000 })
      await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false), { timeout: 3000 })
      expect(lastUserText(received[2]!)).toContain('after stop')
      expect(lastUserText(received[2]!)).not.toContain(submitted)
      expect(runner.recoverUndeliveredSteers()).toBe(0)
      await new Promise(res => setTimeout(res, 50))
      expect(received).toHaveLength(3)
    } finally { db.close() }
  })

  for (const realAbort of [false, true]) {
    it(`/stop while the steer's request is in flight (runtime abort ${realAbort ? 'wired' : 'no-op'}): no third request, the placeholder does not run`, async () => {
      let stopped = false
      const delayedRefusal = (res: http.ServerResponse) => { setTimeout(() => refuse400(res), 150) }
      const { db, runner, meta, notices } = await steerIntoSecondRequest(delayedRefusal, {
        realAbort,
        afterSteer: (r) => { setTimeout(() => { stopped = r.abortTurnInSession(1, 's-steer') }, 60) },
      })
      try {
        expect(stopped).toBe(true)
        await new Promise(res => setTimeout(res, 250))
        expect(received).toHaveLength(2)
        expect(runner.hasActiveTurn(1)).toBe(false)
        // A stopped run shows no refusal notice.
        expect(notices).toHaveLength(0)
        // Neither a restart brings the steer back.
        expect(runner.recoverUndeliveredSteers()).toBe(0)
        await new Promise(res => setTimeout(res, 50))
        expect(received).toHaveLength(2)
      } finally { db.close() }
    })
  }
})
