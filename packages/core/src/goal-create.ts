/**
 * Goal mode: everything create_task must resolve before the task row exists
 * (Spec v2 §2, §3.4, §4; step S2). Kept out of task-tools.ts so it is testable
 * without the tool harness.
 */
import type { Database } from './database.js'
import {
  goalChecksDir,
  goalWorktreesDir,
  loadCheckDefinition,
  resolveCheckCwd,
  validateGoalWorktree,
  type ChecksDirProbe,
} from './goal-checks.js'
import {
  goalDeadlines,
  normalizeGoalDefaultsSettings,
  validateGoalParams,
  type GoalDefaultsSettings,
  type GoalParams,
  type GoalParamsInput,
} from './goal-params.js'
import { loadConfig } from './config.js'
import { goalCheckSidecarUnavailableReason } from './goal-sidecar-client.js'
import { getGoal, initGoal } from './goal-store.js'
import { buildIntegrityManifest, integrityFromStartManifest, validateMutablePaths, type GoalIntegrityManifest } from './goal-integrity.js'

export interface PrepareGoalContext {
  db?: Database
  triggerType: string
  maxDurationMinutes: number
  systemMaxDurationMinutes: number
  workerProfile?: string | null
  /** Resolved (and access-checked) predecessor id of continuation_of. */
  continuationOf?: string | null
  modelContextWindow?: number | null
  defaults?: { defaultBudgetUsd?: number; defaultBudgetUsdCron?: number; defaultMaxRounds?: number }
  checksDir?: string
  /** Test seam for the read-only mount check (default: real /proc/self/mountinfo). */
  checksProbe?: ChecksDirProbe
  /** Worktree area (default AXIOM_GOAL_WORKTREES_DIR or /workspace/goal-worktrees). */
  worktreesRoot?: string
  /** Test seam for symlink resolution of goal_worktree. */
  realpath?: (p: string) => string
  /** Test seam for the §7 start manifest (default: real hashes + git). */
  buildIntegrity?: typeof buildIntegrityManifest
  /** S16 test seam: reason why goal checks are off on this host, or null (default: sidecar token + socket). */
  checkBackendUnavailable?: () => string | null
}

export interface PreparedGoal {
  params: GoalParams
  /** sha256 of the approved check definition, pinned at start (§4). */
  checkSha256: string | null
  /** Lineage id inherited from a goal predecessor; null = the new task starts its own. */
  lineageId: string | null
  /** First round of this task: predecessor's rounds are inherited (§3.4). */
  startRound: number
  /** §7 start manifest (protected-path hashes, HEAD); inherited along the lineage. */
  integrity: GoalIntegrityManifest | null
}

export type PrepareGoalResult = { ok: true; goal: PreparedGoal | null } | { ok: false; error: string }

