/**
 * Goal mode for create_task — state store (Spec v2 §3.2, §10, §12; step S1).
 *
 * One source of truth for a goal run: the `goal_*` columns on `tasks`, the
 * per-round audit table `goal_rounds` and the delivery outbox `goal_outbox`.
 * Every state change goes through {@link advanceGoal}: one SQLite transaction
 * that checks the expected version, writes/closes the round row, sets
 * `goal_state`/`goal_round`, bumps `goal_version` and enqueues the outbox
 * entry. A version conflict discards the event (logged by the caller) and
 * changes nothing.
 *
 * Runner rules enforced here, independent of the evaluator (§3.1 step 7, §10):
 *  - a red check or a check error never leads to `met`;
 *  - once `goal_cancel_requested` is set, every following event ends in
 *    `cancelled` (cancel wins, a late `met` is stored as `cancelled`);
 *  - terminal states accept no further events.
 *
 * Leases (§10): the process driving a round holds `goal_lease_owner` +
 * `goal_lease_until`; recovery after a restart only takes over expired leases.
 *
 * This module has no side effects outside the database. The round loop, check
 * runner and evaluator (S3–S5) call into it.
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Database } from './database.js'
import { GOAL_PERSIST_LIMITS, redactGoalText } from './goal-redact.js'

// ── Types ───────────────────────────────────────────────────────────────────

export const GOAL_STATES = [
  'running',
  'checking',
  'evaluating',
  'continuing',
  'met',
  'not_met_exhausted',
  'blocked',
  'exhausted_deadline',
  'exhausted_budget',
  'integrity_violation',
  'effect_uncertain',
  'cancelled',
  'guard',
  'error',
] as const
export type GoalState = (typeof GOAL_STATES)[number]

export const GOAL_TERMINAL_STATES: ReadonlySet<GoalState> = new Set<GoalState>([
  'met',
  'not_met_exhausted',
  'blocked',
  'exhausted_deadline',
  'exhausted_budget',
  'integrity_violation',
  'cancelled',
  'guard',
  'error',
])

/** States that end a goal run abnormally; set via the `terminate` event. */
export type GoalAbortState =
  | 'exhausted_deadline'
  | 'exhausted_budget'
  | 'integrity_violation'
  | 'guard'
  | 'error'
  | 'blocked'

export type GoalCheckClass = 'green' | 'red' | 'check_error'
export type GoalVerdict = 'met' | 'not_met' | 'blocked'
export type GoalDataClass = 'normal' | 'private'

export function isGoalTerminal(state: GoalState | null | undefined): boolean {
  return !!state && GOAL_TERMINAL_STATES.has(state)
}

/** Usage of one round (or one evaluator call) that is added to the round row. */
export interface GoalUsage {
  inputTokens?: number
  outputTokens?: number
  cacheRead?: number
  cacheWrite?: number
  costUsd?: number
}

export type GoalEvent =
  /** Model ended the round with completed/silent and the schema (if any) is valid. */
  | { type: 'round_completed'; hasCheck: boolean; usage?: GoalUsage; resultSilent?: boolean; finalAnswer?: string }
  /** The check of this round finished. Red/error goes straight to the round decision. */
  | {
      type: 'check_finished'
      checkClass: GoalCheckClass
      outputRedacted?: string
      evidenceManifest?: unknown
      durationMs?: number
    }
  /** The evaluator decided. */
  | {
      type: 'verdict'
      verdict: GoalVerdict
      reason?: string
      gaps?: string[]
      /** N1: stable gap ids from the evaluator, parallel to `gaps` (null = none). */
      gapIds?: Array<string | null>
      evaluatorProvider?: string | null
      evaluatorModel?: string | null
      dataClass?: GoalDataClass
      sentFields?: string[]
      usage?: GoalUsage
      /** Blocked because of a user decision (missing access): pause instead of failing. */
      blockedNeedsUser?: boolean
    }
  /** Start the next working round (continuing → running). */
  | { type: 'continue_round'; restart?: boolean; restartKind?: GoalRestartKind; externalActions?: unknown }
  /**
   * §11 (b): the working round hit `context_length_exceeded`. Closes the
   * round as not met; with rounds left the loop continues from a handoff.
   */
  | { type: 'context_exhausted'; reason?: string }
  /** §9: an unclear external effect stops the automation; the task pauses. */
  | { type: 'effect_uncertain'; externalActions?: unknown }
  /** The user confirmed after `effect_uncertain` (or a blocked-needs-user pause): next round. */
  | { type: 'resume_confirmed' }
  /** Abnormal end: deadline, budget, integrity, guard, error, blocked by the runner. */
  | { type: 'terminate'; state: GoalAbortState; reason?: string }
  /** cancel_task: sets the flag; the next event (or `cancel_confirmed`) ends in `cancelled`. */
  | { type: 'cancel_requested' }
  /** The running work (round/check/evaluator) has been stopped after a cancel. */
  | { type: 'cancel_confirmed' }

export interface GoalOutboxPayload {
  goalState: GoalState
  round: number
  /** Deliver without a message (silent + met). */
  silent: boolean
  reason?: string
}

export type GoalOutboxKind = 'result' | 'pause_card'

/**
 * Why a round started without the previous transcript (§11): `agent_gone`
 * (server restart / slot freed / resume after a pause) or `handoff_restart`
 * (deliberate restart from HANDOFF + PROGRESS.md after a context overflow
 * or the same gap twice).
 */
export type GoalRestartKind = 'agent_gone' | 'handoff_restart'

export interface GoalSnapshot {
  taskId: string
  condition: string
  checkId: string | null
  checkSha256: string | null
  maxRounds: number
  deadlineAt: string | null
  deadlineCapAt: string | null
  budgetUsd: number | null
  maxContextTokens: number | null
  state: GoalState
  round: number
  version: number
  lineageId: string
  leaseOwner: string | null
  leaseUntil: string | null
  cancelRequested: boolean
  startManifest: unknown
  /** Set while the result of the run is silent (STATUS: silent of the last round). */
  resultSilent: boolean
  /** Task worktree (S3b); null = the check definition's absolute cwd. */
  worktree: string | null
}

export interface GoalRound {
  taskId: string
  round: number
  startedAt: string
  endedAt: string | null
  verdict: GoalVerdict | null
  reason: string | null
  gaps: string[]
  /** N1: stable gap ids parallel to `gaps` (null where the evaluator gave none). */
  gapIds: Array<string | null>
  checkClass: GoalCheckClass | null
  checkOutputRedacted: string | null
  checkDurationMs: number | null
  evidenceManifest: unknown
  inputTokens: number
  outputTokens: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
  evaluatorProvider: string | null
  evaluatorModel: string | null
  dataClass: GoalDataClass | null
  sentFields: string[]
  externalActions: unknown
  restart: boolean
  /** Kind of restart (§11); null for a normal round. */
  restartKind: GoalRestartKind | null
  /** Evaluator share of the round usage (already included in the totals above). */
  evaluatorInputTokens: number
  evaluatorOutputTokens: number
  evaluatorCostUsd: number
  /** Final answer of the working round (redacted, capped); null before round_completed. */
  finalAnswer: string | null
}

