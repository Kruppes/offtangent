import { describe, expect, it } from 'vitest'
import type { EmailSendLogEntry } from '@axiom/core'
import { formatEmailApprovalResolution } from './email-approval.js'

function entry(overrides: Partial<EmailSendLogEntry> = {}): EmailSendLogEntry {
  return {
    id: 'log-1',
    accountId: 'acc-1',
    accountName: 'Work',
    status: 'failed',
    to: ['partner@example.org'],
    cc: [],
    bcc: [],
    subject: 'Offer',
    bodyText: 'Hello',
    bodyHtml: null,
    attachments: [],
    inReplyTo: null,
    references: [],
    reason: null,
    errorMessage: 'Connection refused',
    messageId: null,
    sessionId: null,
    decidedBy: 'bob',
    decidedAt: '2026-11-20T10:00:00.000Z',
    sentAt: null,
    revision: 0,
    sendOutcome: null,
    outgoingMessageId: null,
    sendAttemptId: null,
    createdAt: '2026-11-20T09:59:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
    ...overrides,
  }
}

describe('formatEmailApprovalResolution', () => {
  it('reports a plain failure as failed', () => {
    const text = formatEmailApprovalResolution(entry())
    expect(text).toContain('sending failed')
    expect(text).not.toContain('delivery unclear')
  })

  it('says delivery is unclear when the mail may already be out (H4)', () => {
    const text = formatEmailApprovalResolution(entry({
      sendOutcome: 'unknown',
      errorMessage: 'Sending was interrupted before the result was known',
    }))
    expect(text).toContain('delivery unclear')
    expect(text).toContain('may already have been sent')
    expect(text).toContain('Check the Sent folder')
    expect(text).not.toContain('sending failed')
  })
})
