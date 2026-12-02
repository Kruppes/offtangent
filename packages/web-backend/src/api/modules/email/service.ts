import type { Readable } from 'node:stream'
import {
  countEmailSendLog,
  createEmailAccount,
  createEmailApprovalService,
  createEmailClient,
  deleteEmailAccount,
  getEmailAccount,
  getEmailAccountDecrypted,
  getEmailSendLogEntry,
  listEmailAccounts,
  listEmailSendLog,
  listEmailSendLogEdits,
  openVerifiedFrozenEmailAttachment,
  updateEmailAccount,
} from '@axiom/core'
import type {
  CreateEmailAccountInput,
  Database,
  EmailApprovalDecider,
  EmailApprovalDecisionOptions,
  EmailApprovalRetryOptions,
  EmailApprovalEditInput,
  EmailApprovalErrorCode,
  EmailApprovalResult,
  EmailClientAccount,
  EmailConnectionTestResult,
  EmailFolder,
  EmailProtocol,
  EmailSendLogEdit,
  EmailSendLogEntry,
  ListEmailSendLogOptions,
  SafeEmailAccount,
  UpdateEmailAccountInput,
} from '@axiom/core'

/**
 * Connection settings for an account that may not be persisted yet — the form
 * dialog tests and lists folders before the account is saved.
 */
export interface EmailConnectionInput extends Partial<EmailClientAccount> {
  accountId?: string
  protocol?: EmailProtocol
}

export class EmailAccountNotFoundError extends Error {
  constructor(id: string) {
    super(`Email account not found: ${id}`)
  }
}

export class EmailAccountConflictError extends Error {}

export class EmailConnectionInputError extends Error {}

export class EmailSendLogNotFoundError extends Error {
  constructor(id: string) {
    super(`Send log entry not found: ${id}`)
  }
}

/** Carries the log entry so the UI can show the state that actually won. */
export class EmailApprovalError extends Error {
  constructor(
    readonly code: Exclude<EmailApprovalErrorCode, 'not_found'>,
    message: string,
    readonly entry: EmailSendLogEntry | null,
    readonly violations?: unknown[],
  ) {
    super(message)
  }
}

/** The attachment is not one of this entry's frozen copies, or failed its hash check. */
export class EmailAttachmentUnavailableError extends Error {
  constructor(message: string, readonly integrity: boolean) {
    super(message)
  }
}

export interface EmailApprovalAttachmentFile {
  filename: string
  contentType: string | undefined
  sha256: string
  size: number
  /** Verified bytes of the frozen copy, read from the same descriptor that was hashed. */
  stream: Readable
}

export interface EmailSendLogPage {
  entries: EmailSendLogEntry[]
  total: number
  limit: number
  offset: number
}

export interface EmailServiceOptions {
  db: Database
}

export interface EmailService {
  listAccounts: () => SafeEmailAccount[]
  getAccount: (id: string) => SafeEmailAccount
  createAccount: (input: CreateEmailAccountInput) => SafeEmailAccount
  updateAccount: (id: string, input: UpdateEmailAccountInput) => SafeEmailAccount
  deleteAccount: (id: string) => void
  testConnection: (input: EmailConnectionInput) => Promise<EmailConnectionTestResult>
  listFolders: (input: EmailConnectionInput) => Promise<EmailFolder[]>
  listSendLog: (options: ListEmailSendLogOptions) => EmailSendLogPage
  getSendLogEntry: (id: string) => EmailSendLogEntry
  getSendLogEdits: (id: string) => EmailSendLogEdit[]
  getSendLogAttachment: (id: string, index: number) => Promise<EmailApprovalAttachmentFile>
  editSendLogEntry: (
    id: string,
    changes: EmailApprovalEditInput,
    editor: EmailApprovalDecider,
    expectedRevision: number,
  ) => Promise<EmailSendLogEntry>
  approveSendLogEntry: (
    id: string,
    decider: EmailApprovalDecider,
    options?: EmailApprovalDecisionOptions,
  ) => Promise<EmailSendLogEntry>
  rejectSendLogEntry: (id: string, decider: EmailApprovalDecider) => Promise<EmailSendLogEntry>
  retrySendLogEntry: (
    id: string,
    decider: EmailApprovalDecider,
    options?: EmailApprovalRetryOptions,
  ) => Promise<EmailSendLogEntry>
}

/**
 * Merges submitted form values over the stored account so an unchanged password
 * field does not have to be re-entered just to test the connection.
 */
