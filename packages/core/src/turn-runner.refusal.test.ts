/**
 * A provider safety refusal ends a turn with its own cause and a fixed notice;
 * the provider's text reaches neither client, database nor log, and the turn
 * is never retried automatically.
 */
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TurnRunner } from './turn-runner.js'
import type { TurnAgentLike, TurnEvent } from './turn-runner.js'
import type { ResponseChunk } from './agent-runtime-types.js'
import { PiAgentRuntimeForTests } from './agent-runtime.js'
import { SAFETY_REFUSAL_NOTICE } from './log-safe-error.js'

const MARKER = 'PRIVATE_CLOCK_DICTATION_MARKER_007'
const SESSION_ID = 'clock-session'
const USER_ID = 1

let seen: unknown[] = []
let spies: Array<ReturnType<typeof vi.spyOn>> = []

beforeEach(() => {
  seen = []
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { seen.push(...args) }))
})
afterEach(() => { for (const spy of spies) spy.mockRestore() })

function logged(): string {
  return seen.map(arg => (typeof arg === 'string' ? arg : inspect(arg, { depth: 5 }))).join('\n')
}

function freshDb(): Database {
  const db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(USER_ID, 'tester', 'x')
  db.prepare(
    `INSERT INTO sessions (id, user_id, session_user, source, type, started_at, last_activity, message_count, summary_written, agent_id, title, archived)
     VALUES (?, ?, '1', 'clock', 'interactive', datetime('now'), datetime('now'), 0, 0, 'main', 'hello', 0)`,
  ).run(SESSION_ID, USER_ID)
  return db
}

/** The error chunk exactly as the AgentRuntime produces it for a failed assistant message. */
function runtimeErrorChunk(db: Database, errorMessage: string | undefined, rawStopReason?: string): ResponseChunk {
  const self = { db, model: { id: 'fake', contextWindow: 1000 }, agentId: 'main' }
  const message = {
    role: 'assistant', provider: 'openai', model: 'fake',
    usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    stopReason: 'error', errorMessage, content: [], ...(rawStopReason ? { rawStopReason } : {}),
  }
  const chunks = (PiAgentRuntimeForTests.prototype as unknown as {
    processEvent: (this: unknown, event: unknown, sessionId: string) => ResponseChunk[]
  }).processEvent.call(self, { type: 'message_end', message }, SESSION_ID)
  const chunk = chunks.find(c => c.type === 'error')
  if (!chunk) throw new Error('runtime produced no error chunk')
  return chunk
}

function everythingPersisted(db: Database): string {
  const chat = db.prepare('SELECT content, metadata FROM chat_messages').all()
  const usage = db.prepare('SELECT error FROM token_usage').all()
  return JSON.stringify({ chat, usage })
}

async function settle(runner: TurnRunner): Promise<void> {
  const deadline = Date.now() + 2000
  while (runner.hasActiveTurn(USER_ID)) {
    if (Date.now() > deadline) throw new Error('turn did not finish')
    await new Promise(res => setTimeout(res, 5))
  }
}

function chunks(events: TurnEvent[]): ResponseChunk[] {
  return events.filter(e => e.type === 'chunk').map(e => (e as { chunk: ResponseChunk }).chunk)
}


const PROVIDER_PHRASES = ['Cyber safeguards', 'Defense Access', 'violative', 'Usage Policy', 'flagged', 'cybersecurity', 'refused to complete', 'Codex error', 'sensitive']

async function runWith(db: Database, agent: TurnAgentLike, retryPolicy?: unknown): Promise<TurnEvent[]> {
  const runner = new TurnRunner({ db, getAgent: () => agent, ...(retryPolicy ? { retryPolicy } : {}) } as never)
  const events: TurnEvent[] = []
  runner.subscribe(USER_ID, e => { events.push(e) })
  runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: `prompt ${MARKER}`, source: 'web' } as never)
  await settle(runner)
  return events
}

function expectRefusalOutcome(db: Database, events: TurnEvent[]): void {
  const error = chunks(events).find(c => c.type === 'error')
  expect(error?.error).toBe(SAFETY_REFUSAL_NOTICE)
  expect(error?.errorInfo).toMatchObject({ cause: 'refusal', retryable: false, attempts: 0, error: SAFETY_REFUSAL_NOTICE })
  expect(chunks(events).some(c => c.type === 'retry_scheduled')).toBe(false)

  const row = db.prepare("SELECT content, metadata FROM chat_messages WHERE metadata LIKE '%turn_error%'").get() as { content: string; metadata: string }
  expect(row.content).toBe(`\u274C ${SAFETY_REFUSAL_NOTICE}`)
  expect(JSON.parse(row.metadata)).toMatchObject({ kind: 'turn_error', cause: 'refusal', retryable: false, attempts: 0, error: SAFETY_REFUSAL_NOTICE })
  // No Retry button for a refusal (operator decision 2026-11-22): no action id anywhere.
  expect(error?.errorInfo?.retryActionId).toBeUndefined()
  expect(JSON.parse(row.metadata).retryActionId).toBeUndefined()
  expect(logged()).toContain('cause=refusal, attempts=0): safety_refusal')

  const surfaces = [JSON.stringify(events), everythingPersisted(db), logged()]
  for (const text of surfaces) {
    expect(text).not.toContain(MARKER)
    for (const phrase of PROVIDER_PHRASES) expect(text).not.toContain(phrase)
  }
}

