import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore, initTasksTable } from './task-store.js'
import {
  acquireGoalLease,
  advanceGoal,
  claimGoalOutbox,
  renewGoalOutboxClaim,
  drainGoalOutbox,
  ensureGoalSchema,
  getGoal,
  getGoalRound,
  goalLeaseOwnerId,
  initGoal,
  lineageRoundCostUsd,
  listGoalOutbox,
  listGoalRounds,
  listPendingGoalOutbox,
  listRecoverableGoals,
  planGoalTransition,
  recordGoalUsage,
  releaseGoalLease,
  renewGoalLease,
  shiftGoalDeadline,
  failGoalOutboxAttempt,
  goalDeliveryBackoffMs,
  markGoalOutboxDelivered,
} from './goal-store.js'
import type { GoalEvent, GoalSnapshot, GoalState } from './goal-store.js'

const T0 = new Date('2026-11-20T10:00:00.000Z')

describe('goal-store', () => {
  let db: Database
  let store: TaskStore
  const tmpFiles: string[] = []

  function tmpDbPath(): string {
    const p = path.join(os.tmpdir(), `axiom-goal-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    tmpFiles.push(p)
    return p
  }

  function newGoalTask(opts: { maxRounds?: number; checkId?: string | null; lineageId?: string; startRound?: number } = {}): string {
    const task = store.create({ name: 'goal', prompt: 'p', triggerType: 'user' })
    const ok = initGoal(
      db,
      task.id,
      {
        condition: 'All core tests pass and the report exists.',
        checkId: opts.checkId === undefined ? 'core-tests' : opts.checkId,
        checkSha256: 'abc',
        maxRounds: opts.maxRounds ?? 2,
        deadlineAt: new Date(T0.getTime() + 60 * 60_000),
        deadlineCapAt: new Date(T0.getTime() + 120 * 60_000),
        budgetUsd: 5,
        lineageId: opts.lineageId,
        startRound: opts.startRound,
        startManifest: { files: { 'package.json': 'h1' } },
      },
      T0,
    )
    expect(ok).toBe(true)
    return task.id
  }

  function step(id: string, event: GoalEvent) {
    const snap = getGoal(db, id)!
    return advanceGoal(db, id, snap.version, event, { now: T0 })
  }

  beforeEach(() => {
    db = initDatabase(tmpDbPath())
    store = new TaskStore(db)
  })

  afterEach(() => {
    db.close()
    for (const f of tmpFiles) {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(f + suffix) } catch { /* ignore */ }
      }
    }
    tmpFiles.length = 0
  })

  describe('schema', () => {
    it('adds goal columns and tables via initDatabase, idempotently', () => {
      const cols = (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name)
      for (const c of ['goal_condition', 'goal_state', 'goal_version', 'goal_lease_owner', 'goal_cancel_requested', 'goal_start_manifest_json', 'goal_deadline_cap_at']) {
        expect(cols).toContain(c)
      }
      ensureGoalSchema(db)
      ensureGoalSchema(db)
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name)
      expect(tables).toContain('goal_rounds')
      expect(tables).toContain('goal_outbox')
    })

    it('migrates a store-level tasks table via initTasksTable', () => {
      const raw = new BetterSqlite3(':memory:')
      initTasksTable(raw)
      const cols = (raw.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name)
      expect(cols).toContain('goal_state')
      expect(cols).toContain('goal_lineage_id')
      raw.close()
    })

    it('leaves normal tasks untouched (no goal snapshot)', () => {
      const task = store.create({ name: 'n', prompt: 'p', triggerType: 'user' })
      expect(getGoal(db, task.id)).toBeNull()
      const res = advanceGoal(db, task.id, 0, { type: 'round_completed', hasCheck: false })
      expect(res).toMatchObject({ ok: false, error: 'not_goal' })
      expect(store.getById(task.id)?.status).toBe('running')
    })
  })

  describe('initGoal', () => {
    it('starts in running, version 1, round 1 opened, lineage = own id', () => {
      const id = newGoalTask()
      const snap = getGoal(db, id)!
      expect(snap).toMatchObject({ state: 'running', version: 1, round: 1, lineageId: id, maxRounds: 2, budgetUsd: 5, cancelRequested: false })
      expect(snap.startManifest).toEqual({ files: { 'package.json': 'h1' } })
      const rounds = listGoalRounds(db, id)
      expect(rounds).toHaveLength(1)
      expect(rounds[0]).toMatchObject({ round: 1, startedAt: T0.toISOString(), endedAt: null })
    })

    it('refuses a second init on the same task', () => {
      const id = newGoalTask()
      expect(initGoal(db, id, { condition: 'x'.repeat(30), maxRounds: 2, deadlineAt: T0, deadlineCapAt: T0, budgetUsd: 1 })).toBe(false)
    })

    it('continuation inherits lineage and used rounds', () => {
      const first = newGoalTask()
      const second = newGoalTask({ lineageId: first, startRound: 2, maxRounds: 3 })
      expect(getGoal(db, second)).toMatchObject({ lineageId: first, round: 2 })
      recordGoalUsage(db, first, { costUsd: 0.5 })
      recordGoalUsage(db, second, { costUsd: 0.25 })
      expect(lineageRoundCostUsd(db, first)).toBeCloseTo(0.75)
    })
  })

  describe('transition table (§3.3)', () => {
    it('completed + check green + met → met, one result outbox entry', () => {
      const id = newGoalTask()
      expect(step(id, { type: 'round_completed', hasCheck: true, usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.1 } })).toMatchObject({ ok: true, to: 'checking', version: 2 })
      expect(step(id, { type: 'check_finished', checkClass: 'green', outputRedacted: 'ok', durationMs: 1200 })).toMatchObject({ ok: true, to: 'evaluating', version: 3 })
      const res = step(id, { type: 'verdict', verdict: 'met', reason: 'all green', evaluatorProvider: 'anthropic', evaluatorModel: 'm', dataClass: 'normal', sentFields: ['condition', 'summary'], usage: { costUsd: 0.02 } })
      expect(res).toMatchObject({ ok: true, to: 'met', version: 4 })
      expect(res.outbox).toMatchObject({ kind: 'result', goalVersion: 4, payload: { goalState: 'met', round: 1, silent: false } })
      const r = getGoalRound(db, id, 1)!
      expect(r).toMatchObject({ verdict: 'met', checkClass: 'green', checkDurationMs: 1200, inputTokens: 100, outputTokens: 10, evaluatorProvider: 'anthropic', dataClass: 'normal' })
      expect(r.costUsd).toBeCloseTo(0.12)
      expect(r.sentFields).toEqual(['condition', 'summary'])
      expect(r.endedAt).toBe(T0.toISOString())
      expect(listPendingGoalOutbox(db, id)).toHaveLength(1)
    })

    it('no check → evaluating directly', () => {
      const id = newGoalTask({ checkId: null })
      expect(step(id, { type: 'round_completed', hasCheck: false })).toMatchObject({ ok: true, to: 'evaluating' })
    })

    it('check red skips the evaluator: not_met → continuing, then next round', () => {
      const id = newGoalTask({ maxRounds: 2 })
      step(id, { type: 'round_completed', hasCheck: true })
      const res = step(id, { type: 'check_finished', checkClass: 'red', outputRedacted: '1 failed' })
      expect(res).toMatchObject({ ok: true, to: 'continuing' })
      expect(res.outbox).toBeUndefined()
      expect(getGoalRound(db, id, 1)).toMatchObject({ verdict: 'not_met', checkClass: 'red' })
      // A verdict arriving now is rejected: the evaluator was never in play.
      expect(step(id, { type: 'verdict', verdict: 'met' })).toMatchObject({ ok: false, error: 'invalid_transition' })
      const cont = step(id, { type: 'continue_round', restart: true, externalActions: [{ tool: 'shell', status: 'done' }] })
      expect(cont).toMatchObject({ ok: true, to: 'running', round: 2 })
      const r2 = getGoalRound(db, id, 2)!
      expect(r2.restart).toBe(true)
      expect(r2.externalActions).toEqual([{ tool: 'shell', status: 'done' }])
    })

    it('check error in the last round → not_met_exhausted, reported', () => {
      const id = newGoalTask({ maxRounds: 1 })
      step(id, { type: 'round_completed', hasCheck: true })
      const res = step(id, { type: 'check_finished', checkClass: 'check_error' })
      expect(res).toMatchObject({ ok: true, to: 'not_met_exhausted' })
      expect(res.outbox?.payload).toMatchObject({ goalState: 'not_met_exhausted', silent: false })
    })

    it('a red check can never become met, even if the evaluator is called', () => {
      const snap: GoalSnapshot = { ...baseSnapshot(), state: 'checking' }
      const plan = planGoalTransition(snap, { type: 'check_finished', checkClass: 'red' })
      expect(plan.ok && plan.plan.to).not.toBe('met')
    })

    it('evaluator not_met → continuing, last round → not_met_exhausted', () => {
      const id = newGoalTask({ maxRounds: 2, checkId: null })
      step(id, { type: 'round_completed', hasCheck: false })
      expect(step(id, { type: 'verdict', verdict: 'not_met', gaps: ['a', 'b', 'c', 'd', 'e', 'f'] })).toMatchObject({ to: 'continuing' })
      expect(getGoalRound(db, id, 1)!.gaps).toEqual(['a', 'b', 'c', 'd', 'e'])
      step(id, { type: 'continue_round' })
      step(id, { type: 'round_completed', hasCheck: false })
      const res = step(id, { type: 'verdict', verdict: 'not_met' })
      expect(res).toMatchObject({ to: 'not_met_exhausted', round: 2 })
      expect(listGoalRounds(db, id)).toHaveLength(2)
    })

    it('continue_round past max_rounds is rejected', () => {
      const snap: GoalSnapshot = { ...baseSnapshot(), state: 'continuing', round: 2, maxRounds: 2 }
      expect(planGoalTransition(snap, { type: 'continue_round' }).ok).toBe(false)
    })

    it('blocked → terminal blocked; blocked needing a user decision → pause card', () => {
      const a = newGoalTask({ checkId: null })
      step(a, { type: 'round_completed', hasCheck: false })
      expect(step(a, { type: 'verdict', verdict: 'blocked', reason: 'impossible' })).toMatchObject({ to: 'blocked', outbox: { kind: 'result' } })
      const b = newGoalTask({ checkId: null })
      step(b, { type: 'round_completed', hasCheck: false })
      expect(step(b, { type: 'verdict', verdict: 'blocked', blockedNeedsUser: true })).toMatchObject({ to: 'effect_uncertain', outbox: { kind: 'pause_card' } })
    })

    it('silent + met stays silent; silent + exhaustion is reported', () => {
      const a = newGoalTask({ checkId: null })
      step(a, { type: 'round_completed', hasCheck: false, resultSilent: true })
      expect(step(a, { type: 'verdict', verdict: 'met' }).outbox?.payload.silent).toBe(true)
      const b = newGoalTask({ maxRounds: 1 })
      step(b, { type: 'round_completed', hasCheck: true, resultSilent: true })
      expect(step(b, { type: 'check_finished', checkClass: 'red' }).outbox?.payload).toMatchObject({ goalState: 'not_met_exhausted', silent: false })
    })

    it('terminate from any non-terminal state closes the round with the reason', () => {
      for (const state of ['exhausted_deadline', 'exhausted_budget', 'integrity_violation', 'guard', 'error'] as const) {
        const id = newGoalTask()
        step(id, { type: 'round_completed', hasCheck: true })
        const res = step(id, { type: 'terminate', state, reason: `r-${state}` })
        expect(res).toMatchObject({ ok: true, to: state, outbox: { kind: 'result', payload: { goalState: state, reason: `r-${state}` } } })
        expect(getGoalRound(db, id, 1)).toMatchObject({ reason: `r-${state}`, endedAt: T0.toISOString() })
      }
    })

    it('terminal states accept no further events', () => {
      const id = newGoalTask({ checkId: null })
      step(id, { type: 'round_completed', hasCheck: false })
      step(id, { type: 'verdict', verdict: 'met' })
      for (const ev of [{ type: 'terminate', state: 'error' }, { type: 'cancel_requested' }, { type: 'continue_round' }] as GoalEvent[]) {
        expect(step(id, ev)).toMatchObject({ ok: false, error: 'terminal', from: 'met' })
      }
      expect(getGoal(db, id)!.version).toBe(3)
    })

    it('rejects events that do not fit the state without changing anything', () => {
      const id = newGoalTask()
      const before = getGoal(db, id)!
      expect(step(id, { type: 'check_finished', checkClass: 'green' })).toMatchObject({ ok: false, error: 'invalid_transition', from: 'running' })
      expect(step(id, { type: 'resume_confirmed' })).toMatchObject({ ok: false, error: 'invalid_transition' })
      expect(getGoal(db, id)).toEqual(before)
      expect(listGoalOutbox(db, id)).toHaveLength(0)
    })
  })

  describe('optimistic versioning (§10)', () => {
    it('stale version is discarded and changes nothing', () => {
      const id = newGoalTask()
      const v1 = getGoal(db, id)!.version
      expect(advanceGoal(db, id, v1, { type: 'round_completed', hasCheck: true }).ok).toBe(true)
      const stale = advanceGoal(db, id, v1, { type: 'round_completed', hasCheck: false })
      expect(stale).toMatchObject({ ok: false, error: 'version_conflict', from: 'checking', version: v1 + 1 })
      expect(getGoal(db, id)!.state).toBe('checking')
    })

    it('version is monotonic over a whole run', () => {
      const id = newGoalTask({ maxRounds: 3 })
      const seen: number[] = [getGoal(db, id)!.version]
      const events: GoalEvent[] = [
        { type: 'round_completed', hasCheck: true },
        { type: 'check_finished', checkClass: 'red' },
        { type: 'continue_round' },
        { type: 'round_completed', hasCheck: true },
        { type: 'check_finished', checkClass: 'green' },
        { type: 'verdict', verdict: 'met' },
      ]
      for (const ev of events) seen.push(step(id, ev).version!)
      expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7])
      expect(getGoal(db, id)).toMatchObject({ state: 'met', round: 2 })
    })

    it('a failure inside the transaction rolls back state and round rows', () => {
      const id = newGoalTask({ checkId: null })
      step(id, { type: 'round_completed', hasCheck: false })
      // Make the outbox write (last statement of the transaction) fail hard.
      db.exec('ALTER TABLE goal_outbox RENAME TO goal_outbox_gone')
      expect(() => step(id, { type: 'verdict', verdict: 'met' })).toThrow()
      db.exec('ALTER TABLE goal_outbox_gone RENAME TO goal_outbox')
      const snap = getGoal(db, id)!
      expect(snap).toMatchObject({ state: 'evaluating', version: 2 })
      expect(getGoalRound(db, id, 1)).toMatchObject({ verdict: null, endedAt: null })
      expect(step(id, { type: 'verdict', verdict: 'met' })).toMatchObject({ ok: true, to: 'met' })
    })
  })

  describe('cancel wins (§10)', () => {
    it('cancel during evaluating: a late met is stored as cancelled, result stays readable', () => {
      const id = newGoalTask({ checkId: null })
      step(id, { type: 'round_completed', hasCheck: false })
      expect(step(id, { type: 'cancel_requested' })).toMatchObject({ ok: true, to: 'evaluating' })
      expect(getGoal(db, id)!.cancelRequested).toBe(true)
      const late = step(id, { type: 'verdict', verdict: 'met', reason: 'looked fine' })
      expect(late).toMatchObject({ ok: true, to: 'cancelled', outbox: { payload: { goalState: 'cancelled' } } })
      expect(getGoalRound(db, id, 1)).toMatchObject({ verdict: 'met', reason: 'looked fine' })
    })

    it('cancel during checking: cancel_confirmed ends the run', () => {
      const id = newGoalTask()
      step(id, { type: 'round_completed', hasCheck: true })
      step(id, { type: 'cancel_requested' })
      expect(step(id, { type: 'cancel_requested' })).toMatchObject({ ok: false, error: 'invalid_transition' })
      expect(step(id, { type: 'cancel_confirmed' })).toMatchObject({ ok: true, to: 'cancelled' })
    })

    it('cancel in a paused or idle state ends immediately', () => {
      for (const setup of ['continuing', 'effect_uncertain'] as const) {
        const id = newGoalTask({ maxRounds: 3 })
        step(id, { type: 'round_completed', hasCheck: true })
        step(id, { type: 'check_finished', checkClass: 'red' })
        if (setup === 'effect_uncertain') step(id, { type: 'effect_uncertain', externalActions: [{ tool: 'email_send', status: 'unknown' }] })
        expect(getGoal(db, id)!.state).toBe(setup)
        expect(step(id, { type: 'cancel_requested' })).toMatchObject({ ok: true, to: 'cancelled' })
      }
    })

    it('cancel_confirmed without a request is rejected', () => {
      const id = newGoalTask()
      expect(step(id, { type: 'cancel_confirmed' })).toMatchObject({ ok: false, error: 'invalid_transition' })
    })
  })

  describe('effect_uncertain pause (§9)', () => {
    it('stores the effect list, emits a pause card, resume opens a restart round', () => {
      const id = newGoalTask({ maxRounds: 3 })
      const res = step(id, { type: 'effect_uncertain', externalActions: [{ tool: 'email_send', status: 'unknown' }] })
      expect(res).toMatchObject({ ok: true, to: 'effect_uncertain', outbox: { kind: 'pause_card' } })
      expect(getGoalRound(db, id, 1)!.externalActions).toEqual([{ tool: 'email_send', status: 'unknown' }])
      expect(listRecoverableGoals(db, T0).map((g) => g.taskId)).not.toContain(id)
      expect(step(id, { type: 'resume_confirmed' })).toMatchObject({ ok: true, to: 'running', round: 2 })
      expect(getGoalRound(db, id, 2)!.restart).toBe(true)
    })

    it('resume after the last round ends as not_met_exhausted', () => {
      const id = newGoalTask({ maxRounds: 1 })
      step(id, { type: 'effect_uncertain', externalActions: [] })
      expect(step(id, { type: 'resume_confirmed' })).toMatchObject({ to: 'not_met_exhausted' })
    })
  })

  describe('outbox (§10)', () => {
    it('delivers exactly once, also with two concurrent drainers', async () => {
      const id = newGoalTask({ checkId: null })
      step(id, { type: 'round_completed', hasCheck: false })
      step(id, { type: 'verdict', verdict: 'met' })
      const delivered: string[] = []
      const deliver = (e: { taskId: string; goalVersion: number }) => { delivered.push(`${e.taskId}:${e.goalVersion}`) }
      const [a, b] = await Promise.all([drainGoalOutbox(db, deliver), drainGoalOutbox(db, deliver)])
      expect(a + b).toBe(1)
      expect(delivered).toEqual([`${id}:3`])
      expect(await drainGoalOutbox(db, deliver)).toBe(0)
    })

    it('crash between met and delivery: entry survives reopen and is delivered once', async () => {
      const file = tmpDbPath()
      const db1 = initDatabase(file)
      const s1 = new TaskStore(db1)
      const t = s1.create({ name: 'g', prompt: 'p', triggerType: 'user' })
      initGoal(db1, t.id, { condition: 'c'.repeat(30), maxRounds: 1, deadlineAt: T0, deadlineCapAt: T0, budgetUsd: 1 }, T0)
      advanceGoal(db1, t.id, 1, { type: 'round_completed', hasCheck: false })
      advanceGoal(db1, t.id, 2, { type: 'verdict', verdict: 'met' })
      db1.close() // "crash" before any delivery
      const db2 = initDatabase(file)
      const out: number[] = []
      expect(await drainGoalOutbox(db2, (e) => { out.push(e.goalVersion) })).toBe(1)
      expect(await drainGoalOutbox(db2, (e) => { out.push(e.goalVersion) })).toBe(0)
      expect(out).toEqual([3])
      db2.close()
    })

    it('failed delivery releases the entry for a retry', async () => {
      const id = newGoalTask({ maxRounds: 1 })
      step(id, { type: 'terminate', state: 'error', reason: 'boom' })
      expect(await drainGoalOutbox(db, () => { throw new Error('channel down') })).toBe(0)
      expect(listPendingGoalOutbox(db, id)).toHaveLength(1)
      expect(await drainGoalOutbox(db, () => {})).toBe(1)
      expect(claimGoalOutbox(db, id, 2)).toBe(false)
    })

    it('Review3 B2 (probe-review3): a live claim is not re-entered by the same owner; only the holder renews it', () => {
      const id = newGoalTask({ maxRounds: 1 })
      step(id, { type: 'terminate', state: 'error', reason: 'boom' })
      const v = listPendingGoalOutbox(db, id)[0]!.goalVersion
      expect(claimGoalOutbox(db, id, v, T0, 'runner-A', 1000)).toBe(true)
      expect(claimGoalOutbox(db, id, v, T0, 'runner-A', 1000)).toBe(false)
      expect(claimGoalOutbox(db, id, v, T0, 'runner-B', 1000)).toBe(false)
      expect(renewGoalOutboxClaim(db, id, v, 'runner-B', T0, 1000)).toBe(false)
      expect(renewGoalOutboxClaim(db, id, v, 'runner-A', T0, 5000)).toBe(true)
      expect(claimGoalOutbox(db, id, v, new Date(T0.getTime() + 2000), 'runner-B', 1000)).toBe(false)
      // Expired (crashed holder): any deliverer may take over.
      expect(claimGoalOutbox(db, id, v, new Date(T0.getTime() + 6000), 'runner-B', 1000)).toBe(true)
    })

    it('Review4 M1: a failed attempt releases only its own claim, backs off and escalates at the limit; a stale attempt cannot fail or acknowledge', () => {
      expect([1, 2, 3, 4, 10, 40].map((n) => goalDeliveryBackoffMs(n, 30_000, 900_000))).toEqual([0, 30_000, 60_000, 120_000, 900_000, 900_000])
      const id = newGoalTask({ maxRounds: 1 })
      step(id, { type: 'terminate', state: 'error', reason: 'boom' })
      const v = listPendingGoalOutbox(db, id)[0]!.goalVersion
      const at = (ms: number) => new Date(T0.getTime() + ms)
      expect(claimGoalOutbox(db, id, v, T0, 'a1', 1000)).toBe(true)
      expect(failGoalOutboxAttempt(db, id, v, 'other', 'x', { now: T0 })).toBeNull()
      expect(failGoalOutboxAttempt(db, id, v, 'a1', 'timed out', { now: T0, backoffMs: 100, maxAttempts: 3 })).toMatchObject({ attempts: 1, escalated: false })
      expect(markGoalOutboxDelivered(db, id, v, 'a1')).toBe(false) // late success of the failed attempt
      expect(claimGoalOutbox(db, id, v, T0, 'a2', 1000)).toBe(true) // first retry immediate
      expect(failGoalOutboxAttempt(db, id, v, 'a2', 'down', { now: T0, backoffMs: 100, maxAttempts: 3 })).toMatchObject({ attempts: 2, escalated: false })
      expect(claimGoalOutbox(db, id, v, at(50), 'a3', 1000)).toBe(false) // backoff not due
      expect(claimGoalOutbox(db, id, v, at(100), 'a3', 1000)).toBe(true)
      expect(failGoalOutboxAttempt(db, id, v, 'a3', 'down', { now: at(100), backoffMs: 100, maxAttempts: 3 })).toMatchObject({ attempts: 3, escalated: true })
      const e = listPendingGoalOutbox(db, id)[0]!
      expect(e).toMatchObject({ deliveryAttempts: 3, lastError: 'down', nextAttemptAt: null })
      expect(e.escalatedAt).not.toBeNull()
      expect(claimGoalOutbox(db, id, v, at(10_000_000), 'a4', 1000)).toBe(false) // escalated: no automatic retry
    })
  })

  describe('lease (§10)', () => {
    it('two runner instances: only one holds the lease until it expires', () => {
      const id = newGoalTask()
      expect(acquireGoalLease(db, id, 'A', 60_000, T0)).toBe(true)
      expect(acquireGoalLease(db, id, 'B', 60_000, new Date(T0.getTime() + 30_000))).toBe(false)
      expect(renewGoalLease(db, id, 'B', 60_000, T0)).toBe(false)
      expect(renewGoalLease(db, id, 'A', 60_000, new Date(T0.getTime() + 30_000))).toBe(true)
      // A's renewed lease runs until T0+90s.
      expect(acquireGoalLease(db, id, 'B', 60_000, new Date(T0.getTime() + 80_000))).toBe(false)
      expect(acquireGoalLease(db, id, 'B', 60_000, new Date(T0.getTime() + 90_001))).toBe(true)
      expect(getGoal(db, id)!.leaseOwner).toBe('B')
      expect(releaseGoalLease(db, id, 'A')).toBe(false)
      expect(releaseGoalLease(db, id, 'B')).toBe(true)
      expect(getGoal(db, id)!.leaseOwner).toBeNull()
    })

    it('advanceGoal with leaseOwner refuses events while another owner holds a live lease', () => {
      const id = newGoalTask()
      acquireGoalLease(db, id, 'A', 60_000, T0)
      const res = advanceGoal(db, id, 1, { type: 'round_completed', hasCheck: true }, { now: T0, leaseOwner: 'B' })
      expect(res).toMatchObject({ ok: false, error: 'version_conflict' })
      expect(advanceGoal(db, id, 1, { type: 'round_completed', hasCheck: true }, { now: T0, leaseOwner: 'A' }).ok).toBe(true)
    })

    it('recovery lists only non-terminal, non-paused goals without a live lease', () => {
      const live = newGoalTask()
      acquireGoalLease(db, live, 'A', 60_000, T0)
      const expired = newGoalTask()
      acquireGoalLease(db, expired, 'A', 1_000, T0)
      const free = newGoalTask()
      const done = newGoalTask({ checkId: null })
      step(done, { type: 'round_completed', hasCheck: false })
      step(done, { type: 'verdict', verdict: 'met' })
      const ids = listRecoverableGoals(db, new Date(T0.getTime() + 5_000)).map((g) => g.taskId).sort()
      expect(ids).toEqual([expired, free].sort())
    })

    it('owner id carries pid and is stable per process', () => {
      const a = goalLeaseOwnerId()
      expect(a.startsWith(`${process.pid}@`)).toBe(true)
      expect(goalLeaseOwnerId()).toBe(a)
    })
  })

  describe('deadline (§6)', () => {
    it('pause shifts the deadline, never past the cap', () => {
      const id = newGoalTask()
      expect(shiftGoalDeadline(db, id, 30 * 60_000)).toBe(new Date(T0.getTime() + 90 * 60_000).toISOString())
      expect(shiftGoalDeadline(db, id, 60 * 60_000)).toBe(new Date(T0.getTime() + 120 * 60_000).toISOString())
      expect(shiftGoalDeadline(db, id, -5)).toBe(new Date(T0.getTime() + 120 * 60_000).toISOString())
    })
  })
})

function baseSnapshot(): GoalSnapshot {
  return {
    taskId: 't',
    condition: 'c',
    checkId: 'x',
    checkSha256: null,
    maxRounds: 2,
    deadlineAt: null,
    deadlineCapAt: null,
    budgetUsd: 5,
    maxContextTokens: null,
    state: 'running' as GoalState,
    round: 1,
    version: 1,
    lineageId: 't',
    leaseOwner: null,
    leaseUntil: null,
    cancelRequested: false,
    startManifest: null,
    resultSilent: false,
    worktree: null,
  }
}
