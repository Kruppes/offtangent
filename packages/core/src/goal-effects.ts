/**
 * Goal mode §9: effect journal before every continuation.
 *
 * Builds, from `tool_calls` (ordered `timestamp, id`), the list of effect
 * calls of the current round with a result class:
 * - `done`             tool result ok and not pending
 * - `pending_approval` e.g. mail `details.status=pending` / send log pending|approved
 * - `blocked`          refused / rejected / definitely not executed
 * - `unknown`          no stored result, error after start, shell heuristic
 *                      with an external effect, MCP, restart mid-call
 *
 * Mail is reconciled with the send log (`details.logId`). Any `unknown`
 * entry stops the automation: the runner pauses with `effect_uncertain` and
 * only a user decision resumes it. The continuation never asks to repeat an
 * unconfirmed effect.
 */
import type { Database } from './database.js'
import { externalActionKind, externalActionLine, parseStoredResult } from './external-actions.js'
import { getEmailSendLogEntry } from './email-send-log.js'

export type GoalEffectClass = 'done' | 'pending_approval' | 'blocked' | 'unknown'

export interface GoalEffectEntry {
  tool: string
  /** `[action] <tool> …: <outcome>` line (targets redacted, capped). */
  line: string
  class: GoalEffectClass
  /** `recorded` from tool args/results, `inferred` from shell heuristic or MCP. */
  provenance: 'recorded' | 'inferred'
}

/** Max entries kept in the journal (older ones become a count). */
export const GOAL_EFFECT_JOURNAL_MAX = 40

interface Row { name: string; input: string | null; output: string | null; status: string }

/**
 * Tools that are "repeatable" for the interactive inventory but deliver to
 * the user internally (review3 B1 audit): `generate` calls
 * `send_file_to_user` inside its own execute, so no hook sees that call.
 * For goal tasks they are effects (journaled at start, listed per round).
 */
const GOAL_INTERNAL_EFFECT_TOOLS = new Set(['generate'])

/**
 * Review4 rest: tools explicitly known to have no external effect (read-only
 * lookups, local reads, wrappers whose nested calls are journaled on their
 * own). Only these — plus the `repeatable` tools of {@link externalActionKind}
 * and `shell` (classified by its command heuristic) — stay out of the goal
 * journal. Every other tool name counts as `unclassified` for goal tasks.
 */
export const GOAL_NO_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'list_files', 'read_chat_history', 'recall_message', 'search_memories', 'list_agent_skills',
  'email_list', 'email_folders', 'list_tasks', 'get_task', 'list_cronjobs', 'get_cronjob', 'calendar_events',
  'gmail_search', 'gmail_read_thread', 'gmail_list_attachments', 'gmail_read_attachment', 'provider_quota',
  'interview_list', 'interview_result', 'interview_transcript', 'eco_context',
  // Wrapper: each nested call is journaled under its own name (`<id>/cm-<n>`).
  'codemode',
])

/**
 * Effect kind for goal mode: {@link externalActionKind} plus internal
 * deliveries, fail closed (review4 rest): a tool that is neither classified
 * there nor listed in {@link GOAL_NO_EFFECT_TOOLS} is `unclassified`, so a
 * new or dynamically registered tool never runs without a journal row.
 * Goal-only; the non-goal inventory keeps using {@link externalActionKind}.
 */
export function goalEffectKind(name: string, args: unknown): ReturnType<typeof externalActionKind> {
  if (GOAL_INTERNAL_EFFECT_TOOLS.has(name)) return 'effect'
  const kind = externalActionKind(name, args)
  if (kind !== null || name === 'shell' || GOAL_NO_EFFECT_TOOLS.has(name)) return kind
  return 'unclassified'
}

function parseArgs(input: string | null): unknown {
  if (!input) return {}
  try { return JSON.parse(input) as unknown } catch { return {} }
}

type ResultDetails = { status?: unknown; logId?: unknown; error?: unknown; outcome?: unknown; notRecorded?: unknown }

function detailsOf(result: unknown): ResultDetails {
  const d = typeof result === 'object' && result !== null ? (result as { details?: unknown }).details : undefined
  return typeof d === 'object' && d !== null ? d as ResultDetails : {}
}

function mailClass(db: Database, result: unknown): GoalEffectClass {
  const d = detailsOf(result)
  let status: unknown = d.status
  // Email H4: an SMTP handover without answer is closed as status 'failed'
  // with outcome 'unknown' (the mail may be out); a result that was not
  // recorded (notRecorded) belongs to an entry a newer attempt owns, or the
  // recovery sweep had already closed this same attempt as outcome unknown.
  // Neither is "not sent".
  let doubt = d.outcome === 'unknown' || d.notRecorded === true
  if (typeof d.logId === 'string' && d.logId) {
    try {
      const entry = getEmailSendLogEntry(db, d.logId)
      // The send log is the authority: it knows later approvals/sends and
      // whether an earlier doubt was settled (sent clears send_outcome).
      if (entry) {
        status = entry.status
        doubt = entry.sendOutcome === 'unknown'
      }
    } catch {
      return 'unknown'
    }
  }
  if (doubt && status !== 'sent') return 'unknown'
  switch (status) {
    case 'sent': return 'done'
    case 'pending':
    case 'approved': return 'pending_approval'
    case 'blocked':
    case 'rejected':
    case 'failed': return 'blocked'
    default: return 'unknown'
  }
}

