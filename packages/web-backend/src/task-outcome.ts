/**
 * Where the outcome of a background task is delivered (SPEC 2.9, 10.4).
 *
 * Before the feed, every finished task was injected as a chat turn into an
 * interactive session — and when the user had none open, `resolveInjection
 * SessionId` minted one. Cronjobs, heartbeats and nightly runs therefore
 * produced titleless strands that contained nothing but `✅ Task completed`
 * rows, flooded the strand list and were offered to the capture router as
 * candidates.
 *
 * Three paths now, decided from the task's own data:
 *
 *  * **Live task parent** (agent trigger with a task-parent edge): deliver
 *    into that task first (steer/resume). No separate strand injection,
 *    feed item, Telegram message or doorbell for the same result.
 *  * **Strand origin** (interactive session lineage, or a stopped task parent
 *    whose own task lineage reaches a strand): the injection runs, the result
 *    is persisted in that strand, the doorbell rings once. In addition a feed
 *    item of kind `task_result` / `task_question` carrying `strand_id` is
 *    written.
 *  * **No strand origin** (cronjob, heartbeat, consolidation): a feed item
 *    and nothing else. No injection, so no interactive session is created and
 *    no LLM turn runs on the result. The row is still persisted under the
 *    task's OWN session (type `task`/`heartbeat`, never a strand) so chat
 *    history and search keep working, and Telegram still gets the plain
 *    result — the injection response used to be what reached Telegram, and
 *    dropping it silently would have deleted the notification.
 *
 * Push: the doorbell is rung on the strand path only, exactly once, by the
 * same `sendTaskDoorbell` call as before. The feed path deliberately does not
 * ring: `PushDoorbell` addresses a strand the app opens, and a feed item has
 * none. That keeps "one event, at most one ring" true in both directions.
 */
import { randomUUID } from 'node:crypto'
import {
  sessionOwner,
  insertFeedItem,
  insertFeedItemDeduped,
  markTaskNoticesDelivered,
  buildTaskFeedItem,
  deliverTaskNotification,
  resolveTaskStrandOrigin,
  resolveTaskStrandId,
  taskOwnerAgentId,
  MAX_TASK_TREE_DEPTH,
  TaskStore,
  type Database,
  type Task,
  type TaskNotificationEvent,
  type TaskRuntimeTaskBoundary,
  type TelegramDeliveryMode,
} from '@axiom/core'
import type { ChatEventBus } from './chat-event-bus.js'

export interface TaskOutcomeLogger {
  warn: (msg: string, ...args: unknown[]) => void
  error: (msg: string, ...args: unknown[]) => void
}

export interface TaskOutcomeDeps {
  db: Database
  chatEventBus?: ChatEventBus | null
  logger?: TaskOutcomeLogger
  telegramDeliveryMode: TelegramDeliveryMode
  hasActiveWebSocket: (userId: number) => boolean
  /**
   * Start the LLM injection in the supplied lineage strand. This callback
   * cannot override the persistence, feed or push target.
   */
  injectIntoStrand: (input: {
    task: Task
    injection: string
    userId: number
    agentId: string
    strandId: string
    /** Idempotency key for the persisted injection row (goal outbox id). */
    deliveryKey?: string
  }) => void
  /** Steer a live parent (or resume a paused one). False means fall back to its origin strand. */
  deliverToParent?: (input: {
    parentTask: Task
    task: Task
    injection: string
    agentId: string
  }) => boolean | Promise<boolean>
  /**
   * Deliver the plain result to Telegram. Only used on the feed path, where
   * no injection response exists to carry it. Returns undefined when the user
   * has no bot/chat.
   */
  sendTelegram?: (input: { userId: number; agentId: string; task: Task; durationMinutes: number }) => ((message: string) => Promise<boolean>) | undefined
  /** Ring the doorbell for a strand-bound result. Called at most once. */
  ringDoorbell?: (input: { userId: number; sessionId: string; agentId: string; type: TaskNotificationEvent['type'] }) => void
}

export interface TaskOutcomeInput {
  task: Task
  /** The formatted `<task_injection>` payload for the task parent or strand. */
  injection: string
  userId: number
  agentId: string
  durationMinutes: number
  /**
   * Goal mode (§10, review M4): stable outbox id of this delivery. When set,
   * the strand injection row and the feed row carry it as their idempotency
   * key, and a replay whose key is already recorded is dropped — a crash
   * between delivery and the outbox `delivered` mark yields no second message.
   */
  deliveryKey?: string
}

