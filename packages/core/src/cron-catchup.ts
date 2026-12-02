// Catch-up of missed cron slots (plan scheduler-catchup, operator decision 20.11.2026).
//
// Pure decision logic, no timers and no DB writes: the scheduler asks "which
// slot of this cronjob was missed, and what do we do about it?" at three
// occasions (startup, reactivation, late timer) and acts on the answer.
//
// Rules (HANDOVER decisions 2–4):
//  * Only the MOST RECENT missed slot counts. Older missed slots are counted
//    for the report, never run.
//  * Slot older than the cronjob's window (default 180 min, 0 = never) → no
//    run, reported as finally missed.
//  * Next regular slot within SUPERSEDE_MS → no run and no report: the
//    regular run is about to happen anyway (no flood for "every 15 min").
//  * Otherwise → one catch-up run.
//
// All cron arithmetic uses the process-local wall clock, exactly like
// `getNextRunTime` (the container runs with TZ=Europe/Berlin). Durations are
// absolute milliseconds, so a DST switch inside a gap does not distort the
// delay.

import { cronDayMatches, getNextRunTime, parseCronExpression } from './cron-parser.js'
import type { ScheduledTask } from './scheduled-task-store.js'

/** Default catch-up window when a cronjob sets none. */
export const DEFAULT_CATCHUP_WINDOW_MINUTES = 180
/** Upper bound for a per-cronjob window (7 days). */
export const MAX_CATCHUP_WINDOW_MINUTES = 7 * 24 * 60
/** A missed slot is dropped silently when the next regular slot is this close. */
export const SUPERSEDE_MS = 30 * 60_000
/** A timer that fires this much after its slot counts as late (process stalled). */
export const LATE_TIMER_THRESHOLD_MS = 2 * 60_000
/**
 * How many local days the missed-slot search walks back at most (10 years).
 * The walk is per day, so even this bound is cheap; in practice it stops at
 * the cronjob's reference (last slot, last run or creation).
 */
export const MAX_LOOKBACK_DAYS = 3660

export type CatchupTrigger = 'startup' | 'reactivation' | 'late_timer'

export type MissedSlotDecision =
  | { action: 'none' }
  | { action: 'run'; slot: Date; olderMissed: number }
  | { action: 'missed'; slot: Date; olderMissed: number; windowMinutes: number }
  | { action: 'superseded'; slot: Date; nextSlot: Date }

/** Effective window in minutes: NULL → default, clamped to [0, MAX]. */
export function effectiveCatchupWindowMinutes(task: Pick<ScheduledTask, 'catchupWindowMinutes'>): number {
  const raw = task.catchupWindowMinutes
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return DEFAULT_CATCHUP_WINDOW_MINUTES
  return Math.min(MAX_CATCHUP_WINDOW_MINUTES, Math.max(0, Math.floor(raw)))
}

/** Validates a window given by a user/tool. Returns an error text or null. */
export function validateCatchupWindowMinutes(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_CATCHUP_WINDOW_MINUTES) {
    return `catchup_window_minutes must be an integer between 0 and ${MAX_CATCHUP_WINDOW_MINUTES} (0 = never catch up)`
  }
  return null
}