/** Classifies one stored tool call; `null` = not an effect call (not listed). */
export function classifyEffectCall(db: Database, row: Row): GoalEffectEntry | null {
  const args = parseArgs(row.input)
  const kind = goalEffectKind(row.name, args)
  if (kind === null || kind === 'repeatable') return null
  const isError = row.status === 'error'
  const hasResult = typeof row.output === 'string' && row.output.length > 0
  const result = hasResult ? parseStoredResult(row.output) : null
  let cls: GoalEffectClass
  let provenance: GoalEffectEntry['provenance'] = 'recorded'
  if (kind === 'unclassified') {
    cls = 'unknown'
    provenance = 'inferred'
  } else if (row.name === 'shell') {
    // The heuristic cannot prove what happened remotely.
    cls = 'unknown'
    provenance = 'inferred'
  } else if (row.name === 'email_send') {
    cls = hasResult || isError ? mailClass(db, result) : 'unknown'
  } else if (!hasResult) {
    cls = 'unknown'
  } else if (GOAL_INTERNAL_EFFECT_TOOLS.has(row.name) && detailsOf(result).error === true) {
    // Failed after some images may already have been delivered.
    cls = 'unknown'
  } else {
    const st = detailsOf(result).status
    if (st === 'pending') cls = 'pending_approval'
    else if (st === 'blocked' || st === 'rejected') cls = 'blocked'
    else cls = isError ? 'unknown' : 'done'
  }
  const outcome = cls === 'done' ? 'completed'
    : cls === 'pending_approval' ? 'pending approval, do not repeat'
      : cls === 'blocked' ? 'blocked/not executed'
        : 'outcome unknown'
  return { tool: row.name, line: externalActionLine(row.name, args, outcome), class: cls, provenance }
}

/**
 * Effect journal of the given sessions (and their direct children) since
 * `sinceIso` (inclusive). Throws on a DB error — the caller treats that as
 * `unknown` (fail closed).
 */
export function buildGoalEffectJournal(db: Database, sessionIds: Iterable<string>, sinceIso: string | null): GoalEffectEntry[] {
  const ids = [...new Set([...sessionIds].filter((id) => typeof id === 'string' && id.length > 0))]
  if (ids.length === 0) return []
  const marks = ids.map(() => '?').join(', ')
  // tool_calls.timestamp is SQLite `datetime('now')` (UTC, "YYYY-MM-DD HH:MM:SS").
  const since = sinceIso ? sinceIso.replace('T', ' ').replace(/\.\d+Z?$|Z$/, '') : '0000-00-00 00:00:00'
  const rows = db.prepare(
    `SELECT tool_name AS name, input, output, status FROM tool_calls
      WHERE (session_id IN (${marks}) OR session_id IN (SELECT id FROM sessions WHERE parent_session_id IN (${marks})))
        AND timestamp >= ?
      ORDER BY timestamp, id`,
  ).all(...ids, ...ids, since) as Row[]
  const out: GoalEffectEntry[] = []
  for (const row of rows) {
    if (row.name === 'codemode') {
      out.push(...codemodeEffects(row))
      continue
    }
    const e = classifyEffectCall(db, row)
    if (e) out.push(e)
  }
  return out
}

/**
 * Review3 B1: the effect calls a codemode script issued. They never get own
 * tool_calls rows; the codemode result carries their log
 * (`details.codemode.calls`). The nested results are not stored, so every
 * nested effect call is `unknown` (§9: codemode = "Wirkung unbekannt").
 * Missing or incomplete log → one `unknown` entry (fail closed).
 */
export function codemodeEffects(row: Row): GoalEffectEntry[] {
  const result = row.output ? parseStoredResult(row.output) : null
  const details = typeof result === 'object' && result !== null ? (result as { details?: unknown }).details : undefined
  const cm = typeof details === 'object' && details !== null ? (details as { codemode?: unknown }).codemode : undefined
  const calls = typeof cm === 'object' && cm !== null ? (cm as { calls?: unknown }).calls : undefined
  const unknownLine = (why: string): GoalEffectEntry => ({
    tool: 'codemode', line: `[action] codemode: ${why}, outcome unknown`.slice(0, 150), class: 'unknown', provenance: 'inferred',
  })
  if (!Array.isArray(calls)) return [unknownLine('no call log')]
  const out: GoalEffectEntry[] = []
  for (const c of calls as Array<{ name?: unknown; args?: unknown }>) {
    const name = typeof c?.name === 'string' ? c.name : ''
    if (!name) { out.push(unknownLine('unreadable call log entry')); continue }
    let args: unknown = {}
    let parsed = true
    if (typeof c.args === 'string') {
      try { args = JSON.parse(c.args) as unknown } catch { parsed = false }
    }
    // A cut/unreadable shell command cannot be cleared by the heuristic.
    const kind = !parsed && name === 'shell' ? 'effect' : goalEffectKind(name, args)
    if (kind === null || kind === 'repeatable') continue
    out.push({ tool: name, line: externalActionLine(name, args, 'via codemode, outcome unknown'), class: 'unknown', provenance: 'inferred' })
  }
  if ((cm as { complete?: unknown }).complete === false) out.push(unknownLine('further calls not logged'))
  return out
}