describe('safety refusal turns', () => {
  it('Anthropic stop_reason "refusal" (pi-ai stopReason error + rawStopReason) ends as cause refusal with the fixed notice', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, `This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. ${MARKER}`, 'refusal')
    expect(chunk.safetyRefusal).toBe(true)
    const usage = db.prepare('SELECT error FROM token_usage').all() as Array<{ error: string }>
    expect(usage.map(u => u.error)).toEqual(['safety_refusal'])
    const sendMessage = vi.fn(async function* () { yield chunk })
    const retryTurn = vi.fn(async function* () { yield chunk })
    const events = await runWith(db, { sendMessage, retryTurn, abort: vi.fn() }, { maxRetries: 3, baseDelayMs: 1 })
    expect(retryTurn).not.toHaveBeenCalled()
    expectRefusalOutcome(db, events)
  })

  it('pi-ai default text without a structural flag (SSE error event) is recognised by the fixed list', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, 'The model refused to complete the request')
    const events = await runWith(db, { sendMessage: async function* () { yield chunk }, abort: vi.fn() })
    expectRefusalOutcome(db, events)
  })

  it('Anthropic "Cyber safeguards" text arrives as the same class', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, `Cyber safeguards flagged this message. You have Defense Access, and this message was still flagged. ${MARKER}`)
    const events = await runWith(db, { sendMessage: async function* () { yield chunk }, abort: vi.fn() })
    expectRefusalOutcome(db, events)
  })

  it('Codex "flagged for possible cybersecurity risk" arrives as the same class', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, `Codex error: This content was flagged for possible cybersecurity risk. ${MARKER}`)
    expect(chunk.error).toBe(SAFETY_REFUSAL_NOTICE)
    const usage = db.prepare('SELECT error FROM token_usage').all() as Array<{ error: string }>
    expect(usage.map(u => u.error)).toEqual(['safety_refusal'])
    const events = await runWith(db, { sendMessage: async function* () { yield chunk }, abort: vi.fn() })
    expectRefusalOutcome(db, events)
  })

  it('a thrown refusal is not retried and leaks nothing', async () => {
    const db = freshDb()
    // eslint-disable-next-line require-yield -- a provider that fails before its first chunk
    const sendMessage = vi.fn(async function* (): AsyncGenerator<ResponseChunk> {
      throw new Error(`Codex error: This content was flagged for possible cybersecurity risk. ${MARKER}`)
    })
    const retryTurn = vi.fn(async function* (): AsyncGenerator<ResponseChunk> { yield { type: 'done' } as ResponseChunk })
    const events = await runWith(db, { sendMessage, retryTurn, abort: vi.fn() }, { maxRetries: 3, baseDelayMs: 1 })
    expect(retryTurn).not.toHaveBeenCalled()
    expectRefusalOutcome(db, events)
  })

  it('a non-refusal provider error keeps the generic notice and cause', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, `401 invalid_api_key ${MARKER}`)
    const events = await runWith(db, { sendMessage: async function* () { yield chunk }, abort: vi.fn() })
    const error = chunks(events).find(c => c.type === 'error')
    expect(error?.error).toBe('The model provider reported an error (auth).')
    expect(error?.errorInfo?.cause).toBe('non_retryable')
  })

  // Review 2026-11-22, blocker 3: a transport failure that quotes a refusal
  // formula keeps its class, so backoff and auth recovery still run.
  it.each([
    ['503 Service Unavailable', 503],
    ['529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 529],
    ['429 Too Many Requests', 429],
  ])('a thrown %s quoting a refusal formula is still retried', async (label, status) => {
    const db = freshDb()
    // eslint-disable-next-line require-yield -- a provider that fails before its first chunk
    const sendMessage = vi.fn(async function* (): AsyncGenerator<ResponseChunk> {
      throw Object.assign(new Error(`${label} upstream: Cyber safeguards flagged this message. ${MARKER}`), { status })
    })
    const retryTurn = vi.fn(async function* (): AsyncGenerator<ResponseChunk> { yield { type: 'done' } as ResponseChunk })
    const events = await runWith(db, { sendMessage, retryTurn, abort: vi.fn() }, { maxRetries: 1, baseDelayMs: 1 })
    expect(retryTurn).toHaveBeenCalledTimes(1)
    expect(chunks(events).some(c => c.errorInfo?.cause === 'refusal')).toBe(false)
  })

  it('an error chunk "503 …" quoting a refusal formula is still retried', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, `503 Service Unavailable: The model refused to complete the request ${MARKER}`)
    const retryTurn = vi.fn(async function* (): AsyncGenerator<ResponseChunk> { yield { type: 'done' } as ResponseChunk })
    const events = await runWith(db, { sendMessage: async function* () { yield chunk }, retryTurn, abort: vi.fn() }, { maxRetries: 1, baseDelayMs: 1 })
    expect(retryTurn).toHaveBeenCalledTimes(1)
    expect(chunks(events).some(c => c.errorInfo?.cause === 'refusal')).toBe(false)
    const usage = db.prepare('SELECT error FROM token_usage').all() as Array<{ error: string }>
    expect(usage.map(u => u.error)).toEqual(['http_503'])
  })

  it('a 401 quoting a refusal formula stays auth, not refusal', async () => {
    const db = freshDb()
    const chunk = runtimeErrorChunk(db, `401 Unauthorized: Cyber safeguards flagged this message. ${MARKER}`)
    const events = await runWith(db, { sendMessage: async function* () { yield chunk }, abort: vi.fn() })
    const error = chunks(events).find(c => c.type === 'error')
    expect(error?.error).toBe('The model provider reported an error (auth).')
    expect(error?.errorInfo?.cause).not.toBe('refusal')
  })
})