export function prepareGoalForCreate(input: GoalParamsInput, ctx: PrepareGoalContext): PrepareGoalResult {
  const v = validateGoalParams(input, {
    triggerType: ctx.triggerType,
    maxDurationMinutes: ctx.maxDurationMinutes,
    systemMaxDurationMinutes: ctx.systemMaxDurationMinutes,
    workerProfile: ctx.workerProfile ?? null,
    continuationOf: ctx.continuationOf ?? null,
    modelContextWindow: ctx.modelContextWindow ?? null,
    ...(ctx.defaults ?? {}),
  })
  if (!v.ok) return v
  if (!v.goal) return { ok: true, goal: null }
  // The database is only read for continuation_of; create_task always passes
  // it, the cronjob tools (no continuation) validate without it.
  if (!ctx.db && (ctx.continuationOf || ctx.triggerType !== 'cronjob')) {
    return { ok: false, error: 'goal mode needs the task database (not available in this context)' }
  }

  // S3b worktree: given explicitly, or inherited from a goal predecessor.
  let worktree = v.goal.worktree
  if (!worktree && ctx.continuationOf && ctx.db) worktree = getGoal(ctx.db, ctx.continuationOf)?.worktree ?? null
  if (worktree) {
    const wt = validateGoalWorktree(worktree, ctx.worktreesRoot ?? goalWorktreesDir(), ctx.realpath)
    if (!wt.ok) return { ok: false, error: wt.error }
    worktree = wt.value
  }

  let checkSha256: string | null = null
  let integrity: GoalIntegrityManifest | null = null
  if (v.goal.checkId) {
    // S16: the sidecar is opt-in (compose profile "goal"). Without it, refuse
    // the check up front and say why (fail closed; checks never run unsandboxed).
    const off = (ctx.checkBackendUnavailable ?? (() => goalCheckSidecarUnavailableReason()))()
    if (off) return { ok: false, error: off }
    const def = loadCheckDefinition(v.goal.checkId, ctx.checksDir ?? goalChecksDir(), ctx.checksProbe)
    if (!def.ok) return { ok: false, error: def.error }
    checkSha256 = def.value.definition_sha256
    // "cwd liegt im erlaubten Worktree": the check must run inside the task
    // worktree. The worktree-area bound is enforced again by the sidecar.
    const cwd = resolveCheckCwd(def.value.cwd, worktree, null)
    if (!cwd.ok) return { ok: false, error: cwd.error }
    // §7 exception (review R3): explicit path list, checked against the admin flag.
    const mutable = { allowed: def.value.protected_paths_mutable_by_goal === true, paths: v.goal.mutableProtectedPaths }
    const mutableError = validateMutablePaths(def.value.protected_paths, mutable)
    if (mutableError) return { ok: false, error: mutableError }
    // §7: start manifest over the task worktree (or the check cwd without one).
    try {
      integrity = (ctx.buildIntegrity ?? buildIntegrityManifest)({
        root: worktree ?? cwd.value,
        protectedPaths: def.value.protected_paths,
        definitionSha256: checkSha256,
        mutableByGoal: mutable,
      })
    } catch (err) {
      return { ok: false, error: `goal start manifest failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  let lineageId: string | null = null
  let startRound = 1
  if (ctx.continuationOf && ctx.db) {
    const prev = getGoal(ctx.db, ctx.continuationOf)
    if (prev) {
      lineageId = prev.lineageId
      startRound = prev.round + 1
      // The lineage keeps the FIRST start manifest when the check stays the
      // same, so a handoff cannot reset the protected-path baseline.
      const inherited = integrityFromStartManifest(prev.startManifest)
      if (inherited && integrity && inherited.definition_sha256 === integrity.definition_sha256 && inherited.root === integrity.root) {
        integrity = inherited
      }
      if (startRound > v.goal.maxRounds) {
        return {
          ok: false,
          error: `goal lineage ${prev.lineageId} has used ${prev.round} of ${v.goal.maxRounds} rounds; raise max_rounds (≤ 5) to continue`,
        }
      }
    }
  }
  return { ok: true, goal: { params: { ...v.goal, worktree }, checkSha256, lineageId, startRound, integrity } }
}

/** Context of one cron run (§2.2): no continuation, no interactive caller. */
export interface CronGoalRunContext {
  maxDurationMinutes: number
  systemMaxDurationMinutes: number
  workerProfile?: string | null
  modelContextWindow?: number | null
  defaults?: PrepareGoalContext['defaults']
  checksDir?: string
  checksProbe?: ChecksDirProbe
  now?: Date
}

/**
 * Validates the stored goal of a cronjob (without a task row). Used by the
 * cronjob tools at create/edit time; the same rules run again at every fire.
 */
export function validateCronGoal(goal: GoalParamsInput, ctx: Omit<CronGoalRunContext, 'now'> & { db?: Database }): PrepareGoalResult {
  return prepareGoalForCreate(goal, { ...ctx, db: ctx.db, triggerType: 'cronjob', continuationOf: null })
}

/**
 * Goal mode for one cron run (Spec v2 §2.2): every run is its own goal run
 * (fresh lineage, round 1, cron defaults), never rounds across runs. The check
 * definition is resolved and pinned again for each run, so an edited or
 * removed check refuses the run instead of judging with a stale one.
 */
export function initCronGoalRun(
  db: Database,
  taskId: string,
  goal: GoalParamsInput,
  ctx: CronGoalRunContext,
): { ok: true } | { ok: false; error: string } {
  const plan = prepareGoalForCreate(goal, { ...ctx, db, triggerType: 'cronjob', continuationOf: null })
  if (!plan.ok) return plan
  if (!plan.goal) return { ok: false, error: 'cronjob goal has no goal_condition' }
  const g = plan.goal
  const inited = initGoal(db, taskId, {
    condition: g.params.condition,
    checkId: g.params.checkId,
    checkSha256: g.checkSha256,
    maxRounds: g.params.maxRounds,
    ...goalDeadlines(ctx.now ?? new Date(), g.params.deadlineMinutes, ctx.systemMaxDurationMinutes),
    budgetUsd: g.params.budgetUsd,
    maxContextTokens: g.params.maxContextTokens,
    startManifest: { cron: true, integrity: g.integrity },
    worktree: g.params.worktree,
  })
  return inited ? { ok: true } : { ok: false, error: 'goal mode could not be initialised' }
}

/**
 * Live read of the goal default overrides (`tasks.goal.defaultBudgetUsd`,
 * `defaultBudgetUsdCron`, `defaultMaxRounds`) from settings.json, so a
 * changed setting applies to the next create_task / cron run without a
 * restart. Unreadable settings ⇒ the constant defaults.
 */
export function readGoalDefaultsFromConfig(): GoalDefaultsSettings {
  try {
    return normalizeGoalDefaultsSettings(loadConfig<{ tasks?: { goal?: unknown } }>('settings.json').tasks?.goal)
  } catch {
    return {}
  }
}
