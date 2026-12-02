import { WebSocketServer, WebSocket } from 'ws'
import type { Server } from 'node:http'
import type {
  CanvasViewUpdate,
  Database,
  UploadDescriptor,
  SlashCommandRegistry,
  SlashCommandPicker,
  VoiceNote,
} from '@axiom/core'
import { errorClass, isSlashCommandPicker, isSlashCommandAgentTurn, isSessionAccessError, sealText, supersedeOpenOnUserMessage, ASK_USER_TOOL_NAME } from '@axiom/core'
import type { InteractionRecord, SealedRef } from '@axiom/core'
import { parseTurnModelSelection } from './model-selection.js'
import { normalizeClientMessageId, normalizeSessionId, resolveAgentId } from './persona-request.js'
import type { TurnPreambleToolCall } from '@axiom/core'
import type { AgentCore, Capture, Decision, FeedItem, NowSetMode, ResponseChunk, RetryInfo, StallInfo, StrandProjectSuggestion, TurnErrorInfo, TurnEvent } from '@axiom/core'
import {
  TaskStore,
  ScheduledTaskStore,
  TurnRunner,
  toIsoUtc,
} from '@axiom/core'
import { resolveNowSetMode } from './now-set-limit.js'
import { buildWebChatSlashCommandRegistry } from './slash-commands.js'
import { verifyAccessToken } from './auth.js'
import type { JwtPayload } from './auth.js'
import { URL } from 'node:url'
import crypto from 'node:crypto'
import type { RuntimeMetrics } from './runtime-metrics.js'
import type { ChatEventBus, ChatEvent, StrandForkedFrame } from './chat-event-bus.js'
import { describeQueuedTurn, emitTurnQueued } from './turn-queue.js'
import type { ChatActionMessage, ChatActionRegistry } from './chat-actions.js'
import { registerTurnRetryChatChannel } from './turn-retry-chat.js'
import type { TurnRetryChatChannel } from './turn-retry-chat.js'

interface ChatMessage {
  modelProviderId?: string
  modelId?: string
  type: 'message' | 'command' | 'ping'
  content: string
  /** When true, skip saving to DB (message already persisted via HTTP upload) */
  skipSave?: boolean
  /** Upload descriptors for file attachments (passed when skipSave is true) */
  attachments?: UploadDescriptor[]
  /**
   * Fork multi-persona (Axiom-Companion M1): which persona this message is
   * for. Optional; the web UI never sends it and gets 'main'. Must name a
   * configured persona (a directory under /data/agents) or 'main'.
   */
  agentId?: string
  /**
   * Client-side idempotency key (Axiom-Companion M1). A retry after a lost
   * ack carries the same id and must neither persist a second row nor start
   * a second turn. Answered with a `message_ack` frame.
   */
  clientMessageId?: string
  /**
   * Offtangent Stufe 1: the thread this message belongs to. When set, that
   * session is activated explicitly (no topic-shift detection) and the turn
   * runs on its transcript. Omitted = legacy behaviour (one session per
   * user+persona, resolved heuristically).
   */
  sessionId?: string
}

