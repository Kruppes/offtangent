import { Router } from 'express'
import type { NextFunction, Response } from 'express'
import { getEmailSendLogEntry } from '@axiom/core'
import type { Database } from '@axiom/core'
import { jwtMiddleware } from '../../../auth.js'
import { emailAttachmentFingerprint, verifyEmailAttachmentToken } from '../../../email-attachment-token.js'
import type { AuthenticatedRequest } from '../../../auth.js'
import { createEmailController } from './controller.js'

export interface EmailRouterOptions {
  db: Database
  onAccountsChanged?: () => void
}

export function parseAttachmentIndex(raw: unknown): number {
  return /^\d{1,3}$/.test(String(raw)) ? Number(raw) : -1
}

/**
 * Header JWT, or a link token bound to this entry, index and frozen copy.
 * Never ?token=<jwt>. The fingerprint is read from the current entry, so a
 * link issued before an edit shifted the list no longer verifies.
 */
function attachmentAuth(db: Database) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (req.headers.authorization) {
      jwtMiddleware(req, res, next)
      return
    }
    const id = String(req.params.id)
    const index = parseAttachmentIndex(req.params.index)
    let fingerprint = ''
    if (typeof req.query.t === 'string' && index >= 0) {
      try {
        const attachment = getEmailSendLogEntry(db, id)?.attachments[index]
        if (attachment) fingerprint = emailAttachmentFingerprint(attachment)
      } catch {
        fingerprint = ''
      }
    }
    const claims = fingerprint ? verifyEmailAttachmentToken(req.query.t, id, index, fingerprint) : null
    if (!claims) {
      res.status(401).json({ error: 'Missing, invalid or expired attachment link' })
      return
    }
    next()
  }
}

export function createEmailRouter(options: EmailRouterOptions): Router {
  const router = Router()
  const controller = createEmailController({ db: options.db, onAccountsChanged: options.onAccountsChanged })

  // Attachments of a held mail open in the browser's PDF/image viewer through
  // <object>/<img>/<a>, which cannot send an Authorization header. The access
  // JWT never goes into that URL (M6): the route takes the header, or a five
  // minute link token for exactly this entry, index and frozen copy (?t=, issued by
  // POST …/link below). It serves only the frozen copies listed on that entry.
  router.get('/sent-log/:id/attachments/:index', attachmentAuth(options.db), controller.getSendLogAttachment)

  router.use(jwtMiddleware)

  router.get('/configured', controller.isConfigured)

  // Read-only audit view — every authenticated user may inspect what the agent sent.
  router.get('/sent-log', controller.listSendLog)
  router.get('/sent-log/:id', controller.getSendLogEntry)

  // Approval decisions are open to every authenticated user, not just admins.
  router.post('/sent-log/:id/approve', controller.approveSendLogEntry)
  router.post('/sent-log/:id/reject', controller.rejectSendLogEntry)
  router.post('/sent-log/:id/retry', controller.retrySendLogEntry)
  router.patch('/sent-log/:id', controller.editSendLogEntry)
  router.get('/sent-log/:id/edits', controller.getSendLogEdits)
  router.post('/sent-log/:id/attachments/:index/link', controller.createSendLogAttachmentLink)

  router.use('/accounts', (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Admin access required' })
      return
    }

    next()
  })

  router.get('/accounts', controller.listAccounts)
  router.post('/accounts', controller.createAccount)
  router.post('/accounts/test-connection', controller.testConnection)
  router.post('/accounts/folders', controller.listFolders)
  router.get('/accounts/:id', controller.getAccount)
  router.put('/accounts/:id', controller.updateAccount)
  router.delete('/accounts/:id', controller.deleteAccount)

  return router
}
