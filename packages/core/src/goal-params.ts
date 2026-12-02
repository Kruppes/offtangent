/**
 * Goal mode for create_task — parameter validation and defaults (Spec v2 §2,
 * §6; step S2). Pure: no database, no file system. The tool layer resolves the
 * check definition (goal-checks.ts) and passes the result in.
 *
 * Defaults decided by the operator on 2026-11-20: 10 USD interactive, 5 USD cron
 * (cron stays opt-in), max_rounds 3. Goal mode is never switched on
 * automatically; only an explicit `goal_condition` enables it.
 */

export const GOAL_CONDITION_MIN_CHARS = 20
export const GOAL_CONDITION_MAX_CHARS = 4000
export const GOAL_MAX_ROUNDS_MIN = 1
export const GOAL_MAX_ROUNDS_MAX = 5
export const GOAL_DEFAULT_MAX_ROUNDS = 3
export const GOAL_DEFAULT_BUDGET_USD_INTERACTIVE = 10
export const GOAL_DEFAULT_BUDGET_USD_CRON = 5
/** Cron default for max_rounds (§2.2); same as interactive since the 2026-11-20 decision. */
export const GOAL_DEFAULT_MAX_ROUNDS_CRON = 3
/** Deadline hard cap factor: deadline ≤ system max duration × 2 (§2.1, §6). */
export const GOAL_DEADLINE_CAP_FACTOR = 2
/** Default context budget = 2 × the model's context window (§2.1). */
export const GOAL_CONTEXT_WINDOW_FACTOR = 2

/** Setting keys (optional overrides of the constants above). */
export const GOAL_SETTING_DEFAULT_BUDGET_USD = 'tasks.goal.defaultBudgetUsd'
export const GOAL_SETTING_DEFAULT_BUDGET_USD_CRON = 'tasks.goal.defaultBudgetUsdCron'
export const GOAL_SETTING_DEFAULT_MAX_ROUNDS = 'tasks.goal.defaultMaxRounds'
export const GOAL_SETTING_MAX_CONCURRENT_CHECKS = 'tasks.goal.maxConcurrentChecks'
/** Pool size for checks + evaluator calls (§10 Slots): default 1 because of RAM, at most 8. */
export const GOAL_MAX_CONCURRENT_CHECKS_DEFAULT = 1
export const GOAL_MAX_CONCURRENT_CHECKS_MAX = 8

/** Read-time normalisation of `tasks.goal.maxConcurrentChecks`: integer 1..8, anything else → default 1. */
export function normalizeMaxConcurrentChecks(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= GOAL_MAX_CONCURRENT_CHECKS_MAX
    ? raw
    : GOAL_MAX_CONCURRENT_CHECKS_DEFAULT
}

/** Owner overrides of the goal defaults (`tasks.goal.*` in settings.json). */
export interface GoalDefaultsSettings {
  defaultBudgetUsd?: number
  defaultBudgetUsdCron?: number
  defaultMaxRounds?: number
}

function positiveFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
}

function validRounds(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= GOAL_MAX_ROUNDS_MIN && v <= GOAL_MAX_ROUNDS_MAX
}

/**
 * Read-time normalisation of `tasks.goal`: only valid overrides survive, an
 * invalid or missing value falls back to the constant default (never to an
 * unbounded value).
 */
export function normalizeGoalDefaultsSettings(raw: unknown): GoalDefaultsSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const g = raw as Record<string, unknown>
  const out: GoalDefaultsSettings = {}
  if (positiveFinite(g.defaultBudgetUsd)) out.defaultBudgetUsd = g.defaultBudgetUsd
  if (positiveFinite(g.defaultBudgetUsdCron)) out.defaultBudgetUsdCron = g.defaultBudgetUsdCron
  if (validRounds(g.defaultMaxRounds)) out.defaultMaxRounds = g.defaultMaxRounds
  return out
}

/** Save-time validation of the `tasks.goal` default overrides; null = ok. `null` clears a value. */
export function validateGoalDefaultsSettings(goal: Record<string, unknown>): string | null {
  for (const k of ['defaultBudgetUsd', 'defaultBudgetUsdCron'] as const) {
    const v = goal[k]
    if (v !== undefined && v !== null && !positiveFinite(v)) return `tasks.goal.${k} must be a positive number`
  }
  const r = goal.defaultMaxRounds
  if (r !== undefined && r !== null && !validRounds(r)) {
    return `${GOAL_SETTING_DEFAULT_MAX_ROUNDS} must be an integer ${GOAL_MAX_ROUNDS_MIN}–${GOAL_MAX_ROUNDS_MAX}`
  }
  const c = goal.maxConcurrentChecks
  if (c !== undefined && c !== null && normalizeMaxConcurrentChecks(c) !== c) {
    return `${GOAL_SETTING_MAX_CONCURRENT_CHECKS} must be an integer 1–${GOAL_MAX_CONCURRENT_CHECKS_MAX}`
  }
  return null
}

