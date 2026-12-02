import type { Database } from './database.js'
import { initCronGoalRun, type CronGoalRunContext } from './goal-create.js'
import { ScheduledTaskStore } from './scheduled-task-store.js'
import type { ScheduledTask, CatchupOutboxEntry } from './scheduled-task-store.js'
import type { TaskStore } from './task-store.js'
import type { TaskRunner } from './task-runner.js'
import type { TaskOverrides } from './task-runner.js'
import type { ProviderConfig } from './provider-config.js'
import { parseProviderModelId, getProviderDefaultModel } from './provider-config.js'
import { parseCronExpression, getNextRunTime } from './cron-parser.js'
import {
  LATE_TIMER_THRESHOLD_MS,
  buildCatchupMarker,
  buildCatchupReminderPrefix,
  evaluateMissedSlot,
  formatCatchupReport,
  type CatchupReport,
  type CatchupReportMissed,
  type CatchupReportRun,
  type CatchupTrigger,
} from './cron-catchup.js'

/** A late run of a missed slot (plan scheduler-catchup). */
interface CatchupRunContext {
  slot: Date
  startedAt: Date
  trigger: CatchupTrigger
  /** Called once the task row exists (records it in the report outbox, review 2 N1). */
  onTaskCreated?: (taskId: string) => void
}

/**
 * Outbox entries owned by a live report of THIS process, per database
 * connection (one connection per process in production). A start() skips them
 * when it recovers entries a dead process left behind (review 2, N1).
 */
const ownedOutboxIds = new WeakMap<Database, Set<string>>()
function ownedOutbox(db: Database): Set<string> {
  let set = ownedOutboxIds.get(db)
  if (!set) { set = new Set(); ownedOutboxIds.set(db, set) }
  return set
}

/** Default waits before a report whose hand-over failed is tried again (review 3, R1). */
export const CATCHUP_REPORT_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]
/**
 * Default age limit of an undeliverable report (review 3, R1): seven days
 * cover a failure that needs a person (full disk, broken database) over a
 * weekend or a short absence; beyond that the report is stale and the error
 * log keeps its full text.
 */
export const CATCHUP_REPORT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Log reason for a hook result other than `true` (R1b). */
function notDeliveredReason(result: unknown): string {
  return result === false
    ? 'hook reported no durable write'
    : `hook did not confirm the durable write (returned ${result === undefined ? 'undefined' : typeof result}, only true counts)`
}

/** Error text of a recovered catch-up run whose start was never confirmed. */
export const CATCHUP_START_UNCONFIRMED = 'Start nicht bestätigt (Prozessende)'

export interface TaskSchedulerOptions {
  db: Database
  taskStore: TaskStore
  taskRunner: TaskRunner
  /** Get the default provider for tasks; null when none is configured */
  getDefaultProvider: () => ProviderConfig | null
  /** Resolve a provider by name/id */
  resolveProvider: (nameOrId: string) => ProviderConfig | null
  /** Callback for injection-type cronjobs — delivers the reminder to the user */
  onInjection?: (scheduledTask: ScheduledTask) => void
  /**
   * One bundled report per catch-up occasion: what was run late and what is
   * finally missed (plan scheduler-catchup, HANDOVER decision 6). Called only
   * when there is something to report.
   *
   * Delivered means: the hook persisted the report (production: the
   * `cron_report` feed item). Only then do its entries leave the outbox
   * (review 3, R1). Delivered is ONLY an explicit `true`, returned directly
   * or as the value of a resolved promise (R1b). Everything else is NOT
   * delivered: a throw, `false`, `undefined`, any other value, a rejected
   * promise or one resolving to anything but `true`; the entries stay in the
   * outbox and the same report is handed over again later. Without a hook the
   * entries stay as well (error log) until a start with a hook delivers them
   * or the age limit drops them. Return a plain boolean right after the durable
   * write: a promise keeps the entries until it settles (wider window for a
   * hard kill between write and outbox delete, review 3 R2). Secondary
   * channels (doorbell, push, Telegram) must not influence the result.
   */
  onCatchupReport?: (report: CatchupReport) => boolean | Promise<boolean>
  /** Timing of the catch-up path; tests shorten it, production uses the defaults. */
  catchup?: {
    /** Quiet period that closes a bundle of occasions (default 10 s). */
    bundleQuietMs?: number
    /** A bundle closes at the latest this long after it opened (default 60 s). */
    bundleMaxMs?: number
    /** Gap between two catch-up starts (default 30 s). */
    staggerMs?: number
    /** Waits before re-handing an undelivered report; the last one repeats (default 1, 5, 15, 60 min). */
    reportRetryDelaysMs?: number[]
    /** An undelivered report whose oldest entry is older than this is dropped with an error log (default 7 d). */
    reportMaxAgeMs?: number
  }
  /**
   * Goal mode for cronjobs (Spec v2 §2.2). Unset → a goal cronjob still runs
   * its goal with the fallbacks below (30 min per round, cap 60).
   */
  goal?: {
    maxDurationMinutes: number
    systemMaxDurationMinutes: number
    defaults?: CronGoalRunContext['defaults']
    /** Live defaults (settings.json `tasks.goal.*`), read per run; wins over `defaults`. */
    getDefaults?: () => CronGoalRunContext['defaults']
    checksDir?: string
    checksProbe?: CronGoalRunContext['checksProbe']
  }
}

interface ScheduleEntry {
  scheduledTaskId: string
  timer: ReturnType<typeof setTimeout>
  nextRunTime: Date
  /** Cron expression the timer was armed for (edit vs. reactivation). */
  schedule: string
}

interface CatchupCandidate {
  task: ScheduledTask
  slot: Date
  olderMissed: number
  trigger: CatchupTrigger
}

/**
 * Maximum safe timeout value for setTimeout (24 days).
 * Values above ~2^31-1 ms (~24.8 days) overflow in Node.js and fire immediately.
 * We use 24 hours as a safe maximum to periodically re-evaluate.
 */
