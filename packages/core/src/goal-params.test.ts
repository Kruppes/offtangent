import { describe, expect, it } from 'vitest'
import {
  GOAL_DEFAULT_BUDGET_USD_CRON,
  GOAL_DEFAULT_BUDGET_USD_INTERACTIVE,
  GOAL_DEFAULT_MAX_ROUNDS,
  goalDeadlines,
  normalizeGoalDefaultsSettings,
  validateGoalDefaultsSettings,
  validateGoalParams,
  type GoalParamsContext,
} from './goal-params.js'

const COND = 'All tests in packages/core pass and the PR is pushed.'
const ctx = (over: Partial<GoalParamsContext> = {}): GoalParamsContext => ({
  triggerType: 'user',
  maxDurationMinutes: 30,
  systemMaxDurationMinutes: 120,
  ...over,
})

describe('goal-params', () => {
  it('settings overrides: read-time normalisation keeps only valid values; save-time validation names the bad key', () => {
    expect(normalizeGoalDefaultsSettings(undefined)).toEqual({})
    expect(normalizeGoalDefaultsSettings('x')).toEqual({})
    expect(normalizeGoalDefaultsSettings({ defaultBudgetUsd: 4, defaultBudgetUsdCron: 2, defaultMaxRounds: 5, privateEvaluation: 'redacted' }))
      .toEqual({ defaultBudgetUsd: 4, defaultBudgetUsdCron: 2, defaultMaxRounds: 5 })
    expect(normalizeGoalDefaultsSettings({ defaultBudgetUsd: -1, defaultBudgetUsdCron: Infinity, defaultMaxRounds: 6 })).toEqual({})
    expect(normalizeGoalDefaultsSettings({ defaultBudgetUsd: '4', defaultMaxRounds: 2.5 })).toEqual({})
    expect(validateGoalDefaultsSettings({ defaultBudgetUsd: 4, defaultMaxRounds: 1 })).toBeNull()
    expect(validateGoalDefaultsSettings({ defaultBudgetUsd: null, defaultMaxRounds: null })).toBeNull()
    expect(validateGoalDefaultsSettings({ defaultBudgetUsd: 0 })).toMatch(/defaultBudgetUsd/)
    expect(validateGoalDefaultsSettings({ defaultMaxRounds: 0 })).toMatch(/defaultMaxRounds must be an integer 1–5/)
  })

  it('settings overrides replace the constant defaults (interactive and cron)', () => {
    const over = { defaultBudgetUsd: 3, defaultBudgetUsdCron: 1, defaultMaxRounds: 2 }
    const i = validateGoalParams({ goal_condition: COND }, ctx(over))
    expect(i.ok && i.goal).toMatchObject({ budgetUsd: 3, maxRounds: 2 })
    const c = validateGoalParams({ goal_condition: COND, goal_check_id: 'nightly' }, ctx({ ...over, triggerType: 'cronjob' }))
    expect(c.ok && c.goal).toMatchObject({ budgetUsd: 1, maxRounds: 2 })
    const explicit = validateGoalParams({ goal_condition: COND, max_rounds: 4, goal_budget_usd: 7 }, ctx(over))
    expect(explicit.ok && explicit.goal).toMatchObject({ budgetUsd: 7, maxRounds: 4 })
  })

  it('defaults match the 2026-11-20 decision: 10 USD interactive, 5 USD cron, 3 rounds', () => {
    expect(GOAL_DEFAULT_BUDGET_USD_INTERACTIVE).toBe(10)
    expect(GOAL_DEFAULT_BUDGET_USD_CRON).toBe(5)
    expect(GOAL_DEFAULT_MAX_ROUNDS).toBe(3)
  })

  it('without goal_condition the goal mode is off (never auto-enabled)', () => {
    expect(validateGoalParams({}, ctx())).toEqual({ ok: true, goal: null })
    expect(validateGoalParams({ goal_condition: '   ' }, ctx())).toEqual({ ok: true, goal: null })
  })

  it('rejects other goal fields without goal_condition', () => {
    const r = validateGoalParams({ max_rounds: 2, goal_budget_usd: 1 }, ctx())
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/max_rounds, goal_budget_usd require goal_condition/)
  })

  it('applies interactive defaults', () => {
    const r = validateGoalParams({ goal_condition: COND }, ctx({ modelContextWindow: 200_000 }))
    expect(r).toEqual({
      ok: true,
      goal: {
        condition: COND,
        checkId: null,
        maxRounds: 3,
        deadlineMinutes: 90,
        budgetUsd: 10,
        maxContextTokens: 400_000,
        resetBudget: false,
        worktree: null,
        mutableProtectedPaths: [],
      },
    })
  })

  it('default deadline is capped at system max × 2', () => {
    const r = validateGoalParams({ goal_condition: COND, max_rounds: 5 }, ctx({ maxDurationMinutes: 60, systemMaxDurationMinutes: 100 }))
    expect(r.ok && r.goal?.deadlineMinutes).toBe(200)
  })

  it('rejects an explicit deadline above the hard cap', () => {
    const r = validateGoalParams({ goal_condition: COND, goal_deadline_minutes: 241 }, ctx())
    expect(r.ok).toBe(false)
    expect(validateGoalParams({ goal_condition: COND, goal_deadline_minutes: 240 }, ctx()).ok).toBe(true)
  })

  it('validates condition length 20–4000', () => {
    expect(validateGoalParams({ goal_condition: 'too short' }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_condition: 'x'.repeat(4001) }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_condition: 'x'.repeat(4000) }, ctx()).ok).toBe(true)
    expect(validateGoalParams({ goal_condition: 42 }, ctx()).ok).toBe(false)
  })

  it('validates max_rounds 1–5 as integer', () => {
    for (const bad of [0, 6, 2.5, 'abc', -1]) {
      expect(validateGoalParams({ goal_condition: COND, max_rounds: bad }, ctx()).ok).toBe(false)
    }
    const r = validateGoalParams({ goal_condition: COND, max_rounds: '5' }, ctx())
    expect(r.ok && r.goal?.maxRounds).toBe(5)
  })

  it('lean_local and goal mode are mutually exclusive', () => {
    const r = validateGoalParams({ goal_condition: COND }, ctx({ workerProfile: 'lean_local' }))
    expect(r.ok).toBe(false)
  })

  it('cron needs an approved check id and gets the cron budget', () => {
    expect(validateGoalParams({ goal_condition: COND }, ctx({ triggerType: 'cronjob' })).ok).toBe(false)
    const r = validateGoalParams({ goal_condition: COND, goal_check_id: 'core-tests' }, ctx({ triggerType: 'cronjob' }))
    expect(r.ok && r.goal).toMatchObject({ checkId: 'core-tests', budgetUsd: 5, maxRounds: 3 })
  })

  it('settings override the constant defaults', () => {
    const r = validateGoalParams({ goal_condition: COND }, ctx({ defaultBudgetUsd: 7, defaultMaxRounds: 2 }))
    expect(r.ok && r.goal).toMatchObject({ budgetUsd: 7, maxRounds: 2, deadlineMinutes: 60 })
  })

  it('rejects malformed check ids (no shell strings)', () => {
    for (const bad of ['npm test', '../etc/passwd', 'A-UPPER', 5]) {
      expect(validateGoalParams({ goal_condition: COND, goal_check_id: bad }, ctx()).ok).toBe(false)
    }
  })

  it('validates budget and context limits', () => {
    expect(validateGoalParams({ goal_condition: COND, goal_budget_usd: 0 }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_condition: COND, goal_budget_usd: -1 }, ctx()).ok).toBe(false)
    const r = validateGoalParams({ goal_condition: COND, goal_budget_usd: 2.5, goal_max_context_tokens: 50_000 }, ctx())
    expect(r.ok && r.goal).toMatchObject({ budgetUsd: 2.5, maxContextTokens: 50_000 })
    expect(validateGoalParams({ goal_condition: COND, goal_max_context_tokens: 0 }, ctx()).ok).toBe(false)
  })

  it('goal_reset_budget only with continuation_of', () => {
    expect(validateGoalParams({ goal_condition: COND, goal_reset_budget: true }, ctx()).ok).toBe(false)
    const r = validateGoalParams({ goal_condition: COND, goal_reset_budget: true }, ctx({ continuationOf: 'abc' }))
    expect(r.ok && r.goal?.resetBudget).toBe(true)
    expect(validateGoalParams({ goal_condition: COND, goal_reset_budget: 'yes' }, ctx({ continuationOf: 'abc' })).ok).toBe(false)
  })

  it('goal_worktree: absolute path only, only with goal_condition', () => {
    const r = validateGoalParams({ goal_condition: COND, goal_worktree: '/workspace/goal-worktrees/t1' }, ctx())
    expect(r.ok && r.goal?.worktree).toBe('/workspace/goal-worktrees/t1')
    expect(validateGoalParams({ goal_condition: COND, goal_worktree: 'rel/x' }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_condition: COND, goal_worktree: 7 }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_worktree: '/workspace/goal-worktrees/t1' }, ctx()).ok).toBe(false)
  })

  it('goalDeadlines computes deadline and hard cap', () => {
    const start = new Date('2026-11-20T08:00:00Z')
    const d = goalDeadlines(start, 90, 120)
    expect(d.deadlineAt.toISOString()).toBe('2026-11-20T09:30:00.000Z')
    expect(d.deadlineCapAt.toISOString()).toBe('2026-11-20T12:00:00.000Z')
    expect(goalDeadlines(start, 999, 120).deadlineAt.toISOString()).toBe('2026-11-20T12:00:00.000Z')
  })
})

