import { randomUUID } from 'node:crypto'
import type { Database } from './database.js'

/**
 * Audit trail of every send attempt the agent makes — including allowlist hits.
 * Stores the full message so a pending entry can be sent later by the backend
 * without involving the agent again.
 */

/**
 * `sending` is written BEFORE the SMTP handover: a crash or timeout between
 * handover and log write would otherwise leave no trace, and the agent would
 * send the same mail a second time (duplicate-send hotfix, 2026-09-26).
 */
export type EmailSendLogStatus = 'sent' | 'sending' | 'pending' | 'approved' | 'rejected' | 'blocked' | 'failed'

export const EMAIL_SEND_LOG_STATUSES: EmailSendLogStatus[] = [
  'sent',
  'sending',
  'pending',
  'approved',
  'rejected',
  'blocked',
  'failed',
]

/**
 * What is known about delivery beyond `status` (H4). `unknown`: the process
 * died or SMTP broke off after the handover, so the mail may already be out
 * and a retry needs explicit confirmation. `found_in_sent`: such a mail was
 * later found in the Sent folder by its Message-ID and settled as sent without
 * a second send. NULL: the status says it all (old rows, normal sends).
 */
export type EmailSendOutcome = 'unknown' | 'found_in_sent'

export interface EmailSendLogAttachment {
  filename: string
  /** Live workspace file. Only on entries that were never frozen (direct sends, legacy holds). */
  path?: string
  size: number
  contentType?: string
  /** SHA-256 (hex) of the frozen copy; the send refuses a copy that no longer matches. */
  sha256?: string
  /** `<batch>/<index>` below the approval attachment dir. */
  frozenPath?: string
  /** Workspace path the copy was taken from, for display only. */
  sourcePath?: string
}

/** The editable part of a held mail, as stored per revision in the edit audit. */
export interface EmailSendLogContent {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyText: string
  bodyHtml: string | null
  attachments: EmailSendLogAttachment[]
}

export interface EmailSendLogEdit {
  id: string
  logId: string
  revision: number
  editedBy: string
  editedAt: string
  before: EmailSendLogContent
  after: EmailSendLogContent
}

