import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { advanceGoal, getGoal, getGoalRound, initGoal, listGoalOutbox } from './goal-store.js'
import type { GoalSnapshot } from './goal-store.js'
import {
  buildGoalBlock,
  goalRequestLimit,
  lineageSpendUsd,
  requestGoalCancel,
  settleGoalRound,
  terminateGoal,
  type GoalCheckOutcome,
  type GoalLoopDeps,
} from './goal-loop.js'
import { GoalEvaluatorRefusedError, type GoalEvaluatorOutcome } from './goal-evaluator.js'
import type { GoalEffectEntry } from './goal-effects.js'

const T0 = new Date('2026-11-20T10:00:00.000Z')

function outcome(verdict: 'met' | 'not_met' | 'blocked', extra: Partial<GoalEvaluatorOutcome> = {}): GoalEvaluatorOutcome {
  return {
    verdict,
    reason: `eval says ${verdict}`,
    gaps: verdict === 'not_met' ? ['gap one'] : [],
    evaluatorProvider: 'anthropic',
    evaluatorModel: 'm',
    dataClass: 'normal',
    sentFields: ['goal_condition', 'final_answer'],
    usage: { inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
    ...extra,
  } as GoalEvaluatorOutcome
}

describe('goal-loop settleGoalRound (§3.3)', () => {
  let db: Database
  let store: TaskStore
  let file: string
  let now: Date
  let checkCalls: number
  let evalCalls: number
  let checkResult: GoalCheckOutcome | (() => Promise<GoalCheckOutcome>)
  let evalResult: GoalEvaluatorOutcome | null | (() => Promise<GoalEvaluatorOutcome | null>)
  let spent: number

  function newGoal(opts: { checkId?: string | null; maxRounds?: number; budgetUsd?: number; deadlineMin?: number } = {}): string {
    const task = store.create({ name: 'goal', prompt: 'p', triggerType: 'user' })
    initGoal(
      db,
      task.id,
      {
        condition: 'tests pass',
        checkId: opts.checkId === undefined ? 'core-tests' : opts.checkId,
        checkSha256: opts.checkId === null ? null : 'abc',
        maxRounds: opts.maxRounds ?? 2,
        deadlineAt: new Date(T0.getTime() + (opts.deadlineMin ?? 60) * 60_000),
        deadlineCapAt: new Date(T0.getTime() + 120 * 60_000),
        budgetUsd: opts.budgetUsd ?? 5,
      },
      T0,
    )
    return task.id
  }

  function deps(extra: Partial<GoalLoopDeps> = {}): GoalLoopDeps {
    return {
      db,
      now: () => now,
      spentUsd: () => spent,
      runCheck: async () => {
        checkCalls++
        return typeof checkResult === 'function' ? checkResult() : checkResult
      },
      evaluate: async () => {
        evalCalls++
        return typeof evalResult === 'function' ? evalResult() : evalResult
      },
      ...extra,
    }
  }

  beforeEach(() => {
    file = path.join(os.tmpdir(), `axiom-goal-loop-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    db = initDatabase(file)
    store = new TaskStore(db)
    now = new Date(T0.getTime() + 60_000)
    checkCalls = 0
    evalCalls = 0
    spent = 0
    checkResult = { checkClass: 'green', output: 'ok', durationMs: 5 }
    evalResult = outcome('met')
  })

  afterEach(() => {
    db.close()
    for (const s of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(file + s) } catch { /* ignore */ }
    }
  })

  it('question: pause, no check, no evaluator, state unchanged', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'question', summary: 'which?' })
    expect(a.kind).toBe('pause_question')
    expect(checkCalls + evalCalls).toBe(0)
    expect(getGoal(db, id)!.state).toBe('running')
  })

  it('failed (model): terminal error, evaluator never relabels it', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'failed', summary: 'cannot' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'error', resultStatus: 'failed' })
    expect(checkCalls + evalCalls).toBe(0)
  })

  it('failed (provider failure): terminal error', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: '', providerFailure: 'HTTP 500' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'error', resultStatus: 'failed' })
    expect(checkCalls + evalCalls).toBe(0)
  })

  it('completed + schema invalid: failed, no evaluator', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'x', schemaInvalid: true })
    expect(a).toMatchObject({ kind: 'final', goalState: 'error', resultStatus: 'failed' })
    expect(evalCalls).toBe(0)
  })

  it('completed + check red: evaluator not called, next round with continuation', async () => {
    const id = newGoal()
    checkResult = { checkClass: 'red', output: '1 failed', durationMs: 5 }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(evalCalls).toBe(0)
    expect(a.kind).toBe('continue')
    if (a.kind === 'continue') {
      expect(a.round).toBe(2)
      expect(a.message).toContain('<goal_continuation round=2>')
      expect(a.message).toContain('check red')
    }
    expect(getGoal(db, id)!.state).toBe('running')
    expect(getGoalRound(db, id, 1)!.checkClass).toBe('red')
  })

  it('completed + check error in last round: not_met_exhausted, reported', async () => {
    const id = newGoal({ maxRounds: 1 })
    checkResult = { checkClass: 'check_error', output: 'timeout', durationMs: 5 }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'not_met_exhausted', resultStatus: 'completed' })
    if (a.kind === 'final') expect(a.summary).toContain('Goal not met')
  })

  it('completed + check green + met: completed, normal delivery', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'met', resultStatus: 'completed', summary: 'done' })
    expect(checkCalls).toBe(1)
    expect(evalCalls).toBe(1)
    expect(listGoalOutbox(db, id).some((o) => o.kind === 'result')).toBe(true)
  })

  it('completed + no check + met: goes straight to the evaluator', async () => {
    const id = newGoal({ checkId: null })
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(checkCalls).toBe(0)
    expect(a).toMatchObject({ kind: 'final', goalState: 'met' })
  })

  it('completed + green + not_met: next round, gaps in the continuation', async () => {
    const id = newGoal()
    evalResult = outcome('not_met')
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a.kind).toBe('continue')
    if (a.kind === 'continue') expect(a.message).toContain('1. gap one')
    // round 2 → not_met again → exhausted
    const b = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done 2' })
    expect(b).toMatchObject({ kind: 'final', goalState: 'not_met_exhausted' })
  })

  it('completed + blocked: failed with goal_state=blocked', async () => {
    const id = newGoal()
    evalResult = outcome('blocked')
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'blocked', resultStatus: 'failed' })
  })

  it('blocked needing a user decision: pause instead of failed', async () => {
    const id = newGoal()
    evalResult = outcome('blocked', { blockedNeedsUser: true } as Partial<GoalEvaluatorOutcome>)
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'pause_goal', goalState: 'effect_uncertain' })
  })

  it('silent + met: stays silent', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'silent', summary: '' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'met', resultStatus: 'silent' })
  })

  it('silent + red until exhaustion: not silent, reported', async () => {
    const id = newGoal({ maxRounds: 1 })
    checkResult = { checkClass: 'red', output: 'x', durationMs: 1 }
    const a = await settleGoalRound(deps(), id, { status: 'silent', summary: '' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'not_met_exhausted', resultStatus: 'completed' })
  })

  it('silent + blocked: reported as failed', async () => {
    const id = newGoal()
    evalResult = outcome('blocked')
    const a = await settleGoalRound(deps(), id, { status: 'silent', summary: '' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'blocked', resultStatus: 'failed' })
  })

  // S7: remaining rows of the §3.3 table
  it('silent + red (not last round): next round like completed + red, evaluator not called', async () => {
    const id = newGoal()
    checkResult = { checkClass: 'red', output: 'x', durationMs: 1 }
    const a = await settleGoalRound(deps(), id, { status: 'silent', summary: '' })
    expect(a).toMatchObject({ kind: 'continue', round: 2 })
    expect(evalCalls).toBe(0)
  })

  it('silent + green + not_met: next round; exhaustion is reported (not silent)', async () => {
    const id = newGoal({ maxRounds: 2 })
    evalResult = outcome('not_met')
    const a = await settleGoalRound(deps(), id, { status: 'silent', summary: '' })
    expect(a.kind).toBe('continue')
    const b = await settleGoalRound(deps(), id, { status: 'silent', summary: '' })
    expect(b).toMatchObject({ kind: 'final', goalState: 'not_met_exhausted', resultStatus: 'completed' })
  })

  it('not_met_exhausted: result marked "not met" with a HANDOFF of the open gaps', async () => {
    const id = newGoal({ maxRounds: 1 })
    evalResult = outcome('not_met', { gaps: ['docs missing', 'lint red'] } as Partial<GoalEvaluatorOutcome>)
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'round text' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'not_met_exhausted', resultStatus: 'completed' })
    if (a.kind === 'final') {
      expect(a.summary).toMatch(/^Goal not met \(rounds exhausted\)\./)
      expect(a.summary).toContain('HANDOFF (open gaps):\n1. docs missing\n2. lint red')
      expect(a.summary).toContain('round text')
    }
  })

  it('failed + schema invalid / provider failure never reach check or evaluator, also when silent', async () => {
    const id = newGoal()
    const a = await settleGoalRound(deps(), id, { status: 'silent', summary: '', providerFailure: 'HTTP 529' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'error', resultStatus: 'failed' })
    expect(checkCalls + evalCalls).toBe(0)
  })

  it('check refused (no sandbox): fail closed as blocked, no evaluator', async () => {
    const id = newGoal()
    checkResult = { checkClass: 'check_error', output: '', durationMs: 0, refused: 'bwrap unavailable' }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'blocked', resultStatus: 'failed' })
    expect(evalCalls).toBe(0)
  })

  it('check runner throws: fail closed', async () => {
    const id = newGoal()
    checkResult = async () => { throw new Error('spawn EACCES') }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'blocked' })
    expect(evalCalls).toBe(0)
  })

  it('integrity violation from the check: integrity_violation, failed', async () => {
    const id = newGoal()
    checkResult = { checkClass: 'check_error', output: '', durationMs: 0, integrityViolation: 'package.json changed' }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'integrity_violation', resultStatus: 'failed' })
  })

  it('evaluator route refused: blocked', async () => {
    const id = newGoal({ checkId: null })
    evalResult = async () => { throw new GoalEvaluatorRefusedError('local_only without local evaluator') }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'blocked' })
  })

  it('check_only route (null evaluator): green check decides met', async () => {
    const id = newGoal()
    evalResult = null
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'met' })
    expect(getGoalRound(db, id, 1)!.sentFields).toEqual([])
  })

  // ── Cancel wins ──

  it('cancel during the check: cancelled, evaluator not called', async () => {
    const id = newGoal()
    checkResult = async () => {
      requestGoalCancel(db, id, now)
      return { checkClass: 'green', output: 'ok', durationMs: 1 }
    }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'cancelled' })
    expect(evalCalls).toBe(0)
  })

  it('cancel during the evaluator: a late met is stored as cancelled', async () => {
    const id = newGoal()
    evalResult = async () => {
      requestGoalCancel(db, id, now)
      return outcome('met')
    }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'cancelled' })
    if (a.kind === 'final') expect(a.summary).toContain('done')
  })

  it('cancel before settle (abort signal): cancelled without check', async () => {
    const id = newGoal()
    const ac = new AbortController()
    ac.abort()
    const a = await settleGoalRound(deps({ signal: ac.signal }), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'cancelled' })
    expect(checkCalls).toBe(0)
  })

  // ── Budget / deadline ──

  it('deadline passed before the check: exhausted_deadline', async () => {
    const id = newGoal({ deadlineMin: 1 })
    now = new Date(T0.getTime() + 2 * 60_000)
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'exhausted_deadline', resultStatus: 'failed' })
    expect(checkCalls).toBe(0)
  })

  it('budget used before the evaluator: exhausted_budget', async () => {
    const id = newGoal({ budgetUsd: 1 })
    checkResult = async () => {
      spent = 1.2
      return { checkClass: 'green', output: 'ok', durationMs: 1 }
    }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'exhausted_budget' })
    expect(evalCalls).toBe(0)
  })

  it('S14/M2: the evaluator context carries the budget left before the evaluator (matcher gate)', async () => {
    const id = newGoal({ budgetUsd: 1 })
    spent = 0.4
    const seen: Array<number | null | undefined> = []
    await settleGoalRound(deps({ evaluate: async (_s, ctx) => { seen.push(ctx.budgetLeftUsd); return outcome('met') } }), id, { status: 'completed', summary: 'done' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeCloseTo(0.6)
  })

  it('S14/B1: stored ids outside the runner namespace (pre-S13 evaluator ids) never trigger the same-gap restart', async () => {
    const id = newGoal({ maxRounds: 3 })
    evalResult = outcome('not_met', { gaps: ['old export gap'], gapIds: ['r2g1'] })
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a.kind).toBe('continue')
    evalResult = outcome('not_met', { gaps: ['unrelated login'], gapIds: ['r2g1'] })
    const b = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done 2' })
    expect(b.kind).toBe('continue')
    if (b.kind === 'continue') expect(b.message).not.toMatch(/same gap twice/)
    expect(getGoalRound(db, id, 3)?.restartKind ?? null).toBeNull()
  })

  it('S14/B1: runner ids (r<n>:g<i>) still decide the same-gap restart', async () => {
    const id = newGoal({ maxRounds: 3 })
    evalResult = outcome('not_met', { gaps: ['export writes an empty CSV'], gapIds: ['r1:g1'] })
    await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    evalResult = outcome('not_met', { gaps: ['CSV export still has no rows'], gapIds: ['r1:g1'] })
    const b = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done 2' })
    expect(b.kind).toBe('continue')
    if (b.kind === 'continue') expect(b.message).toMatch(/same gap twice/)
  })

  it('80 % of the budget: no further round', async () => {
    const id = newGoal({ budgetUsd: 1 })
    evalResult = async () => {
      spent = 0.85
      return outcome('not_met')
    }
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'exhausted_budget' })
  })

  it('80 % of the deadline: no further round', async () => {
    const id = newGoal({ deadlineMin: 10 })
    now = new Date(T0.getTime() + 9 * 60_000)
    evalResult = outcome('not_met')
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'done' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'exhausted_deadline' })
  })

  it('§9: an unknown effect pauses with effect_uncertain instead of continuing; resume_confirmed opens the next round', async () => {
    const id = newGoal({ maxRounds: 3 })
    checkResult = { checkClass: 'red', output: '1 failed', durationMs: 5 }
    let since: string | null | undefined
    const journal: GoalEffectEntry[] = [
      { tool: 'email_send', line: '[action] email_send to="a@b.example": completed', class: 'done', provenance: 'recorded' },
      { tool: 'shell', line: '[action] shell effect="git push": outcome unknown', class: 'unknown', provenance: 'inferred' },
    ]
    const a = await settleGoalRound(deps({ effectJournal: (_s, from) => { since = from; return journal } }), id, { status: 'completed', summary: 'done' })
    expect(since).toBe(getGoalRound(db, id, 1)!.startedAt)
    expect(a.kind).toBe('pause_goal')
    if (a.kind === 'pause_goal') {
      expect(a.goalState).toBe('effect_uncertain')
      expect(a.reason).toContain('git push')
      expect(a.reason).not.toContain('email_send')
    }
    const g = getGoal(db, id)!
    expect(g.state).toBe('effect_uncertain')
    expect((getGoalRound(db, id, 1)!.externalActions as { entries: GoalEffectEntry[] }).entries).toHaveLength(2)
    expect(listGoalOutbox(db, id).some((o) => o.kind === 'pause_card')).toBe(true)
    const r = advanceGoal(db, id, g.version, { type: 'resume_confirmed' })
    expect(r.ok).toBe(true)
    expect(getGoal(db, id)!).toMatchObject({ state: 'running', round: 2 })
  })

  it('§9: a failing journal lookup counts as unknown (fail closed)', async () => {
    const id = newGoal()
    checkResult = { checkClass: 'red', output: '1 failed', durationMs: 5 }
    const a = await settleGoalRound(deps({ effectJournal: () => { throw new Error('db gone') } }), id, { status: 'completed', summary: 'done' })
    expect(a.kind).toBe('pause_goal')
    expect(getGoal(db, id)!.state).toBe('effect_uncertain')
  })

  it('§9: only confirmed effects ⇒ continuation names them as "do not repeat"', async () => {
    const id = newGoal()
    checkResult = { checkClass: 'red', output: '1 failed', durationMs: 5 }
    const journal: GoalEffectEntry[] = [
      { tool: 'email_send', line: '[action] email_send to="a@b.example": pending approval, do not repeat', class: 'pending_approval', provenance: 'recorded' },
      { tool: 'publish_board', line: '[action] publish_board key="k": completed', class: 'done', provenance: 'recorded' },
    ]
    const a = await settleGoalRound(deps({ effectJournal: () => journal }), id, { status: 'completed', summary: 'done' })
    expect(a.kind).toBe('continue')
    if (a.kind === 'continue') {
      expect(a.message).toContain('<goal_effects>')
      expect(a.message).toContain('Do NOT repeat')
      expect(a.message).toContain('publish_board key="k": completed [done]')
      expect(a.message).toContain('[pending_approval]')
      expect(a.message).not.toMatch(/\b(?:retry|resend|repeat the)\b/i)
    }
  })

  it('goalRequestLimit / terminateGoal: hard cap mid-round', () => {
    const id = newGoal({ budgetUsd: 1 })
    expect(goalRequestLimit(db, id, now, 0.5)).toBeNull()
    const hit = goalRequestLimit(db, id, now, 1.01)
    expect(hit?.state).toBe('exhausted_budget')
    terminateGoal(db, id, hit!.state, hit!.reason, now)
    expect(getGoal(db, id)!.state).toBe('exhausted_budget')
    expect(terminateGoal(db, id, 'guard', 'x', now)).toBeNull()
  })

  it('lineageSpendUsd counts child tasks (recursive), the lineage and evaluator cost', () => {
    const id = newGoal()
    db.prepare('UPDATE tasks SET estimated_cost = 0.4 WHERE id = ?').run(id)
    const child = store.create({ name: 'child', prompt: 'c', triggerType: 'agent', triggerSourceId: id })
    db.prepare('UPDATE tasks SET estimated_cost = 0.3 WHERE id = ?').run(child.id)
    const grandChild = store.create({ name: 'gc', prompt: 'g', triggerType: 'agent', triggerSourceId: child.id })
    db.prepare('UPDATE tasks SET estimated_cost = 0.2 WHERE id = ?').run(grandChild.id)
    const unrelated = store.create({ name: 'other', prompt: 'o', triggerType: 'user' })
    db.prepare('UPDATE tasks SET estimated_cost = 9 WHERE id = ?').run(unrelated.id)
    db.prepare('UPDATE goal_rounds SET evaluator_cost_usd = 0.05 WHERE task_id = ?').run(id)
    expect(lineageSpendUsd(db, getGoal(db, id)!.lineageId)).toBeCloseTo(0.95, 6)
  })

  // ── Recovery replay (§10) ──

  it('recovery in evaluating: evaluator re-runs with the stored check evidence, check not re-run', async () => {
    const id = newGoal()
    const s = getGoal(db, id)!
    advanceGoal(db, id, s.version, { type: 'round_completed', hasCheck: true }, { now })
    const s2 = getGoal(db, id)!
    advanceGoal(db, id, s2.version, { type: 'check_finished', checkClass: 'green', outputRedacted: 'stored ok' }, { now })
    let seen: string | null = null
    const a = await settleGoalRound(
      deps({
        evaluate: async (_snap: GoalSnapshot, ctx) => {
          evalCalls++
          seen = ctx.checkOutput
          return outcome('met')
        },
      }),
      id,
      { status: 'completed', summary: 'recovered' },
    )
    expect(checkCalls).toBe(0)
    expect(seen).toBe('stored ok')
    expect(a).toMatchObject({ kind: 'final', goalState: 'met' })
  })

  it('recovery in checking: check re-runs, round not counted twice', async () => {
    const id = newGoal()
    const s = getGoal(db, id)!
    advanceGoal(db, id, s.version, { type: 'round_completed', hasCheck: true }, { now })
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'r' })
    expect(checkCalls).toBe(1)
    expect(a).toMatchObject({ kind: 'final', goalState: 'met' })
    expect(getGoal(db, id)!.round).toBe(1)
  })

  it('terminal goal: settle reports the stored state', async () => {
    const id = newGoal()
    terminateGoal(db, id, 'guard', 'loop', now)
    const a = await settleGoalRound(deps(), id, { status: 'completed', summary: 'late' })
    expect(a).toMatchObject({ kind: 'final', goalState: 'guard', resultStatus: 'failed' })
    expect(checkCalls).toBe(0)
  })

  it('not a goal task: not_goal', async () => {
    const t = store.create({ name: 'plain', prompt: 'p', triggerType: 'user' })
    const a = await settleGoalRound(deps(), t.id, { status: 'completed', summary: 'x' })
    expect(a.kind).toBe('not_goal')
  })

  it('buildGoalBlock carries condition and runner sentence, no budget numbers', () => {
    const b = buildGoalBlock({ condition: 'X works', checkId: 'c1', maxRounds: 2 }, '/p/PROGRESS.md')
    expect(b).toContain('X works')
    expect(b).toContain('Nach deinem Abschluss prüft der Runner das Ziel.')
    expect(b).not.toMatch(/USD|\$/)
  })
})
