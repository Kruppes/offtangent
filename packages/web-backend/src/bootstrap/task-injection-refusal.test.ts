/**
 * Review 2026-11-22 (safety_refusal), blocker 2 and idempotence: a task
 * injection whose turn ended with a provider safety refusal is terminal. The
 * row is `abandoned` (existing state, no migration), the sweeper never
 * re-delivers it, and the WebSocket client receives the fixed refusal notice
 * exactly once, also when the chunk carries no `rawError`. Any other error
 * keeps the old behaviour: the row stays `pending` and is re-delivered.
 *
 * Drives the real composition with a recording agent core (same technique as
 * b01r-injection-replay-gate.test.ts); no provider is contacted.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { SAFETY_REFUSAL_NOTICE, SessionManager, enqueueTaskInjection, withRawError } from '@axiom/core'
import type { ResponseChunk, TaskInjectionSweeper as SweeperType } from '@axiom/core'
import { generateAccessToken } from '../auth.js'
import { setupWebSocketChat } from '../ws-chat.js'
import * as injectionResponse from '../task-injection-response.js'
import { createRuntimeComposition } from './runtime-composition.js'

const MARKER = 'REFUSAL_PRIVATE_MARKER_42'

type ChunkFactory = (injectionId: string) => ResponseChunk

const captured = vi.hoisted(() => ({
  injected: [] as string[],
  sweeper: null as unknown,
  onChunk: null as ((chunk: unknown) => void) | null,
  errorChunk: null as ((injectionId: string) => unknown) | null,
  /** Simulate a crash between the `error` and the `done` chunk. */
  skipDone: false,
  /** Chunks before the error chunk (e.g. partial text). */
  leadChunks: null as ((injectionId: string) => unknown[]) | null,
  /** Chunks after the error chunk, before `done` (e.g. a duplicate refusal). */
  trailChunks: null as ((injectionId: string) => unknown[]) | null,
  /** What the fake Telegram bot was asked to send: [chatId, text, taskId]. */
  telegramSends: [] as Array<[string | number, string, string | undefined]>,
}))

vi.mock('@axiom/telegram', async importOriginal => {
  const telegram = await importOriginal<typeof import('@axiom/telegram')>()
  const fakeBot = {
    start: async () => {},
    stop: async () => {},
    createEmailApprovalNotifier: () => () => {},
    getTelegramChatIdForUser: () => 4242,
    sendFormattedMessage: async (chatId: string | number, text: string, taskId?: string) => {
      captured.telegramSends.push([chatId, text, taskId])
      return true
    },
  }
  return { ...telegram, createTelegramBot: () => fakeBot }
})

vi.mock('@axiom/core', async importOriginal => {
  const core = await importOriginal<typeof import('@axiom/core')>()
  const noop: unknown = new Proxy(function noopFn() {}, {
    get: (_t, prop) => (prop === 'then' ? undefined : noop),
    apply: () => noop,
  })
  /** Agent core whose task-result injection ends with the configured error chunk. */
  class RecordingAgentCore {
    constructor() {
      return new Proxy(this, {
        get(target, prop) {
          if (prop === 'then') return undefined
          if (prop === 'setOnTaskInjectionChunk') return (fn: typeof captured.onChunk) => { captured.onChunk = fn }
          if (prop === 'injectTaskResult') {
            return (_payload: string, _userId: string, _sessionId: string, injectionId: string) => {
              captured.injected.push(injectionId)
              for (const chunk of captured.leadChunks?.(injectionId) ?? []) captured.onChunk!(chunk)
              captured.onChunk!(captured.errorChunk!(injectionId))
              for (const chunk of captured.trailChunks?.(injectionId) ?? []) captured.onChunk!(chunk)
              if (!captured.skipDone) captured.onChunk!({ type: 'done', injectionId })
              return Promise.resolve()
            }
          }
          if (prop in target) return (target as Record<string | symbol, unknown>)[prop]
          return noop
        },
      })
    }
  }
  class CapturingSweeper extends core.TaskInjectionSweeper {
    constructor(options: ConstructorParameters<typeof core.TaskInjectionSweeper>[0]) {
      super({ ...options, intervalMs: 0 })
      captured.sweeper = this
    }
  }
  return {
    ...core,
    AgentCore: RecordingAgentCore,
    TaskInjectionSweeper: CapturingSweeper,
    getActiveProvider: () => ({
      id: 'p-active',
      name: 'active',
      type: 'openai-completions',
      providerType: 'openai',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      enabledModels: ['active-model'],
    }),
  }
})

