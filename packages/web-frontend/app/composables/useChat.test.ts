import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, type Ref } from 'vue'
import {
  applyAttachmentFrame,
  applySessionActivity,
  buildTurnRetryAction,
  isForeignFrame,
  mapHistoryRows,
  sessionErrorCodeOf,
  stripFailedAttempt,
  stripTrailingTurn,
  turnErrorFromHistoryMetadata,
  stallInfoFromHistoryMetadata,
  upsertErrorMessage,
  upsertStallMessage,
  useChat,
} from './useChat'
import type { ChatAttachment, ChatHistoryRow, ChatMessage, ChatStallInfo, ChatTurnErrorInfo, SessionActivity } from './useChat'

function msg(role: ChatMessage['role'], content: string): ChatMessage {
  return { role, content }
}

function stall(overrides: Partial<ChatStallInfo> = {}): ChatStallInfo {
  return {
    messageId: 42,
    startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 30_000,
    ...overrides,
  }
}

describe('stripTrailingTurn', () => {
  it('removes the partial turn rendered after the last user message', () => {
    const list = [
      msg('user', 'first question'),
      msg('assistant', 'first answer'),
      msg('user', 'second question'),
      msg('assistant', 'thinking…'),
      msg('tool', 'Tool: search'),
      msg('assistant', 'partial answer'),
    ]

    expect(stripTrailingTurn(list).map(m => m.content)).toEqual([
      'first question',
      'first answer',
      'second question',
    ])
  })

  it('keeps plain system messages that were interleaved into the running turn', () => {
    const list = [
      msg('user', 'question'),
      msg('system', 'Task aborted. No queued messages.'),
      msg('assistant', 'partial'),
    ]

    expect(stripTrailingTurn(list).map(m => m.role)).toEqual(['user', 'system'])
  })

  it('strips a stall notice together with the turn it belongs to', () => {
    const list: ChatMessage[] = [
      msg('user', 'question'),
      msg('assistant', 'thinking…'),
      { role: 'system', content: '⏳ Provider has not responded for 30s…', stallInfo: stall() },
      msg('assistant', 'partial'),
    ]

    expect(stripTrailingTurn(list).map(m => m.role)).toEqual(['user'])
  })

  it('strips a terminal error notice so the replay rebuilds it exactly once', () => {
    const list: ChatMessage[] = [
      msg('user', 'question'),
      msg('assistant', 'partial'),
      {
        id: 77,
        role: 'system',
        content: '❌ Provider error: 401 Unauthorized',
        errorInfo: {
          messageId: 77,
          cause: 'non_retryable',
          error: '401 Unauthorized',
          attempts: 0,
          retryable: false,
          occurredAt: '2026-01-01T00:00:00.000Z',
        },
      },
    ]

    expect(stripTrailingTurn(list).map(m => m.role)).toEqual(['user'])
  })
})

describe('stripFailedAttempt', () => {
  it('removes the partial answer of the discarded attempt', () => {
    const list = [
      msg('user', 'question'),
      msg('assistant', 'thinking…'),
      msg('tool', 'Tool: search'),
      msg('assistant', 'half an answer'),
    ]

    expect(stripFailedAttempt(list).map(m => m.content)).toEqual(['question'])
  })

  it('keeps stall notices, which stay part of the persisted history', () => {
    const list: ChatMessage[] = [
      msg('user', 'question'),
      { role: 'system', content: '⚠️ Provider stopped responding', stallInfo: stall({ outcome: 'aborted' }) },
      msg('assistant', 'half an answer'),
    ]

    expect(stripFailedAttempt(list).map(m => m.role)).toEqual(['user', 'system'])
  })

  it('stops at the user message of an earlier, completed turn', () => {
    const list = [
      msg('user', 'first question'),
      msg('assistant', 'first answer'),
      msg('user', 'second question'),
      msg('assistant', 'half an answer'),
    ]

    expect(stripFailedAttempt(list).map(m => m.content)).toEqual([
      'first question',
      'first answer',
      'second question',
    ])
  })
})

