import { randomUUID } from 'node:crypto'
import type { Database } from './database.js'
import { normalizeWorkerProfile } from './lean-worker-profile.js'
import type { WorkerProfile } from './lean-worker-profile.js'

export type ScheduledTaskActionType = 'task' | 'injection'

export interface ScheduledTask {
  id: string
  name: string
  prompt: string
  schedule: string
  actionType: ScheduledTaskActionType
  provider: string | null
  enabled: boolean
  toolsOverride: string | null
  skillsOverride: string | null
  systemPromptOverride: string | null
  /**
   * Optional list of agent-skill names (matching directories under
   * `/data/skills_agent/<name>/`) whose `SKILL.md` content should be
   * injected verbatim into the task prompt under an `<attached_skills>`
   * block. Lets cronjobs bake skill rules into the prompt deterministically
   * instead of requiring the task agent to `read_file` them on every run.
   */
  attachedSkills: string[] | null
  /** Persona the cronjob belongs to (multi-persona scoping; default 'main'). */
  agentId: string
  /** Lean local worker profile for every run (plan 2026-10-18-lokale-worker), or null. */
  workerProfile: WorkerProfile | null
  /** Output contract for every run (validated JSON Schema string), or null. */
  outputSchema: string | null
  /** Goal mode (Spec v2 §2.2): opt-in goal parameters (snake_case, as create_task); null = off. */
  goal: CronGoalParams | null
  /**
   * Catch-up window in minutes (plan scheduler-catchup): a missed slot no
   * older than this is run late, once. null = default (180), 0 = never.
   */
  catchupWindowMinutes: number | null
  /**
   * ISO-8601 UTC instant up to which this cronjob's slots are accounted for
   * (fired, caught up, reported missed or superseded). Written before a run
   * starts, so restarts never run the same slot twice.
   */
  lastSlotAt: string | null
  lastRunAt: string | null
  lastRunTaskId: string | null
  lastRunStatus: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateScheduledTaskInput {
  name: string
  prompt: string
  schedule: string
  actionType?: ScheduledTaskActionType
  provider?: string
  enabled?: boolean
  attachedSkills?: string[] | null
  agentId?: string
  workerProfile?: WorkerProfile | null
  outputSchema?: string | null
  goal?: CronGoalParams | null
  catchupWindowMinutes?: number | null
}

export interface UpdateScheduledTaskInput {
  name?: string
  prompt?: string
  schedule?: string
  actionType?: ScheduledTaskActionType
  provider?: string
  enabled?: boolean
  toolsOverride?: string | null
  skillsOverride?: string | null
  systemPromptOverride?: string | null
  attachedSkills?: string[] | null
  agentId?: string
  workerProfile?: WorkerProfile | null
  outputSchema?: string | null
  goal?: CronGoalParams | null
  catchupWindowMinutes?: number | null
  lastRunAt?: string
  lastRunTaskId?: string
  lastRunStatus?: string
}

interface ScheduledTaskRow {
  id: string
  name: string
  prompt: string
  schedule: string
  action_type: string
  provider: string | null
  enabled: number
  tools_override: string | null
  skills_override: string | null
  system_prompt_override: string | null
  attached_skills: string | null
  agent_id: string
  worker_profile?: string | null
  output_schema?: string | null
  goal_json?: string | null
  catchup_window_minutes?: number | null
  last_slot_at?: string | null
  last_run_at: string | null
  last_run_task_id: string | null
  last_run_status: string | null
  created_at: string
  updated_at: string
}

function parseAttachedSkills(raw: string | null): string[] | null {
  if (raw === null || raw === undefined) return null
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every(v => typeof v === 'string')) {
      return parsed as string[]
    }
  } catch {
    // Fall through — treat as null on malformed data
  }
  return null
}

function serializeAttachedSkills(value: string[] | null | undefined): string | null {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value)) return null
  return JSON.stringify(value.filter(v => typeof v === 'string'))
}

