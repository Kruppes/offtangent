import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import BetterSqlite3 from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from './database.js'
import type { EmailAccount } from './email-account-store.js'
import type { EmailClient, EmailSendInput } from './email-client.js'
import {
  createEmailSendLogEntry,
  getEmailSendLogEntry,
  initEmailSendLogTable,
  listEmailSendLogEdits,
} from './email-send-log.js'
import type { CreateEmailSendLogInput, EmailSendLogEntry } from './email-send-log.js'
import { clearEmailApprovalNotifiers } from './email-approval-notifier.js'
import {
  freezeEmailAttachments,
  getEmailApprovalAttachmentLimits,
  getEmailAttachmentExtraRoots,
  openVerifiedFrozenEmailAttachment,
  readFrozenEmailAttachment,
  resolveFrozenAttachmentPath,
  sha256Buffer,
} from './email-approval-attachments.js'
import { createEmailApprovalService } from './email-approval.js'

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
  allowlist: { addresses: ['boss@example.com'], domains: ['example.com'] },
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

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')
// Content of files outside the workspace. Neutral on purpose: it appears in no
// assertion, so a refusal that leaked the file content would not pass by accident.
const FIXTURE_CONTENT = 'private fixture, must not be copied'

function thrownMessage(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  throw new Error('expected the call to throw')
}

describe('email approval: freezing attachments', () => {
  let root: string
  let workspace: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-freeze-'))
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-ws-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it('copies the file, hashes the copied bytes and keeps the source only for display', () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)

    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })

    expect(frozen.path).toBeUndefined()
    expect(frozen.sourcePath).toBe(source)
    expect(frozen.sha256).toBe(sha256Buffer(PDF))
    expect(frozen.contentType).toBe('application/pdf')
    expect(frozen.frozenPath).toMatch(/^[0-9a-f-]{36}\/0$/)
    expect(fs.readFileSync(resolveFrozenAttachmentPath(frozen, root)!)).toEqual(PDF)
  })

  it('is not affected when the workspace file changes after holding', async () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })

    fs.writeFileSync(source, 'swapped by the agent')

    const read = await readFrozenEmailAttachment(frozen, root)
    expect(read.ok && read.content.equals(PDF)).toBe(true)
  })

  it('reports a copy that was tampered with', async () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })
    fs.chmodSync(resolveFrozenAttachmentPath(frozen, root)!, 0o600)
    fs.writeFileSync(resolveFrozenAttachmentPath(frozen, root)!, 'tampered')

    const read = await readFrozenEmailAttachment(frozen, root)
    expect(read.ok).toBe(false)
    expect(!read.ok && read.error).toMatch(/SHA-256 mismatch/)
  })

  it('refuses stored references that point outside the attachment dir', () => {
    for (const frozenPath of ['../etc/passwd', '/etc/passwd', 'abc/0', '00000000-0000-0000-0000-000000000000/../../x']) {
      expect(resolveFrozenAttachmentPath({ filename: 'x', size: 1, frozenPath, sha256: 'a' }, root)).toBeNull()
    }
  })

  it('throws and leaves nothing behind when a source file is missing', () => {
    expect(() => freezeEmailAttachments([{ filename: 'gone.pdf', path: path.join(workspace, 'gone.pdf'), size: 1 }], root, { workspaceDir: workspace }))
      .toThrow()
    expect(fs.readdirSync(root)).toEqual([])
  })
})

