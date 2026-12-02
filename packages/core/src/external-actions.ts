import { redactKnown } from './secret-boundary.js'
import { hasTokenLikeRun } from './task-budget.js'

// Built-in actions with a direct effect are listed with their target. Shell is
// classified heuristically (see SHELL_EFFECTS), MCP tools are counted as
// "effects unknown"; other executors are not inventoried (best effort).
const ACTION_TARGETS: Readonly<Record<string, readonly string[]>> = {
  email_send: ['to', 'subject', 'reply_to_uid'],
  email_move: ['uids', 'folder'], email_delete: ['uids'],
  send_file_to_user: ['filename', 'path'], publish_board: ['key', 'title'],
  create_task: ['name'], resume_task: ['task_id'], steer_task: ['task_id'],
  cancel_task: ['task_id'], create_cronjob: ['name'], edit_cronjob: ['name', 'id'],
  remove_cronjob: ['id'], create_reminder: ['name'], send_voice_message: [],
  fork_strand: ['title'], canvas_write: ['key', 'title'],
}
const REPEATABLE_TOOLS = new Set([
  'write_file', 'edit_file', 'web_search', 'web_fetch', 'email_read',
  'email_mark_read', 'email_mark_unread', 'email_download_attachment',
  'transcribe_audio', 'generate', 'ask_agent', 'ask_user', 'ask_connector',
])
export const ACTION_TARGET_MAX = 64
export const ACTION_LINE_MAX = 150
export const DIGEST_ACTION_LIMIT = 60
export const RECOVERY_ACTION_LIMIT = 20

export type ExternalActionKind = 'effect' | 'repeatable' | 'unclassified'

