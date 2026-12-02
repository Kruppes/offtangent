/**
 * Goal mode check runner (Spec v2 §4, step S3).
 *
 * Runs ONE approved check definition inside a sandbox (goal-sandbox.ts):
 * - execFile with the approved argv, no shell, no expansion;
 * - empty environment plus `env_allow` (+ `secrets` by name), PATH falls back
 *   to a fixed default only if allowed; TMPDIR is a fresh private directory;
 * - network cut when `network:false`, writes only to `write_paths`;
 * - own process group; timeout and AbortSignal (cancel_task) kill the group
 *   (SIGTERM, then SIGKILL after a grace period);
 * - output kept bounded while streaming, then secret values of the listed
 *   secrets are replaced, then redactKnown/sealText, then cut to
 *   `max_output_chars` (head + tail).
 *
 * Fail-closed: without a sandbox that can confine writes (and cut the network
 * for `network:false`) the check is REFUSED and never started.
 *
 * Exit classes (§4): 0 = pass, 1–125 = fail, ≥126 / signal / timeout =
 * check_error (counts as red). 125 has no special meaning.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { GoalCheckDefinition } from './goal-checks.js'
import { GOAL_SANDBOX_DEFAULT_HIDE, sandboxShortfall, writePathOutsideMask, type CheckSandbox, type SandboxMask } from './goal-sandbox.js'
import { sealText } from './secret-boundary.js'

export type GoalCheckStatus = 'pass' | 'fail' | 'check_error' | 'refused'

export interface GoalCheckRunResult {
  status: GoalCheckStatus
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
  /** Redacted and capped combined stdout/stderr. Empty when refused. */
  output: string
  /** Raw combined output length in characters (before capping). */
  outputChars: number
  sandbox: CheckSandbox['kind'] | null
  /** Reason for `refused` / `check_error`. */
  reason?: string
}

export interface RunGoalCheckOptions {
  /** Sandbox from detectSandboxCached(); null = none available (refuses). */
  sandbox: CheckSandbox | null
  /** Source of env values for env_allow/secrets (default process.env). */
  env?: NodeJS.ProcessEnv
  /** Cancel (cancel_task): kills the process group. */
  signal?: AbortSignal
  /** Grace period between SIGTERM and SIGKILL (default 5 s). */
  killGraceMs?: number
  /** Redaction after the listed secret values are masked (default sealText strong). */
  redact?: (text: string) => string
  /** Parent dir for the private TMPDIR (default os.tmpdir()). */
  tmpRoot?: string
  /** Paths hidden from the check (default GOAL_SANDBOX_DEFAULT_HIDE). */
  hidePaths?: string[]
  /** Masks (S6): e.g. worktree area with only the task's own worktree visible. */
  masks?: SandboxMask[]
}

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

const defaultRedact = (text: string): string => sealText(text, { tier: 'strong', source: 'goal-check' }).text

/** Exit code / signal → status class (§4). */
export function classifyExit(code: number | null, signal: string | null, timedOut: boolean, aborted: boolean): GoalCheckStatus {
  if (timedOut || aborted || signal || code === null) return 'check_error'
  if (code === 0) return 'pass'
  if (code >= 126) return 'check_error'
  return 'fail'
}

/** Resolves `$TMPDIR` and `<cwd>` placeholders; rejects relative or escaping paths. */
export function resolveWritePaths(paths: string[], cwd: string, tmpdir: string): { ok: true; value: string[] } | { ok: false; error: string } {
  const out = new Set<string>([tmpdir])
  for (const raw of paths) {
    const p = raw.replace(/^\$TMPDIR(?=\/|$)/, tmpdir).replace(/^<cwd>(?=\/|$)/, cwd)
    if (!path.isAbsolute(p)) return { ok: false, error: `write path ${raw} is not absolute` }
    // '..' is rejected on the raw path: normalize() would silently resolve it.
    if (p.split('/').includes('..')) return { ok: false, error: `write path ${raw} contains '..'` }
    const norm = path.normalize(p)
    if (norm === '/') return { ok: false, error: `write path ${raw} is not allowed` }
    out.add(norm.replace(/\/+$/, ''))
  }
  return { ok: true, value: [...out] }
}

/** Builds the child environment: nothing but the allowlist (+ named secrets) and a private TMPDIR. */
export function buildCheckEnv(def: Pick<GoalCheckDefinition, 'env_allow' | 'secrets'>, source: NodeJS.ProcessEnv, tmpdir: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of [...def.env_allow, ...def.secrets]) {
    const v = source[name]
    if (typeof v === 'string') env[name] = v
  }
  if (!env.PATH && def.env_allow.includes('PATH')) env.PATH = DEFAULT_PATH
  env.TMPDIR = tmpdir
  return env
}

/** Keeps the first `head` and the last `tail` characters of a stream, bounded in memory. */
class BoundedCapture {
  private headBuf = ''
  private tailBuf = ''
  total = 0
  constructor(private readonly head: number, private readonly tail: number) {}
  push(chunk: string): void {
    this.total += chunk.length
    if (this.headBuf.length < this.head) {
      const take = this.head - this.headBuf.length
      this.headBuf += chunk.slice(0, take)
      chunk = chunk.slice(take)
    }
    if (chunk) this.tailBuf = (this.tailBuf + chunk).slice(-this.tail)
  }
  text(): { text: string; truncated: boolean } {
    const truncated = this.total > this.headBuf.length + this.tailBuf.length
    return { text: truncated ? `${this.headBuf}\n[… ${this.total - this.headBuf.length - this.tailBuf.length} chars cut …]\n${this.tailBuf}` : this.headBuf + this.tailBuf, truncated }
  }
}