export interface AdvanceResult {
  ok: boolean
  /** Why the event was discarded. */
  error?: 'not_found' | 'not_goal' | 'version_conflict' | 'terminal' | 'invalid_transition'
  detail?: string
  from?: GoalState
  to?: GoalState
  version?: number
  round?: number
  /** Outbox entry written in the same transaction, if any. */
  outbox?: { kind: GoalOutboxKind; goalVersion: number; payload: GoalOutboxPayload }
}

// ── Schema ──────────────────────────────────────────────────────────────────

const GOAL_TASK_COLUMNS: Array<[string, string]> = [
  ['goal_condition', 'TEXT DEFAULT NULL'],
  ['goal_check_id', 'TEXT DEFAULT NULL'],
  ['goal_check_sha256', 'TEXT DEFAULT NULL'],
  ['goal_max_rounds', 'INTEGER DEFAULT NULL'],
  ['goal_deadline_at', 'TEXT DEFAULT NULL'],
  // Hard upper bound for the deadline (start + system max × 2); pause shifts never pass it.
  ['goal_deadline_cap_at', 'TEXT DEFAULT NULL'],
  // Review R5: durable start of the current pause (question / effect_uncertain),
  // so a resume after a restart can shift the deadline like the in-memory one.
  ['goal_paused_at', 'TEXT DEFAULT NULL'],
  ['goal_budget_usd', 'REAL DEFAULT NULL'],
  ['goal_max_context_tokens', 'INTEGER DEFAULT NULL'],
  ['goal_state', 'TEXT DEFAULT NULL'],
  ['goal_round', 'INTEGER DEFAULT NULL'],
  ['goal_version', 'INTEGER DEFAULT NULL'],
  ['goal_lineage_id', 'TEXT DEFAULT NULL'],
  ['goal_lease_owner', 'TEXT DEFAULT NULL'],
  ['goal_lease_until', 'TEXT DEFAULT NULL'],
  ['goal_cancel_requested', 'INTEGER NOT NULL DEFAULT 0'],
  ['goal_start_manifest_json', 'TEXT DEFAULT NULL'],
  ['goal_result_silent', 'INTEGER NOT NULL DEFAULT 0'],
  // S3b: task worktree (inside the worktree area); the only path the check sidecar runs in.
  ['goal_worktree', 'TEXT DEFAULT NULL'],
]

/**
 * Additive, idempotent migration. Called from `initDatabase` and from
 * `initTasksTable` (store-level callers), like the other task migrations.
 */
export function ensureGoalSchema(db: Database): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name),
  )
  if (cols.size === 0) return // tasks table not created yet; initTasksTable calls us again
  for (const [name, type] of GOAL_TASK_COLUMNS) {
    if (!cols.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`)
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_goal_state ON tasks(goal_state);
    CREATE INDEX IF NOT EXISTS idx_tasks_goal_lineage ON tasks(goal_lineage_id);

    CREATE TABLE IF NOT EXISTS goal_rounds (
      task_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      verdict TEXT CHECK(verdict IS NULL OR verdict IN ('met', 'not_met', 'blocked')),
      reason TEXT,
      gaps_json TEXT,
      check_class TEXT CHECK(check_class IS NULL OR check_class IN ('green', 'red', 'check_error')),
      check_output_redacted TEXT,
      check_duration_ms INTEGER,
      evidence_manifest_json TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      evaluator_provider TEXT,
      evaluator_model TEXT,
      data_class TEXT,
      sent_fields_json TEXT,
      external_actions_json TEXT,
      restart INTEGER NOT NULL DEFAULT 0,
      evaluator_input_tokens INTEGER NOT NULL DEFAULT 0,
      evaluator_output_tokens INTEGER NOT NULL DEFAULT 0,
      evaluator_cost_usd REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, round)
    );

    CREATE TABLE IF NOT EXISTS goal_outbox (
      task_id TEXT NOT NULL,
      goal_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      PRIMARY KEY (task_id, goal_version)
    );
    CREATE INDEX IF NOT EXISTS idx_goal_outbox_pending ON goal_outbox(delivered_at);

    -- Review M2: an effect call of a goal task is journaled at tool START;
    -- tool_calls only gets its row at the END. A row left here after a crash
    -- is a call whose outcome nobody recorded (→ effect_uncertain).
    CREATE TABLE IF NOT EXISTS goal_inflight_calls (
      task_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input TEXT,
      started_at TEXT NOT NULL,
      PRIMARY KEY (task_id, tool_call_id)
    );

    -- Review M4: receipt of a goal outbox delivery into a live parent task,
    -- keyed by the outbox delivery key. Both channels ('parent_steer',
    -- 'parent_resume') hand the text to the parent's in-memory run, so a
    -- receipt counts only for the process instance (boot_id) whose run
    -- received it (review R4).
    CREATE TABLE IF NOT EXISTS goal_delivery_receipts (
      delivery_key TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      boot_id TEXT NOT NULL,
      delivered_at TEXT NOT NULL
    );
  `)
  // S4: evaluator share of the round usage (audit §5). Additive for tables created by S1.
  const roundCols = new Set(
    (db.prepare('PRAGMA table_info(goal_rounds)').all() as Array<{ name: string }>).map((c) => c.name),
  )
  for (const [name, type] of GOAL_ROUND_EVALUATOR_COLUMNS) {
    if (!roundCols.has(name)) db.exec(`ALTER TABLE goal_rounds ADD COLUMN ${name} ${type}`)
  }
  // S8a: crash-safe outbox claims (claim → deliver → mark delivered; an
  // expired claim of a crashed deliverer is taken over).
  const outboxCols = new Set(
    (db.prepare('PRAGMA table_info(goal_outbox)').all() as Array<{ name: string }>).map((c) => c.name),
  )
  for (const [name, type] of GOAL_OUTBOX_CLAIM_COLUMNS) {
    if (!outboxCols.has(name)) db.exec(`ALTER TABLE goal_outbox ADD COLUMN ${name} ${type}`)
  }
}