const silent = { log() {}, warn() {}, error() {} }
let composition: Awaited<ReturnType<typeof createRuntimeComposition>>
let previousDataDir: string | undefined
let dataDir: string
let strand: string

beforeEach(async () => {
  previousDataDir = process.env.DATA_DIR
  dataDir = fs.mkdtempSync(path.join(process.env.DATA_DIR!, 'refusal-inj-'))
  process.env.DATA_DIR = dataDir
  captured.injected = []
  captured.skipDone = false
  captured.leadChunks = null
  captured.trailChunks = null
  captured.telegramSends = []
  composition = await createRuntimeComposition({ logger: silent })
  composition.db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (2, 'refusal-user', 'x', 'user')").run()
  const sessions = new SessionManager({ db: composition.db, memoryDir: path.join(dataDir, 'memory'), timeoutMinutes: 0 })
  strand = sessions.createThread('2', 'main', 'Refusal strand').id
})

afterEach(async () => {
  await composition?.stopBackgroundServices()
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function persistInjection(): string {
  const tasks = composition.getTaskRuntime().tasks
  const sessions = new SessionManager({ db: composition.db, memoryDir: path.join(dataDir, 'memory'), timeoutMinutes: 0 })
  const taskSession = sessions.createSession({ type: 'task', source: 'system', parentSessionId: strand })
  const task = tasks.create({ name: 'Refusal task', prompt: 'p', triggerType: 'agent', sessionId: taskSession.id, agentId: 'main' })
  tasks.update(task.id, { status: 'completed', resultStatus: 'completed' })
  return enqueueTaskInjection(composition.db, {
    taskId: task.id, kind: 'task_result', userId: 2, agentId: 'main', sessionId: strand,
    payload: '<task_injection>synthetic result</task_injection>',
  }).id
}

function row(id: string): { status: string; attempts: number; last_error: string | null } {
  return composition.db.prepare('SELECT status, attempts, last_error FROM task_injections WHERE id = ?').get(id) as {
    status: string; attempts: number; last_error: string | null
  }
}

async function withClient(run: (errorFrames: () => Record<string, unknown>[]) => Promise<void>): Promise<void> {
  const server = http.createServer()
  const { wss } = setupWebSocketChat(server, composition.db, null, undefined, composition.chatEventBus)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const frames: Record<string, unknown>[] = []
  try {
    const port = (server.address() as { port: number }).port
    const token = generateAccessToken({ userId: 2, username: 'refusal-user', role: 'user' })
    const ws = new WebSocket(`ws://localhost:${port}/ws/chat?token=${token}`)
    ws.on('message', data => { frames.push(JSON.parse(data.toString()) as Record<string, unknown>) })
    await new Promise<void>((resolve, reject) => { ws.on('open', () => resolve()); ws.on('error', reject) })
    await vi.waitFor(() => expect(frames.some(f => f.type === 'system')).toBe(true))
    await run(() => frames.filter(f => f.type === 'error'))
  } finally {
    for (const client of wss.clients) client.terminate()
    wss.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

const sweep = () => (captured.sweeper as SweeperType).sweepOnce()
const ageLastAttempt = (id: string) =>
  composition.db.prepare('UPDATE task_injections SET last_attempt_at = ? WHERE id = ?').run(new Date(Date.now() - 3600_000).toISOString(), id)

const refusalChunks: Array<[string, ChunkFactory]> = [
  ['runtime flag + rawError', injectionId =>
    withRawError<ResponseChunk>({ type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, injectionId } as ResponseChunk, `${MARKER} Cyber safeguards flagged this message`)],
  ['runtime flag, no rawError', injectionId =>
    ({ type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, injectionId }) as ResponseChunk],
  ['fixed notice only (no flag, no rawError): idempotent', injectionId =>
    ({ type: 'error', error: SAFETY_REFUSAL_NOTICE, injectionId }) as ResponseChunk],
  ['raw refusal text only (no flag)', injectionId =>
    withRawError<ResponseChunk>({ type: 'error', error: 'The model provider reported an error (error).', injectionId } as ResponseChunk, // The pi-ai diagnostic leads (review R2, blocker 2: a refusal sentence
    // QUOTED after other text is not a refusal); the marker trails it.
    `The model refused to complete the request. ${MARKER}`)],
]

describe('task injection ended by a safety refusal (review 2026-11-22)', () => {
  for (const [name, factory] of refusalChunks) {
    it(`${name}: abandoned once, notice shown once, sweeper never re-delivers`, async () => {
      captured.errorChunk = factory
      const id = persistInjection()
      await withClient(async errorFrames => {
        expect(await sweep()).toMatchObject({ redelivered: 1 })
        await vi.waitFor(() => expect(errorFrames()).toHaveLength(1))
        expect(row(id)).toMatchObject({ status: 'abandoned', last_error: 'safety_refusal' })

        ageLastAttempt(id)
        await sweep()
        await sweep()
        await new Promise(res => setTimeout(res, 50))

        expect(captured.injected).toEqual([id])
        expect(row(id).status).toBe('abandoned')
        const frames = errorFrames()
        expect(frames).toHaveLength(1)
        expect(frames[0]).toMatchObject({ type: 'error', error: SAFETY_REFUSAL_NOTICE, isTaskInjection: true })
        expect(JSON.stringify(frames)).not.toContain(MARKER)
      })
    })
  }

  it('counter-check: a non-refusal error stays pending and is re-delivered as before', async () => {
    captured.errorChunk = injectionId =>
      withRawError<ResponseChunk>({ type: 'error', error: 'The model provider reported an error (http_503).', injectionId } as ResponseChunk, '503 Service Unavailable')
    const id = persistInjection()
    await withClient(async errorFrames => {
      expect(await sweep()).toMatchObject({ redelivered: 1 })
      await vi.waitFor(() => expect(errorFrames()).toHaveLength(1))
      expect(row(id)).toMatchObject({ status: 'pending', attempts: 1, last_error: 'injection turn ended with an error chunk' })
      ageLastAttempt(id)
      expect(await sweep()).toMatchObject({ redelivered: 1 })
      await vi.waitFor(() => expect(errorFrames()).toHaveLength(2))
      expect(captured.injected).toEqual([id, id])
      expect(row(id)).toMatchObject({ status: 'pending', attempts: 2 })
      expect(errorFrames()[0]).toMatchObject({ error: 'The model provider reported an error (http_503).' })
    })
  })

  it('restart between the refusal error frame and done: abandoned at the error, never re-delivered (review R2, should 3)', async () => {
    captured.errorChunk = injectionId =>
      ({ type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, injectionId }) as ResponseChunk
    captured.skipDone = true
    const id = persistInjection()
    await withClient(async errorFrames => {
      expect(await sweep()).toMatchObject({ redelivered: 1 })
      await vi.waitFor(() => expect(errorFrames()).toHaveLength(1))
      // No `done` arrived: the row is already terminal.
      expect(row(id)).toMatchObject({ status: 'abandoned', last_error: 'safety_refusal' })
    })
    // "Restart": a fresh composition on the same data dir runs boot resume.
    await composition.stopBackgroundServices()
    captured.skipDone = false
    composition = await createRuntimeComposition({ logger: silent })
    ageLastAttempt(id)
    await sweep()
    await new Promise(res => setTimeout(res, 50))
    expect(captured.injected).toEqual([id])
    expect(row(id).status).toBe('abandoned')
  })

  it('the refusal notice is one typed error row in history and one Telegram message without actions (review R2, should 1)', async () => {
    captured.errorChunk = injectionId =>
      withRawError<ResponseChunk>({ type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, injectionId } as ResponseChunk, `Cyber safeguards flagged this message ${MARKER}`)
    const id = persistInjection()
    // No web client connected: the `auto` delivery rule sends to Telegram.
    expect(await sweep()).toMatchObject({ redelivered: 1 })
    await vi.waitFor(() => expect(captured.telegramSends).toHaveLength(1))
    ageLastAttempt(id)
    await sweep()
    await new Promise(res => setTimeout(res, 50))

    expect(captured.injected).toEqual([id])
    expect(captured.telegramSends).toEqual([[4242, `\u274C ${SAFETY_REFUSAL_NOTICE}`, undefined]])
    const rows = composition.db.prepare(
      "SELECT role, content, metadata FROM chat_messages WHERE session_id = ? AND metadata LIKE '%turn_error%'",
    ).all(strand) as Array<{ role: string; content: string; metadata: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].role).toBe('system')
    expect(rows[0].content).toBe(`\u274C ${SAFETY_REFUSAL_NOTICE}`)
    const meta = JSON.parse(rows[0].metadata) as Record<string, unknown>
    expect(meta).toMatchObject({ kind: 'turn_error', cause: 'refusal', error: SAFETY_REFUSAL_NOTICE, retryable: false })
    expect(meta.retryActionId).toBeUndefined()
    const all = JSON.stringify(composition.db.prepare('SELECT content, metadata FROM chat_messages').all())
    expect(all).not.toContain(MARKER)
    expect(JSON.stringify(captured.telegramSends)).not.toContain(MARKER)
  })

  it('counter-check: a non-refusal injection error writes no refusal row and sends nothing to Telegram', async () => {
    captured.errorChunk = injectionId =>
      withRawError<ResponseChunk>({ type: 'error', error: 'The model provider reported an error (http_503).', injectionId } as ResponseChunk, '503 Service Unavailable')
    persistInjection()
    expect(await sweep()).toMatchObject({ redelivered: 1 })
    await new Promise(res => setTimeout(res, 50))
    expect(captured.telegramSends).toEqual([])
    const rows = composition.db.prepare("SELECT id FROM chat_messages WHERE metadata LIKE '%\"cause\":\"refusal\"%'").all()
    expect(rows).toHaveLength(0)
  })

  it('review R3, blocker 3: a structured auth error whose raw text quotes a refusal stays pending, no refusal notice', async () => {
    captured.errorChunk = injectionId =>
      withRawError<ResponseChunk>({ type: 'error', errorClass: 'auth', error: 'The model provider reported an error (auth).', injectionId } as ResponseChunk, `The model refused to complete the request. ${MARKER}`)
    const id = persistInjection()
    expect(await sweep()).toMatchObject({ redelivered: 1 })
    await new Promise(res => setTimeout(res, 50))
    expect(row(id)).toMatchObject({ status: 'pending', attempts: 1, last_error: 'injection turn ended with an error chunk' })
    expect(captured.telegramSends).toEqual([])
    const rows = composition.db.prepare("SELECT id FROM chat_messages WHERE metadata LIKE '%\"cause\":\"refusal\"%'").all()
    expect(rows).toHaveLength(0)
  })

  it('review R3, blocker 3 counter-check: a structured safety_refusal class without flag is a refusal', async () => {
    captured.errorChunk = injectionId =>
      withRawError<ResponseChunk>({ type: 'error', errorClass: 'safety_refusal', error: SAFETY_REFUSAL_NOTICE, injectionId } as ResponseChunk, `opaque provider text ${MARKER}`)
    const id = persistInjection()
    expect(await sweep()).toMatchObject({ redelivered: 1 })
    await vi.waitFor(() => expect(captured.telegramSends).toHaveLength(1))
    expect(row(id)).toMatchObject({ status: 'abandoned', last_error: 'safety_refusal' })
  })

  const refusalWithRaw: ChunkFactory = injectionId =>
    withRawError<ResponseChunk>({ type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, injectionId } as ResponseChunk, `${MARKER} Cyber safeguards flagged this message`)
  const duplicateRefusal = (injectionId: string) =>
    [{ type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, injectionId }]
  const partialText = (injectionId: string) => [{ type: 'text', text: 'Synthetic partial response', injectionId }]

  it('review R3, should 1: text -> refusal -> refusal -> done broadcasts exactly one refusal frame', async () => {
    captured.leadChunks = partialText
    captured.errorChunk = refusalWithRaw
    captured.trailChunks = duplicateRefusal
    composition.setWebSocketChatPresenceChecker({ hasActiveWebSocket: () => true })
    const id = persistInjection()
    await withClient(async errorFrames => {
      expect(await sweep()).toMatchObject({ redelivered: 1 })
      await vi.waitFor(() => expect(row(id).status).toBe('abandoned'))
      await new Promise(res => setTimeout(res, 100))
      expect(errorFrames()).toHaveLength(1)
      expect(errorFrames()[0]).toMatchObject({ type: 'error', error: SAFETY_REFUSAL_NOTICE, isTaskInjection: true })
    })
    // Web client present, `auto` delivery: nothing on Telegram at all.
    expect(captured.telegramSends).toEqual([])
  })

  for (const partial of [false, true]) {
    it(`review R3, should 1: no web client, duplicate refusal, partial text ${partial}: Telegram gets only the notice, never a task answer`, async () => {
      if (partial) captured.leadChunks = partialText
      captured.errorChunk = refusalWithRaw
      captured.trailChunks = duplicateRefusal
      composition.setWebSocketChatPresenceChecker({ hasActiveWebSocket: () => false })
      const id = persistInjection()
      expect(await sweep()).toMatchObject({ redelivered: 1 })
      await vi.waitFor(() => expect(row(id).status).toBe('abandoned'))
      await new Promise(res => setTimeout(res, 50))
      expect(captured.telegramSends).toEqual([[4242, `\u274C ${SAFETY_REFUSAL_NOTICE}`, undefined]])
      const history = composition.db.prepare('SELECT role, content, metadata FROM chat_messages WHERE session_id = ? ORDER BY id')
        .all(strand) as Array<{ role: string; content: string; metadata: string | null }>
      const notices = history.filter(r => r.metadata?.includes('"cause":"refusal"'))
      expect(notices).toHaveLength(1)
      const answers = history.filter(r => r.metadata?.includes('task_injection_response'))
      if (partial) {
        // Kept, but visibly marked as incomplete (text and metadata).
        expect(injectionResponse.INCOMPLETE_REFUSAL_MARKER).toEqual(expect.any(String))
        expect(answers).toHaveLength(1)
        expect(answers[0].content).toBe(`Synthetic partial response\n\n${injectionResponse.INCOMPLETE_REFUSAL_MARKER}`)
        expect(JSON.parse(answers[0].metadata!)).toMatchObject({ type: 'task_injection_response', incomplete: 'safety_refusal', telegramDelivered: false })
      } else {
        expect(answers).toHaveLength(0)
      }
      expect(JSON.stringify({ history, sends: captured.telegramSends })).not.toContain(MARKER)
    })
  }

  it('review R3, should 1 counter-check: an ordinary injection answer still goes to Telegram with its task id, unmarked', async () => {
    captured.errorChunk = injectionId => ({ type: 'text', text: 'Synthetic completed response', injectionId }) as ResponseChunk
    composition.setWebSocketChatPresenceChecker({ hasActiveWebSocket: () => false })
    const id = persistInjection()
    expect(await sweep()).toMatchObject({ redelivered: 1 })
    await vi.waitFor(() => expect(captured.telegramSends).toHaveLength(1))
    expect(captured.telegramSends[0][1]).toBe('Synthetic completed response')
    expect(captured.telegramSends[0][2]).toEqual(expect.any(String))
    expect(row(id).status).toBe('delivered')
    const answer = composition.db.prepare("SELECT content, metadata FROM chat_messages WHERE session_id = ? AND metadata LIKE '%task_injection_response%'")
      .get(strand) as { content: string; metadata: string }
    expect(answer.content).toBe('Synthetic completed response')
    expect(JSON.parse(answer.metadata)).not.toHaveProperty('incomplete')
  })
})
