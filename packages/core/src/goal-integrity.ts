/**
 * Goal mode integrity of the success check (Spec v2 §7, step S6).
 *
 *  - Start manifest: branch, HEAD, `definition_sha256` and the sha256 of every
 *    file under the definition's `protected_paths` (globs relative to the task
 *    worktree). Stored in the DB (`goal_start_manifest_json`), never in the
 *    worktree, and inherited along a goal lineage.
 *  - Before every check: the hashes are computed again. Any difference
 *    (changed, added, removed file, or a different definition) is an
 *    integrity violation: the check counts as invalid and the goal ends
 *    `integrity_violation` (fail closed). A redacted, capped diff of the
 *    protected files goes into the result.
 *  - Evidence manifest per round: commit range `start_head..HEAD`,
 *    `git diff --stat start_head` (working tree, so commits cannot hide
 *    changes), check class/duration and the test count (when the reporter
 *    prints one). A test count below the lineage baseline is a gap, never `met`.
 *
 * Git runs in the APP container on a task-writable worktree, so every call
 * disables config-driven command execution (fsmonitor, hooks, pager,
 * external diff, textconv) and ignores system/global config.
 */
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { redactGoalText } from './goal-redact.js'
import type { Database } from './database.js'
import type { GoalSnapshot } from './goal-store.js'
import type { GoalCheckOutcome } from './goal-loop.js'

/**
 * Upper bounds so a huge worktree cannot stall the runner. They are hard
 * limits, never sampling (S9 review B1/B2): a protected set with more than
 * `maxFiles` files, a protected file above `maxFileBytes` or a total above
 * `maxTotalBytes` is refused at goal creation and counts as an integrity
 * violation at verify time (fail closed). Every file below the limits is
 * hashed in full (streamed in `chunkBytes` chunks), there is no size/mtime
 * substitute signature.
 */
export const GOAL_INTEGRITY_LIMITS = {
  maxFiles: 5000,
  maxFileBytes: 256 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  chunkBytes: 1024 * 1024,
  diffChars: 4000,
  statChars: 4000,
} as const

/** A protected set the runner cannot hash completely (§7 fail closed). */
export class GoalIntegrityLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GoalIntegrityLimitError'
  }
}

const SKIP_DIRS = new Set(['.git', 'node_modules'])

export interface GoalIntegrityManifest {
  v: 1
  root: string
  branch: string | null
  head: string | null
  definition_sha256: string | null
  protected_paths: string[]
  /** relative path → sha256 hex. */
  files: Record<string, string>
  /**
   * True when the walk hit {@link GOAL_INTEGRITY_LIMITS.maxFiles}. New
   * manifests are never truncated (creation refuses); a stored truncated
   * manifest always fails verification.
   */
  truncated: boolean
  /**
   * Spec §7 admin exception: protected globs whose files the goal may change.
   * Set at creation only when the check definition carries
   * `protected_paths_mutable_by_goal: true` AND the goal condition names the
   * glob literally (the deterministic reading of "ausdrücklich verlangt").
   */
  mutable_by_goal?: string[]
  created_at: string
}

export interface GoalEvidenceManifest {
  v: 1
  start_head: string | null
  head: string | null
  commit_range: string | null
  diff_stat: string | null
  protected_diff: string | null
  check_class: string
  duration_ms: number
  test_count: number | null
  baseline_test_count: number | null
  test_count_dropped: boolean
}

// ── Globs ───────────────────────────────────────────────────────────────────

/** Minimal glob → RegExp: `**` any depth, `*` and `?` within one segment. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/\\/g, '/').replace(/^\.\//, '')
  if (g.endsWith('/')) g += '**'
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i += 1
      }
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/** Files (relative, `/`-separated, sorted) under `root` matching any glob. Symlinks are listed, not followed. */
export function listProtectedFiles(root: string, globs: string[]): { files: string[]; truncated: boolean } {
  if (globs.length === 0) return { files: [], truncated: false }
  const res = globs.map(globToRegExp)
  const out: string[] = []
  let truncated = false
  const walk = (rel: string): void => {
    if (truncated) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(r)
      } else if (res.some((x) => x.test(r))) {
        if (out.length >= GOAL_INTEGRITY_LIMITS.maxFiles) {
          truncated = true
          return
        }
        out.push(r)
      }
    }
  }
  walk('')
  return { files: out, truncated }
}