const MAX_SAFE_TIMEOUT_MS = 24 * 60 * 60 * 1000 // 24 hours

/**
 * Threshold for auto-disabling "one-time" scheduled tasks.
 * If the next run is more than 364 days away, we consider it effectively one-time
 * and auto-disable after firing.
 */
const ONE_TIME_THRESHOLD_MS = 364 * 24 * 60 * 60 * 1000
/** A timer firing more than this before its slot counts as early (clock stepped back). */
const EARLY_TIMER_TOLERANCE_MS = 2_000

/**
 * Task Scheduler — loads cron-based scheduled tasks and fires them via TaskRunner.
 *
 * Similar pattern to MemoryConsolidationScheduler but generalized for N schedules.
 */
export class TaskScheduler {
  private scheduledTaskStore: ScheduledTaskStore
  private taskStore: TaskStore
  private taskRunner: TaskRunner
  private options: TaskSchedulerOptions
  private schedules: Map<string, ScheduleEntry> = new Map()
  private running = false
  /** Catch-up occasions waiting for the current bundle to close. */
  private pendingCatchup: Map<string, CatchupTrigger> = new Map()
  private bundleTimer: ReturnType<typeof setTimeout> | null = null
  private bundleOpenedAt = 0
  /** Earliest start of the next catch-up run (global stagger across bundles). */
  private nextCatchupStartAt = 0
  private catchupTimers: Set<ReturnType<typeof setTimeout>> = new Set()
  /** Reports of bundles whose staggered runs have not all started yet. */
  private pendingReports: Set<PendingCatchupReport> = new Set()
  /** Undelivered report entries of a dead process, joined to the next bundle (review 2, N1). */
  private recovered: { caughtUp: CatchupReportRun[]; missed: CatchupReportMissed[]; outboxIds: string[]; since: number } | null = null
  /** Reports whose hand-over failed; their entries stay in the outbox (review 3, R1). */
  private undelivered: UndeliveredReport[] = []
  private reportRetryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: TaskSchedulerOptions) {
    this.options = options
    this.scheduledTaskStore = new ScheduledTaskStore(options.db)
    this.taskStore = options.taskStore
    this.taskRunner = options.taskRunner
  }

  /**
   * Get the underlying ScheduledTaskStore
   */
  getStore(): ScheduledTaskStore {
    return this.scheduledTaskStore
  }

  /**
   * Start the scheduler — loads all enabled schedules and sets timers
   */
  start(): void {
    if (this.running) return
    this.running = true
    this.loadAllSchedules()
    // After the regular timers are armed; a failure here never touches them.
    try {
      this.recoverOutbox()
    } catch (err) {
      console.error('[axiom] Recovering the catch-up report outbox failed:', (err as Error).message)
    }
  }

  /**
   * Stop the scheduler — clears all timers
   */
  stop(): void {
    this.running = false
    for (const [, entry] of this.schedules) {
      clearTimeout(entry.timer)
    }
    this.schedules.clear()
    // Pending catch-ups are dropped, not lost: nothing was claimed yet, so the
    // next start finds the same slot again.
    if (this.bundleTimer) clearTimeout(this.bundleTimer)
    this.bundleTimer = null
    this.pendingCatchup.clear()
    // Recovered entries not reported yet stay in the outbox for the next start.
    if (this.recovered) {
      const owned = ownedOutbox(this.options.db)
      for (const id of this.recovered.outboxIds) owned.delete(id)
    }
    this.recovered = null
    // Undelivered reports stay in the outbox; released here, the next start()
    // (same or new process) recovers them (review 3, R1).
    if (this.reportRetryTimer) clearTimeout(this.reportRetryTimer)
    this.reportRetryTimer = null
    if (this.undelivered.length > 0) {
      const owned = ownedOutbox(this.options.db)
      for (const u of this.undelivered) for (const id of u.outboxIds) owned.delete(id)
      console.warn(`[axiom] Catch-up report outbox: ${this.undelivered.length} undelivered report(s) kept for the next start`)
    }
    this.undelivered = []
    for (const timer of this.catchupTimers) clearTimeout(timer)
    this.catchupTimers.clear()
    // Runs not started yet stay unclaimed and are found again on the next start.
    // A run already claimed whose start is still pending (async startTask)
    // keeps its report open; it goes out once that start returns (review 1, M1).
    for (const r of [...this.pendingReports]) {
      r.stopped = true
      if (r.inFlight === 0) {
        this.pendingReports.delete(r)
        this.emitCatchupReport(r.triggers, r.caughtUp, r.missed, r.outboxIds, r.since)
      }
    }
    this.nextCatchupStartAt = 0
  }

  /**
   * Restart the scheduler
   */
  restart(): void {
    this.stop()
    this.start()
  }

  /**
   * Register or re-register a schedule (after create/update)
   */
  registerSchedule(scheduledTask: ScheduledTask): void {
    const previous = this.schedules.get(scheduledTask.id)
    // Remove existing timer if any
    this.unregisterSchedule(scheduledTask.id)

    if (!scheduledTask.enabled || !this.running) return

    if (!previous) {
      // No armed timer before: reactivation (enabled 0→1) or a new cronjob.
      // A slot missed while paused is caught up (HANDOVER decision 1); a new
      // cronjob has no slot after its creation and yields nothing.
      this.enqueueCatchup(scheduledTask.id, 'reactivation')
    } else if (previous.schedule !== scheduledTask.schedule) {
      // Schedule edited on an active cronjob: slots of the new expression
      // before now were never due, so they must not count as missed later.
      this.scheduledTaskStore.advanceSlot(scheduledTask.id, new Date().toISOString())
    }

    this.setNextTimer(scheduledTask)
  }

  /**
   * Unregister a schedule (after delete or disable)
   */
  unregisterSchedule(id: string): void {
    const entry = this.schedules.get(id)
    if (entry) {
      clearTimeout(entry.timer)
      this.schedules.delete(id)
    }
  }

  /**
   * Manually trigger a cronjob (run it immediately)
   */
  async triggerNow(scheduledTaskId: string): Promise<string | null> {
    const scheduledTask = this.scheduledTaskStore.getById(scheduledTaskId)
    if (!scheduledTask) return null

    if (scheduledTask.actionType === 'injection') {
      this.fireInjection(scheduledTask)
      return `injection-${scheduledTask.id}`
    }

    return this.fireTask(scheduledTask)
  }

  /**
   * Get info about all active schedules
   */
  getActiveSchedules(): Array<{ id: string; nextRunTime: Date }> {
    return Array.from(this.schedules.entries()).map(([id, entry]) => ({
      id,
      nextRunTime: entry.nextRunTime,
    }))
  }

  /**
   * Load all enabled schedules from DB and set timers
   */
  private loadAllSchedules(): void {
    const enabledTasks = this.scheduledTaskStore.listEnabled()
    for (const task of enabledTasks) {
      this.setNextTimer(task)
      this.enqueueCatchup(task.id, 'startup')
    }
    console.log(`[axiom] Task scheduler loaded ${enabledTasks.length} enabled schedule(s)`)
  }

  /** Minimum cooldown between firings of the same cronjob (in ms) */
  private static readonly FIRE_COOLDOWN_MS = 55_000 // 55 seconds — prevents double-firing within the same cron minute

  /**
   * Check whether a cronjob was already fired recently (deduplication guard).
   * Protects against double-firing caused by server restarts, watch-mode reloads, etc.
   */
  private wasFiredRecently(scheduledTask: ScheduledTask): boolean {
    if (!scheduledTask.lastRunAt) return false
    try {
      const lastRun = new Date(scheduledTask.lastRunAt.replace(' ', 'T') + 'Z').getTime()
      return (Date.now() - lastRun) < TaskScheduler.FIRE_COOLDOWN_MS
    } catch {
      return false
    }
  }

  /**
   * Calculate next run time and set a timer for a scheduled task.
   *
   * For delays > MAX_SAFE_TIMEOUT_MS (24h), sets an intermediate wake-up timer
   * that re-evaluates when to fire, avoiding Node.js setTimeout overflow
   * (values > ~2^31 ms fire immediately).
   */
  private setNextTimer(scheduledTask: ScheduledTask): void {
    try {
      const fields = parseCronExpression(scheduledTask.schedule)
      const nextRun = getNextRunTime(fields)

      if (!nextRun) {
        console.warn(`[axiom] Could not calculate next run time for schedule "${scheduledTask.name}" (${scheduledTask.schedule})`)
        return
      }

      const delayMs = nextRun.getTime() - Date.now()

      // Guard: if the next run is in the past (e.g. server restart after the
      // scheduled time), skip it rather than firing immediately.
      if (delayMs < -5_000) {
        console.log(`[axiom] Skipping past-due schedule "${scheduledTask.name}" (was due ${Math.round(-delayMs / 60000)} min ago)`)
        return
      }

      // Guard: if the delay exceeds the safe setTimeout limit, set an
      // intermediate wake-up timer that re-evaluates when closer to the target.
      // This prevents the Node.js 32-bit integer overflow that causes
      // setTimeout to fire immediately for very large values.
      const effectiveDelay = Math.max(0, delayMs)
      const timerDelay = effectiveDelay > MAX_SAFE_TIMEOUT_MS
        ? MAX_SAFE_TIMEOUT_MS
        : effectiveDelay

      const plannedWakeAt = Date.now() + timerDelay
      const timer = setTimeout(() => {
        if (effectiveDelay > MAX_SAFE_TIMEOUT_MS) {
          // Intermediate wake-up: re-read from DB and re-schedule
          this.schedules.delete(scheduledTask.id)
          const refreshed = this.scheduledTaskStore.getById(scheduledTask.id)
          if (refreshed && refreshed.enabled && this.running) {
            // Woken far too late (process stalled): a slot may have passed.
            if (Date.now() - plannedWakeAt > LATE_TIMER_THRESHOLD_MS) {
              this.enqueueCatchup(scheduledTask.id, 'late_timer')
            }
            this.setNextTimer(refreshed)
          }
        } else {
          void this.onCronFired(scheduledTask.id, nextRun)
        }
      }, timerDelay)

      // Don't keep the process alive for timers
      if (typeof timer === 'object' && 'unref' in timer) {
        timer.unref()
      }

      this.schedules.set(scheduledTask.id, {
        scheduledTaskId: scheduledTask.id,
        timer,
        nextRunTime: nextRun,
        schedule: scheduledTask.schedule,
      })

      if (effectiveDelay > MAX_SAFE_TIMEOUT_MS) {
        console.log(`[axiom] Scheduled "${scheduledTask.name}" next run at ${nextRun.toISOString()} (in ${Math.round(delayMs / 86400000)} days, wake-up in 24h)`)
      } else {
        console.log(`[axiom] Scheduled "${scheduledTask.name}" next run at ${nextRun.toISOString()} (in ${Math.round(delayMs / 60000)} min)`)
      }
    } catch (err) {
      console.error(`[axiom] Failed to schedule "${scheduledTask.name}":`, (err as Error).message)
    }
  }

  /**
   * Called when a cron timer fires. `slot` is the cron instant the timer was
   * armed for; without it (direct calls) the current minute counts as the slot.
   */
  private async onCronFired(scheduledTaskId: string, slot: Date = currentMinute()): Promise<void> {
    // Remove the old timer entry
    this.schedules.delete(scheduledTaskId)

    // Re-read from DB (may have been updated/disabled)
    const scheduledTask = this.scheduledTaskStore.getById(scheduledTaskId)
    if (!scheduledTask || !scheduledTask.enabled) return

    // Fired far after its slot (process stalled while alive): the catch-up
    // path decides (window, supersede, marker, report) instead of a silent
    // late regular run.
    const lateMs = Date.now() - slot.getTime()
    if (lateMs > LATE_TIMER_THRESHOLD_MS) {
      console.log(`[axiom] Cronjob "${scheduledTask.name}" timer fired ${Math.round(lateMs / 60000)} min late → catch-up check`)
      this.enqueueCatchup(scheduledTaskId, 'late_timer')
      if (this.running) this.setNextTimer(scheduledTask)
      return
    }

    // Fired before its slot (wall clock stepped back after the timer was
    // armed): nothing is due yet, re-arm from the current clock instead of
    // starting (review 1, B1).
    const earlyMs = slot.getTime() - Date.now()
    if (earlyMs > EARLY_TIMER_TOLERANCE_MS) {
      console.log(`[axiom] Cronjob "${scheduledTask.name}" timer fired ${Math.round(earlyMs / 1000)} s before its slot ${slot.toISOString()} (clock stepped back) → re-armed`)
      if (this.running) this.setNextTimer(scheduledTask)
      return
    }

    // Claim this slot before the run starts (compare-and-set, never moves
    // backwards). A rejected claim means another path (catch-up, an earlier
    // fire of the same slot) already handled it: no start (review 1, B1).
    if (!this.scheduledTaskStore.claimSlot(scheduledTaskId, slot.toISOString())) {
      console.log(`[axiom] Cronjob "${scheduledTask.name}": slot ${slot.toISOString()} already handled, no regular start`)
      if (this.running) this.setNextTimer(scheduledTask)
      return
    }

    // Deduplication guard: skip if this cronjob already fired very recently
    // (protects against double-fire from server restarts / watch-mode reloads)
    if (this.wasFiredRecently(scheduledTask)) {
      console.log(`[axiom] Skipping cronjob "${scheduledTask.name}" — already fired recently (lastRunAt: ${scheduledTask.lastRunAt})`)
      // Still schedule the next run
      if (this.running) {
        this.setNextTimer(scheduledTask)
      }
      return
    }

    try {
      if (scheduledTask.actionType === 'injection') {
        this.fireInjection(scheduledTask)
        console.log(`[axiom] Cronjob "${scheduledTask.name}" fired → injection`)
      } else {
        const taskId = await this.fireTask(scheduledTask)
        if (taskId) {
          console.log(`[axiom] Cronjob "${scheduledTask.name}" fired → task ${taskId}`)
        }
      }
    } catch (err) {
      console.error(`[axiom] Cronjob "${scheduledTask.name}" failed to fire:`, (err as Error).message)
    }

    // Schedule the next run (if still enabled and running)
    if (this.running) {
      const refreshed = this.scheduledTaskStore.getById(scheduledTaskId)
      if (refreshed && refreshed.enabled) {
        this.setNextTimer(refreshed)
      }
    }
  }

  /**
   * Fire an injection — deliver the reminder/injection message.
   */
  private fireInjection(scheduledTask: ScheduledTask, catchup?: CatchupRunContext): void {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

    // Update last_run fields
    this.scheduledTaskStore.update(scheduledTask.id, {
      lastRunAt: now,
      lastRunStatus: 'completed',
    })

    // Deliver via callback
    if (this.options.onInjection) {
      this.options.onInjection(catchup
        ? { ...scheduledTask, prompt: `${buildCatchupReminderPrefix(catchup.slot, catchup.startedAt)} ${scheduledTask.prompt}` }
        : scheduledTask)
    } else {
      console.warn(`[axiom] Injection cronjob "${scheduledTask.name}" fired but no onInjection handler is set`)
    }

    // Auto-disable if this is effectively a one-time schedule
    // (next run > 364 days away — e.g. a specific date/time cron)
    // A caught-up slot is measured from the slot itself: caught up the next
    // day, a yearly date is still a one-time date (review 1, M2).
    this.autoDisableIfOneTime(scheduledTask, catchup?.slot)
  }

  /**
   * Check if a scheduled task's next run is far in the future (> 364 days)
   * and auto-disable it if so. This handles "one-time" reminders that use
   * specific date/time cron expressions like "35 13 30 3 *".
   */
  private autoDisableIfOneTime(scheduledTask: ScheduledTask, slot?: Date): void {
    try {
      const fields = parseCronExpression(scheduledTask.schedule)
      const from = slot ?? new Date()
      const nextRun = getNextRunTime(fields, from)
      if (!nextRun) {
        // No next run at all — disable
        this.scheduledTaskStore.update(scheduledTask.id, { enabled: false })
        this.unregisterSchedule(scheduledTask.id)
        console.log(`[axiom] Auto-disabled one-time schedule "${scheduledTask.name}" (no future run found)`)
        return
      }

      const delayMs = nextRun.getTime() - from.getTime()
      if (delayMs > ONE_TIME_THRESHOLD_MS) {
        this.scheduledTaskStore.update(scheduledTask.id, { enabled: false })
        this.unregisterSchedule(scheduledTask.id)
        console.log(`[axiom] Auto-disabled one-time schedule "${scheduledTask.name}" (next run ${Math.round(delayMs / 86400000)} days away)`)
      }
    } catch {
      // ignore parse errors
    }
  }

  /**
   * Fire a scheduled task — create a task via TaskRunner
   */
  private async fireTask(scheduledTask: ScheduledTask, catchup?: CatchupRunContext): Promise<string | null> {
    // Resolve provider — the stored value is either a `providerId:modelId`
    // composite (same format used everywhere else in settings) or, for legacy
    // rows, a plain provider name/id. `parseProviderModelId` handles both:
    // without a colon it returns `{ providerId: <raw> }` and modelId stays undefined.
    let provider: ProviderConfig | null
    let modelOverride: string | undefined
    if (scheduledTask.provider) {
      const { providerId, modelId } = parseProviderModelId(scheduledTask.provider)
      const resolved = providerId ? this.options.resolveProvider(providerId) : null
      provider = resolved ?? this.options.getDefaultProvider()
      modelOverride = modelId
    } else {
      provider = this.options.getDefaultProvider()
    }

    if (!provider) {
      console.warn(`[axiom] Cronjob "${scheduledTask.name}" skipped: no provider available (configure a task default or an active provider)`)
      return null
    }

    // When the cronjob pins a specific model, pass that model through to the
    // task runner via a cloned provider config (matches the pattern used by
    // `getTaskDefaultProvider` in runtime-composition).
    if (modelOverride) {
      provider = { ...provider, enabledModels: [modelOverride] }
    }

    // Create task in the task store — sessionId is created by the
    // TaskRunner via SessionManager when the task starts.
    // A cronjob is considered to run on the "default" provider/model when its
    // stored `provider` is null — in that case `getDefaultProvider()` above
    // decided the (provider, model) pair, which matches what the Settings
    // UI exposes as the Task Default.
    const task = this.taskStore.create({
      name: scheduledTask.name,
      // A caught-up run knows it is late: marker as the first line (HANDOVER decision 7).
      prompt: catchup
        ? `${buildCatchupMarker(catchup.slot, catchup.startedAt, catchup.trigger)}\n\n${scheduledTask.prompt}`
        : scheduledTask.prompt,
      triggerType: 'cronjob',
      triggerSourceId: scheduledTask.id,
      provider: provider.name,
      model: getProviderDefaultModel(provider),
      isDefaultModel: !scheduledTask.provider,
      // Route the task result back to the cronjob's persona (runtime +
      // Telegram bot). Deterministic from the DB row, never LLM-inferred.
      agentId: scheduledTask.agentId,
      // Lean local worker: the runner refuses a non-local provider or a
      // missing schema at start (task fails, no fallback to the default).
      ...(scheduledTask.workerProfile ? { workerProfile: scheduledTask.workerProfile } : {}),
      ...(scheduledTask.outputSchema ? { outputSchema: scheduledTask.outputSchema } : {}),
    })
    // Catch-up only (regular runs pass no context): note the task row in the
    // report outbox; a failure here never blocks the start (review 2, N1).
    if (catchup?.onTaskCreated) {
      try { catchup.onTaskCreated(task.id) } catch (err) {
        console.error(`[axiom] Cronjob "${scheduledTask.name}": recording the catch-up task in the outbox failed:`, (err as Error).message)
      }
    }

    // Update last_run_at on the scheduled task
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
    this.scheduledTaskStore.update(scheduledTask.id, {
      lastRunAt: now,
      lastRunTaskId: task.id,
      lastRunStatus: 'running',
    })

    // Goal mode (§2.2): opt-in per cronjob, each run its own goal run. A goal
    // that no longer validates (check removed/edited, bad JSON) refuses the
    // run visibly instead of silently running without a goal.
    if (scheduledTask.goal) {
      const g = this.options.goal
      const init = initCronGoalRun(this.options.db, task.id, scheduledTask.goal, {
        maxDurationMinutes: g?.maxDurationMinutes ?? 30,
        systemMaxDurationMinutes: g?.systemMaxDurationMinutes ?? 60,
        workerProfile: scheduledTask.workerProfile,
        defaults: g?.getDefaults?.() ?? g?.defaults,
        checksDir: g?.checksDir,
        checksProbe: g?.checksProbe,
      })
      if (!init.ok) {
        console.warn(`[axiom] Cronjob "${scheduledTask.name}" goal refused: ${init.error}`)
        this.taskStore.update(task.id, {
          status: 'failed',
          resultStatus: 'failed',
          resultSummary: `Goal mode refused: ${init.error}`,
          errorMessage: `goal refused: ${init.error}`,
          completedAt: now,
        })
        this.scheduledTaskStore.update(scheduledTask.id, { lastRunStatus: 'failed' })
        return task.id
      }
    }

    // Build overrides from scheduled task
    const overrides: TaskOverrides = {
      toolsOverride: scheduledTask.toolsOverride,
      skillsOverride: scheduledTask.skillsOverride,
      systemPromptOverride: scheduledTask.systemPromptOverride,
      attachedSkills: scheduledTask.attachedSkills,
    }

    // Start the task
    try {
      await this.taskRunner.startTask(task, provider, overrides)

      // Subscribe to task completion to update last_run_status
      this.watchTaskCompletion(scheduledTask.id, task.id)

      return task.id
    } catch (err) {
      // Update status to failed
      this.scheduledTaskStore.update(scheduledTask.id, {
        lastRunStatus: 'failed',
      })
      throw err
    }
  }

  /**
   * Poll for task completion to update the scheduled task's last_run_status
   */
  private watchTaskCompletion(scheduledTaskId: string, taskId: string): void {
    const checkInterval = setInterval(() => {
      const task = this.taskStore.getById(taskId)
      if (!task) {
        clearInterval(checkInterval)
        return
      }

      if (task.status === 'completed' || task.status === 'failed') {
        this.scheduledTaskStore.update(scheduledTaskId, {
          lastRunStatus: task.status,
        })
        clearInterval(checkInterval)
      }
    }, 5000) // Check every 5 seconds

    // Don't keep the process alive
    if (typeof checkInterval === 'object' && 'unref' in checkInterval) {
      checkInterval.unref()
    }
  }

  // ── Catch-up of missed slots (plan scheduler-catchup) ──────────────────

  private get bundleQuietMs(): number { return this.options.catchup?.bundleQuietMs ?? 10_000 }
  private get bundleMaxMs(): number { return this.options.catchup?.bundleMaxMs ?? 60_000 }
  private get staggerMs(): number { return this.options.catchup?.staggerMs ?? 30_000 }
  private get reportRetryDelaysMs(): number[] {
    const d = this.options.catchup?.reportRetryDelaysMs
    return d && d.length > 0 ? d : CATCHUP_REPORT_RETRY_DELAYS_MS
  }
  private get reportMaxAgeMs(): number { return this.options.catchup?.reportMaxAgeMs ?? CATCHUP_REPORT_MAX_AGE_MS }

  /**
   * Note an occasion (startup, reactivation, late timer) for one cronjob.
   * Occasions close together form one bundle → one report.
   */
  private enqueueCatchup(scheduledTaskId: string, trigger: CatchupTrigger): void {
    if (!this.running) return
    if (!this.pendingCatchup.has(scheduledTaskId)) this.pendingCatchup.set(scheduledTaskId, trigger)
    this.armCatchupBundle()
  }

  private armCatchupBundle(): void {
    const now = Date.now()
    if (this.bundleTimer) clearTimeout(this.bundleTimer)
    else this.bundleOpenedAt = now
    const delay = Math.max(0, Math.min(this.bundleQuietMs, this.bundleOpenedAt + this.bundleMaxMs - now))
    this.bundleTimer = setTimeout(() => this.flushCatchupBundle(), delay)
    if (typeof this.bundleTimer === 'object' && 'unref' in this.bundleTimer) this.bundleTimer.unref()
  }

  /** Decide every pending cronjob, record missed/superseded slots, stagger the runs. */
  private flushCatchupBundle(): void {
    this.bundleTimer = null
    const pending = [...this.pendingCatchup.entries()]
    this.pendingCatchup.clear()
    const recovered = this.recovered
    this.recovered = null
    if (!this.running || (pending.length === 0 && !recovered)) return

    const now = Date.now()
    const triggers = new Set<CatchupTrigger>()
    const missed: CatchupReportMissed[] = []
    const toRun: CatchupCandidate[] = []
    const caughtUp: CatchupReportRun[] = []
    const outboxIds: string[] = []
    const owned = ownedOutbox(this.options.db)
    // Age of the report = age of its oldest entry (undeliverable limit, review 3 R1).
    const since = recovered ? Math.min(recovered.since, now) : now
    if (recovered) {
      // Left behind by a dead process: reported with this (startup) bundle.
      triggers.add('startup')
      missed.push(...recovered.missed)
      caughtUp.push(...recovered.caughtUp)
      outboxIds.push(...recovered.outboxIds)
    }

    for (const [id, trigger] of pending) {
      const task = this.scheduledTaskStore.getById(id)
      // Paused cronjobs stay paused: no run, no report (HANDOVER decision 8).
      if (!task || !task.enabled) continue
      const decision = evaluateMissedSlot(task, now)
      if (decision.action === 'none') continue
      if (decision.action === 'superseded') {
        this.scheduledTaskStore.advanceSlot(id, decision.slot.toISOString())
        console.log(`[axiom] Cronjob "${task.name}": missed slot ${decision.slot.toISOString()} superseded by the regular run at ${decision.nextSlot.toISOString()}`)
        continue
      }
      if (decision.action === 'missed') {
        // Claim it so later restarts do not report the same slot again; the
        // report entry is written in the same transaction (review 2, N1).
        const outboxId = this.scheduledTaskStore.claimSlotWithOutbox(id, decision.slot.toISOString(), {
          name: task.name, agentId: task.agentId, kind: 'missed', state: 'done', trigger,
          startedAt: null, olderMissed: decision.olderMissed, windowMinutes: decision.windowMinutes,
        })
        if (outboxId) {
          owned.add(outboxId)
          outboxIds.push(outboxId)
          triggers.add(trigger)
          missed.push({
            scheduledTaskId: id,
            name: task.name,
            agentId: task.agentId,
            slot: decision.slot,
            olderMissed: decision.olderMissed,
            windowMinutes: decision.windowMinutes,
          })
          console.warn(`[axiom] Cronjob "${task.name}": slot ${decision.slot.toISOString()} finally missed (outside the catch-up window)`)
        }
        continue
      }
      triggers.add(trigger)
      toRun.push({ task, slot: decision.slot, olderMissed: decision.olderMissed, trigger })
    }

    const triggerList = [...triggers]
    if (toRun.length === 0) {
      this.emitCatchupReport(triggerList, caughtUp, missed, outboxIds, since)
      return
    }

    // Oldest slot first; one start every `staggerMs`, also across bundles.
    toRun.sort((a, b) => a.slot.getTime() - b.slot.getTime())
    // The report goes out after the last start. If the scheduler stops before
    // (deploy, restart), stop() sends what is known so far: the finally
    // missed slots are already claimed and would otherwise never be reported.
    const pendingReport: PendingCatchupReport = { triggers: triggerList, caughtUp, missed, outboxIds, since, inFlight: 0, stopped: false }
    this.pendingReports.add(pendingReport)
    let remaining = toRun.length
    for (const candidate of toRun) {
      const startAt = Math.max(now, this.nextCatchupStartAt)
      this.nextCatchupStartAt = startAt + this.staggerMs
      const timer = setTimeout(() => {
        this.catchupTimers.delete(timer)
        pendingReport.inFlight++
        void this.runCatchup(candidate, outboxIds)
          .then(run => { if (run) caughtUp.push(run) })
          .catch(err => console.error(`[axiom] Catch-up of "${candidate.task.name}" failed:`, (err as Error).message))
          .finally(() => {
            remaining--
            pendingReport.inFlight--
            const done = remaining === 0 || (pendingReport.stopped && pendingReport.inFlight === 0)
            if (done && this.pendingReports.delete(pendingReport)) {
              this.emitCatchupReport(triggerList, caughtUp, missed, outboxIds, since)
            }
          })
      }, startAt - now)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      this.catchupTimers.add(timer)
    }
  }

  /**
   * Start one catch-up run. The slot is claimed durably first (compare-and-set),
   * so a restart, a second occasion or a racing regular run never repeats it.
   */
  private async runCatchup(candidate: CatchupCandidate, reportOutboxIds: string[]): Promise<CatchupReportRun | null> {
    const id = candidate.task.id
    const task = this.scheduledTaskStore.getById(id)
    if (!task || !task.enabled || !this.running) return null
    const startedAt = new Date()
    // Claim + report entry in one transaction: after a hard process end the
    // next start reports this run instead of losing it (review 2, N1).
    const outboxId = this.scheduledTaskStore.claimSlotWithOutbox(id, candidate.slot.toISOString(), {
      name: task.name, agentId: task.agentId, kind: 'run', state: 'claimed', trigger: candidate.trigger,
      startedAt: startedAt.toISOString(), olderMissed: candidate.olderMissed, windowMinutes: null,
    })
    if (!outboxId) {
      console.log(`[axiom] Cronjob "${task.name}": slot ${candidate.slot.toISOString()} already handled, no catch-up`)
      return null
    }
    ownedOutbox(this.options.db).add(outboxId)
    reportOutboxIds.push(outboxId)
    const ctx: CatchupRunContext = {
      slot: candidate.slot, startedAt, trigger: candidate.trigger,
      onTaskCreated: tid => this.scheduledTaskStore.setOutboxTaskId(outboxId, tid),
    }
    let taskId: string | null = null
    let error: string | undefined
    try {
      if (task.actionType === 'injection') {
        this.fireInjection(task, ctx)
        taskId = `injection-${task.id}`
      } else {
        taskId = await this.fireTask(task, ctx)
        if (!taskId) error = 'kein Provider verfügbar'
        else {
          // fireTask returns the id of a task it already failed (goal refused):
          // that run did not happen and is reported as failed (review 1, m1).
          const created = this.taskStore.getById(taskId)
          if (created?.status === 'failed') error = created.errorMessage || 'Start abgelehnt'
        }
      }
      console.log(`[axiom] Cronjob "${task.name}" caught up (slot ${candidate.slot.toISOString()}, trigger ${candidate.trigger}) → ${taskId ?? 'not started'}`)
    } catch (err) {
      error = (err as Error).message
      console.error(`[axiom] Cronjob "${task.name}" catch-up failed to start:`, error)
    }
    try {
      this.scheduledTaskStore.completeOutbox(outboxId, taskId, error ?? null)
    } catch (err) {
      console.error(`[axiom] Cronjob "${task.name}": recording the catch-up start in the outbox failed:`, (err as Error).message)
    }
    return {
      scheduledTaskId: id,
      name: task.name,
      agentId: task.agentId,
      slot: candidate.slot,
      startedAt,
      taskId,
      ...(error ? { error } : {}),
      olderMissed: candidate.olderMissed,
    }
  }

  private emitCatchupReport(triggers: CatchupTrigger[], caughtUp: CatchupReportRun[], missed: CatchupReportMissed[], outboxIds: string[], since: number = Date.now()): void {
    if (caughtUp.length === 0 && missed.length === 0) {
      this.clearOutbox(outboxIds)
      return
    }
    const { title, body } = formatCatchupReport(triggers, caughtUp, missed)
    console.log(`[axiom] ${title}\n${body}`)
    const report: CatchupReport = { triggers, createdAt: new Date(), caughtUp, missed, title, body }
    this.handOverReport({ report, outboxIds, since, attempts: 0, dueAt: 0 })
  }

  /**
   * Hand a report to the delivery hook (review 3, R1). Its entries leave the
   * outbox only once the hook confirms the durable write with an explicit
   * `true` (see `onCatchupReport`, R1b); otherwise they stay and the report is
   * tried again.
   */
  private handOverReport(u: UndeliveredReport): void {
    u.attempts++
    const hook = this.options.onCatchupReport
    // Without a hook nothing is delivered and nothing is cleared (R1b): the
    // normal retry path keeps the entries, logs every attempt on the existing
    // retry plan, and drops them with a DROPPED line at the age limit; a
    // stop() releases them so a start with a hook delivers them once.
    if (!hook) { this.reportNotDelivered(u, 'no delivery hook configured (onCatchupReport)'); return }
    let result: unknown
    try {
      result = hook({ ...u.report, attempt: u.attempts })
    } catch (err) {
      this.reportNotDelivered(u, (err as Error)?.message ?? String(err))
      return
    }
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      ;(result as PromiseLike<unknown>).then(
        ok => ok === true ? this.clearOutbox(u.outboxIds) : this.reportNotDelivered(u, notDeliveredReason(ok)),
        err => this.reportNotDelivered(u, (err as Error)?.message ?? String(err)),
      )
      return
    }
    if (result === true) { this.clearOutbox(u.outboxIds); return }
    this.reportNotDelivered(u, notDeliveredReason(result))
  }

  /** Keep a report whose hand-over failed: retry later, or drop it past the age limit (review 3, R1). */
  private reportNotDelivered(u: UndeliveredReport, reason: string): void {
    const now = Date.now()
    if (now - u.since >= this.reportMaxAgeMs) {
      this.dropReport(u, reason)
      return
    }
    if (!this.running) {
      // Stopped meanwhile: the entries stay in the outbox; released, so the
      // next start() recovers them.
      const owned = ownedOutbox(this.options.db)
      for (const id of u.outboxIds) owned.delete(id)
      console.error(`[axiom] Catch-up report delivery failed (attempt ${u.attempts}: ${reason}); kept in the outbox for the next start`)
      return
    }
    const delays = this.reportRetryDelaysMs
    // The last attempt falls on the age limit, so the drop happens on time.
    const delay = Math.min(delays[Math.min(u.attempts - 1, delays.length - 1)], u.since + this.reportMaxAgeMs - now)
    u.dueAt = now + delay
    this.undelivered.push(u)
    console.error(`[axiom] Catch-up report delivery failed (attempt ${u.attempts}: ${reason}); kept in the outbox, next attempt in ${Math.round(delay / 1000)} s`)
    this.armReportRetry()
  }

  private dropReport(u: UndeliveredReport, reason: string): void {
    const days = Math.round((Date.now() - u.since) / 86_400_000 * 10) / 10
    console.error(
      `[axiom] Catch-up report DROPPED undelivered after ${u.attempts} attempt(s), oldest entry ${days} d old (limit ${Math.round(this.reportMaxAgeMs / 3_600_000)} h), last error: ${reason}\n` +
      `${u.report.title}\n${u.report.body}`,
    )
    this.clearOutbox(u.outboxIds)
  }

  private armReportRetry(): void {
    if (this.reportRetryTimer) clearTimeout(this.reportRetryTimer)
    this.reportRetryTimer = null
    if (!this.running || this.undelivered.length === 0) return
    const next = Math.min(...this.undelivered.map(u => u.dueAt))
    this.reportRetryTimer = setTimeout(() => this.retryReports(), Math.max(0, next - Date.now()))
    if (typeof this.reportRetryTimer === 'object' && 'unref' in this.reportRetryTimer) this.reportRetryTimer.unref()
  }

  private retryReports(): void {
    this.reportRetryTimer = null
    if (!this.running) return
    const now = Date.now()
    const due = this.undelivered.filter(u => u.dueAt <= now)
    this.undelivered = this.undelivered.filter(u => u.dueAt > now)
    for (const u of due) this.handOverReport(u)
    this.armReportRetry()
  }

  private clearOutbox(outboxIds: string[]): void {
    const owned = ownedOutbox(this.options.db)
    for (const id of outboxIds) owned.delete(id)
    try {
      this.scheduledTaskStore.deleteOutbox(outboxIds)
    } catch (err) {
      console.error('[axiom] Clearing the catch-up report outbox failed:', (err as Error).message)
    }
  }

  /**
   * Report entries a dead process left behind (hard kill between claim and
   * report): each is reported once with the next bundle. A claimed run whose
   * start was never confirmed is NOT started again (HANDOVER point 5); it is
   * reported as started when its task row exists, otherwise as unconfirmed.
   */
  private recoverOutbox(): void {
    let entries: CatchupOutboxEntry[]
    try {
      entries = this.scheduledTaskStore.listOutbox()
    } catch (err) {
      console.error('[axiom] Reading the catch-up report outbox failed:', (err as Error).message)
      return
    }
    const owned = ownedOutbox(this.options.db)
    entries = entries.filter(e => !owned.has(e.id))
    // Undeliverable for longer than the age limit: dropped with the full
    // content in the error log, never silently (review 3, R1).
    const now = Date.now()
    const expired = entries.filter(e => e.createdAt && now - e.createdAt.getTime() >= this.reportMaxAgeMs)
    if (expired.length > 0) {
      const lines = expired.map(e => `${e.name}: ${e.kind === 'missed' ? 'ausgefallen' : 'nachgeholt'}, Soll ${e.slotAt} (Eintrag vom ${e.createdAt!.toISOString()})`)
      console.error(`[axiom] Catch-up report outbox: ${expired.length} entr${expired.length === 1 ? 'y' : 'ies'} DROPPED undelivered, older than ${Math.round(this.reportMaxAgeMs / 3_600_000)} h:\n${lines.join('\n')}`)
      this.clearOutbox(expired.map(e => e.id))
      entries = entries.filter(e => !expired.includes(e))
    }
    if (entries.length === 0) return
    const caughtUp: CatchupReportRun[] = []
    const missed: CatchupReportMissed[] = []
    for (const e of entries) {
      owned.add(e.id)
      if (e.kind === 'missed') {
        missed.push({
          scheduledTaskId: e.scheduledTaskId, name: e.name, agentId: e.agentId, slot: new Date(e.slotAt),
          olderMissed: e.olderMissed, windowMinutes: e.windowMinutes ?? 0,
        })
        continue
      }
      let taskId = e.taskId
      let error = e.error ?? undefined
      if (e.state === 'claimed') {
        const exists = taskId && !taskId.startsWith('injection-') ? this.taskStore.getById(taskId) : null
        if (exists) taskId = exists.id
        else { taskId = null; error = CATCHUP_START_UNCONFIRMED }
      }
      caughtUp.push({
        scheduledTaskId: e.scheduledTaskId, name: e.name, agentId: e.agentId, slot: new Date(e.slotAt),
        startedAt: new Date(e.startedAt ?? e.slotAt), taskId, ...(error ? { error } : {}), olderMissed: e.olderMissed,
      })
    }
    console.warn(`[axiom] Catch-up report outbox: ${entries.length} undelivered entr${entries.length === 1 ? 'y' : 'ies'} of an earlier process, reported with the next bundle`)
    const since = Math.min(now, ...entries.map(e => e.createdAt?.getTime() ?? now))
    this.recovered = { caughtUp, missed, outboxIds: entries.map(e => e.id), since }
    this.armCatchupBundle()
  }

  /**
   * Dispose the scheduler
   */
  dispose(): void {
    this.stop()
  }
}

interface PendingCatchupReport {
  triggers: CatchupTrigger[]
  caughtUp: CatchupReportRun[]
  missed: CatchupReportMissed[]
  /** Outbox entries of this report, deleted once it is delivered (review 2 N1, review 3 R1). */
  outboxIds: string[]
  /** Creation time of the oldest entry (age limit of an undeliverable report). */
  since: number
  /** Catch-up starts begun (slot claimed) whose start has not returned yet. */
  inFlight: number
  /** stop() ran: the report goes out when no start is in flight any more. */
  stopped: boolean
}

/** A report whose hand-over failed; its entries stay in the outbox (review 3, R1). */
interface UndeliveredReport {
  report: CatchupReport
  outboxIds: string[]
  /** Creation time of its oldest entry (ms); past `reportMaxAgeMs` it is dropped. */
  since: number
  /** Hand-over attempts so far. */
  attempts: number
  /** Next attempt (ms). */
  dueAt: number
}

function currentMinute(): Date {
  const d = new Date()
  d.setSeconds(0, 0)
  return d
}