describe('email approval: freezing only regular workspace files (M5)', () => {
  let root: string
  let workspace: string
  let outside: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-freeze-'))
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-ws-'))
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-outside-'))
  })

  afterEach(() => {
    for (const dir of [root, workspace, outside]) fs.rmSync(dir, { recursive: true, force: true })
  })

  function freeze(source: string, filename = path.basename(source)) {
    return freezeEmailAttachments([{ filename, path: source, size: 1 }], root, { workspaceDir: workspace })
  }

  it('refuses a workspace symlink that points outside the workspace and leaves nothing behind', () => {
    const secret = path.join(outside, 'secret.txt')
    fs.writeFileSync(secret, FIXTURE_CONTENT)
    const link = path.join(workspace, 'report.pdf')
    fs.symlinkSync(secret, link)

    expect(() => freeze(link)).toThrow(/outside the workspace/)
    expect(thrownMessage(() => freeze(link))).not.toMatch(/private fixture/)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('refuses a symlinked directory inside the workspace that leads outside', () => {
    fs.writeFileSync(path.join(outside, 'secret.txt'), FIXTURE_CONTENT)
    fs.symlinkSync(outside, path.join(workspace, 'share'))

    expect(() => freeze(path.join(workspace, 'share', 'secret.txt'))).toThrow(/outside the workspace/)
    expect(thrownMessage(() => freeze(path.join(workspace, 'share', 'secret.txt')))).not.toMatch(/private fixture/)
  })

  it('refuses an absolute source path outside the workspace', () => {
    const secret = path.join(outside, 'secret.txt')
    fs.writeFileSync(secret, FIXTURE_CONTENT)
    expect(() => freeze(secret)).toThrow(/outside the workspace/)
    expect(thrownMessage(() => freeze(secret))).not.toMatch(/private fixture/)
  })

  it('refuses device files reached through a symlink', () => {
    fs.symlinkSync('/dev/zero', path.join(workspace, 'zero.bin'))
    expect(() => freeze(path.join(workspace, 'zero.bin'))).toThrow(/outside the workspace|not a regular file/)
  })

  it('refuses a FIFO without blocking on it', () => {
    const fifo = path.join(workspace, 'pipe.pdf')
    execFileSync('mkfifo', [fifo])
    expect(() => freeze(fifo)).toThrow(/not a regular file/)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('refuses a directory', () => {
    fs.mkdirSync(path.join(workspace, 'folder'))
    expect(() => freeze(path.join(workspace, 'folder'))).toThrow(/not a regular file/)
  })

  it('still accepts a symlink that stays inside the workspace and pins the target bytes', () => {
    fs.mkdirSync(path.join(workspace, 'out'))
    fs.writeFileSync(path.join(workspace, 'out', 'offer.pdf'), PDF)
    fs.symlinkSync(path.join(workspace, 'out', 'offer.pdf'), path.join(workspace, 'latest.pdf'))

    const [frozen] = freeze(path.join(workspace, 'latest.pdf'))
    expect(frozen.sha256).toBe(sha256Buffer(PDF))
  })

  it('accepts a workspace project symlinked to a configured extra root (projects on the share)', () => {
    fs.mkdirSync(path.join(outside, 'project', 'out'), { recursive: true })
    fs.writeFileSync(path.join(outside, 'project', 'out', 'offer.pdf'), PDF)
    fs.symlinkSync(path.join(outside, 'project'), path.join(workspace, 'project'))
    const source = path.join(workspace, 'project', 'out', 'offer.pdf')

    expect(() => freeze(source)).toThrow(/outside the workspace/)
    const [frozen] = freezeEmailAttachments(
      [{ filename: 'offer.pdf', path: source, size: PDF.length }],
      root,
      { workspaceDir: workspace, extraRoots: [outside] },
    )
    expect(frozen.sha256).toBe(sha256Buffer(PDF))
    expect(frozen.sourcePath).toBe(source)
  })

  it('reads extra roots from EMAIL_ATTACHMENT_EXTRA_ROOTS and ignores unsafe entries', () => {
    expect(getEmailAttachmentExtraRoots({ EMAIL_ATTACHMENT_EXTRA_ROOTS: `${outside}:/:relative/dir:/mnt/../etc:/srv/./x: ` }))
      .toEqual([outside])
    expect(getEmailAttachmentExtraRoots({})).toEqual([])

    fs.writeFileSync(path.join(outside, 'offer.pdf'), PDF)
    fs.symlinkSync(path.join(outside, 'offer.pdf'), path.join(workspace, 'offer.pdf'))
    vi.stubEnv('EMAIL_ATTACHMENT_EXTRA_ROOTS', outside)
    try {
      expect(freeze(path.join(workspace, 'offer.pdf'))[0].sha256).toBe(sha256Buffer(PDF))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('still refuses a path under an extra root that resolves to somewhere else', () => {
    const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-secret-'))
    try {
      fs.writeFileSync(path.join(secretDir, 'secret.txt'), FIXTURE_CONTENT)
      fs.mkdirSync(path.join(outside, 'project'))
      fs.symlinkSync(path.join(secretDir, 'secret.txt'), path.join(outside, 'project', 'report.pdf'))
      fs.symlinkSync(path.join(outside, 'project'), path.join(workspace, 'project'))
      expect(() => freezeEmailAttachments(
        [{ filename: 'report.pdf', path: path.join(workspace, 'project', 'report.pdf'), size: 1 }],
        root,
        { workspaceDir: workspace, extraRoots: [outside] },
      )).toThrow(/outside the workspace/)
      expect(thrownMessage(() => freezeEmailAttachments(
        [{ filename: 'report.pdf', path: path.join(workspace, 'project', 'report.pdf'), size: 1 }],
        root,
        { workspaceDir: workspace, extraRoots: [outside] },
      ))).not.toMatch(/private fixture/)
      // An extra root only widens where a workspace path may lead; a path that does
      // not start in the workspace stays refused even when it lies under the root.
      fs.writeFileSync(path.join(outside, 'direct.pdf'), PDF)
      expect(() => freezeEmailAttachments(
        [{ filename: 'direct.pdf', path: path.join(outside, 'direct.pdf'), size: 1 }],
        root,
        { workspaceDir: workspace, extraRoots: [outside] },
      )).toThrow(/outside the workspace/)
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      fs.rmSync(secretDir, { recursive: true, force: true })
    }
  })

  it('accepts a regular file whose name merely starts with two dots', () => {
    fs.writeFileSync(path.join(workspace, '..report.pdf'), PDF)
    const [frozen] = freeze(path.join(workspace, '..report.pdf'))
    expect(fs.readFileSync(resolveFrozenAttachmentPath(frozen, root)!)).toEqual(PDF)
  })

  it('refuses a hard link, which could name a file from outside the workspace', () => {
    const secret = path.join(outside, 'secret.txt')
    fs.writeFileSync(secret, 'outside secret')
    const linked = path.join(workspace, 'innocent.txt')
    fs.linkSync(secret, linked)
    expect(() => freeze(linked)).toThrow(/hard link/)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('names no real paths in its refusals', () => {
    const secret = path.join(outside, 'secret.txt')
    fs.writeFileSync(secret, 'x')
    fs.symlinkSync(secret, path.join(workspace, 'link.txt'))
    let message = ''
    try { freeze(path.join(workspace, 'link.txt')) } catch (err) { message = (err as Error).message }
    expect(message).toMatch(/outside the workspace/)
    expect(message).not.toContain(outside)
    try { freeze(secret) } catch (err) { message = (err as Error).message }
    expect(message).toMatch(/outside the workspace/)
    expect(message).not.toContain(outside)
  })

  it('fails closed on Linux when the opened descriptor cannot be checked', () => {
    if (process.platform !== 'linux') return
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a')
    const original = fs.readlinkSync
    const spy = vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).startsWith('/proc/self/fd/')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      return (original as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.readlinkSync)
    try {
      expect(() => freeze(path.join(workspace, 'a.txt'))).toThrow(/could not be verified/)
    } finally {
      spy.mockRestore()
    }
  })

  it('accepts files when the workspace directory itself is reached through a symlink', () => {
    const linkedWorkspace = `${workspace}-link`
    fs.symlinkSync(workspace, linkedWorkspace)
    try {
      fs.writeFileSync(path.join(workspace, 'offer.pdf'), PDF)
      const [frozen] = freezeEmailAttachments(
        [{ filename: 'offer.pdf', path: path.join(linkedWorkspace, 'offer.pdf'), size: PDF.length }],
        root,
        { workspaceDir: linkedWorkspace },
      )
      expect(frozen.sha256).toBe(sha256Buffer(PDF))
    } finally {
      fs.rmSync(linkedWorkspace, { force: true })
    }
  })
})

describe('email approval: attachment size limits and streamed delivery (M7)', () => {
  let root: string
  let workspace: string
  const saved = { file: process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB, total: process.env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-freeze-'))
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-ws-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
    if (saved.file === undefined) delete process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB
    else process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB = saved.file
    if (saved.total === undefined) delete process.env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB
    else process.env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB = saved.total
  })

  it('defaults to 25 MB per file and 50 MB per mail, configurable by environment', () => {
    delete process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB
    delete process.env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB
    expect(getEmailApprovalAttachmentLimits()).toEqual({ maxFileBytes: 25 * 1024 * 1024, maxTotalBytes: 50 * 1024 * 1024 })

    process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB = '10'
    process.env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB = '15'
    expect(getEmailApprovalAttachmentLimits()).toEqual({ maxFileBytes: 10 * 1024 * 1024, maxTotalBytes: 15 * 1024 * 1024 })

    process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB = 'nonsense'
    process.env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB = '-3'
    expect(getEmailApprovalAttachmentLimits()).toEqual({ maxFileBytes: 25 * 1024 * 1024, maxTotalBytes: 50 * 1024 * 1024 })
  })

  it('refuses a file above the per-file limit and leaves nothing behind', () => {
    const source = path.join(workspace, 'big.bin')
    fs.writeFileSync(source, Buffer.alloc(2048, 1))
    expect(() => freezeEmailAttachments([{ filename: 'big.bin', path: source, size: 2048 }], root, {
      workspaceDir: workspace,
      maxFileBytes: 1024,
      maxTotalBytes: 10_000,
    })).toThrow(/larger than the limit/)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('refuses attachments that together exceed the per-mail limit', () => {
    for (const name of ['a.bin', 'b.bin']) fs.writeFileSync(path.join(workspace, name), Buffer.alloc(800, 1))
    expect(() => freezeEmailAttachments([
      { filename: 'a.bin', path: path.join(workspace, 'a.bin'), size: 800 },
      { filename: 'b.bin', path: path.join(workspace, 'b.bin'), size: 800 },
    ], root, { workspaceDir: workspace, maxFileBytes: 1024, maxTotalBytes: 1200 })).toThrow(/together exceed/)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('applies the environment limit when no explicit limit is passed', () => {
    process.env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB = '0.001' // ~1 KB
    const source = path.join(workspace, 'big.bin')
    fs.writeFileSync(source, Buffer.alloc(4096, 1))
    expect(() => freezeEmailAttachments([{ filename: 'big.bin', path: source, size: 4096 }], root, { workspaceDir: workspace }))
      .toThrow(/larger than the limit/)
  })

  it('streams a verified frozen copy instead of returning one buffer', async () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })

    const opened = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.size).toBe(PDF.length)
    expect('content' in opened).toBe(false)
    const chunks: Buffer[] = []
    for await (const chunk of opened.stream) chunks.push(chunk as Buffer)
    expect(Buffer.concat(chunks).equals(PDF)).toBe(true)
  })

  it('refuses a frozen copy that grew after freezing before reading or hashing it', async () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })
    const copy = resolveFrozenAttachmentPath(frozen, root)!
    fs.chmodSync(copy, 0o600)
    fs.appendFileSync(copy, Buffer.alloc(4096, 7))

    const read = readFrozenEmailAttachment(frozen, root)
    expect(read.ok).toBe(false)
    expect(!read.ok && read.error).toMatch(/size changed/)
    const opened = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(opened.ok).toBe(false)
    expect(!opened.ok && opened.error).toMatch(/size changed/)
  })

  it('stores frozen copies read-only', () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })
    expect(fs.statSync(resolveFrozenAttachmentPath(frozen, root)!).mode & 0o777).toBe(0o400)
  })

  it('aborts the stream when the copy changes between the hash check and delivery', async () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })
    const opened = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    // Same inode, same length, other bytes — after the check passed.
    const copy = resolveFrozenAttachmentPath(frozen, root)!
    fs.chmodSync(copy, 0o600)
    const fd = fs.openSync(copy, 'r+')
    fs.writeSync(fd, Buffer.alloc(PDF.length, 0x41), 0, PDF.length, 0)
    fs.closeSync(fd)
    await expect((async () => {
      const chunks: Buffer[] = []
      for await (const chunk of opened.stream) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks)
    })()).rejects.toThrow(/changed while it was being sent|SHA-256 mismatch/)
  })

  it.runIf(fs.existsSync('/proc/self/fd'))('closes the file when the delivered stream is destroyed early (client abort)', async () => {
    const source = path.join(workspace, 'big.bin')
    fs.writeFileSync(source, Buffer.alloc(4 * 1024 * 1024, 0x42))
    const [frozen] = freezeEmailAttachments([{ filename: 'big.bin', path: source, size: 4 * 1024 * 1024 }], root, { workspaceDir: workspace })
    const copy = fs.realpathSync(resolveFrozenAttachmentPath(frozen, root)!)
    const openFds = () => fs.readdirSync('/proc/self/fd').filter(fd => {
      try { return fs.readlinkSync(`/proc/self/fd/${fd}`) === copy } catch { return false }
    }).length
    const opened = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    await new Promise<void>(resolve => opened.stream.once('data', () => resolve()))
    expect(openFds()).toBe(1)
    opened.stream.destroy()
    await vi.waitFor(() => expect(openFds()).toBe(0), { timeout: 2000, interval: 10 })

    // Abort before the first chunk was read.
    const early = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(early.ok).toBe(true)
    if (!early.ok) return
    early.stream.destroy()
    await vi.waitFor(() => expect(openFds()).toBe(0), { timeout: 2000, interval: 10 })

    // Read to the end, then destroy: nothing stays open either way.
    const full = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(full.ok).toBe(true)
    if (!full.ok) return
    let bytes = 0
    for await (const chunk of full.stream) bytes += (chunk as Buffer).length
    expect(bytes).toBe(4 * 1024 * 1024)
    full.stream.destroy()
    await vi.waitFor(() => expect(openFds()).toBe(0), { timeout: 2000, interval: 10 })
  })

  it('refuses to stream a copy whose hash no longer matches', async () => {
    const source = path.join(workspace, 'offer.pdf')
    fs.writeFileSync(source, PDF)
    const [frozen] = freezeEmailAttachments([{ filename: 'offer.pdf', path: source, size: PDF.length }], root, { workspaceDir: workspace })
    fs.chmodSync(resolveFrozenAttachmentPath(frozen, root)!, 0o600)
    fs.writeFileSync(resolveFrozenAttachmentPath(frozen, root)!, 'tampered')

    const opened = await openVerifiedFrozenEmailAttachment(frozen, root)
    expect(opened.ok).toBe(false)
    expect(!opened.ok && opened.error).toMatch(/SHA-256 mismatch/)
  })
})

