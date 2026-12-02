/**
 * Review R3, blocker 1: the provider fallback decision uses the structured
 * class the runtime already decided. A structured 429/5xx falls back, a
 * structured 401/403 goes to auth recovery and never to the fallback, even
 * when the message quotes "503"; text matching is left for legacy errors
 * without a class. Ported from the reviewer probe r3/transport-r3.probe.test.ts.
 */
import { describe, expect, it, vi } from 'vitest'
import { PiAgentRuntimeForTests as Runtime, isRetryablePreStreamError } from './agent-runtime.js'
import { SteerSlot } from './steer.js'
import { SAFETY_REFUSAL_NOTICE } from './log-safe-error.js'
import { initDatabase } from './database.js'
import { TurnRunner } from './turn-runner.js'

const session = 'r3-fallback'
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

function runnerFor(db: ReturnType<typeof initDatabase>, run: () => AsyncIterable<any>, extra: Record<string, unknown> = {}) {
  const retryTurn = vi.fn(async function* () { yield { type: 'done' as const } })
  const recoverAuth = vi.fn(async () => true)
  const runner = new TurnRunner({ db, getAgent: () => ({ sendMessage: run, retryTurn, abort() {} }), recoverAuth, ...extra } as any)
  return { runner, retryTurn, recoverAuth }
}

