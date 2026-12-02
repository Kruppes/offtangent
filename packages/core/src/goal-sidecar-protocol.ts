/**
 * Goal mode check sidecar (S3b): wire protocol shared by the server (sidecar
 * container) and the client (app container).
 *
 * One request per Unix-socket connection, one JSON line each way. The request
 * carries ONLY the check id, the pinned sha256, the worktree path and the
 * shared token — never argv, env, cwd or any other command material. Unknown
 * keys are a protocol error (no smuggling of extra fields). Closing the
 * connection cancels the running check.
 *
 * This module and the server import nothing but node builtins and the
 * dependency-free goal-checks/goal-check-runner/goal-sandbox modules, so the
 * sidecar bundle stays small and never touches the app's secret store.
 */
import { timingSafeEqual } from 'node:crypto'
import { GOAL_CHECK_ID_RE } from './goal-checks.js'
import type { GoalCheckStatus } from './goal-check-runner.js'

export const GOAL_SIDECAR_PROTOCOL_VERSION = 1
export const GOAL_SIDECAR_MAX_REQUEST_BYTES = 4096
export const GOAL_SIDECAR_MIN_TOKEN_CHARS = 32
export const GOAL_SIDECAR_SOCKET_DEFAULT = '/run/goal-checks/goal-checks.sock'

export interface GoalSidecarRequest {
  v: 1
  token: string
  check_id: string
  expected_sha256: string
  worktree: string | null
}

export interface GoalSidecarResponse {
  v: 1
  status: GoalCheckStatus
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
  /** Masked (listed secrets) and capped, NOT yet sealText'ed: the app seals it. */
  output: string
  outputChars: number
  reason?: string
  /** Set when the approved definition no longer matches the pinned sha256 (§7). */
  integrityViolation?: string
}

const REQUEST_KEYS = ['check_id', 'expected_sha256', 'token', 'v', 'worktree']

export type ParsedRequest = { ok: true; value: GoalSidecarRequest } | { ok: false; error: string }

export function tokensEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8')
  const y = Buffer.from(b, 'utf8')
  if (x.length !== y.length) return false
  return timingSafeEqual(x, y)
}

/** Strict parse: exact key set, types, token check (constant time). */
export function parseSidecarRequest(line: string, expectedToken: string): ParsedRequest {
  if (Buffer.byteLength(line, 'utf8') > GOAL_SIDECAR_MAX_REQUEST_BYTES) return { ok: false, error: 'request too large' }
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return { ok: false, error: 'request is not JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'request must be a JSON object' }
  const r = raw as Record<string, unknown>
  const keys = Object.keys(r).sort()
  if (keys.length !== REQUEST_KEYS.length || keys.some((k, i) => k !== REQUEST_KEYS[i])) {
    return { ok: false, error: `request must have exactly the keys ${REQUEST_KEYS.join(', ')}` }
  }
  if (r.v !== GOAL_SIDECAR_PROTOCOL_VERSION) return { ok: false, error: 'unsupported protocol version' }
  if (typeof r.token !== 'string' || expectedToken.length < GOAL_SIDECAR_MIN_TOKEN_CHARS || !tokensEqual(r.token, expectedToken)) {
    return { ok: false, error: 'unauthorised' }
  }
  if (typeof r.check_id !== 'string' || !GOAL_CHECK_ID_RE.test(r.check_id)) return { ok: false, error: 'invalid check_id' }
  if (typeof r.expected_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.expected_sha256)) {
    return { ok: false, error: 'invalid expected_sha256' }
  }
  if (r.worktree !== null && (typeof r.worktree !== 'string' || r.worktree.length === 0 || r.worktree.length > 1024 || r.worktree.includes('\0'))) {
    return { ok: false, error: 'invalid worktree' }
  }
  return {
    ok: true,
    value: { v: 1, token: r.token, check_id: r.check_id, expected_sha256: r.expected_sha256, worktree: r.worktree as string | null },
  }
}

export function refusedResponse(reason: string): GoalSidecarResponse {
  return {
    v: 1,
    status: 'refused',
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 0,
    output: '',
    outputChars: 0,
    reason,
  }
}