const GOAL_OUTBOX_CLAIM_COLUMNS: Array<[string, string]> = [
  ['claimed_by', 'TEXT DEFAULT NULL'],
  ['claimed_until', 'TEXT DEFAULT NULL'],
  // Review4 M1: bounded delivery attempts with backoff and visible escalation.
  ['delivery_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['next_attempt_at', 'TEXT DEFAULT NULL'],
  ['last_error', 'TEXT DEFAULT NULL'],
  ['escalated_at', 'TEXT DEFAULT NULL'],
]

const GOAL_ROUND_EVALUATOR_COLUMNS: Array<[string, string]> = [
  ['evaluator_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['evaluator_output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['evaluator_cost_usd', 'REAL NOT NULL DEFAULT 0'],
  // S8c: kind of restart (§11), null for a normal round.
  ['restart_kind', 'TEXT DEFAULT NULL'],
  // S9 (review M1): the round's final answer, so a crash in checking/evaluating
  // replays the check/evaluator with the same evidence instead of a new agent round.
  ['final_answer', 'TEXT DEFAULT NULL'],
  // N1 (§11): stable gap ids of the evaluator, parallel to gaps_json.
  ['gap_ids_json', 'TEXT DEFAULT NULL'],
]

// ── Row mapping ─────────────────────────────────────────────────────────────

interface GoalTaskRow {
  id: string
  goal_condition: string | null
  goal_check_id: string | null
  goal_check_sha256: string | null
  goal_max_rounds: number | null
  goal_deadline_at: string | null
  goal_deadline_cap_at: string | null
  goal_budget_usd: number | null
  goal_max_context_tokens: number | null
  goal_state: string | null
  goal_round: number | null
  goal_version: number | null
  goal_lineage_id: string | null
  goal_lease_owner: string | null
  goal_lease_until: string | null
  goal_cancel_requested: number
  goal_start_manifest_json: string | null
  goal_result_silent: number
  goal_worktree: string | null
}

interface GoalRoundRow {
  task_id: string
  round: number
  started_at: string
  ended_at: string | null
  verdict: string | null
  reason: string | null
  gaps_json: string | null
  gap_ids_json?: string | null
  check_class: string | null
  check_output_redacted: string | null
  check_duration_ms: number | null
  evidence_manifest_json: string | null
  input_tokens: number
  output_tokens: number
  cache_read: number
  cache_write: number
  cost_usd: number
  evaluator_provider: string | null
  evaluator_model: string | null
  data_class: string | null
  sent_fields_json: string | null
  external_actions_json: string | null
  restart: number
  restart_kind: string | null
  evaluator_input_tokens: number | null
  evaluator_output_tokens: number | null
  evaluator_cost_usd: number | null
  final_answer?: string | null
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToSnapshot(row: GoalTaskRow): GoalSnapshot | null {
  if (row.goal_condition === null || row.goal_state === null) return null
  return {
    taskId: row.id,
    condition: row.goal_condition,
    checkId: row.goal_check_id,
    checkSha256: row.goal_check_sha256,
    maxRounds: row.goal_max_rounds ?? 1,
    deadlineAt: row.goal_deadline_at,
    deadlineCapAt: row.goal_deadline_cap_at,
    budgetUsd: row.goal_budget_usd,
    maxContextTokens: row.goal_max_context_tokens,
    state: row.goal_state as GoalState,
    round: row.goal_round ?? 1,
    version: row.goal_version ?? 0,
    lineageId: row.goal_lineage_id ?? row.id,
    leaseOwner: row.goal_lease_owner,
    leaseUntil: row.goal_lease_until,
    cancelRequested: row.goal_cancel_requested === 1,
    startManifest: parseJson(row.goal_start_manifest_json, null),
    resultSilent: row.goal_result_silent === 1,
    worktree: row.goal_worktree ?? null,
  }
}

function rowToRound(row: GoalRoundRow): GoalRound {
  return {
    taskId: row.task_id,
    round: row.round,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    verdict: row.verdict as GoalVerdict | null,
    reason: row.reason,
    gaps: parseJson<string[]>(row.gaps_json, []),
    gapIds: alignGapIds(parseJson<unknown>(row.gap_ids_json ?? null, null), parseJson<string[]>(row.gaps_json, []).length),
    checkClass: row.check_class as GoalCheckClass | null,
    checkOutputRedacted: row.check_output_redacted,
    checkDurationMs: row.check_duration_ms,
    evidenceManifest: parseJson(row.evidence_manifest_json, null),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    costUsd: row.cost_usd,
    evaluatorProvider: row.evaluator_provider,
    evaluatorModel: row.evaluator_model,
    dataClass: row.data_class as GoalDataClass | null,
    sentFields: parseJson<string[]>(row.sent_fields_json, []),
    externalActions: parseJson(row.external_actions_json, null),
    restart: row.restart === 1,
    restartKind: row.restart === 1 ? ((row.restart_kind as GoalRestartKind | null) ?? 'agent_gone') : null,
    evaluatorInputTokens: row.evaluator_input_tokens ?? 0,
    evaluatorOutputTokens: row.evaluator_output_tokens ?? 0,
    evaluatorCostUsd: row.evaluator_cost_usd ?? 0,
    finalAnswer: row.final_answer ?? null,
  }
}

// ── Reads ───────────────────────────────────────────────────────────────────

const SNAPSHOT_COLUMNS = ['id', ...GOAL_TASK_COLUMNS.map(([n]) => n)].join(', ')

export function getGoal(db: Database, taskId: string): GoalSnapshot | null {
  const row = db.prepare(`SELECT ${SNAPSHOT_COLUMNS} FROM tasks WHERE id = ?`).get(taskId) as
    | GoalTaskRow
    | undefined
  return row ? rowToSnapshot(row) : null
}

export function listGoalRounds(db: Database, taskId: string): GoalRound[] {
  const rows = db
    .prepare('SELECT * FROM goal_rounds WHERE task_id = ? ORDER BY round ASC')
    .all(taskId) as GoalRoundRow[]
  return rows.map(rowToRound)
}

export function getGoalRound(db: Database, taskId: string, round: number): GoalRound | null {
  const row = db
    .prepare('SELECT * FROM goal_rounds WHERE task_id = ? AND round = ?')
    .get(taskId, round) as GoalRoundRow | undefined
  return row ? rowToRound(row) : null
}

/** Sum of the cost of all rounds of every task of a lineage (§6 money budget, round part). */
export function lineageRoundCostUsd(db: Database, lineageId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(r.cost_usd), 0) AS total FROM goal_rounds r
       JOIN tasks t ON t.id = r.task_id WHERE t.goal_lineage_id = ?`,
    )
    .get(lineageId) as { total: number }
  return row.total
}

// ── Init ────────────────────────────────────────────────────────────────────

export interface GoalInitInput {
  condition: string
  checkId?: string | null
  checkSha256?: string | null
  maxRounds: number
  /** Absolute deadline (§6). */
  deadlineAt: Date
  /** Hard cap for deadline shifts (start + system max × 2). */
  deadlineCapAt: Date
  budgetUsd: number | null
  maxContextTokens?: number | null
  /** Inherited lineage (continuation_of a goal task); default = own task id. */
  lineageId?: string | null
  /** Rounds already used by the lineage predecessor (continuation_of, §3.4). */
  startRound?: number
  startManifest?: unknown
  /** The first round is a restart from handoff (§11: agent gone after a server restart). */
  restart?: boolean
  /** Task worktree (S3b), validated by prepareGoalForCreate. */
  worktree?: string | null
}

/**
 * Turns a freshly created task into a goal run: state `running`, version 1,
 * round row 1 opened. Fails (returns false) if the task already has a goal.
 */
export function initGoal(db: Database, taskId: string, input: GoalInitInput, now: Date = new Date()): boolean {
  const tx = db.transaction((): boolean => {
    const existing = db.prepare('SELECT goal_state FROM tasks WHERE id = ?').get(taskId) as
      | { goal_state: string | null }
      | undefined
    if (!existing || existing.goal_state !== null) return false
    const round = Math.max(1, input.startRound ?? 1)
    db.prepare(
      `UPDATE tasks SET goal_condition = ?, goal_check_id = ?, goal_check_sha256 = ?, goal_max_rounds = ?,
         goal_deadline_at = ?, goal_deadline_cap_at = ?, goal_budget_usd = ?, goal_max_context_tokens = ?,
         goal_state = 'running', goal_round = ?, goal_version = 1, goal_lineage_id = ?,
         goal_cancel_requested = 0, goal_start_manifest_json = ?, goal_result_silent = 0, goal_worktree = ?
       WHERE id = ?`,
    ).run(
      input.condition,
      input.checkId ?? null,
      input.checkSha256 ?? null,
      input.maxRounds,
      input.deadlineAt.toISOString(),
      input.deadlineCapAt.toISOString(),
      input.budgetUsd,
      input.maxContextTokens ?? null,
      round,
      input.lineageId ?? taskId,
      input.startManifest === undefined ? null : JSON.stringify(input.startManifest),
      input.worktree ?? null,
      taskId,
    )
    openRound(db, taskId, round, now, input.restart === true, null)
    return true
  })
  return tx()
}

function openRound(
  db: Database,
  taskId: string,
  round: number,
  now: Date,
  restart: boolean,
  externalActions: unknown,
  restartKind: GoalRestartKind | null = null,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO goal_rounds (task_id, round, started_at, restart, restart_kind, external_actions_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    taskId,
    round,
    now.toISOString(),
    restart ? 1 : 0,
    restart ? (restartKind ?? 'agent_gone') : null,
    externalActions === undefined || externalActions === null ? null : JSON.stringify(externalActions),
  )
}

// ── Transition logic (pure) ─────────────────────────────────────────────────

interface Plan {
  to: GoalState
  /** Close the current round (ended_at). */
  closeRound?: boolean
  /** Write verdict data onto the current round. */
  verdict?: Extract<GoalEvent, { type: 'verdict' }>
  /** Write check data onto the current round. */
  check?: Extract<GoalEvent, { type: 'check_finished' }>
  /** Add usage to the current round. */
  usage?: GoalUsage
  /** Open round n+1. */
  nextRound?: { restart: boolean; restartKind?: GoalRestartKind | null; externalActions: unknown }
  setCancelRequested?: boolean
  setResultSilent?: boolean
  finalAnswer?: string
  outbox?: { kind: GoalOutboxKind; reason?: string }
  reason?: string
}

type PlanResult = { ok: true; plan: Plan } | { ok: false; detail: string }

function decideAfterNotMet(snapshot: GoalSnapshot): GoalState {
  return snapshot.round < snapshot.maxRounds ? 'continuing' : 'not_met_exhausted'
}

/**
 * Pure transition function: current snapshot + event → plan. Exported for the
 * transition-table tests; production code always goes through advanceGoal.
 */
export function planGoalTransition(snapshot: GoalSnapshot, event: GoalEvent): PlanResult {
  const s = snapshot.state

  // Cancel wins (§10): after cancel_requested every event ends the run.
  if (event.type === 'cancel_requested') {
    if (snapshot.cancelRequested) return { ok: false, detail: 'cancel already requested' }
    // Paused/idle states have no running work to stop: cancel immediately.
    if (s === 'effect_uncertain' || s === 'continuing') {
      return { ok: true, plan: { to: 'cancelled', closeRound: true, setCancelRequested: true, outbox: { kind: 'result', reason: 'cancelled' } } }
    }
    return { ok: true, plan: { to: s, setCancelRequested: true } }
  }
  if (snapshot.cancelRequested) {
    // Keep what the late event carried (result stays readable), but end as cancelled.
    const plan: Plan = { to: 'cancelled', closeRound: true, outbox: { kind: 'result', reason: 'cancelled' } }
    if (event.type === 'verdict') {
      plan.verdict = event
      plan.usage = event.usage
    }
    if (event.type === 'check_finished') plan.check = event
    if (event.type === 'round_completed') plan.usage = event.usage
    return { ok: true, plan }
  }
  if (event.type === 'cancel_confirmed') {
    return { ok: false, detail: 'cancel_confirmed without cancel_requested' }
  }

  switch (event.type) {
    case 'round_completed':
      if (s !== 'running') return { ok: false, detail: `round_completed in ${s}` }
      return {
        ok: true,
        plan: {
          to: event.hasCheck ? 'checking' : 'evaluating',
          usage: event.usage,
          setResultSilent: event.resultSilent === true,
          finalAnswer: event.finalAnswer,
        },
      }

    case 'check_finished':
      if (s !== 'checking') return { ok: false, detail: `check_finished in ${s}` }
      if (event.checkClass === 'green') return { ok: true, plan: { to: 'evaluating', check: event } }
      {
        // Red or check error: never met, evaluator is not called (§3.3).
        const to = decideAfterNotMet(snapshot)
        return {
          ok: true,
          plan: {
            to,
            check: event,
            closeRound: true,
            verdict: { type: 'verdict', verdict: 'not_met', reason: event.checkClass === 'red' ? 'check red' : 'check error' },
            outbox: to === 'not_met_exhausted' ? { kind: 'result', reason: 'not_met_exhausted' } : undefined,
          },
        }
      }

    case 'verdict': {
      if (s !== 'evaluating') return { ok: false, detail: `verdict in ${s}` }
      if (event.verdict === 'met') {
        return { ok: true, plan: { to: 'met', verdict: event, usage: event.usage, closeRound: true, outbox: { kind: 'result' } } }
      }
      if (event.verdict === 'blocked') {
        if (event.blockedNeedsUser) {
          // Pause instead of failing when a user decision is missing (§3.3).
          return { ok: true, plan: { to: 'effect_uncertain', verdict: event, usage: event.usage, closeRound: true, outbox: { kind: 'pause_card', reason: 'blocked_needs_user' } } }
        }
        return { ok: true, plan: { to: 'blocked', verdict: event, usage: event.usage, closeRound: true, outbox: { kind: 'result', reason: 'blocked' } } }
      }
      const to = decideAfterNotMet(snapshot)
      return {
        ok: true,
        plan: {
          to,
          verdict: event,
          usage: event.usage,
          closeRound: true,
          outbox: to === 'not_met_exhausted' ? { kind: 'result', reason: 'not_met_exhausted' } : undefined,
        },
      }
    }

    case 'continue_round':
      if (s !== 'continuing') return { ok: false, detail: `continue_round in ${s}` }
      if (snapshot.round >= snapshot.maxRounds) return { ok: false, detail: 'no rounds left' }
      return {
        ok: true,
        plan: {
          to: 'running',
          nextRound: {
            restart: event.restart === true || event.restartKind === 'handoff_restart',
            restartKind: event.restartKind ?? null,
            externalActions: event.externalActions ?? null,
          },
        },
      }

    case 'context_exhausted': {
      if (s !== 'running') return { ok: false, detail: `context_exhausted in ${s}` }
      const to = decideAfterNotMet(snapshot)
      return {
        ok: true,
        plan: {
          to,
          closeRound: true,
          verdict: { type: 'verdict', verdict: 'not_met', reason: event.reason ?? 'context_length_exceeded' },
          outbox: to === 'not_met_exhausted' ? { kind: 'result', reason: 'not_met_exhausted' } : undefined,
        },
      }
    }

    case 'effect_uncertain':
      if (s !== 'running' && s !== 'continuing') return { ok: false, detail: `effect_uncertain in ${s}` }
      return {
        ok: true,
        plan: {
          to: 'effect_uncertain',
          // Store the effect list on the round that is current when the pause happens.
          check: undefined,
          outbox: { kind: 'pause_card', reason: 'effect_uncertain' },
          reason: JSON.stringify(event.externalActions ?? null),
        },
      }

    case 'resume_confirmed':
      if (s !== 'effect_uncertain') return { ok: false, detail: `resume_confirmed in ${s}` }
      // The next round needs budget; after the last round there is nothing to resume into.
      if (snapshot.round >= snapshot.maxRounds) return { ok: true, plan: { to: 'not_met_exhausted', outbox: { kind: 'result', reason: 'not_met_exhausted' } } }
      return { ok: true, plan: { to: 'running', nextRound: { restart: true, externalActions: null } } }

    case 'terminate':
      return {
        ok: true,
        plan: { to: event.state, closeRound: true, reason: event.reason, outbox: { kind: 'result', reason: event.reason ?? event.state } },
      }
  }
  return { ok: false, detail: 'unknown event' }
}

// ── advanceGoal ─────────────────────────────────────────────────────────────

export interface AdvanceOptions {
  now?: Date
  /** If set, the event is only accepted from this lease owner (or with no live lease). */
  leaseOwner?: string
}

/**
 * The only way to change goal state (§10). One transaction: check version →
 * write/close round row → set state/round → version+1 → outbox entry.
 */
export function advanceGoal(
  db: Database,
  taskId: string,
  fromVersion: number,
  event: GoalEvent,
  options: AdvanceOptions = {},
): AdvanceResult {
  const now = options.now ?? new Date()
  const tx = db.transaction((): AdvanceResult => {
    const row = db.prepare(`SELECT ${SNAPSHOT_COLUMNS} FROM tasks WHERE id = ?`).get(taskId) as
      | GoalTaskRow
      | undefined
    if (!row) return { ok: false, error: 'not_found' }
    const snapshot = rowToSnapshot(row)
    if (!snapshot) return { ok: false, error: 'not_goal' }
    if (snapshot.version !== fromVersion) {
      return { ok: false, error: 'version_conflict', from: snapshot.state, version: snapshot.version, detail: `expected ${fromVersion}, found ${snapshot.version}` }
    }
    if (isGoalTerminal(snapshot.state)) {
      return { ok: false, error: 'terminal', from: snapshot.state, version: snapshot.version }
    }
    if (options.leaseOwner && snapshot.leaseOwner && snapshot.leaseOwner !== options.leaseOwner) {
      const until = snapshot.leaseUntil ? Date.parse(snapshot.leaseUntil) : 0
      if (until > now.getTime()) {
        return { ok: false, error: 'version_conflict', from: snapshot.state, version: snapshot.version, detail: 'lease held by another owner' }
      }
    }
    const planned = planGoalTransition(snapshot, event)
    if (!planned.ok) {
      return { ok: false, error: 'invalid_transition', from: snapshot.state, version: snapshot.version, detail: planned.detail }
    }
    const plan = planned.plan
    const nowIso = now.toISOString()
    let round = snapshot.round

    openRound(db, taskId, round, now, false, null)
    if (plan.usage) addRoundUsage(db, taskId, round, plan.usage)
    if (plan.finalAnswer !== undefined) {
      db.prepare('UPDATE goal_rounds SET final_answer = ? WHERE task_id = ? AND round = ?').run(
        redactGoalText(plan.finalAnswer, GOAL_PERSIST_LIMITS.checkOutput, 'goal-store'),
        taskId,
        round,
      )
    }
    if (plan.check) {
      db.prepare(
        `UPDATE goal_rounds SET check_class = ?, check_output_redacted = ?, check_duration_ms = ?,
           evidence_manifest_json = COALESCE(?, evidence_manifest_json)
         WHERE task_id = ? AND round = ?`,
      ).run(
        plan.check.checkClass,
        // §5: redaction before persistence (idempotent on runner output).
        redactGoalText(plan.check.outputRedacted, GOAL_PERSIST_LIMITS.checkOutput, 'goal-store'),
        plan.check.durationMs ?? null,
        plan.check.evidenceManifest === undefined ? null : JSON.stringify(plan.check.evidenceManifest),
        taskId,
        round,
      )
    }
    if (plan.verdict) {
      const v = plan.verdict
      db.prepare(
        `UPDATE goal_rounds SET verdict = ?, reason = ?, gaps_json = ?, gap_ids_json = ?,
           evaluator_provider = COALESCE(?, evaluator_provider), evaluator_model = COALESCE(?, evaluator_model),
           data_class = COALESCE(?, data_class), sent_fields_json = COALESCE(?, sent_fields_json)
         WHERE task_id = ? AND round = ?`,
      ).run(
        v.verdict,
        redactGoalText(v.reason, GOAL_PERSIST_LIMITS.reason, 'goal-store'),
        JSON.stringify(
          (v.gaps ?? []).slice(0, GOAL_PERSIST_LIMITS.maxGaps).map((g) => redactGoalText(String(g), GOAL_PERSIST_LIMITS.gap, 'goal-store') ?? ''),
        ),
        JSON.stringify(alignGapIds(v.gapIds ?? null, Math.min((v.gaps ?? []).length, GOAL_PERSIST_LIMITS.maxGaps))),
        v.evaluatorProvider ?? null,
        v.evaluatorModel ?? null,
        v.dataClass ?? null,
        v.sentFields ? JSON.stringify(v.sentFields) : null,
        taskId,
        round,
      )
      if (v.usage) {
        db.prepare(
          `UPDATE goal_rounds SET evaluator_input_tokens = evaluator_input_tokens + ?,
             evaluator_output_tokens = evaluator_output_tokens + ?, evaluator_cost_usd = evaluator_cost_usd + ?
           WHERE task_id = ? AND round = ?`,
        ).run(
          Math.max(0, v.usage.inputTokens ?? 0),
          Math.max(0, v.usage.outputTokens ?? 0),
          Math.max(0, v.usage.costUsd ?? 0),
          taskId,
          round,
        )
      }
    }
    if (event.type === 'effect_uncertain') {
      db.prepare('UPDATE goal_rounds SET external_actions_json = ? WHERE task_id = ? AND round = ?').run(
        JSON.stringify(event.externalActions ?? null),
        taskId,
        round,
      )
    }
    if (plan.reason && event.type === 'terminate') {
      db.prepare('UPDATE goal_rounds SET reason = COALESCE(reason, ?) WHERE task_id = ? AND round = ?').run(
        redactGoalText(plan.reason, GOAL_PERSIST_LIMITS.reason, 'goal-store'),
        taskId,
        round,
      )
    }
    if (plan.closeRound) {
      db.prepare('UPDATE goal_rounds SET ended_at = COALESCE(ended_at, ?) WHERE task_id = ? AND round = ?').run(
        nowIso,
        taskId,
        round,
      )
    }
    if (plan.nextRound) {
      db.prepare('UPDATE goal_rounds SET ended_at = COALESCE(ended_at, ?) WHERE task_id = ? AND round = ?').run(
        nowIso,
        taskId,
        round,
      )
      round += 1
      openRound(db, taskId, round, now, plan.nextRound.restart, plan.nextRound.externalActions, plan.nextRound.restartKind ?? null)
    }

    const version = snapshot.version + 1
    const silent = plan.setResultSilent !== undefined ? plan.setResultSilent : snapshot.resultSilent
    db.prepare(
      `UPDATE tasks SET goal_state = ?, goal_round = ?, goal_version = ?,
         goal_cancel_requested = CASE WHEN ? THEN 1 ELSE goal_cancel_requested END,
         goal_result_silent = ?,
         goal_paused_at = CASE WHEN ? THEN COALESCE(goal_paused_at, ?) ELSE goal_paused_at END
       WHERE id = ? AND goal_version = ?`,
    ).run(plan.to, round, version, plan.setCancelRequested ? 1 : 0, silent ? 1 : 0,
      plan.to === 'effect_uncertain' ? 1 : 0, nowIso, taskId, snapshot.version)

    let outbox: AdvanceResult['outbox']
    if (plan.outbox) {
      const payload: GoalOutboxPayload = {
        goalState: plan.to,
        round,
        // §3.3: silent stays silent only for met; exhaustion/blockade is reported.
        silent: plan.to === 'met' && silent,
        ...(plan.outbox.reason ? { reason: redactGoalText(plan.outbox.reason, GOAL_PERSIST_LIMITS.reason, 'goal-store') ?? '' } : {}),
      }
      db.prepare(
        `INSERT OR IGNORE INTO goal_outbox (task_id, goal_version, kind, payload, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(taskId, version, plan.outbox.kind, JSON.stringify(payload), nowIso)
      outbox = { kind: plan.outbox.kind, goalVersion: version, payload }
    }
    return { ok: true, from: snapshot.state, to: plan.to, version, round, outbox }
  })
  return tx.immediate()
}