export interface TaskOutcomeResult {
  target: 'parent' | 'strand' | 'feed'
  /** The origin strand if known (the parent itself receives a parent-target result). */
  strandId: string | null
  /** The feed item written on a strand or feed delivery path. */
  feedItemId: string | null
  /** Goal outbox replay whose delivery was already recorded: nothing was sent. */
  duplicate?: boolean
}

export async function routeTaskOutcome(deps: TaskOutcomeDeps, input: TaskOutcomeInput): Promise<TaskOutcomeResult> {
  const { task, userId, durationMinutes } = input
  const logger = deps.logger ?? console
  if (input.deliveryKey) {
    if (goalDeliveryRecorded(deps.db, userId, input.deliveryKey)) {
      // Replay of a goal outbox entry that already reached its channel.
      return { target: 'feed', strandId: null, feedItemId: null, duplicate: true }
    }
    // Review R6: the strand injection was persisted, but its feed row was not
    // (feed INSERT failed, the delivery rejected, the outbox retried). Repair
    // only the feed row; the injection sweeper owns the injection.
    const injected = deps.db.prepare('SELECT session_id, agent_id FROM task_injections WHERE id = ?').get(input.deliveryKey) as { session_id: string; agent_id: string } | undefined
    if (injected) {
      const item = publishTaskOutcome(deps, task, userId, injected.session_id, injected.agent_id, input.deliveryKey)
      if (!item) throw new Error(`goal delivery ${input.deliveryKey}: feed row not persisted`)
      return { target: 'strand', strandId: injected.session_id, feedItemId: item.id }
    }
  }
  // A child created inside a task records its caller as trigger_source_id, even
  // when its session has no parent_session_id. Deliver to the caller first;
  // only after it has stopped do we follow that task edge back to a strand.
  const parent = task.triggerType === 'agent' && task.triggerSourceId && task.triggerSourceId !== task.id
    ? new TaskStore(deps.db).getById(task.triggerSourceId)
    : null
  let agentId = parent ? taskOwnerAgentId(parent) : taskOwnerAgentId(task)
  if (parent && (parent.status === 'running' || parent.status === 'paused') && deps.deliverToParent) {
    let delivered = false
    try {
      delivered = await deps.deliverToParent({ parentTask: parent, task, injection: input.injection, agentId })
    } catch (err) {
      logger.error(`[task-outcome] Failed to deliver task ${task.id} to parent ${parent.id}:`, err)
    }
    if (delivered) {
      // Goal outbox (review M4/R4): receipt, so a replay is not handed to the
      // same parent a second time. Steer AND resume hand the text to the
      // parent's in-memory run (resumeTask keeps the same agent; the message
      // is no persisted injection), which dies with this process: the
      // receipt counts only for this process instance, and a replay after a
      // restart is delivered again (at least once, never silently lost).
      // Deliberately accepted deviation A2 (operator decision 20.11.2026, S13): after a
      // crash the parent may receive the result twice, never zero times.
      if (input.deliveryKey) {
        try {
          deps.db.prepare(`INSERT INTO goal_delivery_receipts (delivery_key, channel, boot_id, delivered_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(delivery_key) DO UPDATE SET channel = excluded.channel, boot_id = excluded.boot_id, delivered_at = excluded.delivered_at`)
            .run(input.deliveryKey, parent.status === 'paused' ? 'parent_resume' : 'parent_steer', GOAL_DELIVERY_BOOT_ID, new Date().toISOString())
        } catch (err) {
          logger.warn(`[task-outcome] Failed to record goal delivery receipt for ${task.id}:`, err)
        }
      }
      // The caller handles the result; don't also post it as an independent
      // completion in the strand/feed. Its own eventual result remains visible.
      markTaskNoticesDelivered(deps.db, [task.id])
      return { target: 'parent', strandId: resolveTaskStrandId(deps.db, parent), feedItemId: null }
    }
  }
  // The persona that answers in the strand is the owner of the ancestor whose
  // OWN session lineage reaches that strand, not of the nearest stopped
  // parent: in main strand -> root(main) -> P1(bob, delegated by main) ->
  // P2(bob) -> child, P2's owner is bob, but the strand is Main's.
  const anchor = parent ? resolveStrandAnchor(deps.db, parent) : null
  const strandOrigin = parent ? (anchor?.strandId ?? null) : resolveTaskStrandOrigin(deps.db, task)
  if (anchor) agentId = taskOwnerAgentId(anchor.task)

  const originRow = strandOrigin ? deps.db.prepare("SELECT user_id, session_user, agent_id FROM sessions WHERE id = ? AND type = 'interactive'").get(strandOrigin) as { user_id: number | null; session_user: string | null; agent_id: string | null } | undefined : undefined
  if (strandOrigin && originRow && sessionOwner(originRow) === Number(userId)) {
    // A user may have changed the orchestrator since this worker started.
    // Keep the task's execution identity intact, but inject through the strand's current owner.
    agentId = originRow.agent_id ?? 'main'
    const sessionId = strandOrigin
    deps.injectIntoStrand({
      task,
      injection: input.injection,
      userId,
      agentId,
      strandId: strandOrigin,
      deliveryKey: input.deliveryKey,
    })

    deliverTaskNotification({
      db: deps.db,
      userId,
      task,
      durationMinutes,
      targetSessionId: sessionId,
      telegramDeliveryMode: deps.telegramDeliveryMode,
      hasActiveWebSocket: deps.hasActiveWebSocket,
      broadcastEvent: event => {
        broadcastTaskEvent(deps, event)
        deps.ringDoorbell?.({ userId: event.userId, sessionId, agentId, type: event.type })
      },
    }).catch(err => {
      logger.error(`[task-outcome] Failed to deliver task ${task.id} into strand ${sessionId}:`, err)
    })

    const item = publishTaskOutcome(deps, task, userId, sessionId, agentId, input.deliveryKey)
    // Review R6: a keyed goal delivery whose feed row did not persist is not
    // done; the rejection keeps the outbox entry pending for a replay.
    if (!item && input.deliveryKey) throw new Error(`goal delivery ${input.deliveryKey}: feed row not persisted`)
    return { target: 'strand', strandId: sessionId, feedItemId: item?.id ?? null }
  }

  // Feed only. Persist under the task's own session explicitly — never the
  // lineage, so a background task that somehow carries a parent session can
  // still not write into a strand.
  const item = publishTaskOutcome(deps, task, userId, null, agentId, input.deliveryKey)
  // Review R6: fail closed for a keyed goal delivery — no push for a result
  // that is not stored, and the outbox retries it.
  if (!item && input.deliveryKey) throw new Error(`goal delivery ${input.deliveryKey}: feed row not persisted`)

  // Deliberately accepted deviation A1 (operator decision 20.11.2026, S13): Telegram
  // push and WS event carry no idempotency key and ride on this call; an
  // outbox replay skips them once the feed row exists. A crash exactly at
  // completion can therefore lose the push (result stays in strand/feed),
  // never send it twice.
  deliverTaskNotification({
    db: deps.db,
    userId,
    task,
    durationMinutes,
    targetSessionId: task.sessionId ?? undefined,
    telegramDeliveryMode: deps.telegramDeliveryMode,
    hasActiveWebSocket: deps.hasActiveWebSocket,
    sendTelegram: deps.sendTelegram?.({ userId, agentId, task, durationMinutes }),
    // No doorbell: there is no strand for the app to open.
    broadcastEvent: event => broadcastTaskEvent(deps, event),
  }).catch(err => {
    logger.error(`[task-outcome] Failed to deliver task ${task.id} to the feed:`, err)
  })

  return { target: 'feed', strandId: null, feedItemId: item?.id ?? null }
}

