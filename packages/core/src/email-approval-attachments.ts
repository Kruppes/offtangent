import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { guessMimeType } from './tool-output-limits.js'
import { boardRendererAppUrl } from './board-renderer-registry.js'
import { getDataDir } from './uploads.js'
import type { EmailSendLogAttachment } from './email-send-log.js'

/**
 * Attachments of a held mail are frozen when the mail is held: the workspace
 * file is copied out of the agent's reach and hashed. Review, preview and the
 * later send all read the copy, and the send refuses a copy whose hash no
 * longer matches — the PDF the reviewer saw is the PDF that leaves.
 */

const FROZEN_SEGMENT = /^[0-9a-f-]{36}\/\d{1,3}$/

export function getEmailApprovalAttachmentDir(): string {
  return path.join(getDataDir(), 'email-approval-attachments')
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

export interface EmailApprovalAttachmentLimits {
  maxFileBytes: number
  maxTotalBytes: number
}

const DEFAULT_MAX_FILE_MB = 25
const DEFAULT_MAX_TOTAL_MB = 50
const MB = 1024 * 1024

function limitFromEnv(raw: string | undefined, fallbackMb: number): number {
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw)
  const mb = Number.isFinite(value) && value > 0 ? value : fallbackMb
  return Math.max(1, Math.floor(mb * MB))
}

/**
 * Size limits for attachments of a held mail. Every byte of a frozen copy is
 * read into memory once when it is pinned and again when it is sent, so the
 * limits bound the memory a single mail can take.
 * `EMAIL_APPROVAL_MAX_ATTACHMENT_MB` (per file, default 25) and
 * `EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB` (per mail, default 50).
 */
export function getEmailApprovalAttachmentLimits(env: NodeJS.ProcessEnv = process.env): EmailApprovalAttachmentLimits {
  return {
    maxFileBytes: limitFromEnv(env.EMAIL_APPROVAL_MAX_ATTACHMENT_MB, DEFAULT_MAX_FILE_MB),
    maxTotalBytes: limitFromEnv(env.EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB, DEFAULT_MAX_TOTAL_MB),
  }
}

function formatLimit(bytes: number): string {
  return bytes >= MB ? `${Number((bytes / MB).toFixed(2))} MB` : `${bytes} bytes`
}

// O_NOFOLLOW: a final symlink swapped in after the path check fails to open
// instead of being followed. O_NONBLOCK: opening a FIFO returns at once instead
// of waiting for a writer; fstat then rejects it as not a regular file.
const SAFE_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

function isInside(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate)
  // `..report.pdf` is a normal name inside; only a `..` segment leaves the base.
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

const SAFE_ROOT = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/

/**
 * Additional roots a workspace path may lead to through a symlink, e.g. the
 * share that holds projects symlinked into the workspace.
 * `EMAIL_ATTACHMENT_EXTRA_ROOTS` is a colon-separated list of absolute paths;
 * the filesystem root, relative paths and paths with `.`/`..` segments are
 * ignored. A path must still start in the workspace — an extra root only
 * widens where it may resolve to.
 */
export function getEmailAttachmentExtraRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.EMAIL_ATTACHMENT_EXTRA_ROOTS ?? ''
  return raw.split(':')
    .map(entry => entry.trim())
    .filter(entry => SAFE_ROOT.test(entry) && !entry.split('/').some(segment => segment === '.' || segment === '..'))
}

/** Real paths of the roots a source may resolve into; missing extra roots are skipped. */
export function resolveAllowedAttachmentRoots(workspaceDir: string, extraRoots: string[]): string[] {
  const roots = [fs.realpathSync(workspaceDir)]
  for (const root of extraRoots) {
    try {
      roots.push(fs.realpathSync(root))
    } catch {
      // An extra root that does not exist cannot contain anything.
    }
  }
  return roots
}

function isInsideAny(roots: string[], candidate: string): boolean {
  return roots.some(root => isInside(root, candidate))
}

/**
 * Path the kernel actually opened, to catch a directory swapped during the
 * check. On Linux an unreadable `/proc/self/fd` fails closed (throws); other
 * platforms have no such view and return null.
 */