function addRoundUsage(db: Database, taskId: string, round: number, usage: GoalUsage): void {
  db.prepare(
    `UPDATE goal_rounds SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
       cache_read = cache_read + ?, cache_write = cache_write + ?, cost_usd = cost_usd + ?
     WHERE task_id = ? AND round = ?`,
  ).run(
    Math.max(0, usage.inputTokens ?? 0),
    Math.max(0, usage.outputTokens ?? 0),
    Math.max(0, usage.cacheRead ?? 0),
    Math.max(0, usage.cacheWrite ?? 0),
    Math.max(0, usage.costUsd ?? 0),
    taskId,
    round,
  )
}

/**
 * Adds usage to the current round without a state change (evaluator retries,
 * schema correction, per-request accounting). Does not bump the version.
 */
export function recordGoalUsage(db: Database, taskId: string, usage: GoalUsage): boolean {
  const snap = getGoal(db, taskId)
  if (!snap) return false
  addRoundUsage(db, taskId, snap.round, usage)
  return true
}

// ── Outbox ──────────────────────────────────────────────────────────────────

export interface GoalOutboxEntry {
  taskId: string
  goalVersion: number
  kind: GoalOutboxKind
  payload: GoalOutboxPayload
  createdAt: string
  deliveredAt: string | null
  /** Review4 M1: failed delivery attempts so far (throw, rejection, timeout). */
  deliveryAttempts: number
  /** Review4 M1: earliest time of the next automatic attempt (backoff). */
  nextAttemptAt: string | null
  lastError: string | null
  /** Review4 M1: set when the attempt limit was reached; no automatic retry after it. */
  escalatedAt: string | null
}