/** Persist the receipt with its feed row, then broadcast only committed data.
 * Failed persistence leaves the result unmarked and preserved in tasks. */
function publishTaskOutcome(deps: TaskOutcomeDeps, task: Task, userId: number, strandId: string | null, agentId: string, deliveryKey?: string) {
  const logger = deps.logger ?? console
  let item
  try {
    item = deps.db.transaction(() => {
      const feedInput = buildTaskFeedItem(task, { userId: String(userId), strandId, agentId })
      const stored = deliveryKey
        ? insertFeedItemDeduped(deps.db, { ...feedInput, dedupeKey: deliveryKey }).item
        : insertFeedItem(deps.db, feedInput)
      markTaskNoticesDelivered(deps.db, [task.id])
      return stored
    })()
  } catch (err) {
    logger.warn(`[task-outcome] Failed to persist outcome for ${task.id}:`, err)
    return null
  }
  try { deps.chatEventBus?.broadcast({ type: 'feed_item', userId, source: 'task', feedItem: item }) }
  catch (err) { logger.warn(`[task-outcome] Failed to broadcast outcome for ${task.id}:`, err) }
  return item
}

/**
 * Hand a sub-task result to its live parent: steer a running one, resume a
 * paused one. Returns false whenever the parent will NOT read the text, so
 * the caller falls back to the origin strand instead of losing the result.
 *
 * `resume` answers true even when the parent's max duration already passed
 * while it was paused — the runner then aborts it synchronously and the
 * message is never sent to its agent. Only a parent that is actually running
 * after the resume counts as delivered.
 */
