/**
 * Goal mode check definitions (Spec v2 §4; step S2).
 *
 * A check is a named, approved definition in `<DATA_DIR>/goal-checks/<id>.json`,
 * outside every task worktree. create_task only names the id. Definitions are
 * created or changed ONLY through the host admin CLI (scripts/goal-check-admin.mjs),
 * never through an agent tool: per operator decision (2026-11-20) only the operator approves check
 * definitions, the orchestrator may not, not even with chat confirmation.
 * Consequently this module exports NO write path that an agent tool could
 * reach without `approvedBy === GOAL_CHECK_APPROVER` and an explicit admin flag, and the
 * tool layer imports only the read/verify functions.
 *
 * `definition_sha256` covers the canonical JSON of every field except the
 * approval stamp itself; the runner re-verifies it on every run, so a file
 * edited after approval is rejected.
 *
 * Approval storage (hardening after S2, Main finding 2026-11-20): the hash has
 * no secret, and the agent owns /data and has sudo inside the container, so a
 * file under /data could be forged. Approved definitions therefore live in a
 * directory that the HOST bind-mounts read-only into the container
 * (default `/etc/axiom/goal-checks`, see docker-compose.yml on goal/mode).
 * Container root without CAP_SYS_ADMIN cannot remount or unmount it. Before
 * any definition is read, `verifyChecksDirReadOnly` checks that the directory
 * exists, is not a symlink, sits on a mount whose per-mount options contain
 * `ro`, and is not writable; otherwise every check is rejected (fail-closed).
 * The operator writes definitions on the host with scripts/goal-check-admin.mjs.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const GOAL_CHECK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const GOAL_CHECK_MAX_TIMEOUT_S = 900
export const GOAL_CHECK_DEFAULT_TIMEOUT_S = 600
export const GOAL_CHECK_MAX_OUTPUT_CHARS = 20_000
export const GOAL_CHECK_DEFAULT_OUTPUT_CHARS = 4000
/** The only principal allowed to approve a check definition. */
export const GOAL_CHECK_APPROVER = 'operator'

export interface GoalCheckDefinitionBody {
  id: string
  argv: string[]
  cwd: string
  env_allow: string[]
  secrets: string[]
  network: boolean
  write_paths: string[]
  timeout_s: number
  max_output_chars: number
  protected_paths: string[]
  /**
   * Spec §7 admin exception: protected paths may change when the goal
   * condition explicitly asks for it. Only stored (and hashed) when true, so
   * definitions without the flag keep their approved sha256.
   */
  protected_paths_mutable_by_goal?: true
}