interface ChatResponse {
  type: 'text' | 'thinking' | 'tool_call_start' | 'tool_call_end' | 'error' | 'done' | 'system' | 'external_user_message' | 'session_end' | 'session_summary' | 'task_completed' | 'task_failed' | 'task_question' | 'task_status_update' | 'task_started' | 'task_progress' | 'task_finished' | 'reminder' | 'pong' | 'attachment' | 'chat_action' | 'chat_action_resolved' | 'turn_replay_start' | 'turn_replay_end' | 'stall_warning' | 'stall_resolved' | 'retry_scheduled' | 'message_ack' | 'queued' | 'turn_queued' | 'capture_routed' | 'capture_needs_review' | 'now_set_changed' | 'feed_item' | 'board_updated' | 'strand_project_changed' | 'strand_forked' | 'voice_note' | 'canvas_view_updated' | 'interaction.pending' | 'interaction.open' | 'interaction.updated' | 'interaction.draft' | 'message.steered' | 'message.queued'
  text?: string
  /**
   * Machine-readable reason of an `error` frame that refused an explicit
   * thread: 'session_not_found' | 'session_agent_mismatch' |
   * 'session_forbidden'. Absent for all other errors.
   */
  code?: string
  /** For `turn_queued`: why the turn waits (additive, see ChatEvent.queueReason). */
  queueReason?: 'persona_queue' | 'provider_slot'
  /**
   * For `queued` / `turn_queued`: 1-based place of the accepted message in the
   * turn queue of ITS persona (queues are per persona since 2026-09-19). Only
   * sent when at least one other turn is ahead, so `position` is always >= 2.
   */
  position?: number
  /**
   * For `queued` / `turn_queued`: the turn of the same persona that has to
   * finish first, with its strand title when the user owns a titled strand
   * (plan 2026-09-19, D4). Null when nothing identifiable blocks the turn.
   */
  blockedBy?: { agentId: string; sessionId: string | null; title: string | null } | null
  /**
   * Persona attribution (fork multi-persona). Set on every turn frame, on
   * `external_user_message`, `session_end` and `message_ack` so a client that
   * talks to several personas over ONE socket can route each frame. Legacy
   * clients ignore it.
   */
  agentId?: string
  /**
   * For `message_ack`: the `chat_messages` row id the user message got (or
   * already had, when `duplicate` is true). Lets an offline outbox mark the
   * entry as delivered and use the id as its `since_id` cursor.
   *
   * For `attachment`: the row the file was already persisted on (background
   * task). Absent while the running turn's row does not exist yet.
   */
  messageId?: number
  /**
   * For `done`: id of the first answerable interaction block of the row named
   * by `messageId` (S0-B/QW2). Absent when the answer carries no card.
   */
  blockId?: string
  /**
   * For `voice_note`: the spoken version of the answer named by `messageId`.
   * Already persisted on that message, so a missed frame costs nothing.
   */
  voiceNote?: VoiceNote
  /**
   * For `canvas_view_updated`: the view that reached a new revision (strandId,
   * viewKey, revision, latestRevision, artifactId, title, note, messageId,
   * kind). See `ChatEvent.canvasView`.
   */
  canvasView?: CanvasViewUpdate
  /** For `interaction.open|updated|draft` (S1-A): the row of the `interactions` table. */
  interaction?: InteractionRecord | Omit<InteractionRecord, 'payload'>
  /** For `message_ack`: echoes the client's idempotency key. */
  clientMessageId?: string
  /**
   * S1-D: for `message.steered` the running turn the message went into as an
   * interjection; for `message.queued` the turn the message waits as.
   */
  turnId?: string
  /** S1-D, `message.queued`: the running turn the message waits for. */
  waitingForTurnId?: string | null
  /** For `message_ack`: true when this key was seen before and no new turn was started. */
  duplicate?: boolean
  /**
   * For `message_ack`: the message (photos without text) waits up to
   * `holdMs` for a follow-up in the same strand before its turn starts, so
   * a client can show "wartet" instead of a stuck bubble. Additive, absent
   * for every other message; legacy clients ignore it.
   */
  held?: boolean
  holdMs?: number
  /**
   * For `message_ack`: the secret handles the server created for this message
   * (plan 2026-09-26, step 1). Additive and omitted when empty, so a client
   * that does not know the field is unaffected.
   */
  sealed?: SealedRef[]
  /**
   * For `message_ack`: the stored text of the user message after sealing, i.e.
   * with `{{secret:<slug>}}` in place of every detected secret. Only sent when
   * `sealed` is non-empty, so a client can replace its optimistically rendered
   * bubble with exactly the text the server persisted (risk R7: the web view
   * shows the handle, not what was typed). Additive.
   */
  sealedContent?: string
  /**
   * For `message_ack`: when the server stored the row, as ISO-8601 UTC
   * (`2026-09-15T06:15:53.000Z`). The client renders its own bubble
   * optimistically with its local clock; replacing that with this value keeps
   * the bubble comparable to the rows a history load brings back. Absent only
   * when the row could not be read back. Legacy clients ignore it.
   */
  timestamp?: string
  /**
   * Auto-retry details (for `retry_scheduled`). Live-only status: the failed
   * attempt is discarded, so nothing about it is persisted.
   */
  retry?: RetryInfo
  /**
   * Provider-stall details (for `stall_warning` / `stall_resolved`). Carries
   * the `chat_messages` row id of the persisted notice so the client updates
   * the existing bubble in place instead of appending a second one.
   */
  stall?: StallInfo
  /**
   * Terminal-error details (for `error`). Present whenever the failure was
   * persisted as a chat row: it carries that row's id plus the machine-readable
   * cause, so the client renders the same error bubble live and after a reload.
   */
  errorInfo?: TurnErrorInfo
  /**
   * Interactive message with action buttons (e.g. an email waiting for
   * approval). Buttons are answered via `POST /api/chat/actions/:messageId`;
   * a `chat_action_resolved` for the same `messageId` replaces them with the
   * result, no matter which channel decided.
   */
  chatAction?: ChatActionMessage
  /**
   * Interactive picker payload (slash-command driven). When present on a
   * `system` message the frontend renders a button group; clicking a button
   * sends back `{ type: 'command', content: <option.command> }`, which the
   * server re-dispatches through the slash registry to produce the next
   * picker (or final confirmation).
   */
  picker?: SlashCommandPicker
  /** Uploaded file attached to the current assistant turn (for type='attachment') */
  attachment?: UploadDescriptor
  /** Streamed thinking delta (for type='thinking') */
  thinking?: string
  toolName?: string
  toolCallId?: string
  toolArgs?: unknown
  /** `interaction.pending` (S1-B): number of questions of the skeleton card. */
  questionCount?: number
  toolResult?: unknown
  toolIsError?: boolean
  error?: string
  sessionId?: string
  /**
   * For `session_end`: the id of the session that just ended. The frontend
   * tags the rendered divider with this so a late-arriving `session_summary`
   * (background /new flow) can be matched back to the correct divider. Sent
   * explicitly because the frontend cannot reliably know the active session
   * id on its own (it is not updated by normal messages or history load).
   */
  endedSessionId?: string
  /** The source channel (for external_user_message) */
  source?: string
  /** Sender display name (for external_user_message) */
  senderName?: string
  replyContext?: string
  /** Task ID (for task events) */
  taskId?: string
  /** Task name (for task events) */
  taskName?: string
  /** Task result summary (for task events) — capped preview, see task-result-card.ts */
  taskSummary?: string
  /** True when the summary was cut; the card offers "show all" */
  taskSummaryTruncated?: boolean
  /** Length of the full report in characters */
  taskSummaryFullLength?: number
  /** Task duration in minutes (for task events) */
  taskDurationMinutes?: number
  /** Total tokens used (for task events) */
  taskTokensUsed?: number
  /** Task trigger type (for task events) */
  taskTriggerType?: string
  /** Reminder message (for reminder events) */
  reminderMessage?: string
  /** Reminder/cronjob name (for reminder events) */
  reminderName?: string
  /** Cronjob ID (for reminder events) */
  cronjobId?: string
  /** Whether this message was also delivered to Telegram */
  telegramDelivered?: boolean
  /** Whether this is a task injection response */
  isTaskInjection?: boolean
  taskStatusContent?: string
  /** How long the task has been running, in minutes. */
  taskStatusRuntimeMinutes?: number
  /** Number of tool calls the task has made so far. */
  taskStatusToolCallCount?: number
  /** Approximate total tokens consumed by the task so far. */
  taskStatusTokensUsed?: number
  /**
   * Strand activity frames (`task_started` / `task_progress` /
   * `task_finished`): the node of the strand's task tree this frame is
   * about. `sessionId` is the resolved strand, `taskId` the node,
   * `taskParentId` the delegating task (null for a task the strand started).
   */
  taskParentId?: string | null
  taskProvider?: string | null
  taskModel?: string | null
  taskStatus?: string
  taskResultStatus?: string | null
  taskError?: string | null
  taskCreatedAt?: string
  taskStartedAt?: string | null
  taskCompletedAt?: string | null
  taskToolCallCount?: number
  /**
   * Live usage of the task (same numbers as `GET /api/strands/:id/tasks`
   * carries per node). Always sent on the three strand-activity frames.
   */
  taskPromptTokens?: number
  taskCompletionTokens?: number
  taskCacheRead?: number
  taskCacheWrite?: number
  taskEstimatedCost?: number
  /** Offtangent (SPEC 6.6): routing result of a capture (`capture_routed`, `capture_needs_review`). */
  capture?: Capture
  decision?: Decision
  /** Offtangent: the now set after a change, ordered by rank (`now_set_changed`). */
  strandIds?: string[]
  /** Offtangent (SPEC 6.6): the feed item that was just appended (`feed_item`). */
  item?: FeedItem
  /** Boards: key, revision and as_of of the board that was just republished. */
  key?: string
  revision?: number
  asOf?: string
  /** Offtangent Stufe 2: the strand's project or its open proposal changed. */
  projectId?: string | null
  projectSuggestion?: StrandProjectSuggestion | null
  /** Strand forks: the strand `fork_strand` just branched off `sessionId`. */
  fork?: StrandForkedFrame
}

interface SavedUserMessage {
  id: number
  /** True when a row with this (user, clientMessageId) already existed. */
  duplicate: boolean
  /** Persona the EXISTING row belongs to (only meaningful when `duplicate`). */
  agentId?: string
}

