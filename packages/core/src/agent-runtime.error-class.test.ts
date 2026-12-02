/**
 * Review R2, blockers 2 and 3: the runtime decides the error class once from
 * the structured error (status first, then known refusal diagnostics) and the
 * runner keeps it. Ported from the reviewer probe r2/runtime.probe.test.ts
 * (original unchanged); the in-memory DB and stand-in runtime are the same.
 */
import { expect, it, vi } from 'vitest'
import { PiAgentRuntimeForTests as Runtime } from './agent-runtime.js'
import { SteerSlot } from './steer.js'
import { SAFETY_REFUSAL_NOTICE, errorTextClass } from './log-safe-error.js'
import { initDatabase } from './database.js'
import { TurnRunner } from './turn-runner.js'
import { createTurnRetryService } from './turn-retry-action.js'

const session = 'r2-runtime'
const prototype = Runtime.prototype as any
function driver(failure: () => unknown, opts: { fallback?: boolean; events?: unknown[] } = {}) {
  let model = 'primary'
  let emit: (event: unknown) => void
  const calls: string[][] = []
  const clear = vi.fn()
  const db = initDatabase(':memory:')
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'review-user', 'fixture')").run()
  db.prepare("INSERT INTO sessions (id, user_id, source, type, agent_id) VALUES (?, 1, 'web', 'interactive', 'main')").run(session)
  const provider = { id: 'fallback', apiKey: 'fixture-only' }
  const self = {
    agentId: 'main', currentSessionId: null, db, model: { id: 'primary', contextWindow: 1000 },
    steerSlot: new SteerSlot(),
    agent: {
      subscribe(listener: (event: unknown) => void) { emit = listener; return () => {} },
      async prompt(text: string) {
        calls.push([model, text])
        for (const e of opts.events ?? []) emit(e)
        const err = failure()
        if (err) throw err
      },
      state: { messages: [] },
    },
    providerManager: {
      getOperatingMode: () => 'normal', getFallbackProvider: () => opts.fallback === false ? null : provider,
      swapToFallback: () => {}, getEffectiveProvider: () => provider,
    },
    swapProvider() { model = provider.id },
    refreshAskUserOffer() {}, refreshSystemPrompt() {}, refreshCodemodeTool() {}, async refreshMcpTools() {},
    processEvent: prototype.processEvent, executePromptWithRetry: prototype.executePromptWithRetry, sanitizeInMemoryHistory: () => false,
    clearMessages: clear,
  }
  const run = () => prototype.executePromptWithRetry.call(self, 'synthetic review prompt', session)
  return { calls, run, db, clear }
}
async function collect(run: () => AsyncIterable<any>) {
  const chunks = []
  for await (const chunk of run()) chunks.push(chunk)
  return chunks
}
const cases = [
  ['free text diagnostic number', 'Cyber safeguards flagged this message. Diagnostic reference: 502.', []],
  ['HTTP 400 body', '400 {"type":"error","error":{"type":"invalid_request_error","message":"Cyber safeguards flagged this message. Reference 502."}}', [400]],
  ['pi-ai standard text', 'The model refused to complete the request', []],
  ['pi-ai sensitive default', 'Provider stopped with: sensitive', []],
] as const
for (const [label, message, status] of cases) {
  it(`terminal pre-stream refusal: ${label}`, async () => {
    const { calls, run, db } = driver(() => Object.assign(new Error(message), { status: status[0] }))
    try {
      const chunks = await collect(run)
      console.log(label, 'provider calls', calls.length, 'flag', chunks.find(c => c.type === 'error')?.safetyRefusal)
      expect(calls).toEqual([['primary','synthetic review prompt']])
      expect(chunks.map(c => c.type)).toEqual(['error', 'done'])
      expect(chunks[0]).toMatchObject({ error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true })
      expect(JSON.stringify(chunks)).not.toContain(message)
    } finally { db.close() }
  })
}
const quotes = [
  ['503', '503 Service Unavailable: quoted example "Cyber safeguards flagged this message"', 503, 'http_503', 2, false],
  ['429', '429 Too Many Requests: quoted example "The model refused to complete the request"', 429, 'rate_limited', 2, false],
  ['401', '401 invalid_api_key: quoted example "The model refused to complete the request"', 401, 'auth', 1, true],
  ['529', '529 Overloaded: quoted example "The model refused to complete the request"', 529, 'http_529', 2, false],
  ['timeout', 'ETIMEDOUT: quoted example "The model refused to complete the request"', null, 'timeout', 1, false],
  ['network', 'ECONNRESET: quoted example "The model refused to complete the request"', null, 'network', 2, false],
] as const
for (const [label, message, status, category, callsExpected, auth] of quotes) {
  it(`transport keeps its class: ${label}`, async () => {
    const { calls, run, db } = driver(() => Object.assign(new Error(message), status ? { status } : {}))
    try {
      const chunks = await collect(run)
      console.log(label, 'provider calls', calls.length, 'class', errorTextClass(message))
      expect(calls).toHaveLength(callsExpected)
      expect(chunks[0].safetyRefusal).not.toBe(true)
      expect(chunks[0].error).toBe(`The model provider reported an error (${category}).`)
      if (auth) {
        const retryTurn = vi.fn(async function* () { yield { type: 'done' } })
        const recoverAuth = vi.fn(async () => true)
        const runner = new TurnRunner({ db, getAgent: () => ({ sendMessage: run, retryTurn, abort() {} }), recoverAuth } as any)
        runner.startTurn({ userId: 1, sessionId: session, text: 'synthetic review prompt', source: 'web' })
        await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false))
        expect(recoverAuth).toHaveBeenCalledTimes(1)
        expect(retryTurn).toHaveBeenCalledTimes(1)
      }
    } finally { db.close() }
  })
}
it('a refused persisted error with a stale Retry ID never schedules a turn', () => {
  const { db } = driver(() => null)
  try {
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content) VALUES (?, 1, 'user', 'synthetic input')").run(session)
    const row = db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, metadata) VALUES (?, 1, 'system', ?, ?)").run(session, SAFETY_REFUSAL_NOTICE,
      JSON.stringify({ kind: 'turn_error', cause: 'refusal', error: SAFETY_REFUSAL_NOTICE, retryable: false, attempts: 0, retryActionId: 'stale-action' }))
    const retryTurn = vi.fn()
    const outcome = createTurnRetryService({ db, runner: { hasActiveTurn: () => false, retryTurn } }).retry(Number(row.lastInsertRowid))
    console.log('stale Retry', { ok: outcome.ok, starts: retryTurn.mock.calls.length })
    expect(outcome.ok).toBe(false)
    expect(retryTurn).not.toHaveBeenCalled()
  } finally { db.close() }
})