/** SQLite `datetime('now')` format ("YYYY-MM-DD HH:MM:SS", UTC) or ISO → ms. */
export function parseDbTimestamp(value: string | null | undefined): number | null {
  if (!value) return null
  const iso = value.includes('T') ? value : value.replace(' ', 'T') + 'Z'
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/**
 * The instant up to which this cronjob's slots are accounted for: the later
 * of the last handled slot and the last run (an older image that ran a slot
 * after a rollback only wrote `last_run_at`), else its creation.
 */
export function catchupReference(task: Pick<ScheduledTask, 'lastSlotAt' | 'lastRunAt' | 'createdAt'>): number | null {
  const slot = parseDbTimestamp(task.lastSlotAt)
  const run = parseDbTimestamp(task.lastRunAt)
  if (slot !== null || run !== null) return Math.max(slot ?? -Infinity, run ?? -Infinity)
  return parseDbTimestamp(task.createdAt)
}

/**
 * Most recent slot in (reference, now], plus the number of older slots in
 * that range. Walks local calendar days backwards (not minutes), so the cost
 * does not depend on how old the reference is; a fixed date 41 or 400 days
 * ago is found like one from yesterday (bounded by MAX_LOOKBACK_DAYS).
 *
 * Slot set = the instants {@link getNextRunTime} produces: a local time that
 * does not exist (DST spring forward) is no slot, a local time that exists
 * twice (DST fall back) is ONE slot, its first occurrence (`new Date(y, m, d,
 * h, min)` yields exactly that instant).
 */
export function findMissedSlots(
  schedule: string,
  referenceMs: number,
  nowMs: number,
): { latest: Date; olderMissed: number } | null {
  const fields = parseCronExpression(schedule)
  const hoursDesc = [...fields.hours].sort((a, b) => b - a)
  const minutesDesc = [...fields.minutes].sort((a, b) => b - a)
  const perFullDay = fields.hours.length * fields.minutes.length
  const now = new Date(nowMs)
  const ref = new Date(referenceMs)
  const refDayKey = dayKey(ref.getFullYear(), ref.getMonth(), ref.getDate())
  let latest: Date | null = null
  let count = 0

  for (let i = 0; i <= MAX_LOOKBACK_DAYS; i++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12, 0, 0, 0)
    const y = day.getFullYear(), m = day.getMonth(), d = day.getDate()
    const key = dayKey(y, m, d)
    if (key < refDayKey) break
    if (!cronDayMatches(fields, day)) continue

    const boundaryDay = i === 0 || key === refDayKey
    const dstDay = new Date(y, m, d, 0, 0).getTimezoneOffset() !== new Date(y, m, d + 1, 0, 0).getTimezoneOffset()
    if (latest !== null && !boundaryDay && !dstDay) {
      // Whole day inside (reference, now], no DST change: every combination is a slot.
      count += perFullDay
      continue
    }
    for (const h of hoursDesc) {
      for (const min of minutesDesc) {
        const c = new Date(y, m, d, h, min, 0, 0)
        if (c.getHours() !== h || c.getMinutes() !== min) continue // does not exist (spring forward)
        const t = c.getTime()
        if (t > nowMs || t <= referenceMs) continue
        if (latest === null) latest = c
        count++
      }
    }
  }
  return latest ? { latest, olderMissed: count - 1 } : null
}

function dayKey(y: number, m: number, d: number): number {
  return y * 10_000 + (m + 1) * 100 + d
}

/** Decide what to do about the missed slots of one enabled cronjob. */
export function evaluateMissedSlot(task: ScheduledTask, nowMs: number): MissedSlotDecision {
  const reference = catchupReference(task)
  if (reference === null) return { action: 'none' }
  let found: ReturnType<typeof findMissedSlots>
  try {
    found = findMissedSlots(task.schedule, reference, nowMs)
  } catch {
    return { action: 'none' } // unparsable schedule: the regular path logs it
  }
  if (!found) return { action: 'none' }

  const { latest, olderMissed } = found
  const windowMinutes = effectiveCatchupWindowMinutes(task)
  const ageMs = nowMs - latest.getTime()
  if (windowMinutes === 0 || ageMs > windowMinutes * 60_000) {
    return { action: 'missed', slot: latest, olderMissed, windowMinutes }
  }

  const next = getNextRunTime(parseCronExpression(task.schedule), new Date(nowMs))
  if (next && next.getTime() - nowMs <= SUPERSEDE_MS) {
    return { action: 'superseded', slot: latest, nextSlot: next }
  }
  return { action: 'run', slot: latest, olderMissed }
}