interface OutboxRow {
  task_id: string
  goal_version: number
  kind: string
  payload: string
  created_at: string
  delivered_at: string | null
  delivery_attempts?: number | null
  next_attempt_at?: string | null
  last_error?: string | null
  escalated_at?: string | null
}

function rowToOutbox(row: OutboxRow): GoalOutboxEntry {
  return {
    taskId: row.task_id,
    goalVersion: row.goal_version,
    kind: row.kind as GoalOutboxKind,
    payload: parseJson<GoalOutboxPayload>(row.payload, { goalState: 'error', round: 0, silent: false }),
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    deliveryAttempts: row.delivery_attempts ?? 0,
    nextAttemptAt: row.next_attempt_at ?? null,
    lastError: row.last_error ?? null,
    escalatedAt: row.escalated_at ?? null,
  }
}

export function listPendingGoalOutbox(db: Database, taskId?: string): GoalOutboxEntry[] {
  const rows = (taskId
    ? db.prepare('SELECT * FROM goal_outbox WHERE delivered_at IS NULL AND task_id = ? ORDER BY created_at, goal_version').all(taskId)
    : db.prepare('SELECT * FROM goal_outbox WHERE delivered_at IS NULL ORDER BY created_at, goal_version').all()) as OutboxRow[]
  return rows.map(rowToOutbox)
}

