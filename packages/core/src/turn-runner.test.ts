import { publicProviderError } from './log-safe-error.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { initDatabase } from './database.js'
import { TurnRunner } from './turn-runner.js'
import { freezeEcoToolResult } from './eco-tool-freeze.js'
import type { TurnAgentLike, TurnEvent, TurnInfo } from './turn-runner.js'
import type { ResponseChunk, TurnErrorInfo } from './agent-runtime-types.js'
import { PROVIDER_STALL_KIND } from './provider-stall.js'
import type { ProviderStallMetadata } from './provider-stall.js'
import { TURN_ERROR_KIND, parseTurnErrorMetadata } from './turn-error.js'
import type { TurnErrorMetadata } from './turn-error.js'
import type { Database } from './database.js'
import { getInteractionTelemetry, resetInteractionTelemetry } from './interaction-telemetry.js'

const SESSION_ID = 'session-turn-runner'
const USER_ID = 7

interface ChatRow {
  role: string
  content: string
  metadata: string | null
}

function rows(db: Database): ChatRow[] {
  return db.prepare(
    'SELECT role, content, metadata FROM chat_messages WHERE session_id = ? ORDER BY id'
  ).all(SESSION_ID) as ChatRow[]
}

interface StallRow {
  id: number
  content: string
  metadata: ProviderStallMetadata
}

function stallRows(db: Database): StallRow[] {
  const all = db.prepare(
    'SELECT id, role, content, metadata FROM chat_messages WHERE session_id = ? ORDER BY id'
  ).all(SESSION_ID) as Array<{ id: number; role: string; content: string; metadata: string | null }>

  return all
    .map(r => ({ id: r.id, content: r.content, metadata: JSON.parse(r.metadata ?? '{}') as ProviderStallMetadata }))
    .filter(r => r.metadata.kind === PROVIDER_STALL_KIND)
}

interface ErrorRow {
  id: number
  content: string
  metadata: TurnErrorMetadata
}

function errorRows(db: Database): ErrorRow[] {
  const all = db.prepare(
    'SELECT id, role, content, metadata FROM chat_messages WHERE session_id = ? ORDER BY id'
  ).all(SESSION_ID) as Array<{ id: number; role: string; content: string; metadata: string | null }>

  return all
    .map(r => ({ id: r.id, role: r.role, content: r.content, metadata: parseTurnErrorMetadata(r.metadata) }))
    .filter((r): r is ErrorRow & { role: string } => r.metadata !== null)
}

function errorChunk(events: TurnEvent[]): ResponseChunk | undefined {
  return events
    .filter(e => e.type === 'chunk')
    .map(e => (e as { chunk: ResponseChunk }).chunk)
    .find(c => c.type === 'error')
}

function stallChunks(events: TurnEvent[]): ResponseChunk[] {
  return events
    .filter(e => e.type === 'chunk')
    .map(e => (e as { chunk: ResponseChunk }).chunk)
    .filter(c => c.type === 'stall_warning' || c.type === 'stall_resolved')
}

/** Points config lookups at an isolated `settings.json` for the test. */
function useSettingsFile(settings: Record<string, unknown>): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-turn-runner-'))
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'config', 'settings.json'), JSON.stringify(settings), 'utf-8')
  process.env.DATA_DIR = dir
}

function freshDb(): Database {
  const db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(USER_ID, 'tester', 'x')
  return db
}

/** An agent whose stream is driven manually so tests control chunk timing. */
function controllableAgent() {
  const queue: ResponseChunk[] = []
  const waiters: Array<() => void> = []
  let done = false
  let failure: Error | null = null

  const wake = () => { while (waiters.length) waiters.shift()!() }

  const push = (chunk: ResponseChunk) => { queue.push(chunk); wake() }
  const finish = () => { done = true; wake() }
  const fail = (err: Error) => { failure = err; wake() }

  const agent: TurnAgentLike = {
    sendMessage: async function* () {
      for (;;) {
        while (queue.length > 0) yield queue.shift()!
        if (failure) throw failure
        if (done) return
        await new Promise<void>((resolve) => { waiters.push(resolve) })
      }
    },
    abort: vi.fn(() => { done = true; wake() }),
  }

  return { agent, push, finish, fail }
}

function scriptedAgent(chunks: ResponseChunk[]): TurnAgentLike {
  return {
    sendMessage: async function* () {
      for (const chunk of chunks) yield chunk
    },
    abort: vi.fn(),
  }
}

/**
 * An agent that plays a different script per attempt (the last script repeats),
 * so retry behavior can be driven without timing games.
 */
function sequenceAgent(scripts: ResponseChunk[][]) {
  const calls: string[] = []
  const agent: TurnAgentLike = {
    sendMessage: async function* (): AsyncGenerator<ResponseChunk> {
      const script = scripts[Math.min(calls.length, scripts.length - 1)]!
      calls.push('sendMessage')
      for (const chunk of script) yield chunk
    },
    retryTurn: async function* (): AsyncGenerator<ResponseChunk> {
      const script = scripts[Math.min(calls.length, scripts.length - 1)]!
      calls.push('retryTurn')
      for (const chunk of script) yield chunk
    },
    abort: vi.fn(),
  }
  return { agent, calls }
}

/** First attempt hangs until aborted, later attempts play `followUp`. */
function stallingThenAnsweringAgent(followUp: ResponseChunk[]) {
  let attempts = 0
  let release: (() => void) | null = null
  const stream = async function* (): AsyncGenerator<ResponseChunk> {
    attempts++
    if (attempts === 1) {
      await new Promise<void>((resolve) => { release = resolve })
      return
    }
    for (const chunk of followUp) yield chunk
  }

  const agent: TurnAgentLike = {
    sendMessage: stream,
    retryTurn: stream,
    abort: vi.fn(() => { release?.() }),
  }
  return { agent, attempts: () => attempts }
}

function retryChunks(events: TurnEvent[]): ResponseChunk[] {
  return events
    .filter(e => e.type === 'chunk')
    .map(e => (e as { chunk: ResponseChunk }).chunk)
    .filter(c => c.type === 'retry_scheduled')
}

function collect(events: TurnEvent[]) {
  return (event: TurnEvent) => { events.push(event) }
}

