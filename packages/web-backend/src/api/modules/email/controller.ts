import type { Response } from 'express'
import type { AuthenticatedRequest } from '../../../auth.js'
import { resolveServedContentType } from '../../../uploads.js'
import { emailAttachmentFingerprint, mintEmailAttachmentToken } from '../../../email-attachment-token.js'
import {
  parseCreateEmailAccountBody,
  parseEmailApproveBody,
  parseEmailRetryBody,
  parseEmailConnectionBody,
  parseEmailSendLogEditBody,
  parseEmailSendLogQuery,
  parseUpdateEmailAccountBody,
} from './schema.js'
import {
  createEmailService,
  EmailAccountConflictError,
  EmailApprovalError,
  EmailAccountNotFoundError,
  EmailAttachmentUnavailableError,
  EmailConnectionInputError,
  EmailSendLogNotFoundError,
} from './service.js'
import type { EmailServiceOptions } from './service.js'

export interface EmailControllerOptions extends EmailServiceOptions {
  onAccountsChanged?: () => void
}

export interface EmailController {
  isConfigured: (req: AuthenticatedRequest, res: Response) => void
  listAccounts: (req: AuthenticatedRequest, res: Response) => void
  getAccount: (req: AuthenticatedRequest, res: Response) => void
  createAccount: (req: AuthenticatedRequest, res: Response) => void
  updateAccount: (req: AuthenticatedRequest, res: Response) => void
  deleteAccount: (req: AuthenticatedRequest, res: Response) => void
  testConnection: (req: AuthenticatedRequest, res: Response) => Promise<void>
  listFolders: (req: AuthenticatedRequest, res: Response) => Promise<void>
  listSendLog: (req: AuthenticatedRequest, res: Response) => void
  getSendLogEntry: (req: AuthenticatedRequest, res: Response) => void
  approveSendLogEntry: (req: AuthenticatedRequest, res: Response) => Promise<void>
  rejectSendLogEntry: (req: AuthenticatedRequest, res: Response) => Promise<void>
  retrySendLogEntry: (req: AuthenticatedRequest, res: Response) => Promise<void>
  editSendLogEntry: (req: AuthenticatedRequest, res: Response) => Promise<void>
  getSendLogEdits: (req: AuthenticatedRequest, res: Response) => void
  getSendLogAttachment: (req: AuthenticatedRequest, res: Response) => Promise<void>
  createSendLogAttachmentLink: (req: AuthenticatedRequest, res: Response) => void
}

const APPROVAL_ERROR_STATUS: Record<EmailApprovalError['code'], number> = {
  already_decided: 409,
  not_retryable: 409,
  account_missing: 502,
  send_failed: 502,
  integrity_failed: 409,
  stale: 409,
  policy_blocked: 422,
  invalid_edit: 400,
  outcome_unknown: 409,
  superseded: 409,
}

function handleError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof EmailApprovalError) {
    res.status(APPROVAL_ERROR_STATUS[err.code]).json({
      error: err.message,
      code: err.code,
      entry: err.entry,
      ...(err.violations ? { violations: err.violations } : {}),
    })
    return
  }
  if (err instanceof EmailAttachmentUnavailableError) {
    res.status(err.integrity ? 409 : 404).json({ error: err.message, ...(err.integrity ? { code: 'integrity_failed' } : {}) })
    return
  }
  if (err instanceof EmailAccountNotFoundError || err instanceof EmailSendLogNotFoundError) {
    res.status(404).json({ error: err.message })
    return
  }
  if (err instanceof EmailAccountConflictError) {
    res.status(409).json({ error: err.message })
    return
  }
  if (err instanceof EmailConnectionInputError) {
    res.status(400).json({ error: err.message })
    return
  }
  res.status(500).json({ error: `${fallback}: ${(err as Error).message}` })
}