/** Raw create_task parameters of the goal mode, as the tool receives them. */
export interface GoalParamsInput {
  goal_condition?: unknown
  goal_check_id?: unknown
  max_rounds?: unknown
  goal_deadline_minutes?: unknown
  goal_budget_usd?: unknown
  goal_max_context_tokens?: unknown
  goal_reset_budget?: unknown
  /** S3b: absolute path of the task worktree inside the worktree area. */
  goal_worktree?: unknown
  /** §7 exception (review R3): protected globs this goal explicitly asks to change. */
  goal_mutable_protected_paths?: unknown
}

export interface GoalParamsContext {
  /** 'cronjob' runs need an approved check (§2.2). */
  triggerType: 'user' | 'agent' | 'cronjob' | 'heartbeat' | string
  /** Effective max_duration_minutes of one working round. */
  maxDurationMinutes: number
  /** System maximum for max_duration_minutes; the deadline cap is this × 2. */
  systemMaxDurationMinutes: number
  workerProfile?: string | null
  continuationOf?: string | null
  /** Context window of the routed model, if known. */
  modelContextWindow?: number | null
  /** Setting overrides; undefined = constant default. */
  defaultBudgetUsd?: number
  defaultBudgetUsdCron?: number
  defaultMaxRounds?: number
}

export interface GoalParams {
  condition: string
  checkId: string | null
  maxRounds: number
  deadlineMinutes: number
  budgetUsd: number
  maxContextTokens: number | null
  resetBudget: boolean
  /** Task worktree (S3b); existence/area/symlinks are checked in prepareGoalForCreate. */
  worktree: string | null
  /** §7 exception (review R3): explicit list, validated against the definition in prepareGoalForCreate. */
  mutableProtectedPaths: string[]
}

export type GoalParamsResult =
  | { ok: true; goal: GoalParams | null }
  | { ok: false; error: string }

const GOAL_ONLY_FIELDS: Array<keyof GoalParamsInput> = [
  'goal_check_id',
  'max_rounds',
  'goal_deadline_minutes',
  'goal_budget_usd',
  'goal_max_context_tokens',
  'goal_reset_budget',
  'goal_worktree',
  'goal_mutable_protected_paths',
]

function present(v: unknown): boolean {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')
}

function asInt(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isInteger(n) ? n : null
}

