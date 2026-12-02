/**
 * Check backend seam (§4, S3b). The round loop only knows
 * {@link GoalCheckBackend.run}: it passes the check id, the pinned sha256 and
 * the worktree path — never argv, env or a command. Production uses the
 * sidecar backend (goal-sidecar-client.ts, S3b: check id + sha256 + worktree
 * path over an authenticated Unix socket; the sidecar loads the definition
 * itself). The in-process backend stays for dev and tests.
 *
 * Fail closed everywhere: no backend, no sandbox, definition missing/changed
 * ⇒ `refused` or `integrityViolation`, never a silent unsandboxed run.
 */
import type { GoalCheckOutcome } from './goal-loop.js'
import { loadCheckDefinition, resolveCheckCwd, type GoalCheckDefinition, type ParseResult } from './goal-checks.js'
import { createSidecarCheckBackend, sidecarConfigFromEnv } from './goal-sidecar-client.js'
import { sealText } from './secret-boundary.js'
import { runGoalCheck, type GoalCheckRunResult, type RunGoalCheckOptions } from './goal-check-runner.js'
import { detectSandboxCached, type SandboxDetection } from './goal-sandbox.js'

export interface GoalCheckRequest {
  checkId: string
  /** sha256 pinned at goal start; a different definition is an integrity violation (§7). */
  expectedSha256: string | null
  /** Worktree the check runs in (sidecar: the only path it may see). */
  worktree: string | null
  signal?: AbortSignal
}

export interface GoalCheckBackend {
  readonly kind: string
  run(req: GoalCheckRequest): Promise<GoalCheckOutcome>
}

export interface LocalCheckBackendDeps {
  load?: (id: string) => ParseResult<GoalCheckDefinition>
  detect?: () => Promise<SandboxDetection>
  run?: (def: GoalCheckDefinition, opts: RunGoalCheckOptions) => Promise<GoalCheckRunResult>
}

/** Maps the runner result to the loop outcome. `refused` stays refused (fail closed). */
export function checkRunToOutcome(r: GoalCheckRunResult): GoalCheckOutcome {
  if (r.status === 'refused') {
    return { checkClass: 'check_error', output: '', durationMs: r.durationMs, refused: r.reason ?? 'check refused' }
  }
  return {
    checkClass: r.status === 'pass' ? 'green' : r.status === 'fail' ? 'red' : 'check_error',
    output: r.output,
    durationMs: r.durationMs,
  }
}

/** In-process backend: approved definition from the read-only dir, bwrap/unshare sandbox. */
export function createLocalCheckBackend(deps: LocalCheckBackendDeps = {}): GoalCheckBackend {
  const load = deps.load ?? ((id: string) => loadCheckDefinition(id))
  const detect = deps.detect ?? (() => detectSandboxCached())
  const run = deps.run ?? runGoalCheck
  return {
    kind: 'local',
    async run(req) {
      const def = load(req.checkId)
      if (!def.ok) return { checkClass: 'check_error', output: '', durationMs: 0, refused: def.error }
      if (!req.expectedSha256 || def.value.definition_sha256 !== req.expectedSha256) {
        return {
          checkClass: 'check_error',
          output: '',
          durationMs: 0,
          integrityViolation: `check definition "${req.checkId}" changed since goal start (sha256 mismatch)`,
        }
      }
      // Same cwd rule as the sidecar, without the mount-area bound (dev backend).
      const cwd = resolveCheckCwd(def.value.cwd, req.worktree, null)
      if (!cwd.ok) return { checkClass: 'check_error', output: '', durationMs: 0, refused: cwd.error }
      const det = await detect()
      const result = await run({ ...def.value, cwd: cwd.value }, { sandbox: det.sandbox, signal: req.signal })
      if (result.status === 'refused' && det.notes.length > 0) {
        result.reason = `${result.reason ?? 'refused'} (${det.notes.join('; ')})`
      }
      return checkRunToOutcome(result)
    },
  }
}

/** Backend that refuses every check (fail closed when nothing is configured). */
export const refusingCheckBackend: GoalCheckBackend = {
  kind: 'none',
  async run() {
    return { checkClass: 'check_error', output: '', durationMs: 0, refused: 'no check backend configured' }
  },
}

let current: GoalCheckBackend | null = null

/** S3b: install the sidecar backend at startup. `null` = back to the local default. */
export function setGoalCheckBackend(backend: GoalCheckBackend | null): void {
  current = backend
}

/**
 * Default backend from the environment: the sidecar when
 * `AXIOM_GOAL_CHECK_SIDECAR_SOCKET` is set (production, S3b), otherwise the
 * in-process backend (dev/tests; in the production app image there is no
 * bwrap, so it refuses every check — fail closed).
 */
export function goalCheckBackendFromEnv(env: NodeJS.ProcessEnv = process.env): GoalCheckBackend {
  const sc = sidecarConfigFromEnv(env)
  if (sc) {
    return createSidecarCheckBackend({
      ...sc,
      redact: (t) => sealText(t, { tier: 'strong', source: 'goal-check' }).text,
    })
  }
  return createLocalCheckBackend()
}

export function getGoalCheckBackend(): GoalCheckBackend {
  if (!current) current = goalCheckBackendFromEnv()
  return current
}