export interface GoalCheckDefinition extends GoalCheckDefinitionBody {
  approved_by: string
  approved_at: string
  definition_sha256: string
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** Container path of the host's read-only bind mount with approved definitions. */
export const GOAL_CHECKS_DIR_DEFAULT = '/etc/axiom/goal-checks'

/**
 * Directory of approved definitions. `AXIOM_GOAL_CHECKS_DIR` may point
 * elsewhere (e.g. a test container), but whatever it names must pass
 * verifyChecksDirReadOnly, so an override to a writable path fails closed.
 */
export function goalChecksDir(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.AXIOM_GOAL_CHECKS_DIR?.trim()
  return v && path.isAbsolute(v) ? v : GOAL_CHECKS_DIR_DEFAULT
}

// ── Worktree (S3b) ──────────────────────────────────────────────────────────

/** Placeholder for the task worktree in a definition's `cwd`. */
export const GOAL_WORKTREE_PLACEHOLDER = '<worktree>'
/** Worktree area: the only part of /workspace the check sidecar mounts (same path in app and sidecar). */
export const GOAL_WORKTREES_DIR_DEFAULT = '/workspace/goal-worktrees'

export function goalWorktreesDir(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.AXIOM_GOAL_WORKTREES_DIR?.trim()
  return v && path.isAbsolute(v) ? path.resolve(v) : GOAL_WORKTREES_DIR_DEFAULT
}

/** `cwd` is absolute, or `<worktree>` optionally followed by a relative path without `..`. */
export function isValidCheckCwd(cwd: string): boolean {
  if (cwd === GOAL_WORKTREE_PLACEHOLDER) return true
  if (cwd.startsWith(GOAL_WORKTREE_PLACEHOLDER + '/')) {
    const rel = cwd.slice(GOAL_WORKTREE_PLACEHOLDER.length + 1)
    return rel.length > 0 && !rel.split('/').some((seg) => seg === '..' || seg === '')
  }
  return path.isAbsolute(cwd)
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/')
}

/**
 * Validates a task worktree: absolute, inside the worktree area, no symlink in
 * the path (realpath must equal the path), an existing directory. `realpath`
 * is injectable for tests.
 */
export function validateGoalWorktree(
  worktree: string,
  root: string = goalWorktreesDir(),
  realpath: (p: string) => string = (p) => fs.realpathSync(p),
): ParseResult<string> {
  if (!path.isAbsolute(worktree)) return { ok: false, error: 'goal_worktree must be an absolute path' }
  const norm = path.resolve(worktree)
  if (norm !== worktree.replace(/\/+$/, '')) return { ok: false, error: 'goal_worktree must be a normalised path (no "..", no "//")' }
  if (norm === root || !isInside(norm, root)) return { ok: false, error: `goal_worktree must lie inside the worktree area ${root}` }
  let real: string
  let realRoot: string
  try {
    real = realpath(norm)
    realRoot = realpath(root)
  } catch {
    return { ok: false, error: `goal_worktree ${norm} does not exist` }
  }
  if (realRoot !== root) return { ok: false, error: `worktree area ${root} must not be a symlink` }
  if (real !== norm) return { ok: false, error: `goal_worktree ${norm} contains a symlink` }
  try {
    if (!fs.statSync(real).isDirectory()) return { ok: false, error: `goal_worktree ${norm} is not a directory` }
  } catch {
    return { ok: false, error: `goal_worktree ${norm} does not exist` }
  }
  return { ok: true, value: norm }
}

/**
 * The cwd a check really runs in (S3b): `<worktree>[/rel]` is resolved against
 * the task worktree; an absolute cwd must lie inside the task worktree (when
 * the task has one) and inside the worktree area (`root`; null only for the
 * in-process dev backend, which has no mount boundary). This is the rule
 * "cwd liegt im erlaubten Worktree"; it runs at create time and again in the
 * sidecar before every check.
 */
export function resolveCheckCwd(defCwd: string, worktree: string | null, root: string | null = goalWorktreesDir()): ParseResult<string> {
  if (defCwd === GOAL_WORKTREE_PLACEHOLDER || defCwd.startsWith(GOAL_WORKTREE_PLACEHOLDER + '/')) {
    if (!worktree) return { ok: false, error: `check cwd ${defCwd} needs a task worktree (goal_worktree)` }
    const cwd = defCwd === GOAL_WORKTREE_PLACEHOLDER ? worktree : path.join(worktree, defCwd.slice(GOAL_WORKTREE_PLACEHOLDER.length + 1))
    if (!isInside(cwd, worktree)) return { ok: false, error: `check cwd ${cwd} escapes the task worktree ${worktree}` }
    return { ok: true, value: cwd }
  }
  defCwd = path.resolve(defCwd)
  if (worktree && !isInside(defCwd, worktree)) {
    return { ok: false, error: `check cwd ${defCwd} is not inside the task worktree ${worktree}` }
  }
  if (root !== null && (!isInside(defCwd, root) || defCwd === root)) {
    return { ok: false, error: `check cwd ${defCwd} is not inside the worktree area ${root}` }
  }
  return { ok: true, value: defCwd }
}

/** Environment probe for the read-only check; injectable for tests. */
export interface ChecksDirProbe {
  /** Contents of /proc/self/mountinfo. */
  mountinfo(): string
  /** True if the current process could write into `dir` (access W_OK). */
  isWritable(dir: string): boolean
}

export const realChecksDirProbe: ChecksDirProbe = {
  mountinfo: () => fs.readFileSync('/proc/self/mountinfo', 'utf8'),
  isWritable: (dir) => {
    try {
      fs.accessSync(dir, fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  },
}

/** Unescapes the octal escapes (\040 etc.) mountinfo uses in paths. */
function unescapeMountPath(p: string): string {
  return p.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))
}

/**
 * Finds the mount that contains `realDir` (longest mount point prefix; later
 * lines win on equal mount points, i.e. the top of an over-mount stack) and
 * returns its per-mount options, or null.
 */
export function mountOptionsFor(realDir: string, mountinfo: string): string[] | null {
  let best: { mp: string; opts: string[] } | null = null
  for (const line of mountinfo.split('\n')) {
    const f = line.split(' ')
    if (f.length < 6) continue
    const mp = unescapeMountPath(f[4])
    const inside = mp === '/' || realDir === mp || realDir.startsWith(mp.endsWith('/') ? mp : mp + '/')
    if (!inside) continue
    if (!best || mp.length >= best.mp.length) best = { mp, opts: f[5].split(',') }
  }
  return best ? best.opts : null
}

/**
 * Fail-closed gate before any definition is read (Main finding 2026-11-20):
 * the directory must exist, be a real directory (no symlink anywhere on the
 * path), lie on a read-only mount and not be writable by this process.
 */
export function verifyChecksDirReadOnly(dir: string, probe: ChecksDirProbe = realChecksDirProbe): ParseResult<string> {
  const refuse = (why: string): ParseResult<string> => ({
    ok: false,
    error: `goal checks are disabled: ${why} (approved definitions must live in a read-only bind mount from the host, default ${GOAL_CHECKS_DIR_DEFAULT})`,
  })
  if (!path.isAbsolute(dir)) return refuse(`checks directory ${dir} is not absolute`)
  let real: string
  try {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory()) return refuse(`${dir} is not a directory`)
    real = fs.realpathSync(dir)
  } catch {
    return refuse(`checks directory ${dir} does not exist`)
  }
  if (real !== path.resolve(dir)) return refuse(`${dir} resolves through a symlink to ${real}`)
  let opts: string[] | null
  try {
    opts = mountOptionsFor(real, probe.mountinfo())
  } catch {
    return refuse('mount table not readable')
  }
  if (!opts) return refuse(`no mount found for ${real}`)
  if (!opts.includes('ro')) return refuse(`${real} is not on a read-only mount`)
  if (probe.isWritable(real)) return refuse(`${real} is writable`)
  return { ok: true, value: real }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

/** Validates the body (everything but the approval stamp). */
export function parseCheckBody(raw: unknown): ParseResult<GoalCheckDefinitionBody> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'definition must be a JSON object' }
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !GOAL_CHECK_ID_RE.test(r.id)) return { ok: false, error: 'id must match ' + GOAL_CHECK_ID_RE }
  if (!isStringArray(r.argv) || r.argv.length === 0 || r.argv.some((a) => a.length === 0)) {
    return { ok: false, error: 'argv must be a non-empty array of non-empty strings (no shell string)' }
  }
  if (typeof r.cwd !== 'string' || !isValidCheckCwd(r.cwd)) {
    return { ok: false, error: 'cwd must be an absolute path or <worktree>[/relative] (task worktree, S3b)' }
  }
  const envAllow = r.env_allow ?? []
  if (!isStringArray(envAllow) || envAllow.some((e) => !/^[A-Z_][A-Z0-9_]*$/.test(e))) {
    return { ok: false, error: 'env_allow must be an array of environment variable names' }
  }
  const secrets = r.secrets ?? []
  if (!isStringArray(secrets)) return { ok: false, error: 'secrets must be an array of strings' }
  const network = r.network ?? false
  if (typeof network !== 'boolean') return { ok: false, error: 'network must be a boolean' }
  const writePaths = r.write_paths ?? []
  if (!isStringArray(writePaths)) return { ok: false, error: 'write_paths must be an array of strings' }
  const timeout = r.timeout_s ?? GOAL_CHECK_DEFAULT_TIMEOUT_S
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > GOAL_CHECK_MAX_TIMEOUT_S) {
    return { ok: false, error: `timeout_s must be an integer 1–${GOAL_CHECK_MAX_TIMEOUT_S} (below the 20-min inactivity guard)` }
  }
  const maxOut = r.max_output_chars ?? GOAL_CHECK_DEFAULT_OUTPUT_CHARS
  if (typeof maxOut !== 'number' || !Number.isInteger(maxOut) || maxOut < 100 || maxOut > GOAL_CHECK_MAX_OUTPUT_CHARS) {
    return { ok: false, error: `max_output_chars must be an integer 100–${GOAL_CHECK_MAX_OUTPUT_CHARS}` }
  }
  const protectedPaths = r.protected_paths ?? []
  if (!isStringArray(protectedPaths)) return { ok: false, error: 'protected_paths must be an array of glob strings' }
  const mutable = r.protected_paths_mutable_by_goal ?? false
  if (typeof mutable !== 'boolean') return { ok: false, error: 'protected_paths_mutable_by_goal must be a boolean' }
  return {
    ok: true,
    value: {
      id: r.id,
      argv: [...r.argv],
      cwd: r.cwd,
      env_allow: [...envAllow],
      secrets: [...secrets],
      network,
      write_paths: [...writePaths],
      timeout_s: timeout,
      max_output_chars: maxOut,
      protected_paths: [...protectedPaths],
      ...(mutable ? { protected_paths_mutable_by_goal: true as const } : {}),
    },
  }
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}'
  }
  return JSON.stringify(v)
}

