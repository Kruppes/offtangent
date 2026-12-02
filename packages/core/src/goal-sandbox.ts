/**
 * Goal mode check sandbox (Spec v2 §4, step S3).
 *
 * A check runs an approved argv. The runner never executes it unconfined:
 * it needs a sandbox backend that can (a) cut the network when the definition
 * says `network: false` and (b) make the whole filesystem read-only except the
 * definition's `write_paths`. If no backend with these properties works at
 * runtime, the check is REFUSED (fail-closed), never run with more rights.
 *
 * Backends:
 * - bwrap (preferred): `--unshare-all` (user, pid, ipc, uts, cgroup, net),
 *   `--ro-bind / /`, rw binds only for write_paths, /data hidden behind a tmpfs,
 *   private /tmp-style dir for $TMPDIR, `--die-with-parent --new-session`.
 * - unshare (fallback): `unshare -Urn` isolates the network only. It cannot
 *   confine writes without a mount-namespace script, so the runner refuses
 *   every check with it (reported as such); it exists so the refusal names the
 *   missing capability instead of "no sandbox".
 *
 * Measured 2026-11-20 (docs/goal-mode-sandbox.md): neither works in a container with
 * Docker's default seccomp + AppArmor profile; that is the expected default and
 * results in refusals.
 */
import { execFile } from 'node:child_process'

export interface SandboxSpec {
  argv: string[]
  cwd: string
  /** Absolute, already resolved paths that stay writable. */
  writePaths: string[]
  network: boolean
  /** Absolute paths hidden behind an empty tmpfs (e.g. /data with secrets). */
  hidePaths: string[]
  /**
   * Masks (S6): `path` is covered by an empty read-only tmpfs and only the
   * `expose` subpaths are bound back read-only (e.g. the worktree area with the
   * task's own worktree). write_paths are bound rw afterwards, so a write path
   * inside an exposed subpath stays writable.
   */
  masks?: SandboxMask[]
}

export interface SandboxMask {
  path: string
  expose: string[]
}

const isInsideOrSame = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith('/') ? root : root + '/')

/**
 * Write paths inside a mask but outside every exposed subpath would punch a
 * hole into the mask (another task's worktree). Returns the first such path.
 */
export function writePathOutsideMask(writePaths: string[], masks: SandboxMask[] | undefined): string | null {
  for (const m of masks ?? []) {
    for (const w of writePaths) {
      if (isInsideOrSame(w, m.path) && !m.expose.some((e) => isInsideOrSame(w, e))) return w
    }
  }
  return null
}

export interface CheckSandbox {
  kind: 'bwrap' | 'unshare'
  /** Can run without network (own net namespace). */
  isolatesNetwork: boolean
  /** Can restrict writes to SandboxSpec.writePaths. */
  confinesWrites: boolean
  /** Command line that runs spec.argv inside the sandbox. */
  wrap(spec: SandboxSpec): { file: string; args: string[] }
}

/** Paths hidden from every check unless the check's cwd or a write path lies inside. */
export const GOAL_SANDBOX_DEFAULT_HIDE = ['/data', '/etc/axiom']

export function bwrapArgs(spec: SandboxSpec, bin = 'bwrap'): { file: string; args: string[] } {
  const args = ['--unshare-all']
  if (spec.network) args.push('--share-net')
  args.push('--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc')
  for (const h of spec.hidePaths) {
    const needed = [spec.cwd, ...spec.writePaths].some((p) => p === h || p.startsWith(h.endsWith('/') ? h : h + '/'))
    // empty AND read-only: the check can neither read nor plant anything there
    if (!needed) args.push('--tmpfs', h, '--remount-ro', h)
  }
  // Order matters: tmpfs over the area, own subpaths back (ro), remount the
  // tmpfs read-only (recursive, also the exposed binds), THEN the rw binds of
  // write_paths on top. bwrap creates the mount points inside the fresh tmpfs.
  for (const m of spec.masks ?? []) {
    args.push('--tmpfs', m.path)
    for (const e of m.expose) args.push('--ro-bind', e, e)
    args.push('--remount-ro', m.path)
  }
  for (const w of spec.writePaths) args.push('--bind', w, w)
  args.push('--chdir', spec.cwd, '--', ...spec.argv)
  return { file: bin, args }
}

export const bwrapSandbox = (bin = 'bwrap'): CheckSandbox => ({
  kind: 'bwrap',
  isolatesNetwork: true,
  confinesWrites: true,
  wrap: (spec) => bwrapArgs(spec, bin),
})

export const unshareSandbox = (bin = 'unshare'): CheckSandbox => ({
  kind: 'unshare',
  isolatesNetwork: true,
  confinesWrites: false,
  wrap: (spec) => ({ file: bin, args: [...(spec.network ? ['-U'] : ['-Urn']), '--', ...spec.argv] }),
})

export type ProbeExec = (file: string, args: string[]) => Promise<{ code: number | null; stderr: string }>

const realProbeExec: ProbeExec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } }, (err, _out, stderr) => {
      const raw = (err as { code?: unknown } | null)?.code
      const code = err ? (typeof raw === 'number' ? raw : null) : 0
      resolve({ code, stderr: String(stderr ?? '') })
    })
  })

export interface SandboxDetection {
  sandbox: CheckSandbox | null
  /** Why each backend was rejected (for the refusal message and get_task). */
  notes: string[]
}

/**
 * Probes the backends by actually starting them with the isolation the runner
 * needs (net namespace + read-only root). A binary that exists but cannot
 * create namespaces (default Docker seccomp/AppArmor) counts as unavailable.
 */
export async function detectSandbox(exec: ProbeExec = realProbeExec): Promise<SandboxDetection> {
  const notes: string[] = []
  const probe = bwrapArgs({ argv: ['true'], cwd: '/', writePaths: [], network: false, hidePaths: [] })
  const b = await exec(probe.file, probe.args)
  if (b.code === 0) return { sandbox: bwrapSandbox(), notes }
  notes.push(`bwrap unavailable: ${firstLine(b.stderr) || `exit ${b.code}`}`)
  const u = await exec('unshare', ['-Urn', '--', 'true'])
  if (u.code === 0) return { sandbox: unshareSandbox(), notes }
  notes.push(`unshare unavailable: ${firstLine(u.stderr) || `exit ${u.code}`}`)
  return { sandbox: null, notes }
}

const DETECT_TTL_MS = 10 * 60_000
let cached: { at: number; value: Promise<SandboxDetection> } | null = null

/** detectSandbox with a 10-minute cache (namespaces rarely change at runtime). */
export function detectSandboxCached(now = Date.now()): Promise<SandboxDetection> {
  if (!cached || now - cached.at > DETECT_TTL_MS) cached = { at: now, value: detectSandbox() }
  return cached.value
}

function firstLine(s: string): string {
  return s.split('\n').find((l) => l.trim())?.trim().slice(0, 200) ?? ''
}

/** Returns the capability the sandbox lacks for this definition, or null. */
export function sandboxShortfall(sandbox: CheckSandbox | null, needs: { network: boolean }): string | null {
  if (!sandbox) return 'no working sandbox (bwrap/unshare cannot create namespaces here)'
  if (!sandbox.confinesWrites) return `sandbox ${sandbox.kind} cannot restrict writes to write_paths`
  if (!needs.network && !sandbox.isolatesNetwork) return `sandbox ${sandbox.kind} cannot cut the network (network:false)`
  return null
}