function openedPath(fd: number, filename: string): string | null {
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`)
  } catch {
    if (process.platform === 'linux') {
      throw new Error(`Attachment "${filename}" could not be verified as a workspace file.`)
    }
    return null
  }
}

function readExactly(fd: number, size: number): Buffer {
  const buffer = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const read = fs.readSync(fd, buffer, offset, size - offset, offset)
    if (read === 0) break
    offset += read
  }
  return offset === size ? buffer : buffer.subarray(0, offset)
}

/**
 * Reads one workspace file for pinning. The path must start in the workspace,
 * is resolved with all its symlinks and must end inside the (equally resolved)
 * workspace or one of the configured extra roots; the file is
 * then opened without following a final symlink and without blocking, checked
 * on the open descriptor to be a regular file within the size limit, and
 * exactly those bytes are read through that descriptor.
 */
function readWorkspaceAttachment(
  filename: string,
  source: string,
  workspaceDir: string,
  allowedRoots: string[],
  maxFileBytes: number,
): Buffer {
  const lexical = path.resolve(source)
  if (!isInside(path.resolve(workspaceDir), lexical) && !isInside(allowedRoots[0], lexical)) {
    throw new Error(`Attachment "${filename}" is outside the workspace.`)
  }
  const real = fs.realpathSync(source)
  if (!isInsideAny(allowedRoots, real)) {
    throw new Error(`Attachment "${filename}" is outside the workspace.`)
  }
  let fd: number
  try {
    fd = fs.openSync(real, SAFE_OPEN_FLAGS)
  } catch (err) {
    // The raw error names the real path; the caller shows this text to the agent and the editor.
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw new Error(`Attachment "${filename}" is not a regular file.`)
    throw new Error(`Attachment "${filename}" could not be opened${code ? ` (${code})` : ''}.`)
  }
  try {
    const opened = openedPath(fd, filename)
    if (opened !== null && !isInsideAny(allowedRoots, opened)) {
      throw new Error(`Attachment "${filename}" is outside the workspace.`)
    }
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error(`Attachment "${filename}" is not a regular file.`)
    // A hard link carries no path of its origin: realpath and /proc only see
    // the name inside the workspace, while the inode may belong to a file
    // from anywhere on the same filesystem. Such files are refused.
    if (stat.nlink > 1) {
      throw new Error(`Attachment "${filename}" is a hard link (${stat.nlink} names) and cannot be attached — attach a copy instead.`)
    }
    if (stat.size > maxFileBytes) {
      throw new Error(`Attachment "${filename}" is larger than the limit (${formatLimit(stat.size)} > ${formatLimit(maxFileBytes)}).`)
    }
    return readExactly(fd, stat.size)
  } finally {
    fs.closeSync(fd)
  }
}

export interface ReadEmailWorkspaceAttachmentsOptions {
  /** Workspace the sources must live in; symlinks leading out of it are refused. */
  workspaceDir: string
  /** Roots a workspace symlink may lead to; defaults to `EMAIL_ATTACHMENT_EXTRA_ROOTS`. */
  extraRoots?: string[]
  maxFileBytes?: number
  maxTotalBytes?: number
}

/**
 * Reads workspace attachments for a direct (not held) send with the same
 * checks as freezing: inside the workspace after resolving symlinks, opened
 * without following a final symlink and without blocking, a regular file with
 * a single name, within the limits — and the bytes come from that checked
 * descriptor, so SMTP never gets a path that could be swapped in between.
 */
export function readEmailWorkspaceAttachments(
  attachments: Array<{ filename: string; path?: string }>,
  options: ReadEmailWorkspaceAttachmentsOptions,
): Array<{ filename: string; content: Buffer }> {
  const limits = getEmailApprovalAttachmentLimits()
  const maxFileBytes = options.maxFileBytes ?? limits.maxFileBytes
  const maxTotalBytes = options.maxTotalBytes ?? limits.maxTotalBytes
  const allowedRoots = resolveAllowedAttachmentRoots(options.workspaceDir, options.extraRoots ?? getEmailAttachmentExtraRoots())
  let total = 0
  return attachments.map(attachment => {
    if (!attachment.path) throw new Error(`Attachment "${attachment.filename}" has no source file.`)
    const content = readWorkspaceAttachment(attachment.filename, attachment.path, options.workspaceDir, allowedRoots, maxFileBytes)
    total += content.length
    if (total > maxTotalBytes) {
      throw new Error(`Attachments together exceed the limit of ${formatLimit(maxTotalBytes)} per mail.`)
    }
    return { filename: attachment.filename, content }
  })
}

export interface FreezeEmailAttachmentsOptions {
  /** Workspace the sources must live in; symlinks leading out of it are refused. */
  workspaceDir: string
  /** Roots a workspace symlink may lead to; defaults to `EMAIL_ATTACHMENT_EXTRA_ROOTS`. */
  extraRoots?: string[]
  maxFileBytes?: number
  maxTotalBytes?: number
}

/**
 * Copies every attachment that still points at a workspace file into a fresh
 * batch directory below `root`. Returns new metadata (frozenPath + sha256).
 * Throws when a source is outside the workspace, not a regular file, over the
 * size limits, or a copy cannot be written, so the caller never holds a mail
 * whose attachment it could not pin. Nothing is left behind on failure.
 */
export function freezeEmailAttachments(
  attachments: EmailSendLogAttachment[],
  root: string = getEmailApprovalAttachmentDir(),
  options: FreezeEmailAttachmentsOptions,
): EmailSendLogAttachment[] {
  if (attachments.length === 0) return []
  const limits = getEmailApprovalAttachmentLimits()
  const maxFileBytes = options.maxFileBytes ?? limits.maxFileBytes
  const maxTotalBytes = options.maxTotalBytes ?? limits.maxTotalBytes
  const allowedRoots = resolveAllowedAttachmentRoots(options.workspaceDir, options.extraRoots ?? getEmailAttachmentExtraRoots())
  const batch = randomUUID()
  const dir = path.join(root, batch)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    let total = 0
    return attachments.map((attachment, index) => {
      if (!attachment.path) throw new Error(`Attachment "${attachment.filename}" has no source file.`)
      const target = path.join(dir, String(index))
      // Read once and write those exact bytes: hashing the source and copying
      // separately would leave a window in which the two differ.
      const bytes = readWorkspaceAttachment(attachment.filename, attachment.path, options.workspaceDir, allowedRoots, maxFileBytes)
      total += bytes.length
      if (total > maxTotalBytes) {
        throw new Error(`Attachments together exceed the limit of ${formatLimit(maxTotalBytes)} per mail.`)
      }
      fs.writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' })
      // Read-only from here on: nothing in the server writes a frozen copy again.
      fs.chmodSync(target, 0o400)
      return {
        filename: attachment.filename,
        size: bytes.length,
        contentType: attachment.contentType ?? guessMimeType(attachment.filename, bytes),
        sha256: sha256Buffer(bytes),
        frozenPath: `${batch}/${index}`,
        sourcePath: attachment.path,
      }
    })
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

/** Absolute path of a frozen copy, or null when the stored reference is not one. */
export function resolveFrozenAttachmentPath(
  attachment: EmailSendLogAttachment,
  root: string = getEmailApprovalAttachmentDir(),
): string | null {
  const ref = attachment.frozenPath
  if (!ref || !FROZEN_SEGMENT.test(ref)) return null
  const base = path.resolve(root)
  const candidate = path.resolve(base, ref)
  if (!isInside(base, candidate)) return null
  return candidate
}

export type FrozenAttachmentRead =
  | { ok: true; content: Buffer }
  | { ok: false; error: string }

function missingCopy(attachment: EmailSendLogAttachment): { ok: false; error: string } {
  return { ok: false, error: `Frozen copy of "${attachment.filename}" is missing.` }
}

function notRegular(attachment: EmailSendLogAttachment): { ok: false; error: string } {
  return { ok: false, error: `Frozen copy of "${attachment.filename}" is not a regular file.` }
}

function sizeChanged(attachment: EmailSendLogAttachment): { ok: false; error: string } {
  return {
    ok: false,
    error: `Attachment "${attachment.filename}" changed after it was held (size changed; SHA-256 mismatch) — not sent.`,
  }
}

/**
 * The frozen copy must still have the size recorded at freezing and stay
 * within the per-file limit, checked on the descriptor BEFORE anything is
 * allocated or hashed: a copy that grew is refused without reading it.
 */
function sizeProblem(attachment: EmailSendLogAttachment, size: number): { ok: false; error: string } | null {
  if (typeof attachment.size === 'number' && attachment.size !== size) return sizeChanged(attachment)
  const { maxFileBytes } = getEmailApprovalAttachmentLimits()
  if (size > Math.max(maxFileBytes, typeof attachment.size === 'number' ? attachment.size : 0)) {
    return { ok: false, error: `Frozen copy of "${attachment.filename}" is larger than the limit (${formatLimit(size)} > ${formatLimit(maxFileBytes)}).` }
  }
  return null
}

function mismatch(attachment: EmailSendLogAttachment): { ok: false; error: string } {
  return {
    ok: false,
    error: `Attachment "${attachment.filename}" changed after it was held (SHA-256 mismatch) — not sent.`,
  }
}

/**
 * Reads a frozen copy and verifies it against the stored hash — used by the
 * send, which needs the whole buffer anyway (bounded by the freeze limits).
 */
export function readFrozenEmailAttachment(
  attachment: EmailSendLogAttachment,
  root: string = getEmailApprovalAttachmentDir(),
): FrozenAttachmentRead {
  const filePath = resolveFrozenAttachmentPath(attachment, root)
  if (!filePath || !attachment.sha256) {
    return { ok: false, error: `Attachment "${attachment.filename}" has no frozen copy.` }
  }
  let fd: number
  try {
    fd = fs.openSync(filePath, SAFE_OPEN_FLAGS)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ELOOP' ? notRegular(attachment) : missingCopy(attachment)
  }
  let content: Buffer
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return notRegular(attachment)
    const tooBig = sizeProblem(attachment, stat.size)
    if (tooBig) return tooBig
    content = readExactly(fd, stat.size)
  } catch {
    return missingCopy(attachment)
  } finally {
    fs.closeSync(fd)
  }
  if (sha256Buffer(content) !== attachment.sha256) return mismatch(attachment)
  return { ok: true, content }
}

export type FrozenAttachmentStream =
  | { ok: true; stream: Readable; size: number }
  | { ok: false; error: string }

/**
 * Opens a frozen copy for the preview route: hashes it through one descriptor
 * and, only when the hash matches, streams it from that same descriptor — the
 * preview never holds the whole file in memory.
 */
export async function openVerifiedFrozenEmailAttachment(
  attachment: EmailSendLogAttachment,
  root: string = getEmailApprovalAttachmentDir(),
): Promise<FrozenAttachmentStream> {
  const filePath = resolveFrozenAttachmentPath(attachment, root)
  if (!filePath || !attachment.sha256) {
    return { ok: false, error: `Attachment "${attachment.filename}" has no frozen copy.` }
  }
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(filePath, SAFE_OPEN_FLAGS)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ELOOP' ? notRegular(attachment) : missingCopy(attachment)
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      await handle.close()
      return notRegular(attachment)
    }
    const tooBig = sizeProblem(attachment, stat.size)
    if (tooBig) {
      await handle.close()
      return tooBig
    }
    const hash = createHash('sha256')
    if (stat.size > 0) {
      for await (const chunk of handle.createReadStream({ start: 0, end: stat.size - 1, autoClose: false })) {
        hash.update(chunk as Buffer)
      }
    }
    if (hash.digest('hex') !== attachment.sha256) {
      await handle.close()
      return mismatch(attachment)
    }
    if (stat.size === 0) {
      await handle.close()
      return { ok: true, stream: Readable.from([]), size: 0 }
    }
    // The delivered bytes are hashed again on the way out: a copy changed
    // between the check above and delivery ends the stream with an error
    // instead of completing it, so the client sees an aborted download.
    const source = handle.createReadStream({ start: 0, end: stat.size - 1, autoClose: true })
    const expected = attachment.sha256
    const delivered = createHash('sha256')
    let length = 0
    const stream = source.pipe(new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        delivered.update(chunk)
        length += chunk.length
        callback(null, chunk)
      },
      flush(callback) {
        if (length !== stat.size || delivered.digest('hex') !== expected) {
          callback(new Error(`Attachment "${attachment.filename}" changed while it was being sent (SHA-256 mismatch).`))
          return
        }
        callback()
      },
      // A client that hangs up destroys only this stream; close the file too.
      destroy(err, callback) {
        source.destroy()
        callback(err)
      },
    }))
    source.on('error', err => stream.destroy(err))
    return { ok: true, stream, size: stat.size }
  } catch {
    await handle.close().catch(() => {})
    return missingCopy(attachment)
  }
}

/**
 * Link to the edit/preview view of a held mail in the web UI, for channels
 * that cannot edit or preview themselves (Telegram, chat card). Null when
 * `PUBLIC_BASE_URL` is not configured — the channel then names the page only.
 */
export function emailApprovalWebUrl(entryId: string, baseUrl: string | null = boardRendererAppUrl()): string | null {
  if (!baseUrl) return null
  return `${baseUrl}/email?entry=${encodeURIComponent(entryId)}`
}

/** One attachment line for text channels: name, size and the short checksum. */
export function formatEmailApprovalAttachmentLine(attachment: EmailSendLogAttachment): string {
  const size = formatAttachmentSize(attachment.size)
  const hash = attachment.sha256 ? `, SHA-256 ${attachment.sha256.slice(0, 12)}…` : ''
  return `${attachment.filename} (${size}${hash})`
}

function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
