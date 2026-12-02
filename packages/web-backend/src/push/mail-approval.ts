/**
 * The fifth doorbell path (PROTOCOL chapter 7): an outgoing email waits for
 * approval, and later the same email was decided.
 *
 * Hooks into the channel boundary every decision already goes through
 * ({@link registerEmailApprovalNotifier}): web UI, app, chat card and Telegram
 * all end in `notifyEmailApprovalResolved`, so the withdrawal follows a
 * decision on any channel without this module knowing the channels.
 *
 * Recipients: every user. That is the rule of the decision itself (the REST
 * route lets every authenticated user approve or reject, the chat card is
 * published to every user, Telegram asks every approved chat), so whoever can
 * decide is told that there is something to decide. In practice that is the
 * owner of the mailbox.
 *
 * Content: none. The payload names the send log id (the app's deep link
 * target) and, on withdrawal, the decision. Subject, recipients and body
 * never reach FCM, whatever `PUSH_PREVIEW_CHARS` says.
 *
 * Old apps (before {@link MAIL_APPROVAL_MIN_APP_VERSION}) are skipped by the
 * sender: they would show the unknown kind as a raw label.
 */
import { registerEmailApprovalNotifier } from '@axiom/core'
import type { Database, EmailSendLogEntry } from '@axiom/core'
import { MAIL_APPROVAL_MIN_APP_VERSION } from './sender.js'
import type { MailApprovalDoorbellTarget, PushSender } from './sender.js'

/** Neutral persona label; a mail approval belongs to no persona. */
export const MAIL_APPROVAL_AGENT_ID = 'offtangent'
export const MAIL_APPROVAL_TITLE = 'Mail approval'

type ResolvedStatus = NonNullable<MailApprovalDoorbellTarget['status']>
const RESOLVED_STATUSES: ReadonlySet<string> = new Set<ResolvedStatus>(['approved', 'rejected', 'sent', 'failed'])

/** Everyone who may decide an approval; see the module comment. */
export function mailApprovalRecipients(db: Database): number[] {
  try {
    const rows = db.prepare('SELECT id FROM users ORDER BY id').all() as { id: number }[]
    return rows.map(row => row.id)
  } catch {
    return []
  }
}

export function sendMailApprovalDoorbell(db: Database, sender: PushSender, entry: EmailSendLogEntry): void {
  if (entry.status !== 'pending') return
  for (const userId of mailApprovalRecipients(db)) {
    sender.sendDetached({
      userId,
      kind: 'mail_approval',
      strandId: null,
      agentId: MAIL_APPROVAL_AGENT_ID,
      title: MAIL_APPROVAL_TITLE,
      mailApproval: { approvalId: entry.id },
      minAppVersion: MAIL_APPROVAL_MIN_APP_VERSION,
    })
  }
}

export function sendMailApprovalResolvedDoorbell(db: Database, sender: PushSender, entry: EmailSendLogEntry): void {
  // Still pending means nothing was decided (a retry announces itself this
  // way too); there is nothing to withdraw.
  if (entry.status === 'pending') return
  const status = RESOLVED_STATUSES.has(entry.status) ? entry.status as ResolvedStatus : undefined
  for (const userId of mailApprovalRecipients(db)) {
    sender.sendDetached({
      userId,
      kind: 'mail_approval_resolved',
      strandId: null,
      agentId: MAIL_APPROVAL_AGENT_ID,
      title: MAIL_APPROVAL_TITLE,
      mailApproval: { approvalId: entry.id, status },
      minAppVersion: MAIL_APPROVAL_MIN_APP_VERSION,
    })
  }
}

/** Wires both doorbells into the approval boundary. Returns the unregister function. */
export function registerMailApprovalPush(deps: { db: Database; sender: PushSender }): () => void {
  return registerEmailApprovalNotifier({
    approvalRequested: entry => sendMailApprovalDoorbell(deps.db, deps.sender, entry),
    approvalResolved: entry => sendMailApprovalResolvedDoorbell(deps.db, deps.sender, entry),
  })
}