function asNumber(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

/**
 * Validates the goal parameters of one create_task call. Returns
 * `{ ok: true, goal: null }` when the goal mode is not requested.
 */
export function validateGoalParams(input: GoalParamsInput, ctx: GoalParamsContext): GoalParamsResult {
  if (!present(input.goal_condition)) {
    const stray = GOAL_ONLY_FIELDS.filter((k) => present(input[k]))
    if (stray.length > 0) {
      return { ok: false, error: `${stray.join(', ')} require goal_condition (goal mode is only switched on by goal_condition)` }
    }
    return { ok: true, goal: null }
  }
  if (typeof input.goal_condition !== 'string') return { ok: false, error: 'goal_condition must be a string' }
  const condition = input.goal_condition.trim()
  if (condition.length < GOAL_CONDITION_MIN_CHARS || condition.length > GOAL_CONDITION_MAX_CHARS) {
    return { ok: false, error: `goal_condition must be ${GOAL_CONDITION_MIN_CHARS}–${GOAL_CONDITION_MAX_CHARS} characters (got ${condition.length})` }
  }
  if (ctx.workerProfile === 'lean_local') {
    return { ok: false, error: 'goal mode and worker_profile "lean_local" are mutually exclusive' }
  }

  let checkId: string | null = null
  if (present(input.goal_check_id)) {
    if (typeof input.goal_check_id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.goal_check_id.trim())) {
      return { ok: false, error: 'goal_check_id must be the id of an approved check definition (lower case letters, digits, . _ -)' }
    }
    checkId = input.goal_check_id.trim()
  }
  const isCron = ctx.triggerType === 'cronjob'
  if (isCron && !checkId) {
    return { ok: false, error: 'goal mode for cronjobs needs an approved goal_check_id (unattended runs cannot be judged by the model alone)' }
  }

  const defaultRounds = ctx.defaultMaxRounds ?? (isCron ? GOAL_DEFAULT_MAX_ROUNDS_CRON : GOAL_DEFAULT_MAX_ROUNDS)
  let maxRounds = defaultRounds
  if (present(input.max_rounds)) {
    const n = asInt(input.max_rounds)
    if (n === null || n < GOAL_MAX_ROUNDS_MIN || n > GOAL_MAX_ROUNDS_MAX) {
      return { ok: false, error: `max_rounds must be an integer ${GOAL_MAX_ROUNDS_MIN}–${GOAL_MAX_ROUNDS_MAX}` }
    }
    maxRounds = n
  }
  maxRounds = Math.min(GOAL_MAX_ROUNDS_MAX, Math.max(GOAL_MAX_ROUNDS_MIN, maxRounds))

  const capMinutes = Math.max(1, Math.floor(ctx.systemMaxDurationMinutes * GOAL_DEADLINE_CAP_FACTOR))
  let deadlineMinutes = Math.min(maxRounds * Math.max(1, ctx.maxDurationMinutes), capMinutes)
  if (present(input.goal_deadline_minutes)) {
    const n = asInt(input.goal_deadline_minutes)
    if (n === null || n < 1) return { ok: false, error: 'goal_deadline_minutes must be a positive integer' }
    if (n > capMinutes) {
      return { ok: false, error: `goal_deadline_minutes ${n} exceeds the hard cap of ${capMinutes} (system max × ${GOAL_DEADLINE_CAP_FACTOR})` }
    }
    deadlineMinutes = n
  }

  let budgetUsd = isCron
    ? ctx.defaultBudgetUsdCron ?? GOAL_DEFAULT_BUDGET_USD_CRON
    : ctx.defaultBudgetUsd ?? GOAL_DEFAULT_BUDGET_USD_INTERACTIVE
  if (present(input.goal_budget_usd)) {
    const n = asNumber(input.goal_budget_usd)
    if (n === null || n <= 0) return { ok: false, error: 'goal_budget_usd must be a positive number' }
    budgetUsd = n
  }

  let maxContextTokens: number | null =
    ctx.modelContextWindow && ctx.modelContextWindow > 0 ? ctx.modelContextWindow * GOAL_CONTEXT_WINDOW_FACTOR : null
  if (present(input.goal_max_context_tokens)) {
    const n = asInt(input.goal_max_context_tokens)
    if (n === null || n < 1) return { ok: false, error: 'goal_max_context_tokens must be a positive integer' }
    maxContextTokens = n
  }

  let resetBudget = false
  if (present(input.goal_reset_budget)) {
    if (typeof input.goal_reset_budget !== 'boolean') return { ok: false, error: 'goal_reset_budget must be a boolean' }
    if (input.goal_reset_budget && !present(ctx.continuationOf)) {
      return { ok: false, error: 'goal_reset_budget only applies together with continuation_of' }
    }
    resetBudget = input.goal_reset_budget
  }

  let worktree: string | null = null
  if (present(input.goal_worktree)) {
    if (typeof input.goal_worktree !== 'string' || !input.goal_worktree.trim().startsWith('/')) {
      return { ok: false, error: 'goal_worktree must be an absolute path (a directory inside the goal worktree area)' }
    }
    worktree = input.goal_worktree.trim()
  }

  let mutableProtectedPaths: string[] = []
  if (present(input.goal_mutable_protected_paths)) {
    const raw = input.goal_mutable_protected_paths
    if (!Array.isArray(raw) || raw.length > 20 || raw.some((p) => typeof p !== 'string' || p.trim() === '' || p.length > 200)) {
      return { ok: false, error: 'goal_mutable_protected_paths must be a list of at most 20 protected globs (strings)' }
    }
    if (!checkId) return { ok: false, error: 'goal_mutable_protected_paths needs goal_check_id' }
    mutableProtectedPaths = [...new Set(raw as string[])]
  }
  return { ok: true, goal: { condition, checkId, maxRounds, deadlineMinutes, budgetUsd, maxContextTokens, resetBudget, worktree, mutableProtectedPaths } }
}

/** Absolute deadline and its hard cap for a goal run starting at `start` (§6). */
export function goalDeadlines(
  start: Date,
  deadlineMinutes: number,
  systemMaxDurationMinutes: number,
): { deadlineAt: Date; deadlineCapAt: Date } {
  const capMs = Math.max(1, systemMaxDurationMinutes * GOAL_DEADLINE_CAP_FACTOR) * 60_000
  return {
    deadlineAt: new Date(start.getTime() + Math.min(deadlineMinutes * 60_000, capMs)),
    deadlineCapAt: new Date(start.getTime() + capMs),
  }
}