function turnError(overrides: Partial<ChatTurnErrorInfo> = {}): ChatTurnErrorInfo {
  return {
    messageId: 77,
    cause: 'non_retryable',
    error: '401 Unauthorized: API key expired',
    attempts: 0,
    retryable: false,
    occurredAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('upsertErrorMessage', () => {
  it('appends the terminal error as a system notice', () => {
    const updated = upsertErrorMessage(
      [msg('user', 'question')],
      turnError(),
      '❌ Provider error: 401 Unauthorized: API key expired',
    )

    expect(updated.map(m => m.role)).toEqual(['user', 'system'])
    expect(updated[1]!.content).toContain('401 Unauthorized')
    expect(updated[1]!.errorInfo?.cause).toBe('non_retryable')
    expect(updated[1]!.id).toBe(77)
  })

  it('updates the notice restored from history instead of duplicating it', () => {
    const fromHistory: ChatMessage[] = [
      msg('user', 'question'),
      { id: 77, role: 'system', content: 'old text', errorInfo: turnError() },
    ]

    const updated = upsertErrorMessage(fromHistory, turnError(), '❌ Provider error: 401 Unauthorized: API key expired')
    expect(updated).toHaveLength(2)
    expect(updated[1]!.content).toContain('401 Unauthorized')
  })

  it('appends an error that was not persisted', () => {
    const once = upsertErrorMessage([], turnError({ messageId: undefined }), 'boom')
    const twice = upsertErrorMessage(once, turnError({ messageId: undefined }), 'boom')
    expect(twice).toHaveLength(2)
  })

  it('hangs the retry button off the error notice', () => {
    const updated = upsertErrorMessage([], turnError({ retryActionId: 'turn-retry-1' }), 'boom')

    expect(updated[0]!.chatAction).toMatchObject({
      messageId: 'turn-retry-1',
      kind: 'turn_retry',
      refId: '77',
      actions: [{ actionId: 'retry' }],
    })
  })

  it('keeps an already-resolved retry resolved when the turn is replayed', () => {
    const resolved = upsertErrorMessage([], turnError({ retryActionId: 'turn-retry-1' }), 'boom')
    resolved[0]!.chatAction!.resolution = '🔄 Retrying…'

    const replayed = upsertErrorMessage(resolved, turnError({ retryActionId: 'turn-retry-1' }), 'boom')
    expect(replayed[0]!.chatAction?.resolution).toBe('🔄 Retrying…')
  })
})

describe('buildTurnRetryAction', () => {
  it('builds the button from the persisted action id', () => {
    expect(buildTurnRetryAction(turnError({ retryActionId: 'turn-retry-9' }), 'boom')).toEqual({
      messageId: 'turn-retry-9',
      kind: 'turn_retry',
      refId: '77',
      text: 'boom',
      actions: [{ actionId: 'retry', label: 'Retry', style: 'primary' }],
    })
  })

  it('omits the button for errors without a persisted row or action id', () => {
    expect(buildTurnRetryAction(turnError(), 'boom')).toBeUndefined()
    expect(buildTurnRetryAction(turnError({ messageId: undefined, retryActionId: 'x' }), 'boom')).toBeUndefined()
  })

  it('never offers Retry for a safety refusal, even with an action id (operator decision 2026-11-22)', () => {
    expect(buildTurnRetryAction(turnError({ cause: 'refusal', retryable: false, retryActionId: 'turn-retry-9' }), 'boom')).toBeUndefined()
  })
})

describe('turnErrorFromHistoryMetadata', () => {
  it('rebuilds the error details of a persisted turn_error row', () => {
    const info = turnErrorFromHistoryMetadata({
      kind: 'turn_error',
      cause: 'retry_exhausted',
      error: '502 Bad Gateway',
      attempts: 3,
      retryable: true,
      occurredAt: '2026-01-01T00:00:00.000Z',
    }, 12)

    expect(info).toEqual({
      messageId: 12,
      cause: 'retry_exhausted',
      error: '502 Bad Gateway',
      attempts: 3,
      retryable: true,
      occurredAt: '2026-01-01T00:00:00.000Z',
    })
  })

  it('ignores rows of other kinds', () => {
    expect(turnErrorFromHistoryMetadata({ kind: 'provider_stall' }, 1)).toBeNull()
    expect(turnErrorFromHistoryMetadata({}, 1)).toBeNull()
    expect(turnErrorFromHistoryMetadata(null, 1)).toBeNull()
  })

  it('keeps the refusal cause of a safety-filter row', () => {
    const info = turnErrorFromHistoryMetadata({ kind: 'turn_error', cause: 'refusal', error: 'notice', attempts: 0, retryable: false }, 4)
    expect(info).toMatchObject({ cause: 'refusal', retryable: false })
  })

  it('falls back to a non-retryable cause for unknown values', () => {
    const info = turnErrorFromHistoryMetadata({ kind: 'turn_error', cause: 'weird', error: 'boom' }, 3)
    expect(info).toMatchObject({ cause: 'non_retryable', attempts: 0, retryable: false })
  })

  it('restores the retry action id so the button survives a reload', () => {
    const info = turnErrorFromHistoryMetadata({
      kind: 'turn_error',
      error: 'boom',
      retryActionId: 'turn-retry-42',
    }, 5)
    expect(info?.retryActionId).toBe('turn-retry-42')
  })
})

describe('upsertStallMessage', () => {
  it('appends the warning before trailing streaming messages', () => {
    const list: ChatMessage[] = [
      msg('user', 'question'),
      { role: 'assistant', content: 'partial', streaming: true },
    ]

    const updated = upsertStallMessage(list, stall(), '⏳ Provider has not responded for 30s…')
    expect(updated.map(m => m.role)).toEqual(['user', 'system', 'assistant'])
    expect(updated[1]!.content).toContain('has not responded for 30s')
    expect(updated[1]!.stallInfo?.outcome).toBeUndefined()
  })

  it('updates the existing notice in place when the stall resolves', () => {
    const warned = upsertStallMessage([msg('user', 'question')], stall(), '⏳ Provider has not responded for 30s…')
    const resolved = upsertStallMessage(warned, stall({
      resolvedAt: '2026-01-01T00:00:45.000Z',
      durationMs: 45_000,
      outcome: 'recovered',
    }), '✅ Provider recovered after 45s of silence')

    expect(resolved).toHaveLength(2)
    expect(resolved[1]!.stallInfo?.outcome).toBe('recovered')
    expect(resolved[1]!.content).toContain('recovered after 45s')
  })

  it('matches a notice restored from history by its persisted row id', () => {
    const fromHistory: ChatMessage[] = [
      msg('user', 'question'),
      {
        id: 42,
        role: 'system',
        content: '⏳ Provider has not responded for 30s…',
        stallInfo: stall(),
      },
    ]

    const resolved = upsertStallMessage(
      fromHistory,
      stall({ durationMs: 60_000, outcome: 'aborted' }),
      '⚠️ Provider stopped responding — aborted after 60s of silence',
    )
    expect(resolved).toHaveLength(2)
    expect(resolved[1]!.content).toContain('stopped responding')
  })

  it('appends a notice that has no persisted row id', () => {
    const updated = upsertStallMessage([msg('user', 'question')], stall({ messageId: undefined }), 'stalled')
    expect(updated).toHaveLength(2)
    const twice = upsertStallMessage(updated, stall({ messageId: undefined }), 'stalled')
    expect(twice).toHaveLength(3)
  })
})

describe('applyAttachmentFrame', () => {
  const apk: ChatAttachment = {
    kind: 'file',
    originalName: 'offtangent-0.9.1.apk',
    storedName: 'abc-offtangent-0.9.1.apk',
    relativePath: '2026/09/15/abc-offtangent-0.9.1.apk',
    urlPath: '/api/uploads/2026/09/15/abc-offtangent-0.9.1.apk',
    mimeType: 'application/octet-stream',
    size: 5_342_668,
  }
  const shot: ChatAttachment = { ...apk, originalName: 'shot.png', kind: 'image', relativePath: '2026/09/15/def-shot.png' }

  it('merges the file into the answer the running turn is streaming', () => {
    const list: ChatMessage[] = [
      msg('user', 'send me the build'),
      { role: 'assistant', content: 'Here you go.', streaming: true },
    ]

    const result = applyAttachmentFrame(list, apk)

    expect(result).toHaveLength(2)
    expect(result[1]!.attachments?.map(a => a.relativePath)).toEqual([apk.relativePath])
  })

  it('opens a streaming bubble when the file arrives before the answer text', () => {
    const list: ChatMessage[] = [
      msg('user', 'send me the build'),
      { role: 'tool', content: 'Tool: send_file_to_user', toolData: { toolName: 'send_file_to_user', toolCallId: 'tc-1' } },
    ]

    const result = applyAttachmentFrame(list, apk)

    expect(result).toHaveLength(3)
    // Streaming, so the text chunks of the same turn land in this very bubble
    // — which is how the persisted row looks: one row, text plus files.
    expect(result[2]).toMatchObject({ role: 'assistant', content: '', streaming: true })
    expect(result[2]!.attachments).toEqual([apk])
  })

  it('does not glue a task-delivered file onto an old, unrelated answer', () => {
    const list: ChatMessage[] = [
      msg('user', 'what is the plan?'),
      { id: 41, role: 'assistant', content: 'The plan is ready.', timestamp: '2026-09-15T06:00:00.000Z' },
    ]

    const result = applyAttachmentFrame(list, apk, { messageId: 42 })

    expect(result[1]!.attachments).toBeUndefined()
    expect(result).toHaveLength(3)
    // The background task wrote its own row; the live bubble carries its id and
    // is finished, exactly like the row a reload brings back.
    expect(result[2]).toMatchObject({ id: 42, role: 'assistant', content: '' })
    expect(result[2]!.streaming).toBeFalsy()
    expect(result[2]!.attachments).toEqual([apk])
  })

  it('renders a file the transcript already carries exactly once', () => {
    const list: ChatMessage[] = [
      { id: 42, role: 'assistant', content: '', attachments: [apk] },
      { role: 'system', content: '⏱ Task running: build the app' },
    ]

    expect(applyAttachmentFrame(list, apk, { messageId: 42 })).toBe(list)
  })

  it('ignores a repeated broadcast of the same upload', () => {
    const list: ChatMessage[] = [{ role: 'assistant', content: 'Here you go.', streaming: true }]

    const once = applyAttachmentFrame(list, apk)
    expect(applyAttachmentFrame(once, apk)).toBe(once)
  })

  it('keeps collecting further files of the same turn', () => {
    const list: ChatMessage[] = [{ role: 'assistant', content: 'Two files:', streaming: true }]

    const result = applyAttachmentFrame(applyAttachmentFrame(list, apk), shot)

    expect(result[0]!.attachments?.map(a => a.originalName)).toEqual([apk.originalName, shot.originalName])
  })
})

describe('isForeignFrame', () => {
  it('treats every frame as ours in legacy mode (no thread bound)', () => {
    expect(isForeignFrame(null, 'sess-other')).toBe(false)
    expect(isForeignFrame(null, undefined)).toBe(false)
  })

  it('accepts frames of the bound thread and frames without a session id', () => {
    expect(isForeignFrame('sess-a', 'sess-a')).toBe(false)
    expect(isForeignFrame('sess-a', undefined)).toBe(false)
  })

  it('rejects frames of another thread', () => {
    expect(isForeignFrame('sess-a', 'sess-b')).toBe(true)
  })
})

describe('sessionErrorCodeOf', () => {
  it('recognises the three session binding failures', () => {
    expect(sessionErrorCodeOf({ type: 'error', code: 'session_not_found' })).toBe('session_not_found')
    expect(sessionErrorCodeOf({ type: 'error', code: 'session_agent_mismatch' })).toBe('session_agent_mismatch')
    expect(sessionErrorCodeOf({ type: 'error', code: 'session_forbidden' })).toBe('session_forbidden')
  })

  it('ignores provider/connection errors and non-error frames', () => {
    expect(sessionErrorCodeOf({ type: 'error', code: 'provider_down' })).toBeNull()
    expect(sessionErrorCodeOf({ type: 'error' })).toBeNull()
    expect(sessionErrorCodeOf({ type: 'done', code: 'session_forbidden' })).toBeNull()
  })
})

describe('applySessionActivity', () => {
  it('marks a session as running while its turn streams', () => {
    const activity = applySessionActivity({}, { type: 'text', sessionId: 'sess-a' })
    expect(activity).toEqual({ 'sess-a': { state: 'running' } })
  })

  it('records the queue position of a waiting turn', () => {
    const activity = applySessionActivity({}, { type: 'queued', sessionId: 'sess-b', position: 2 })
    expect(activity).toEqual({ 'sess-b': { state: 'queued', position: 2 } })
  })

  it('clears the session when the turn ends', () => {
    const running: Record<string, SessionActivity> = { 'sess-a': { state: 'running' } }
    expect(applySessionActivity(running, { type: 'done', sessionId: 'sess-a' })).toEqual({})
    expect(applySessionActivity(running, { type: 'error', sessionId: 'sess-a' })).toEqual({})
  })

  it('keeps the map identical for frames without a session id or without effect', () => {
    const before: Record<string, SessionActivity> = { 'sess-a': { state: 'running' } }
    expect(applySessionActivity(before, { type: 'text' })).toBe(before)
    expect(applySessionActivity(before, { type: 'pong', sessionId: 'sess-a' })).toBe(before)
    expect(applySessionActivity(before, { type: 'text', sessionId: 'sess-a' })).toBe(before)
  })
})

describe('mapHistoryRows', () => {
  it('keeps the file of a task-injection answer, which carries two metadata kinds at once', () => {
    const rows: ChatHistoryRow[] = [{
      id: 89533,
      role: 'assistant',
      content: '**Task fertig, APK ist oben.**',
      timestamp: '2026-09-15T07:56:37.000Z',
      session_id: 'strand-1',
      metadata: JSON.stringify({
        type: 'task_injection_response',
        telegramDelivered: false,
        files: [{
          kind: 'file',
          originalName: 'offtangent-0.9.1-subtask-tree.apk',
          storedName: 'abc-offtangent.apk',
          relativePath: '2026/09/15/abc-offtangent.apk',
          urlPath: '/api/uploads/2026/09/15/abc-offtangent.apk',
          mimeType: 'application/octet-stream',
          size: 5_579_536,
        }],
      }),
    }]

    const [message] = mapHistoryRows(rows)

    expect(message!.isTaskInjection).toBe(true)
    expect(message!.attachments?.map(a => a.originalName)).toEqual(['offtangent-0.9.1-subtask-tree.apk'])
  })

  it('rebuilds plain and tool messages from history rows', () => {
    const rows: ChatHistoryRow[] = [
      { id: 1, role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:00.000Z', session_id: 'sess-a' },
      {
        id: 2,
        role: 'tool',
        content: 'Tool: search',
        timestamp: '2026-01-01T00:00:01.000Z',
        session_id: 'sess-a',
        metadata: JSON.stringify({ toolName: 'search', toolCallId: 'call-1', toolArgs: { q: 'x' } }),
      },
      {
        id: 3,
        role: 'system',
        content: '',
        timestamp: '2026-01-01T00:00:02.000Z',
        session_id: 'sess-a',
        metadata: JSON.stringify({ type: 'session_divider', summary: 'we talked about roofs' }),
      },
    ]

    const mapped = mapHistoryRows(rows)
    expect(mapped.map(m => m.role)).toEqual(['user', 'tool', 'divider'])
    expect(mapped[1]!.toolData?.toolName).toBe('search')
    expect(mapped[2]!.content).toBe('we talked about roofs')
    expect(mapped[2]!.endedSessionId).toBe('sess-a')
  })

  it('renders rows of the same second in id order, not in the order they arrived', () => {
    // `chat_messages.timestamp` has second resolution: a quick exchange writes
    // several rows per second, and only `id` says which came first.
    const second = '2026-09-15T07:35:00.000Z'
    const rows: ChatHistoryRow[] = [
      { id: 12, role: 'assistant', content: 'meine antwort', timestamp: second, session_id: 's' },
      { id: 11, role: 'user', content: 'deine frage', timestamp: second, session_id: 's' },
      { id: 14, role: 'assistant', content: 'noch eine antwort', timestamp: second, session_id: 's' },
      { id: 13, role: 'user', content: 'noch eine frage', timestamp: second, session_id: 's' },
    ]

    expect(mapHistoryRows(rows).map(m => m.content)).toEqual([
      'deine frage',
      'meine antwort',
      'noch eine frage',
      'noch eine antwort',
    ])
  })

  it('does not mutate the array it was handed', () => {
    const rows: ChatHistoryRow[] = [
      { id: 2, role: 'user', content: 'b', timestamp: '2026-09-15T07:35:00.000Z', session_id: 's' },
      { id: 1, role: 'user', content: 'a', timestamp: '2026-09-15T07:35:00.000Z', session_id: 's' },
    ]
    mapHistoryRows(rows)
    expect(rows.map(r => r.id)).toEqual([2, 1])
  })

  it('carries the unambiguous timestamp straight through', () => {
    const rows: ChatHistoryRow[] = [{
      id: 1,
      role: 'user',
      content: 'hi',
      timestamp: '2026-09-15T06:15:53.000Z',
      timestampUtc: '2026-09-15T06:15:53.000Z',
      session_id: 's',
    }]
    expect(mapHistoryRows(rows)[0]!.timestamp).toBe('2026-09-15T06:15:53.000Z')
  })

  it('rebuilds a task card from the truncation metadata instead of a wall of text', () => {
    const rows: ChatHistoryRow[] = [{
      id: 7,
      role: 'system',
      content: '✅ Task completed: Long Report Task\n\nBuilt the thing…\n\n…5000 more characters — open the task card for the full report (task t-1).',
      timestamp: '2026-09-15T00:00:00.000Z',
      session_id: 'sess-a',
      metadata: JSON.stringify({
        type: 'task_result',
        taskId: 't-1',
        taskName: 'Long Report Task',
        taskResultStatus: 'completed',
        durationMinutes: 12,
        resultTruncated: true,
        resultFullLength: 5200,
      }),
    }]

    const mapped = mapHistoryRows(rows)
    expect(mapped[0]!.isTaskResult).toBe(true)
    expect(mapped[0]!.taskResultTaskId).toBe('t-1')
    expect(mapped[0]!.taskResultTruncated).toBe(true)
    expect(mapped[0]!.taskResultFullLength).toBe(5200)
    expect(mapped[0]!.content.length).toBeLessThan(400)
  })

  it('restores the answer of an interactive block from the message metadata', () => {
    const rows: ChatHistoryRow[] = [{
      id: 9,
      role: 'assistant',
      content: 'Your call.\n\n```offtangent\n{"block":"choice","id":"b1","question":"Hand this to Bob?","options":[{"id":"yes","label":"Hand over to Bob"},{"id":"stay","label":"Keep it here"}]}\n```',
      timestamp: '2026-09-15T00:00:00.000Z',
      session_id: 'sess-a',
      metadata: JSON.stringify({
        interactionAnswers: {
          b1: { blockId: 'b1', value: 'yes', label: 'Hand over to Bob', answeredAt: '2026-09-15T00:01:00.000Z', clientMessageId: 'c1', resumed: true },
        },
      }),
    }]

    const mapped = mapHistoryRows(rows)
    expect(mapped[0]!.interactionAnswers?.b1?.label).toBe('Hand over to Bob')
  })

  it('leaves a message without answers without an answer map', () => {
    const rows: ChatHistoryRow[] = [
      { id: 10, role: 'assistant', content: 'plain', timestamp: '2026-09-15T00:00:00.000Z', session_id: 'sess-a' },
    ]
    expect(mapHistoryRows(rows)[0]!.interactionAnswers).toBeUndefined()
  })
})

/*
 * Thread binding tests.
 *
 * `useChat` is a Nuxt composable: it relies on the auto-imported `useState`,
 * `useAuth`, `useApi` and `useRuntimeConfig`. We stub those as globals and swap
 * in a fake WebSocket so the real frame handling can be driven frame by frame.
 */

interface FakeSocket {
  readyState: number
  sent: string[]
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  onerror?: () => void
  send(data: string): void
  close(): void
}

let sockets: FakeSocket[] = []
let apiCalls: Array<{ path: string; options?: { method?: string; body?: unknown } }> = []
let apiResponder: (path: string, options?: { method?: string; body?: unknown }) => unknown

function currentSocket(): FakeSocket {
  const socket = sockets[sockets.length - 1]
  if (!socket) throw new Error('no socket was opened')
  return socket
}

function receive(frame: Record<string, unknown>) {
  currentSocket().onmessage?.({ data: JSON.stringify(frame) })
}

function sentFrames(): Array<Record<string, unknown>> {
  return currentSocket().sent.map(raw => JSON.parse(raw) as Record<string, unknown>)
}

function historyRow(id: number, role: ChatHistoryRow['role'], content: string): ChatHistoryRow {
  return { id, role, content, timestamp: `2026-01-01T00:00:0${id}.000Z`, session_id: 'sess-a' }
}

const globals = globalThis as unknown as Record<string, unknown>
const originalWebSocket = globals.WebSocket

beforeEach(() => {
  sockets = []
  apiCalls = []
  apiResponder = () => ({})

  const states = new Map<string, Ref<unknown>>()
  globals.useState = <T>(key: string, init: () => T): Ref<T> => {
    if (!states.has(key)) states.set(key, ref(init()) as Ref<unknown>)
    return states.get(key) as Ref<T>
  }
  globals.useAuth = () => ({ getAccessToken: () => 'test-token' })
  globals.useRuntimeConfig = () => ({ public: { apiBase: 'http://localhost:3000' } })
  globals.useApi = () => ({
    apiFetch: async (path: string, options?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, options })
      return apiResponder(path, options)
    },
  })

  class FakeWebSocket implements FakeSocket {
    static readonly OPEN = 1
    readyState = 1
    sent: string[] = []
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    onclose?: () => void
    onerror?: () => void
    constructor(readonly url: string) { sockets.push(this) }
    send(data: string) { this.sent.push(data) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globals.WebSocket = FakeWebSocket
})

afterEach(() => {
  useChat().disconnect()
  vi.clearAllTimers()
  globals.WebSocket = originalWebSocket
  delete globals.useState
  delete globals.useAuth
  delete globals.useRuntimeConfig
  delete globals.useApi
})

describe('useChat thread binding', () => {
  it('reads the thread transcript backwards by id and shows it ascending', async () => {
    // `before_id=latest` answers the newest 100 rows by id, descending; the
    // next page continues before the oldest id it got.
    const firstPage = Array.from({ length: 100 }, (_, i) => i === 0
      ? historyRow(101, 'assistant', 'last')
      : historyRow(101 - i, 'user', `m${101 - i}`))
    apiResponder = (path) => {
      if (path.includes('before_id=latest')) return { messages: firstPage, pagination: { hasMore: true } }
      if (path.includes('before_id=2&')) return { messages: [historyRow(1, 'user', 'm1')], pagination: { hasMore: false } }
      return { messages: [] }
    }

    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    await vi.waitFor(() => expect(chat.olderHistory.value).toBe('end'))

    expect(apiCalls).toHaveLength(2)
    expect(apiCalls[0]!.path).toContain('session_id=sess-a')
    expect(apiCalls[0]!.path).toContain('before_id=latest')
    expect(apiCalls[0]!.path).toContain('limit=100')
    expect(apiCalls[0]!.path).not.toContain('since_id')
    expect(apiCalls[0]!.path).not.toContain('page=')
    expect(apiCalls[1]!.path).toContain('before_id=2&')
    expect(chat.messages.value).toHaveLength(101)
    expect(chat.messages.value[0]!.content).toBe('m1')
    expect(chat.messages.value[100]!.content).toBe('last')
    expect(chat.boundSessionId.value).toBe('sess-a')
    expect(chat.sessionId.value).toBe('sess-a')
    expect(chat.loadingHistory.value).toBe(false)
  })

  it('sends the bound session id on the websocket frame', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    await chat.sendMessage('hello thread')

    // `clientMessageId` is the idempotency key every send now carries; it is
    // also what the server echoes in `message_ack` (sealed-secret hint).
    expect(sentFrames()).toEqual([
      { type: 'message', content: 'hello thread', sessionId: 'sess-a', agentId: 'coder', clientMessageId: expect.any(String) },
    ])
  })

  it('sends the bound session id as a multipart field for attachments', async () => {
    apiResponder = (path) => {
      if (path === '/api/chat/message') {
        return { message: { session_id: 'sess-a', role: 'user', content: 'with file', timestamp: '2026-01-01T00:00:00.000Z' } }
      }
      return { messages: [] }
    }
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    await chat.sendMessage('with file', [new File(['x'], 'note.txt', { type: 'text/plain' })])

    const upload = apiCalls.find(call => call.path === '/api/chat/message')
    const body = upload!.options!.body as FormData
    expect(body.get('sessionId')).toBe('sess-a')
    expect(body.get('agentId')).toBe('coder')
    expect(sentFrames()[0]).toMatchObject({ type: 'message', sessionId: 'sess-a', skipSave: true })
  })

  it('references a kept dictation recording as stored attachment instead of uploading it', async () => {
    const recording = { kind: 'file' as const, originalName: 'recording.webm', storedName: 'rec-1.webm', relativePath: 'uploads/rec-1.webm', urlPath: '/api/uploads/rec-1.webm', mimeType: 'audio/webm', size: 1234 }
    apiResponder = (path) => {
      if (path === '/api/chat/message') {
        return { message: { session_id: 'sess-a', role: 'user', content: 'spoken text', metadata: JSON.stringify({ files: [recording] }), timestamp: '2026-01-01T00:00:00.000Z' } }
      }
      return { messages: [] }
    }
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    await chat.sendMessage('spoken text', [], [recording])

    const upload = apiCalls.find(call => call.path === '/api/chat/message')
    const body = upload!.options!.body as FormData
    expect(JSON.parse(body.get('attachments') as string)).toEqual([recording])
    expect(body.getAll('files')).toEqual([])
    expect(body.get('content')).toBe('spoken text')
    expect(chat.messages.value.at(-1)!.attachments).toEqual([recording])
    expect(sentFrames()[0]).toMatchObject({ type: 'message', skipSave: true, attachments: [recording] })
  })

  it('shows the sealed-secret hint and the stored text after a message_ack', async () => {
    const chat = useChat()
    chat.connect()

    await chat.sendMessage('the pin is 4711')
    const key = sentFrames()[0]!.clientMessageId as string
    expect(typeof key).toBe('string')

    receive({
      type: 'message_ack',
      clientMessageId: key,
      sealed: [{ slug: 'pin-1', kind: 'pin' }],
      sealedContent: 'the pin is {{secret:pin-1}}',
    })

    const bubble = chat.messages.value.at(-1)!
    expect(bubble.role).toBe('user')
    expect(bubble.sealedCount).toBe(1)
    expect(bubble.content).toBe('the pin is {{secret:pin-1}}')
  })

  it('leaves a message untouched when the ack sealed nothing', async () => {
    const chat = useChat()
    chat.connect()

    await chat.sendMessage('plain hello')
    const key = sentFrames()[0]!.clientMessageId as string
    receive({ type: 'message_ack', clientMessageId: key, sealed: [] })

    const bubble = chat.messages.value.at(-1)!
    expect(bubble.sealedCount).toBeUndefined()
    expect(bubble.content).toBe('plain hello')
  })

  it('omits the session fields in legacy mode so the old flow is untouched', async () => {
    const chat = useChat()
    chat.connect()

    await chat.sendMessage('legacy hello')

    expect(sentFrames()).toEqual([{ type: 'message', content: 'legacy hello', clientMessageId: expect.any(String) }])
    expect(chat.boundSessionId.value).toBeNull()
  })

  it('keeps frames of other threads out of the open thread and bumps the activity signal', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    receive({ type: 'text', text: 'mine', sessionId: 'sess-a' })
    receive({ type: 'text', text: 'not mine', sessionId: 'sess-b' })
    receive({ type: 'done', sessionId: 'sess-b' })

    expect(chat.messages.value.map(m => m.content)).toEqual(['mine'])
    expect(chat.threadActivity.value).toBe(2)
    expect(chat.sessionActivity.value['sess-a']).toEqual({ state: 'running' })
    expect(chat.sessionActivity.value['sess-b']).toBeUndefined()
  })

  it('drops unowned task completions, but permits a known persona fallback', async () => {
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    receive({ type: 'task_completed', taskName: 'Unowned' })
    receive({ type: 'text', text: 'unknown', agentId: 'other' })
    expect(chat.messages.value).toEqual([])
    receive({ type: 'text', text: 'owned', agentId: 'coder' })
    expect(chat.messages.value.map(m => m.content)).toEqual(['owned'])
  })

  it('stops locally without requiring an unowned backend stop reply or done frame', async () => {
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    await chat.sendMessage('hello')
    expect(chat.isStreaming.value).toBe(true)
    chat.stopTask()
    expect(chat.isStreaming.value).toBe(false)
    expect(chat.turnProgress.value['sess-a']?.phase).toBe('aborted')
    expect(chat.turnProgress.value['sess-a']?.endedAt).toBeTypeOf('number')
    const stopped = chat.turnProgress.value['sess-a']
    receive({ type: 'system', text: 'Task aborted. No queued messages.' })
    expect(chat.turnProgress.value['sess-a']).toBe(stopped)
    expect(chat.messages.value.map(m => m.content)).toEqual(['hello'])
  })

  it('stops only the open strand and keeps the progress of a sister strand', async () => {
    const chat = useChat()
    await chat.openThread('sess-b', 'coder')
    chat.connect()
    await chat.sendMessage('long job in B')
    receive({ type: 'text', text: 'B is working', sessionId: 'sess-b', agentId: 'coder' })
    await chat.openThread('sess-a', 'coder')
    await chat.sendMessage('hello A')
    receive({ type: 'queued', position: 2, sessionId: 'sess-a', agentId: 'coder' })
    expect(chat.sessionActivity.value['sess-a']).toEqual({ state: 'queued', position: 2 })
    const progressB = chat.turnProgress.value['sess-b']
    expect(progressB?.endedAt).toBeUndefined()

    chat.stopTask()

    // The command names the open strand, so the backend stops A alone.
    expect(sentFrames().at(-1)).toEqual({ type: 'command', content: '/stop', sessionId: 'sess-a', agentId: 'coder' })
    expect(sentFrames().some(f => f.content === '/kill')).toBe(false)
    expect(chat.turnProgress.value['sess-a']?.phase).toBe('aborted')
    expect(chat.sessionActivity.value['sess-a']).toBeUndefined()
    expect(chat.queuePosition.value).toBeNull()
    expect(chat.isStreaming.value).toBe(false)
    // Strand B keeps running: its progress and activity are untouched.
    expect(chat.turnProgress.value['sess-b']).toBe(progressB)
    expect(chat.sessionActivity.value['sess-b']).toEqual({ state: 'running' })

    // B's turn still streams into its own state after the stop of A.
    receive({ type: 'done', sessionId: 'sess-b', agentId: 'coder' })
    expect(chat.turnProgress.value['sess-b']?.phase).toBe('done')
    expect(chat.sessionActivity.value['sess-b']).toBeUndefined()
  })

  it('does not install stale history after switching strands during a fetch', async () => {
    let release!: (value: unknown) => void
    apiResponder = (path) => path.includes('session_id=sess-a')
      ? new Promise(resolve => { release = resolve })
      : { messages: [{ ...historyRow(2, 'user', 'B'), session_id: 'sess-b' }] }
    const chat = useChat()
    const first = chat.openThread('sess-a', 'coder')
    await chat.openThread('sess-b', 'coder')
    release({ messages: [historyRow(1, 'user', 'A')] })
    await first
    expect(chat.messages.value.map(m => m.content)).toEqual(['B'])
  })

  it('catches up persisted interaction ids and artifacts after done', async () => {
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    receive({ type: 'text', text: 'answer', sessionId: 'sess-a' })
    apiResponder = () => ({ messages: [{ ...historyRow(9, 'assistant', 'answer'), artifacts: [{ id: 'artifact-1', title: 'Canvas' }] }] })
    receive({ type: 'done', sessionId: 'sess-a' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(chat.messages.value[0]?.id).toBe(9)
    expect(chat.messages.value[0]?.artifacts).toEqual([{ id: 'artifact-1', title: 'Canvas' }])
  })

  it('keeps artifacts of a turn the backend replays right after it ended', async () => {
    const persisted = [
      historyRow(1, 'user', 'older question'),
      historyRow(2, 'assistant', 'older answer'),
      historyRow(3, 'user', 'render a page'),
      { ...historyRow(4, 'assistant', 'Here it is'), artifacts: [{ id: 'artifact-html', title: 'Page' }] },
    ]
    apiResponder = () => ({ messages: persisted })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    // The backend replays a turn that finished less than a minute ago: the
    // stream frames carry no artifacts, only the persisted rows do.
    receive({ type: 'turn_replay_start', sessionId: 'sess-a' })
    receive({ type: 'text', text: 'Here it is', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    receive({ type: 'turn_replay_end', sessionId: 'sess-a' })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(chat.messages.value.map(m => m.content)).toEqual(['older question', 'older answer', 'render a page', 'Here it is'])
    expect(chat.messages.value[3]?.id).toBe(4)
    expect(chat.messages.value[3]?.artifacts).toEqual([{ id: 'artifact-html', title: 'Page' }])
    expect(chat.isStreaming.value).toBe(false)
  })

  it('keeps older history when a finished turn is replayed while the first history load is pending', async () => {
    const persisted = [
      historyRow(1, 'user', 'older question'),
      historyRow(2, 'assistant', 'older answer'),
      historyRow(3, 'user', 'render a page'),
      { ...historyRow(4, 'assistant', 'Here it is'), artifacts: [{ id: 'artifact-html', title: 'Page' }] },
    ]
    const pending: Array<(value: unknown) => void> = []
    apiResponder = () => new Promise(resolve => { pending.push(resolve) })
    const chat = useChat()
    chat.connect()
    const opening = chat.openThread('sess-a', 'coder')

    receive({ type: 'turn_replay_start', sessionId: 'sess-a' })
    receive({ type: 'text', text: 'Here it is', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    receive({ type: 'turn_replay_end', sessionId: 'sess-a' })

    // Answer every history request (the initial one and any catch-up), the
    // initial one last, so a stale response cannot win the race.
    await new Promise(resolve => setTimeout(resolve, 0))
    for (const resolve of pending.slice(1)) resolve({ messages: persisted })
    await new Promise(resolve => setTimeout(resolve, 0))
    pending[0]?.({ messages: persisted })
    await opening
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(chat.messages.value.map(m => m.content)).toEqual(['older question', 'older answer', 'render a page', 'Here it is'])
    expect(chat.messages.value[3]?.artifacts).toEqual([{ id: 'artifact-html', title: 'Page' }])
    expect(chat.loadingHistory.value).toBe(false)
  })

  it('does not install history in the middle of a replayed turn that is still running', async () => {
    apiResponder = () => ({ messages: [historyRow(1, 'user', 'question')] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    const callsBefore = apiCalls.length

    receive({ type: 'turn_replay_start', sessionId: 'sess-a' })
    receive({ type: 'text', text: 'partial', sessionId: 'sess-a' })
    receive({ type: 'turn_replay_end', sessionId: 'sess-a' })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(apiCalls.length).toBe(callsBefore)
    expect(chat.messages.value.map(m => m.content)).toEqual(['question', 'partial'])
    expect(chat.isStreaming.value).toBe(true)
  })

  it('review 2026-11-22 round 2 (reviewer test): multiple replays on one socket isolate the bound strand', async () => {
    apiResponder = () => ({ messages: [historyRow(1, 'user', 'original A')] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    receive({ type: 'turn_replay_start', sessionId: 'sess-a', agentId: 'coder' })
    receive({ type: 'text', text: 'partial A', sessionId: 'sess-a', agentId: 'coder' })
    receive({ type: 'turn_replay_end', sessionId: 'sess-a', agentId: 'coder' })
    const before = chat.messages.value.map(m => m.content)
    const progressA = chat.turnProgress.value['sess-a']
    expect(chat.isStreaming.value).toBe(true)
    receive({ type: 'turn_replay_start', sessionId: 'sess-b', agentId: 'coder' })
    receive({ type: 'text', text: 'B answer', sessionId: 'sess-b', agentId: 'coder' })
    receive({ type: 'done', sessionId: 'sess-b', agentId: 'coder' })
    receive({ type: 'turn_replay_end', sessionId: 'sess-b', agentId: 'coder' })
    expect(chat.messages.value.map(m => m.content)).toEqual(before)
    expect(chat.isStreaming.value).toBe(true)
    expect(chat.turnProgress.value['sess-a']).toBe(progressA)
    expect(chat.turnProgress.value['sess-b']?.phase).toBe('done')
  })


  it('makes a card answerable on done itself, before the history catch-up (S0-B/QW2)', async () => {
    let release!: (value: unknown) => void
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    receive({ type: 'thinking', text: 'hm', sessionId: 'sess-a' })
    receive({ type: 'text', text: 'answer', sessionId: 'sess-a' })
    apiResponder = () => new Promise(resolve => { release = resolve })
    receive({ type: 'done', sessionId: 'sess-a', messageId: 41, blockId: 'c-1' })
    const answer = chat.messages.value.find(m => !m.isThinking)
    const thinking = chat.messages.value.find(m => m.isThinking)
    expect(answer?.id).toBe(41)
    expect(answer?.streaming).toBe(false)
    expect(thinking?.id).toBeUndefined()
    release({ messages: [] })
  })

  it('counts an open card fence closed by a regular done (aborted turn) as stream_cut (S0-B review 6)', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    receive({ type: 'text', text: 'Intro\n\n```offtangent\n{"block":"choice",', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    await new Promise(resolve => setTimeout(resolve, 0))

    const cuts = apiCalls.filter(call => call.path === '/api/interactions/telemetry')
    expect(cuts).toHaveLength(1)
    expect(JSON.parse(String(cuts[0]!.options?.body))).toEqual({ channel: 'web', event: 'stream_cut' })
  })

  it('does not count a done without an open card fence as stream_cut', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()
    receive({ type: 'text', text: 'Intro\n\n```offtangent\n{"block":"confirm","id":"k","question":"Go?"}\n```', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(apiCalls.filter(call => call.path === '/api/interactions/telemetry')).toHaveLength(0)
  })

  it('tracks the queue position of another thread without touching the open one', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    receive({ type: 'queued', sessionId: 'sess-b', position: 3 })

    expect(chat.queuePosition.value).toBeNull()
    expect(chat.sessionActivity.value['sess-b']).toEqual({ state: 'queued', position: 3 })
  })

  it('shows the queue position of the open thread and clears it when the turn starts', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    receive({ type: 'queued', sessionId: 'sess-a', position: 2 })
    expect(chat.queuePosition.value).toBe(2)
    expect(chat.messages.value).toHaveLength(0)

    receive({ type: 'text', text: 'answer', sessionId: 'sess-a' })
    expect(chat.queuePosition.value).toBeNull()
  })

  it.each(['session_not_found', 'session_agent_mismatch', 'session_forbidden'])(
    'surfaces %s as a session error instead of a chat bubble',
    async (code) => {
      apiResponder = () => ({ messages: [] })
      const chat = useChat()
      await chat.openThread('sess-a', 'coder')
      chat.connect()

      receive({ type: 'error', code, error: 'nope', sessionId: 'sess-a' })

      expect(chat.sessionError.value).toBe(code)
      expect(chat.messages.value).toHaveLength(0)
      expect(chat.isStreaming.value).toBe(false)
    },
  )

  it('still renders provider errors as a bubble', async () => {
    apiResponder = () => ({ messages: [] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    receive({ type: 'error', error: '502 Bad Gateway', sessionId: 'sess-a' })

    expect(chat.sessionError.value).toBeNull()
    expect(chat.messages.value.map(m => m.role)).toEqual(['system'])
  })

  it('drops the binding when leaving the thread', async () => {
    apiResponder = () => ({ messages: [historyRow(1, 'user', 'hi')] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    expect(chat.messages.value).toHaveLength(1)

    chat.leaveThread()

    expect(chat.boundSessionId.value).toBeNull()
    expect(chat.boundAgentId.value).toBeNull()
    expect(chat.messages.value).toHaveLength(0)
  })

  // Strand to strand navigation: the page swap mounts the incoming chat view
  // (openThread B) before the outgoing one unmounts (leaveThread A). The late
  // leave must not unbind B, or B's history is discarded and stays "loading".
  it('keeps the incoming strand bound when the outgoing view leaves after it opened', async () => {
    apiResponder = () => ({ messages: [historyRow(1, 'user', 'A')] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')

    let release!: (value: unknown) => void
    apiResponder = () => new Promise(resolve => { release = resolve })
    const opening = chat.openThread('sess-b', 'coder')
    chat.leaveThread('sess-a')
    release({ messages: [{ ...historyRow(2, 'user', 'B'), session_id: 'sess-b' }] })
    await opening

    expect(chat.boundSessionId.value).toBe('sess-b')
    expect(chat.messages.value.map(m => m.content)).toEqual(['B'])
    expect(chat.loadingHistory.value).toBe(false)
  })

  it('still drops its own binding when the leaving strand is the bound one', async () => {
    apiResponder = () => ({ messages: [historyRow(1, 'user', 'hi')] })
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.leaveThread('sess-a')
    expect(chat.boundSessionId.value).toBeNull()
    expect(chat.messages.value).toHaveLength(0)
  })
})

/*
 * Long strands: a fake `GET /api/chat/history` with the backend's real
 * contract — cursor mode (`since_id`: ascending by id, at most `limit` rows),
 * backwards cursor (`before_id`: descending by id, `hasMore`) and page mode (newest first by timestamp, then id, `page`/`limit` offset) —
 * so the tests check what the user sees, not which mode the client picks.
 */
function fakeHistoryServer(store: ChatHistoryRow[]) {
  return (path: string) => {
    const url = new URL(path, 'http://localhost')
    if (url.pathname !== '/api/chat/history') return {}
    const session = url.searchParams.get('session_id')
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50))
    const rows = store.filter(row => !session || row.session_id === session)
    const since = url.searchParams.get('since_id')
    if (since !== null) {
      const after = rows.filter(row => row.id > Number(since)).sort((a, b) => a.id - b.id)
      return { messages: after.slice(0, limit), pagination: { page: 1, limit, total: after.length } }
    }
    const before = url.searchParams.get('before_id')
    if (before !== null) {
      const older = rows.filter(row => before === 'latest' || row.id < Number(before)).sort((a, b) => b.id - a.id)
      const batch = older.slice(0, limit)
      return { messages: batch, pagination: { page: 1, limit, total: older.length, hasMore: older.length > batch.length } }
    }
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1)
    const newestFirst = [...rows].sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id - a.id)
    return { messages: newestFirst.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length } }
  }
}

function syntheticRows(session: string, from: number, count: number): ChatHistoryRow[] {
  const roles: Array<ChatHistoryRow['role']> = ['user', 'assistant', 'tool', 'assistant']
  return Array.from({ length: count }, (_, i) => {
    const n = from + i
    return {
      id: n,
      role: roles[n % roles.length]!,
      content: `${session}-${n}`,
      timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
      session_id: session,
    }
  })
}

describe('useChat long strand history', () => {
  it('shows the newest message after switching back to a strand that grew while another strand was open', async () => {
    const store = [...syntheticRows('sess-a', 1, 1500), ...syntheticRows('sess-b', 5001, 20)]
    apiResponder = fakeHistoryServer(store)
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    expect(chat.messages.value.at(-1)?.content).toBe('sess-a-1500')

    await chat.openThread('sess-b', 'coder')
    // 300 rows land in strand A while strand B is open.
    store.push(...syntheticRows('sess-a', 6001, 300))
    await chat.openThread('sess-a', 'coder')

    expect(chat.messages.value.at(-1)?.content).toBe('sess-a-6300')
    expect(chat.loadingHistory.value).toBe(false)
    const ids = chat.messages.value.map(m => m.id!)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('keeps the newest rows when a finished turn re-syncs a strand longer than the load window', async () => {
    const store = syntheticRows('sess-a', 1, 1473)
    apiResponder = fakeHistoryServer(store)
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    store.push(...syntheticRows('sess-a', 1474, 2))
    receive({ type: 'text', text: 'answer', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    await vi.waitFor(() => expect(chat.messages.value.at(-1)?.content).toBe('sess-a-1475'))
  })

  it('surfaces a failed first page instead of leaving the strand loading', async () => {
    apiResponder = () => { throw new Error('network down') }
    const chat = useChat()
    await expect(chat.openThread('sess-a', 'coder')).rejects.toThrow('network down')
    expect(chat.loadingHistory.value).toBe(false)
  })

  it('renders the newest page at once and fills the initial window in the background', async () => {
    const store = syntheticRows('sess-a', 1, 1500)
    const server = fakeHistoryServer(store)
    let releaseOlder!: () => void
    const olderGate = new Promise<void>(resolve => { releaseOlder = resolve })
    apiResponder = async (path) => {
      if (!path.includes('before_id=latest')) await olderGate
      return server(path)
    }
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')

    // Page 1 is on screen while page 2 is still on its way.
    expect(chat.loadingHistory.value).toBe(false)
    expect(chat.messages.value).toHaveLength(100)
    expect(chat.messages.value.at(-1)?.content).toBe('sess-a-1500')
    expect(chat.olderHistory.value).toBe('loading')

    releaseOlder()
    await vi.waitFor(() => expect(chat.olderHistory.value).toBe('idle'))
    // Initial window: three pages, the older ones prepended in id order.
    expect(chat.messages.value).toHaveLength(300)
    expect(chat.messages.value[0]?.content).toBe('sess-a-1201')
    expect(chat.messages.value.at(-1)?.content).toBe('sess-a-1500')
  })

  it('loads older messages on demand until the start of the strand', async () => {
    const store = syntheticRows('sess-a', 1, 450)
    apiResponder = fakeHistoryServer(store)
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    await vi.waitFor(() => expect(chat.olderHistory.value).toBe('idle'))
    expect(chat.messages.value[0]?.content).toBe('sess-a-151')

    await chat.loadOlderHistory()
    expect(chat.messages.value[0]?.content).toBe('sess-a-51')
    expect(chat.olderHistory.value).toBe('idle')
    await chat.loadOlderHistory()
    expect(chat.messages.value[0]?.content).toBe('sess-a-1')
    expect(chat.messages.value).toHaveLength(450)
    expect(chat.olderHistory.value).toBe('end')
    const ids = chat.messages.value.map(m => m.id!)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('pages by id, so rows deleted or written while paging neither repeat nor vanish', async () => {
    const store = syntheticRows('sess-a', 1, 250)
    const server = fakeHistoryServer(store)
    let calls = 0
    apiResponder = (path) => {
      calls++
      // Between page 1 and 2: a new row lands, an already shown row is deleted.
      if (calls === 2) {
        store.push(...syntheticRows('sess-a', 251, 1))
        store.splice(store.findIndex(r => r.id === 200), 1)
      }
      return server(path)
    }
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    await vi.waitFor(() => expect(chat.olderHistory.value).toBe('end'))
    const ids = chat.messages.value.map(m => m.id!)
    expect(ids).toEqual(Array.from({ length: 250 }, (_, i) => i + 1))
  })

  it('shows a failed background page as a retryable state at the top, not as a broken strand', async () => {
    const store = syntheticRows('sess-a', 1, 1500)
    const server = fakeHistoryServer(store)
    let failOlder = true
    apiResponder = (path) => {
      if (failOlder && !path.includes('before_id=latest')) throw new Error('network down')
      return server(path)
    }
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    await vi.waitFor(() => expect(chat.olderHistory.value).toBe('error'))
    expect(chat.messages.value).toHaveLength(100)

    failOlder = false
    await chat.loadOlderHistory()
    expect(chat.olderHistory.value).toBe('idle')
    expect(chat.messages.value).toHaveLength(200)
  })

  it('makes a failed catch-up after done visible and retryable instead of swallowing it', async () => {
    const store = syntheticRows('sess-a', 1, 50)
    const server = fakeHistoryServer(store)
    let down = false
    apiResponder = (path) => {
      if (down) throw new Error('network down')
      return server(path)
    }
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    chat.connect()

    store.push(...syntheticRows('sess-a', 51, 2))
    down = true
    receive({ type: 'text', text: 'answer', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    await vi.waitFor(() => expect(chat.historySyncError.value).toBe(true))
    // The transcript stays usable: nothing was wiped.
    expect(chat.messages.value.at(-1)?.content).toBe('answer')

    down = false
    await chat.retryHistorySync()
    expect(chat.historySyncError.value).toBe(false)
    expect(chat.messages.value.at(-1)?.content).toBe('sess-a-52')
    expect(chat.messages.value).toHaveLength(52)
  })

  it('keeps the loaded older rows when the catch-up after done only reads the newest page', async () => {
    const store = syntheticRows('sess-a', 1, 450)
    apiResponder = fakeHistoryServer(store)
    const chat = useChat()
    await chat.openThread('sess-a', 'coder')
    await vi.waitFor(() => expect(chat.olderHistory.value).toBe('idle'))
    await chat.loadOlderHistory()
    await chat.loadOlderHistory()
    expect(chat.messages.value).toHaveLength(450)
    chat.connect()

    store.push(...syntheticRows('sess-a', 451, 2))
    receive({ type: 'text', text: 'answer', sessionId: 'sess-a' })
    receive({ type: 'done', sessionId: 'sess-a' })
    await vi.waitFor(() => expect(chat.messages.value.at(-1)?.content).toBe('sess-a-452'))
    expect(chat.messages.value).toHaveLength(452)
    expect(chat.messages.value[0]?.content).toBe('sess-a-1')
    expect(chat.olderHistory.value).toBe('end')
  })

  it('does not drop the history when a transcript frame arrives while the first page loads', async () => {
    const store = syntheticRows('sess-a', 1, 50)
    const server = fakeHistoryServer(store)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    apiResponder = async (path) => {
      if (path.includes('before_id=latest')) await firstGate
      return server(path)
    }
    const chat = useChat()
    chat.connect()
    const opening = chat.openThread('sess-a', 'coder')
    // A running turn of this strand streams while its history is in flight.
    receive({ type: 'text', text: 'streaming', sessionId: 'sess-a' })
    releaseFirst()
    await opening

    expect(chat.messages.value).toHaveLength(51)
    expect(chat.messages.value[0]?.content).toBe('sess-a-1')
    expect(chat.messages.value.at(-1)?.content).toBe('streaming')
  })
})

describe('shared feed websocket integration', () => {
  it('resynchronizes feed rows and unread count when the shared socket opens', async () => {
    apiResponder = (path) => path === '/api/feed/unread-count' ? { count: 4 } : { items: [{ id: 'missed', readAt: null }] }
    const chat = useChat()
    chat.connect()
    currentSocket().onopen?.()
    await new Promise(resolve => setTimeout(resolve, 0))
    const useState = globals.useState as <T>(key: string, init: () => T) => Ref<T>
    expect(useState('feed_items', () => []).value).toMatchObject([{ id: 'missed' }])
    expect(useState('feed_unread', () => 0).value).toBe(4)
    expect(apiCalls.map(call => call.path)).toContain('/api/feed?limit=200')
  })
  it.each(['item', 'feedItem'])('folds feed_item %s into shared feed state without adding a chat row or socket', (field) => {
    const chat = useChat()
    chat.connect()
    const before = chat.messages.value.length
    receive({ type: 'feed_item', [field]: { id: 'f-1', title: 'Report', kind: 'cron_report', readAt: null, body: null } })
    const state = (globals.useState as <T>(key: string, init: () => T) => Ref<T>)('feed_items', () => [])
    expect(state.value).toMatchObject([{ id: 'f-1' }])
    expect(chat.messages.value).toHaveLength(before)
    expect(sockets).toHaveLength(1)
  })
  it('folds the flat board_updated wire frame into the shared board signal', () => {
    const chat = useChat()
    chat.connect()
    const before = chat.messages.value.length

    receive({ type: 'board_updated', key: 'depot', revision: 7, asOf: '2026-09-25T20:00:00Z' })

    const signal = (globals.useState as <T>(key: string, init: () => T) => Ref<T>)('board_updated', () => null)
    expect(signal.value).toMatchObject({ key: 'depot', revision: 7, asOf: '2026-09-25T20:00:00Z' })
    expect(chat.messages.value).toHaveLength(before)
  })

  it('folds canvas_view_updated into the canvas signal without adding a chat row', () => {
    // The frame is the one the server really sends — the recorded fixture of
    // `canvas-view-live.test.ts`, loaded here instead of retyped.
    const frame = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../../../../docs/protocol/canvas-view-updated.frame.json'), 'utf8'),
    ) as Record<string, unknown>
    const canvasView = { ...(frame.canvasView as Record<string, unknown>), artifactId: 'art-1', messageId: 4711 }

    const chat = useChat()
    chat.connect()
    const before = chat.messages.value.length

    receive({ ...frame, messageId: 4711, canvasView })

    const signal = (globals.useState as <T>(key: string, init: () => T) => Ref<T>)('canvas_view_updated', () => null)
    expect(signal.value).toMatchObject({ update: { viewKey: 'front-wheel', revision: 1, note: 'measure spoke 25 first' }, seq: 1 })
    expect(chat.messages.value).toHaveLength(before)
  })

  it('retains the existing connection while shell navigation owns it', () => {
    const chat = useChat()
    const releaseDesktop = chat.retainConnection()
    const releaseMobile = chat.retainConnection()
    chat.disconnect()
    expect(currentSocket().readyState).toBe(1)
    expect(sockets).toHaveLength(1)
    releaseDesktop()
    expect(currentSocket().readyState).toBe(1)
    releaseMobile()
    expect(currentSocket().readyState).toBe(3)
    releaseMobile()
  })
})

describe('stallInfoFromHistoryMetadata (plan 2026-10-09-provider-silence)', () => {
  it('rebuilds a persisted stall row including the first-token phase', () => {
    expect(stallInfoFromHistoryMetadata({
      kind: 'provider_stall', startedAt: '2026-01-01T00:00:00.000Z', resolvedAt: '2026-01-01T00:00:45.000Z', durationMs: 45_000, outcome: 'recovered',
    }, 7)).toEqual({ messageId: 7, startedAt: '2026-01-01T00:00:00.000Z', resolvedAt: '2026-01-01T00:00:45.000Z', durationMs: 45_000, outcome: 'recovered' })
    expect(stallInfoFromHistoryMetadata({ kind: 'provider_stall', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 5_000, outcome: null, phase: 'first_token' }, 8))
      .toEqual({ messageId: 8, startedAt: '2026-01-01T00:00:00.000Z', resolvedAt: undefined, durationMs: 5_000, outcome: undefined, phase: 'first_token' })
  })

  it('treats an unknown stored outcome as unresolved instead of trusting it', () => {
    expect(stallInfoFromHistoryMetadata({ startedAt: 'x', durationMs: 'bad', outcome: 'exploded' }, 9))
      .toEqual({ messageId: 9, startedAt: 'x', resolvedAt: undefined, durationMs: 0, outcome: undefined })
  })
})