describe('provider fallback uses the structured class (review R3, blocker 1)', () => {
  for (const status of [429, 503]) {
    it(`structured ${status} with refusal-like wording falls back to the fallback provider`, async () => {
      let request = 0
      const { db, run, calls } = driver(() => (++request === 1 ? Object.assign(new Error('The model refused to complete the request'), { status }) : null))
      try {
        const chunks = await collect(run)
        expect(calls.map(c => c[0])).toEqual(['primary', 'fallback'])
        expect(chunks.some(c => c.type === 'error')).toBe(false)
      } finally { db.close() }
    })
  }

  for (const status of [401, 403]) {
    it(`structured ${status} with refusal-like wording: no fallback, auth recovery exactly once`, async () => {
      let request = 0
      const { db, run, calls } = driver(() => (++request === 1 ? Object.assign(new Error('The model refused to complete the request'), { status }) : null))
      try {
        const { runner, retryTurn, recoverAuth } = runnerFor(db, run)
        runner.startTurn({ userId: 1, sessionId: session, text: 'Synthetic transport test', source: 'web' })
        await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false))
        expect(calls).toHaveLength(1)
        expect(recoverAuth).toHaveBeenCalledTimes(1)
        expect(retryTurn).toHaveBeenCalledTimes(1)
      } finally { db.close() }
    })
  }

  it('a structured 401 does not fall back merely because the raw diagnosis quotes 503', async () => {
    let request = 0
    const { db, run, calls } = driver(() => (++request === 1 ? Object.assign(new Error('Rejected credential; the diagnostic sample quotes HTTP 503.'), { status: 401 }) : null))
    try {
      const { runner, retryTurn, recoverAuth } = runnerFor(db, run)
      runner.startTurn({ userId: 1, sessionId: session, text: 'Synthetic status precedence', source: 'web' })
      await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false))
      expect(calls).toHaveLength(1)
      expect(recoverAuth).toHaveBeenCalledTimes(1)
      expect(retryTurn).toHaveBeenCalledTimes(1)
    } finally { db.close() }
  })

  for (const status of [429, 503]) {
    it(`structured ${status} without a fallback provider stays retryable at the TurnRunner boundary`, async () => {
      const { db, run } = driver(() => Object.assign(new Error('The model refused to complete the request'), { status }), { fallback: false })
      try {
        const { runner, retryTurn, recoverAuth } = runnerFor(db, run, { retryPolicy: { enabled: true, maxRetries: 1, baseDelayMs: 5, maxDelayMs: 5 } })
        runner.startTurn({ userId: 1, sessionId: session, text: 'Synthetic backoff test', source: 'web' })
        await vi.waitFor(() => expect(runner.hasActiveTurn(1)).toBe(false), { timeout: 4000 })
        expect(retryTurn).toHaveBeenCalledTimes(1)
        expect(recoverAuth).not.toHaveBeenCalled()
      } finally { db.close() }
    })
  }

  // Counter-checks: classic legacy texts without a structured status keep the fallback.
  for (const text of ['429 Too Many Requests', 'HTTP 503 Service Unavailable', 'Rate limit exceeded', 'internal server error', 'fetch failed']) {
    it(`legacy text without status still falls back: ${text}`, async () => {
      let request = 0
      const { db, run, calls } = driver(() => (++request === 1 ? new Error(text) : null))
      try {
        await collect(run)
        expect(calls.map(c => c[0])).toEqual(['primary', 'fallback'])
      } finally { db.close() }
    })
  }

  it('a refusal never falls back', async () => {
    const { db, run, calls } = driver(() => new Error('The model refused to complete the request'))
    try {
      const chunks = await collect(run)
      expect(calls).toHaveLength(1)
      expect(chunks[0]).toMatchObject({ error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true })
    } finally { db.close() }
  })

  it('isRetryablePreStreamError: structured status decides before the text', () => {
    expect(isRetryablePreStreamError(Object.assign(new Error('quotes HTTP 503'), { status: 401 }))).toBe(false)
    expect(isRetryablePreStreamError(Object.assign(new Error('quotes 429'), { status: 403 }))).toBe(false)
    expect(isRetryablePreStreamError(Object.assign(new Error('quotes 503'), { status: 400 }))).toBe(false)
    expect(isRetryablePreStreamError(Object.assign(new Error('nothing'), { status: 429 }))).toBe(true)
    expect(isRetryablePreStreamError(Object.assign(new Error('nothing'), { statusCode: 529 }))).toBe(true)
    expect(isRetryablePreStreamError(new Error('400 {"error":{"message":"sample mentions 503"}}'))).toBe(false)
    expect(isRetryablePreStreamError(new Error('HTTP 401 Unauthorized'))).toBe(false)
  })
  // Review R4, blocker 1: the structured class decides before a status the
  // diagnosis text merely quotes (reviewer probe transport-r4).
  for (const { label, error, fallsBack } of [
    { label: 'control: a network reset with no other diagnostic', error: Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }), fallsBack: true },
    { label: 'structured network reset while reading upstream HTTP 401 response', error: Object.assign(new Error('fetch failed while reading upstream HTTP 401 response'), { code: 'ECONNRESET' }), fallsBack: true },
    { label: 'structured abort while reading upstream HTTP 503 response', error: Object.assign(new Error('request aborted while reading upstream HTTP 503 response'), { name: 'AbortError' }), fallsBack: false },
  ]) {
    it(`review R4: ${label}`, async () => {
      let request = 0
      const { db, run, calls } = driver(() => (++request === 1 ? error : null))
      try {
        const chunks = await collect(run)
        expect(calls.map(c => c[0])).toEqual(fallsBack ? ['primary', 'fallback'] : ['primary'])
        if (fallsBack) expect(chunks.find(c => c.type === 'error')).toBeUndefined()
      } finally { db.close() }
    })
  }

  it('isRetryablePreStreamError (review R4): structured class before a status stated in the text', () => {
    expect(isRetryablePreStreamError(Object.assign(new Error('reading upstream HTTP 401 response'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isRetryablePreStreamError(Object.assign(new Error('reading upstream HTTP 503 response'), { name: 'AbortError' }))).toBe(false)
    expect(isRetryablePreStreamError(Object.assign(new Error('quotes HTTP 503'), { status: 401 }))).toBe(false)
    expect(isRetryablePreStreamError(new Error('HTTP 401 Unauthorized'))).toBe(false)
  })
})