export function listGoalOutbox(db: Database, taskId: string): GoalOutboxEntry[] {
  const rows = db.prepare('SELECT * FROM goal_outbox WHERE task_id = ? ORDER BY goal_version').all(taskId) as OutboxRow[]
  return rows.map(rowToOutbox)
}

/** Default claim TTL: a deliverer that crashed after its claim is replaced after this. */
export const GOAL_OUTBOX_CLAIM_TTL_MS = 60_000

/**
 * Review4 M1: hard upper bound of one delivery attempt (one call of the
 * channel callback). Deliveries are a DB insert plus a push, or a parent
 * resume that only STARTS the parent run — normally seconds. Five minutes
 * leaves room for a slow backend/lock without letting a callback that never
 * settles hold the entry forever. After it the attempt counts as failed,
 * its claim is released and no longer renewed.
 */
export const GOAL_DELIVERY_ATTEMPT_TIMEOUT_MS = 5 * 60_000
/**
 * Review4 M1: backoff base. The first retry after a failure is immediate
 * (next lease tick: a transient channel error should not delay the result),
 * then 30 s, 60 s, 120 s … capped at {@link GOAL_DELIVERY_BACKOFF_MAX_MS}.
 */
export const GOAL_DELIVERY_BACKOFF_MS = 30_000
export const GOAL_DELIVERY_BACKOFF_MAX_MS = 15 * 60_000
/**
 * Review4 M1: after this many failed attempts the entry is escalated
 * (`escalated_at`, error log) and not retried automatically any more. With
 * the defaults that is at most ~37 min of trying (6 × 5 min timeout plus
 * 0 + 30 + 60 + 120 + 240 s backoff).
 */