/** Caps the journal; unknown entries are kept first so the pause card names them. */
export function capJournal(entries: GoalEffectEntry[]): { entries: GoalEffectEntry[]; omitted: number } {
  if (entries.length <= GOAL_EFFECT_JOURNAL_MAX) return { entries, omitted: 0 }
  const unknown = entries.filter((e) => e.class === 'unknown')
  const rest = entries.filter((e) => e.class !== 'unknown')
  const kept = [...unknown, ...rest].slice(0, GOAL_EFFECT_JOURNAL_MAX)
  return { entries: kept, omitted: entries.length - kept.length }
}

/** Text block for the continuation / resume: confirmed effects are named as "do not repeat". */
export function effectJournalText(entries: readonly GoalEffectEntry[], opts: { afterUserDecision?: boolean } = {}): string {
  if (entries.length === 0) return ''
  const { entries: kept, omitted } = capJournal([...entries])
  const lines = ['<goal_effects>', 'External effects recorded in the previous round. Do NOT repeat any of them:']
  for (const e of kept) lines.push(`${e.line} [${e.class}]`)
  if (omitted > 0) lines.push(`(${omitted} more effects not listed; check the external state before repeating anything)`)
  if (kept.some((e) => e.class === 'unknown')) {
    lines.push(opts.afterUserDecision
      ? 'Entries marked [unknown] are unconfirmed. Do not repeat them unless the user explicitly asked for it in the answer above; verify the external state first.'
      : 'Entries marked [unknown] are unconfirmed: never repeat them; verify the external state first.')
  }
  lines.push('</goal_effects>')
  return lines.join('\n')
}

/** Short reason for the pause card (lines of the unknown entries only). */
export function effectUncertainReason(entries: readonly GoalEffectEntry[]): string {
  const unknown = entries.filter((e) => e.class === 'unknown')
  const shown = unknown.slice(0, 10).map((e) => e.line)
  const more = unknown.length > shown.length ? `\n(+${unknown.length - shown.length} more)` : ''
  return `effect outcome unknown — confirm before the goal continues (answer to resume; nothing is repeated automatically):\n${shown.join('\n')}${more}`
}

// ── In-flight effect calls (review M2) ─────────────────────────────────────

/**
 * Journals an effect call of a goal task at tool START. Only calls that can
 * have an external effect are kept (read-only / repeatable tools are not).
 * Best effort for the caller: a DB error must not fail the tool call.
 */
export function noteGoalCallStarted(db: Database, taskId: string, toolCallId: string, toolName: string, args: unknown): void {
  const kind = goalEffectKind(toolName, args)
  if (kind === null || kind === 'repeatable') return
  let input: string
  try { input = JSON.stringify(args ?? {}) } catch { input = '{}' }
  db.prepare('INSERT OR REPLACE INTO goal_inflight_calls (task_id, tool_call_id, tool_name, input, started_at) VALUES (?, ?, ?, ?, ?)')
    .run(taskId, toolCallId, toolName, input, new Date().toISOString())
}

/** Clears the in-flight row once the call's tool_calls row is written. */
export function noteGoalCallEnded(db: Database, taskId: string, toolCallId: string): void {
  // Review3 B1: the nested calls of a codemode call (`<id>/cm-<n>`) end with it;
  // its tool_calls row carries their log (see codemodeEffects).
  const nested = `${toolCallId}/cm-`
  db.prepare('DELETE FROM goal_inflight_calls WHERE task_id = ? AND (tool_call_id = ? OR substr(tool_call_id, 1, ?) = ?)')
    .run(taskId, toolCallId, nested.length, nested)
}

export interface GoalInflightCall { toolCallId: string; toolName: string; input: string | null; startedAt: string }

export function listGoalInflightCalls(db: Database, taskId: string): GoalInflightCall[] {
  return db.prepare(
    'SELECT tool_call_id AS toolCallId, tool_name AS toolName, input, started_at AS startedAt FROM goal_inflight_calls WHERE task_id = ? ORDER BY started_at, tool_call_id',
  ).all(taskId) as GoalInflightCall[]
}

/** Effect calls in flight when the process died: always `unknown` (fail closed). */
export function inflightGoalEffects(db: Database, taskId: string): GoalEffectEntry[] {
  return listGoalInflightCalls(db, taskId).map((c) => ({
    tool: c.toolName,
    line: externalActionLine(c.toolName, parseArgs(c.input), 'in flight at restart, outcome unknown'),
    class: 'unknown' as const,
    provenance: 'recorded' as const,
  }))
}

export function clearGoalInflightCalls(db: Database, taskId: string): void {
  db.prepare('DELETE FROM goal_inflight_calls WHERE task_id = ?').run(taskId)
}
