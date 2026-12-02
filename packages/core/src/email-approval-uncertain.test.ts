import BetterSqlite3 from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from './database.js'
import type { EmailAccount } from './email-account-store.js'
import type { EmailClient, EmailSendInput } from './email-client.js'
import { EmailSendUnknownOutcomeError } from './email-client.js'
import {
  createEmailSendLogEntry,
  failStaleSendingEntries,
  getEmailSendLogEntry,
  initEmailSendLogTable,
  updateEmailSendLogEntry,
} from './email-send-log.js'
import type { CreateEmailSendLogInput, EmailSendLogEntry } from './email-send-log.js'
import { clearEmailApprovalNotifiers, registerEmailApprovalNotifier } from './email-approval-notifier.js'
import { createEmailSendTool } from './email-tools.js'
import { externalActionOutcome } from './external-actions.js'
import { createEmailApprovalService, recoverStuckApprovedEmails } from './email-approval.js'

/**
 * H4: a crash (or an SMTP timeout after DATA) leaves a mail whose delivery is
 * unknown. A retry must never ship it a second time without a human having
 * been told and having confirmed, and a copy found in the Sent folder settles
 * the question without sending at all.
 */

const ACCOUNT: EmailAccount = {
  id: 'acc-1',
  name: 'Work',
  imapHost: 'imap.example.com',
  imapPort: 993,
  imapUser: 'agent@example.com',
  imapPassword: 'imap',
  smtpHost: 'smtp.example.com',
  smtpPort: 465,
  smtpUser: 'agent@example.com',
  smtpPassword: 'smtp',
  imapSecurity: 'ssl',
  smtpSecurity: 'ssl',
  allowSelfSignedCert: false,
  canSend: true,
  canManage: false,
  canDelete: false,
  canDownloadAttachments: false,
  requireApproval: true,
  allowlist: { addresses: [], domains: [] },
  folderMode: 'all',
  allowedFolders: [],
  displayName: 'Agent',
  signature: 'Sent by an AI agent',
  appendToSentFolder: true,
  allowHtml: false,
  attachmentDownloadPath: 'email-attachments',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

function makeInput(overrides: Partial<CreateEmailSendLogInput> = {}): CreateEmailSendLogInput {
  return {
    accountId: 'acc-1',
    accountName: 'Work',
    status: 'pending',
    to: ['stranger@partner.org'],
    subject: 'Quarterly numbers',
    bodyText: 'All good.',
    reason: 'Recipient outside the allowlist',
    ...overrides,
  }
}

describe('email approval — uncertain delivery (H4)', () => {
  let db: Database
  let sendMessage: ReturnType<typeof vi.fn>
  let findSentMessage: ReturnType<typeof vi.fn>

  function service() {
    return createEmailApprovalService({
      db,
      client: { sendMessage, findSentMessage } as unknown as EmailClient,
      getAccount: () => ACCOUNT,
    })
  }

  function seed(overrides: Partial<CreateEmailSendLogInput> = {}): EmailSendLogEntry {
    return createEmailSendLogEntry(db, makeInput(overrides))
  }

  /** A confirmation for exactly the attempt the human was shown (what the UIs send). */
  function seen(id: string) {
    return { confirmUncertain: true, expectedAttemptId: getEmailSendLogEntry(db, id)!.sendAttemptId }
  }

  /** The state a crash between "approved" and the SMTP result leaves behind. */
  function crashedMidSend(): EmailSendLogEntry {
    const entry = seed({ status: 'approved' })
    db.prepare('UPDATE email_send_log SET outgoing_message_id = ?, updated_at = ? WHERE id = ?')
      .run('<planned-1@example.com>', new Date(Date.now() - 60 * 60 * 1000).toISOString(), entry.id)
    return entry
  }

  beforeEach(() => {
    db = new BetterSqlite3(':memory:') as unknown as Database
    initEmailSendLogTable(db)
    sendMessage = vi.fn(async (_account: unknown, input: EmailSendInput) => ({
      messageId: input.messageId ?? '<sent-1@example.com>',
      accepted: input.to,
      rejected: [],
      appendedToSent: true,
    }))
    findSentMessage = vi.fn(async () => ({ found: false }))
    clearEmailApprovalNotifiers()
  })

  afterEach(() => {
    clearEmailApprovalNotifiers()
    db.close()
  })

  it('persists the Message-ID before the SMTP handover and sends exactly that one', async () => {
    const entry = seed()
    let storedAtSendTime: string | null | undefined
    sendMessage.mockImplementationOnce(async (_account: unknown, input: EmailSendInput) => {
      storedAtSendTime = getEmailSendLogEntry(db, entry.id)!.outgoingMessageId
      return { messageId: input.messageId!, accepted: input.to, rejected: [], appendedToSent: true }
    })

    const result = await service().approve(entry.id, { name: 'alice' })

    expect(result.ok).toBe(true)
    const input = sendMessage.mock.calls[0]![1] as EmailSendInput
    expect(input.messageId).toMatch(/^<[^@<>\s]+@example\.com>$/)
    expect(storedAtSendTime).toBe(input.messageId)
    expect(result.entry!.messageId).toBe(input.messageId)
    expect(result.entry!.sendOutcome).toBeNull()
  })

  it('marks a mail recovered after a crash as "outcome unknown", not as a plain failure', () => {
    const stuck = crashedMidSend()

    expect(recoverStuckApprovedEmails(db)).toBe(1)

    const recovered = getEmailSendLogEntry(db, stuck.id)!
    expect(recovered.status).toBe('failed')
    expect(recovered.sendOutcome).toBe('unknown')
    expect(recovered.errorMessage).toMatch(/may already have been (sent|delivered)/i)
    expect(recovered.errorMessage).not.toMatch(/retry to send it/i)
  })

  it('refuses to retry a crashed send without explicit confirmation', async () => {
    const stuck = crashedMidSend()
    const approval = service()

    const result = await approval.retry(stuck.id, { name: 'alice' })

    expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
    expect(result.ok ? '' : result.message).toMatch(/Sent folder/i)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(getEmailSendLogEntry(db, stuck.id)!.status).toBe('failed')
    expect(getEmailSendLogEntry(db, stuck.id)!.sendOutcome).toBe('unknown')
  })

  it('resends a crashed mail only after confirmation, with the same Message-ID', async () => {
    const stuck = crashedMidSend()
    const approval = service()

    const result = await approval.retry(stuck.id, { name: 'alice' }, seen(stuck.id))

    expect(result.ok).toBe(true)
    expect(result.entry!.status).toBe('sent')
    expect(result.entry!.sendOutcome).toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect((sendMessage.mock.calls[0]![1] as EmailSendInput).messageId).toBe('<planned-1@example.com>')
  })

  it('settles a crashed send as sent when the Sent folder already holds the Message-ID', async () => {
    const stuck = crashedMidSend()
    findSentMessage.mockResolvedValueOnce({ found: true, folder: 'Sent' })

    const result = await service().retry(stuck.id, { name: 'alice' }, seen(stuck.id))

    expect(result.ok).toBe(true)
    expect(result.entry!.status).toBe('sent')
    expect(result.entry!.messageId).toBe('<planned-1@example.com>')
    expect(result.entry!.sendOutcome).toBe('found_in_sent')
    expect(findSentMessage).toHaveBeenCalledWith(expect.anything(), '<planned-1@example.com>')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('still asks for confirmation when the Sent folder cannot be searched', async () => {
    const stuck = crashedMidSend()
    findSentMessage.mockRejectedValueOnce(new Error('IMAP down'))

    const result = await service().retry(stuck.id, { name: 'alice' })

    expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('treats an SMTP error after the handover as outcome unknown', async () => {
    const entry = seed()
    sendMessage.mockRejectedValueOnce(new EmailSendUnknownOutcomeError('SMTP timed out'))
    const approval = service()

    const failed = await approval.approve(entry.id, { name: 'alice' })
    expect(failed).toMatchObject({ ok: false })
    expect(failed.entry!.status).toBe('failed')
    expect(failed.entry!.sendOutcome).toBe('unknown')

    const retried = await approval.retry(entry.id, { name: 'bob' })
    expect(retried).toMatchObject({ ok: false, code: 'outcome_unknown' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps the one-click retry for failures that provably sent nothing', async () => {
    const entry = seed()
    sendMessage.mockRejectedValueOnce(new Error('SMTP connection refused'))
    const approval = service()

    await approval.approve(entry.id, { name: 'alice' })
    expect(getEmailSendLogEntry(db, entry.id)!.sendOutcome).toBeNull()

    const retried = await approval.retry(entry.id, { name: 'bob' })
    expect(retried.ok).toBe(true)
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(findSentMessage).not.toHaveBeenCalled()
  })

  it('marks direct sends stuck in "sending" as outcome unknown, so retry needs confirmation', async () => {
    const entry = seed({ status: 'sending' })
    db.prepare("UPDATE email_send_log SET updated_at = datetime('now', '-1 hour') WHERE id = ?").run(entry.id)

    expect(failStaleSendingEntries(db)).toBe(1)
    expect(getEmailSendLogEntry(db, entry.id)!.sendOutcome).toBe('unknown')

    const result = await service().retry(entry.id, { name: 'alice' })
    expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  describe('interleavings (review H4)', () => {
    type Outcome = { messageId: string; accepted: string[]; rejected: string[]; appendedToSent: boolean }
    function deferred() {
      let resolve!: (value: Outcome) => void
      let reject!: (error: unknown) => void
      const promise = new Promise<Outcome>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }
    const sentOk = (id: string): Outcome => ({ messageId: id, accepted: ['stranger@partner.org'], rejected: [], appendedToSent: true })
    /** Runs the startup recovery as if the process restarted 11 minutes later. */
    const recoverLater = () => recoverStuckApprovedEmails(db, Date.now() + 11 * 60 * 1000)
    const flush = () => new Promise(resolve => setImmediate(resolve))

    it('a late success of a superseded attempt cannot erase the doubt (recovery → confirmed retry → late success → retry fails)', async () => {
      const entry = seed()
      const first = deferred()
      const second = deferred()
      sendMessage.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
      const approval = service()
      const resolvedNotices: EmailSendLogEntry[] = []
      registerEmailApprovalNotifier({ approvalResolved: notice => { resolvedNotices.push(notice) } })

      const approving = approval.approve(entry.id, { name: 'alice' })
      await flush()
      expect(recoverLater()).toBe(1)
      expect(getEmailSendLogEntry(db, entry.id)!.sendOutcome).toBe('unknown')

      const retrying = approval.retry(entry.id, { name: 'bob' }, seen(entry.id))
      await flush()
      await flush()
      expect(sendMessage).toHaveBeenCalledTimes(2)

      first.resolve(sentOk('<planned@example.com>'))
      // The superseded attempt's success does not land and is not reported as
      // the entry's result: the row belongs to the retry.
      const late = await approving
      expect(late).toMatchObject({ ok: false, code: 'superseded' })
      expect(resolvedNotices).toHaveLength(0)
      expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('approved')

      second.reject(new Error('SMTP connection refused'))
      await retrying

      const after = getEmailSendLogEntry(db, entry.id)!
      expect(after.status).toBe('failed')
      expect(after.sendOutcome).toBe('unknown')
      // The retry's final state closes the approval cards exactly once.
      expect(resolvedNotices.map(notice => notice.status)).toEqual(['failed'])

      const unconfirmed = await approval.retry(entry.id, { name: 'carol' })
      expect(unconfirmed).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(sendMessage).toHaveBeenCalledTimes(2)
    })

    it('a late success of the recovered attempt itself settles the entry as sent', async () => {
      const entry = seed()
      const first = deferred()
      sendMessage.mockImplementationOnce(() => first.promise)

      const approving = service().approve(entry.id, { name: 'alice' })
      await flush()
      expect(recoverLater()).toBe(1)

      first.resolve(sentOk('<planned@example.com>'))
      await approving

      const after = getEmailSendLogEntry(db, entry.id)!
      expect(after.status).toBe('sent')
      expect(after.sendOutcome).toBeNull()
    })

    it('a late failure of a superseded attempt cannot overwrite "sent"', async () => {
      const entry = seed()
      const first = deferred()
      sendMessage.mockImplementationOnce(() => first.promise)
      const approval = service()

      const approving = approval.approve(entry.id, { name: 'alice' })
      await flush()
      recoverLater()
      const retried = await approval.retry(entry.id, { name: 'bob' }, seen(entry.id))
      expect(retried.entry!.status).toBe('sent')

      first.reject(new EmailSendUnknownOutcomeError('SMTP timed out'))
      await approving

      const after = getEmailSendLogEntry(db, entry.id)!
      expect(after.status).toBe('sent')
      expect(after.sendOutcome).toBeNull()
    })

    it('a late definite failure of the recovered attempt keeps the "unknown" flag', async () => {
      const entry = seed()
      const first = deferred()
      sendMessage.mockImplementationOnce(() => first.promise)

      const approving = service().approve(entry.id, { name: 'alice' })
      await flush()
      recoverLater()
      first.reject(new Error('SMTP connection refused'))
      await approving

      expect(getEmailSendLogEntry(db, entry.id)!.sendOutcome).toBe('unknown')
    })

    it('two confirmed retries at the same time send only once', async () => {
      const stuck = crashedMidSend()
      const approval = service()

      const results = await Promise.all([
        approval.retry(stuck.id, { name: 'alice' }, seen(stuck.id)),
        approval.retry(stuck.id, { name: 'bob' }, seen(stuck.id)),
      ])

      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(results.filter(result => result.ok)).toHaveLength(1)
      expect(results.find(result => !result.ok)).toMatchObject({ code: 'not_retryable' })
    })

    it('a Sent-folder hit cannot settle a mail a confirmed retry is sending right now', async () => {
      const stuck = crashedMidSend()
      const pending = deferred()
      sendMessage.mockImplementationOnce(() => pending.promise)
      let releaseLookup!: () => void
      // bob's search hangs while alice confirms and her retry is on the wire
      findSentMessage
        .mockImplementationOnce(() => new Promise(resolve => { releaseLookup = () => resolve({ found: true, folder: 'Sent' }) }))
        .mockResolvedValueOnce({ found: false })
      const approval = service()

      const looking = approval.retry(stuck.id, { name: 'bob' })
      await flush()
      const confirmed = approval.retry(stuck.id, { name: 'alice' }, seen(stuck.id))
      await flush()
      await flush()
      expect(sendMessage).toHaveBeenCalledTimes(1)
      releaseLookup()
      const lookResult = await looking
      expect(lookResult).toMatchObject({ ok: false, code: 'not_retryable' })
      expect(getEmailSendLogEntry(db, stuck.id)!.status).toBe('approved')

      pending.resolve(sentOk('<planned-1@example.com>'))
      await confirmed
      expect(getEmailSendLogEntry(db, stuck.id)!.status).toBe('sent')
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('an entry that turns unknown between check and claim is not sent without confirmation', async () => {
      const entry = seed({ status: 'failed' })
      const approval = service()
      // The check sees a plain failure; the claim must still refuse once it is unknown.
      const original = db.prepare.bind(db)
      let flipped = false
      vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        if (!flipped && sql.includes("send_attempt_id = ?") && sql.includes("status IN")) {
          flipped = true
          original("UPDATE email_send_log SET send_outcome = 'unknown' WHERE id = ?").run(entry.id)
        }
        return original(sql)
      }) as typeof db.prepare)

      const result = await approval.retry(entry.id, { name: 'alice' })

      expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('a confirmation given for a plain failure does not cover an attempt that turns unknown before the claim: it is searched for first', async () => {
      const entry = seed({ status: 'failed' })
      db.prepare('UPDATE email_send_log SET outgoing_message_id = ? WHERE id = ?').run('<planned-race@example.com>', entry.id)
      findSentMessage.mockResolvedValue({ found: true, folder: 'Sent' })
      const approval = service()
      const original = db.prepare.bind(db)
      let flipped = false
      vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        if (!flipped && sql.includes("send_attempt_id = ?") && sql.includes("status IN")) {
          flipped = true
          original("UPDATE email_send_log SET send_outcome = 'unknown' WHERE id = ?").run(entry.id)
        }
        return original(sql)
      }) as typeof db.prepare)

      const result = await approval.retry(entry.id, { name: 'alice' }, seen(entry.id))

      expect(findSentMessage).toHaveBeenCalledTimes(1)
      expect(findSentMessage.mock.calls[0]![1]).toBe('<planned-race@example.com>')
      expect(sendMessage).not.toHaveBeenCalled()
      expect(result).toMatchObject({ ok: true })
      expect(getEmailSendLogEntry(db, entry.id)).toMatchObject({ status: 'sent', sendOutcome: 'found_in_sent' })
    })

    it('a confirmation given for a plain failure is not reused when the raced-in unknown attempt is not in the Sent folder', async () => {
      const entry = seed({ status: 'failed' })
      db.prepare('UPDATE email_send_log SET outgoing_message_id = ? WHERE id = ?').run('<planned-race@example.com>', entry.id)
      const approval = service()
      const original = db.prepare.bind(db)
      let flipped = false
      vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        if (!flipped && sql.includes("send_attempt_id = ?") && sql.includes("status IN")) {
          flipped = true
          original("UPDATE email_send_log SET send_outcome = 'unknown' WHERE id = ?").run(entry.id)
        }
        return original(sql)
      }) as typeof db.prepare)

      const result = await approval.retry(entry.id, { name: 'alice' }, seen(entry.id))

      expect(findSentMessage).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('a superseded approve is resolved exactly once, after the Sent-folder hit of the retry', async () => {
      const entry = seed({ status: 'pending' })
      const first = deferred()
      sendMessage.mockImplementationOnce(() => first.promise)
      const approval = service()
      const resolvedNotices: EmailSendLogEntry[] = []
      registerEmailApprovalNotifier({ approvalResolved: notice => { resolvedNotices.push(notice) } })

      const approving = approval.approve(entry.id, { name: 'alice' })
      await flush()
      expect(recoverLater()).toBe(1)
      findSentMessage.mockResolvedValueOnce({ found: true, folder: 'Sent' })
      expect(await approval.retry(entry.id, { name: 'bob' })).toMatchObject({ ok: true, entry: { status: 'sent' } })

      first.resolve(sentOk('<planned@example.com>'))
      expect(await approving).toMatchObject({ ok: false, code: 'superseded' })
      expect(resolvedNotices.map(notice => notice.status)).toEqual(['sent'])
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('a superseded approve whose retry hangs is resolved once a later unconfirmed retry reports "unknown"', async () => {
      const entry = seed({ status: 'pending' })
      const first = deferred()
      const second = deferred()
      sendMessage.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
      const approval = service()
      const resolvedNotices: EmailSendLogEntry[] = []
      registerEmailApprovalNotifier({ approvalResolved: notice => { resolvedNotices.push(notice) } })

      const approving = approval.approve(entry.id, { name: 'alice' })
      await flush()
      expect(recoverLater()).toBe(1)
      void approval.retry(entry.id, { name: 'bob' }, seen(entry.id))
      await flush()
      await flush()
      first.resolve(sentOk('<planned@example.com>'))
      expect(await approving).toMatchObject({ ok: false, code: 'superseded' })
      expect(resolvedNotices).toHaveLength(0)

      // The retry hangs too and is recovered; an unconfirmed retry only reports.
      db.prepare('UPDATE email_send_log SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), entry.id)
      expect(recoverLater()).toBe(1)
      expect(await approval.retry(entry.id, { name: 'carol' })).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(resolvedNotices.map(notice => notice.status)).toEqual(['failed'])
      expect(sendMessage).toHaveBeenCalledTimes(2)
      second.resolve(sentOk('<planned@example.com>'))
      await flush()
    })

    it('an unconfirmed retry overtaken during its Sent search leaves the approval to the confirmed retry', async () => {
      const entry = seed({ status: 'pending' })
      const first = deferred()
      const second = deferred()
      const third = deferred()
      sendMessage
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise)
        .mockImplementationOnce(() => third.promise)
      const approval = service()
      const resolvedNotices: EmailSendLogEntry[] = []
      registerEmailApprovalNotifier({ approvalResolved: notice => { resolvedNotices.push(notice) } })

      const approving = approval.approve(entry.id, { name: 'alice' })
      await flush()
      expect(recoverLater()).toBe(1)
      void approval.retry(entry.id, { name: 'bob' }, seen(entry.id))
      await flush()
      await flush()
      first.resolve(sentOk('<planned@example.com>'))
      expect(await approving).toMatchObject({ ok: false, code: 'superseded' })
      db.prepare('UPDATE email_send_log SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), entry.id)
      expect(recoverLater()).toBe(1)

      // Retry A searches slowly; confirmed retry B takes the entry over meanwhile.
      let finishSearchA!: (value: { found: boolean }) => void
      findSentMessage.mockImplementationOnce(() => new Promise(resolve => { finishSearchA = resolve }))
      const retryA = approval.retry(entry.id, { name: 'carol' })
      await flush()
      const retryB = approval.retry(entry.id, { name: 'dave' }, seen(entry.id))
      await flush()
      await flush()
      expect(sendMessage).toHaveBeenCalledTimes(3)
      finishSearchA({ found: false })
      expect(await retryA).toMatchObject({ ok: false, code: 'not_retryable', entry: { status: 'approved' } })
      expect(resolvedNotices).toHaveLength(0)

      third.resolve(sentOk('<planned@example.com>'))
      expect(await retryB).toMatchObject({ ok: true, entry: { status: 'sent' } })
      expect(resolvedNotices.map(notice => notice.status)).toEqual(['sent'])
      second.resolve(sentOk('<planned@example.com>'))
      await flush()
    })

    it('an unconfirmed retry searches again when a newer attempt ended "unknown" during its search', async () => {
      const entry = seed({ status: 'failed' })
      db.prepare("UPDATE email_send_log SET outgoing_message_id = ?, send_outcome = 'unknown' WHERE id = ?").run('<planned@example.com>', entry.id)
      const approval = service()
      let finishSearchA!: (value: { found: boolean }) => void
      findSentMessage.mockImplementationOnce(() => new Promise(resolve => { finishSearchA = resolve }))
      const retryA = approval.retry(entry.id, { name: 'carol' })
      await flush()

      sendMessage.mockRejectedValueOnce(new EmailSendUnknownOutcomeError('SMTP timed out'))
      expect(await approval.retry(entry.id, { name: 'dave' }, seen(entry.id))).toMatchObject({ ok: false })
      expect(getEmailSendLogEntry(db, entry.id)).toMatchObject({ status: 'failed', sendOutcome: 'unknown' })

      finishSearchA({ found: false })
      expect(await retryA).toMatchObject({ ok: false, code: 'outcome_unknown', entry: { status: 'failed', sendOutcome: 'unknown' } })
      expect(findSentMessage).toHaveBeenCalledTimes(3)
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('an ordinary retry after a reported failure sends no second approval notice', async () => {
      const entry = seed({ status: 'pending' })
      sendMessage.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET', syscall: 'connect' }))
      const approval = service()
      const resolvedNotices: EmailSendLogEntry[] = []
      registerEmailApprovalNotifier({ approvalResolved: notice => { resolvedNotices.push(notice) } })

      expect(await approval.approve(entry.id, { name: 'alice' })).toMatchObject({ ok: false })
      expect(resolvedNotices.map(notice => notice.status)).toEqual(['failed'])
      sendMessage.mockResolvedValueOnce(sentOk('<planned@example.com>'))
      expect(await approval.retry(entry.id, { name: 'alice' })).toMatchObject({ ok: true })
      expect(resolvedNotices).toHaveLength(1)
    })

    it('a Sent-folder hit for an older attempt cannot settle a newer unknown attempt that took over during the search', async () => {
      const entry = seed({ status: 'failed' })
      db.prepare("UPDATE email_send_log SET send_outcome = 'unknown', outgoing_message_id = ?, send_attempt_id = 'attempt-old' WHERE id = ?")
        .run('<planned-old@example.com>', entry.id)
      let releaseLookup!: () => void
      findSentMessage
        .mockImplementationOnce(() => new Promise(resolve => { releaseLookup = () => resolve({ found: true, folder: 'Sent' }) }))
        .mockResolvedValueOnce({ found: false })
      const approval = service()

      const looking = approval.retry(entry.id, { name: 'bob' })
      await flush()
      // Meanwhile a newer confirmed attempt took the entry over and ended unknown too.
      db.prepare("UPDATE email_send_log SET send_attempt_id = 'attempt-new', outgoing_message_id = ? WHERE id = ?")
        .run('<planned-new@example.com>', entry.id)
      releaseLookup()
      const result = await looking

      expect(findSentMessage).toHaveBeenCalledTimes(2)
      expect(findSentMessage.mock.calls[1]![1]).toBe('<planned-new@example.com>')
      expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(getEmailSendLogEntry(db, entry.id)).toMatchObject({ status: 'failed', sendOutcome: 'unknown' })
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('direct send: a late failure of a superseded tool attempt is reported as not recorded', async () => {
      const directAccount: EmailAccount = { ...ACCOUNT, allowlist: { addresses: [], domains: ['partner.org'] } }
      const toolSend = deferred()
      sendMessage.mockImplementationOnce(() => toolSend.promise)
      const client = { sendMessage, findSentMessage } as unknown as EmailClient
      const tool = createEmailSendTool({
        client,
        listAccounts: () => [{ id: directAccount.id, name: directAccount.name }],
        getAccount: () => directAccount,
        workspaceDir: () => process.cwd(),
        logSend: input => createEmailSendLogEntry(db, input),
        updateSend: (id, input, conditions) => updateEmailSendLogEntry(db, id, input, conditions),
      })

      const sending = tool.execute('c1', { to: ['stranger@partner.org'], subject: 'Direct', body: 'Hello' })
      await flush()
      const id = (db.prepare('SELECT id FROM email_send_log').get() as { id: string }).id
      failStaleSendingEntries(db, { now: () => Date.now() + 60 * 60 * 1000 })
      const approval = createEmailApprovalService({ db, client, getAccount: () => directAccount })
      expect(await approval.retry(id, { name: 'alice' }, seen(id))).toMatchObject({ ok: true })

      toolSend.reject(new EmailSendUnknownOutcomeError('timeout after DATA'))
      const toolText = ((await sending) as { content: { text?: string }[] }).content.map(part => part.text ?? '').join('')
      expect(toolText).toContain('newer send attempt')
      const toolDetails = ((await sending) as { details: Record<string, unknown> }).details
      expect(toolDetails).toMatchObject({ notRecorded: true, error: true, outcome: 'unknown' })
      expect(toolDetails).not.toHaveProperty('status')
      expect(externalActionOutcome('email_send', { details: toolDetails }, true)).toBe('outcome unknown, check send log')
      expect(getEmailSendLogEntry(db, id)).toMatchObject({ status: 'sent', sendOutcome: null })
    })

    it('direct send end to end: tool on the wire → stale sweep → confirmed retry → late tool success does not overwrite the retry', async () => {
      const directAccount: EmailAccount = { ...ACCOUNT, allowlist: { addresses: [], domains: ['partner.org'] } }
      const toolSend = deferred()
      const retrySend = deferred()
      sendMessage.mockImplementationOnce(() => toolSend.promise).mockImplementationOnce(() => retrySend.promise)
      const client = { sendMessage, findSentMessage } as unknown as EmailClient
      const tool = createEmailSendTool({
        client,
        listAccounts: () => [{ id: directAccount.id, name: directAccount.name }],
        getAccount: () => directAccount,
        workspaceDir: () => process.cwd(),
        logSend: input => createEmailSendLogEntry(db, input),
        updateSend: (id, input, conditions) => updateEmailSendLogEntry(db, id, input, conditions),
      })

      const sending = tool.execute('c1', { to: ['stranger@partner.org'], subject: 'Direct', body: 'Hello' })
      await flush()
      expect(sendMessage).toHaveBeenCalledTimes(1)
      const id = (db.prepare('SELECT id FROM email_send_log').get() as { id: string }).id
      const planned = getEmailSendLogEntry(db, id)!.outgoingMessageId
      expect(planned).toBeTruthy()
      expect((sendMessage.mock.calls[0]![1] as EmailSendInput).messageId).toBe(planned)

      expect(failStaleSendingEntries(db, { now: () => Date.now() + 60 * 60 * 1000 })).toBe(1)
      expect(getEmailSendLogEntry(db, id)).toMatchObject({ status: 'failed', sendOutcome: 'unknown' })

      const approval = createEmailApprovalService({ db, client, getAccount: () => directAccount })
      expect(await approval.retry(id, { name: 'alice' })).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(findSentMessage).toHaveBeenCalledWith(expect.anything(), planned)
      expect(sendMessage).toHaveBeenCalledTimes(1)

      const retrying = approval.retry(id, { name: 'alice' }, seen(id))
      await flush()
      await flush()
      expect(sendMessage).toHaveBeenCalledTimes(2)
      expect((sendMessage.mock.calls[1]![1] as EmailSendInput).messageId).toBe(planned)

      toolSend.resolve(sentOk(planned!))
      const toolResult = await sending
      const toolText = (toolResult as { content: { text?: string }[] }).content.map(part => part.text ?? '').join('')
      expect(toolText).toContain('newer send attempt')
      expect(getEmailSendLogEntry(db, id)!.status).toBe('approved')

      retrySend.reject(new Error('SMTP connection refused'))
      await retrying
      // The retry failed definitively, but the doubt about the first attempt stays.
      expect(getEmailSendLogEntry(db, id)).toMatchObject({ status: 'failed', sendOutcome: 'unknown' })
      expect(await approval.retry(id, { name: 'bob' })).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(sendMessage).toHaveBeenCalledTimes(2)
    })

    it('direct send: a late success after the stale sweep clears "unknown", a stale attempt token writes nothing', () => {
      const entry = seed({ status: 'sending', sendAttemptId: 'attempt-1' })
      db.prepare("UPDATE email_send_log SET updated_at = datetime('now', '-1 hour') WHERE id = ?").run(entry.id)
      failStaleSendingEntries(db)
      expect(getEmailSendLogEntry(db, entry.id)!.sendOutcome).toBe('unknown')

      updateEmailSendLogEntry(db, entry.id, { status: 'sent', sendOutcome: null }, { attemptId: 'attempt-other', fromStatus: ['sending', 'failed'] })
      expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('failed')

      updateEmailSendLogEntry(db, entry.id, { status: 'sent', sendOutcome: null }, { attemptId: 'attempt-1', fromStatus: ['sending', 'failed'] })
      const after = getEmailSendLogEntry(db, entry.id)!
      expect(after.status).toBe('sent')
      expect(after.sendOutcome).toBeNull()
    })
  })

  describe('confirmation bound to the attempt the human saw (review APP-4aaa43a)', () => {
    it('A shown, B ends unknown, confirmation for A sends nothing and reports B', async () => {
      const entry = seed()
      sendMessage.mockRejectedValue(new EmailSendUnknownOutcomeError('SMTP timed out after DATA'))
      const approval = service()

      expect(await approval.approve(entry.id, { name: 'alice' })).toMatchObject({ ok: false })
      // What alice's dialog shows: attempt A, delivery unknown.
      const shownA = getEmailSendLogEntry(db, entry.id)!
      expect(shownA.sendOutcome).toBe('unknown')

      // Meanwhile bob confirms A on another device; his attempt B also ends unknown.
      expect(await approval.retry(entry.id, { name: 'bob' }, seen(entry.id))).toMatchObject({ ok: false })
      expect(sendMessage).toHaveBeenCalledTimes(2)
      findSentMessage.mockClear()

      // alice's confirmation still names A: no send, B is searched and reported.
      const result = await approval.retry(entry.id, { name: 'alice' }, { confirmUncertain: true, expectedAttemptId: shownA.sendAttemptId })
      expect(sendMessage).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
      const current = getEmailSendLogEntry(db, entry.id)!
      expect(shownA.sendAttemptId).toEqual(expect.any(String))
      expect(current.sendAttemptId).toEqual(expect.any(String))
      expect(current.sendAttemptId).not.toBe(shownA.sendAttemptId)
      expect(result.entry!.sendAttemptId).toBe(current.sendAttemptId)
      expect(findSentMessage).toHaveBeenCalledTimes(1)

      // A confirmation for B (the attempt now shown) does send.
      sendMessage.mockReset()
      sendMessage.mockImplementation(async (_account: unknown, input: EmailSendInput) => ({
        messageId: input.messageId!, accepted: input.to, rejected: [], appendedToSent: true,
      }))
      const confirmedB = await approval.retry(entry.id, { name: 'alice' }, { confirmUncertain: true, expectedAttemptId: result.entry!.sendAttemptId })
      expect(confirmedB).toMatchObject({ ok: true })
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('a confirmation without the attempt it was given for sends nothing', async () => {
      const stuck = crashedMidSend()
      recoverStuckApprovedEmails(db, Date.now() + 11 * 60 * 1000)

      const result = await service().retry(stuck.id, { name: 'alice' }, { confirmUncertain: true })

      expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('B ends unknown during the Sent search of a confirmation for A: the claim refuses, nothing sent for A', async () => {
      const entry = seed()
      sendMessage.mockRejectedValueOnce(new EmailSendUnknownOutcomeError('SMTP timed out after DATA'))
      const approval = service()
      await approval.approve(entry.id, { name: 'alice' })
      const shownA = getEmailSendLogEntry(db, entry.id)!

      let releaseLookup!: () => void
      findSentMessage
        .mockImplementationOnce(() => new Promise(resolve => { releaseLookup = () => resolve({ found: false }) }))
      const confirmingA = approval.retry(entry.id, { name: 'alice' }, { confirmUncertain: true, expectedAttemptId: shownA.sendAttemptId })
      await new Promise(resolve => setImmediate(resolve))

      // B: bob's confirmed attempt ends unknown while alice's search hangs.
      sendMessage.mockRejectedValueOnce(new EmailSendUnknownOutcomeError('SMTP timed out after DATA'))
      expect(await approval.retry(entry.id, { name: 'bob' }, seen(entry.id))).toMatchObject({ ok: false })
      expect(sendMessage).toHaveBeenCalledTimes(2)

      releaseLookup()
      const result = await confirmingA
      expect(result).toMatchObject({ ok: false, code: 'outcome_unknown' })
      expect(sendMessage).toHaveBeenCalledTimes(2)
      expect(result.entry!.sendAttemptId).toBe(getEmailSendLogEntry(db, entry.id)!.sendAttemptId)
    })
  })

  describe('confirmation never covers an attempt that failed plainly (review 74784de2)', () => {
    it('A and then B fail with a known error: a confirmation naming A sends nothing', async () => {
      const entry = seed()
      sendMessage.mockRejectedValueOnce(new Error('550 mailbox unavailable'))
      const approval = service()
      await approval.approve(entry.id, { name: 'alice' })
      const shownA = getEmailSendLogEntry(db, entry.id)!
      expect(shownA.status).toBe('failed')
      expect(shownA.sendOutcome).toBeNull()

      // bob retries; his attempt B fails with a known error as well.
      sendMessage.mockRejectedValueOnce(new Error('550 mailbox unavailable'))
      expect(await approval.retry(entry.id, { name: 'bob' })).toMatchObject({ ok: false })
      expect(sendMessage).toHaveBeenCalledTimes(2)
      const afterB = getEmailSendLogEntry(db, entry.id)!
      expect(afterB.sendAttemptId).not.toBe(shownA.sendAttemptId)

      // alice's confirmation names A: it must not fall back to a plain retry of B.
      const result = await approval.retry(entry.id, { name: 'alice' }, { confirmUncertain: true, expectedAttemptId: shownA.sendAttemptId })
      expect(result).toMatchObject({ ok: false, code: 'superseded' })
      expect(sendMessage).toHaveBeenCalledTimes(2)
      expect(result.entry!.sendAttemptId).toBe(afterB.sendAttemptId)
      expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('failed')

      // A confirmation naming B (the attempt now shown) is a valid retry.
      sendMessage.mockReset()
      sendMessage.mockImplementation(async (_account: unknown, input: EmailSendInput) => ({
        messageId: input.messageId!, accepted: input.to, rejected: [], appendedToSent: true,
      }))
      expect(await approval.retry(entry.id, { name: 'alice' }, { confirmUncertain: true, expectedAttemptId: afterB.sendAttemptId }))
        .toMatchObject({ ok: true })
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('a confirmation for a plainly failed entry without the attempt id sends nothing', async () => {
      const entry = seed()
      sendMessage.mockRejectedValueOnce(new Error('550 mailbox unavailable'))
      const approval = service()
      await approval.approve(entry.id, { name: 'alice' })

      const result = await approval.retry(entry.id, { name: 'alice' }, { confirmUncertain: true })
      expect(result).toMatchObject({ ok: false, code: 'superseded' })
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  describe('rollback guard (review H4)', () => {
    /** The exact retry claim of the image before H4 (no attempt token, no outcome check). */
    const oldImageRetryClaim = (id: string) =>
      db.prepare("UPDATE email_send_log SET status = ?, updated_at = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status IN (?)")
        .run('approved', new Date().toISOString(), 'old-image', new Date().toISOString(), id, 'failed')

    it('the database refuses an old-image retry of an "outcome unknown" entry', () => {
      const stuck = crashedMidSend()
      recoverStuckApprovedEmails(db)

      expect(() => oldImageRetryClaim(stuck.id)).toThrow(/delivery of this email is unknown/)
      expect(getEmailSendLogEntry(db, stuck.id)!.status).toBe('failed')
    })

    it('the database still lets an old image retry a plain failure', () => {
      const entry = seed({ status: 'failed' })
      expect(oldImageRetryClaim(entry.id).changes).toBe(1)
    })
  })

  it('adds the new columns to an existing table without touching old rows', () => {
    const legacy = new BetterSqlite3(':memory:') as unknown as Database
    initEmailSendLogTable(legacy)
    legacy.exec('DROP TRIGGER email_send_log_unknown_outcome_guard')
    legacy.exec('ALTER TABLE email_send_log DROP COLUMN send_outcome')
    legacy.exec('ALTER TABLE email_send_log DROP COLUMN outgoing_message_id')
    legacy.exec('ALTER TABLE email_send_log DROP COLUMN send_attempt_id')
    const old = createEmailSendLogEntryLegacy(legacy)

    initEmailSendLogTable(legacy)

    const entry = getEmailSendLogEntry(legacy, old)!
    expect(entry.sendOutcome).toBeNull()
    expect(entry.outgoingMessageId).toBeNull()
    legacy.close()
  })
})

function createEmailSendLogEntryLegacy(db: Database): string {
  db.prepare(
    `INSERT INTO email_send_log (id, account_id, account_name, status, subject, body_text)
     VALUES ('legacy-1', 'acc-1', 'Work', 'failed', 'Old', 'Body')`,
  ).run()
  return 'legacy-1'
}