describe('goal_mutable_protected_paths (review R3)', () => {
  it('explicit list: strings only, needs goal_check_id, deduplicated; absent ⇒ empty', () => {
    const none = validateGoalParams({ goal_condition: COND, goal_check_id: 'unit' }, ctx())
    expect(none.ok && none.goal?.mutableProtectedPaths).toEqual([])
    const ok = validateGoalParams({ goal_condition: COND, goal_check_id: 'unit', goal_mutable_protected_paths: ['**/*.test.ts', '**/*.test.ts'] }, ctx())
    expect(ok.ok && ok.goal?.mutableProtectedPaths).toEqual(['**/*.test.ts'])
    expect(validateGoalParams({ goal_condition: COND, goal_mutable_protected_paths: ['**/*.test.ts'] }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_condition: COND, goal_check_id: 'unit', goal_mutable_protected_paths: '**/*.test.ts' }, ctx()).ok).toBe(false)
    expect(validateGoalParams({ goal_condition: COND, goal_check_id: 'unit', goal_mutable_protected_paths: [1] }, ctx()).ok).toBe(false)
    // Without goal_condition the field is refused like every goal-only field.
    expect(validateGoalParams({ goal_mutable_protected_paths: ['x'] }, ctx()).ok).toBe(false)
  })
})