function chunkTypes(events: TurnEvent[]): string[] {
  return events.filter(e => e.type === 'chunk').map(e => (e as { chunk: ResponseChunk }).chunk.type)
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

function startRunner(db: Database, agent: TurnAgentLike | null, overrides = {}) {
  return new TurnRunner({ db, getAgent: () => agent, ...overrides })
}

describe('TurnRunner', () => {
  it('replays the buffered partial turn to a consumer that attaches mid-turn, then continues live', async () => {
    const db = freshDb()
    const { agent, push, finish } = controllableAgent()
    const runner = startRunner(db, agent)

    const first: TurnEvent[] = []
    const detachFirst = runner.subscribe(USER_ID, collect(first))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })

    push({ type: 'thinking', thinking: 'Hmm,' })
    push({ type: 'text', text: 'Partial' })
    await waitFor(() => chunkTypes(first).length === 2)

    // The driving consumer disappears (page reload / socket drop).
    detachFirst()

    const late: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(late))

    // Replay: turn_start + both chunks so far, all flagged as replay.
    expect(late.map(e => e.type)).toEqual(['turn_start', 'chunk', 'chunk'])
    expect(late.every(e => e.replay === true)).toBe(true)
    expect(chunkTypes(late)).toEqual(['thinking', 'text'])
    // Every event (not only turn_start) names the thread it belongs to, so a
    // client with several open threads of one persona can route it.
    expect(late.every(e => e.sessionId === SESSION_ID)).toBe(true)

    // …and then live continuation on the same subscription.
    push({ type: 'text', text: ' rest' })
    push({ type: 'done' })
    finish()
    await waitFor(() => late.some(e => e.type === 'turn_end'))

    const liveTexts = late
      .filter(e => e.type === 'chunk' && !e.replay)
      .map(e => (e as { chunk: ResponseChunk }).chunk)
      .filter(c => c.type === 'text')
      .map(c => c.text)
    expect(liveTexts).toEqual([' rest'])

    // The turn kept running while nobody was attached, and the full response
    // (both halves) was persisted.
    const assistant = rows(db).filter(r => r.role === 'assistant' && !r.metadata)
    expect(assistant).toHaveLength(1)
    expect(assistant[0]!.content).toBe('Partial rest')
  })

  it('delivers identical streams to multiple concurrent subscribers', async () => {
    const db = freshDb()
    const runner = startRunner(db, scriptedAgent([
      { type: 'thinking', thinking: 'think' },
      { type: 'text', text: 'answer' },
      { type: 'done' },
    ]))

    const tabA: TurnEvent[] = []
    const tabB: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(tabA))
    runner.subscribe(USER_ID, collect(tabB))

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => tabA.some(e => e.type === 'turn_end'))

    expect(chunkTypes(tabA)).toEqual(['thinking', 'text', 'done'])
    expect(tabB).toEqual(tabA)
  })

  it('keeps the turn running and persists the response when every consumer detaches', async () => {
    const db = freshDb()
    const { agent, push, finish } = controllableAgent()
    const runner = startRunner(db, agent)

    const events: TurnEvent[] = []
    const detach = runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })

    push({ type: 'text', text: 'start' })
    await waitFor(() => chunkTypes(events).length === 1)
    detach()

    expect(runner.hasActiveTurn(USER_ID)).toBe(true)
    expect(agent.abort).not.toHaveBeenCalled()

    push({ type: 'text', text: '-end' })
    push({ type: 'done' })
    finish()
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const assistant = rows(db).filter(r => r.role === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0]!.content).toBe('start-end')
  })

  it('reports a live turn per session (strand_busy guard, SPEC 7.5b)', async () => {
    const db = freshDb()
    const { agent, push, finish } = controllableAgent()
    const runner = startRunner(db, agent)

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })

    push({ type: 'text', text: 'working' })
    await waitFor(() => chunkTypes(events).length === 1)

    expect(runner.hasActiveTurnInSession(USER_ID, SESSION_ID)).toBe(true)
    // A turn in ANOTHER strand of the same user must not block that strand.
    expect(runner.hasActiveTurnInSession(USER_ID, 'other-session')).toBe(false)
    expect(runner.hasActiveTurnInSession(999, SESSION_ID)).toBe(false)

    push({ type: 'done' })
    finish()
    await waitFor(() => !runner.hasActiveTurn(USER_ID))
    expect(runner.hasActiveTurnInSession(USER_ID, SESSION_ID)).toBe(false)
  })

  it('tells send_file_to_user whether a persisting turn carries this strand', async () => {
    const db = freshDb()
    const { agent, push, finish } = controllableAgent()
    const runner = startRunner(db, agent)

    // No turn yet: a file handed over now would never reach a row.
    expect(runner.hasPersistingTurnInSession(SESSION_ID)).toBe(false)

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    push({ type: 'text', text: 'working' })
    await waitFor(() => chunkTypes(events).length === 1)

    // Matched by strand id alone — the runner key differs per channel.
    expect(runner.hasPersistingTurnInSession(SESSION_ID)).toBe(true)
    expect(runner.hasPersistingTurnInSession('other-session')).toBe(false)

    push({ type: 'done' })
    finish()
    await waitFor(() => !runner.hasActiveTurn(USER_ID))
    expect(runner.hasPersistingTurnInSession(SESSION_ID)).toBe(false)
  })

  it('reports no carrier for a turn without a numeric user (channel that persists nothing)', async () => {
    const db = freshDb()
    const { agent, push, finish } = controllableAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe('tg:42', collect(events))
    runner.startTurn({ userId: null, agentUserId: 'tg:42', sessionId: SESSION_ID, text: 'hi' })
    push({ type: 'text', text: 'working' })
    await waitFor(() => chunkTypes(events).length === 1)

    // The transcript of such a turn writes nothing, so the tool must deliver
    // the file itself instead of trusting the turn.
    expect(runner.hasPersistingTurnInSession(SESSION_ID)).toBe(false)

    push({ type: 'done' })
    finish()
    await waitFor(() => !runner.hasActiveTurn('tg:42'))
  })

  it('persists thinking, tool and assistant rows in stream order', async () => {
    const db = freshDb()
    const runner = startRunner(db, scriptedAgent([
      { type: 'thinking', thinking: 'Hmm,' },
      { type: 'thinking', thinking: ' ok.' },
      { type: 'tool_call_start', toolName: 'search', toolCallId: 'tc-1', toolArgs: { q: 'x' } },
      { type: 'tool_call_end', toolName: 'search', toolCallId: 'tc-1', toolResult: { ok: true } },
      { type: 'text', text: 'Answer.' },
      { type: 'done' },
    ]))

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const persisted = rows(db)
    expect(persisted.map(r => r.role)).toEqual(['assistant', 'tool', 'assistant'])

    expect(JSON.parse(persisted[0]!.metadata!)).toEqual({ kind: 'thinking' })
    expect(persisted[0]!.content).toBe('Hmm, ok.')

    expect(persisted[1]!.content).toBe('Tool: search')
    expect(JSON.parse(persisted[1]!.metadata!)).toEqual({
      toolName: 'search',
      toolCallId: 'tc-1',
      toolArgs: { q: 'x' },
      toolResult: { ok: true },
      toolIsError: false,
    })

    expect(persisted[2]!.content).toBe('Answer.')
    expect(persisted[2]!.metadata).toBeNull()
  })

  it('names the persisted row and its card on the done chunk (S0-B/QW2)', async () => {
    const db = freshDb()
    resetInteractionTelemetry({ logger: null })
    const card = 'Pick:\n\n```offtangent\n{"block":"confirm","id":"c-1","question":"Go?",}\n```'
    const runner = startRunner(db, scriptedAgent([{ type: 'text', text: card }, { type: 'done' }]))
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const assistant = db.prepare("SELECT id FROM chat_messages WHERE session_id = ? AND role = 'assistant'").get(SESSION_ID) as { id: number }
    const done = events.filter(e => e.type === 'chunk').map(e => (e as { chunk: ResponseChunk }).chunk).find(c => c.type === 'done')
    expect(done).toEqual({ type: 'done', messageId: assistant.id, blockId: 'c-1' })
    // B1: the persisted fence parsed only after the repair pass (trailing comma).
    expect(getInteractionTelemetry().counters.web).toMatchObject({ parse_repaired: 1 })
  })

  it('keeps done bare when the turn persisted nothing (S0-B/QW2)', async () => {
    const db = freshDb()
    const runner = startRunner(db, scriptedAgent([{ type: 'done' }]))
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))
    const done = events.filter(e => e.type === 'chunk').map(e => (e as { chunk: ResponseChunk }).chunk).find(c => c.type === 'done')
    expect(done).toEqual({ type: 'done' })
  })

  it('emits and persists preamble tool calls ahead of the agent stream', async () => {
    const db = freshDb()
    const runner = startRunner(db, scriptedAgent([{ type: 'text', text: 'Answer.' }, { type: 'done' }]))
    const events: TurnEvent[] = []
    runner.subscribe(String(USER_ID), collect(events))

    runner.startTurn({
      userId: USER_ID,
      sessionId: SESSION_ID,
      text: 'hi',
      preambleToolCalls: [{ toolName: 'read_file', toolArgs: { path: '/x/SKILL.md' }, toolResult: { ok: true } }],
    })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    expect(chunkTypes(events)).toEqual(['tool_call_start', 'tool_call_end', 'text', 'done'])
    const persisted = rows(db)
    expect(persisted.map(r => r.role)).toEqual(['tool', 'assistant'])
    const meta = JSON.parse(persisted[0]!.metadata!)
    expect(meta).toMatchObject({ toolName: 'read_file', toolArgs: { path: '/x/SKILL.md' }, toolResult: { ok: true }, toolIsError: false })
    expect(meta.toolCallId).toMatch(/^preamble-/)
  })

  it('emits an attachment event and merges uploads into the assistant row metadata', async () => {
    const db = freshDb()
    const upload = {
      kind: 'file' as const,
      originalName: 'report.md',
      storedName: 'abc-report.md',
      relativePath: '2026/04/20/abc-report.md',
      urlPath: '/api/uploads/2026/04/20/abc-report.md',
      mimeType: 'text/markdown',
      size: 42,
    }
    const runner = startRunner(db, scriptedAgent([
      { type: 'tool_call_start', toolName: 'send_file_to_user', toolCallId: 'tc-1' },
      { type: 'tool_call_end', toolName: 'send_file_to_user', toolCallId: 'tc-1', toolResult: { details: { uploadedFile: upload } } },
      { type: 'text', text: 'Here you go.' },
      { type: 'done' },
    ]))

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'file please' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const attachments = events.filter(e => e.type === 'attachment')
    expect(attachments).toHaveLength(1)

    const assistantRow = rows(db).find(r => r.role === 'assistant')!
    const meta = JSON.parse(assistantRow.metadata!) as { files: Array<{ relativePath: string }> }
    expect(meta.files[0]!.relativePath).toBe(upload.relativePath)
  })

  it('writes a tool voice note onto the assistant row and hands it to the hook', async () => {
    const db = freshDb()
    const voiceNote = {
      url: '/api/uploads/2026/voice-note-7.ogg',
      mimeType: 'audio/ogg',
      seconds: 5.4,
      spokenChars: 64,
      sourceChars: 64,
      model: 'test-model',
      voice: 'test-voice',
      createdAt: '2026-09-24T21:00:00.000Z',
    }
    const seen: Array<{ messageId: number; voiceNote?: unknown }> = []
    const runner = startRunner(db, scriptedAgent([
      { type: 'tool_call_start', toolName: 'send_voice_message', toolCallId: 'tc-1' },
      { type: 'tool_call_end', toolName: 'send_voice_message', toolCallId: 'tc-1', toolResult: { details: { voiceNote } } },
      { type: 'text', text: 'Spoken it.' },
      { type: 'done' },
    ]), { onAssistantMessage: (message: { messageId: number; voiceNote?: unknown }) => { seen.push(message) } })

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'say it' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const assistantRow = rows(db).find(r => r.role === 'assistant' && r.content === 'Spoken it.')!
    const meta = JSON.parse(assistantRow.metadata!) as { voiceNote: { url: string } }
    expect(meta.voiceNote.url).toBe(voiceNote.url)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.voiceNote).toMatchObject({ url: voiceNote.url })
  })

  it('hands the channel of the turn to the assistant-message hook (clock skip, review K0-K2-5 #1)', async () => {
    const db = freshDb()
    const seen: Array<{ source?: string }> = []
    const runner = startRunner(db, scriptedAgent([
      { type: 'text', text: 'Antwort.' },
      { type: 'done' },
    ]), { onAssistantMessage: (message: { source?: string }) => { seen.push(message) } })

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'frag', source: 'clock' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    expect(seen).toHaveLength(1)
    expect(seen[0]!.source).toBe('clock')
  })

  it('keeps the caption of an attachment on the event and in the assistant row metadata', async () => {
    const db = freshDb()
    const upload = {
      kind: 'image' as const,
      originalName: 'chart.png',
      storedName: 'abc-chart.png',
      relativePath: '2026/09/14/abc-chart.png',
      urlPath: '/api/uploads/2026/09/14/abc-chart.png',
      mimeType: 'image/png',
      size: 4096,
      caption: 'Probe-Diagramm (400x300 PNG)',
    }
    const runner = startRunner(db, scriptedAgent([
      { type: 'tool_call_start', toolName: 'send_file_to_user', toolCallId: 'tc-1' },
      { type: 'tool_call_end', toolName: 'send_file_to_user', toolCallId: 'tc-1', toolResult: { details: { uploadedFile: upload, caption: upload.caption } } },
      { type: 'done' },
    ]))

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'chart please' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const attachment = events.find(e => e.type === 'attachment')
    expect(attachment && 'attachment' in attachment ? attachment.attachment.caption : undefined)
      .toBe('Probe-Diagramm (400x300 PNG)')

    const assistantRow = rows(db).find(r => r.role === 'assistant')!
    const meta = JSON.parse(assistantRow.metadata!) as { files: Array<{ caption?: string }> }
    expect(meta.files[0]!.caption).toBe('Probe-Diagramm (400x300 PNG)')
  })

  it('aborts the running turn, propagates the abort to the agent and still emits done', async () => {
    const db = freshDb()
    const { agent, push } = controllableAgent()
    const runner = startRunner(db, agent)

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })

    push({ type: 'thinking', thinking: 'half a thought' })
    await waitFor(() => chunkTypes(events).length === 1)

    expect(runner.abortTurn(USER_ID)).toBe(true)
    expect(agent.abort).toHaveBeenCalledTimes(1)
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    expect(chunkTypes(events)).toEqual(['thinking', 'done'])
    // Partial reasoning survives the abort so a reload shows what happened.
    const thinkingRow = rows(db).find(r => r.metadata?.includes('thinking'))
    expect(thinkingRow!.content).toBe('half a thought')
    // No assistant text was produced, so no empty assistant row is written.
    expect(rows(db).filter(r => r.role === 'assistant' && !r.metadata)).toHaveLength(0)

    expect(runner.abortTurn(USER_ID)).toBe(false)
  })

  it('reports an agent error as an error chunk followed by done', async () => {
    const db = freshDb()
    const runner = startRunner(db, {
      sendMessage: async function* (): AsyncGenerator<ResponseChunk> {
        yield { type: 'text', text: 'partial' }
        throw new Error('provider exploded')
      },
      abort: vi.fn(),
    })

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    expect(chunkTypes(events)).toEqual(['text', 'error', 'done'])
    const errorChunk = events.find(e => e.type === 'chunk' && e.chunk.type === 'error') as { chunk: ResponseChunk }
    // Review K0-K2-4 #2: a thrown error reaches the client as its class only.
    expect(errorChunk.chunk.error).toBe('Agent error: error')
  })

  it('does not replay or resurrect anything for a fresh runner over the same database', async () => {
    const db = freshDb()
    const { agent, push } = controllableAgent()
    const runner = startRunner(db, agent)

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    push({ type: 'thinking', thinking: 'mid-flight' })
    push({ type: 'text', text: 'partial answer' })
    await waitFor(() => rows(db).length === 1)

    const rowsBefore = rows(db).length

    // Simulate a backend restart: a brand-new runner over the same DB.
    const restarted = startRunner(db, agent)
    const events: TurnEvent[] = []
    restarted.subscribe(USER_ID, collect(events))

    expect(events).toEqual([])
    expect(restarted.hasActiveTurn(USER_ID)).toBe(false)
    expect(rows(db)).toHaveLength(rowsBefore)
  })

  it('replays a just-finished turn inside the retention window and nothing after it', async () => {
    const db = freshDb()
    const runner = startRunner(db, scriptedAgent([
      { type: 'text', text: 'done already' },
      { type: 'done' },
    ]), { completedTurnRetentionMs: 60_000 })

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const reconnect: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(reconnect))
    expect(reconnect.map(e => e.type)).toEqual(['turn_start', 'chunk', 'chunk', 'turn_end'])
    expect(reconnect.every(e => e.replay === true)).toBe(true)

    const expired = startRunner(db, scriptedAgent([{ type: 'done' }]), { completedTurnRetentionMs: 0 })
    expired.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !expired.hasActiveTurn(USER_ID))
    const nothing: TurnEvent[] = []
    expired.subscribe(USER_ID, collect(nothing))
    expect(nothing).toEqual([])
  })

  it('serializes concurrent turns for the same user', async () => {
    const db = freshDb()
    const seen: string[] = []
    const runner = startRunner(db, {
      sendMessage: async function* (_userId: string, text: string): AsyncGenerator<ResponseChunk> {
        seen.push(`start:${text}`)
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
        yield { type: 'text', text }
        yield { type: 'done' }
        seen.push(`end:${text}`)
      },
      abort: vi.fn(),
    })

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'one' })
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'two' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID), 2000)

    expect(seen).toEqual(['start:one', 'end:one', 'start:two', 'end:two'])
    expect(rows(db).map(r => r.content)).toEqual(['one', 'two'])
  })


  describe('stall watchdog', () => {
    const originalDataDir = process.env.DATA_DIR

    afterEach(() => {
      vi.useRealTimers()
      if (originalDataDir === undefined) delete process.env.DATA_DIR
      else process.env.DATA_DIR = originalDataDir
    })

    it('warns, persists a provider_stall row and resolves it in place when the provider recovers', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent, push, finish } = controllableAgent()
      const runner = startRunner(db, agent, {
        stallWarnMs: 30_000,
        stallAbortMs: 90_000,
        watchdogIntervalMs: 1_000,
      })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)

      // Nothing yet — the provider is merely slow, not stalled.
      await vi.advanceTimersByTimeAsync(29_000)
      expect(stallChunks(events)).toEqual([])

      await vi.advanceTimersByTimeAsync(2_000)
      const [warning] = stallChunks(events)
      expect(warning?.type).toBe('stall_warning')

      const persistedOnWarn = stallRows(db)
      expect(persistedOnWarn).toHaveLength(1)
      expect(persistedOnWarn[0]!.content).toContain('No visible output for')
      expect(persistedOnWarn[0]!.metadata.outcome).toBeNull()
      expect(persistedOnWarn[0]!.metadata.resolvedAt).toBeNull()
      expect(persistedOnWarn[0]!.metadata.durationMs).toBeGreaterThanOrEqual(30_000)
      // The row id travels on the chunk so live clients can update in place.
      expect(warning!.stall!.messageId).toBe(persistedOnWarn[0]!.id)

      push({ type: 'text', text: 'back' })
      await vi.advanceTimersByTimeAsync(1)

      const [, resolved] = stallChunks(events)
      expect(resolved?.type).toBe('stall_resolved')
      expect(resolved!.stall).toMatchObject({
        messageId: persistedOnWarn[0]!.id,
        startedAt: warning!.stall!.startedAt,
        outcome: 'recovered',
      })
      expect(resolved!.stall!.resolvedAt).toBeDefined()

      // Updated, not duplicated and not deleted.
      const persistedOnResolve = stallRows(db)
      expect(persistedOnResolve).toHaveLength(1)
      expect(persistedOnResolve[0]!.id).toBe(persistedOnWarn[0]!.id)
      expect(persistedOnResolve[0]!.metadata.outcome).toBe('recovered')
      expect(persistedOnResolve[0]!.metadata.durationMs).toBeGreaterThanOrEqual(31_000)
      expect(persistedOnResolve[0]!.content).toContain('Output resumed after')

      push({ type: 'done' })
      finish()
      await vi.advanceTimersByTimeAsync(1)
      expect(runner.hasActiveTurn(USER_ID)).toBe(false)
    })

    it('finalizes the stall row as aborted when the abort threshold is reached', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent } = controllableAgent()
      const runner = startRunner(db, agent, {
        stallWarnMs: 30_000,
        stallAbortMs: 90_000,
        watchdogIntervalMs: 1_000,
        // Retry behavior of a stall abort has its own test below.
        retryPolicy: { enabled: false },
      })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersByTimeAsync(31_000)
      expect(stallChunks(events).map(c => c.type)).toEqual(['stall_warning'])

      await vi.advanceTimersByTimeAsync(60_000)
      expect(chunkTypes(events)).toEqual(['stall_warning', 'stall_resolved', 'error', 'done'])

      const [, resolved] = stallChunks(events)
      expect(resolved!.stall!.outcome).toBe('aborted')
      expect(resolved!.stall!.durationMs).toBeGreaterThanOrEqual(90_000)

      const errorChunk = events.find(e => e.type === 'chunk' && e.chunk.type === 'error') as { chunk: ResponseChunk }
      expect(errorChunk.chunk.error).toContain('Provider stopped responding')
      expect(agent.abort).toHaveBeenCalled()

      const persisted = stallRows(db)
      expect(persisted).toHaveLength(1)
      expect(persisted[0]!.metadata.outcome).toBe('aborted')
      expect(persisted[0]!.metadata.resolvedAt).not.toBeNull()
      expect(persisted[0]!.content).toContain('attempt aborted by the watchdog')
    })

    it('takes warn/abort thresholds from the settings file when not overridden', async () => {
      useSettingsFile({ watchdog: { stallWarnMs: 5_000, stallAbortMs: 12_000 } })
      vi.useFakeTimers()

      const db = freshDb()
      const { agent } = controllableAgent()
      const runner = startRunner(db, agent, { watchdogIntervalMs: 1_000 })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersByTimeAsync(4_000)
      expect(stallChunks(events)).toEqual([])

      await vi.advanceTimersByTimeAsync(2_000)
      expect(stallChunks(events).map(c => c.type)).toEqual(['stall_warning'])

      await vi.advanceTimersByTimeAsync(7_000)
      expect(stallChunks(events).map(c => c.type)).toEqual(['stall_warning', 'stall_resolved'])
      expect(stallRows(db)[0]!.metadata.outcome).toBe('aborted')
    })
  })

  describe('auto-retry', () => {
    const originalDataDir = process.env.DATA_DIR

    afterEach(() => {
      vi.useRealTimers()
      if (originalDataDir === undefined) delete process.env.DATA_DIR
      else process.env.DATA_DIR = originalDataDir
    })

    it('restarts the turn on transient errors with 2s/4s backoff and discards the failed attempts', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'text', text: 'half an answer' }, { type: 'error', error: '429 Too Many Requests' }, { type: 'done' }],
        [{ type: 'thinking', thinking: 'second try' }, { type: 'error', error: '503 Service Unavailable' }, { type: 'done' }],
        [{ type: 'text', text: 'Finally.' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, {
        retryPolicy: { enabled: true, maxRetries: 3, baseDelayMs: 2_000 },
      })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)

      expect(retryChunks(events).map(c => c.retry)).toMatchObject([
        { attempt: 1, maxRetries: 3, delayMs: 2_000, error: publicProviderError('429 Too Many Requests') },
      ])
      expect(retryChunks(events)[0]!.text).toContain('retrying (1/3)')

      // A consumer attaching during the backoff must not rebuild the partial
      // answer of the attempt that was just thrown away.
      const reattached: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(reattached))
      expect(reattached.map(e => e.type)).toEqual(['turn_start', 'chunk'])
      expect(chunkTypes(reattached)).toEqual(['retry_scheduled'])

      // Nothing happens before the backoff elapses.
      await vi.advanceTimersByTimeAsync(1_900)
      expect(calls).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(200)
      expect(calls).toHaveLength(2)
      expect(retryChunks(events).map(c => c.retry!.delayMs)).toEqual([2_000, 4_000])

      await vi.advanceTimersByTimeAsync(4_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(chunkTypes(events)).toEqual([
        'text', 'retry_scheduled', 'thinking', 'retry_scheduled', 'text', 'done',
      ])
      // The restarts continue the transcript instead of re-sending the message.
      expect(calls).toEqual(['sendMessage', 'retryTurn', 'retryTurn'])

      // Only the successful attempt survives: no duplicate user message, no
      // half answer and no thinking block from the discarded attempts.
      expect(rows(db).map(r => ({ role: r.role, content: r.content }))).toEqual([
        { role: 'assistant', content: 'Finally.' },
      ])
    })

    it('real Eco: an auto-retry discard keeps the row frozen at tool birth (the retried attempt continues from its projection)', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const big = Array.from({ length: 400 }, (_, i) => ` ✓ src/row-${i}.test.ts (3 tests) ${i}ms`).join('\n') + '\nSYNTHETIC-RETRY-MIDDLE-FACT'
      const frozen = freezeEcoToolResult({
        db, sessionId: SESSION_ID, userId: USER_ID, ownerUserId: USER_ID, agentId: 'main', toolName: 'shell', toolCallId: 'tc-retry',
        args: { command: 'npm test' }, content: [{ type: 'text', text: big }], details: undefined, isError: false,
      })!
      expect(frozen).not.toBeNull()
      const toolResult = { content: frozen.content, details: frozen.details }
      const { agent, calls } = sequenceAgent([
        [
          { type: 'tool_call_start', toolCallId: 'tc-retry', toolName: 'shell', toolArgs: { command: 'npm test' } },
          { type: 'tool_call_end', toolCallId: 'tc-retry', toolName: 'shell', toolResult },
          { type: 'error', error: '503 Service Unavailable' }, { type: 'done' },
        ],
        [{ type: 'text', text: 'Done after retry.' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { enabled: true, maxRetries: 2, baseDelayMs: 1_000 } })
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_100)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))
      expect(calls).toEqual(['sendMessage', 'retryTurn'])
      // The frozen row (projection + raw original) survives the discard, exactly once.
      const toolRows = db.prepare("SELECT id, eco_original FROM chat_messages WHERE role = 'tool' AND json_extract(metadata, '$.toolCallId') = 'tc-retry'").all() as { id: number; eco_original: string | null }[]
      expect(toolRows).toHaveLength(1)
      expect(toolRows[0]!.id).toBe(frozen.eco.rowId)
      expect(toolRows[0]!.eco_original).toContain('SYNTHETIC-RETRY-MIDDLE-FACT')
      // Non-frozen rows of the failed attempt are still discarded as before.
      expect(rows(db).filter(r => r.role === 'assistant').map(r => r.content)).toEqual(['Done after retry.'])
    })

    it('waits the Retry-After the provider stated on a rate limit, capped at 60s', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'error', error: '429 rate_limit_error (retry-after: 17)' }, { type: 'done' }],
        [{ type: 'error', error: '429 rate_limit_error (retry-after: 9000)' }, { type: 'done' }],
        [{ type: 'text', text: 'Finally.' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, {
        retryPolicy: { enabled: true, maxRetries: 3, baseDelayMs: 2_000 },
      })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)

      // 17s stated beats the 2s curve: retrying after 2s would just burn
      // another slot of the same credential.
      expect(retryChunks(events)[0]!.retry!.delayMs).toBe(17_000)
      await vi.advanceTimersByTimeAsync(16_900)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(calls).toHaveLength(2)

      // An absurd 9000s is capped: a turn must not look hung for hours.
      expect(retryChunks(events)[1]!.retry!.delayMs).toBe(60_000)
      await vi.advanceTimersByTimeAsync(60_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))
      expect(calls).toEqual(['sendMessage', 'retryTurn', 'retryTurn'])
    })

    it('discards tool rows of a failed attempt', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent } = sequenceAgent([
        [
          { type: 'tool_call_start', toolName: 'search', toolCallId: 'tc-1' },
          { type: 'tool_call_end', toolName: 'search', toolCallId: 'tc-1', toolResult: { ok: true } },
          { type: 'error', error: 'fetch failed' },
        ],
        [{ type: 'text', text: 'answer' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 1, baseDelayMs: 1_000 } })

      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      // The tool row written by the discarded attempt is rolled back.
      expect(rows(db).map(r => ({ role: r.role, content: r.content }))).toEqual([
        { role: 'assistant', content: 'answer' },
      ])
    })

    it('re-emits preamble tool calls on the retried attempt so exactly one row survives', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent } = sequenceAgent([
        [{ type: 'error', error: 'fetch failed' }],
        [{ type: 'text', text: 'answer' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 1, baseDelayMs: 1_000 } })

      runner.startTurn({
        userId: USER_ID,
        sessionId: SESSION_ID,
        text: 'hi',
        preambleToolCalls: [{ toolName: 'read_file', toolArgs: { path: '/x/SKILL.md' }, toolResult: {} }],
      })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(rows(db).map(r => ({ role: r.role, content: r.content }))).toEqual([
        { role: 'tool', content: 'Tool: read_file' },
        { role: 'assistant', content: 'answer' },
      ])
    })

    it('retries a watchdog stall abort', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent, attempts } = stallingThenAnsweringAgent([
        { type: 'text', text: 'back from the dead' },
        { type: 'done' },
      ])
      const runner = startRunner(db, agent, {
        stallWarnMs: 30_000,
        stallAbortMs: 90_000,
        watchdogIntervalMs: 1_000,
        retryPolicy: { maxRetries: 3, baseDelayMs: 2_000 },
      })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(91_000)

      const [retry] = retryChunks(events)
      expect(retry?.retry).toMatchObject({ attempt: 1, delayMs: 2_000 })
      expect(retry!.retry!.error).toContain('Provider stopped responding')
      expect(agent.abort).toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(2_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(attempts()).toBe(2)
      expect(chunkTypes(events)).toEqual([
        'stall_warning', 'stall_resolved', 'retry_scheduled', 'text', 'done',
      ])
      // The stall notice is real history and stays, unlike the failed attempt.
      expect(stallRows(db)).toHaveLength(1)
      expect(rows(db).filter(r => r.role === 'assistant').map(r => r.content)).toEqual(['back from the dead'])
    })

    it('never retries a user abort', async () => {
      const db = freshDb()
      const { agent, push } = controllableAgent()
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 3, baseDelayMs: 1 } })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })

      push({ type: 'text', text: 'partial' })
      await waitFor(() => chunkTypes(events).length === 1)
      runner.abortTurn(USER_ID)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(chunkTypes(events)).toEqual(['text', 'done'])
      expect(retryChunks(events)).toEqual([])
    })

    it('fails fast on terminal provider errors', async () => {
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'error', error: 'insufficient_quota: You exceeded your current quota, please check your billing details' }],
        [{ type: 'text', text: 'never reached' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 3, baseDelayMs: 1 } })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(chunkTypes(events)).toEqual(['error', 'done'])
      expect(calls).toHaveLength(1)
      const error = events.find(e => e.type === 'chunk' && e.chunk.type === 'error') as { chunk: ResponseChunk }
      expect(error.chunk.error).toBe(publicProviderError('insufficient_quota: You exceeded your current quota, please check your billing details'))
      expect(error.chunk.error).not.toContain('billing')
    })

    it('retries a 507 / memory-ceiling failure of a local runner reloading its model', async () => {
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'error', error: '507 Insufficient Storage' }],
        [{ type: 'error', error: 'Model does not fit under the dynamic memory ceiling (40.0 GB)' }],
        [{ type: 'text', text: 'Reloaded.' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 3, baseDelayMs: 1 } })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(calls).toEqual(['sendMessage', 'retryTurn', 'retryTurn'])
      expect(chunkTypes(events)).toEqual(['retry_scheduled', 'retry_scheduled', 'text', 'done'])
    })

    it('fails fast on a 400 / 401 provider error', async () => {
      for (const failure of ['400 Bad Request: invalid tool schema', '401 Unauthorized: invalid api key']) {
        const db = freshDb()
        const { agent, calls } = sequenceAgent([
          [{ type: 'error', error: failure }],
          [{ type: 'text', text: 'never reached' }, { type: 'done' }],
        ])
        const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 3, baseDelayMs: 1 } })

        const events: TurnEvent[] = []
        runner.subscribe(USER_ID, collect(events))
        runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
        await waitFor(() => !runner.hasActiveTurn(USER_ID))

        expect(calls, failure).toHaveLength(1)
        expect(retryChunks(events), failure).toEqual([])
        expect(chunkTypes(events), failure).toEqual(['error', 'done'])
      }
    })

    it('ends in a terminal error chunk once the retry budget is exhausted', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'error', error: '502 Bad Gateway' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 2, baseDelayMs: 2_000 } })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.advanceTimersByTimeAsync(4_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(retryChunks(events).map(c => c.retry!.delayMs)).toEqual([2_000, 4_000])
      expect(chunkTypes(events)).toEqual(['retry_scheduled', 'retry_scheduled', 'error', 'done'])
      expect(calls).toHaveLength(3)
      const error = events.find(e => e.type === 'chunk' && e.chunk.type === 'error') as { chunk: ResponseChunk }
      expect(error.chunk.error).toBe('The model provider reported an error (http_502).')
    })

    it('takes the retry policy from the settings file when not overridden', async () => {
      useSettingsFile({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 500 } })
      vi.useFakeTimers()

      const db = freshDb()
      const { agent } = sequenceAgent([
        [{ type: 'error', error: 'socket hang up' }],
        [{ type: 'text', text: 'recovered' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent)

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)

      expect(retryChunks(events).map(c => c.retry)).toMatchObject([{ attempt: 1, maxRetries: 1, delayMs: 500 }])

      await vi.advanceTimersByTimeAsync(500)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))
      expect(chunkTypes(events)).toEqual(['retry_scheduled', 'text', 'done'])
    })

    it('does not retry when the policy is disabled in the settings file', async () => {
      useSettingsFile({ retry: { enabled: false } })
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'error', error: '429 Too Many Requests' }],
        [{ type: 'text', text: 'never reached' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent)

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(chunkTypes(events)).toEqual(['error', 'done'])
      expect(calls).toHaveLength(1)
    })

    it('ends the turn when the user aborts during the retry backoff', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent, calls } = sequenceAgent([
        [{ type: 'error', error: '500 internal error' }],
        [{ type: 'text', text: 'never reached' }, { type: 'done' }],
      ])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 3, baseDelayMs: 10_000 } })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)
      expect(retryChunks(events)).toHaveLength(1)

      runner.abortTurn(USER_ID)
      await vi.advanceTimersByTimeAsync(0)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(chunkTypes(events)).toEqual(['retry_scheduled', 'done'])
      expect(calls).toHaveLength(1)
    })
  })

  describe('manual retry', () => {
    it('continues the transcript instead of re-sending the user message', async () => {
      const db = freshDb()
      const { agent, calls } = sequenceAgent([[{ type: 'text', text: 'Second time lucky.' }, { type: 'done' }]])
      const runner = startRunner(db, agent)

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.retryTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(calls).toEqual(['retryTurn'])
      expect(chunkTypes(events)).toEqual(['text', 'done'])
      // The answer streams like a normal turn and no user row is duplicated:
      // the runner never writes one, and the agent continues the transcript.
      expect(rows(db).map(r => ({ role: r.role, content: r.content }))).toEqual([
        { role: 'assistant', content: 'Second time lucky.' },
      ])
    })

    it('falls back to a fresh prompt when the agent cannot continue', async () => {
      const db = freshDb()
      const agent = scriptedAgent([{ type: 'text', text: 'answer' }, { type: 'done' }])
      const runner = startRunner(db, agent)

      runner.retryTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(rows(db).map(r => r.content)).toEqual(['answer'])
    })
  })

  describe('terminal errors', () => {
    afterEach(() => { vi.useRealTimers() })

    it('persists a non-retryable provider error with its full text', async () => {
      const db = freshDb()
      const providerError = 'AuthenticationError: 401 Unauthorized — token refresh failed for provider "anthropic"'
      const runner = startRunner(db, scriptedAgent([{ type: 'error', error: providerError }]))

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      const persisted = errorRows(db)
      expect(persisted).toHaveLength(1)
      // Review K0-K2-4 #2: the row keeps the class (auth), never the provider text.
      expect(persisted[0]!.content).toContain(publicProviderError(providerError))
      expect(persisted[0]!.content).not.toContain('anthropic')
      expect(persisted[0]!.metadata).toMatchObject({
        kind: TURN_ERROR_KIND,
        cause: 'non_retryable',
        error: publicProviderError(providerError),
        attempts: 0,
        retryable: false,
      })
      expect(Date.parse(persisted[0]!.metadata.occurredAt)).not.toBeNaN()

      // The chunk mirrors the row (id + text), so live rendering and a history
      // reload produce the very same bubble.
      const chunk = errorChunk(events)!
      expect(chunk.error).toBe('The model provider reported an error (auth).')
      expect(chunk.text).toBe(persisted[0]!.content)
      expect(chunk.errorInfo).toMatchObject({
        messageId: persisted[0]!.id,
        cause: 'non_retryable',
        retryable: false,
      })
    })

    it('marks an exhausted retry budget as retryable in the persisted metadata', async () => {
      vi.useFakeTimers()
      const db = freshDb()
      const { agent } = sequenceAgent([[{ type: 'error', error: '502 Bad Gateway' }]])
      const runner = startRunner(db, agent, { retryPolicy: { maxRetries: 2, baseDelayMs: 1_000 } })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.advanceTimersByTimeAsync(2_000)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      const persisted = errorRows(db)
      expect(persisted).toHaveLength(1)
      expect(persisted[0]!.metadata).toMatchObject({
        cause: 'retry_exhausted',
        error: 'The model provider reported an error (http_502).',
        attempts: 2,
        retryable: true,
      })
      expect(persisted[0]!.content).toContain('after 2 retries')
      expect(errorChunk(events)!.errorInfo).toMatchObject({ cause: 'retry_exhausted', attempts: 2 })
    })

    it('replays the error notice to a consumer that attaches after the turn failed', async () => {
      const db = freshDb()
      const runner = startRunner(db, scriptedAgent([{ type: 'error', error: 'invalid_api_key' }]))

      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      // A page reload right after the failure: the reloaded client rebuilds the
      // bubble from the replay, keyed by the same persisted row id.
      const reconnect: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(reconnect))

      expect(chunkTypes(reconnect)).toEqual(['error', 'done'])
      expect(reconnect.every(e => e.replay === true)).toBe(true)
      expect(errorChunk(reconnect)!.errorInfo!.messageId).toBe(errorRows(db)[0]!.id)
    })

    it('hangs a retry action off the persisted error and announces the failure', async () => {
      const db = freshDb()
      const failures: Array<{ userId: number | null; sessionId: string; retryActionId?: string; messageId?: number }> = []
      const runner = startRunner(db, scriptedAgent([{ type: 'error', error: 'invalid_api_key' }]), {
        onTurnFailed: ({ turn, error }: { turn: TurnInfo; error: TurnErrorInfo }) => {
          failures.push({
            userId: turn.userId,
            sessionId: turn.sessionId,
            retryActionId: error.retryActionId,
            messageId: error.messageId,
          })
        },
      })

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      const persisted = errorRows(db)[0]!
      const retryActionId = persisted.metadata.retryActionId
      expect(retryActionId).toMatch(/^turn-retry-/)
      // Live chunk, persisted row and failure hook agree on the action id, so
      // the button is the same one before and after a reload.
      expect(errorChunk(events)!.errorInfo!.retryActionId).toBe(retryActionId)
      expect(failures).toEqual([{
        userId: USER_ID,
        sessionId: SESSION_ID,
        retryActionId,
        messageId: persisted.id,
      }])
    })

    it('does not persist an error row for a user abort', async () => {
      const db = freshDb()
      const { agent, push } = controllableAgent()
      const runner = startRunner(db, agent)

      const events: TurnEvent[] = []
      runner.subscribe(USER_ID, collect(events))
      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })

      push({ type: 'text', text: 'partial' })
      await waitFor(() => chunkTypes(events).length === 1)
      runner.abortTurn(USER_ID)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(errorRows(db)).toEqual([])
    })
  })

  it('surfaces a missing agent as a persisted error instead of hanging', async () => {
    const db = freshDb()
    const runner = startRunner(db, null)

    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    expect(chunkTypes(events)).toEqual(['error', 'done'])
    expect(errorRows(db)[0]!.metadata).toMatchObject({
      cause: 'agent_unavailable',
      error: 'Agent core not available',
      retryable: true,
    })
  })

  describe('lifecycle callbacks', () => {
    // Consumers use the pair as a gauge (active requests), so an unmatched end
    // would decrement a concurrently running turn.
    it('pairs onTurnStart with onTurnEnd even when the turn never reaches the agent', async () => {
      const db = freshDb()
      const started: TurnInfo[] = []
      const ended: TurnInfo[] = []
      const runner = startRunner(db, null, {
        onTurnStart: (turn: TurnInfo) => { started.push(turn) },
        onTurnEnd: (turn: TurnInfo) => { ended.push(turn) },
      })

      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(started.map(t => t.turnId)).toEqual(ended.map(t => t.turnId))
      expect(started).toHaveLength(1)
    })

    it('pairs the callbacks for a turn aborted before it started', async () => {
      const db = freshDb()
      const { agent } = controllableAgent()
      const started: TurnInfo[] = []
      const ended: TurnInfo[] = []
      const runner = startRunner(db, agent, {
        onTurnStart: (turn: TurnInfo) => { started.push(turn) },
        onTurnEnd: (turn: TurnInfo) => { ended.push(turn) },
      })

      runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
      runner.abortTurn(USER_ID)
      await waitFor(() => !runner.hasActiveTurn(USER_ID))

      expect(started.map(t => t.turnId)).toEqual(ended.map(t => t.turnId))
    })
  })

  it('drops the replay buffer of a completed turn once its retention window passed', async () => {
    const db = freshDb()
    const runner = startRunner(db, scriptedAgent([{ type: 'text', text: 'Hi' }]), {
      completedTurnRetentionMs: 10,
    })

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    const early: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(early))()
    expect(early.length).toBeGreaterThan(0)

    // Retention elapses without anyone attaching: the buffer must be released
    // instead of lingering until the next subscribe.
    await new Promise<void>((resolve) => { setTimeout(resolve, 30) })

    const late: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(late))()
    expect(late).toEqual([])
  })
})


