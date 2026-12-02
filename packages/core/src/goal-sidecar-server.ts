/**
 * Goal mode check sidecar server (S3b, operator decision 20.11. 08:51).
 *
 * Runs in its own container (sidecar/goal-check/Dockerfile): no /data, no app
 * /etc/axiom, no network, only the worktree area as a mount. It listens on a
 * Unix socket on a volume shared with the app container and accepts exactly
 * one kind of request: check id + pinned sha256 + worktree path (+ token).
 * The definition is loaded HERE from the sidecar's own read-only approval
 * mount (same verifyChecksDirReadOnly rule), the cwd is resolved against the
 * worktree here, and the check runs under bwrap here. The app can never pass
 * a command.
 *
 * Fail closed: bad token, unknown keys, missing/changed definition, worktree
 * outside the area or with a symlink, cwd outside the worktree, network:true
 * (the sidecar has no network), no working sandbox, too many parallel checks
 * ⇒ `refused`.
 */
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import {
  goalChecksDir,
  goalWorktreesDir,
  loadCheckDefinition,
  resolveCheckCwd,
  validateGoalWorktree,
  type GoalCheckDefinition,
  type ParseResult,
} from './goal-checks.js'
import { runGoalCheck, type GoalCheckRunResult, type RunGoalCheckOptions } from './goal-check-runner.js'
import { detectSandboxCached, GOAL_SANDBOX_DEFAULT_HIDE, type SandboxDetection } from './goal-sandbox.js'
import {
  GOAL_SIDECAR_MAX_REQUEST_BYTES,
  GOAL_SIDECAR_MIN_TOKEN_CHARS,
  parseSidecarRequest,
  refusedResponse,
  type GoalSidecarRequest,
  type GoalSidecarResponse,
} from './goal-sidecar-protocol.js'

export interface GoalSidecarServerOptions {
  socketPath: string
  token: string
  checksDir?: string
  worktreesRoot?: string
  maxConcurrent?: number
  /** Injectable for tests. */
  load?: (id: string) => ParseResult<GoalCheckDefinition>
  detect?: () => Promise<SandboxDetection>
  run?: (def: GoalCheckDefinition, opts: RunGoalCheckOptions) => Promise<GoalCheckRunResult>
  validateWorktree?: (wt: string, root: string) => ParseResult<string>
  realpath?: (p: string) => string
  log?: (line: string) => void
}

/** Directory of the worktree area the check may see (own worktree only). */
export function worktreeExposeDir(worktree: string | null, cwd: string, root: string): string {
  if (worktree) return worktree
  const rel = path.relative(root, cwd)
  const first = rel.split(path.sep)[0]
  return first && first !== '..' && !path.isAbsolute(rel) ? path.join(root, first) : cwd
}

/** Handles one parsed request (exported for unit tests without a socket). */
export async function handleGoalSidecarRequest(
  req: GoalSidecarRequest,
  opts: GoalSidecarServerOptions,
  signal?: AbortSignal,
): Promise<GoalSidecarResponse> {
  const checksDir = opts.checksDir ?? goalChecksDir()
  const root = opts.worktreesRoot ?? goalWorktreesDir()
  const load = opts.load ?? ((id: string) => loadCheckDefinition(id, checksDir))
  const def = load(req.check_id)
  if (!def.ok) return refusedResponse(def.error)
  if (def.value.definition_sha256 !== req.expected_sha256) {
    return {
      ...refusedResponse('integrity violation'),
      status: 'check_error',
      integrityViolation: `check definition "${req.check_id}" changed since goal start (sha256 mismatch)`,
    }
  }
  if (def.value.network) return refusedResponse(`check ${req.check_id} needs network; the check sidecar has none (network_mode: none)`)
  let worktree: string | null = null
  if (req.worktree !== null) {
    const wt = (opts.validateWorktree ?? validateGoalWorktree)(req.worktree, root)
    if (!wt.ok) return refusedResponse(wt.error)
    worktree = wt.value
  }
  const cwd = resolveCheckCwd(def.value.cwd, worktree, root)
  if (!cwd.ok) return refusedResponse(cwd.error)
  // `<worktree>/sub` may be a symlink the agent planted in its own worktree:
  // the real cwd must be exactly the resolved one (no symlink hop out).
  if (worktree) {
    let real: string
    try {
      real = (opts.realpath ?? ((p: string) => fs.realpathSync(p)))(cwd.value)
    } catch {
      return refusedResponse(`check cwd ${cwd.value} does not exist`)
    }
    if (real !== cwd.value) return refusedResponse(`check cwd ${cwd.value} contains a symlink`)
  }
  const det = await (opts.detect ?? (() => detectSandboxCached()))()
  const hidePaths = [...GOAL_SANDBOX_DEFAULT_HIDE, checksDir, path.dirname(opts.socketPath)]
  // S6 worktree mask: the whole area is covered, only this task's worktree
  // (or, without goal_worktree, the top-level dir holding the cwd) comes back.
  const masks = [{ path: root, expose: [worktreeExposeDir(worktree, cwd.value, root)] }]
  const result = await (opts.run ?? runGoalCheck)(
    { ...def.value, cwd: cwd.value },
    // Identity redaction: listed secret values are masked by the runner, the
    // app seals the text with its own secret store (the sidecar has none).
    { sandbox: det.sandbox, signal, redact: (t) => t, hidePaths, masks },
  )
  if (result.status === 'refused' && det.notes.length > 0) {
    result.reason = `${result.reason ?? 'refused'} (${det.notes.join('; ')})`
  }
  return {
    v: 1,
    status: result.status,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    durationMs: result.durationMs,
    output: result.output,
    outputChars: result.outputChars,
    ...(result.reason ? { reason: result.reason } : {}),
  }
}

