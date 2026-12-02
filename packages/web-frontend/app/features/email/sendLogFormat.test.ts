import { describe, expect, it } from 'vitest'
import type { EmailSendLogEntry } from '~/api/email'
import { attachmentMedia } from '~/utils/attachmentMedia'
import {
  signedAttachmentUrl,
  buildEditInput,
  confirmedRetryOptions,
  draftFromEntry,
  isStaleSending,
  isUncertainDelivery,
  isViewableAttachment,
  parseRecipientList,
  SENDING_STALE_MS,
  shortHash,
  toViewerAttachment,
} from './sendLogFormat'

/**
 * Review finding M4: a row stuck at `sending` must be visible as such. The
 * status is written before the SMTP handover, so an old one means the process
 * died mid-send and nobody knows whether the mail went out.
 */
describe('isStaleSending', () => {
  const now = Date.parse('2026-09-26T12:00:00Z')

  function stamp(msAgo: number): string {
    // Backend timestamps arrive as naked UTC ("YYYY-MM-DD HH:MM:SS").
    return new Date(now - msAgo).toISOString().replace('T', ' ').slice(0, 19)
  }

  it('warns about a sending entry older than 15 minutes', () => {
    expect(isStaleSending({ status: 'sending', updatedAt: stamp(SENDING_STALE_MS + 60_000) }, now)).toBe(true)
  })

  it('stays quiet for a fresh send in progress', () => {
    expect(isStaleSending({ status: 'sending', updatedAt: stamp(30_000) }, now)).toBe(false)
  })

  it('falls back to createdAt when the entry was never updated', () => {
    expect(isStaleSending({ status: 'sending', createdAt: stamp(60 * 60 * 1000) }, now)).toBe(true)
  })

  it('ignores every other status', () => {
    expect(isStaleSending({ status: 'failed', updatedAt: stamp(60 * 60 * 1000) }, now)).toBe(false)
    expect(isStaleSending({ status: 'sent', updatedAt: stamp(60 * 60 * 1000) }, now)).toBe(false)
    expect(isStaleSending({ status: 'pending', updatedAt: stamp(60 * 60 * 1000) }, now)).toBe(false)
  })
})

function heldEntry(overrides: Partial<EmailSendLogEntry> = {}): EmailSendLogEntry {
  return {
    id: 'log-1', accountId: 'a', accountName: 'Work', status: 'pending',
    to: ['boss@example.com'], cc: [], bcc: [], subject: 'Report', bodyText: 'Hi', bodyHtml: null,
    attachments: [
      { filename: 'report.pdf', size: 1234, contentType: 'application/pdf', sha256: 'a'.repeat(64), frozenPath: 'b/0' },
      { filename: 'photo.JPG', size: 10, sha256: 'c'.repeat(64), frozenPath: 'b/1' },
      { filename: 'legacy.txt', size: 3 },
    ],
    inReplyTo: null, references: [], reason: null, errorMessage: null, messageId: null, sessionId: null,
    decidedBy: null, decidedAt: null, sentAt: null, revision: 2, createdAt: '', updatedAt: '',
    ...overrides,
  }
}

describe('approval edit helpers', () => {
  it('splits recipient fields on commas, semicolons and newlines', () => {
    expect(parseRecipientList(' a@x.de, b@y.de;\nc@z.de ,, ')).toEqual(['a@x.de', 'b@y.de', 'c@z.de'])
  })

  it('returns null for an untouched draft', () => {
    const entry = heldEntry()
    expect(buildEditInput(entry, draftFromEntry(entry))).toBeNull()
  })

  it('sends only changed fields and the revision the edit is based on', () => {
    const entry = heldEntry()
    const draft = { ...draftFromEntry(entry), to: 'boss@example.com, new@partner.org', bodyText: 'Edited', removeAttachments: [2, 0] }
    expect(buildEditInput(entry, draft)).toEqual({
      revision: 2,
      to: ['boss@example.com', 'new@partner.org'],
      bodyText: 'Edited',
      removeAttachments: [0, 2],
    })
  })

  it('shapes a frozen PDF and image for the shared viewer, served from the entry route', () => {
    const entry = heldEntry()
    const pdf = toViewerAttachment(entry.id, 0, entry.attachments[0]!)
    expect(pdf.urlPath).toBe('/api/email/sent-log/log-1/attachments/0')
    expect(attachmentMedia(pdf)).toBe('pdf')
    const image = toViewerAttachment(entry.id, 1, entry.attachments[1]!)
    expect(image.kind).toBe('image')
    expect(attachmentMedia(image)).toBe('image')
  })

  it('uses the signed link path for the viewer and never carries the access token (M6)', () => {
    const entry = heldEntry()
    const signed = '/api/email/sent-log/log-1/attachments/0?t=mail-att.v1.abc.0.123.sig'
    const pdf = toViewerAttachment(entry.id, 0, entry.attachments[0]!, signed)
    expect(pdf.urlPath).toBe(signed)
    expect(attachmentMedia(pdf)).toBe('pdf')
    expect(signedAttachmentUrl('https://api.example', signed)).toBe(`https://api.example${signed}`)
    expect(signedAttachmentUrl('https://api.example', signed, true)).toBe(`https://api.example${signed}&download=1`)
    expect(signedAttachmentUrl('', '/x/attachments/0', true)).toBe('/x/attachments/0?download=1')
    expect(signedAttachmentUrl('https://api.example', signed, true)).not.toContain('token=')
  })

  it('only offers the viewer for frozen attachments and shortens the hash', () => {
    const entry = heldEntry()
    expect(entry.attachments.map(isViewableAttachment)).toEqual([true, true, false])
    expect(shortHash(entry.attachments[0]!.sha256)).toBe('aaaaaaaaaaaa')
    expect(shortHash(undefined)).toBe('')
  })
})

/**
 * H4: a send that broke off after the handover may already be out. The UI
 * must not offer its one-click resend for such an entry.
 */
describe('isUncertainDelivery', () => {
  it('flags a failed entry whose outcome is unknown', () => {
    expect(isUncertainDelivery({ status: 'failed', sendOutcome: 'unknown' })).toBe(true)
  })

  it('leaves plain failures, settled and old entries alone', () => {
    expect(isUncertainDelivery({ status: 'failed', sendOutcome: null })).toBe(false)
    expect(isUncertainDelivery({ status: 'failed' })).toBe(false)
    expect(isUncertainDelivery({ status: 'sent', sendOutcome: 'found_in_sent' })).toBe(false)
    expect(isUncertainDelivery(null)).toBe(false)
  })
})

/**
 * Review APP-4aaa43a: a confirmed resend names the attempt the dialog showed,
 * so the server never applies it to a newer attempt.
 */
describe('confirmed resend is bound to the shown attempt', () => {
  it('carries the sendAttemptId of the shown entry', () => {
    expect(confirmedRetryOptions({ sendAttemptId: 'attempt-A' })).toEqual({ confirmUncertain: true, expectedAttemptId: 'attempt-A' })
  })

  it('names "no attempt" explicitly when the shown entry had none', () => {
    expect(confirmedRetryOptions({ sendAttemptId: null })).toEqual({ confirmUncertain: true, expectedAttemptId: null })
  })

  it('leaves a missing attempt id undefined instead of binding to null', () => {
    expect(confirmedRetryOptions({}).expectedAttemptId).toBeUndefined()
    expect(confirmedRetryOptions(null).expectedAttemptId).toBeUndefined()
  })
})