/** Caps text to `max` chars: 25 % head, 75 % tail (test failures sit at the end). */
export function capOutput(text: string, max: number): string {
  if (text.length <= max) return text
  const marker = `\n[… output cut to ${max} chars …]\n`
  const room = Math.max(0, max - marker.length)
  const head = Math.floor(room / 4)
  return text.slice(0, head) + marker + text.slice(text.length - (room - head))
}

/** Replaces the values of listed secrets before generic redaction. */
export function maskSecretValues(text: string, names: string[], env: Record<string, string>): string {
  let out = text
  const values = names.map((n) => ({ n, v: env[n] })).filter((x): x is { n: string; v: string } => typeof x.v === 'string' && x.v.length >= 4)
  values.sort((a, b) => b.v.length - a.v.length)
  for (const { n, v } of values) out = out.split(v).join(`[secret:${n}]`)
  return out
}

export async function runGoalCheck(def: GoalCheckDefinition, opts: RunGoalCheckOptions): Promise<GoalCheckRunResult> {
  const started = Date.now()
  const refused = (reason: string): GoalCheckRunResult => ({
    status: 'refused', exitCode: null, signal: null, timedOut: false, aborted: false,
    durationMs: Date.now() - started, output: '', outputChars: 0, sandbox: opts.sandbox?.kind ?? null, reason,
  })

  const shortfall = sandboxShortfall(opts.sandbox, { network: def.network })
  if (shortfall) return refused(`goal check ${def.id} refused: ${shortfall}`)
  const sandbox = opts.sandbox as CheckSandbox
  if (opts.signal?.aborted) return refused(`goal check ${def.id} refused: cancelled before start`)
  try {
    if (!fs.statSync(def.cwd).isDirectory()) return refused(`goal check ${def.id} refused: cwd ${def.cwd} is not a directory`)
  } catch {
    return refused(`goal check ${def.id} refused: cwd ${def.cwd} does not exist`)
  }

  const tmpdir = fs.mkdtempSync(path.join(opts.tmpRoot ?? os.tmpdir(), `goal-check-${def.id}-`))
  try {
    const wp = resolveWritePaths(def.write_paths, def.cwd, tmpdir)
    if (!wp.ok) return refused(`goal check ${def.id} refused: ${wp.error}`)
    for (const p of wp.value) {
      try {
        fs.mkdirSync(p, { recursive: true })
      } catch {
        return refused(`goal check ${def.id} refused: write path ${p} cannot be created`)
      }
    }
    const masks = (opts.masks ?? []).filter((m) => fs.existsSync(m.path))
    const hole = writePathOutsideMask(wp.value, masks)
    if (hole) return refused(`goal check ${def.id} refused: write path ${hole} lies in the masked worktree area outside the task worktree`)
    if (masks.some((m) => !m.expose.some((e) => def.cwd === e || def.cwd.startsWith(e + '/')) && (def.cwd === m.path || def.cwd.startsWith(m.path + '/')))) {
      return refused(`goal check ${def.id} refused: cwd ${def.cwd} lies in the masked worktree area outside the task worktree`)
    }
    const env = buildCheckEnv(def, opts.env ?? process.env, tmpdir)
    const cmd = sandbox.wrap({
      argv: def.argv,
      cwd: def.cwd,
      writePaths: wp.value,
      network: def.network,
      // Only existing paths: there is nothing to hide behind a missing path, and
      // bwrap cannot create the mount point on the read-only root (sidecar has
      // no /data at all; measured S3b).
      hidePaths: (opts.hidePaths ?? GOAL_SANDBOX_DEFAULT_HIDE).filter((p) => fs.existsSync(p)),
      masks,
    })

    const max = def.max_output_chars
    const capture = new BoundedCapture(max, max * 3)
    let timedOut = false
    let aborted = false
    const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      const child = spawn(cmd.file, cmd.args, { cwd: def.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (d: string) => capture.push(d))
      child.stderr.on('data', (d: string) => capture.push(d))
      let killTimer: NodeJS.Timeout | undefined
      const killGroup = (): void => {
        const pid = child.pid
        if (!pid) return
        try { process.kill(-pid, 'SIGTERM') } catch { /* group already gone */ }
        killTimer = setTimeout(() => {
          try { process.kill(-pid, 'SIGKILL') } catch { /* group already gone */ }
        }, opts.killGraceMs ?? 5000)
        killTimer.unref()
      }
      const timer = setTimeout(() => { timedOut = true; killGroup() }, def.timeout_s * 1000)
      const onAbort = (): void => { aborted = true; killGroup() }
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      let settled = false
      const finish = (c: number | null, s: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        // The leader exited; make sure nothing of its group survives (orphaned grandchildren).
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL') } catch { /* group already gone */ }
        }
        if (killTimer) clearTimeout(killTimer)
        resolve({ code: c, signal: s })
      }
      child.on('error', (err) => { capture.push(`\n[spawn error: ${err.message}]\n`); finish(127, null) })
      child.on('close', (c, s) => finish(c, s))
    })

    const status = classifyExit(code, signal, timedOut, aborted)
    const raw = capture.text().text
    const redact = opts.redact ?? defaultRedact
    const output = capOutput(redact(maskSecretValues(raw, def.secrets, env)), max)
    let reason: string | undefined
    if (timedOut) reason = `timeout after ${def.timeout_s}s`
    else if (aborted) reason = 'cancelled'
    else if (signal) reason = `killed by ${signal}`
    else if (status === 'check_error') reason = `exit ${code}`
    return {
      status, exitCode: code, signal, timedOut, aborted, durationMs: Date.now() - started,
      output, outputChars: capture.total, sandbox: sandbox.kind, reason,
    }
  } finally {
    fs.rmSync(tmpdir, { recursive: true, force: true })
  }
}