function resolveConnection(input: EmailConnectionInput): EmailClientAccount {
  const stored = input.accountId ? getEmailAccountDecrypted(input.accountId) : null
  if (input.accountId && !stored) throw new EmailAccountNotFoundError(input.accountId)

  const account: EmailClientAccount = {
    imapHost: input.imapHost ?? stored?.imapHost ?? '',
    imapPort: input.imapPort ?? stored?.imapPort ?? 993,
    imapUser: input.imapUser ?? stored?.imapUser ?? '',
    imapPassword: input.imapPassword || stored?.imapPassword || '',
    imapSecurity: input.imapSecurity ?? stored?.imapSecurity ?? 'ssl',
    smtpHost: input.smtpHost ?? stored?.smtpHost ?? '',
    smtpPort: input.smtpPort ?? stored?.smtpPort ?? 465,
    smtpUser: input.smtpUser ?? stored?.smtpUser ?? '',
    smtpPassword: input.smtpPassword || stored?.smtpPassword || '',
    smtpSecurity: input.smtpSecurity ?? stored?.smtpSecurity ?? 'ssl',
    allowSelfSignedCert: input.allowSelfSignedCert ?? stored?.allowSelfSignedCert ?? false,
  }

  if (input.protocol === 'smtp') {
    if (!account.smtpHost) throw new EmailConnectionInputError('SMTP host is required')
  } else if (!account.imapHost || !account.imapUser) {
    throw new EmailConnectionInputError('IMAP host and user are required')
  }

  return account
}

export function createEmailService(options: EmailServiceOptions): EmailService {
  const client = createEmailClient()
  const db = options.db
  const approval = createEmailApprovalService({ db })

  function unwrap(id: string, result: EmailApprovalResult): EmailSendLogEntry {
    if (result.ok) return result.entry
    if (result.code === 'not_found') throw new EmailSendLogNotFoundError(id)
    throw new EmailApprovalError(result.code, result.message, result.entry, result.violations)
  }

  return {
    listAccounts() {
      return listEmailAccounts()
    },

    getAccount(id) {
      const account = getEmailAccount(id)
      if (!account) throw new EmailAccountNotFoundError(id)
      return account
    },

    createAccount(input) {
      try {
        return createEmailAccount(input)
      } catch (err) {
        const message = (err as Error).message
        if (message.includes('already exists')) throw new EmailAccountConflictError(message)
        throw err
      }
    },

    updateAccount(id, input) {
      if (!getEmailAccount(id)) throw new EmailAccountNotFoundError(id)
      try {
        return updateEmailAccount(id, input)
      } catch (err) {
        const message = (err as Error).message
        if (message.includes('already exists')) throw new EmailAccountConflictError(message)
        throw err
      }
    },

    deleteAccount(id) {
      if (!deleteEmailAccount(id)) throw new EmailAccountNotFoundError(id)
    },

    testConnection(input) {
      return client.testConnection(resolveConnection(input), input.protocol)
    },

    listFolders(input) {
      return client.listFolders(resolveConnection(input))
    },

    listSendLog(query) {
      const limit = Math.max(1, Math.min(query.limit ?? 50, 500))
      const offset = Math.max(0, query.offset ?? 0)
      return {
        entries: listEmailSendLog(db, { ...query, limit, offset }),
        total: countEmailSendLog(db, query),
        limit,
        offset,
      }
    },

    getSendLogEntry(id) {
      const entry = getEmailSendLogEntry(db, id)
      if (!entry) throw new EmailSendLogNotFoundError(id)
      return entry
    },

    getSendLogEdits(id) {
      if (!getEmailSendLogEntry(db, id)) throw new EmailSendLogNotFoundError(id)
      return listEmailSendLogEdits(db, id)
    },

    /**
     * Only the frozen copies recorded on this entry are reachable: the index
     * selects from the entry's own list, the stored reference is validated
     * against the attachment dir, and the bytes must still match their hash.
     */
    async getSendLogAttachment(id, index) {
      const entry = getEmailSendLogEntry(db, id)
      if (!entry) throw new EmailSendLogNotFoundError(id)
      const attachment = Number.isInteger(index) && index >= 0 ? entry.attachments[index] : undefined
      if (!attachment) throw new EmailAttachmentUnavailableError('Attachment not found', false)
      // Hashed and then streamed through one descriptor: the preview never
      // holds the whole file in memory and cannot serve bytes it did not check.
      const opened = await openVerifiedFrozenEmailAttachment(attachment)
      if (!opened.ok) {
        throw new EmailAttachmentUnavailableError(opened.error, /mismatch/i.test(opened.error))
      }
      return {
        filename: attachment.filename,
        contentType: attachment.contentType,
        sha256: attachment.sha256!,
        size: opened.size,
        stream: opened.stream,
      }
    },

    async editSendLogEntry(id, changes, editor, expectedRevision) {
      return unwrap(id, await approval.edit(id, changes, editor, expectedRevision))
    },

    async approveSendLogEntry(id, decider, options) {
      return unwrap(id, await approval.approve(id, decider, options))
    },

    async rejectSendLogEntry(id, decider) {
      return unwrap(id, await approval.reject(id, decider))
    },

    async retrySendLogEntry(id, decider, options) {
      return unwrap(id, await approval.retry(id, decider, options))
    },
  }
}
