export interface EmailAllowlist {
  addresses: string[]
  domains: string[]
}

export type EmailFolderMode = 'all' | 'selected'

export type EmailSecurity = 'ssl' | 'starttls' | 'none'

export type EmailProtocol = 'imap' | 'smtp'

export interface EmailFolder {
  path: string
  name: string
  delimiter: string
  specialUse?: string
  subscribed: boolean
}

export interface EmailConnectionPayload {
  accountId?: string
  protocol?: EmailProtocol
  imapHost?: string
  imapPort?: number
  imapUser?: string
  imapPassword?: string
  imapSecurity?: EmailSecurity
  smtpHost?: string
  smtpPort?: number
  smtpUser?: string
  smtpPassword?: string
  smtpSecurity?: EmailSecurity
  allowSelfSignedCert?: boolean
}

export interface EmailConnectionTestResult {
  ok: boolean
  imap?: { ok: boolean; error?: string }
  smtp?: { ok: boolean; error?: string }
}

export interface EmailAccount {
  id: string
  name: string
  imapHost: string
  imapPort: number
  imapUser: string
  imapSecurity: EmailSecurity
  smtpHost: string
  smtpPort: number
  smtpUser: string
  smtpSecurity: EmailSecurity
  imapPasswordSet: boolean
  smtpPasswordSet: boolean
  allowSelfSignedCert: boolean
  canSend: boolean
  canManage: boolean
  canDelete: boolean
  canDownloadAttachments: boolean
  requireApproval: boolean
  allowlist: EmailAllowlist
  folderMode: EmailFolderMode
  allowedFolders: string[]
  displayName: string
  signature: string
  appendToSentFolder: boolean
  allowHtml: boolean
  attachmentDownloadPath: string
  createdAt: string
  updatedAt: string
}

export interface EmailAccountPayload {
  name: string
  imapHost: string
  imapPort: number
  imapUser: string
  imapPassword?: string
  imapSecurity: EmailSecurity
  smtpHost: string
  smtpPort: number
  smtpUser: string
  smtpPassword?: string
  smtpSecurity: EmailSecurity
  allowSelfSignedCert: boolean
  canSend: boolean
  canManage: boolean
  canDelete: boolean
  canDownloadAttachments: boolean
  requireApproval: boolean
  allowlist: EmailAllowlist
  folderMode: EmailFolderMode
  allowedFolders: string[]
  displayName: string
  signature: string
  appendToSentFolder: boolean
  allowHtml: boolean
  attachmentDownloadPath: string
}

export type EmailSendLogStatus = 'sent' | 'sending' | 'pending' | 'approved' | 'rejected' | 'blocked' | 'failed'

export const EMAIL_SEND_LOG_STATUSES: EmailSendLogStatus[] = [
  'sent',
  'sending',
  'pending',
  'approved',
  'rejected',
  'blocked',
  'failed',
]

export interface EmailSendLogAttachment {
  filename: string
  path?: string
  size: number
  contentType?: string
  /** SHA-256 of the frozen copy that will be sent (set for mails held since the freeze landed). */
  sha256?: string
  /** Server-side reference of the frozen copy; the attachment route serves it. */
  frozenPath?: string
}

export interface EmailSendLogEditInput {
  revision: number
  to?: string[]
  cc?: string[]
  bcc?: string[]
  subject?: string
  bodyText?: string
  removeAttachments?: number[]
}

export interface EmailSendLogContent {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyText: string
  bodyHtml: string | null
  attachments: EmailSendLogAttachment[]
}

export interface EmailSendLogEdit {
  id: string
  logId: string
  revision: number
  editedBy: string
  editedAt: string
  before: EmailSendLogContent
  after: EmailSendLogContent
}

export interface EmailSendLogEntry {
  id: string
  accountId: string
  accountName: string
  status: EmailSendLogStatus
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyText: string
  bodyHtml: string | null
  attachments: EmailSendLogAttachment[]
  inReplyTo: string | null
  references: string[]
  reason: string | null
  errorMessage: string | null
  messageId: string | null
  sessionId: string | null
  decidedBy: string | null
  decidedAt: string | null
  sentAt: string | null
  /** Number of human edits while the mail was held; 0 = as the agent wrote it. */
  revision?: number
  /**
   * H4. `unknown`: the send broke off after the handover (crash, lost SMTP
   * connection), so the mail may already be out; a retry needs explicit
   * confirmation. `found_in_sent`: settled as sent from the Sent folder.
   * Optional: older backends do not send it.
   */
  sendOutcome?: EmailSendOutcome | null
  /** Message-ID fixed before the handover; search the Sent folder for it. */
  outgoingMessageId?: string | null
  /**
   * Opaque reference of the send attempt the entry shows. A confirmed resend
   * names it (`expectedAttemptId`), so the confirmation only covers that
   * attempt. Optional: older backends do not send it.
   */
  sendAttemptId?: string | null
  createdAt: string
  updatedAt: string
}

