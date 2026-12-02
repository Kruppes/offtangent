import type { EmailSendLogAttachment, EmailSendLogEditInput, EmailSendLogEntry, EmailSendLogStatus } from '~/api/email'
import type { ChatAttachment } from '~/composables/useChat'
import { parseBackendTimestamp } from '~/utils/datetime'

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'muted'

const STATUS_VARIANTS: Record<EmailSendLogStatus, BadgeVariant> = {
  sent: 'success',
  // Written before the SMTP handover; it stays only for the moment of the send.
  sending: 'warning',
  approved: 'success',
  pending: 'warning',
  rejected: 'destructive',
  blocked: 'destructive',
  failed: 'destructive',
}

export function statusVariant(status?: EmailSendLogStatus): BadgeVariant {
  return status ? STATUS_VARIANTS[status] : 'muted'
}

/**
 * A `sending` entry is stale after this long: the status is written before the
 * SMTP handover, so anything older belonged to a process that died mid-send and
 * the real outcome is unknown.
 */
export const SENDING_STALE_MS = 15 * 60 * 1000

/**
 * Is this entry stuck at `sending`? Such a row must not look harmless: nobody
 * knows whether the mail went out, so the operator has to check the mailbox
 * instead of pressing send again.
 */
export function isStaleSending(entry: { status?: EmailSendLogStatus; updatedAt?: string; createdAt?: string }, now = Date.now()): boolean {
  if (entry?.status !== 'sending') return false
  const stamp = parseBackendTimestamp(entry.updatedAt || entry.createdAt || '')
  if (!stamp) return false
  return now - stamp.getTime() > SENDING_STALE_MS
}

/**
 * H4: the send broke off after the mail was handed over (crash, lost SMTP
 * connection), so it may already be out. Such an entry must never offer a
 * one-click resend.
 */
export function isUncertainDelivery(entry: { status?: EmailSendLogStatus; sendOutcome?: string | null } | null): boolean {
  return entry?.status === 'failed' && entry.sendOutcome === 'unknown'
}

/**
 * Options of a confirmed resend: the confirmation names the attempt the dialog
 * showed, so the server can refuse it once a newer attempt took over.
 */
export function confirmedRetryOptions(
  entry: { sendAttemptId?: string | null } | null,
): { confirmUncertain: true; expectedAttemptId: string | null | undefined } {
  // Only a value read from the shown entry counts; a missing one stays
  // undefined so the server refuses the confirmation instead of binding it.
  return { confirmUncertain: true, expectedAttemptId: entry?.sendAttemptId }
}

/** i18n key describing who decided about an entry, or null while undecided. */
export function decisionLabelKey(entry: EmailSendLogEntry | null): string | null {
  if (!entry?.decidedBy) return null
  return entry.status === 'rejected' ? 'email.sentLog.rejectedBy' : 'email.sentLog.approvedBy'
}

/**
 * Backend timestamps are UTC, often without a zone marker. `new Date(...)`
 * would read the naked form as LOCAL time and show the entry hours off, so the
 * shared parser normalizes it before rendering in the browser's timezone.
 */
export function formatDateTime(value: string): string {
  const date = parseBackendTimestamp(value)
  return date ? date.toLocaleString() : value
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

// --- Editing a held mail (approval edit, v1) --------------------------------

/** The editable fields of a held mail as the form holds them. */
export interface EmailSendLogDraft {
  to: string
  cc: string
  bcc: string
  subject: string
  bodyText: string
  removeAttachments: number[]
}

export function draftFromEntry(entry: EmailSendLogEntry): EmailSendLogDraft {
  return {
    to: entry.to.join(', '),
    cc: entry.cc.join(', '),
    bcc: entry.bcc.join(', '),
    subject: entry.subject,
    bodyText: entry.bodyText,
    removeAttachments: [],
  }
}

/** Splits a recipient field on commas, semicolons and line breaks. */
export function parseRecipientList(text: string): string[] {
  return text.split(/[,;\n]+/).map(part => part.trim()).filter(Boolean)
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value.toLowerCase() === b[index]!.toLowerCase())
}

/**
 * The PATCH body for a draft: only fields that changed, plus the revision the
 * edit is based on. Returns null when nothing changed.
 */
export function buildEditInput(entry: EmailSendLogEntry, draft: EmailSendLogDraft): EmailSendLogEditInput | null {
  const input: EmailSendLogEditInput = { revision: entry.revision ?? 0 }
  let changed = false
  for (const field of ['to', 'cc', 'bcc'] as const) {
    const next = parseRecipientList(draft[field])
    if (!sameList(next, entry[field])) {
      input[field] = next
      changed = true
    }
  }
  if (draft.subject !== entry.subject) {
    input.subject = draft.subject
    changed = true
  }
  if (draft.bodyText !== entry.bodyText) {
    input.bodyText = draft.bodyText
    changed = true
  }
  if (draft.removeAttachments.length) {
    input.removeAttachments = [...draft.removeAttachments].sort((a, b) => a - b)
    changed = true
  }
  return changed ? input : null
}

/** First 12 hex chars of a SHA-256, enough to compare by eye. */
export function shortHash(sha256?: string): string {
  return sha256 ? sha256.slice(0, 12) : ''
}

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp']

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

/** Short type label for the attachment list (PDF, PNG, TXT …). */
export function attachmentTypeLabel(attachment: EmailSendLogAttachment): string {
  const ext = extensionOf(attachment.filename)
  if (ext) return ext.slice(1).toUpperCase()
  return attachment.contentType || '—'
}

/** Route of a held mail's frozen attachment (served only for this entry, auth required). */
export function sendLogAttachmentPath(entryId: string, index: number): string {
  return `/api/email/sent-log/${encodeURIComponent(entryId)}/attachments/${index}`
}

/**
 * Absolute URL of a signed attachment link. The link already carries its own
 * five minute token for exactly this attachment; the access JWT is never
 * added (M6), so a leaked URL (history, Referer, PDF viewer) opens nothing else.
 */
export function signedAttachmentUrl(apiBase: string, signedPath: string, download = false): string {
  const url = `${apiBase}${signedPath}`
  if (!download) return url
  return `${url}${url.includes('?') ? '&' : '?'}download=1`
}

/**
 * Shapes a held-mail attachment for the shared chat attachment viewer
 * (PDF preview, image lightbox, download card). The viewer picks the media by
 * file name, so `storedName` carries the original name; the bytes come from
 * the frozen copy — exactly what will be sent.
 */
export function toViewerAttachment(
  entryId: string,
  index: number,
  attachment: EmailSendLogAttachment,
  /** Signed link path (…?t=<link token>) from POST …/attachments/:index/link. */
  signedPath?: string,
): ChatAttachment {
  const isImage = IMAGE_EXTENSIONS.includes(extensionOf(attachment.filename))
  const urlPath = signedPath ?? sendLogAttachmentPath(entryId, index)
  return {
    kind: isImage ? 'image' : 'file',
    originalName: attachment.filename,
    storedName: attachment.filename,
    relativePath: `${entryId}/${index}`,
    urlPath,
    mimeType: attachment.contentType ?? '',
    size: attachment.size,
  }
}

/** Only frozen attachments (with a hash) can be served; older entries show metadata only. */
export function isViewableAttachment(attachment: EmailSendLogAttachment): boolean {
  return Boolean(attachment.sha256 && attachment.frozenPath)
}
