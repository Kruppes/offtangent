/**
 * App side of the check sidecar (S3b): a {@link GoalCheckBackend} that sends
 * check id + pinned sha256 + worktree path over the shared Unix socket and
 * nothing else. Sidecar unreachable, timeout, broken answer ⇒ refused
 * (fail closed). Abort (cancel_task) closes the connection, which makes the
 * sidecar kill the check's process group.
 */
import * as fs from 'node:fs'
import * as net from 'node:net'
import type { GoalCheckBackend, GoalCheckRequest } from './goal-check-backend.js'
import type { GoalCheckOutcome } from './goal-loop.js'
import { GOAL_SIDECAR_MIN_TOKEN_CHARS, GOAL_SIDECAR_PROTOCOL_VERSION, type GoalSidecarResponse } from './goal-sidecar-protocol.js'

const MAX_RESPONSE_BYTES = 256 * 1024

export interface SidecarBackendOptions {
  socketPath: string
  token: string
  /** Upper bound for one check incl. queueing (default 35 min; definitions cap at 30). */
  timeoutMs?: number
  /** Redaction of the returned output (production: sealText strong). */
  redact: (text: string) => string
  connect?: (path: string) => net.Socket
}

function refused(reason: string): GoalCheckOutcome {
  return { checkClass: 'check_error', output: '', durationMs: 0, refused: reason }
}

/** Sends one request; resolves with the raw response line or an error string. */
function exchange(opts: SidecarBackendOptions, payload: string, signal?: AbortSignal): Promise<{ ok: true; line: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false
    let buf = ''
    const sock = (opts.connect ?? ((p: string) => net.createConnection(p)))(opts.socketPath)
    const done = (r: { ok: true; line: string } | { ok: false; error: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      sock.destroy()
      resolve(r)
    }
    const onAbort = (): void => done({ ok: false, error: 'aborted' })
    const timer = setTimeout(() => done({ ok: false, error: 'check sidecar timed out' }), opts.timeoutMs ?? 35 * 60_000)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    sock.on('connect', () => sock.write(payload + '\n'))
    sock.on('data', (c) => {
      buf += c.toString('utf8')
      if (buf.length > MAX_RESPONSE_BYTES) return done({ ok: false, error: 'check sidecar response too large' })
      const nl = buf.indexOf('\n')
      if (nl >= 0) done({ ok: true, line: buf.slice(0, nl) })
    })
    sock.on('error', (e) => done({ ok: false, error: `check sidecar unreachable: ${e.message}` }))
    sock.on('close', () => done({ ok: false, error: 'check sidecar closed the connection without an answer' }))
  })
}

export function createSidecarCheckBackend(opts: SidecarBackendOptions): GoalCheckBackend {
  return {
    kind: 'sidecar',
    async run(req: GoalCheckRequest): Promise<GoalCheckOutcome> {
      if (opts.token.length < GOAL_SIDECAR_MIN_TOKEN_CHARS) return refused('check sidecar token missing or too short')
      if (!req.expectedSha256) {
        return { checkClass: 'check_error', output: '', durationMs: 0, integrityViolation: `check "${req.checkId}" has no pinned sha256` }
      }
      const started = Date.now()
      const payload = JSON.stringify({
        v: GOAL_SIDECAR_PROTOCOL_VERSION,
        token: opts.token,
        check_id: req.checkId,
        expected_sha256: req.expectedSha256,
        worktree: req.worktree,
      })
      const r = await exchange(opts, payload, req.signal)
      if (!r.ok) {
        if (r.error === 'aborted') return { checkClass: 'check_error', output: '', durationMs: Date.now() - started }
        return refused(r.error)
      }
      let res: GoalSidecarResponse
      try {
        res = JSON.parse(r.line) as GoalSidecarResponse
      } catch {
        return refused('check sidecar answered with invalid JSON')
      }
      if (!res || res.v !== GOAL_SIDECAR_PROTOCOL_VERSION) return refused('check sidecar answered with an unknown protocol version')
      if (typeof res.integrityViolation === 'string') {
        return { checkClass: 'check_error', output: '', durationMs: res.durationMs ?? 0, integrityViolation: res.integrityViolation }
      }
      const durationMs = typeof res.durationMs === 'number' ? res.durationMs : Date.now() - started
      const output = typeof res.output === 'string' ? opts.redact(res.output) : ''
      switch (res.status) {
        case 'pass':
          return { checkClass: 'green', output, durationMs }
        case 'fail':
          return { checkClass: 'red', output, durationMs }
        case 'check_error':
          return { checkClass: 'check_error', output, durationMs }
        case 'refused':
          return { checkClass: 'check_error', output: '', durationMs, refused: res.reason ?? 'check refused by sidecar' }
        default:
          return refused('check sidecar answered with an unknown status')
      }
    },
  }
}

/**
 * Reads the sidecar configuration from the environment of the APP container:
 * `AXIOM_GOAL_CHECK_SIDECAR_SOCKET` + `AXIOM_GOAL_CHECK_SIDECAR_TOKEN(_FILE)`.
 * Returns null when no sidecar is configured.
 */
export function sidecarConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { socketPath: string; token: string } | null {
  const socketPath = env.AXIOM_GOAL_CHECK_SIDECAR_SOCKET?.trim()
  if (!socketPath) return null
  let token = env.AXIOM_GOAL_CHECK_SIDECAR_TOKEN?.trim() ?? ''
  const tokenFile = env.AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE?.trim()
  if (!token && tokenFile) {
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim()
    } catch {
      token = ''
    }
  }
  return { socketPath, token }
}

/**
 * S16 (goal-check sidecar is opt-in, compose profile "goal"): why goal checks
 * cannot run on this host, or null. Without host setup the app container gets
 * an empty token (/dev/null) and no sidecar socket; then create_task refuses a
 * `goal_check_id` up front with this reason instead of starting a goal whose
 * every check would be refused. Only the setup is inspected, no connection.
 * Without a sidecar configured (dev/tests) the in-process backend decides.
 */
export function goalCheckSidecarUnavailableReason(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = (p) => fs.existsSync(p),
): string | null {
  const sc = sidecarConfigFromEnv(env)
  if (!sc) return null
  const enable = 'enable it on the Docker host with `docker compose --profile goal` after the host setup in docs/goal-mode-sandbox.md'
  if (sc.token.length < GOAL_SIDECAR_MIN_TOKEN_CHARS) {
    return `goal checks are off on this host: no check sidecar token (GOAL_CHECK_TOKEN_FILE not set up); ${enable}`
  }
  if (!exists(sc.socketPath)) {
    return `goal checks are off on this host: the check sidecar is not running (no socket at ${sc.socketPath}); ${enable}`
  }
  return null
}