/** Local ISO-8601 with offset, e.g. "2026-11-19T08:20:00+01:00". */
export function toLocalIsoWithOffset(date: Date): string {
  const pad = (n: number) => String(Math.abs(n)).padStart(2, '0')
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`
}

/** "19.11. 08:20" in process-local time. */
export function formatLocalShort(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}. ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function delayMinutes(slot: Date, startedAt: Date): number {
  return Math.max(0, Math.round((startedAt.getTime() - slot.getTime()) / 60_000))
}

/**
 * Machine-readable first line of a catch-up task prompt (HANDOVER decision 7).
 * Depot slots are time-bound, so the run must know it is late.
 */
export function buildCatchupMarker(slot: Date, startedAt: Date, trigger: CatchupTrigger): string {
  return `<catchup scheduled_for="${toLocalIsoWithOffset(slot)}" started_at="${toLocalIsoWithOffset(startedAt)}"`
    + ` delay_minutes="${delayMinutes(slot, startedAt)}" trigger="${trigger}"/>`
}

/** The leading `<catchup …/>` marker of a task prompt, or null. */
export function extractCatchupMarker(prompt: string): string | null {
  const m = /^<catchup [^>]*\/>/.exec(prompt)
  return m ? m[0] : null
}

/** Human-readable prefix of a caught-up reminder (injection). */
export function buildCatchupReminderPrefix(slot: Date, startedAt: Date): string {
  return `(Nachgeholt – Soll ${formatLocalShort(slot)}, ${delayMinutes(slot, startedAt)} min verspätet)`
}

export interface CatchupReportRun {
  scheduledTaskId: string
  name: string
  agentId: string
  slot: Date
  startedAt: Date
  /** Task id, `injection-<id>` for reminders, null when no task was created. */
  taskId: string | null
  /** Set when the run did not start (also with a task id: goal refused). */
  error?: string
  olderMissed: number
}

export interface CatchupReportMissed {
  scheduledTaskId: string
  name: string
  agentId: string
  slot: Date
  olderMissed: number
  windowMinutes: number
}

/** One bundled report per occasion (HANDOVER decision 6). */
export interface CatchupReport {
  triggers: CatchupTrigger[]
  createdAt: Date
  caughtUp: CatchupReportRun[]
  missed: CatchupReportMissed[]
  title: string
  body: string
  /**
   * Hand-over attempt of this report, 1 = first (review 3, R1). A retry after
   * a failed feed write carries the same report with a higher number.
   */
  attempt?: number
}

const TRIGGER_LABEL: Record<CatchupTrigger, string> = {
  startup: 'Neustart',
  reactivation: 'Reaktivierung',
  late_timer: 'verspäteter Timer',
}

export function formatCatchupReport(
  triggers: CatchupTrigger[],
  caughtUp: CatchupReportRun[],
  missed: CatchupReportMissed[],
): { title: string; body: string } {
  // A run with an error did not happen, even when a (failed) task id exists.
  const failedStarts = caughtUp.filter(r => !r.taskId || r.error)
  const okRuns = caughtUp.filter(r => r.taskId && !r.error)
  const parts: string[] = []
  if (okRuns.length) parts.push(`${okRuns.length} nachgeholt`)
  const lost = missed.length + failedStarts.length
  if (lost) parts.push(`${lost} ausgefallen`)
  const title = `Cronjobs: ${parts.join(', ') || 'keine Änderung'}`

  const lines: string[] = [`Anlass: ${triggers.map(t => TRIGGER_LABEL[t]).join(', ')}`]
  const older = (n: number) => (n === 1 ? '; 1 älterer Termin nicht nachgeholt' : n > 1 ? `; ${n} ältere Termine nicht nachgeholt` : '')
  if (okRuns.length) {
    lines.push('', 'Nachgeholt:')
    for (const r of okRuns) {
      lines.push(`- ${r.name}: Soll ${formatLocalShort(r.slot)}, gestartet ${formatLocalShort(r.startedAt)} (${delayMinutes(r.slot, r.startedAt)} min verspätet)${older(r.olderMissed)}`)
    }
  }
  if (lost) {
    lines.push('', 'Endgültig ausgefallen:')
    for (const m of missed) {
      const why = m.windowMinutes === 0 ? 'Nachholen abgeschaltet' : `älter als das Nachholfenster von ${m.windowMinutes} min`
      lines.push(`- ${m.name}: Soll ${formatLocalShort(m.slot)} (${why})${older(m.olderMissed)}`)
    }
    for (const r of failedStarts) {
      lines.push(`- ${r.name}: Soll ${formatLocalShort(r.slot)} (Nachhol-Start fehlgeschlagen: ${r.error ?? 'unbekannt'})`)
    }
  }
  return { title, body: lines.join('\n') }
}