/** sha256 over the canonical body plus approved_by/approved_at (not the hash itself). */
export function computeCheckSha256(body: GoalCheckDefinitionBody, approvedBy: string, approvedAt: string): string {
  const b = parseCheckBody(body)
  if (!b.ok) throw new Error(b.error)
  return createHash('sha256').update(canonical({ ...b.value, approved_by: approvedBy, approved_at: approvedAt })).digest('hex')
}

/** Full validation of a stored definition including approver and hash. */
export function parseCheckDefinition(raw: unknown): ParseResult<GoalCheckDefinition> {
  const body = parseCheckBody(raw)
  if (!body.ok) return body
  const r = raw as Record<string, unknown>
  if (r.approved_by !== GOAL_CHECK_APPROVER) return { ok: false, error: `approved_by must be "${GOAL_CHECK_APPROVER}"` }
  if (typeof r.approved_at !== 'string' || Number.isNaN(Date.parse(r.approved_at))) {
    return { ok: false, error: 'approved_at must be an ISO timestamp' }
  }
  if (typeof r.definition_sha256 !== 'string') return { ok: false, error: 'definition_sha256 missing' }
  const expected = computeCheckSha256(body.value, r.approved_by, r.approved_at)
  if (expected !== r.definition_sha256) return { ok: false, error: 'definition_sha256 mismatch (definition changed after approval)' }
  return { ok: true, value: { ...body.value, approved_by: r.approved_by, approved_at: r.approved_at, definition_sha256: expected } }
}

