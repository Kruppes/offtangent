import { randomUUID } from 'node:crypto'
import { getEmailAccountDecrypted } from './email-account-store.js'
import type { EmailAccount } from './email-account-store.js'
import { createEmailClient, createOutgoingMessageId, EmailSendUnknownOutcomeError, parseAddressList } from './email-client.js'
import type { EmailClient, EmailOutgoingAttachment } from './email-client.js'
import { notifyEmailApprovalResolved } from './email-approval-notifier.js'
import { freezeEmailAttachments, getEmailApprovalAttachmentDir, readFrozenEmailAttachment } from './email-approval-attachments.js'
import { getWorkspaceDir } from './workspace.js'
import { evaluateEmailSendPolicy } from './email-send-policy.js'
import type { EmailRecipientViolation } from './email-send-policy.js'
import { applyEmailSendLogEdit, emailSendLogContent, getEmailSendLogEntry, getEmailSendLogSnapshot, updateEmailSendLogEntry } from './email-send-log.js'
import type { EmailSendLogEntry, EmailSendOutcome } from './email-send-log.js'
import { toClientAccount } from './email-tools.js'
import type { Database } from './database.js'

/**
 * Approve/reject/retry orchestration for send log entries that wait for a human
 * decision. The status change is a conditional UPDATE so two concurrent
 * decisions (web, chat, telegram) cannot both win — the loser gets
 * `already_decided`. Sending happens here, without involving the agent again.
 */

export interface EmailApprovalDecider {
  /** Stable identity of the deciding user, used for the audit trail. */
  name: string
}

export type EmailApprovalErrorCode =
  | 'not_found'
  | 'already_decided'
  | 'not_retryable'
  | 'account_missing'
  | 'send_failed'
  | 'integrity_failed'
  | 'stale'
  | 'policy_blocked'
  | 'invalid_edit'
  /**
   * The previous attempt may already have reached the recipients (crash or
   * SMTP abort after the handover) and the Sent folder did not settle it.
   * Retrying needs `confirmUncertain: true` plus `expectedAttemptId` = the
   * `sendAttemptId` the warning was shown for. HTTP 409.
   */
  | 'outcome_unknown'
  /**
   * The attempt finished after a newer one took over the entry (a confirmed
   * retry after the crash recovery, H4). Its result was not written; the entry
   * shows the newer attempt. HTTP 409.
   */
  | 'superseded'

export type EmailApprovalResult =
  | { ok: true; entry: EmailSendLogEntry }
  | {
    ok: false
    code: EmailApprovalErrorCode
    message: string
    entry: EmailSendLogEntry | null
    violations?: EmailRecipientViolation[]
  }

/** Human changes to a held mail. Omitted fields stay as they are. */
export interface EmailApprovalEditInput {
  to?: string[]
  cc?: string[]
  bcc?: string[]
  subject?: string
  bodyText?: string
  /** Indexes into the attachment list of `expectedRevision` that are dropped. */
  removeAttachments?: number[]
}

export interface EmailApprovalRetryOptions {
  /**
   * The decider was told the earlier attempt may already have gone out and
   * wants to send anyway. Only consulted for entries whose outcome is unknown.
   */
  confirmUncertain?: boolean
  /**
   * `sendAttemptId` of the entry the confirmation was given for. A
   * confirmation only covers that attempt: if the entry's current attempt is a
   * different one (or this is missing), the retry is treated as unconfirmed —
   * Sent-folder search, then `outcome_unknown` with the current entry.
   */
  expectedAttemptId?: string | null
}

export interface EmailApprovalDecisionOptions {
  /**
   * The revision the decider looked at. When given, an entry edited since then
   * is not sent (`stale`), so nobody approves a version they did not see.
   */
  expectedRevision?: number
}

export interface EmailApprovalDeps {
  db: Database
  client?: EmailClient
  getAccount?: (id: string) => EmailAccount | null
  attachmentDir?: () => string
  /** Workspace a legacy attachment must live in when it is pinned on edit. */
  workspaceDir?: () => string
}

interface ResolvedDeps {
  db: Database
  client: EmailClient
  getAccount: (id: string) => EmailAccount | null
  attachmentDir: () => string
  workspaceDir: () => string
}

