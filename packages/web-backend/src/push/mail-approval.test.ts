import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  clearEmailApprovalNotifiers,
  createEmailApprovalService,
  createEmailSendLogEntry,
  initDatabase,
  notifyEmailApprovalRequested,
  notifyEmailApprovalResolved,
} from '@axiom/core'
import type { Database, EmailSendLogEntry } from '@axiom/core'
import { PushDeviceRegistry } from './device-registry.js'
import type { FcmClient, FcmMessage, FcmSendResult } from './fcm-client.js'
import {
  MAIL_APPROVAL_AGENT_ID,
  MAIL_APPROVAL_TITLE,
  registerMailApprovalPush,
  sendMailApprovalDoorbell,
  sendMailApprovalResolvedDoorbell,
} from './mail-approval.js'
import {
  MAIL_APPROVAL_MIN_APP_VERSION,
  PushSender,
  buildPayload,
  isAppVersionAtLeast,
  priorityFor,
} from './sender.js'
import type { PushDoorbell } from './sender.js'

const SUBJECT = 'Quarterly numbers for Mr Secret'
const RECIPIENT = 'stranger@partner.example.invalid'
const BODY = 'Confidential body text that must never reach FCM'

let db: Database
let registry: PushDeviceRegistry

class FakeClient {
  readonly sent: FcmMessage[] = []
  isConfigured(): boolean { return true }
  async send(message: FcmMessage): Promise<FcmSendResult> {
    this.sent.push(message)
    return { ok: true, status: 200, name: `projects/p/messages/${this.sent.length}` }
  }
}