export const GOAL_DELIVERY_MAX_ATTEMPTS = 6

/** Backoff before the next attempt after `attempts` failures (≥ 1). */
export function goalDeliveryBackoffMs(attempts: number, baseMs = GOAL_DELIVERY_BACKOFF_MS, maxMs = GOAL_DELIVERY_BACKOFF_MAX_MS): number {
  if (attempts <= 1) return 0
  return Math.min(maxMs, baseMs * 2 ** Math.min(attempts - 2, 30))
}

/**
 * Review4 M1: records a failed delivery attempt of `owner` — releases its
 * claim, counts the attempt, schedules the next one (backoff) or escalates
 * at the limit. Only the current claim holder can do it (a timed-out older
 * attempt changes nothing). Returns null when `owner` no longer holds the claim.
 */
export function failGoalOutboxAttempt(
  db: Database,
  taskId: string,
  goalVersion: number,
  owner: string,
  error: string,
  opts: { now?: Date; backoffMs?: number; maxAttempts?: number } = {},
): { attempts: number; escalated: boolean; nextAttemptAt: string | null } | null {
  const now = opts.now ?? new Date()
  const maxAttempts = Math.max(1, opts.maxAttempts ?? GOAL_DELIVERY_MAX_ATTEMPTS)
  return db.transaction(() => {
    const row = db.prepare('SELECT delivery_attempts FROM goal_outbox WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL AND claimed_by = ?')
      .get(taskId, goalVersion, owner) as { delivery_attempts: number | null } | undefined
    if (!row) return null
    const attempts = (row.delivery_attempts ?? 0) + 1
    const escalated = attempts >= maxAttempts
    const nextAttemptAt = escalated ? null : new Date(now.getTime() + goalDeliveryBackoffMs(attempts, opts.backoffMs)).toISOString()
    db.prepare(
      `UPDATE goal_outbox SET claimed_by = NULL, claimed_until = NULL, delivery_attempts = ?, next_attempt_at = ?, last_error = ?, escalated_at = ?
       WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL AND claimed_by = ?`,
    ).run(attempts, nextAttemptAt, error.slice(0, 500), escalated ? now.toISOString() : null, taskId, goalVersion, owner)
    return { attempts, escalated, nextAttemptAt }
  })()
}

/**
 * Claims one pending outbox entry for `owner` (S8a). Succeeds only when the
 * entry is undelivered and unclaimed or its claim expired (crashed
 * deliverer), not escalated and due (review4 M1 backoff). A live claim is never re-entered, not even by the same owner
 * (review3 B2: a second retry of the same runner would start a second
 * delivery while the first one is still open). Atomic single UPDATE, so of
 * two concurrent deliverers exactly one wins. Delivery happens after the claim; then call
 * {@link markGoalOutboxDelivered}, or {@link releaseGoalOutbox} on failure.
 */