/**
 * An agent with one manually driven stream PER SESSION. `abort(scope)` ends
 * only the stream of `scope.sessionId`, mirroring the runtime's session check,
 * so a test can see whether a stop leaked into another strand.
 */
function perSessionAgent() {
  interface Stream { queue: ResponseChunk[]; waiters: Array<() => void>; done: boolean }
  const streams = new Map<string, Stream>()
  const stream = (sessionId: string): Stream => {
    let s = streams.get(sessionId)
    if (!s) {
      s = { queue: [], waiters: [], done: false }
      streams.set(sessionId, s)
    }
    return s
  }
  const wake = (s: Stream) => { while (s.waiters.length) s.waiters.shift()!() }
  const started: string[] = []

  const agent: TurnAgentLike = {
    sendMessage: async function* (_userId, _text, _source, _attachments, _agentId, sessionId) {
      const s = stream(sessionId!)
      started.push(sessionId!)
      for (;;) {
        while (s.queue.length > 0) yield s.queue.shift()!
        if (s.done) return
        await new Promise<void>((resolve) => { s.waiters.push(resolve) })
      }
    },
    abort: vi.fn((scope?: { sessionId?: string }) => {
      for (const [id, s] of streams) {
        if (scope?.sessionId !== undefined && scope.sessionId !== id) continue
        s.done = true
        wake(s)
      }
    }),
  }

  return {
    agent,
    started,
    push: (sessionId: string, chunk: ResponseChunk) => { const s = stream(sessionId); s.queue.push(chunk); wake(s) },
    finish: (sessionId: string) => { const s = stream(sessionId); s.done = true; wake(s) },
  }
}

