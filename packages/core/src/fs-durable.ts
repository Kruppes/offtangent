import fs from 'node:fs'

/**
 * Error codes meaning "this platform / file system cannot fsync a
 * directory" (Windows, some network mounts). Those are swallowed silently.
 */
const UNSUPPORTED_DIR_FSYNC = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR', 'ENOSYS', 'EPERM', 'EACCES'])

export interface DirFsyncLogger {
  warn: (msg: string) => void
}

/**
 * fsync a directory after a rename into it (best effort).
 *
 * Third review 5.4: unsupported-platform errors are swallowed; any other
 * error (EIO, ENOSPC, …) is reported with its code only. The save does NOT
 * fail: the rename already happened, and a rollback afterwards would damage
 * the new state. No power-loss guarantee is claimed on that path.
 */
export function fsyncDirectory(dir: string, logger: DirFsyncLogger = console): void {
  let fd: number | undefined
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY)
    fs.fsyncSync(fd)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (typeof code !== 'string' || !UNSUPPORTED_DIR_FSYNC.has(code)) {
      const shown = typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? code : 'unknown'
      logger.warn(`[axiom] Directory fsync failed (${shown}); the rename is done but not confirmed durable`)
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}