export interface EmailSendLogEntry {
  id: string
  accountId: string
  accountName: string
  status: EmailSendLogStatus
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyText: string
  bodyHtml: string | null
  attachments: EmailSendLogAttachment[]
  inReplyTo: string | null
  references: string[]
  reason: string | null
  errorMessage: string | null
  messageId: string | null
  sessionId: string | null
  decidedBy: string | null
  decidedAt: string | null
  sentAt: string | null
  /** Number of human edits while the mail was held; 0 = as the agent wrote it. */
  revision: number
  /** See {@link EmailSendOutcome}. */
  sendOutcome: EmailSendOutcome | null
  /**
   * Message-ID chosen and stored BEFORE the SMTP handover, so an interrupted
   * send can be looked up in the Sent folder. `messageId` stays the id the
   * server confirmed.
   */
  outgoingMessageId: string | null
  /**
   * Opaque reference of the send attempt that owns the row (H4); null before
   * the first attempt of this build. A confirmed resend of an "unknown" entry
   * must name exactly this value (`expectedAttemptId`), so a confirmation the
   * user gave for one attempt never covers a newer one.
   */
  sendAttemptId: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateEmailSendLogInput {
  accountId: string
  accountName: string
  status: EmailSendLogStatus
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  bodyHtml?: string | null
  attachments?: EmailSendLogAttachment[]
  inReplyTo?: string | null
  references?: string[]
  reason?: string | null
  errorMessage?: string | null
  messageId?: string | null
  sessionId?: string | null
  sentAt?: string | null
  outgoingMessageId?: string | null
  /** Owner token of the send attempt that writes this row (H4, internal). */
  sendAttemptId?: string | null
}

export interface UpdateEmailSendLogInput {
  status?: EmailSendLogStatus
  reason?: string | null
  errorMessage?: string | null
  messageId?: string | null
  decidedBy?: string | null
  decidedAt?: string | null
  sentAt?: string | null
  sendOutcome?: EmailSendOutcome | null
  outgoingMessageId?: string | null
}

/**
 * Conditions for `updateEmailSendLogEntry` (H4): an attempt only writes its own
 * result. `attemptId` matches the owner token stored when the attempt started;
 * `fromStatus` additionally limits the update to rows still in one of these
 * states. A non-matching row is left alone and returned as it is.
 */
export interface UpdateEmailSendLogConditions {
  attemptId?: string
  fromStatus?: EmailSendLogStatus[]
}

export interface ListEmailSendLogOptions {
  accountId?: string
  status?: EmailSendLogStatus | EmailSendLogStatus[]
  recipient?: string
  search?: string
  dateFrom?: string
  dateTo?: string
  limit?: number
  offset?: number
}

interface EmailSendLogRow {
  id: string
  account_id: string
  account_name: string
  status: string
  recipients_to: string
  recipients_cc: string
  recipients_bcc: string
  subject: string
  body_text: string
  body_html: string | null
  attachments: string
  in_reply_to: string | null
  references_header: string
  reason: string | null
  error_message: string | null
  message_id: string | null
  session_id: string | null
  decided_by: string | null
  decided_at: string | null
  sent_at: string | null
  created_at: string
  updated_at: string
  revision?: number | null
  send_outcome?: string | null
  outgoing_message_id?: string | null
  send_attempt_id?: string | null
}

/**
 * How long a `sending` entry may stay that way before it counts as an
 * interrupted attempt. A real SMTP handover takes seconds; 15 minutes is far
 * beyond that and still short enough to be useful right after a restart.
 */
export const EMAIL_SENDING_STALE_MS = 15 * 60 * 1000

/** Reason written on a stale `sending` entry. Deliberately explicit. */
export const EMAIL_SENDING_UNKNOWN_REASON =
  'Ergebnis unbekannt (Abbruch während des Versands), Empfänger prüfen, nicht blind erneut senden'

/** What the agent is told when the outcome after the SMTP handover is unknown. */
export const EMAIL_SEND_UNKNOWN_OUTCOME_MESSAGE =
  'Versand-Ergebnis unbekannt, nicht erneut senden, Send-Log prüfen'

/**
 * Close out `sending` entries no process is working on any more.
 *
 * The status is written BEFORE the SMTP handover, so a crash or a kill during
 * the handover leaves it behind forever. An entry stuck at `sending` is an
 * unanswered question ("did this mail go out?"), and leaving it open invites a
 * duplicate send. It is therefore marked `failed` with a reason that says the
 * outcome is UNKNOWN — never "not sent".
 */
/** Abort text of the database guard against resending an unknown-outcome mail without confirmation. */
export const EMAIL_UNKNOWN_OUTCOME_GUARD_MESSAGE =
  'email_send_log: the earlier delivery of this email is unknown; resend it only after confirming in the current version'

export function failStaleSendingEntries(
  db: Database,
  options: { staleMs?: number; now?: () => number } = {},
): number {
  const staleMs = options.staleMs ?? EMAIL_SENDING_STALE_MS
  const now = options.now ?? (() => Date.now())
  const cutoff = new Date(now() - staleMs).toISOString().replace('T', ' ').slice(0, 19)
  const result = db
    .prepare(`
      UPDATE email_send_log
         SET status = 'failed',
             reason = ?,
             error_message = COALESCE(error_message, ?),
             send_outcome = 'unknown',
             updated_at = datetime('now')
       WHERE status = 'sending'
         AND datetime(COALESCE(updated_at, created_at)) <= datetime(?)
    `)
    .run(EMAIL_SENDING_UNKNOWN_REASON, EMAIL_SENDING_UNKNOWN_REASON, cutoff)
  const changed = Number(result.changes ?? 0)
  if (changed > 0) {
    console.warn(`[axiom] ${changed} email send log entries stuck in "sending" marked as failed (outcome unknown)`)
  }
  return changed
}

export function initEmailSendLogTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_send_log (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      account_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('sent', 'sending', 'pending', 'approved', 'rejected', 'blocked', 'failed')),
      recipients_to TEXT NOT NULL DEFAULT '[]',
      recipients_cc TEXT NOT NULL DEFAULT '[]',
      recipients_bcc TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      body_html TEXT,
      attachments TEXT NOT NULL DEFAULT '[]',
      in_reply_to TEXT,
      references_header TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      error_message TEXT,
      message_id TEXT,
      session_id TEXT,
      decided_by TEXT,
      decided_at TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_email_send_log_account ON email_send_log(account_id);
    CREATE INDEX IF NOT EXISTS idx_email_send_log_status ON email_send_log(status);
    CREATE INDEX IF NOT EXISTS idx_email_send_log_created_at ON email_send_log(created_at);
  `)

  // Migration: add 'sending' to the status CHECK constraint. Decide from the
  // stored schema, not from a failing probe insert: a busy or locked database
  // must never be mistaken for an old table and trigger a rebuild.
  const schema = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'email_send_log'")
    .get() as { sql?: string } | undefined
  if (schema?.sql && !schema.sql.includes("'sending'")) {
    // One transaction: a crash mid-rebuild must not leave the log renamed away.
    db.transaction(() => {
    db.exec(`
      ALTER TABLE email_send_log RENAME TO email_send_log_old;
      CREATE TABLE email_send_log (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('sent', 'sending', 'pending', 'approved', 'rejected', 'blocked', 'failed')),
        recipients_to TEXT NOT NULL DEFAULT '[]',
        recipients_cc TEXT NOT NULL DEFAULT '[]',
        recipients_bcc TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        body_text TEXT NOT NULL DEFAULT '',
        body_html TEXT,
        attachments TEXT NOT NULL DEFAULT '[]',
        in_reply_to TEXT,
        references_header TEXT NOT NULL DEFAULT '[]',
        reason TEXT,
        error_message TEXT,
        message_id TEXT,
        session_id TEXT,
        decided_by TEXT,
        decided_at TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO email_send_log SELECT * FROM email_send_log_old;
      DROP TABLE email_send_log_old;
      CREATE INDEX IF NOT EXISTS idx_email_send_log_account ON email_send_log(account_id);
      CREATE INDEX IF NOT EXISTS idx_email_send_log_status ON email_send_log(status);
      CREATE INDEX IF NOT EXISTS idx_email_send_log_created_at ON email_send_log(created_at);
    `)
    })()
  }

  const columns = db.prepare('PRAGMA table_info(email_send_log)').all() as { name: string }[]
  if (!columns.some(column => column.name === 'revision')) {
    db.exec('ALTER TABLE email_send_log ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
  }
  // H4, additive: an older image ignores both columns (see PLAN rollback).
  if (!columns.some(column => column.name === 'send_outcome')) {
    db.exec('ALTER TABLE email_send_log ADD COLUMN send_outcome TEXT')
  }
  if (!columns.some(column => column.name === 'outgoing_message_id')) {
    db.exec('ALTER TABLE email_send_log ADD COLUMN outgoing_message_id TEXT')
  }
  if (!columns.some(column => column.name === 'send_attempt_id')) {
    db.exec('ALTER TABLE email_send_log ADD COLUMN send_attempt_id TEXT')
  }
  // H4 rollback guard, enforced by the database itself: a mail whose earlier
  // delivery is unknown may only go back to `approved` together with a NEW
  // attempt token. This image only does that after the human confirmed; an
  // older image knows nothing about the token, so its one-click retry of such
  // an entry aborts here instead of silently sending a duplicate.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS email_send_log_unknown_outcome_guard
    BEFORE UPDATE OF status ON email_send_log
    WHEN OLD.send_outcome = 'unknown'
     AND OLD.status NOT IN ('approved', 'sending')
     AND NEW.status IN ('approved', 'sending')
     AND NEW.send_attempt_id IS OLD.send_attempt_id
    BEGIN
      SELECT RAISE(ABORT, '${EMAIL_UNKNOWN_OUTCOME_GUARD_MESSAGE}');
    END;
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_send_log_edits (
      id TEXT PRIMARY KEY,
      log_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      edited_by TEXT NOT NULL,
      edited_at TEXT NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      UNIQUE(log_id, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_email_send_log_edits_log ON email_send_log_edits(log_id);
  `)

  // Startup recovery (review M4): whatever was `sending` when the process died
  // has no owner any more.
  failStaleSendingEntries(db)
}

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function rowToEntry(row: EmailSendLogRow): EmailSendLogEntry {
  return {
    id: row.id,
    accountId: row.account_id,
    accountName: row.account_name,
    status: row.status as EmailSendLogStatus,
    to: parseJsonArray<string>(row.recipients_to),
    cc: parseJsonArray<string>(row.recipients_cc),
    bcc: parseJsonArray<string>(row.recipients_bcc),
    subject: row.subject,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    attachments: parseJsonArray<EmailSendLogAttachment>(row.attachments),
    inReplyTo: row.in_reply_to,
    references: parseJsonArray<string>(row.references_header),
    reason: row.reason,
    errorMessage: row.error_message,
    messageId: row.message_id,
    sessionId: row.session_id,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    sentAt: row.sent_at,
    revision: Number(row.revision ?? 0),
    sendOutcome: row.send_outcome === 'unknown' || row.send_outcome === 'found_in_sent' ? row.send_outcome : null,
    outgoingMessageId: row.outgoing_message_id ?? null,
    sendAttemptId: row.send_attempt_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createEmailSendLogEntry(db: Database, input: CreateEmailSendLogInput): EmailSendLogEntry {
  const id = randomUUID()
  const now = new Date().toISOString()

  db.prepare(
    `INSERT INTO email_send_log (
      id, account_id, account_name, status,
      recipients_to, recipients_cc, recipients_bcc,
      subject, body_text, body_html, attachments,
      in_reply_to, references_header, reason, error_message,
      message_id, session_id, sent_at, created_at, updated_at, outgoing_message_id, send_attempt_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.accountId,
    input.accountName,
    input.status,
    JSON.stringify(input.to ?? []),
    JSON.stringify(input.cc ?? []),
    JSON.stringify(input.bcc ?? []),
    input.subject,
    input.bodyText,
    input.bodyHtml ?? null,
    JSON.stringify(input.attachments ?? []),
    input.inReplyTo ?? null,
    JSON.stringify(input.references ?? []),
    input.reason ?? null,
    input.errorMessage ?? null,
    input.messageId ?? null,
    input.sessionId ?? null,
    input.sentAt ?? (input.status === 'sent' ? now : null),
    now,
    now,
    input.outgoingMessageId ?? null,
    input.sendAttemptId ?? null,
  )

  return getEmailSendLogEntry(db, id)!
}

/**
 * The entry plus the token of the attempt that owns it, read from ONE row
 * (H4): a check that is later bound to that token must never pair the state
 * of one attempt with the token of another.
 */
export function getEmailSendLogSnapshot(db: Database, id: string): { entry: EmailSendLogEntry; attemptId: string | null } | null {
  const row = db.prepare('SELECT * FROM email_send_log WHERE id = ?').get(id) as EmailSendLogRow | undefined
  return row ? { entry: rowToEntry(row), attemptId: row.send_attempt_id ?? null } : null
}

export function getEmailSendLogEntry(db: Database, id: string): EmailSendLogEntry | null {
  const row = db.prepare('SELECT * FROM email_send_log WHERE id = ?').get(id) as EmailSendLogRow | undefined
  return row ? rowToEntry(row) : null
}

/**
 * Updates a row and returns it. With `conditions` (attempt token / allowed
 * statuses) the write only lands for the owning attempt; if it matched nothing,
 * the result is `null` instead of the unchanged row.
 */
export function updateEmailSendLogEntry(
  db: Database,
  id: string,
  input: UpdateEmailSendLogInput,
  conditions: UpdateEmailSendLogConditions = {},
): EmailSendLogEntry | null {
  const columns: Record<keyof UpdateEmailSendLogInput, string> = {
    status: 'status',
    reason: 'reason',
    errorMessage: 'error_message',
    messageId: 'message_id',
    decidedBy: 'decided_by',
    decidedAt: 'decided_at',
    sentAt: 'sent_at',
    sendOutcome: 'send_outcome',
    outgoingMessageId: 'outgoing_message_id',
  }

  const assignments: string[] = []
  const params: unknown[] = []
  for (const [key, column] of Object.entries(columns) as [keyof UpdateEmailSendLogInput, string][]) {
    if (input[key] !== undefined) {
      assignments.push(`${column} = ?`)
      params.push(input[key])
    }
  }

  if (assignments.length === 0) return getEmailSendLogEntry(db, id)

  assignments.push('updated_at = ?')
  params.push(new Date().toISOString(), id)

  let where = 'id = ?'
  if (conditions.attemptId !== undefined) {
    where += ' AND send_attempt_id = ?'
    params.push(conditions.attemptId)
  }
  if (conditions.fromStatus && conditions.fromStatus.length > 0) {
    where += ` AND status IN (${conditions.fromStatus.map(() => '?').join(', ')})`
    params.push(...conditions.fromStatus)
  }

  const result = db.prepare(`UPDATE email_send_log SET ${assignments.join(', ')} WHERE ${where}`).run(...params)
  // A conditional write that matched nothing belongs to a superseded attempt
  // (H4): the caller must not report the unchanged row as its own result.
  const conditional = conditions.attemptId !== undefined || (conditions.fromStatus?.length ?? 0) > 0
  if (conditional && result.changes === 0) return null
  return getEmailSendLogEntry(db, id)
}

function buildFilters(options: ListEmailSendLogOptions): { where: string; params: unknown[] } {
  const conditions: string[] = []
  const params: unknown[] = []

  if (options.accountId) {
    conditions.push('account_id = ?')
    params.push(options.accountId)
  }

  const statuses = options.status === undefined
    ? []
    : Array.isArray(options.status) ? options.status : [options.status]
  if (statuses.length > 0) {
    conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`)
    params.push(...statuses)
  }

  if (options.recipient?.trim()) {
    const needle = `%${options.recipient.trim().toLowerCase()}%`
    conditions.push('(lower(recipients_to) LIKE ? OR lower(recipients_cc) LIKE ? OR lower(recipients_bcc) LIKE ?)')
    params.push(needle, needle, needle)
  }

  if (options.search?.trim()) {
    const needle = `%${options.search.trim().toLowerCase()}%`
    conditions.push('(lower(subject) LIKE ? OR lower(body_text) LIKE ?)')
    params.push(needle, needle)
  }

  if (options.dateFrom) {
    conditions.push('created_at >= ?')
    params.push(options.dateFrom)
  }

  if (options.dateTo) {
    conditions.push('created_at <= ?')
    params.push(options.dateTo)
  }

  return { where: conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '', params }
}

export function listEmailSendLog(db: Database, options: ListEmailSendLogOptions = {}): EmailSendLogEntry[] {
  const { where, params } = buildFilters(options)
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500))
  const offset = Math.max(0, options.offset ?? 0)

  const rows = db.prepare(
    `SELECT * FROM email_send_log${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset) as EmailSendLogRow[]

  return rows.map(rowToEntry)
}

export function countEmailSendLog(db: Database, options: ListEmailSendLogOptions = {}): number {
  const { where, params } = buildFilters(options)
  const row = db.prepare(`SELECT COUNT(*) AS count FROM email_send_log${where}`).get(...params) as { count: number }
  return row.count
}

export function emailSendLogContent(entry: EmailSendLogEntry): EmailSendLogContent {
  return {
    to: [...entry.to],
    cc: [...entry.cc],
    bcc: [...entry.bcc],
    subject: entry.subject,
    bodyText: entry.bodyText,
    bodyHtml: entry.bodyHtml,
    attachments: entry.attachments.map(attachment => ({ ...attachment })),
  }
}

/**
 * Replaces the editable content of a PENDING entry at exactly `expectedRevision`
 * and records the edit, in one transaction. Returns null when the entry is no
 * longer pending or somebody else edited it first — the caller re-reads and
 * reports which.
 */
export function applyEmailSendLogEdit(
  db: Database,
  id: string,
  expectedRevision: number,
  next: EmailSendLogContent & { reason: string | null },
  editedBy: string,
): EmailSendLogEntry | null {
  return db.transaction(() => {
    const current = getEmailSendLogEntry(db, id)
    if (!current || current.status !== 'pending' || current.revision !== expectedRevision) return null
    const now = new Date().toISOString()
    const revision = expectedRevision + 1
    const result = db.prepare(
      `UPDATE email_send_log SET
         recipients_to = ?, recipients_cc = ?, recipients_bcc = ?,
         subject = ?, body_text = ?, body_html = ?, attachments = ?,
         reason = ?, revision = ?, updated_at = ?
       WHERE id = ? AND status = 'pending' AND revision = ?`,
    ).run(
      JSON.stringify(next.to),
      JSON.stringify(next.cc),
      JSON.stringify(next.bcc),
      next.subject,
      next.bodyText,
      next.bodyHtml,
      JSON.stringify(next.attachments),
      next.reason,
      revision,
      now,
      id,
      expectedRevision,
    )
    if (result.changes === 0) return null
    const { reason: _reason, ...after } = next
    db.prepare(
      `INSERT INTO email_send_log_edits (id, log_id, revision, edited_by, edited_at, before_json, after_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), id, revision, editedBy, now, JSON.stringify(emailSendLogContent(current)), JSON.stringify(after))
    return getEmailSendLogEntry(db, id)
  })()
}

interface EmailSendLogEditRow {
  id: string
  log_id: string
  revision: number
  edited_by: string
  edited_at: string
  before_json: string
  after_json: string
}

export function listEmailSendLogEdits(db: Database, logId: string): EmailSendLogEdit[] {
  const rows = db.prepare(
    'SELECT * FROM email_send_log_edits WHERE log_id = ? ORDER BY revision ASC',
  ).all(logId) as EmailSendLogEditRow[]
  return rows.map(row => ({
    id: row.id,
    logId: row.log_id,
    revision: row.revision,
    editedBy: row.edited_by,
    editedAt: row.edited_at,
    before: JSON.parse(row.before_json) as EmailSendLogContent,
    after: JSON.parse(row.after_json) as EmailSendLogContent,
  }))
}