describe('TurnRunner strand-scoped abort', () => {
  const SESSION_A = 'session-strand-a'
  const SESSION_B = 'session-strand-b'
  const OTHER_USER = 8

  function sessionChunks(events: TurnEvent[], sessionId: string): string[] {
    return chunkTypes(events.filter(e => e.sessionId === sessionId))
  }

  it('stops only the turn of session A and leaves the same user\'s turn in session B running', async () => {
    const db = freshDb()
    const { agent, push, finish } = perSessionAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))

    // Different personas, so both turns stream at the same time.
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_A, explicitSessionId: SESSION_A, agentId: 'main', text: 'a' })
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_B, explicitSessionId: SESSION_B, agentId: 'coder', text: 'b' })
    push(SESSION_A, { type: 'text', text: 'A1' })
    push(SESSION_B, { type: 'text', text: 'B1' })
    await waitFor(() => sessionChunks(events, SESSION_A).length === 1 && sessionChunks(events, SESSION_B).length === 1)

    expect(runner.abortTurnInSession(USER_ID, SESSION_A)).toBe(true)
    expect(agent.abort).toHaveBeenCalledTimes(1)
    expect(agent.abort).toHaveBeenCalledWith({ sessionId: SESSION_A, agentId: 'main' })
    await waitFor(() => !runner.hasActiveTurnInSession(USER_ID, SESSION_A))

    expect(sessionChunks(events, SESSION_A)).toEqual(['text', 'done'])
    expect(runner.hasActiveTurnInSession(USER_ID, SESSION_B)).toBe(true)

    // B keeps streaming and ends normally, not as an abort.
    push(SESSION_B, { type: 'text', text: 'B2' })
    finish(SESSION_B)
    await waitFor(() => !runner.hasActiveTurn(USER_ID))
    expect(sessionChunks(events, SESSION_B)).toEqual(['text', 'text', 'done'])

    // Nothing left to stop in A.
    expect(runner.abortTurnInSession(USER_ID, SESSION_A)).toBe(false)
  })

  it('a parallel strand of the same persona starts at once, and stopping A leaves it running', async () => {
    const db = freshDb()
    const { agent, push, finish, started } = perSessionAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_A, explicitSessionId: SESSION_A, text: 'a' })
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_B, explicitSessionId: SESSION_B, text: 'b' })
    push(SESSION_A, { type: 'text', text: 'A1' })
    await waitFor(() => sessionChunks(events, SESSION_A).length === 1)
    // Execution chain per strand since 2026-11-22: B does not wait for A.
    await waitFor(() => started.includes(SESSION_B))
    expect(started).toEqual([SESSION_A, SESSION_B])
    expect(runner.hasActiveTurnInSession(USER_ID, SESSION_B)).toBe(true)

    expect(runner.abortTurnInSession(USER_ID, SESSION_A)).toBe(true)
    expect(agent.abort).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION_A }))
    expect(agent.abort).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION_B }))
    push(SESSION_B, { type: 'text', text: 'B1' })
    finish(SESSION_B)
    await waitFor(() => !runner.hasActiveTurn(USER_ID))

    expect(sessionChunks(events, SESSION_B)).toEqual(['text', 'done'])
  })

  it('stopping the queued turn of B does not touch the streaming turn of A', async () => {
    const db = freshDb()
    const { agent, push, finish, started } = perSessionAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_A, explicitSessionId: SESSION_A, text: 'a' })
    // Without an explicit strand (Telegram-style) B is a persona-wide barrier
    // and still queues behind A (strands with an id run in parallel since
    // 2026-11-22).
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_B, text: 'b' })
    push(SESSION_A, { type: 'text', text: 'A1' })
    await waitFor(() => sessionChunks(events, SESSION_A).length === 1)

    expect(runner.abortTurnInSession(USER_ID, SESSION_B)).toBe(true)
    // The queued B turn never reached the agent, so no runtime abort was due
    // for A's session.
    expect(agent.abort).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION_A }))
    expect(runner.hasActiveTurnInSession(USER_ID, SESSION_A)).toBe(true)

    push(SESSION_A, { type: 'text', text: 'A2' })
    finish(SESSION_A)
    await waitFor(() => !runner.hasActiveTurn(USER_ID))
    expect(sessionChunks(events, SESSION_A)).toEqual(['text', 'text', 'done'])
    expect(started).toEqual([SESSION_A])
  })

  it('never reaches the turns of another user, even with that user\'s session id', async () => {
    const db = freshDb()
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(OTHER_USER, 'other', 'x')
    const { agent, push, finish } = perSessionAgent()
    const runner = startRunner(db, agent)

    runner.startTurn({ userId: OTHER_USER, sessionId: SESSION_B, explicitSessionId: SESSION_B, text: 'b' })
    push(SESSION_B, { type: 'text', text: 'B1' })
    await waitFor(() => runner.hasActiveTurnInSession(OTHER_USER, SESSION_B))

    expect(runner.abortTurnInSession(USER_ID, SESSION_B)).toBe(false)
    expect(runner.abortTurnInSession(USER_ID, '')).toBe(false)
    expect(agent.abort).not.toHaveBeenCalled()
    expect(runner.hasActiveTurnInSession(OTHER_USER, SESSION_B)).toBe(true)

    finish(SESSION_B)
    await waitFor(() => !runner.hasActiveTurn(OTHER_USER))
  })

  it('abortTurn stays the global emergency stop and ends the turns of A and B', async () => {
    const db = freshDb()
    const { agent, push } = perSessionAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))

    runner.startTurn({ userId: USER_ID, sessionId: SESSION_A, explicitSessionId: SESSION_A, agentId: 'main', text: 'a' })
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_B, explicitSessionId: SESSION_B, agentId: 'coder', text: 'b' })
    push(SESSION_A, { type: 'text', text: 'A1' })
    push(SESSION_B, { type: 'text', text: 'B1' })
    await waitFor(() => sessionChunks(events, SESSION_A).length === 1 && sessionChunks(events, SESSION_B).length === 1)

    expect(runner.abortTurn(USER_ID)).toBe(true)
    await waitFor(() => !runner.hasActiveTurn(USER_ID))
    expect(sessionChunks(events, SESSION_A)).toEqual(['text', 'done'])
    expect(sessionChunks(events, SESSION_B)).toEqual(['text', 'done'])
  })
})

describe('TurnRunner — S1-B ask_user answer turn', () => {
  it('turn_start carries replyToInteractionId of the answered ask_user card', async () => {
    const db = freshDb()
    const { agent, finish } = controllableAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: '<interaction_answer id="ia_x" source="ask_user">\n</interaction_answer>', replyToInteractionId: 'ia_x', inputMode: 'answer' })
    await waitFor(() => events.some(e => e.type === 'turn_start'))
    expect(events.find(e => e.type === 'turn_start')).toMatchObject({ replyToInteractionId: 'ia_x' })
    finish()
    await waitFor(() => events.some(e => e.type === 'turn_end'))
  })

  it('an ordinary turn_start has no replyToInteractionId', async () => {
    const db = freshDb()
    const { agent, finish } = controllableAgent()
    const runner = startRunner(db, agent)
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, collect(events))
    runner.startTurn({ userId: USER_ID, sessionId: SESSION_ID, text: 'hi' })
    await waitFor(() => events.some(e => e.type === 'turn_start'))
    expect(events.find(e => e.type === 'turn_start')).not.toHaveProperty('replyToInteractionId')
    finish()
    await waitFor(() => events.some(e => e.type === 'turn_end'))
  })
})