export interface EmailSendLogQuery {
  accountId?: string
  status?: EmailSendLogStatus[]
  recipient?: string
  search?: string
  dateFrom?: string
  dateTo?: string
  limit?: number
  offset?: number
}

export type EmailSendLogDecision = 'approve' | 'reject' | 'retry'

export type EmailSendOutcome = 'unknown' | 'found_in_sent'

export interface EmailSendLogDecisionOptions {
  /** Approve: the revision on screen. */
  revision?: number
  /** Retry of an entry whose delivery is unclear: the user confirmed the resend. */
  confirmUncertain?: boolean
  /** With `confirmUncertain`: `sendAttemptId` of the entry the user confirmed. */
  expectedAttemptId?: string | null
}

/**
 * Request body of a decision. A confirmed resend names the attempt it was given
 * for (null when the shown entry had none); the server applies the confirmation
 * only if that attempt is still the current one. A missing id is never turned
 * into null: it stays out of the body and the server refuses the confirmation.
 */
export function sendLogDecisionBody(
  action: EmailSendLogDecision,
  options: EmailSendLogDecisionOptions = {},
): Record<string, unknown> | null {
  if (action === 'approve' && options.revision !== undefined) return { revision: options.revision }
  if (action === 'retry' && options.confirmUncertain) {
    return {
      confirmUncertain: true,
      ...(options.expectedAttemptId !== undefined ? { expectedAttemptId: options.expectedAttemptId } : {}),
    }
  }
  return null
}

interface EmailSendLogPage {
  entries: EmailSendLogEntry[]
  total: number
  limit: number
  offset: number
}

function sendLogQueryString(query: EmailSendLogQuery): string {
  const params = new URLSearchParams()
  if (query.accountId) params.set('accountId', query.accountId)
  if (query.status?.length) params.set('status', query.status.join(','))
  if (query.recipient) params.set('recipient', query.recipient)
  if (query.search) params.set('search', query.search)
  if (query.dateFrom) params.set('dateFrom', query.dateFrom)
  if (query.dateTo) params.set('dateTo', query.dateTo)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

export function useEmailApi() {
  const { apiFetch } = useApi()

  const isConfigured = () =>
    apiFetch<{ configured: boolean }>('/api/email/configured')

  const listAccounts = () =>
    apiFetch<{ accounts: EmailAccount[] }>('/api/email/accounts')

  const createAccount = (payload: EmailAccountPayload) =>
    apiFetch<{ account: EmailAccount }>('/api/email/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    })

  const updateAccount = (id: string, payload: Partial<EmailAccountPayload>) =>
    apiFetch<{ account: EmailAccount }>(`/api/email/accounts/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })

  const deleteAccount = (id: string) =>
    apiFetch<{ success: boolean }>(`/api/email/accounts/${id}`, { method: 'DELETE' })

  const testConnection = (payload: EmailConnectionPayload) =>
    apiFetch<EmailConnectionTestResult>('/api/email/accounts/test-connection', {
      method: 'POST',
      body: JSON.stringify(payload),
    })

  const listFolders = (payload: EmailConnectionPayload) =>
    apiFetch<{ folders: EmailFolder[] }>('/api/email/accounts/folders', {
      method: 'POST',
      body: JSON.stringify(payload),
    })

  const listSendLog = (query: EmailSendLogQuery = {}) =>
    apiFetch<EmailSendLogPage>(`/api/email/sent-log${sendLogQueryString(query)}`)

  const getSendLogEntry = (id: string) =>
    apiFetch<{ entry: EmailSendLogEntry }>(`/api/email/sent-log/${id}`)

  /**
   * `revision` (approve only) is the version the decider looked at; the server
   * refuses the approval with 409 `stale` if someone edited the mail since.
   */
  const decideSendLogEntry = (id: string, action: EmailSendLogDecision, options: EmailSendLogDecisionOptions = {}) => {
    const body = sendLogDecisionBody(action, options)
    return apiFetch<{ entry: EmailSendLogEntry }>(`/api/email/sent-log/${id}/${action}`, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  }

  const editSendLogEntry = (id: string, input: EmailSendLogEditInput) =>
    apiFetch<{ entry: EmailSendLogEntry }>(`/api/email/sent-log/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    })

  /** Five minute link (…?t=<token>) for one frozen attachment; the access JWT never goes into a URL. */
  const createSendLogAttachmentLink = (id: string, index: number) =>
    apiFetch<{ path: string; expiresAt: string }>(`/api/email/sent-log/${encodeURIComponent(id)}/attachments/${index}/link`, {
      method: 'POST',
    })

  const listSendLogEdits = (id: string) =>
    apiFetch<{ edits: EmailSendLogEdit[] }>(`/api/email/sent-log/${id}/edits`)

  return {
    isConfigured,
    listAccounts,
    createAccount,
    updateAccount,
    deleteAccount,
    testConnection,
    listFolders,
    listSendLog,
    getSendLogEntry,
    decideSendLogEntry,
    editSendLogEntry,
    listSendLogEdits,
    createSendLogAttachmentLink,
  }
}