// Shell is classified conservatively by command text: a match does not prove
// an effect happened, it only keeps the call in the inventory as "check the
// external state before repeating". Unmatched shell calls are not listed, so
// the inventory stays best effort for arbitrary commands.
const SEGMENT_START = String.raw`(?:^|[;&|(\x60\n]|\$\()\s*(?:(?:sudo|nohup|exec|time|env(?:\s+\w+=\S*)*|timeout\s+\S+)\s+)*`
const SHELL_EFFECTS: ReadonlyArray<readonly [string, RegExp]> = [
  ['git push', /\bgit\b[^;|\n]*?\s(?:push|send-email)\b/],
  ['http write', /\bcurl\b[^;|\n]*?\s(?:-X\s*|--request[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b/i],
  ['http write', /\bcurl\b[^;|\n]*?\s(?:-[dFT]|--data(?:-[a-z]+)?|--form(?:-string)?|--upload-file|--json)(?![\w-])/],
  // gh api defaults to GET, but switches to POST as soon as a field or body is passed.
  ['http write', /\bgh\s+api\b[^;|\n]*?\s(?:-X\s*|--method[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b/i],
  ['http write', /\bgh\s+api\b[^;|\n]*?\s(?:-[fF]|--field|--raw-field|--input)(?![\w-])/],
  ['http write', /\bwget\b[^;|\n]*?\s--(?:post-data|post-file|method|body-data|body-file)\b/],
  ['http write', /\b(?:Invoke-RestMethod|Invoke-WebRequest)\b[^;|\n]*-Method\s+(?:Post|Put|Patch|Delete)\b/i],
  ['remote shell', new RegExp(SEGMENT_START + String.raw`(?:ssh|mosh)\s`)],
  ['remote copy', new RegExp(SEGMENT_START + String.raw`(?:scp|sftp)\s`)],
  ['remote copy', /\brsync\b[^;|\n]*?\s['"]?(?:[\w.-]+@)?[\w.-]+:(?!\/\/)/],
  ['publish', /\b(?:npm|pnpm|yarn)\s+publish\b|\bdocker\s+push\b|\bgh\s+(?:pr|issue|release|repo)\s+(?:create|merge|close|comment|edit|delete)\b/],
  ['mail', new RegExp(SEGMENT_START + String.raw`(?:sendmail|mailx?|mutt|msmtp|swaks)\s`)],
]

/** Effect kinds a shell command text suggests, in table order, without duplicates. */
export function shellEffectKinds(command: string): string[] {
  const kinds: string[] = []
  for (const [kind, pattern] of SHELL_EFFECTS) {
    if (!kinds.includes(kind) && pattern.test(command)) kinds.push(kind)
  }
  return kinds
}

function commandOf(args: unknown): string {
  const command = typeof args === 'object' && args !== null ? (args as { command?: unknown }).command : undefined
  return typeof command === 'string' ? command : ''
}

/**
 * How a tool call counts for the external-action inventory:
 * `effect` = listed one by one with its target and outcome; `repeatable` =
 * counted (safe to redo, e.g. write_file); `unclassified` = an executor whose
 * effects are unknown (MCP tools) and counted with a "check state" hint;
 * `null` = not an external action.
 */
export function externalActionKind(name: string, args?: unknown): ExternalActionKind | null {
  if (name === 'shell') return shellEffectKinds(commandOf(args)).length ? 'effect' : null
  if (Object.hasOwn(ACTION_TARGETS, name)) return 'effect'
  if (REPEATABLE_TOOLS.has(name)) return 'repeatable'
  if (name.startsWith('mcp_')) return 'unclassified'
  return null
}

export function isRepeatableAction(name: string): boolean {
  return REPEATABLE_TOOLS.has(name)
}

export function isExternalAction(name: string, args?: unknown): boolean {
  return externalActionKind(name, args) !== null
}

/**
 * Outcome text for one recorded effect. Reads `details.status` of the tool
 * result, so an email held for approval is never reported as completed: the
 * mail tool answers `ok()` with status `pending` and sends it later on its
 * own, so the task must not send it again.
 */
export function externalActionOutcome(name: string, result: unknown, isError: boolean): string {
  if (result === undefined || result === null) return 'outcome unknown, check state'
  const details = typeof result === 'object' ? (result as { details?: unknown }).details : undefined
  const d = typeof details === 'object' && details !== null ? details as { status?: unknown; outcome?: unknown; notRecorded?: unknown } : {}
  if (d.status === 'pending') return 'pending approval, do not resend'
  if (d.status === 'blocked') return 'blocked, not sent'
  // notRecorded: a newer attempt owns the send log entry; only the log tells.
  if (d.status === 'sending' || d.outcome === 'unknown' || d.notRecorded === true) return 'outcome unknown, check send log'
  if (name === 'shell') return isError ? 'failed, may have partly run' : 'ran, check state before repeating'
  // Fail closed for mail: only the explicit success status of email_send counts
  // as sent. A missing or unknown status (e.g. an unparseable stored result)
  // must never let a recovery assume the mail went out or resend it blindly.
  if (name === 'email_send') {
    if (d.status === 'sent') return 'completed'
    if (d.status === 'failed') return 'failed'
    return isError ? 'failed, check send log' : 'outcome unknown, check send log'
  }
  return isError ? 'failed' : 'completed'
}

/** Parse a stored `tool_calls.output` (JSON of the tool result) for {@link externalActionOutcome}. */
export function parseStoredResult(output: string | null | undefined): unknown {
  if (!output) return {}
  try { return JSON.parse(output) as unknown } catch { return {} }
}

function safeValue(raw: string): string {
  const text = redactKnown(raw).replace(/[\r\n\t]/g, ' ').trim()
  if (/\b(?:password|passwort|pwd|pass|secret|token|api[_-]?key|bearer|authorization)\b/i.test(text)) return '[redacted]'
  // Keep ordinary addresses, but suppress obvious opaque numeric local parts.
  if (/^[^@\s]+@[^@\s]+$/.test(text)) {
    const local = text.split('@')[0]
    if (hasTokenLikeRun(local) && /\d{6,}/.test(local)) return '[redacted]'
    return text.slice(0, ACTION_TARGET_MAX)
  }
  // Dotted and dated filenames are not opaque tokens.
  if (hasTokenLikeRun(text) && !/[@.-]/.test(text)) return '[redacted]'
  return text.slice(0, ACTION_TARGET_MAX)
}

/** All recorded target fields (not only the first), so two mails to one address stay distinct. */
function labelParts(name: string, args: unknown): Array<[string, string]> {
  const values = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  if (name === 'shell') {
    const command = commandOf(args)
    const kinds = shellEffectKinds(command)
    if (!kinds.length) return []
    const cmd = safeValue(command)
    return [['effect', kinds.join(', ')], ...(cmd ? [['cmd', cmd] as [string, string]] : [])]
  }
  const fields = ACTION_TARGETS[name]
  if (!fields) return []
  const parts: Array<[string, string]> = []
  for (const field of fields) {
    const raw = values[field]
    if (raw === undefined || raw === null) continue
    let text: string
    if (field === 'to' && Array.isArray(raw)) {
      text = raw.slice(0, 2).map(v => safeValue(String(v))).join(', ') + (raw.length > 2 ? `, +${raw.length - 2}` : '')
    } else {
      text = safeValue(Array.isArray(raw) ? raw.slice(0, 2).map(String).join(', ') + (raw.length > 2 ? `, +${raw.length - 2}` : '') : String(raw))
    }
    if (text) parts.push([field, text])
  }
  return parts
}

export function externalActionLabel(name: string, args: unknown): string {
  return labelParts(name, args).map(([field, value]) => ` ${field}=${JSON.stringify(value)}`).join('')
}

export function externalActionLine(name: string, args: unknown, outcome: string): string {
  const suffix = `: ${outcome}`
  let line = `[action] ${name}`
  for (const [field, full] of labelParts(name, args)) {
    // Re-encode the truncated data so the quotation never becomes unbalanced.
    const budget = ACTION_LINE_MAX - suffix.length - line.length - field.length - 2
    let value = full
    while (value.length && JSON.stringify(value).length > budget) value = value.slice(0, -1)
    if (!value) break
    line += ` ${field}=${JSON.stringify(value)}`
    if (value !== full) break
  }
  return line + suffix
}

/**
 * Count line for actions cut by DIGEST_ACTION_LIMIT or RECOVERY_ACTION_LIMIT: they are not silently
 * lost, the reader still learns how many there were and of which tools.
 */
export function omittedActionsLine(omitted: readonly string[]): string {
  const byTool = new Map<string, number>()
  for (const line of omitted) {
    const name = /^\[action\] (\S+)/.exec(line)?.[1] ?? 'unknown'
    byTool.set(name, (byTool.get(name) ?? 0) + 1)
  }
  return `(${omitted.length} older external actions not listed: ${[...byTool].map(([name, count]) => `${name} ×${count}`).join(', ')}; check the external state before repeating any of them)`
}