/**
 * Loads and verifies an approved check definition. Used by create_task (to
 * pin the sha at start) and by the runner before every check run (§4).
 */
export function loadCheckDefinition(
  id: string,
  dir: string = goalChecksDir(),
  probe: ChecksDirProbe = realChecksDirProbe,
): ParseResult<GoalCheckDefinition> {
  if (!GOAL_CHECK_ID_RE.test(id)) return { ok: false, error: 'invalid check id' }
  const ro = verifyChecksDirReadOnly(dir, probe)
  if (!ro.ok) return ro
  const file = path.join(dir, `${id}.json`)
  let text: string
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile()) return { ok: false, error: `check definition "${id}" is not a regular file` }
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { ok: false, error: `check definition "${id}" not found (approved definitions live in ${dir})` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: `check definition "${id}" is not valid JSON` }
  }
  const parsed = parseCheckDefinition(raw)
  if (!parsed.ok) return { ok: false, error: `check definition "${id}": ${parsed.error}` }
  if (parsed.value.id !== id) return { ok: false, error: `check definition file "${id}.json" carries id "${parsed.value.id}"` }
  return parsed
}

/** Lists ids of stored definitions (valid or not); for the admin CLI. */
export function listCheckDefinitionIds(dir: string = goalChecksDir()): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5))
      .filter((id) => GOAL_CHECK_ID_RE.test(id))
      .sort()
  } catch {
    return []
  }
}

export interface ApproveCheckOptions {
  /** Must be GOAL_CHECK_APPROVER. */
  approvedBy: string
  /** Must be literally true: set only by the admin CLI entry point. */
  adminAction: true
  dir?: string
  now?: Date
}

/**
 * Admin action: stamps and writes a definition. Not wired into any agent tool;
 * kept for tests and tooling; in production the target directory is a read-only
 * mount, so the only effective writer is scripts/goal-check-admin.mjs on the host.
 */
export function approveCheckDefinition(rawBody: unknown, opts: ApproveCheckOptions): ParseResult<GoalCheckDefinition> {
  if (opts.adminAction !== true) return { ok: false, error: 'approval is an admin action' }
  if (opts.approvedBy !== GOAL_CHECK_APPROVER) return { ok: false, error: `only "${GOAL_CHECK_APPROVER}" may approve check definitions` }
  const body = parseCheckBody(rawBody)
  if (!body.ok) return body
  const approvedAt = (opts.now ?? new Date()).toISOString()
  const def: GoalCheckDefinition = {
    ...body.value,
    approved_by: opts.approvedBy,
    approved_at: approvedAt,
    definition_sha256: computeCheckSha256(body.value, opts.approvedBy, approvedAt),
  }
  const dir = opts.dir ?? goalChecksDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${def.id}.json`)
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(def, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
  return { ok: true, value: def }
}