/** Starts the socket server. Refuses to start without a long enough token. */
export async function startGoalSidecarServer(opts: GoalSidecarServerOptions): Promise<net.Server> {
  if (opts.token.length < GOAL_SIDECAR_MIN_TOKEN_CHARS) {
    throw new Error(`goal sidecar: token must have at least ${GOAL_SIDECAR_MIN_TOKEN_CHARS} characters`)
  }
  const log = opts.log ?? ((l: string) => process.stdout.write(l + '\n'))
  const maxConcurrent = Math.max(1, opts.maxConcurrent ?? 2)
  let active = 0
  try {
    if (fs.lstatSync(opts.socketPath).isSocket()) fs.unlinkSync(opts.socketPath)
  } catch {
    /* no stale socket */
  }
  const server = net.createServer((sock) => {
    let buf = ''
    let handled = false
    const abort = new AbortController()
    const readTimer = setTimeout(() => sock.destroy(), 5000)
    const reply = (res: GoalSidecarResponse): void => {
      if (!sock.destroyed) sock.end(JSON.stringify(res) + '\n')
    }
    sock.on('close', () => {
      clearTimeout(readTimer)
      abort.abort()
    })
    sock.on('error', () => abort.abort())
    sock.on('data', (chunk) => {
      if (handled) return
      buf += chunk.toString('utf8')
      if (buf.length > GOAL_SIDECAR_MAX_REQUEST_BYTES) {
        handled = true
        reply(refusedResponse('request too large'))
        return
      }
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      handled = true
      clearTimeout(readTimer)
      const parsed = parseSidecarRequest(buf.slice(0, nl), opts.token)
      if (!parsed.ok) {
        log(`refused protocol: ${parsed.error}`)
        reply(refusedResponse(parsed.error))
        return
      }
      if (active >= maxConcurrent) {
        reply(refusedResponse(`check sidecar busy (${active} checks running)`))
        return
      }
      active++
      const started = Date.now()
      handleGoalSidecarRequest(parsed.value, opts, abort.signal)
        .catch((e: unknown) => refusedResponse(`sidecar error: ${e instanceof Error ? e.message : String(e)}`))
        .then((res) => {
          log(`check ${parsed.value.check_id} worktree=${parsed.value.worktree ?? '-'} status=${res.status} ms=${Date.now() - started}${res.reason ? ' reason=' + res.reason : ''}`)
          reply(res)
        })
        .finally(() => {
          active--
        })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.socketPath, () => resolve())
  })
  // The token is the authentication; the socket must still be connectable by
  // the app user (other uid) on the shared volume.
  fs.chmodSync(opts.socketPath, 0o666)
  return server
}

/** Container entry point (bundled to sidecar/goal-check/dist/server.mjs). */
export async function goalSidecarMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  let token = env.GOAL_SIDECAR_TOKEN ?? ''
  if (!token && env.GOAL_SIDECAR_TOKEN_FILE) token = fs.readFileSync(env.GOAL_SIDECAR_TOKEN_FILE, 'utf8').trim()
  const socketPath = env.GOAL_SIDECAR_SOCKET || '/run/goal-checks/goal-checks.sock'
  // Do not hand the token to checks: the runner only passes env_allow + secrets, and
  // a definition naming GOAL_SIDECAR_TOKEN would be visible in the approved JSON.
  delete process.env.GOAL_SIDECAR_TOKEN
  const det = await detectSandboxCached()
  process.stdout.write(`goal sidecar: sandbox=${det.sandbox?.kind ?? 'none'}${det.notes.length ? ' notes=' + det.notes.join('; ') : ''}\n`)
  const maxConcurrent = Number.parseInt(env.AXIOM_GOAL_CHECK_MAX_CONCURRENT ?? '', 10)
  await startGoalSidecarServer({ socketPath, token, ...(maxConcurrent > 0 ? { maxConcurrent } : {}) })
  process.stdout.write(`goal sidecar listening on ${socketPath} (checks=${goalChecksDir(env)}, worktrees=${goalWorktreesDir(env)})\n`)
}