export function claimGoalOutbox(
  db: Database,
  taskId: string,
  goalVersion: number,
  now: Date = new Date(),
  owner = 'default',
  ttlMs = GOAL_OUTBOX_CLAIM_TTL_MS,
): boolean {
  const res = db
    .prepare(
      `UPDATE goal_outbox SET claimed_by = ?, claimed_until = ?
       WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL
         AND (claimed_by IS NULL OR claimed_until IS NULL OR claimed_until <= ?)
         AND escalated_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
    )
    .run(owner, new Date(now.getTime() + ttlMs).toISOString(), taskId, goalVersion, now.toISOString(), now.toISOString())
  return res.changes === 1
}

/**
 * Review3 B2: extends the claim of a delivery that is still running (only
 * the claim holder, only while undelivered). Returns false when the claim
 * is no longer held by `owner`.
 */
export function renewGoalOutboxClaim(
  db: Database,
  taskId: string,
  goalVersion: number,
  owner: string,
  now: Date = new Date(),
  ttlMs = GOAL_OUTBOX_CLAIM_TTL_MS,
): boolean {
  const res = db
    .prepare('UPDATE goal_outbox SET claimed_until = ? WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL AND claimed_by = ?')
    .run(new Date(now.getTime() + ttlMs).toISOString(), taskId, goalVersion, owner)
  return res.changes === 1
}

/** Marks a claimed entry delivered. Only the claim holder can do it. */
export function markGoalOutboxDelivered(
  db: Database,
  taskId: string,
  goalVersion: number,
  owner = 'default',
  now: Date = new Date(),
): boolean {
  const res = db
    .prepare(
      `UPDATE goal_outbox SET delivered_at = ?, claimed_until = NULL
       WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL AND claimed_by = ?`,
    )
    .run(now.toISOString(), taskId, goalVersion, owner)
  return res.changes === 1
}

/** Undo a claim after a failed delivery so the entry is retried. */
export function releaseGoalOutbox(db: Database, taskId: string, goalVersion: number, owner?: string): void {
  if (owner) {
    db.prepare('UPDATE goal_outbox SET claimed_by = NULL, claimed_until = NULL WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL AND claimed_by = ?')
      .run(taskId, goalVersion, owner)
    return
  }
  db.prepare('UPDATE goal_outbox SET claimed_by = NULL, claimed_until = NULL WHERE task_id = ? AND goal_version = ? AND delivered_at IS NULL')
    .run(taskId, goalVersion)
}

/**
 * Delivers every pending entry once: claim → deliver → mark delivered.
 * `deliver` may throw; the entry is then released for the next attempt.
 * A crash between claim and mark leaves the claim to expire, after which the
 * next drainer delivers it (at most one more time, only in that window).
 * Returns the number of delivered entries.
 */
export async function drainGoalOutbox(
  db: Database,
  deliver: (entry: GoalOutboxEntry) => Promise<void> | void,
  options: { taskId?: string; now?: Date; owner?: string; ttlMs?: number } = {},
): Promise<number> {
  const owner = options.owner ?? `drain#${randomUUID().slice(0, 8)}`
  let delivered = 0
  for (const entry of listPendingGoalOutbox(db, options.taskId)) {
    if (!claimGoalOutbox(db, entry.taskId, entry.goalVersion, options.now, owner, options.ttlMs)) continue
    try {
      await deliver(entry)
    } catch {
      releaseGoalOutbox(db, entry.taskId, entry.goalVersion, owner)
      continue
    }
    if (markGoalOutboxDelivered(db, entry.taskId, entry.goalVersion, owner)) delivered += 1
  }
  return delivered
}

// ── Lease ───────────────────────────────────────────────────────────────────

let cachedProcessOwner: string | null = null

/**
 * Lease owner of this process: `<pid>@<boot id>#<instance>`. The boot id
 * distinguishes container restarts with a reused pid; the random instance
 * suffix distinguishes two runner instances in one boot.
 */
export function goalLeaseOwnerId(): string {
  if (cachedProcessOwner) return cachedProcessOwner
  let bootId = 'noboot'
  try {
    bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || bootId
  } catch {
    // Not Linux: pid + instance is enough.
  }
  cachedProcessOwner = `${process.pid}@${bootId}#${randomUUID().slice(0, 8)}`
  return cachedProcessOwner
}

/**
 * Takes (or renews) the lease. Succeeds when there is no lease, the lease is
 * expired, or `owner` already holds it. Atomic single UPDATE.
 */
export function acquireGoalLease(
  db: Database,
  taskId: string,
  owner: string,
  ttlMs: number,
  now: Date = new Date(),
): boolean {
  const nowIso = now.toISOString()
  const until = new Date(now.getTime() + ttlMs).toISOString()
  const res = db
    .prepare(
      `UPDATE tasks SET goal_lease_owner = ?, goal_lease_until = ?
       WHERE id = ? AND goal_state IS NOT NULL
         AND (goal_lease_owner IS NULL OR goal_lease_owner = ? OR goal_lease_until IS NULL OR goal_lease_until <= ?)`,
    )
    .run(owner, until, taskId, owner, nowIso)
  return res.changes === 1
}

/** Renews only a lease the owner still holds (no takeover). */
export function renewGoalLease(db: Database, taskId: string, owner: string, ttlMs: number, now: Date = new Date()): boolean {
  const until = new Date(now.getTime() + ttlMs).toISOString()
  const res = db
    .prepare('UPDATE tasks SET goal_lease_until = ? WHERE id = ? AND goal_lease_owner = ?')
    .run(until, taskId, owner)
  return res.changes === 1
}

export function releaseGoalLease(db: Database, taskId: string, owner: string): boolean {
  const res = db
    .prepare('UPDATE tasks SET goal_lease_owner = NULL, goal_lease_until = NULL WHERE id = ? AND goal_lease_owner = ?')
    .run(taskId, owner)
  return res.changes === 1
}

/**
 * Goal runs a restart recovery may take over: non-terminal, not paused, and
 * without a live lease (§10 "nur abgelaufene Leases").
 */
export function listRecoverableGoals(db: Database, now: Date = new Date()): GoalSnapshot[] {
  const terminal = [...GOAL_TERMINAL_STATES, 'effect_uncertain']
  const rows = db
    .prepare(
      `SELECT ${SNAPSHOT_COLUMNS} FROM tasks
       WHERE goal_state IS NOT NULL AND goal_state NOT IN (${terminal.map(() => '?').join(', ')})
         AND (goal_lease_owner IS NULL OR goal_lease_until IS NULL OR goal_lease_until <= ?)`,
    )
    .all(...terminal, now.toISOString()) as GoalTaskRow[]
  return rows.map(rowToSnapshot).filter((s): s is GoalSnapshot => s !== null)
}

// ── Gap ids (N1) ────────────────────────────────────────────────────────────

/** Gap ids as a list of `n` entries: a valid short id or null (anything else is dropped). */
export function alignGapIds(raw: unknown, n: number): Array<string | null> {
  const list = Array.isArray(raw) ? raw : []
  return Array.from({ length: n }, (_, i) => {
    const v = list[i]
    // S14/B1: runner ids carry a colon (`r2:g1`), which the pre-S13 format below never allowed.
    if (typeof v === 'string' && /^r\d{1,6}:[gp]\d{1,3}$/i.test(v)) return v.toLowerCase()
    return typeof v === 'string' && /^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(v) ? v.toLowerCase() : null
  })
}

// ── Deadline ────────────────────────────────────────────────────────────────

/**
 * Review R5: record the durable start of a pause (question card of a goal
 * task). Keeps an earlier start (COALESCE); `effect_uncertain` sets it in
 * advanceGoal. No-op for non-goal tasks.
 */
export function markGoalPaused(db: Database, taskId: string, at: Date = new Date()): void {
  db.prepare('UPDATE tasks SET goal_paused_at = COALESCE(goal_paused_at, ?) WHERE id = ? AND goal_state IS NOT NULL').run(at.toISOString(), taskId)
}

/**
 * §6: pause time in `question`/`effect_uncertain` does not count. On resume
 * the deadline moves by the pause duration, but never past the hard cap
 * (start + system max × 2). Returns the new deadline or null if not a goal.
 *
 * Review R5: the pause duration comes from the durable `goal_paused_at`
 * (survives restarts, same on both resume paths); `fallbackPauseMs` is used
 * only when no durable start exists. The mark is consumed.
 */
export function shiftGoalDeadline(db: Database, taskId: string, fallbackPauseMs: number, now: number = Date.now()): string | null {
  const snap = getGoal(db, taskId)
  if (!snap || !snap.deadlineAt) return null
  const row = db.prepare('SELECT goal_paused_at FROM tasks WHERE id = ?').get(taskId) as { goal_paused_at: string | null } | undefined
  const since = row?.goal_paused_at ? Date.parse(row.goal_paused_at) : Number.NaN
  const pauseMs = Number.isFinite(since) ? now - since : fallbackPauseMs
  const current = Date.parse(snap.deadlineAt)
  const cap = snap.deadlineCapAt ? Date.parse(snap.deadlineCapAt) : Number.POSITIVE_INFINITY
  const next = new Date(Math.min(current + Math.max(0, pauseMs), cap)).toISOString()
  db.prepare('UPDATE tasks SET goal_deadline_at = ?, goal_paused_at = NULL WHERE id = ?').run(next, taskId)
  return next
}