export async function deliverSubtaskResultToParent(
  runtime: Pick<TaskRuntimeTaskBoundary, 'isPaused' | 'isRunning' | 'resume' | 'steer'>,
  parentTask: Pick<Task, 'id' | 'status'>,
  childTaskId: string,
  payload: string,
): Promise<boolean> {
  const text = `<subtask_result task_id="${childTaskId}">\n${payload}\n</subtask_result>\nThis is the result of your sub-task. Continue your task with it.`
  if (parentTask.status === 'paused') {
    if (!runtime.isPaused(parentTask.id)) return false
    const resumed = await runtime.resume(parentTask.id, text)
    return resumed && runtime.isRunning(parentTask.id)
  }
  return runtime.steer?.(parentTask.id, text).delivered ?? false
}

/**
 * Same walk as `resolveTaskStrandId` (session lineage first, then the
 * task-parent edge; cycle-safe and bounded identically), but it also returns
 * the ancestor whose own session lineage reached the strand, so the caller
 * can answer with that ancestor's persona.
 */
function resolveStrandAnchor(db: Database, start: Task): { strandId: string; task: Task } | null {
  const store = new TaskStore(db)
  let current: Task | null = start
  const seen = new Set<string>()
  for (let hop = 0; current && hop <= MAX_TASK_TREE_DEPTH + 1; hop++) {
    if (seen.has(current.id)) return null
    seen.add(current.id)
    const direct = resolveTaskStrandOrigin(db, current)
    if (direct) return { strandId: direct, task: current }
    const parentId: string | null = current.triggerType === 'agent' ? current.triggerSourceId : null
    if (!parentId) return null
    current = store.getById(parentId)
  }
  return null
}

/** The task event as the bus carried it before the feed existed, unchanged. */
function broadcastTaskEvent(deps: TaskOutcomeDeps, event: TaskNotificationEvent): void {
  deps.chatEventBus?.broadcast({
    type: event.type,
    userId: event.userId,
    source: 'task',
    taskId: event.taskId,
    taskName: event.taskName,
    taskSummary: event.taskSummary,
    taskSummaryTruncated: event.taskSummaryTruncated,
    taskSummaryFullLength: event.taskSummaryFullLength,
    taskDurationMinutes: event.taskDurationMinutes,
    taskTokensUsed: event.taskTokensUsed,
    taskTriggerType: event.taskTriggerType,
  })
}

/** Process instance id for `parent_steer` receipts (see routeTaskOutcome). */
export const GOAL_DELIVERY_BOOT_ID = randomUUID()

/**
 * Goal mode (review M4): true when a goal outbox entry with this key already
 * left a durable trace at its channel — the feed row (its dedupe key; on the
 * strand path written after the injection row whose id is the key) or the
 * receipt of a steer/resume into a live parent task of THIS process. Telegram/WebSocket pushes ride on the same call and
 * are therefore skipped together with it (at most once, see RESULT.md).
 */
export function goalDeliveryRecorded(db: Database, userId: number, key: string): boolean {
  // Review R6: an injection row alone is not a finished strand delivery — its
  // feed row (written right after) completes it; routeTaskOutcome repairs a
  // missing one. The feed row (dedupe key) below is the completion mark.
  const receipt = db.prepare(
    'SELECT 1 FROM goal_delivery_receipts WHERE delivery_key = ? AND boot_id = ?',
  ).get(key, GOAL_DELIVERY_BOOT_ID)
  if (receipt) return true
  const feed = db.prepare('SELECT 1 FROM feed_items WHERE user_id = ? AND dedupe_key = ?').get(String(userId), key)
  return !!feed
}