/**
 * Persist a user message. With a `clientMessageId` the insert is idempotent:
 * the partial UNIQUE index on (user_id, client_message_id) makes a retry hit
 * `ON CONFLICT DO NOTHING`, and we hand back the existing row instead.
 */
function saveUserMessage(
  db: Database,
  sessionId: string,
  userId: number,
  content: string,
  agentId: string,
  clientMessageId?: string,
): SavedUserMessage {
  if (clientMessageId) {
    const result = db.prepare(
      `INSERT INTO chat_messages (session_id, user_id, role, content, metadata, agent_id, client_message_id)
       VALUES (?, ?, 'user', ?, NULL, ?, ?)
       ON CONFLICT(user_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING`
    ).run(sessionId, userId, content, agentId, clientMessageId)
    if (result.changes === 1) {
      const id = Number(result.lastInsertRowid)
      supersedeOpenOnUserMessage(db, sessionId, userId, id)
      return { id, duplicate: false }
    }
    const existing = db.prepare(
      'SELECT id, agent_id FROM chat_messages WHERE user_id = ? AND client_message_id = ?'
    ).get(userId, clientMessageId) as { id: number; agent_id: string } | undefined
    if (!existing) throw new Error('chat_messages row vanished between conflicting insert and lookup')
    return { id: existing.id, duplicate: true, agentId: existing.agent_id }
  }

  const result = db.prepare(
    'INSERT INTO chat_messages (session_id, user_id, role, content, metadata, agent_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(sessionId, userId, 'user', content, null, agentId)
  const id = Number(result.lastInsertRowid)
  // Stale rule 1 at the persist point (review 1, finding 6).
  supersedeOpenOnUserMessage(db, sessionId, userId, id)
  return { id, duplicate: false }
}

/**
 * The persisted timestamp of a chat row, as ISO-8601 UTC.
 *
 * `chat_messages.timestamp` is written by SQLite as `2026-09-15 06:15:53` — UTC
 * without a zone marker — so it is normalized before it reaches a client.
 * Returns `undefined` when the row is unknown; the ack stays valid without it.
 */
function storedTimestamp(db: Database, messageId: number | undefined): string | undefined {
  if (messageId === undefined) return undefined
  const row = db.prepare('SELECT timestamp FROM chat_messages WHERE id = ?')
    .get(messageId) as { timestamp: string } | undefined
  return row ? toIsoUtc(row.timestamp) : undefined
}

/**
 * Idempotency keys for which THIS process already started a turn. Covers the
 * upload path (`skipSave`: the row was created by `POST /api/chat/message`,
 * so the DB cannot tell us whether the follow-up WS frame was seen). Bounded
 * FIFO; losing entries on restart is intended — a turn that died with the
 * process should be re-run when the client retries.
 */
class StartedTurnKeys {
  private readonly keys = new Set<string>()
  private readonly order: string[] = []
  constructor(private readonly capacity = 10_000) {}

  has(userId: number, clientMessageId: string): boolean {
    return this.keys.has(`${userId}:${clientMessageId}`)
  }

  add(userId: number, clientMessageId: string): void {
    const key = `${userId}:${clientMessageId}`
    if (this.keys.has(key)) return
    this.keys.add(key)
    this.order.push(key)
    while (this.order.length > this.capacity) {
      const oldest = this.order.shift()
      if (oldest) this.keys.delete(oldest)
    }
  }
}

export interface WebSocketChatResult {
  wss: WebSocketServer
  /** Check whether the given user ID has at least one active WebSocket connection */
  hasActiveWebSocket: (userId: number) => boolean
  /** The turn runner driving all web chat turns (shared across connections). */
  turnRunner: TurnRunner
}

/**
 * Set up WebSocket server for real-time chat
 */
export function setupWebSocketChat(
  server: Server,
  db: Database,
  getAgentCore: (() => AgentCore | null) | AgentCore | null,
  runtimeMetrics?: RuntimeMetrics,
  chatEventBus?: ChatEventBus,
  // Upstream 0.27.0 param order (positions 6/7) is preserved so its positional
  // callers/tests keep working: chatActions (retry buttons) + the shared,
  // process-wide TurnRunner (cross-channel turns, single retry runner).
  chatActions?: ChatActionRegistry | null,
  sharedTurnRunner?: TurnRunner,
  // Fork: web-side slash commands can switch the active provider. Appended
  // LAST so it does not shift upstream's positional arguments.
  onActiveProviderChanged?: () => void,
  /**
   * Now-set hooks (`offtangent.nowSetMode = 'auto'`): a user message changes
   * the activity ranking, so the computed set is re-read around the write and
   * broadcast when it changed. Injectable for tests; the defaults read
   * `settings.json` per message, like every other now-set reader.
   */
  nowSet?: { getNowSetMax?: () => number; getNowSetMode?: () => NowSetMode },
): WebSocketChatResult {
  const nowSetMode = nowSet?.getNowSetMode ?? (() => resolveNowSetMode())
  // Support both getter function and direct reference (backward compat)
  const resolveAgentCore = typeof getAgentCore === 'function' ? getAgentCore : () => getAgentCore
  const wss = new WebSocketServer({ noServer: true })

  // The runner owns the turn lifecycle (streaming, persistence, abort). This
  // handler only dispatches inbound messages into it and forwards its events,
  // which is what keeps a turn alive across socket drops and page reloads.
  // In the real process the runner is shared with Telegram (composition root);
  // a standalone setup gets its own so this module stays independently usable.
  let retryChannel: TurnRetryChatChannel | null = null
  const turnRunner = sharedTurnRunner ?? new TurnRunner({
    db,
    getAgent: () => resolveAgentCore(),
    onTurnStart: () => runtimeMetrics?.startRequest(),
    onTurnEnd: () => runtimeMetrics?.endRequest(),
    onTurnFailed: failure => retryChannel?.attachRetryAction(failure),
  })

  // Manual retry: the button lives on the persisted error row and is answered
  // through the chat-action registry, so it survives a reload and resolves for
  // every connected client at once. A shared runner already brought its own.
  if (chatActions && !sharedTurnRunner) {
    retryChannel = registerTurnRetryChatChannel({ chatActions, db, runner: turnRunner })
  }

  const slashRegistry: SlashCommandRegistry = buildWebChatSlashCommandRegistry()
  const taskStore = new TaskStore(db)
  const scheduledTaskStore = new ScheduledTaskStore(db)
  const startedTurnKeys = new StartedTurnKeys()

  // Handle upgrade requests for /ws/chat path
  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '', 'http://localhost').pathname
    if (pathname !== '/ws/chat') return

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request)
    })
  })

  // Track active connections
  const authenticatedClients = new Map<WebSocket, JwtPayload>()
  const clientSessions = new Map<WebSocket, string>()
  /** Unique connection ID per WebSocket (to avoid echoing messages back to sender) */
  const connectionIds = new Map<WebSocket, string>()
  /** Lookup: userId -> set of connected WebSockets */
  const userClients = new Map<number, Set<WebSocket>>()
  /** Turn-runner unsubscribe handles, one per authenticated connection. */
  const turnSubscriptions = new Map<WebSocket, () => void>()

  /**
   * Attach a connection to its user's turn stream. Subscribing replays the
   * active turn's buffer first (flagged `replay`), which is what makes a page
   * reload mid-turn look seamless.
   */
  function attachToTurns(ws: WebSocket, userId: number): void {
    turnSubscriptions.get(ws)?.()
    const detach = turnRunner.subscribe(userId, (event) => forwardTurnEvent(ws, event))
    turnSubscriptions.set(ws, detach)
  }

  wss.on('connection', (ws, req) => {
    // Try to authenticate from query parameter
    let user: JwtPayload | null = null

    if (req.url) {
      try {
        const url = new URL(req.url, 'http://localhost')
        const token = url.searchParams.get('token')
        if (token) {
          user = verifyAccessToken(token)
        }
      } catch {
        // ignore URL parse errors
      }
    }

    if (user) {
      authenticatedClients.set(ws, user)
      const connId = crypto.randomBytes(8).toString('hex')
      connectionIds.set(ws, connId)
      // Session ID is resolved lazily from SessionManager on the first message.
      // We deliberately do NOT generate a temporary placeholder here — every
      // session ID must come from SessionManager (UUID, registered in `sessions`).

      // Track by userId
      if (!userClients.has(user.userId)) {
        userClients.set(user.userId, new Set())
      }
      userClients.get(user.userId)!.add(ws)

      sendMessage(ws, { type: 'system', text: 'Authenticated' })
      attachToTurns(ws, user.userId)
    }

    const handleFrame = async (data: WebSocket.RawData): Promise<void> => {
      let parsed: ChatMessage

      try {
        parsed = JSON.parse(data.toString())
      } catch {
        sendMessage(ws, { type: 'error', error: 'Invalid JSON message' })
        return
      }
      if (!parsed || typeof parsed !== 'object') {
        sendMessage(ws, { type: 'error', error: 'Invalid JSON message' })
        return
      }
      // A client may leave out an empty `content` (the Android app serializes
      // with `encodeDefaults = false`, so the `skipSave` frame of a photo sent
      // without text carries no `content` at all). Every later step treats
      // `content` as a string; without this the frame died in
      // `parsed.content.startsWith('/')` and the photos never got a turn.
      if (typeof parsed.content !== 'string') parsed = { ...parsed, content: '' }

      // Handle auth via first message if not already authenticated
      if (!authenticatedClients.has(ws)) {
        if (parsed.type === 'message' && parsed.content) {
          // Try to use content as JWT token
          const tokenUser = verifyAccessToken(parsed.content)
          if (tokenUser) {
            authenticatedClients.set(ws, tokenUser)
            const connId = crypto.randomBytes(8).toString('hex')
            connectionIds.set(ws, connId)
            // Session ID resolved lazily from SessionManager on first message.

            // Track by userId
            if (!userClients.has(tokenUser.userId)) {
              userClients.set(tokenUser.userId, new Set())
            }
            userClients.get(tokenUser.userId)!.add(ws)

            sendMessage(ws, { type: 'system', text: 'Authenticated' })
            attachToTurns(ws, tokenUser.userId)
            return
          }
        }
        sendMessage(ws, { type: 'error', error: 'Not authenticated. Send JWT token first or connect with ?token=<jwt>' })
        return
      }

      const currentUser = authenticatedClients.get(ws)!

      // Respond to heartbeat pings immediately
      if (parsed.type === 'ping') {
        sendMessage(ws, { type: 'pong' })
        return
      }

      // Privacy (plan 2026-09-26, step 1): the secret boundary runs BEFORE
      // anything else touches this frame — before the slash dispatch, before
      // the row is written, before the turn starts. `user` tier, because a
      // person typed this. Deliberately after the auth branch above: an
      // unauthenticated first frame may carry a JWT as its content, and that
      // token is a credential of this socket, not of the user's text.
      let sealedInput: SealedRef[] = []
      if (typeof parsed.content === 'string' && parsed.content) {
        const sealedFrame = sealText(parsed.content, { tier: 'user', source: 'chat:web' })
        sealedInput = sealedFrame.sealed
        if (sealedFrame.text !== parsed.content) parsed = { ...parsed, content: sealedFrame.text }
      }

      // Persona + idempotency key are validated up front so a malformed frame
      // is refused before any command/session side effect happens.
      const modelSelection = parseTurnModelSelection(parsed)
      if (!modelSelection.ok) {
        sendMessage(ws, { type: 'error', code: modelSelection.code, error: modelSelection.error })
        return
      }
      const agentId = resolveAgentId(parsed.agentId)
      if (agentId === null) {
        sendMessage(ws, { type: 'error', error: 'Unknown agentId' })
        return
      }
      const clientMessageId = normalizeClientMessageId(parsed.clientMessageId)
      if (clientMessageId === null) {
        sendMessage(ws, { type: 'error', error: 'Invalid clientMessageId' })
        return
      }
      const explicitSessionId = normalizeSessionId(parsed.sessionId)
      if (explicitSessionId === null) {
        sendMessage(ws, { type: 'error', error: 'Invalid sessionId' })
        return
      }

      // What the agent receives. Differs from `parsed.content` only for
      // slash commands that enrich the input (e.g. /skill), where the raw
      // command is persisted but the agent sees the expanded text.
      let agentText = parsed.content
      let preambleToolCalls: TurnPreambleToolCall[] | undefined

      // Handle commands
      if (parsed.type === 'command' || parsed.content.startsWith('/')) {
        const dispatch = await slashRegistry.dispatch(parsed.content, {
          surface: 'web',
          userId: String(currentUser.userId),
          registry: slashRegistry,
          db,
          taskStore,
          scheduledTaskStore,
          // Provider switches (/model, /offline, /online) must rebuild the
          // agent core — the running agent is bound to the previous model.
          onActiveProviderChanged,
          onThinkingLevelChanged: (level) => resolveAgentCore()?.setThinkingLevel(level),
        })
        if (dispatch.kind === 'handled') {
          const reply = dispatch.reply
          if (isSlashCommandAgentTurn(reply)) {
            // Fall through to the regular message flow below with the
            // expanded text; the raw command is what gets persisted.
            agentText = reply.text
            if (reply.toolCall) preambleToolCalls = [reply.toolCall]
          } else {
            if (isSlashCommandPicker(reply)) {
              sendMessage(ws, {
                type: 'system',
                // Title/description rendered as the bubble's text; buttons live
                // alongside via the `picker` field.
                text: formatPickerText(reply),
                picker: reply,
              })
            } else if (reply !== null) {
              sendMessage(ws, { type: 'system', text: reply })
            }
            return
          }
        }
        if (dispatch.kind === 'not_found') {
          sendMessage(ws, {
            type: 'system',
            text: `Unknown command: /${dispatch.name}. Type /help for a list of commands.`,
          })
          return
        }
        if (dispatch.kind === 'wrong_surface') {
          sendMessage(ws, {
            type: 'system',
            text: `/${dispatch.command.name} is not available on the web chat.`,
          })
          return
        }
        const command = dispatch.kind === 'external'
          ? dispatch.command.name
          : dispatch.kind === 'handled'
            ? null
            : parsed.content.replace(/^\//, '').trim().toLowerCase()

        if (command === 'new') {
          turnRunner.abortTurn(currentUser.userId)

          const agentCore = resolveAgentCore()

          if (agentCore) {
            // Capture the session id that is about to end BEFORE we reset.
            // `clientSessions` is the authoritative active-session id for this
            // connection (set on every message), so it stays correct across
            // reloads where the frontend's own session id would be null.
            // Multi-persona: the connection may have last talked to another
            // persona, so prefer the session manager's view for THIS persona
            // and only fall back to the connection-cached id.
            const endedSessionId = agentCore.getSessionManager().getSession?.(String(currentUser.userId), agentId)?.id
              ?? clientSessions.get(ws)
            const newSession = agentCore.resetSessionAsync(String(currentUser.userId), 'web', agentId)
            clientSessions.set(ws, newSession.id)
            sendMessage(ws, {
              type: 'session_end',
              sessionId: newSession.id,
              endedSessionId,
              agentId,
            })
          } else {
            // No agent core: clear any cached session ID; next message will resolve a new one.
            clientSessions.delete(ws)
            sendMessage(ws, {
              type: 'session_end',
            })
          }

          return
        }

        if (command === 'kill') {
          // Global emergency stop: every queued/streaming turn of this user,
          // in every strand and persona. Only reachable as an explicit slash
          // command, never through the strand's visible stop button.
          if (!turnRunner.abortTurn(currentUser.userId)) {
            sendMessage(ws, { type: 'system', text: 'Nothing to stop.' })
            return
          }

          sendMessage(ws, { type: 'system', text: 'All of your running turns were stopped.' })
          return
        }

        if (command === 'stop') {
          // Strand-local stop: never falls back to the global abort.
          const target = resolveStopTarget(resolveAgentCore(), String(currentUser.userId), explicitSessionId, agentId)
          if (!target.ok) {
            sendMessage(ws, target.error)
            return
          }
          if (target.sessionId === null || !turnRunner.abortTurnInSession(currentUser.userId, target.sessionId)) {
            sendMessage(ws, {
              type: 'system',
              text: 'Nothing to stop in this strand.',
              ...(target.sessionId !== null ? { sessionId: target.sessionId, agentId } : {}),
            })
            return
          }

          sendMessage(ws, { type: 'system', text: 'Stopped this strand.', sessionId: target.sessionId, agentId })
          return
        }
      }

      // Regular message — route to agent
      // Resolve session ID from SessionManager (aligns chat_messages with session tracking).
      // SessionManager is the single source of truth: every session ID is a UUID and
      // registered in the `sessions` table.
      const agentCore = resolveAgentCore()
      if (agentCore) {
        if (explicitSessionId) {
          // Explicit thread selection: only the guards run here (before
          // anything is persisted). The activation itself, which parks the
          // incumbent thread, happens inside the serialized turn — doing it
          // here would let a message queued behind a running turn park the
          // very thread that turn is still working in.
          try {
            agentCore.getSessionManager().assertSessionAccess(String(currentUser.userId), explicitSessionId, agentId)
            clientSessions.set(ws, explicitSessionId)
          } catch (err) {
            if (isSessionAccessError(err)) {
              sendMessage(ws, { type: 'error', code: err.code, error: err.message })
              return
            }
            throw err
          }
        } else {
          const smSession = agentCore.getSessionManager().getOrCreateSession(String(currentUser.userId), 'web', agentId)
          clientSessions.set(ws, smSession.id)
        }
      } else if (explicitSessionId) {
        // No session manager to validate the thread against: refuse instead of
        // writing the message into whatever session this connection used last.
        sendMessage(ws, { type: 'error', error: 'Agent core not available' })
        return
      }
      const resolvedSessionId = clientSessions.get(ws)
      if (!resolvedSessionId) {
        sendMessage(ws, { type: 'error', error: 'Agent core not available' })
        return
      }

      // Retry of a frame whose turn this process already started (any path):
      // acknowledge, do not persist, do not run the agent again.
      if (clientMessageId && startedTurnKeys.has(currentUser.userId, clientMessageId)) {
        const existing = db.prepare(
          'SELECT id FROM chat_messages WHERE user_id = ? AND client_message_id = ?'
        ).get(currentUser.userId, clientMessageId) as { id: number } | undefined
        sendMessage(ws, {
          type: 'message_ack',
          messageId: existing?.id,
          clientMessageId,
          agentId,
          sessionId: resolvedSessionId,
          duplicate: true,
          timestamp: storedTimestamp(db, existing?.id),
        })
        return
      }

      // Auto now set: the ranking before this message is written. One SQL
      // statement, so it is cheap enough to run on every message; the
      // comparison below decides whether anything is broadcast at all.
      const nowSetAuto = !!agentCore && nowSetMode() === 'auto'
      const nowSetBefore = nowSetAuto
        ? agentCore?.getSessionManager().getNowSetIds?.(String(currentUser.userId)) ?? []
        : null

      let savedMessageId: number | undefined
      let duplicateRow = false
      if (!parsed.skipSave) {
        const saved = saveUserMessage(db, resolvedSessionId, currentUser.userId, parsed.content, agentId, clientMessageId)
        if (saved.duplicate && saved.agentId !== agentId) {
          // One key, two personas: a client bug, not a retry. Refuse rather
          // than run persona B's turn for a row that belongs to persona A.
          sendMessage(ws, { type: 'error', error: 'clientMessageId already used for another persona' })
          return
        }
        savedMessageId = saved.id
        // A duplicate ROW without a started turn in this process means the
        // earlier attempt died before/with a restart: the turn still runs
        // now, it is what the client is waiting for. The ack flags the row.
        duplicateRow = saved.duplicate
      } else if (clientMessageId) {
        // skipSave asserts that POST /api/chat/message already stored the row
        // under this key. If it did not, the claim is wrong; refuse instead of
        // running a turn for a message that would never appear in history.
        const existing = db.prepare(
          'SELECT id, agent_id FROM chat_messages WHERE user_id = ? AND client_message_id = ?'
        ).get(currentUser.userId, clientMessageId) as { id: number; agent_id: string } | undefined
        if (!existing) {
          sendMessage(ws, { type: 'error', error: 'skipSave requires a message stored under this clientMessageId' })
          return
        }
        if (existing.agent_id !== agentId) {
          sendMessage(ws, { type: 'error', error: 'clientMessageId already used for another persona' })
          return
        }
        savedMessageId = existing.id
      }

      // Broadcast user message to other clients of same user (e.g. other browser tabs)
      const connId = connectionIds.get(ws)
      chatEventBus?.broadcast({
        type: 'user_message',
        userId: currentUser.userId,
        source: 'web',
        sourceConnectionId: connId,
        sessionId: resolvedSessionId,
        text: parsed.content,
        agentId,
      })

      // The message just written may have pulled its strand into the computed
      // now set (or moved it up). Only a real change is announced, so a second
      // message in the same strand on the same day stays silent.
      if (nowSetBefore) {
        const nowSetAfter = agentCore?.getSessionManager().getNowSetIds?.(String(currentUser.userId)) ?? []
        if (nowSetAfter.join('\u0000') !== nowSetBefore.join('\u0000')) {
          chatEventBus?.broadcast({
            type: 'now_set_changed',
            userId: currentUser.userId,
            source: 'web',
            strandIds: nowSetAfter,
          })
        }
      }

      if (!agentCore) {
        sendMessage(ws, { type: 'error', error: 'Agent core not available' })
        return
      }

      // Sampled before the runner enqueues so the snapshot never contains the
      // turn it describes (TurnRunner.startTurn enqueues asynchronously).
      const queuedTurn = describeQueuedTurn(db, agentCore, currentUser.userId, agentId, resolvedSessionId)

      // Hand the turn to the runner and return. Everything the client sees —
      // chunks, attachments, stall notices, `done` — arrives through the
      // per-connection turn subscription, so the turn survives this socket
      // going away and is replayed to whoever attaches next.
      // S1-D: while this strand's turn runs its tool batch, the message is
      // handed to that turn as an interjection (steer) instead of waiting.
      const submitted = turnRunner.submitUserMessage({
        messageId: savedMessageId ?? null,
        userId: currentUser.userId,
        sessionId: resolvedSessionId,
        text: agentText,
        source: 'web',
        attachments: parsed.attachments,
        ...(modelSelection.value ? { turnModelOverride: modelSelection.value } : {}),
        preambleToolCalls,
        agentId,
        explicitSessionId,
        // Strand statistics: the web recorder uploads `recording-*` files.
        inputMode: parsed.attachments?.some(a => a.originalName.startsWith('recording-')) ? 'voice' : 'typed',
      })

      // Turns of one strand are serialized (parallel strands run side by
      // side, capped by AXIOM_TURN_CONCURRENCY). Tell the client when its message
      // has to wait so a pending turn does not look stuck — `queuedTurn` was
      // sampled BEFORE startTurn, so it never counts this turn itself.
      const steerFrameBase = {
        ...(savedMessageId != null ? { messageId: savedMessageId } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
        sessionId: resolvedSessionId,
        agentId,
      }
      if (submitted.mode === 'steered') {
        sendMessage(ws, { type: 'message.steered', ...steerFrameBase, turnId: submitted.turnId })
        // The run ended before it took the interjection: it now waits as a
        // turn of its own; the client flips its marker to "wartet".
        void submitted.fallback.then((turn) => {
          if (turn) sendMessage(ws, { type: 'message.queued', ...steerFrameBase, turnId: turn.turnId, waitingForTurnId: submitted.turnId })
        }).catch(() => undefined)
      } else if (submitted.mode === 'queued') {
        sendMessage(ws, { type: 'message.queued', ...steerFrameBase, turnId: submitted.turn.turnId, waitingForTurnId: submitted.waitingForTurnId })
      }
      if (queuedTurn.queued && submitted.mode !== 'steered') {
        const frame = {
          sessionId: resolvedSessionId,
          position: queuedTurn.position,
          agentId,
          blockedBy: queuedTurn.blockedBy,
        }
        // Legacy frame (kept) plus the new one; a client renders whichever it knows.
        sendMessage(ws, { type: 'queued', ...frame })
        sendMessage(ws, { type: 'turn_queued', ...frame })
        // Other clients of this user (phone, second tab) see it too.
        emitTurnQueued(chatEventBus, {
          userId: currentUser.userId,
          sessionId: resolvedSessionId,
          agentId,
          info: queuedTurn,
          sourceConnectionId: connId,
        })
      }

      // Only now is the key "consumed": the row exists AND a turn is queued.
      // Marking earlier would turn any failure above into a permanent
      // duplicate:true for every retry of this key.
      if (clientMessageId) {
        startedTurnKeys.add(currentUser.userId, clientMessageId)
        sendMessage(ws, {
          type: 'message_ack',
          messageId: savedMessageId,
          clientMessageId,
          agentId,
          sessionId: resolvedSessionId,
          duplicate: duplicateRow,
          ...(submitted.mode === 'held' ? { held: true, holdMs: submitted.holdMs } : {}),
          // The server's own time for the row the client rendered
          // optimistically. Without it the bubble keeps the client clock and
          // is not comparable to the rows that come back from history.
          timestamp: storedTimestamp(db, savedMessageId),
          // Additive (plan 2026-09-26): handles created for this message.
          // Absent when nothing was sealed; legacy clients ignore it.
          ...(sealedInput.length > 0
            ? { sealed: sealedInput, sealedContent: typeof parsed.content === 'string' ? parsed.content : undefined }
            : {}),
        })
      }
    }

    // A frame that throws must not vanish as an unhandled rejection: the
    // client would wait for a turn that never comes. Log it and tell it.
    ws.on('message', (data) => {
      handleFrame(data).catch((err: unknown) => {
        console.error(`[ws-chat] Frame handling failed: ${errorClass(err)}`)
        sendMessage(ws, { type: 'error', error: 'Message could not be processed' })
      })
    })

    ws.on('close', () => {
      // Deliberately NOT aborting the running turn: the runner owns it, keeps
      // buffering, and replays it to the next connection that attaches.
      turnSubscriptions.get(ws)?.()
      turnSubscriptions.delete(ws)

      // Remove from user tracking
      const closingUser = authenticatedClients.get(ws)
      if (closingUser) {
        const clients = userClients.get(closingUser.userId)
        if (clients) {
          clients.delete(ws)
          if (clients.size === 0) {
            userClients.delete(closingUser.userId)
          }
        }
      }

      authenticatedClients.delete(ws)
      clientSessions.delete(ws)
      connectionIds.delete(ws)
    })
  })

  // Subscribe to cross-channel events and forward to the right web clients
  if (chatEventBus) {
    chatEventBus.subscribe((event: ChatEvent) => {
      const clients = userClients.get(event.userId)
      if (!clients || clients.size === 0) return

      for (const client of clients) {
        // Skip the connection that originated this event (avoid echo)
        const clientConnId = connectionIds.get(client)
        if (event.sourceConnectionId && clientConnId === event.sourceConnectionId) continue

        if (event.type === 'user_message') {
          sendMessage(client, {
            type: 'external_user_message',
            text: event.text,
            source: event.source,
            senderName: event.senderName,
            replyContext: event.replyContext,
            agentId: event.agentId ?? 'main',
            sessionId: event.sessionId,
          })
        } else if (event.type === 'session_end') {
          // Session ended (timeout or explicit /new). Clear the cached ID and
          // let the next actual message mint a fresh session lazily, so idle
          // users don't accumulate empty `sessions` rows on every timeout.
          clientSessions.delete(client)
          sendMessage(client, {
            type: 'session_end',
            text: event.text,
            sessionId: event.sessionId,
            agentId: event.agentId ?? 'main',
          })
        } else if (event.type === 'session_summary') {
          // Late-arriving summary for a session that was ended
          // non-blockingly (e.g. via /new). The carried `sessionId` is
          // the id of the session that just got summarized so the
          // client can match it to the previously rendered (empty)
          // divider and fill it in.
          sendMessage(client, {
            type: 'session_summary',
            sessionId: event.sessionId,
            text: event.text,
            agentId: event.agentId ?? 'main',
          })
        } else if (event.type === 'task_completed' || event.type === 'task_failed' || event.type === 'task_question') {
          sendMessage(client, {
            type: event.type as ChatResponse['type'],
            text: event.text,
            taskId: event.taskId,
            taskName: event.taskName,
            taskSummary: event.taskSummary,
            taskSummaryTruncated: event.taskSummaryTruncated,
            taskSummaryFullLength: event.taskSummaryFullLength,
            taskDurationMinutes: event.taskDurationMinutes,
            taskTokensUsed: event.taskTokensUsed,
            taskTriggerType: event.taskTriggerType,
          })
        } else if (event.type === 'task_started' || event.type === 'task_progress' || event.type === 'task_finished') {
          // Strand activity: every field the client needs to place (or
          // update) one node of the strand's task tree. `sessionId` is the
          // resolved strand and is always present — the producer drops the
          // frame when it cannot resolve one.
          sendMessage(client, {
            type: event.type,
            sessionId: event.sessionId,
            agentId: event.agentId ?? 'main',
            taskId: event.taskId,
            taskParentId: event.taskParentId ?? null,
            taskName: event.taskName,
            taskProvider: event.taskProvider ?? null,
            taskModel: event.taskModel ?? null,
            taskStatus: event.taskStatus,
            taskResultStatus: event.taskResultStatus ?? null,
            taskTriggerType: event.taskTriggerType,
            taskError: event.taskError ?? null,
            taskCreatedAt: event.taskCreatedAt,
            taskStartedAt: event.taskStartedAt ?? null,
            taskCompletedAt: event.taskCompletedAt ?? null,
            taskToolCallCount: event.taskToolCallCount,
            taskPromptTokens: event.taskPromptTokens ?? 0,
            taskCompletionTokens: event.taskCompletionTokens ?? 0,
            taskCacheRead: event.taskCacheRead ?? 0,
            taskCacheWrite: event.taskCacheWrite ?? 0,
            taskEstimatedCost: event.taskEstimatedCost ?? 0,
          })
        } else if (event.type === 'task_status_update') {
          sendMessage(client, {
            type: 'task_status_update',
            taskId: event.taskId,
            taskName: event.taskName,
            taskTriggerType: event.taskTriggerType,
            taskStatusContent: event.taskStatusContent,
            taskStatusRuntimeMinutes: event.taskStatusRuntimeMinutes,
            taskStatusToolCallCount: event.taskStatusToolCallCount,
            taskStatusTokensUsed: event.taskStatusTokensUsed,
            sessionId: event.sessionId,
          })
        } else if (event.type === 'reminder') {
          sendMessage(client, {
            type: 'reminder',
            reminderMessage: event.reminderMessage,
            reminderName: event.reminderName,
            cronjobId: event.cronjobId,
          })
        } else if (event.type === 'chat_action' || event.type === 'chat_action_resolved') {
          sendMessage(client, {
            type: event.type,
            chatAction: event.chatAction,
          })
        } else if (event.type === 'attachment') {
          sendMessage(client, {
            type: 'attachment',
            attachment: event.attachment,
            messageId: event.messageId,
            sessionId: event.sessionId,
            agentId: event.agentId ?? 'main',
          })
        } else if (event.type === 'voice_note') {
          // The note already hangs on the message; this frame only saves the
          // client a reload. Additive, so an older client ignores it.
          sendMessage(client, {
            type: 'voice_note',
            sessionId: event.sessionId,
            messageId: event.messageId,
            voiceNote: event.voiceNote,
          })
        } else if (event.type === 'capture_routed' || event.type === 'capture_needs_review') {
          sendMessage(client, {
            type: event.type,
            sessionId: event.sessionId,
            agentId: event.agentId,
            capture: event.capture,
            decision: event.decision,
          })
        } else if (event.type === 'turn_queued') {
          // Additive (plan D4): a client that does not know it ignores it.
          sendMessage(client, {
            type: 'turn_queued',
            sessionId: event.sessionId,
            agentId: event.agentId,
            position: event.position,
            blockedBy: event.blockedBy ?? null,
            ...(event.queueReason ? { queueReason: event.queueReason } : {}),
          })
        } else if (event.type === 'now_set_changed') {
          sendMessage(client, { type: 'now_set_changed', strandIds: event.strandIds ?? [] })
        } else if (event.type === 'strand_project_changed') {
          sendMessage(client, {
            type: 'strand_project_changed',
            sessionId: event.sessionId,
            agentId: event.agentId,
            projectId: event.projectId ?? null,
            projectSuggestion: event.projectSuggestion ?? null,
          })
        } else if (event.type === 'strand_forked') {
          // A fork is the one strand creation the client did not trigger, so
          // without this frame the list only learns about it on the next poll.
          // `sessionId` is the PARENT (which also just got its "forked into"
          // row), `fork.strandId` the new strand.
          sendMessage(client, {
            type: 'strand_forked',
            sessionId: event.sessionId,
            agentId: event.agentId ?? 'main',
            fork: event.fork,
          })
        } else if (event.type === 'interaction.open' || event.type === 'interaction.updated' || event.type === 'interaction.draft') {
          // Stufe 1 (S1-A): a question card changed state in the
          // `interactions` table. The row is persisted first, so a client
          // that misses the frame finds it in
          // `GET /api/strands/:id/interactions?status=open`.
          sendMessage(client, {
            type: event.type,
            sessionId: event.sessionId,
            agentId: event.agentId ?? 'main',
            interaction: event.interaction,
          })
        } else if (event.type === 'canvas_view_updated') {
          // Global canvas: a view of this strand has a new revision. The
          // revision is already persisted when this goes out, so a client that
          // misses the frame finds the same state in
          // `GET /api/artifacts/views?strandId=`. `note` is the half sentence
          // of the one line in the chat, `latestRevision` tells a client
          // looking at an older revision that it is not alone.
          sendMessage(client, {
            type: 'canvas_view_updated',
            sessionId: event.sessionId,
            agentId: event.agentId ?? 'main',
            canvasView: event.canvasView,
          })
        } else if (event.type === 'board_update') {
          // Boards: the board object changed. Carries no payload — the client
          // re-reads `GET /api/boards/:key` when it cares.
          sendMessage(client, {
            type: 'board_updated',
            key: event.board?.key,
            revision: event.board?.revision,
            asOf: event.board?.asOf,
          })
        } else if (event.type === 'feed_item') {
          // Additive frame (SPEC 6.6): a client that does not know the feed
          // ignores it, exactly as it ignores every other unknown type.
          sendMessage(client, { type: 'feed_item', item: event.feedItem })
        } else {
          sendMessage(client, {
            type: event.type,
            text: event.text,
            thinking: event.thinking,
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            toolArgs: event.toolArgs,
            toolResult: event.toolResult,
            toolIsError: event.toolIsError,
            error: event.error,
            errorInfo: event.errorInfo,
            stall: event.stall,
            retry: event.retry,
            telegramDelivered: event.telegramDelivered,
            isTaskInjection: event.isTaskInjection,
            // `done` of a task injection names its persisted row (S0-B/QW2).
            ...(event.type === 'done' && event.messageId !== undefined ? { messageId: event.messageId } : {}),
          })
        }
      }
    })
  }

  return {
    wss,
    turnRunner,
    hasActiveWebSocket: (userId: number) => {
      const clients = userClients.get(userId)
      return !!clients && clients.size > 0
    },
  }
}

type StopTarget =
  | { ok: true; sessionId: string | null }
  | { ok: false; error: ChatResponse }

/**
 * The strand a `/stop` frame is allowed to stop. An explicit (already
 * normalized) sessionId is checked for ownership, persona and archive state
 * BEFORE anything is aborted, with the same guard a message into that strand
 * passes. A legacy frame without sessionId only resolves the persona's ACTIVE
 * session (never creates one); `null` means "nothing to stop". There is
 * deliberately no path to the user-wide abort here — that is `/kill`.
 */
function resolveStopTarget(
  agentCore: AgentCore | null | undefined,
  userId: string,
  explicitSessionId: string | undefined,
  agentId: string,
): StopTarget {
  if (!agentCore) {
    // Nothing to validate an explicit strand against: refuse it, like the
    // message flow does, instead of guessing.
    if (explicitSessionId) return { ok: false, error: { type: 'error', error: 'Agent core not available' } }
    return { ok: true, sessionId: null }
  }
  const sessionManager = agentCore.getSessionManager()
  if (explicitSessionId) {
    try {
      sessionManager.assertSessionAccess(userId, explicitSessionId, agentId)
    } catch (err) {
      if (isSessionAccessError(err)) return { ok: false, error: { type: 'error', code: err.code, error: err.message } }
      throw err
    }
    return { ok: true, sessionId: explicitSessionId }
  }
  return { ok: true, sessionId: sessionManager.getSession?.(userId, agentId)?.id ?? null }
}

/**
 * Translate a runner event into the wire protocol. Replayed events are
 * bracketed by `turn_replay_start`/`turn_replay_end` so the client can drop
 * the partial turn it already rendered before rebuilding it from the buffer.
 */
function forwardTurnEvent(ws: WebSocket, event: TurnEvent): void {
  // Every turn frame carries persona AND thread so a client with several
  // open threads of one persona can route it (companion app, threads UI).
  const agentId = event.agentId
  const sessionId = event.sessionId
  switch (event.type) {
    case 'turn_start':
      if (event.replay) sendMessage(ws, { type: 'turn_replay_start', sessionId, agentId })
      break
    case 'chunk':
      sendMessage(ws, { ...chunkToResponse(event.chunk), sessionId, agentId })
      // Stufe 1 (S1-B): an `ask_user` call announces a skeleton card. Its
      // arguments are already redacted to the question count in the runtime;
      // the payload follows after validation as `interaction.open`.
      if (event.chunk.type === 'tool_call_start' && event.chunk.toolName === ASK_USER_TOOL_NAME) {
        sendMessage(ws, interactionPendingFrame(event.chunk, sessionId, agentId))
      }
      break
    case 'attachment':
      sendMessage(ws, { type: 'attachment', attachment: event.attachment, sessionId, agentId })
      break
    case 'system':
      sendMessage(ws, { type: 'system', text: event.text, sessionId, agentId })
      break
    case 'turn_end':
      if (event.replay) sendMessage(ws, { type: 'turn_replay_end', sessionId, agentId })
      break
  }
}

/**
 * Render a picker's title + description as the bubble's body text. The
 * frontend always renders the buttons separately, but we still want the
 * fallback text so old clients (or history reloads) see something.
 */
function formatPickerText(picker: SlashCommandPicker): string {
  const parts: string[] = []
  if (picker.title) parts.push(picker.title)
  if (picker.description) parts.push(picker.description)
  return parts.join('\n') || ''
}

function sendMessage(ws: WebSocket, msg: ChatResponse): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg))
  }
}