it('keeps structured 401 through formatting, runner and auth recovery', async () => {
  const { calls, run, db } = driver(() => Object.assign(new Error('Example documentation: "The model refused to complete the request"'), { status: 401 }))
  try {
    const chunks = await collect(run)
    const retryTurn = vi.fn(async function* () { yield { type: 'done' } })
    const recoverAuth = vi.fn(async () => true)
    const runner = new TurnRunner({ db, getAgent: () => ({ sendMessage: run, retryTurn, abort() {} }), recoverAuth } as any)
    runner.startTurn({ userId: 1, sessionId: session, text: 'synthetic review prompt', source: 'web' })
    await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false))
    const persisted = db.prepare("SELECT metadata FROM chat_messages WHERE role = 'system' AND json_extract(metadata, '$.kind') = 'turn_error'").get() as { metadata: string } | undefined
    console.log('structured auth', { calls: calls.length, error: chunks[0].error, flag: chunks[0].safetyRefusal, persistedCause: persisted && JSON.parse(persisted.metadata).cause, recoveries: recoverAuth.mock.calls.length, retries: retryTurn.mock.calls.length })
    expect.soft(chunks[0].error).toBe('The model provider reported an error (auth).')
    expect.soft(recoverAuth).toHaveBeenCalledTimes(1)
    expect.soft(retryTurn).toHaveBeenCalledTimes(1)
    expect(persisted).toBeUndefined()
  } finally { db.close() }
})

it('keeps context overflow when its message quotes a refusal phrase', async () => {
  const message = '400 This model\'s maximum context length is 8192 tokens. Example documentation: "The model refused to complete the request".'
  const { calls, run, db } = driver(() => Object.assign(new Error(message), { status: 400 }))
  try {
    const chunks = await collect(run)
    console.log('overflow quote', { calls: calls.length, classified: errorTextClass(message), error: chunks[0].error, flag: chunks[0].safetyRefusal })
    expect.soft(calls).toHaveLength(1)
    expect.soft(chunks[0].safetyRefusal).not.toBe(true)
    expect(chunks[0].error).toBe('The model provider reported an error (context_overflow).')
  } finally { db.close() }
})

it('does not replace a pre-stream refusal with the local busy notice', async () => {
  const { calls, run, db } = driver(() => Object.assign(new Error('The model refused to complete the request. Example documentation: "Agent is already processing a prompt".'), { status: 400 }))
  try {
    const chunks = await collect(run)
    console.log('busy quote', { calls: calls.length, error: chunks[0].error, flag: chunks[0].safetyRefusal })
    expect.soft(calls).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true })
  } finally { db.close() }
})