function rowToScheduledTask(row: ScheduledTaskRow): ScheduledTask {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    schedule: row.schedule,
    actionType: (row.action_type === 'injection' ? 'injection' : 'task') as ScheduledTaskActionType,
    provider: row.provider,
    enabled: row.enabled === 1,
    toolsOverride: row.tools_override,
    skillsOverride: row.skills_override,
    systemPromptOverride: row.system_prompt_override,
    attachedSkills: parseAttachedSkills(row.attached_skills),
    agentId: row.agent_id ?? 'main',
    workerProfile: normalizeWorkerProfile(row.worker_profile),
    outputSchema: row.output_schema ?? null,
    goal: parseCronGoal(row.goal_json),
    catchupWindowMinutes: row.catchup_window_minutes ?? null,
    lastSlotAt: row.last_slot_at ?? null,
    lastRunAt: row.last_run_at,
    lastRunTaskId: row.last_run_task_id,
    lastRunStatus: row.last_run_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Initialize the scheduled_tasks table in the database
 */
export function initScheduledTasksTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      provider TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      tools_override TEXT,
      skills_override TEXT,
      system_prompt_override TEXT,
      attached_skills TEXT,
      agent_id TEXT NOT NULL DEFAULT 'main',
      last_run_at TEXT,
      last_run_task_id TEXT,
      last_run_status TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)

  // Additive migration for pre-existing tables (multi-persona cronjob scoping).
  const cols = db.prepare("PRAGMA table_info(scheduled_tasks)").all() as { name: string }[]
  if (!cols.some(c => c.name === 'agent_id')) {
    db.exec(`ALTER TABLE scheduled_tasks ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'main'`)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_agent_id ON scheduled_tasks(agent_id)`)
  }
  addLeanWorkerColumns(db)
  addCatchupColumns(db)
  ensureCatchupOutboxTable(db)
}

/**
 * Additive migration (plan scheduler-catchup, review 2 N1): durable outbox of
 * catch-up report entries. A row is written in the same transaction as the
 * slot claim and deleted once the report is handed to the delivery hook, so a
 * report survives a hard process end. A separate table without foreign keys:
 * an older image never reads or writes it.
 */
export function ensureCatchupOutboxTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_catchup_outbox (
      id TEXT PRIMARY KEY,
      scheduled_task_id TEXT NOT NULL,
      name TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      slot_at TEXT NOT NULL,
      trigger TEXT NOT NULL,
      started_at TEXT,
      task_id TEXT,
      error TEXT,
      older_missed INTEGER NOT NULL DEFAULT 0,
      window_minutes INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}

/** One pending entry of a catch-up report (review 2, N1). */
export interface CatchupOutboxEntry {
  id: string
  scheduledTaskId: string
  name: string
  agentId: string
  /** `missed`: finally missed slot; `run`: catch-up run. */
  kind: 'missed' | 'run'
  /** `claimed`: run claimed, start not confirmed yet; `done`: entry complete. */
  state: 'claimed' | 'done'
  slotAt: string
  trigger: string
  startedAt: string | null
  taskId: string | null
  error: string | null
  olderMissed: number
  windowMinutes: number | null
  /** When the entry was written (column `created_at`); age limit of an undeliverable report (review 3, R1). */
  createdAt: Date | null
}

export type NewCatchupOutboxEntry = Omit<CatchupOutboxEntry, 'id' | 'scheduledTaskId' | 'slotAt' | 'taskId' | 'error' | 'createdAt'>

/** `created_at` is UTC as 'YYYY-MM-DD HH:MM:SS' (format of SQLite `datetime('now')`). */
function parseSqliteUtc(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null
  const d = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Additive migration (plan scheduler-catchup): per-cronjob catch-up window and
 * the accounted-for slot. Both nullable without a value, so an older image
 * that does not know them keeps reading and writing the table unchanged.
 */
export function addCatchupColumns(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(scheduled_tasks)").all() as { name: string }[]
  if (!cols.some(c => c.name === 'catchup_window_minutes')) db.exec('ALTER TABLE scheduled_tasks ADD COLUMN catchup_window_minutes INTEGER DEFAULT NULL')
  if (!cols.some(c => c.name === 'last_slot_at')) db.exec('ALTER TABLE scheduled_tasks ADD COLUMN last_slot_at TEXT DEFAULT NULL')
}

/** Additive migration (plan 2026-10-18-lokale-worker): lean worker profile + output contract per cronjob. */
export function addLeanWorkerColumns(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(scheduled_tasks)").all() as { name: string }[]
  if (!cols.some(c => c.name === 'worker_profile')) db.exec('ALTER TABLE scheduled_tasks ADD COLUMN worker_profile TEXT DEFAULT NULL')
  if (!cols.some(c => c.name === 'output_schema')) db.exec('ALTER TABLE scheduled_tasks ADD COLUMN output_schema TEXT DEFAULT NULL')
  if (!cols.some(c => c.name === 'goal_json')) db.exec('ALTER TABLE scheduled_tasks ADD COLUMN goal_json TEXT DEFAULT NULL')
}

/** Goal parameters of a cronjob, stored as given and validated again at every run. */
export interface CronGoalParams {
  goal_condition: string
  goal_check_id: string
  max_rounds?: number
  goal_deadline_minutes?: number
  goal_budget_usd?: number
  goal_max_context_tokens?: number
  /** S3b: worktree the check runs in (inside the goal worktree area). */
  goal_worktree?: string
}

function parseCronGoal(raw: string | null | undefined): CronGoalParams | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as CronGoalParams) : null
  } catch {
    // Unreadable goal JSON is not "no goal": fireTask refuses the run (fail closed).
    return { goal_condition: '', goal_check_id: '' }
  }
}

/**
 * Scheduled Task Store — CRUD operations for the scheduled_tasks table
 */
export class ScheduledTaskStore {
  constructor(private db: Database) {}

  /**
   * Create a new scheduled task
   */
  create(input: CreateScheduledTaskInput): ScheduledTask {
    const id = randomUUID()
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

    this.db.prepare(`
      INSERT INTO scheduled_tasks (id, name, prompt, schedule, action_type, provider, enabled, attached_skills, agent_id, worker_profile, output_schema, goal_json, catchup_window_minutes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.name,
      input.prompt,
      input.schedule,
      input.actionType ?? 'task',
      input.provider ?? null,
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : 1,
      serializeAttachedSkills(input.attachedSkills ?? null),
      input.agentId ?? 'main',
      input.workerProfile ?? null,
      input.outputSchema ?? null,
      input.goal ? JSON.stringify(input.goal) : null,
      input.catchupWindowMinutes ?? null,
      now,
      now,
    )

    return this.getById(id)!
  }

  /**
   * Get a scheduled task by ID
   */
  getById(id: string): ScheduledTask | null {
    const row = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTaskRow | undefined
    return row ? rowToScheduledTask(row) : null
  }

  /**
   * List all scheduled tasks
   */
  list(): ScheduledTask[] {
    const rows = this.db.prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC').all() as ScheduledTaskRow[]
    return rows.map(rowToScheduledTask)
  }

  /**
   * List only enabled scheduled tasks
   */
  listEnabled(): ScheduledTask[] {
    const rows = this.db.prepare('SELECT * FROM scheduled_tasks WHERE enabled = 1 ORDER BY created_at DESC').all() as ScheduledTaskRow[]
    return rows.map(rowToScheduledTask)
  }

  /**
   * Update a scheduled task
   */
  update(id: string, input: UpdateScheduledTaskInput): ScheduledTask | null {
    const setClauses: string[] = []
    const params: unknown[] = []

    if (input.name !== undefined) {
      setClauses.push('name = ?')
      params.push(input.name)
    }
    if (input.prompt !== undefined) {
      setClauses.push('prompt = ?')
      params.push(input.prompt)
    }
    if (input.schedule !== undefined) {
      // A changed expression: its slots before now were never due, so they
      // must not count as missed — on whatever path the job becomes active
      // again (edit + re-enable in one PUT, edit while paused). SET reads the
      // old row, so `schedule` here is the previous expression (review 1, PUT
      // schedule edit). Set to the edit time unconditionally, also backwards:
      // a slot claimed under the old expression means nothing for the new
      // one, and keeping a later claim after a clock step back would swallow
      // a due slot of the new expression (review 2, N2).
      const editedAt = new Date().toISOString()
      setClauses.push('last_slot_at = CASE WHEN schedule <> ? THEN ? ELSE last_slot_at END')
      params.push(input.schedule, editedAt)
      setClauses.push('schedule = ?')
      params.push(input.schedule)
    }
    if (input.actionType !== undefined) {
      setClauses.push('action_type = ?')
      params.push(input.actionType)
    }
    if (input.provider !== undefined) {
      setClauses.push('provider = ?')
      params.push(input.provider)
    }
    if (input.enabled !== undefined) {
      setClauses.push('enabled = ?')
      params.push(input.enabled ? 1 : 0)
    }
    if (input.toolsOverride !== undefined) {
      setClauses.push('tools_override = ?')
      params.push(input.toolsOverride)
    }
    if (input.skillsOverride !== undefined) {
      setClauses.push('skills_override = ?')
      params.push(input.skillsOverride)
    }
    if (input.systemPromptOverride !== undefined) {
      setClauses.push('system_prompt_override = ?')
      params.push(input.systemPromptOverride)
    }
    if (input.attachedSkills !== undefined) {
      setClauses.push('attached_skills = ?')
      params.push(serializeAttachedSkills(input.attachedSkills))
    }
    if (input.agentId !== undefined) {
      setClauses.push('agent_id = ?')
      params.push(input.agentId)
    }
    if (input.workerProfile !== undefined) {
      setClauses.push('worker_profile = ?')
      params.push(input.workerProfile)
    }
    if (input.outputSchema !== undefined) {
      setClauses.push('output_schema = ?')
      params.push(input.outputSchema)
    }
    if (input.goal !== undefined) {
      setClauses.push('goal_json = ?')
      params.push(input.goal ? JSON.stringify(input.goal) : null)
    }
    if (input.catchupWindowMinutes !== undefined) {
      setClauses.push('catchup_window_minutes = ?')
      params.push(input.catchupWindowMinutes)
    }
    if (input.lastRunAt !== undefined) {
      setClauses.push('last_run_at = ?')
      params.push(input.lastRunAt)
    }
    if (input.lastRunTaskId !== undefined) {
      setClauses.push('last_run_task_id = ?')
      params.push(input.lastRunTaskId)
    }
    if (input.lastRunStatus !== undefined) {
      setClauses.push('last_run_status = ?')
      params.push(input.lastRunStatus)
    }

    if (setClauses.length === 0) return this.getById(id)

    // Always update updated_at
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
    setClauses.push('updated_at = ?')
    params.push(now)

    params.push(id)
    const result = this.db.prepare(`UPDATE scheduled_tasks SET ${setClauses.join(', ')} WHERE id = ?`).run(...params)

    if (result.changes === 0) return null
    return this.getById(id)
  }

  /**
   * Claim a slot for exactly one run (compare-and-set). Succeeds only while
   * no equal or later slot is recorded; the write is durable before the run
   * starts. `slotIso` must be `Date#toISOString()` output so string order is
   * time order. Does not touch `updated_at` (bookkeeping, not an edit).
   */
  claimSlot(id: string, slotIso: string): boolean {
    const result = this.db.prepare(
      'UPDATE scheduled_tasks SET last_slot_at = ? WHERE id = ? AND (last_slot_at IS NULL OR last_slot_at < ?)',
    ).run(slotIso, id, slotIso)
    return result.changes > 0
  }

  /**
   * Claim a slot and record its report entry in one transaction (review 2,
   * N1). Returns the outbox id, or null when the claim was rejected.
   */
  claimSlotWithOutbox(id: string, slotIso: string, entry: NewCatchupOutboxEntry): string | null {
    const outboxId = randomUUID()
    const tx = this.db.transaction((): string | null => {
      if (!this.claimSlot(id, slotIso)) return null
      this.db.prepare(
        `INSERT INTO cron_catchup_outbox
           (id, scheduled_task_id, name, agent_id, kind, state, slot_at, trigger, started_at, older_missed, window_minutes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(outboxId, id, entry.name, entry.agentId, entry.kind, entry.state, slotIso, entry.trigger,
        entry.startedAt, entry.olderMissed, entry.windowMinutes,
        // Same clock as the age check of an undelivered report (review 3, R1); same format as datetime('now').
        new Date().toISOString().replace('T', ' ').slice(0, 19))
      return outboxId
    })
    return tx()
  }

  /** Note the task id of a claimed catch-up run as soon as its task row exists. */
  setOutboxTaskId(outboxId: string, taskId: string): void {
    this.db.prepare('UPDATE cron_catchup_outbox SET task_id = ? WHERE id = ?').run(taskId, outboxId)
  }

  /** The start of a claimed catch-up run returned: the entry is complete. */
  completeOutbox(outboxId: string, taskId: string | null, error: string | null): void {
    this.db.prepare("UPDATE cron_catchup_outbox SET state = 'done', task_id = ?, error = ? WHERE id = ?")
      .run(taskId, error, outboxId)
  }

  /** All report entries not delivered yet, oldest slot first. */
  listOutbox(): CatchupOutboxEntry[] {
    const rows = this.db.prepare('SELECT * FROM cron_catchup_outbox ORDER BY slot_at, created_at').all() as Record<string, unknown>[]
    return rows.map(r => ({
      id: r.id as string,
      scheduledTaskId: r.scheduled_task_id as string,
      name: r.name as string,
      agentId: r.agent_id as string,
      kind: r.kind === 'missed' ? 'missed' : 'run',
      state: r.state === 'done' ? 'done' : 'claimed',
      slotAt: r.slot_at as string,
      trigger: r.trigger as string,
      startedAt: (r.started_at as string | null) ?? null,
      taskId: (r.task_id as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      olderMissed: Number(r.older_missed ?? 0),
      windowMinutes: r.window_minutes === null || r.window_minutes === undefined ? null : Number(r.window_minutes),
      createdAt: parseSqliteUtc(r.created_at),
    }))
  }

  /** The report with these entries was delivered (feed item written) or dropped with an error log. */
  deleteOutbox(ids: string[]): void {
    if (ids.length === 0) return
    const del = this.db.prepare('DELETE FROM cron_catchup_outbox WHERE id = ?')
    this.db.transaction(() => { for (const id of ids) del.run(id) })()
  }

  /** Move the accounted-for instant forward (never backwards). */
  advanceSlot(id: string, iso: string): void {
    this.claimSlot(id, iso)
  }

  /**
   * Delete a scheduled task
   */
  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id)
    return result.changes > 0
  }
}