describe('email approval: editing a held mail', () => {
  let db: Database
  let root: string
  let workspace: string
  let sent: EmailSendInput[]
  let account: EmailAccount

  function service() {
    return createEmailApprovalService({
      db,
      client: {
        sendMessage: vi.fn(async (_account: unknown, input: EmailSendInput) => {
          sent.push(input)
          return { messageId: '<sent@example.com>', accepted: input.to, rejected: [], appendedToSent: true }
        }),
      } as unknown as EmailClient,
      getAccount: () => account,
      attachmentDir: () => root,
      workspaceDir: () => workspace,
    })
  }

  function seed(overrides: Partial<CreateEmailSendLogInput> = {}): EmailSendLogEntry {
    const source = path.join(workspace, 'source.pdf')
    fs.writeFileSync(source, PDF)
    const attachments = freezeEmailAttachments([
      { filename: 'offer.pdf', path: source, size: PDF.length },
      { filename: 'notes.txt', path: source, size: PDF.length },
    ], root, { workspaceDir: workspace })
    return createEmailSendLogEntry(db, {
      accountId: 'acc-1',
      accountName: 'Work',
      status: 'pending',
      to: ['stranger@partner.org'],
      subject: 'Offer',
      bodyText: 'Draft text',
      bodyHtml: '<p>Draft text</p>',
      attachments,
      reason: 'Recipients outside the allowlist require human approval: stranger@partner.org (to)',
      ...overrides,
    })
  }

  beforeEach(() => {
    db = new BetterSqlite3(':memory:') as unknown as Database
    initEmailSendLogTable(db)
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-approval-'))
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-approval-ws-'))
    sent = []
    account = { ...ACCOUNT }
    clearEmailApprovalNotifiers()
  })

  afterEach(() => {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it('starts at revision 0', () => {
    expect(seed().revision).toBe(0)
  })

  it('stores the edit, bumps the revision and keeps the original in the audit', async () => {
    const entry = seed()

    const result = await service().edit(entry.id, {
      subject: 'Offer (final)',
      bodyText: 'Final text',
      to: ['stranger@partner.org', 'colleague@example.com'],
      cc: ['team@example.com'],
    }, { name: 'operator' }, 0)

    expect(result.ok).toBe(true)
    const updated = result.entry!
    expect(updated.status).toBe('pending')
    expect(updated.revision).toBe(1)
    expect(updated.subject).toBe('Offer (final)')
    expect(updated.bodyText).toBe('Final text')
    expect(updated.bodyHtml).toBeNull()
    expect(updated.to).toEqual(['stranger@partner.org', 'colleague@example.com'])
    expect(updated.cc).toEqual(['team@example.com'])

    const edits = listEmailSendLogEdits(db, entry.id)
    expect(edits).toHaveLength(1)
    expect(edits[0]).toMatchObject({ revision: 1, editedBy: 'operator' })
    expect(edits[0].before).toMatchObject({ subject: 'Offer', bodyText: 'Draft text', bodyHtml: '<p>Draft text</p>' })
    expect(edits[0].after).toMatchObject({ subject: 'Offer (final)', bodyText: 'Final text' })
  })

  it('re-runs the allowlist: a new outside recipient keeps the mail pending and is named in the reason', async () => {
    account = { ...ACCOUNT, allowlist: { addresses: [], domains: ['example.com'] } }
    const entry = seed({ to: ['boss@example.com'], reason: 'manual' })

    const result = await service().edit(entry.id, { to: ['boss@example.com', 'outsider@evil.test'] }, { name: 'operator' }, 0)

    expect(result.ok).toBe(true)
    expect(result.entry!.status).toBe('pending')
    expect(result.entry!.reason).toContain('outsider@evil.test')
    expect(sent).toHaveLength(0)
  })

  it('refuses recipients the account blocks outright (no approval path)', async () => {
    account = { ...ACCOUNT, requireApproval: false }
    const entry = seed()

    const result = await service().edit(entry.id, { bcc: ['leak@evil.test'] }, { name: 'operator' }, 0)

    expect(result.ok).toBe(false)
    expect(result.ok ? null : result.code).toBe('policy_blocked')
    expect(getEmailSendLogEntry(db, entry.id)!.bcc).toEqual([])
    expect(getEmailSendLogEntry(db, entry.id)!.revision).toBe(0)
  })

  it('rejects malformed or multi-address recipient entries', async () => {
    const entry = seed()
    const svc = service()

    for (const bad of ['not-an-address', 'a@example.com, b@evil.test', 'a@example.com;b@evil.test']) {
      const result = await svc.edit(entry.id, { to: [bad] }, { name: 'operator' }, 0)
      expect(result.ok ? null : result.code).toBe('invalid_edit')
    }
    const empty = await svc.edit(entry.id, { to: [] }, { name: 'operator' }, 0)
    expect(empty.ok ? null : empty.code).toBe('invalid_edit')
  })

  it('strips line breaks from the subject (no header injection)', async () => {
    const entry = seed()
    const result = await service().edit(entry.id, { subject: 'Hi\r\nBcc: leak@evil.test' }, { name: 'operator' }, 0)
    expect(result.entry!.subject).toBe('Hi Bcc: leak@evil.test')
  })

  it('refuses an edit based on an old revision', async () => {
    const entry = seed()
    const svc = service()
    await svc.edit(entry.id, { subject: 'First' }, { name: 'a' }, 0)

    const result = await svc.edit(entry.id, { subject: 'Second' }, { name: 'b' }, 0)

    expect(result.ok ? null : result.code).toBe('stale')
    expect(getEmailSendLogEntry(db, entry.id)!.subject).toBe('First')
  })

  it('refuses to edit a decided mail', async () => {
    const entry = seed()
    const svc = service()
    await svc.reject(entry.id, { name: 'a' })

    const result = await svc.edit(entry.id, { subject: 'Late' }, { name: 'b' }, 0)
    expect(result.ok ? null : result.code).toBe('already_decided')
  })

  it('removes attachments by index and refuses unknown indexes', async () => {
    const entry = seed()
    const svc = service()

    const bad = await svc.edit(entry.id, { removeAttachments: [5] }, { name: 'n' }, 0)
    expect(bad.ok ? null : bad.code).toBe('invalid_edit')

    const result = await svc.edit(entry.id, { removeAttachments: [1] }, { name: 'n' }, 0)
    expect(result.entry!.attachments.map(a => a.filename)).toEqual(['offer.pdf'])
  })

  it('sends the edited version with the frozen, hash-verified attachment bytes', async () => {
    const entry = seed()
    const svc = service()
    const hash = entry.attachments[0].sha256
    await svc.edit(entry.id, { bodyText: 'Final', to: ['stranger@partner.org', 'colleague@example.com'] }, { name: 'n' }, 0)

    const result = await svc.approve(entry.id, { name: 'n' }, { expectedRevision: 1 })

    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toBe('Final')
    expect(sent[0].html).toBeUndefined()
    expect(sent[0].to).toEqual(['stranger@partner.org', 'colleague@example.com'])
    const attachment = sent[0].attachments![0]
    expect(attachment.path).toBeUndefined()
    expect(sha256Buffer(attachment.content as Buffer)).toBe(hash)
  })

  it('does not send when a frozen attachment no longer matches its hash', async () => {
    const entry = seed()
    fs.chmodSync(resolveFrozenAttachmentPath(entry.attachments[0], root)!, 0o600)
    fs.writeFileSync(resolveFrozenAttachmentPath(entry.attachments[0], root)!, 'swapped')

    const result = await service().approve(entry.id, { name: 'n' })

    expect(result.ok ? null : result.code).toBe('integrity_failed')
    expect(result.entry!.status).toBe('failed')
    expect(result.entry!.errorMessage).toMatch(/SHA-256 mismatch/)
    expect(sent).toHaveLength(0)
  })

  it('refuses an approval for a revision the decider did not see', async () => {
    const entry = seed()
    const svc = service()
    await svc.edit(entry.id, { subject: 'Changed' }, { name: 'other' }, 0)

    const result = await svc.approve(entry.id, { name: 'n' }, { expectedRevision: 0 })

    expect(result.ok ? null : result.code).toBe('stale')
    expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('pending')
    expect(sent).toHaveLength(0)
  })

  it('still approves without a revision (chat card, Telegram, old app)', async () => {
    const entry = seed()
    const result = await service().approve(entry.id, { name: 'n' })
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('freezes the workspace attachments of a mail held before freezing existed when it is edited', async () => {
    const source = path.join(workspace, 'legacy.pdf')
    fs.writeFileSync(source, PDF)
    const entry = seed({ attachments: [{ filename: 'legacy.pdf', path: source, size: PDF.length }] })
    const svc = service()

    const edited = await svc.edit(entry.id, { bodyText: 'Edited' }, { name: 'n' }, 0)

    expect(edited.ok).toBe(true)
    const [attachment] = edited.entry!.attachments
    expect(attachment.frozenPath).toBeTruthy()
    expect(attachment.sha256).toBe(sha256Buffer(PDF))
    // The workspace file changes after the review: the reviewed bytes still go out.
    fs.writeFileSync(source, 'swapped')
    expect((await svc.approve(entry.id, { name: 'n' }, { expectedRevision: 1 })).ok).toBe(true)
    expect(Buffer.from(sent[0].attachments![0].content as Buffer).equals(PDF)).toBe(true)
  })

  it('does not pin a legacy attachment that is a symlink leading outside the workspace', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-outside-'))
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), FIXTURE_CONTENT)
      const link = path.join(workspace, 'legacy.pdf')
      fs.symlinkSync(path.join(outside, 'secret.txt'), link)
      const entry = seed({ attachments: [{ filename: 'legacy.pdf', path: link, size: FIXTURE_CONTENT.length }] })

      const edited = await service().edit(entry.id, { bodyText: 'Edited' }, { name: 'n' }, 0)

      expect(edited.ok ? null : edited.code).toBe('invalid_edit')
      expect(!edited.ok && edited.message).toMatch(/outside the workspace/)
      expect(!edited.ok && edited.message).not.toMatch(/private fixture/)
      expect(getEmailSendLogEntry(db, entry.id)!.revision).toBe(0)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('refuses a revision-less approval of an edited mail and points to the web view', async () => {
    const entry = seed()
    const svc = service()
    expect((await svc.edit(entry.id, { to: ['other@partner.org'] }, { name: 'web' }, 0)).ok).toBe(true)

    // An old chat card / Telegram prompt / app screen still shows the original.
    const result = await svc.approve(entry.id, { name: 'telegram' })

    expect(result.ok ? null : result.code).toBe('stale')
    expect(result.ok ? '' : result.message).toMatch(/edited/i)
    expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('pending')
    expect(sent).toHaveLength(0)

    const fresh = await svc.approve(entry.id, { name: 'web' }, { expectedRevision: 1 })
    expect(fresh.ok).toBe(true)
    expect(sent[0].to).toEqual(['other@partner.org'])
  })

  it('does not send an edited mail when the allowlist was tightened to block a recipient before approval', async () => {
    const entry = seed()
    const svc = service()
    expect((await svc.edit(entry.id, { subject: 'Edited' }, { name: 'n' }, 0)).ok).toBe(true)
    account = { ...ACCOUNT, requireApproval: false }

    const result = await svc.approve(entry.id, { name: 'n' }, { expectedRevision: 1 })

    expect(result.ok ? null : result.code).toBe('policy_blocked')
    expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('pending')
    expect(sent).toHaveLength(0)
  })

  it('does not send an unedited mail when the account now blocks its recipient outright', async () => {
    const entry = seed()
    account = { ...ACCOUNT, requireApproval: false }

    const result = await service().approve(entry.id, { name: 'n' })

    expect(result.ok ? null : result.code).toBe('policy_blocked')
    expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('pending')
    expect(sent).toHaveLength(0)
  })

  it('still approves an unedited mail whose recipients still need approval', async () => {
    const entry = seed()
    const result = await service().approve(entry.id, { name: 'n' })
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('re-checks the current allowlist before a retry', async () => {
    const entry = seed({ status: 'failed' })
    account = { ...ACCOUNT, requireApproval: false }

    const result = await service().retry(entry.id, { name: 'n' })

    expect(result.ok ? null : result.code).toBe('policy_blocked')
    expect(getEmailSendLogEntry(db, entry.id)!.status).toBe('failed')
    expect(sent).toHaveLength(0)
  })
})
