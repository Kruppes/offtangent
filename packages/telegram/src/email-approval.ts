import { emailApprovalWebUrl, formatEmailApprovalAttachmentLine } from '@axiom/core'
import type { EmailSendLogEntry } from '@axiom/core'

/**
 * Rendering + callback-data helpers for the Telegram approval channel.
 * Kept separate from the bot so the formatting can be unit-tested without a
 * grammY instance.
 */

export const EMAIL_APPROVAL_CALLBACK_PREFIX = 'mail:'

export type EmailApprovalAction = 'approve' | 'reject'

const ACTION_CODES: Record<EmailApprovalAction, string> = {
  approve: 'a',
  reject: 'r',
}

/** Telegram caps `callback_data` at 64 bytes — `mail:a:<uuid>` fits in 43. */
export function buildEmailApprovalCallbackData(action: EmailApprovalAction, entryId: string): string {
  return `${EMAIL_APPROVAL_CALLBACK_PREFIX}${ACTION_CODES[action]}:${entryId}`
}

export function parseEmailApprovalCallbackData(
  data: string,
): { action: EmailApprovalAction; entryId: string } | null {
  if (!data.startsWith(EMAIL_APPROVAL_CALLBACK_PREFIX)) return null
  const rest = data.slice(EMAIL_APPROVAL_CALLBACK_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator < 0) return null

  const code = rest.slice(0, separator)
  const entryId = rest.slice(separator + 1)
  if (!entryId) return null

  const action = (Object.keys(ACTION_CODES) as EmailApprovalAction[])
    .find(key => ACTION_CODES[key] === code)

  return action ? { action, entryId } : null
}

const BODY_PREVIEW_MAX_LENGTH = 400

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}\u2026` : trimmed
}

function detailLines(entry: EmailSendLogEntry): string[] {
  const lines = [
    `<b>Account:</b> ${escapeHtml(entry.accountName)}`,
    `<b>To:</b> ${escapeHtml(entry.to.join(', '))}`,
  ]

  if (entry.cc.length > 0) lines.push(`<b>Cc:</b> ${escapeHtml(entry.cc.join(', '))}`)
  if (entry.bcc.length > 0) lines.push(`<b>Bcc:</b> ${escapeHtml(entry.bcc.join(', '))}`)
  lines.push(`<b>Subject:</b> ${escapeHtml(entry.subject)}`)

  for (const attachment of entry.attachments) {
    lines.push(`<b>Attachment:</b> ${escapeHtml(formatEmailApprovalAttachmentLine(attachment))}`)
  }

  if (entry.reason) lines.push(`<b>Reason:</b> ${escapeHtml(entry.reason)}`)

  return lines
}

/** The prompt shown together with the Accept/Cancel inline keyboard. */
export function formatEmailApprovalRequest(entry: EmailSendLogEntry): string {
  const body = truncate(entry.bodyText, BODY_PREVIEW_MAX_LENGTH)
  const lines = ['\u2709\uFE0F <b>Email waiting for approval</b>', '', ...detailLines(entry)]
  if (body) lines.push('', `<blockquote>${escapeHtml(body)}</blockquote>`)
  // Editing and the attachment preview live in the web view only.
  const url = emailApprovalWebUrl(entry.id)
  lines.push('', url
    ? `<a href="${escapeHtml(url)}">Edit or preview attachments</a>`
    : 'Edit or preview attachments: Email page of the web UI')
  return lines.join('\n')
}

/**
 * The message the prompt is edited into once any channel decided — the
 * keyboard is dropped so stale buttons cannot be tapped again.
 */
export function formatEmailApprovalResolution(entry: EmailSendLogEntry): string {
  const who = entry.decidedBy ? ` by ${escapeHtml(entry.decidedBy)}` : ''

  const uncertain = entry.status === 'failed' && entry.sendOutcome === 'unknown'
  const headline = entry.status === 'rejected'
    ? `\uD83D\uDEAB <b>Email rejected</b>${who}`
    : uncertain
      ? `\u2753 <b>Email approved${who}, delivery unclear: it may already have been sent</b>`
      : entry.status === 'failed'
      ? `\u26A0\uFE0F <b>Email approved${who} but sending failed</b>`
      : entry.status === 'sent'
        ? `\u2705 <b>Email approved${who} and sent</b>`
        : `\u2705 <b>Email approved</b>${who}`

  const lines = [headline, '', ...detailLines(entry)]
  if (entry.status === 'failed' && entry.errorMessage) {
    lines.push('', `<b>Error:</b> ${escapeHtml(entry.errorMessage)}`)
  }
  if (uncertain) {
    // No retry button on purpose (H4): resending needs the explicit
    // confirmation in the web view after checking the Sent folder.
    lines.push('', 'Check the Sent folder first. To send it again, confirm the retry on the Email page of the web UI.')
  }
  return lines.join('\n')
}