/** Skeleton card for a running `ask_user` call: count only, never the arguments. */
export function interactionPendingFrame(chunk: ResponseChunk, sessionId: string | undefined, agentId: string | undefined): ChatResponse {
  const args = chunk.toolArgs as { questionCount?: unknown } | undefined
  const questionCount = typeof args?.questionCount === 'number' ? args.questionCount : 0
  return { type: 'interaction.pending', sessionId, agentId, toolCallId: chunk.toolCallId, questionCount }
}

function chunkToResponse(chunk: ResponseChunk): ChatResponse {
  return {
    type: chunk.type === 'done' ? 'done' : chunk.type,
    text: chunk.text,
    thinking: chunk.thinking,
    toolName: chunk.toolName,
    toolCallId: chunk.toolCallId,
    toolArgs: chunk.toolArgs,
    toolResult: chunk.toolResult,
    toolIsError: chunk.toolIsError,
    error: chunk.error,
    errorInfo: chunk.errorInfo,
    stall: chunk.stall,
    retry: chunk.retry,
    // `done` names the persisted answer (S0-B/QW2, docs/protocol/README.md).
    ...(chunk.type === 'done' && chunk.messageId !== undefined ? { messageId: chunk.messageId } : {}),
    ...(chunk.type === 'done' && chunk.blockId ? { blockId: chunk.blockId } : {}),
  }
}