function tooLarge(rel: string, size: number): GoalIntegrityLimitError {
  return new GoalIntegrityLimitError(
    `protected file ${rel} has ${size} bytes, above the integrity limit of ${GOAL_INTEGRITY_LIMITS.maxFileBytes} bytes; it cannot be hashed, narrow protected_paths`,
  )
}

/** sha256 of a protected file (symlink: of its target text), streamed in chunks. Throws above the size limit. */
function hashFileSync(abs: string, rel: string): { hash: string; bytes: number } {
  const st = fs.lstatSync(abs)
  if (st.isSymbolicLink()) return { hash: 'symlink:' + crypto.createHash('sha256').update(fs.readlinkSync(abs)).digest('hex'), bytes: 0 }
  if (st.size > GOAL_INTEGRITY_LIMITS.maxFileBytes) throw tooLarge(rel, st.size)
  const h = crypto.createHash('sha256')
  const buf = Buffer.allocUnsafe(GOAL_INTEGRITY_LIMITS.chunkBytes)
  const fd = fs.openSync(abs, 'r')
  let bytes = 0
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n <= 0) break
      bytes += n
      // The size can grow while reading: the limit holds for what is read.
      if (bytes > GOAL_INTEGRITY_LIMITS.maxFileBytes) throw tooLarge(rel, bytes)
      h.update(buf.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return { hash: h.digest('hex'), bytes }
}

/** Async variant for the round loop (does not block the event loop on large files). */
async function hashFileAsync(abs: string, rel: string): Promise<{ hash: string; bytes: number }> {
  const st = await fs.promises.lstat(abs)
  if (st.isSymbolicLink()) return { hash: 'symlink:' + crypto.createHash('sha256').update(await fs.promises.readlink(abs)).digest('hex'), bytes: 0 }
  if (st.size > GOAL_INTEGRITY_LIMITS.maxFileBytes) throw tooLarge(rel, st.size)
  const h = crypto.createHash('sha256')
  let bytes = 0
  const stream = fs.createReadStream(abs, { highWaterMark: GOAL_INTEGRITY_LIMITS.chunkBytes })
  try {
    for await (const chunk of stream) {
      const b = chunk as Buffer
      bytes += b.length
      if (bytes > GOAL_INTEGRITY_LIMITS.maxFileBytes) throw tooLarge(rel, bytes)
      h.update(b)
    }
  } finally {
    stream.destroy()
  }
  return { hash: h.digest('hex'), bytes }
}

function tooManyFiles(): GoalIntegrityLimitError {
  return new GoalIntegrityLimitError(
    `more than ${GOAL_INTEGRITY_LIMITS.maxFiles} files match protected_paths; the set cannot be hashed completely, narrow protected_paths`,
  )
}

function tooManyBytes(total: number): GoalIntegrityLimitError {
  return new GoalIntegrityLimitError(
    `protected files total ${total} bytes, above the integrity limit of ${GOAL_INTEGRITY_LIMITS.maxTotalBytes} bytes; narrow protected_paths`,
  )
}

// ── Git (hardened) ──────────────────────────────────────────────────────────

const GIT_SAFE = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.pager=cat',
  '-c', 'diff.external=',
  '-c', 'core.untrackedCache=false',
  '--no-pager',
]

const GIT_ENV = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
})

export type GitRunner = (cwd: string, args: string[]) => string | null
/**
 * Async git for the round loop (verify + evidence). The loop runs in the app
 * server: a synchronous git there blocks the whole event loop for up to the
 * 20 s timeout per call (S7: under IO/memory pressure this stalled the vitest
 * worker for 133 s, its hook timer and RPC could not fire). Sync git stays only
 * for the one-off start manifest at create time.
 */
export type GitRunnerAsync = (cwd: string, args: string[]) => Promise<string | null> | string | null

export const realGit: GitRunner = (cwd, args) => {
  try {
    return execFileSync('git', [...GIT_SAFE, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: GIT_ENV(),
    }).trimEnd()
  } catch {
    return null
  }
}

export const realGitAsync: GitRunnerAsync = (cwd, args) =>
  new Promise((resolve) => {
    execFile('git', [...GIT_SAFE, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      env: GIT_ENV(),
    }, (err, stdout) => resolve(err ? null : String(stdout).trimEnd()))
  })