export function createEmailController(options: EmailControllerOptions): EmailController {
  const service = createEmailService(options)
  const accountsChanged = options.onAccountsChanged ?? (() => {})

  return {
    isConfigured(_req, res) {
      try {
        res.json({ configured: service.listAccounts().length > 0 })
      } catch (err) {
        handleError(res, err, 'Failed to check email configuration')
      }
    },

    listAccounts(_req, res) {
      try {
        res.json({ accounts: service.listAccounts() })
      } catch (err) {
        handleError(res, err, 'Failed to list email accounts')
      }
    },

    getAccount(req, res) {
      try {
        res.json({ account: service.getAccount(String(req.params.id)) })
      } catch (err) {
        handleError(res, err, 'Failed to get email account')
      }
    },

    createAccount(req, res) {
      const parsed = parseCreateEmailAccountBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }

      try {
        const account = service.createAccount(parsed.value)
        accountsChanged()
        res.status(201).json({ account })
      } catch (err) {
        handleError(res, err, 'Failed to create email account')
      }
    },

    updateAccount(req, res) {
      const parsed = parseUpdateEmailAccountBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }

      try {
        const account = service.updateAccount(String(req.params.id), parsed.value)
        accountsChanged()
        res.json({ account })
      } catch (err) {
        handleError(res, err, 'Failed to update email account')
      }
    },

    deleteAccount(req, res) {
      try {
        service.deleteAccount(String(req.params.id))
        accountsChanged()
        res.json({ success: true })
      } catch (err) {
        handleError(res, err, 'Failed to delete email account')
      }
    },

    async testConnection(req, res) {
      const parsed = parseEmailConnectionBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }

      try {
        const result = await service.testConnection(parsed.value)
        res.json({ ...result, ok: (result.imap?.ok ?? true) && (result.smtp?.ok ?? true) })
      } catch (err) {
        handleError(res, err, 'Failed to test email connection')
      }
    },

    async listFolders(req, res) {
      const parsed = parseEmailConnectionBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }

      try {
        res.json({ folders: await service.listFolders(parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to list email folders')
      }
    },

    listSendLog(req, res) {
      const parsed = parseEmailSendLogQuery(req.query)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }

      try {
        res.json(service.listSendLog(parsed.value))
      } catch (err) {
        handleError(res, err, 'Failed to list email send log')
      }
    },

    getSendLogEntry(req, res) {
      try {
        res.json({ entry: service.getSendLogEntry(String(req.params.id)) })
      } catch (err) {
        handleError(res, err, 'Failed to get email send log entry')
      }
    },

    getSendLogEdits(req, res) {
      try {
        res.json({ edits: service.getSendLogEdits(String(req.params.id)) })
      } catch (err) {
        handleError(res, err, 'Failed to list edits')
      }
    },

    createSendLogAttachmentLink(req, res) {
      const index = /^\d{1,3}$/.test(String(req.params.index)) ? Number(req.params.index) : -1
      try {
        const id = String(req.params.id)
        const entry = service.getSendLogEntry(id)
        const attachment = index >= 0 ? entry.attachments[index] : undefined
        if (!attachment?.sha256 || !attachment.frozenPath) {
          throw new EmailAttachmentUnavailableError('Attachment not found', false)
        }
        const { token, expiresAt } = mintEmailAttachmentToken(entry.id, index, emailAttachmentFingerprint(attachment))
        res.setHeader('Cache-Control', 'private, no-store')
        res.json({
          path: `/api/email/sent-log/${encodeURIComponent(entry.id)}/attachments/${index}?t=${encodeURIComponent(token)}`,
          expiresAt,
        })
      } catch (err) {
        handleError(res, err, 'Failed to create attachment link')
      }
    },

    async getSendLogAttachment(req, res) {
      const index = /^\d{1,3}$/.test(String(req.params.index)) ? Number(req.params.index) : -1
      try {
        const file = await service.getSendLogAttachment(String(req.params.id), index)
        // The type comes from the extension, exactly as for /api/uploads: only
        // PDF, raster images and plain text render inline, everything else is a
        // sandboxed download. The stored (sniffed) type is not trusted here.
        const { contentType, inline } = resolveServedContentType(file.filename)
        const download = typeof req.query.download === 'string' || !inline
        const asciiName = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Cache-Control', 'private, no-store')
        res.setHeader('Content-Type', contentType)
        if (!inline) res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
        res.setHeader('X-Attachment-Sha256', file.sha256)
        res.setHeader(
          'Content-Disposition',
          `${download ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        )
        res.setHeader('Content-Length', String(file.size))
        file.stream.on('error', () => res.destroy())
        res.on('close', () => file.stream.destroy())
        file.stream.pipe(res)
      } catch (err) {
        handleError(res, err, 'Failed to read attachment')
      }
    },

    async editSendLogEntry(req, res) {
      const editor = req.user?.username
      if (!editor) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      const parsed = parseEmailSendLogEditBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        const entry = await service.editSendLogEntry(
          String(req.params.id),
          parsed.value.changes,
          { name: editor },
          parsed.value.revision,
        )
        res.json({ entry })
      } catch (err) {
        handleError(res, err, 'Failed to edit email')
      }
    },

    async approveSendLogEntry(req, res) {
      const decider = req.user?.username
      if (!decider) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      const parsed = parseEmailApproveBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ entry: await service.approveSendLogEntry(String(req.params.id), { name: decider }, parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to approve email')
      }
    },
    rejectSendLogEntry: decide('rejectSendLogEntry', 'Failed to reject email'),

    async retrySendLogEntry(req, res) {
      const decider = req.user?.username
      if (!decider) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      const parsed = parseEmailRetryBody(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error })
        return
      }
      try {
        res.json({ entry: await service.retrySendLogEntry(String(req.params.id), { name: decider }, parsed.value) })
      } catch (err) {
        handleError(res, err, 'Failed to retry email')
      }
    },
  }

  function decide(
    action: 'rejectSendLogEntry',
    fallback: string,
  ) {
    return async (req: AuthenticatedRequest, res: Response): Promise<void> => {
      const decider = req.user?.username
      if (!decider) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }

      try {
        res.json({ entry: await service[action](String(req.params.id), { name: decider }) })
      } catch (err) {
        handleError(res, err, fallback)
      }
    }
  }
}