function makeSender(client: FakeClient, opts: { now?: () => number; online?: boolean } = {}): PushSender {
  return new PushSender({
    registry,
    client: client as unknown as FcmClient,
    now: opts.now ?? (() => 1_000),
    retryDelayMs: 0,
    presencePolicy: opts.online === undefined ? 'off' : 'all',
    isClientOnline: () => opts.online ?? false,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
}

function seedEntry(overrides: Partial<EmailSendLogEntry> = {}): EmailSendLogEntry {
  const entry = createEmailSendLogEntry(db, {
    accountId: 'acc-1',
    accountName: 'Work',
    status: 'pending',
    to: [RECIPIENT],
    cc: ['cc@partner.example.invalid'],
    subject: SUBJECT,
    bodyText: BODY,
    reason: 'Recipient not on allowlist',
  })
  return { ...entry, ...overrides }
}

/** Waits until the detached sends have reached the fake client. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
}

function assertNoContent(data: Record<string, string>): void {
  const wire = JSON.stringify(data)
  expect(wire).not.toContain('Quarterly')
  expect(wire).not.toContain('Secret')
  expect(wire).not.toContain('partner')
  expect(wire).not.toContain('Confidential')
  expect(wire).not.toContain('allowlist')
  expect(wire).not.toContain('Work')
}

beforeEach(() => {
  db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(1, 'alice', 'x')
  registry = new PushDeviceRegistry(db)
  clearEmailApprovalNotifiers()
})

afterEach(() => {
  clearEmailApprovalNotifiers()
  db.close()
})

describe('mail approval payload', () => {
  it('names the send log id and nothing of the mail', () => {
    const data = buildPayload({
      userId: 1,
      kind: 'mail_approval',
      strandId: null,
      agentId: MAIL_APPROVAL_AGENT_ID,
      title: MAIL_APPROVAL_TITLE,
      mailApproval: { approvalId: 'mail-1' },
      // A preview must be ignored even when a caller passes one.
      preview: SUBJECT,
    }, '2026-11-19T08:00:00.000Z', 300)
    expect(data).toEqual({
      type: 'mail_approval',
      kind: 'mail_approval',
      approvalId: 'mail-1',
      agentId: 'offtangent',
      persona: 'offtangent',
      title: 'Mail approval',
      body: 'An email is waiting for your approval',
      sentAt: '2026-11-19T08:00:00.000Z',
    })
  })

  it('reports the decision on withdrawal, without a strand', () => {
    const data = buildPayload({
      userId: 1,
      kind: 'mail_approval_resolved',
      strandId: null,
      agentId: MAIL_APPROVAL_AGENT_ID,
      title: MAIL_APPROVAL_TITLE,
      mailApproval: { approvalId: 'mail-1', status: 'rejected' },
    }, '2026-11-19T08:00:00.000Z')
    expect(data.kind).toBe('mail_approval_resolved')
    expect(data.status).toBe('rejected')
    expect(data.approvalId).toBe('mail-1')
    expect(data).not.toHaveProperty('strandId')
    expect(data).not.toHaveProperty('sessionId')
  })

  it('rings a new approval at high priority and withdraws at normal priority', () => {
    expect(priorityFor('mail_approval')).toBe('high')
    expect(priorityFor('mail_approval_resolved')).toBe('normal')
  })
})

describe('app version gate', () => {
  it('compares major.minor.patch and ignores suffixes', () => {
    expect(isAppVersionAtLeast('0.41.0', '0.41.0')).toBe(true)
    expect(isAppVersionAtLeast('0.41.0-debug', '0.41.0')).toBe(true)
    expect(isAppVersionAtLeast('0.42', '0.41.0')).toBe(true)
    expect(isAppVersionAtLeast('1.0.0', '0.41.0')).toBe(true)
    expect(isAppVersionAtLeast('0.40.1', '0.41.0')).toBe(false)
    expect(isAppVersionAtLeast('0.9.0', '0.41.0')).toBe(false)
  })

  it('treats an unknown version as too old', () => {
    expect(isAppVersionAtLeast(null, '0.41.0')).toBe(false)
    expect(isAppVersionAtLeast('', '0.41.0')).toBe(false)
    expect(isAppVersionAtLeast('dev', '0.41.0')).toBe(false)
  })

  it('skips devices of apps before 0.41.0 for mail approvals only', async () => {
    registry.register(1, { token: 'tok-old', appVersion: '0.40.1' })
    registry.register(1, { token: 'tok-none' })
    registry.register(1, { token: 'tok-new', appVersion: MAIL_APPROVAL_MIN_APP_VERSION })
    const client = new FakeClient()
    const sender = makeSender(client)

    const mail = await sender.send({
      userId: 1,
      kind: 'mail_approval',
      strandId: null,
      agentId: MAIL_APPROVAL_AGENT_ID,
      mailApproval: { approvalId: 'mail-1' },
      minAppVersion: MAIL_APPROVAL_MIN_APP_VERSION,
    })
    expect(mail.delivered).toBe(1)
    expect(client.sent.map(m => m.token)).toEqual(['tok-new'])

    // Every other doorbell still reaches all three devices.
    client.sent.length = 0
    await sender.send({ userId: 1, kind: 'task_done', strandId: 's-1', agentId: 'helper' })
    expect(client.sent.map(m => m.token).sort()).toEqual(['tok-new', 'tok-none', 'tok-old'])
  })
})

describe('mail approval doorbells', () => {
  it('rings every user for a pending entry and never for a decided one', () => {
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(2, 'bob', 'x')
    const sent: PushDoorbell[] = []
    const sender = { sendDetached: (d: PushDoorbell) => { sent.push(d) } } as unknown as PushSender

    sendMailApprovalDoorbell(db, sender, seedEntry())
    expect(sent.map(d => [d.userId, d.kind])).toEqual([[1, 'mail_approval'], [2, 'mail_approval']])

    sent.length = 0
    sendMailApprovalDoorbell(db, sender, seedEntry({ status: 'sent' }))
    expect(sent).toEqual([])
  })

  it('does not withdraw an entry that is still pending', () => {
    const sent: PushDoorbell[] = []
    const sender = { sendDetached: (d: PushDoorbell) => { sent.push(d) } } as unknown as PushSender
    sendMailApprovalResolvedDoorbell(db, sender, seedEntry())
    expect(sent).toEqual([])
  })

  it('maps an in-between status to no status rather than inventing one', () => {
    const sent: PushDoorbell[] = []
    const sender = { sendDetached: (d: PushDoorbell) => { sent.push(d) } } as unknown as PushSender
    sendMailApprovalResolvedDoorbell(db, sender, seedEntry({ status: 'sending' }))
    expect(sent).toHaveLength(1)
    expect(sent[0]!.mailApproval).toEqual({ approvalId: expect.any(String), status: undefined })
  })

  it('rings on request and withdraws after a real reject, with the same collapse key', async () => {
    registry.register(1, { token: 'tok-new', appVersion: '0.41.0' })
    const client = new FakeClient()
    // Same clock for both sends: a reject inside the coalescing window must
    // still go out.
    const sender = makeSender(client)
    registerMailApprovalPush({ db, sender })

    const entry = seedEntry()
    await notifyEmailApprovalRequested(entry)
    await settle()
    const result = await createEmailApprovalService({ db }).reject(entry.id, { name: 'alice' })
    expect(result.ok).toBe(true)
    await settle()

    expect(client.sent).toHaveLength(2)
    const [ring, withdraw] = client.sent
    expect(ring!.data.kind).toBe('mail_approval')
    expect(ring!.data.approvalId).toBe(entry.id)
    expect(ring!.priority).toBe('high')
    expect(withdraw!.data.kind).toBe('mail_approval_resolved')
    expect(withdraw!.data.status).toBe('rejected')
    expect(withdraw!.data.approvalId).toBe(entry.id)
    expect(withdraw!.priority).toBe('normal')
    expect(ring!.collapseKey).toBe(`mail-approval:${entry.id}`)
    expect(withdraw!.collapseKey).toBe(ring!.collapseKey)
    for (const message of client.sent) assertNoContent(message.data)
  })

  it('withdraws even when presence suppression would drop other doorbells', async () => {
    registry.register(1, { token: 'tok-new', appVersion: '0.41.0' })
    const client = new FakeClient()
    const sender = makeSender(client, { online: true })
    registerMailApprovalPush({ db, sender })

    const entry = seedEntry()
    await notifyEmailApprovalRequested(entry)
    await notifyEmailApprovalResolved({ ...entry, status: 'sent', decidedBy: 'alice' })
    await settle()

    // The request is dropped while a client is on screen (policy `all`),
    // the withdrawal is not: a notification from an earlier offline moment
    // must still go away.
    expect(client.sent.map(m => m.data.kind)).toEqual(['mail_approval_resolved'])
    expect(client.sent[0]!.data.status).toBe('sent')
  })

  it('stops after unregister', async () => {
    registry.register(1, { token: 'tok-new', appVersion: '0.41.0' })
    const client = new FakeClient()
    const unregister = registerMailApprovalPush({ db, sender: makeSender(client) })
    unregister()
    await notifyEmailApprovalRequested(seedEntry())
    await settle()
    expect(client.sent).toEqual([])
  })
})