// ── Start manifest ──────────────────────────────────────────────────────────

export function buildIntegrityManifest(input: {
  root: string
  protectedPaths: string[]
  definitionSha256: string | null
  /** §7 exception: definition flag + explicit path list of the goal start (see mutable_by_goal). */
  mutableByGoal?: GoalMutablePaths
  git?: GitRunner
  now?: Date
}): GoalIntegrityManifest {
  const git = input.git ?? realGit
  const { files, truncated } = listProtectedFiles(input.root, input.protectedPaths)
  // §7 fail closed (S9 B1): a protected set that cannot be hashed completely
  // is refused at creation, never stored as a partial manifest.
  if (truncated) throw tooManyFiles()
  const hashes: Record<string, string> = {}
  let total = 0
  for (const f of files) {
    const r = hashFileSync(path.join(input.root, f), f)
    total += r.bytes
    if (total > GOAL_INTEGRITY_LIMITS.maxTotalBytes) throw tooManyBytes(total)
    hashes[f] = r.hash
  }
  const head = git(input.root, ['rev-parse', '--verify', '-q', 'HEAD'])
  const branch = git(input.root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return {
    v: 1,
    root: input.root,
    branch: branch || null,
    head: head && /^[0-9a-f]{40,64}$/.test(head) ? head : null,
    definition_sha256: input.definitionSha256,
    protected_paths: [...input.protectedPaths],
    files: hashes,
    truncated,
    ...mutableGlobs(input.protectedPaths, input.mutableByGoal),
    created_at: (input.now ?? new Date()).toISOString(),
  }
}

/** §7 exception input: admin flag of the approved definition + the goal's explicit path list. */
export interface GoalMutablePaths { allowed: boolean; paths?: string[] }

/**
 * Spec §7: protected globs the goal may change — only with the admin flag in
 * the approved definition AND an explicit, structured change intent: the
 * create_task parameter `goal_mutable_protected_paths` lists the glob exactly
 * as the definition protects it. The goal condition text is never parsed
 * (review R3: "Do not modify X" names X as well). Fail closed: anything else
 * exempts nothing.
 */
export function mutableGlobs(globs: string[], m?: GoalMutablePaths): { mutable_by_goal?: string[] } {
  if (!m?.allowed || !Array.isArray(m.paths)) return {}
  const wanted = new Set(m.paths.filter((p) => typeof p === 'string'))
  const named = globs.filter((g) => g.trim() !== '' && wanted.has(g))
  return named.length ? { mutable_by_goal: named } : {}
}

/**
 * Start-time check of `goal_mutable_protected_paths` (review R3): each entry
 * must be a protected glob of the definition, and the definition must carry
 * the admin flag. Returns an error text (goal start refused) or null.
 */
export function validateMutablePaths(globs: string[], m: GoalMutablePaths): string | null {
  const paths = m.paths ?? []
  if (paths.length === 0) return null
  if (!m.allowed) return 'goal_mutable_protected_paths needs protected_paths_mutable_by_goal: true in the approved check definition'
  const unknown = paths.filter((p) => !globs.includes(p))
  if (unknown.length) return `goal_mutable_protected_paths must name protected globs of the check definition exactly; unknown: ${unknown.join(', ')}`
  return null
}

/** Reads the integrity part of a stored start manifest (or null). */
export function integrityFromStartManifest(startManifest: unknown): GoalIntegrityManifest | null {
  if (!startManifest || typeof startManifest !== 'object') return null
  const m = (startManifest as { integrity?: unknown }).integrity
  if (!m || typeof m !== 'object') return null
  const x = m as GoalIntegrityManifest
  if (x.v !== 1 || typeof x.root !== 'string' || !x.files || typeof x.files !== 'object' || !Array.isArray(x.protected_paths)) return null
  return x
}

export interface IntegrityCompare {
  ok: boolean
  changed: string[]
  added: string[]
  removed: string[]
  definitionChanged: boolean
  /** Changes under a §7-exempt glob (allowed by goal + admin flag; evidence only). */
  allowedChanges?: string[]
  /** Human-readable reason plus a redacted, capped diff of the protected files. */
  report: string
}

/** Re-hashes the protected paths and compares with the start manifest. */
export async function verifyIntegrity(
  start: GoalIntegrityManifest,
  current: { definitionSha256: string | null; protectedPaths?: string[] },
  git: GitRunnerAsync = realGitAsync,
): Promise<IntegrityCompare> {
  const globs = current.protectedPaths ?? start.protected_paths
  const now = listProtectedFiles(start.root, globs)
  const changed: string[] = []
  const added: string[] = []
  const removed: string[] = []
  const seen = new Set<string>()
  // S9 B1/B2: anything the runner cannot hash completely is a violation.
  const limits: string[] = []
  if (start.truncated) limits.push(`start manifest is incomplete (more than ${GOAL_INTEGRITY_LIMITS.maxFiles} protected files)`)
  if (now.truncated) limits.push(tooManyFiles().message)
  let total = 0
  for (const f of now.files) {
    seen.add(f)
    const h = start.files[f]
    let cur: string
    try {
      const r = await hashFileAsync(path.join(start.root, f), f)
      cur = r.hash
      total += r.bytes
    } catch (err) {
      if (err instanceof GoalIntegrityLimitError) limits.push(err.message)
      cur = 'unreadable'
    }
    if (h === undefined) added.push(f)
    else if (h !== cur) changed.push(f)
  }
  if (total > GOAL_INTEGRITY_LIMITS.maxTotalBytes) limits.push(tooManyBytes(total).message)
  for (const f of Object.keys(start.files)) if (!seen.has(f)) removed.push(f)
  // §7 admin exception: files under a glob the goal explicitly asked to change
  // (flag stored at creation) are evidence, not a violation. Limits, a changed
  // definition and changed globs stay violations (fail closed).
  const exempt = (start.mutable_by_goal ?? []).filter((g) => start.protected_paths.includes(g)).map(globToRegExp)
  const allowedChanges: string[] = []
  const keep = (list: string[]) => {
    const rest = list.filter((f) => {
      if (exempt.some((re) => re.test(f))) { allowedChanges.push(f); return false }
      return true
    })
    list.splice(0, list.length, ...rest)
  }
  keep(changed); keep(added); keep(removed)
  const definitionChanged = start.definition_sha256 !== null && current.definitionSha256 !== start.definition_sha256
  const globsChanged = JSON.stringify([...globs].sort()) !== JSON.stringify([...start.protected_paths].sort())
  const ok = limits.length === 0 && !definitionChanged && !globsChanged && changed.length + added.length + removed.length === 0
  if (ok) return { ok, changed, added, removed, definitionChanged, ...(allowedChanges.length ? { allowedChanges } : {}), report: '' }
  const lines: string[] = []
  for (const l of limits.slice(0, 5)) lines.push(`integrity limit: ${l}`)
  if (definitionChanged) lines.push('check definition changed since goal start')
  if (globsChanged) lines.push('protected_paths changed since goal start')
  if (changed.length) lines.push(`changed: ${changed.slice(0, 50).join(', ')}`)
  if (added.length) lines.push(`added: ${added.slice(0, 50).join(', ')}`)
  if (removed.length) lines.push(`removed: ${removed.slice(0, 50).join(', ')}`)
  const touched = [...changed, ...added, ...removed].slice(0, 50)
  if (start.head && touched.length) {
    const diff = await git(start.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', start.head, '--', ...touched])
    if (diff) lines.push('diff of protected files:\n' + diff)
  }
  const report = redactGoalText(`protected paths touched (§7): ${lines.join('\n')}`, GOAL_INTEGRITY_LIMITS.diffChars, 'goal-integrity') ?? ''
  return { ok, changed, added, removed, definitionChanged, report }
}

// ── Test count ──────────────────────────────────────────────────────────────

/** Total test count printed by common reporters (vitest/jest/pytest/node:test); null if none. */
export function parseTestCount(output: string): number | null {
  // eslint-disable-next-line no-control-regex -- strips ANSI colour codes
  const text = output.replace(/\x1b\[[0-9;]*m/g, '')
  // vitest: "Tests  39 passed | 2 skipped (41)"
  let m = /^\s*Tests\s+[^\n]*\((\d+)\)\s*$/m.exec(text)
  if (m) return Number(m[1])
  // jest: "Tests:       1 failed, 5 passed, 6 total"
  m = /^\s*Tests:\s+[^\n]*?(\d+) total/m.exec(text)
  if (m) return Number(m[1])
  // node:test: "# tests 12"
  m = /^# tests (\d+)\s*$/m.exec(text)
  if (m) return Number(m[1])
  // pytest: "==== 3 failed, 10 passed, 1 skipped in 0.12s ===="
  m = /^=+ (.*) in [\d.]+s(?: \([^)]*\))? =+\s*$/m.exec(text)
  if (m) {
    let n = 0
    let hit = false
    for (const p of m[1]!.matchAll(/(\d+) (passed|failed|skipped|errors?|xfailed|xpassed)/g)) {
      n += Number(p[1])
      hit = true
    }
    if (hit) return n
  }
  return null
}

// ── Evidence manifest ───────────────────────────────────────────────────────

export async function buildEvidenceManifest(input: {
  start: GoalIntegrityManifest | null
  checkClass: string
  durationMs: number
  output: string
  baselineTestCount: number | null
  git?: GitRunnerAsync
}): Promise<GoalEvidenceManifest> {
  const git = input.git ?? realGitAsync
  const start = input.start
  const testCount = parseTestCount(input.output)
  let head: string | null = null
  let diffStat: string | null = null
  let protectedDiff: string | null = null
  if (start) {
    head = await git(start.root, ['rev-parse', '--verify', '-q', 'HEAD'])
    if (start.head) {
      diffStat = await git(start.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', start.head])
      if (start.protected_paths.length) {
        protectedDiff = await git(start.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', start.head, '--', ...start.protected_paths.map((g) => `:(glob)${g}`)])
      }
    }
  }
  const baseline = input.baselineTestCount
  return {
    v: 1,
    start_head: start?.head ?? null,
    head: head || null,
    commit_range: start?.head && head ? `${start.head}..${head}` : null,
    diff_stat: redactGoalText(diffStat, GOAL_INTEGRITY_LIMITS.statChars, 'goal-integrity'),
    protected_diff: redactGoalText(protectedDiff, GOAL_INTEGRITY_LIMITS.diffChars, 'goal-integrity'),
    check_class: input.checkClass,
    duration_ms: input.durationMs,
    test_count: testCount,
    baseline_test_count: baseline,
    // A vanished count after a baseline is treated as a drop (conservative).
    test_count_dropped: baseline !== null && (testCount === null || testCount < baseline),
  }
}

// ── Runner wrapper ──────────────────────────────────────────────────────────

/** First test count recorded in any round of the lineage (the baseline), or null. */
export function lineageBaselineTestCount(db: Database, lineageId: string): number | null {
  const rows = db
    .prepare(
      `SELECT r.evidence_manifest_json AS m FROM goal_rounds r JOIN tasks t ON t.id = r.task_id
       WHERE t.goal_lineage_id = ? AND r.evidence_manifest_json IS NOT NULL
       ORDER BY r.started_at ASC, r.round ASC`,
    )
    .all(lineageId) as Array<{ m: string }>
  for (const r of rows) {
    try {
      const x = JSON.parse(r.m) as { test_count?: unknown }
      if (typeof x.test_count === 'number') return x.test_count
    } catch {
      /* ignore */
    }
  }
  return null
}

/**
 * §7 around one check run: verify the start manifest BEFORE the check (any
 * difference ⇒ `integrityViolation`, the check does not run), then attach the
 * evidence manifest. A goal with a check but no stored start manifest runs
 * without the hash comparison only when the check has no protected paths.
 */
export async function runGoalCheckWithIntegrity(
  db: Database,
  snap: GoalSnapshot,
  run: () => Promise<GoalCheckOutcome>,
  git: GitRunnerAsync = realGitAsync,
): Promise<GoalCheckOutcome> {
  const start = integrityFromStartManifest(snap.startManifest)
  if (start) {
    const cmp = await verifyIntegrity(start, { definitionSha256: snap.checkSha256 }, git)
    if (!cmp.ok) return { checkClass: 'check_error', output: '', durationMs: 0, integrityViolation: cmp.report }
  }
  const out = await run()
  if (out.refused || out.integrityViolation) return out
  const evidence = await buildEvidenceManifest({
    start,
    checkClass: out.checkClass,
    durationMs: out.durationMs,
    output: out.output,
    baselineTestCount: lineageBaselineTestCount(db, snap.lineageId),
    git,
  })
  return { ...out, evidenceManifest: evidence, testCountDropped: evidence.test_count_dropped }
}