function resolveDeps(deps: EmailApprovalDeps): ResolvedDeps {
  return {
    db: deps.db,
    client: deps.client ?? createEmailClient(),
    getAccount: deps.getAccount ?? getEmailAccountDecrypted,
    attachmentDir: deps.attachmentDir ?? getEmailApprovalAttachmentDir,
    workspaceDir: deps.workspaceDir ?? getWorkspaceDir,
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function decidedLabel(entry: EmailSendLogEntry): string {
  const who = entry.decidedBy ? ` by ${entry.decidedBy}` : ''
  return `This email was already decided${who} (status: ${entry.status}).`
}

/**
 * Conditional status transition — returns null when the row was not in one of
 * the expected source states, which is how first-action-wins is enforced.
 */
function transition(
  db: Database,
  id: string,
  from: EmailSendLogEntry['status'][],
  to: EmailSendLogEntry['status'],
  decider?: EmailApprovalDecider,
  revision?: number,
  attempt?: { id: string; confirmedUnknownAttempt?: string | null; expectedAttempt?: string | null },
): EmailSendLogEntry | null {
  const now = new Date().toISOString()
  const placeholders = from.map(() => '?').join(', ')
  const assignments = ['status = ?', 'updated_at = ?']
  const params: unknown[] = [to, now]

  if (decider) {
    assignments.push('decided_by = ?', 'decided_at = ?')
    params.push(decider.name, now)
  }
  // H4: the attempt that is about to send takes ownership of the row; results
  // of any older attempt no longer land. Without the human's confirmation a
  // row whose earlier delivery is unknown is never claimed (checked in the
  // same statement, so a recovery in between cannot slip through). A
  // confirmation covers exactly the unknown attempt that was checked and
  // searched for (`confirmedUnknownAttempt`, its token, null for rows from
  // before H4), never one that turned unknown afterwards.
  if (attempt) {
    assignments.push('send_attempt_id = ?')
    params.push(attempt.id)
  }

  const revisionClause = revision === undefined ? '' : ' AND revision = ?'
  const confirmed = attempt?.confirmedUnknownAttempt !== undefined
  const outcomeClause = !attempt
    ? ''
    : confirmed
      ? " AND (send_outcome IS NOT 'unknown' OR send_attempt_id IS ?)"
      : " AND send_outcome IS NOT 'unknown'"
  // A retry the human confirmed for one attempt only claims the row while that
  // attempt still owns it, whatever its outcome (review 74784de2).
  const expected = attempt?.expectedAttempt !== undefined
  const expectedClause = expected ? ' AND send_attempt_id IS ?' : ''
  const result = db.prepare(
    `UPDATE email_send_log SET ${assignments.join(', ')} WHERE id = ? AND status IN (${placeholders})${revisionClause}${outcomeClause}${expectedClause}`,
  ).run(
    ...params,
    id,
    ...from,
    ...(revision === undefined ? [] : [revision]),
    ...(confirmed ? [attempt!.confirmedUnknownAttempt] : []),
    ...(expected ? [attempt!.expectedAttempt] : []),
  )

  return result.changes > 0 ? getEmailSendLogEntry(db, id) : null
}

/**
 * Frozen attachments go out as the verified bytes of their copy; a copy that is
 * missing or no longer matches its hash stops the whole send. Entries without a
 * frozen copy (direct sends, mails held before freezing existed) keep sending
 * their workspace path.
 */
function toOutgoingAttachments(
  entry: EmailSendLogEntry,
  root: string,
): { ok: true; attachments: EmailOutgoingAttachment[] } | { ok: false; error: string } {
  const attachments: EmailOutgoingAttachment[] = []
  for (const attachment of entry.attachments) {
    if (attachment.frozenPath || attachment.sha256) {
      const read = readFrozenEmailAttachment(attachment, root)
      if (!read.ok) return { ok: false, error: read.error }
      attachments.push({
        filename: attachment.filename,
        content: read.content,
        ...(attachment.contentType ? { contentType: attachment.contentType } : {}),
      })
    } else if (attachment.path) {
      attachments.push({ filename: attachment.filename, path: attachment.path })
    }
  }
  return { ok: true, attachments }
}

function policyAccount(account: EmailAccount) {
  return { allowlist: account.allowlist, requireApproval: account.requireApproval }
}

/** One address per entry, nothing the SMTP layer would have to guess at. */
function normalizeRecipients(field: string, values: string[]): { ok: true; value: string[] } | { ok: false; error: string } {
  const result: string[] = []
  for (const raw of values) {
    const value = String(raw ?? '').trim()
    if (!value) continue
    const parsed = parseAddressList(value)
    if (parsed.length !== 1 || !parsed[0].includes('@')) {
      return { ok: false, error: `"${value}" in ${field} is not a single valid email address.` }
    }
    result.push(value)
  }
  return { ok: true, value: result }
}

/** Token of the attempt that currently owns the row (internal, not in the API). */
/**
 * Approvals whose own send was superseded by a retry before it finished: the
 * approve stayed silent, so the attempt that settles the entry reports the
 * resolution exactly once. In-process only; after a restart the cards stay
 * as they were before H4 (the approve that would have reported is gone).
 */
const unresolvedApprovals = new Set<string>()

async function reportSupersededApproval(entry: EmailSendLogEntry | undefined): Promise<void> {
  if (entry && unresolvedApprovals.delete(entry.id)) await notifyEmailApprovalResolved(entry)
}

function currentAttemptId(db: Database, id: string): string | null {
  const row = db.prepare('SELECT send_attempt_id FROM email_send_log WHERE id = ?').get(id) as
    | { send_attempt_id: string | null }
    | undefined
  return row?.send_attempt_id ?? null
}

/**
 * Records the failure of ONE attempt (H4). Only the attempt that owns the row
 * writes, so a late result of an older, superseded attempt changes nothing.
 * `outcome` 'unknown' flags the entry as "may already be out"; without it the
 * flag is left as it was, so a confirmed retry that then fails hard does not
 * erase the doubt about the earlier attempt. A definite failure only lands
 * while the row is still `approved`: if the recovery already marked it
 * unknown, that doubt stays.
 */
function markFailed(
  db: Database,
  id: string,
  attemptId: string,
  message: string,
  outcome?: EmailSendOutcome,
): EmailSendLogEntry | null {
  return updateEmailSendLogEntry(
    db,
    id,
    { status: 'failed', errorMessage: message, ...(outcome ? { sendOutcome: outcome } : {}) },
    { attemptId, fromStatus: outcome ? ['approved', 'failed'] : ['approved'] },
  )
}

/**
 * Result for an attempt whose write did not land because a newer attempt owns
 * the row. `outcome` says what this attempt saw, so the caller is not left
 * with the newer attempt's state presented as its own.
 */
function superseded(db: Database, id: string, outcome: string): EmailApprovalResult {
  const latest = getEmailSendLogEntry(db, id)
  console.warn(`[axiom] email send log ${id}: superseded attempt finished (${outcome}); result not recorded`)
  return {
    ok: false,
    code: 'superseded',
    message: `A newer send attempt took over this email; this attempt's result (${outcome}) was not recorded. Check the Sent folder.`,
    entry: latest,
  }
}

/** Failure result of one attempt, or `superseded` when the row is no longer its own. */
function failAttempt(
  db: Database,
  id: string,
  attemptId: string,
  code: EmailApprovalErrorCode,
  message: string,
  outcome?: EmailSendOutcome,
): EmailApprovalResult {
  const entry = markFailed(db, id, attemptId, message, outcome)
  if (entry) return { ok: false, code, message, entry }
  const latest = getEmailSendLogEntry(db, id)
  // A definite failure after the recovery marked this same attempt unknown:
  // the doubt stays (see markFailed), the entry is unchanged but still ours.
  if (latest && currentAttemptId(db, id) === attemptId) return { ok: false, code, message, entry: latest }
  return superseded(db, id, `failed: ${message}`)
}

/**
 * Entries flipped to `approved` whose send never reached a terminal state (the
 * process died mid-send) are otherwise invisible forever: no longer pending, so
 * no approval buttons, and `retry` only accepts failed ones. Recovering them at
 * service construction (i.e. process start) turns them into a failure whose
 * outcome is UNKNOWN (H4): SMTP may have accepted the mail before the crash,
 * so a retry first looks for it in the Sent folder and otherwise needs explicit
 * confirmation. The threshold is generous on purpose so a send that is still
 * running in another process is never stolen.
 */
const STUCK_APPROVED_AFTER_MS = 10 * 60 * 1000

const STUCK_APPROVED_MESSAGE =
  'Sending was interrupted before the result was known — the email may already have been sent. Check the Sent folder before sending it again.'

const UNKNOWN_OUTCOME_PREFIX =
  'The email may already have been sent (the connection broke off after it was handed to the mail server)'

export function recoverStuckApprovedEmails(db: Database, now: number = Date.now()): number {
  const cutoff = new Date(now - STUCK_APPROVED_AFTER_MS).toISOString()
  const result = db.prepare(
    `UPDATE email_send_log SET status = 'failed', error_message = ?, send_outcome = 'unknown', updated_at = ?
     WHERE status = 'approved' AND message_id IS NULL AND updated_at < ?`,
  ).run(STUCK_APPROVED_MESSAGE, new Date(now).toISOString(), cutoff)
  return result.changes
}

function loadAccount(deps: ResolvedDeps, entry: EmailSendLogEntry, attemptId: string): EmailApprovalResult | EmailAccount {
  let account: EmailAccount | null
  try {
    account = deps.getAccount(entry.accountId)
  } catch (err) {
    // Unreadable credentials (e.g. a rotated encryption key) must not look like
    // an SMTP problem — surface the real reason on the entry.
    const message = `Email account "${entry.accountName}" could not be loaded: ${errorText(err)}`
    return failAttempt(deps.db, entry.id, attemptId, 'account_missing', message)
  }

  if (!account) {
    const message = `Email account "${entry.accountName}" no longer exists — the email could not be sent.`
    return failAttempt(deps.db, entry.id, attemptId, 'account_missing', message)
  }
  return account
}

/** `attemptId` is the owner token `transition` stored when the row went to `approved`. */
async function deliver(deps: ResolvedDeps, entry: EmailSendLogEntry, attemptId: string): Promise<EmailApprovalResult> {
  const loaded = loadAccount(deps, entry, attemptId)
  if ('ok' in loaded) return loaded
  const account = loaded

  const outgoing = toOutgoingAttachments(entry, deps.attachmentDir())
  if (!outgoing.ok) {
    return failAttempt(deps.db, entry.id, attemptId, 'integrity_failed', outgoing.error)
  }
  const attachments = outgoing.attachments

  // The Message-ID is fixed and stored BEFORE the handover (H4): after a crash
  // the Sent folder can be searched for exactly this mail, and a confirmed
  // resend reuses it so receiving clients can recognise a duplicate.
  let messageId = entry.outgoingMessageId
  if (!messageId) {
    messageId = createOutgoingMessageId(account.smtpUser)
    deps.db.prepare(
      'UPDATE email_send_log SET outgoing_message_id = ? WHERE id = ? AND outgoing_message_id IS NULL',
    ).run(messageId, entry.id)
    messageId = getEmailSendLogEntry(deps.db, entry.id)?.outgoingMessageId ?? messageId
  }

  try {
    const result = await deps.client.sendMessage(toClientAccount(account), {
      to: entry.to,
      cc: entry.cc,
      bcc: entry.bcc,
      subject: entry.subject,
      text: entry.bodyText,
      ...(entry.bodyHtml ? { html: entry.bodyHtml } : {}),
      ...(entry.inReplyTo ? { inReplyTo: entry.inReplyTo } : {}),
      ...(entry.references.length > 0 ? { references: entry.references } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      appendToSentFolder: account.appendToSentFolder,
      messageId,
    })

    // The mail is out. It lands even after the recovery marked this attempt
    // unknown (that doubt is now answered), but not once a newer attempt took
    // over the row: that one reports its own result.
    const now = new Date().toISOString()
    const sent = updateEmailSendLogEntry(
      deps.db,
      entry.id,
      { status: 'sent', messageId: result.messageId || messageId, errorMessage: null, sendOutcome: null, sentAt: now },
      { attemptId, fromStatus: ['approved', 'failed'] },
    )

    if (!sent) return superseded(deps.db, entry.id, `sent as ${result.messageId || messageId}`)
    return { ok: true, entry: sent }
  } catch (err) {
    const message = errorText(err)
    if (err instanceof EmailSendUnknownOutcomeError) {
      const text = `${UNKNOWN_OUTCOME_PREFIX}: ${message}. Check the Sent folder before sending it again.`
      return failAttempt(deps.db, entry.id, attemptId, 'send_failed', text, 'unknown')
    }
    const failure = failAttempt(deps.db, entry.id, attemptId, 'send_failed', message)
    return failure.ok || failure.code !== 'send_failed' ? failure : { ...failure, message: `Failed to send email: ${message}` }
  }
}

type SentLookup = { state: 'found'; folder: string } | { state: 'not_found'; searched: string[] } | { state: 'unavailable'; reason: string }

/** Read-only search of the Sent folder(s) for the stored Message-ID. Never throws. */
async function lookupSentCopy(deps: ResolvedDeps, entry: EmailSendLogEntry): Promise<SentLookup> {
  if (!entry.outgoingMessageId) return { state: 'unavailable', reason: 'no Message-ID was recorded for the earlier attempt' }
  if (!deps.client.findSentMessage) return { state: 'unavailable', reason: 'the mail client cannot search folders' }
  let account: EmailAccount | null
  try {
    account = deps.getAccount(entry.accountId)
  } catch (err) {
    return { state: 'unavailable', reason: errorText(err) }
  }
  if (!account) return { state: 'unavailable', reason: 'the account no longer exists' }
  try {
    const result = await deps.client.findSentMessage(toClientAccount(account), entry.outgoingMessageId)
    if (result.found) return { state: 'found', folder: result.folder ?? 'Sent' }
    return { state: 'not_found', searched: result.searched ?? [] }
  } catch (err) {
    return { state: 'unavailable', reason: errorText(err) }
  }
}

function uncertainRetryMessage(lookup: SentLookup): string {
  const base = 'The earlier attempt may already have reached the recipients.'
  const confirm = 'Check the Sent folder (and ask the recipient if in doubt), then confirm to send it again.'
  if (lookup.state === 'not_found') {
    const where = lookup.searched.length > 0 ? ` (${lookup.searched.join(', ')})` : ''
    return `${base} It was not found in the Sent folder${where}, but that does not prove it was not sent. ${confirm}`
  }
  if (lookup.state === 'unavailable') return `${base} The Sent folder could not be searched (${lookup.reason}). ${confirm}`
  return `${base} ${confirm}`
}

export interface EmailApprovalService {
  approve: (id: string, decider: EmailApprovalDecider, options?: EmailApprovalDecisionOptions) => Promise<EmailApprovalResult>
  edit: (
    id: string,
    changes: EmailApprovalEditInput,
    editor: EmailApprovalDecider,
    expectedRevision: number,
  ) => Promise<EmailApprovalResult>
  reject: (id: string, decider: EmailApprovalDecider) => Promise<EmailApprovalResult>
  retry: (id: string, decider: EmailApprovalDecider, options?: EmailApprovalRetryOptions) => Promise<EmailApprovalResult>
}

export function createEmailApprovalService(deps: EmailApprovalDeps): EmailApprovalService {
  const resolved = resolveDeps(deps)
  recoverStuckApprovedEmails(resolved.db)

  function missing(id: string): EmailApprovalResult {
    return { ok: false, code: 'not_found', message: `Send log entry not found: ${id}`, entry: null }
  }

  /**
   * Evaluates the entry against the account's CURRENT policy. A recipient the
   * account now refuses outright (allowlist tightened, approval switched off)
   * is never shipped, whatever was decided when the mail was held. A missing
   * account is left to delivery, which reports it as before.
   */
  function checkCurrentPolicy(entry: EmailSendLogEntry): EmailApprovalResult | null {
    let account: EmailAccount | null = null
    try {
      account = resolved.getAccount(entry.accountId)
    } catch {
      account = null
    }
    if (!account) return null
    const policy = evaluateEmailSendPolicy(entry, policyAccount(account))
    if (policy.decision !== 'blocked') return null
    return {
      ok: false,
      code: 'policy_blocked',
      message: `Not sent: ${policy.reason}`,
      entry,
      violations: policy.violations,
    }
  }

  return {
    async approve(id, decider, options = {}) {
      const current = getEmailSendLogEntry(resolved.db, id)
      if (!current) return missing(id)

      if (current.status === 'pending') {
        if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision) {
          return {
            ok: false,
            code: 'stale',
            message: 'This email was edited since you opened it — review the current version before approving.',
            entry: current,
          }
        }
        // Channels that do not carry a revision (chat card, Telegram, older
        // app builds) show the version from when the mail was held. Once a
        // human edited the mail, such a click would ship content the decider
        // never saw, so it must come from a view that knows the revision.
        if (options.expectedRevision === undefined && current.revision > 0) {
          return {
            ok: false,
            code: 'stale',
            message: 'This email was edited after this prompt was shown — open it in the web view and approve the current version there.',
            entry: current,
          }
        }
        const blocked = checkCurrentPolicy(current)
        if (blocked) return blocked
      }

      const attemptId = randomUUID()
      const approved = transition(resolved.db, id, ['pending'], 'approved', decider, current.revision, {
        id: attemptId,
      })
      if (!approved) {
        const latest = getEmailSendLogEntry(resolved.db, id)!
        if (latest.status === 'pending') {
          return {
            ok: false,
            code: 'stale',
            message: 'This email was edited while you approved it — review the current version.',
            entry: latest,
          }
        }
        return { ok: false, code: 'already_decided', message: decidedLabel(latest), entry: latest }
      }

      // Notify only once the send is done: channels that did not click (other
      // browser tabs, Telegram) would otherwise be told "approved" and never
      // hear about a subsequent SMTP failure.
      const result = await deliver(resolved, approved, attemptId)
      // A superseded attempt reports nothing: the newer attempt notifies once
      // it is done.
      if (result.ok || result.code !== 'superseded') await notifyEmailApprovalResolved(result.entry ?? approved)
      else {
        // Superseded: if the newer attempt already settled the entry, report
        // that state now; while it still runs, it reports when done.
        const latest = getEmailSendLogEntry(resolved.db, id)
        if (latest && latest.status !== 'approved') await notifyEmailApprovalResolved(latest)
        else unresolvedApprovals.add(id)
      }
      return result
    },

    async edit(id, changes, editor, expectedRevision) {
      const current = getEmailSendLogEntry(resolved.db, id)
      if (!current) return missing(id)
      if (current.status !== 'pending') {
        return { ok: false, code: 'already_decided', message: decidedLabel(current), entry: current }
      }
      if (current.revision !== expectedRevision) {
        return {
          ok: false,
          code: 'stale',
          message: 'This email was edited by someone else in the meantime — reload it first.',
          entry: current,
        }
      }

      const invalid = (message: string): EmailApprovalResult => ({ ok: false, code: 'invalid_edit', message, entry: current })
      const next = emailSendLogContent(current)
      for (const field of ['to', 'cc', 'bcc'] as const) {
        const values = changes[field]
        if (values === undefined) continue
        const normalized = normalizeRecipients(field, values)
        if (!normalized.ok) return invalid(normalized.error)
        next[field] = normalized.value
      }
      if (next.to.length === 0) return invalid('At least one recipient in "to" is required.')

      if (changes.subject !== undefined) {
        const subject = changes.subject.replace(/[\r\n]+/g, ' ').trim()
        if (!subject) return invalid('The subject must not be empty.')
        next.subject = subject
      }
      if (changes.bodyText !== undefined && changes.bodyText !== current.bodyText) {
        next.bodyText = changes.bodyText
        // The HTML part was written by the agent for the old text; sending it
        // next to an edited plain text would ship two different messages.
        next.bodyHtml = null
      }
      if (changes.removeAttachments?.length) {
        const remove = new Set(changes.removeAttachments)
        for (const index of remove) {
          if (!Number.isInteger(index) || index < 0 || index >= current.attachments.length) {
            return invalid(`Attachment index ${index} does not exist.`)
          }
        }
        next.attachments = current.attachments.filter((_, index) => !remove.has(index))
      }
      // Mails held before attachments were frozen still point at a workspace
      // file. Once a human works on such a mail, pin those files now so the
      // preview and the send read the same, hash-checked bytes.
      const baseAttachments = next.attachments ?? current.attachments
      const unfrozen = baseAttachments
        .map((attachment, index) => ({ attachment, index }))
        .filter(({ attachment }) => !attachment.frozenPath && !attachment.sha256 && attachment.path)
      if (unfrozen.length > 0) {
        let frozen: EmailSendLogEntry['attachments']
        try {
          frozen = freezeEmailAttachments(
            unfrozen.map(({ attachment }) => attachment),
            resolved.attachmentDir(),
            { workspaceDir: resolved.workspaceDir() },
          )
        } catch (err) {
          return invalid(`Attachment could not be pinned for review: ${errorText(err)}`)
        }
        const pinned = [...baseAttachments]
        unfrozen.forEach(({ index }, position) => { pinned[index] = frozen[position] })
        next.attachments = pinned
      }

      let account: EmailAccount | null
      try {
        account = resolved.getAccount(current.accountId)
      } catch (err) {
        return { ok: false, code: 'account_missing', message: `Email account "${current.accountName}" could not be loaded: ${errorText(err)}`, entry: current }
      }
      if (!account) {
        return { ok: false, code: 'account_missing', message: `Email account "${current.accountName}" no longer exists.`, entry: current }
      }
      // Every edit runs the full recipient check again. The entry stays
      // pending whatever the outcome: an edit never sends, and a recipient the
      // account refuses outright cannot be put on a held mail.
      const policy = evaluateEmailSendPolicy(next, policyAccount(account))
      if (policy.decision === 'blocked') {
        return {
          ok: false,
          code: 'policy_blocked',
          message: `Edit rejected: ${policy.reason}`,
          entry: current,
          violations: policy.violations,
        }
      }

      const updated = applyEmailSendLogEdit(resolved.db, id, expectedRevision, { ...next, reason: policy.reason }, editor.name)
      if (!updated) {
        const latest = getEmailSendLogEntry(resolved.db, id)
        if (!latest) return missing(id)
        return latest.status === 'pending'
          ? { ok: false, code: 'stale', message: 'This email was edited by someone else in the meantime — reload it first.', entry: latest }
          : { ok: false, code: 'already_decided', message: decidedLabel(latest), entry: latest }
      }
      return { ok: true, entry: updated }
    },

    async reject(id, decider) {
      const current = getEmailSendLogEntry(resolved.db, id)
      if (!current) return missing(id)

      const rejected = transition(resolved.db, id, ['pending'], 'rejected', decider)
      if (!rejected) {
        const latest = getEmailSendLogEntry(resolved.db, id)!
        return { ok: false, code: 'already_decided', message: decidedLabel(latest), entry: latest }
      }

      await notifyEmailApprovalResolved(rejected)
      return { ok: true, entry: rejected }
    },

    async retry(id, decider, options = {}) {
      const supersededConfirmation = (entry: EmailSendLogEntry): EmailApprovalResult => ({
        ok: false,
        code: 'superseded',
        message: options.expectedAttemptId === undefined
          ? 'The confirmation does not name the send attempt it was given for; nothing was sent. Reload the email and decide again.'
          : 'Another send attempt took this email over after it was shown; the confirmation covered only the earlier one and nothing was sent. Reload the email and decide again.',
        entry,
      })
      // At most two rounds: if the entry turns "outcome unknown" between the
      // check and the claim, the second round searches the Sent folder for
      // THAT attempt before anything else — a confirmation given for a plain
      // failure never covers it.
      for (let round = 0; ; round++) {
        const snapshot = getEmailSendLogSnapshot(resolved.db, id)
        if (!snapshot) return missing(id)
        const current = snapshot.entry
        // The confirmation is bound to the attempt the human saw; a newer
        // attempt (even one that ended the same way) needs its own.
        const confirm = round === 0
          && options.confirmUncertain === true
          && options.expectedAttemptId !== undefined
          && options.expectedAttemptId === snapshot.attemptId
        const lastRound = round >= 2

        // H4: the earlier attempt may already be out. Look for it first; only a
        // copy in the Sent folder settles it without sending, everything else
        // needs a human who saw the warning.
        let checkedUnknownAttempt: string | null | undefined
        if (current.status === 'failed' && current.sendOutcome === 'unknown') {
          checkedUnknownAttempt = snapshot.attemptId
          const lookup = await lookupSentCopy(resolved, current)
          if (lookup.state === 'found') {
            const now = new Date().toISOString()
            const settled = resolved.db.prepare(
              `UPDATE email_send_log
                  SET status = 'sent', message_id = outgoing_message_id, send_outcome = 'found_in_sent',
                      error_message = NULL, sent_at = COALESCE(sent_at, ?), decided_by = ?, decided_at = ?, updated_at = ?
                WHERE id = ? AND status = 'failed' AND send_outcome = 'unknown'
                  AND send_attempt_id IS ? AND outgoing_message_id IS ?`,
            ).run(now, decider.name, now, now, id, checkedUnknownAttempt, current.outgoingMessageId)
            const latest = getEmailSendLogEntry(resolved.db, id)!
            if (settled.changes === 0) {
              // A newer attempt took the entry over during the search; the hit
              // belongs to the older one. Look again for the current attempt.
              if (!lastRound && latest.status === 'failed' && latest.sendOutcome === 'unknown') continue
              return { ok: false, code: 'not_retryable', message: `Only failed emails can be retried (status: ${latest.status}).`, entry: latest }
            }
            await reportSupersededApproval(latest)
            return { ok: true, entry: latest }
          }
          if (!confirm) {
            // Re-read after the search: a confirmed retry may have taken the
            // entry over meanwhile; then that attempt reports the approval.
            const after = getEmailSendLogSnapshot(resolved.db, id)
            if (!after) return missing(id)
            const latest = after.entry
            const stillUnknown = latest.status === 'failed' && latest.sendOutcome === 'unknown'
            // A newer attempt ended "unknown" meanwhile: search for THAT one.
            if (stillUnknown && after.attemptId !== checkedUnknownAttempt && !lastRound) continue
            if (!stillUnknown) {
              return { ok: false, code: 'not_retryable', message: `Only failed emails can be retried (status: ${latest.status}).`, entry: latest }
            }
            // A terminal "unknown" also closes an approval whose own send was
            // superseded and never reported.
            await reportSupersededApproval(latest)
            // Out of rounds with a newer unsearched attempt: do not reuse the old result.
            const message = after.attemptId === checkedUnknownAttempt
              ? uncertainRetryMessage(lookup)
              : uncertainRetryMessage({ state: 'unavailable', reason: 'a newer attempt ended meanwhile and has not been searched yet; retry to search for it' })
            return { ok: false, code: 'outcome_unknown', message, entry: latest }
          }
        }

        // A confirmation never turns into a plain retry of another attempt: if
        // the attempt it names no longer owns the entry (or it names none), stop
        // without sending and show the current entry (review 74784de2).
        const bound = options.confirmUncertain === true
        if (bound && current.status === 'failed' && (options.expectedAttemptId === undefined || options.expectedAttemptId !== snapshot.attemptId)) {
          return supersededConfirmation(current)
        }

        if (current.status === 'failed') {
          const blocked = checkCurrentPolicy(current)
          if (blocked) return blocked
        }

        const attemptId = randomUUID()
        const retrying = transition(resolved.db, id, ['failed'], 'approved', decider, undefined, {
          id: attemptId,
          ...(confirm && checkedUnknownAttempt !== undefined ? { confirmedUnknownAttempt: checkedUnknownAttempt } : {}),
          ...(bound ? { expectedAttempt: options.expectedAttemptId } : {}),
        })
        if (!retrying) {
          const latest = getEmailSendLogEntry(resolved.db, id)!
          // Became "outcome unknown" (again) between the check above and the
          // claim: that attempt was neither searched for nor confirmed.
          if (!lastRound && latest.status === 'failed' && latest.sendOutcome === 'unknown') continue
          // A confirmed retry lost the row to another attempt that failed plainly.
          if (bound && latest.status === 'failed') return supersededConfirmation(latest)
          if (latest.status === 'failed' && latest.sendOutcome === 'unknown') {
            return {
              ok: false,
              code: 'outcome_unknown',
              message: uncertainRetryMessage({ state: 'unavailable', reason: 'the earlier attempt was only just marked as unknown' }),
              entry: latest,
            }
          }
          return {
            ok: false,
            code: 'not_retryable',
            message: `Only failed emails can be retried (status: ${latest.status}).`,
            entry: latest,
          }
        }

        const result = await deliver(resolved, retrying, attemptId)
        // Only an approval that never reported (its send was superseded by
        // this retry) is resolved here; ordinary retries send no notice.
        if (result.ok || result.code !== 'superseded') await reportSupersededApproval(result.entry ?? retrying)
        return result
      }
    },
  }
}
