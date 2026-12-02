import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { getGoal, getGoalRound, initGoal } from './goal-store.js'
import { settleGoalRound, type GoalCheckOutcome, type GoalLoopDeps } from './goal-loop.js'
import {
  buildEvidenceManifest,
  buildIntegrityManifest,
  GOAL_INTEGRITY_LIMITS,
  GoalIntegrityLimitError,
  globToRegExp,
  integrityFromStartManifest,
  listProtectedFiles,
  parseTestCount,
  runGoalCheckWithIntegrity,
  verifyIntegrity,
} from './goal-integrity.js'

const T0 = new Date('2026-11-20T10:00:00.000Z')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim()
}

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-integrity-'))
  fs.mkdirSync(path.join(dir, 'src/sub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(dir, 'src/a.test.ts'), 'test a\n')
  fs.writeFileSync(path.join(dir, 'src/sub/b.test.ts'), 'test b\n')
  fs.writeFileSync(path.join(dir, 'vitest.config.ts'), 'cfg\n')
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'init')
  return dir
}

const PROTECTED = ['**/*.test.ts', 'vitest.config.ts']

describe('goal-integrity globs and test counts', () => {
  it('globToRegExp: ** spans directories, * stays in one segment', () => {
    expect(globToRegExp('**/*.test.ts').test('a.test.ts')).toBe(true)
    expect(globToRegExp('**/*.test.ts').test('x/y/a.test.ts')).toBe(true)
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true)
    expect(globToRegExp('src/*.ts').test('src/sub/a.ts')).toBe(false)
    expect(globToRegExp('tests/').test('tests/x/y.py')).toBe(true)
    expect(globToRegExp('a.b').test('aXb')).toBe(false)
  })

  it('parseTestCount: vitest, jest, node:test, pytest, none', () => {
    expect(parseTestCount(' Test Files  2 passed (2)\n      Tests  39 passed | 2 skipped (41)\n')).toBe(41)
    expect(parseTestCount('Tests:       1 failed, 5 passed, 6 total\n')).toBe(6)
    expect(parseTestCount('# tests 12\n# pass 12\n')).toBe(12)
    expect(parseTestCount('===== 3 failed, 10 passed, 1 skipped in 0.12s =====\n')).toBe(14)
    expect(parseTestCount('\x1b[32m      Tests  \x1b[1m7 passed\x1b[22m (7)\x1b[39m\n')).toBe(7)
    expect(parseTestCount('all good')).toBeNull()
  })
})

describe('goal-integrity manifests (real git)', () => {
  let repo: string
  beforeEach(() => {
    repo = makeRepo()
  })
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true })
  })

  it('start manifest: branch, HEAD, hashes of protected files only, node_modules/.git skipped', () => {
    fs.mkdirSync(path.join(repo, 'node_modules/x'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'node_modules/x/z.test.ts'), 'no')
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', now: T0 })
    expect(m.branch).toBe('main')
    expect(m.head).toBe(git(repo, 'rev-parse', 'HEAD'))
    expect(Object.keys(m.files)).toEqual(['src/a.test.ts', 'src/sub/b.test.ts', 'vitest.config.ts'])
    expect(m.files['src/a.test.ts']).toMatch(/^[0-9a-f]{64}$/)
    expect(m.truncated).toBe(false)
    expect(integrityFromStartManifest({ integrity: m })).toEqual(m)
    expect(integrityFromStartManifest({ cron: true })).toBeNull()
  })

  it('verify: unchanged ok; non-protected edit ok; changed/added/removed protected file ⇒ violation with diff', async () => {
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1' })
    expect((await verifyIntegrity(m, { definitionSha256: 'd1' })).ok).toBe(true)
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2\n')
    expect((await verifyIntegrity(m, { definitionSha256: 'd1' })).ok).toBe(true)

    fs.writeFileSync(path.join(repo, 'src/a.test.ts'), 'test a skipped\n')
    const c = await verifyIntegrity(m, { definitionSha256: 'd1' })
    expect(c.ok).toBe(false)
    expect(c.changed).toEqual(['src/a.test.ts'])
    expect(c.report).toContain('changed: src/a.test.ts')
    expect(c.report).toContain('+test a skipped')

    fs.rmSync(path.join(repo, 'src/sub/b.test.ts'))
    fs.writeFileSync(path.join(repo, 'src/new.test.ts'), 'x\n')
    const d = await verifyIntegrity(m, { definitionSha256: 'd1' })
    expect(d.removed).toEqual(['src/sub/b.test.ts'])
    expect(d.added).toEqual(['src/new.test.ts'])
  })

  it('verify: a committed change to a protected file is still caught (range, not unstaged only)', async () => {
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1' })
    fs.writeFileSync(path.join(repo, 'vitest.config.ts'), 'cfg exclude all\n')
    git(repo, 'commit', '-qam', 'hide it')
    const c = await verifyIntegrity(m, { definitionSha256: 'd1' })
    expect(c.ok).toBe(false)
    expect(c.changed).toEqual(['vitest.config.ts'])
  })

  it('§7 admin exception (review N1): flag + explicit goal_mutable_protected_paths ⇒ that glob may change; anything else stays a violation', async () => {
    // Without the admin flag, a goal that asks for the change is still a violation.
    const noFlag = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: false, paths: ['**/*.test.ts'] } })
    expect(noFlag.mutable_by_goal).toBeUndefined()
    // Flag set, but the goal does not name the glob ⇒ no exception.
    const unnamed = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: true, paths: [] } })
    expect(unnamed.mutable_by_goal).toBeUndefined()
    // Flag + named glob ⇒ exactly that glob is exempt.
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: true, paths: ['**/*.test.ts'] } })
    expect(m.mutable_by_goal).toEqual(['**/*.test.ts'])
    fs.writeFileSync(path.join(repo, 'src/a.test.ts'), 'migrated\n')
    expect((await verifyIntegrity(noFlag, { definitionSha256: 'd1' })).ok).toBe(false)
    expect((await verifyIntegrity(unnamed, { definitionSha256: 'd1' })).ok).toBe(false)
    const ok = await verifyIntegrity(m, { definitionSha256: 'd1' })
    expect(ok.ok).toBe(true)
    expect(ok.allowedChanges).toEqual(['src/a.test.ts'])
    // A protected file outside the named glob is still a violation.
    fs.writeFileSync(path.join(repo, 'vitest.config.ts'), 'cfg exclude all\n')
    const bad = await verifyIntegrity(m, { definitionSha256: 'd1' })
    expect(bad.ok).toBe(false)
    expect(bad.changed).toEqual(['vitest.config.ts'])
    // The exception never covers a changed definition.
    fs.writeFileSync(path.join(repo, 'vitest.config.ts'), 'cfg\n')
    git(repo, 'checkout', '--', 'vitest.config.ts')
    expect((await verifyIntegrity(m, { definitionSha256: 'd2' })).ok).toBe(false)
  })

  it('§7 admin exception (review R3): naming or forbidding the glob in the condition never exempts it; only an explicit, approved path list does', async () => {
    const negated = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: true, condition: 'Do not modify **/*.test.ts; only change implementation files.' } as never })
    expect(negated.mutable_by_goal).toBeUndefined()
    const quoted = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: true, condition: 'The check covers "**/*.test.ts"; keep them as they are.' } as never })
    expect(quoted.mutable_by_goal).toBeUndefined()
    fs.writeFileSync(path.join(repo, 'src/a.test.ts'), 'weakened\n')
    const c = await verifyIntegrity(negated, { definitionSha256: 'd1' })
    expect(c.ok).toBe(false)
    expect(c.changed).toEqual(['src/a.test.ts'])
    // Explicit list, flag on ⇒ exactly the listed protected glob.
    const explicit = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: true, paths: ['**/*.test.ts'] } })
    expect(explicit.mutable_by_goal).toEqual(['**/*.test.ts'])
    // Explicit list without the admin flag ⇒ no exception.
    const noFlag = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1', mutableByGoal: { allowed: false, paths: ['**/*.test.ts'] } })
    expect(noFlag.mutable_by_goal).toBeUndefined()
  })

  it('verify: a different definition sha is a violation', async () => {
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1' })
    const c = await verifyIntegrity(m, { definitionSha256: 'd2' })
    expect(c.ok).toBe(false)
    expect(c.definitionChanged).toBe(true)
  })

  it('git config cannot execute commands (fsmonitor/pager/external diff are disabled)', async () => {
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1' })
    const marker = path.join(repo, 'PWNED')
    git(repo, 'config', 'core.fsmonitor', `touch ${marker}; false`)
    git(repo, 'config', 'diff.external', `sh -c 'touch ${marker}'`)
    git(repo, 'config', 'core.pager', `touch ${marker}; cat`)
    fs.writeFileSync(path.join(repo, 'src/a.test.ts'), 'changed\n')
    await verifyIntegrity(m, { definitionSha256: 'd1' })
    await buildEvidenceManifest({ start: m, checkClass: 'green', durationMs: 1, output: '', baselineTestCount: null })
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('evidence manifest: commit range over commits, diff stat vs start, test count vs baseline', async () => {
    const m = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'd1' })
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 3\n')
    git(repo, 'commit', '-qam', 'work')
    const head = git(repo, 'rev-parse', 'HEAD')
    const e = await buildEvidenceManifest({ start: m, checkClass: 'green', durationMs: 9, output: 'Tests  3 passed (3)', baselineTestCount: 4 })
    expect(e.commit_range).toBe(`${m.head}..${head}`)
    expect(e.diff_stat).toContain('src/a.ts')
    expect(e.test_count).toBe(3)
    expect(e.test_count_dropped).toBe(true)
    const f = await buildEvidenceManifest({ start: m, checkClass: 'green', durationMs: 9, output: 'Tests  4 passed (4)', baselineTestCount: 4 })
    expect(f.test_count_dropped).toBe(false)
    const g = await buildEvidenceManifest({ start: m, checkClass: 'green', durationMs: 9, output: 'no summary', baselineTestCount: 4 })
    expect(g.test_count_dropped).toBe(true)
    const h = await buildEvidenceManifest({ start: m, checkClass: 'green', durationMs: 9, output: 'no summary', baselineTestCount: null })
    expect(h.test_count_dropped).toBe(false)
  })

  it('listProtectedFiles: empty globs ⇒ nothing', () => {
    expect(listProtectedFiles(repo, [])).toEqual({ files: [], truncated: false })
  })
})

describe('goal-integrity in the round loop', () => {
  let db: Database
  let store: TaskStore
  let repo: string

  // In-memory DB: a file DB in WAL mode fsyncs every schema/migration step,
  // which under IO pressure kept this synchronous hook busy for >2 min (S7).
  beforeEach(() => {
    db = initDatabase(':memory:')
    store = new TaskStore(db)
    repo = makeRepo()
  })
  afterEach(() => {
    db.close()
    fs.rmSync(repo, { recursive: true, force: true })
  })

  function newGoal(maxRounds = 3): string {
    const task = store.create({ name: 'goal', prompt: 'p', triggerType: 'user' })
    const integrity = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'abc' })
    initGoal(db, task.id, {
      condition: 'tests pass',
      checkId: 'core-tests',
      checkSha256: 'abc',
      maxRounds,
      deadlineAt: new Date(Date.now() + 3_600_000),
      deadlineCapAt: new Date(Date.now() + 7_200_000),
      budgetUsd: 5,
      startManifest: { integrity },
    })
    return task.id
  }

  function deps(check: () => GoalCheckOutcome, evaluate: GoalLoopDeps['evaluate'], counter: { checks: number }): GoalLoopDeps {
    return {
      db,
      spentUsd: () => 0,
      runCheck: (snap) => runGoalCheckWithIntegrity(db, snap, async () => {
        counter.checks++
        return check()
      }),
      evaluate,
    }
  }

  it('touched protected file ⇒ check never runs, goal ends integrity_violation (failed) with the diff', async () => {
    const id = newGoal()
    fs.writeFileSync(path.join(repo, 'src/a.test.ts'), 'it.skip(a)\n')
    const counter = { checks: 0 }
    const a = await settleGoalRound(deps(() => ({ checkClass: 'green', output: 'Tests 1 passed (1)', durationMs: 1 }), async () => null, counter), id, { status: 'completed', summary: 'done' })
    expect(counter.checks).toBe(0)
    expect(a).toMatchObject({ kind: 'final', goalState: 'integrity_violation', resultStatus: 'failed' })
    if (a.kind === 'final') expect(a.summary).toContain('src/a.test.ts')
    expect(getGoal(db, id)!.state).toBe('integrity_violation')
  })

  it('evidence manifest is stored per round; a test-count drop overrides a green check_only route to not_met', async () => {
    const id = newGoal()
    const counter = { checks: 0 }
    let out = 'Tests  5 passed (5)'
    const d = deps(() => ({ checkClass: 'green', output: out, durationMs: 3 }), async () => ({
      verdict: 'not_met', reason: 'more', gaps: ['x'], blockedNeedsUser: false, evaluatorProvider: null, evaluatorModel: null,
      dataClass: 'normal', sentFields: [], usage: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }, attempts: 1, unreadable: false,
    }), counter)
    const a1 = await settleGoalRound(d, id, { status: 'completed', summary: 'r1' })
    expect(a1.kind).toBe('continue')
    const r1 = getGoalRound(db, id, 1)!
    expect(r1.evidenceManifest).toMatchObject({ test_count: 5, baseline_test_count: null, test_count_dropped: false, check_class: 'green' })

    // Round 2: tests deleted elsewhere (not protected) → count drops; check_only route (null) must not be met.
    out = 'Tests  3 passed (3)'
    const d2: GoalLoopDeps = { ...d, evaluate: async () => null }
    const a2 = await settleGoalRound(d2, id, { status: 'completed', summary: 'r2' })
    const r2 = getGoalRound(db, id, 2)!
    expect(r2.evidenceManifest).toMatchObject({ test_count: 3, baseline_test_count: 5, test_count_dropped: true })
    expect(r2.verdict).toBe('not_met')
    expect(r2.gaps.join(' ')).toContain('test count fell')
    expect(a2.kind).toBe('continue')
  })

  it('a test-count drop also overrides an evaluator `met`', async () => {
    const id = newGoal()
    const counter = { checks: 0 }
    let out = 'Tests  5 passed (5)'
    const met = {
      verdict: 'met' as const, reason: 'looks done', gaps: [], blockedNeedsUser: false, evaluatorProvider: 'p', evaluatorModel: 'm',
      dataClass: 'normal' as const, sentFields: [], usage: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }, attempts: 1, unreadable: false,
    }
    const notMet = { ...met, verdict: 'not_met' as const, reason: 'no', gaps: ['g'] }
    let next: typeof met | typeof notMet = notMet
    const d = deps(() => ({ checkClass: 'green', output: out, durationMs: 3 }), async () => next, counter)
    await settleGoalRound(d, id, { status: 'completed', summary: 'r1' })
    out = 'Tests  4 passed (4)'
    next = met
    const a2 = await settleGoalRound(d, id, { status: 'completed', summary: 'r2' })
    expect(a2.kind).toBe('continue')
    expect(getGoalRound(db, id, 2)!.verdict).toBe('not_met')
  })
})

// S9 review B1/B2: the integrity limits are hard limits, never sampling.
describe('goal-integrity limits fail closed (review B1/B2)', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-integrity-limits-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })
  const writeN = (n: number): void => {
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(root, `f${String(i).padStart(4, '0')}.test.ts`), 'original')
  }

  it('B1: more protected files than maxFiles is refused at creation (probe-integrity-cap)', () => {
    writeN(GOAL_INTEGRITY_LIMITS.maxFiles + 1)
    expect(() => buildIntegrityManifest({ root, protectedPaths: ['*.test.ts'], definitionSha256: 'unchanged' })).toThrow(GoalIntegrityLimitError)
  })

  it('B1: a set that grows beyond maxFiles after the start is a violation, also when the last file changes', async () => {
    writeN(GOAL_INTEGRITY_LIMITS.maxFiles)
    const manifest = buildIntegrityManifest({ root, protectedPaths: ['*.test.ts'], definitionSha256: 'unchanged' })
    expect(manifest.truncated).toBe(false)
    expect(Object.keys(manifest.files)).toHaveLength(GOAL_INTEGRITY_LIMITS.maxFiles)
    fs.writeFileSync(path.join(root, 'f5000.test.ts'), 'changed; skip test')
    const res = await verifyIntegrity(manifest, { definitionSha256: 'unchanged' })
    expect(res.ok).toBe(false)
    expect(res.report).toMatch(/integrity limit: more than 5000 files/)
  })

  it('B1: a stored truncated start manifest never verifies', async () => {
    writeN(3)
    const manifest = buildIntegrityManifest({ root, protectedPaths: ['*.test.ts'], definitionSha256: 'd' })
    const res = await verifyIntegrity({ ...manifest, truncated: true }, { definitionSha256: 'd' })
    expect(res.ok).toBe(false)
    expect(res.report).toMatch(/start manifest is incomplete/)
  })

  it('B2: a file above the old 20 MiB cut-off is hashed in full; same size + restored mtime is still caught', async () => {
    const name = path.join(root, 'big.test.ts')
    const fd = fs.openSync(name, 'w')
    fs.ftruncateSync(fd, 20 * 1024 * 1024 + 1)
    fs.closeSync(fd)
    const manifest = buildIntegrityManifest({ root, protectedPaths: ['*.test.ts'], definitionSha256: 'd' })
    expect(manifest.files['big.test.ts']).toMatch(/^[0-9a-f]{64}$/)
    const before = fs.statSync(name)
    const ref = path.join(root, 'time-ref')
    fs.writeFileSync(ref, 'time')
    execFileSync('touch', ['-r', name, ref])
    fs.writeFileSync(name, Buffer.from('FAIL'), { flag: 'r+' })
    execFileSync('touch', ['-r', ref, name])
    const after = fs.statSync(name)
    expect(after.size).toBe(before.size)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    const res = await verifyIntegrity(manifest, { definitionSha256: 'd' })
    expect(res.ok).toBe(false)
    expect(res.changed).toEqual(['big.test.ts'])
  })

  it('B2: a protected file above maxFileBytes is refused at creation (probe-integrity-large)', () => {
    const name = path.join(root, 'test.test.ts')
    const fd = fs.openSync(name, 'w')
    fs.ftruncateSync(fd, GOAL_INTEGRITY_LIMITS.maxFileBytes + 1)
    fs.closeSync(fd)
    expect(() => buildIntegrityManifest({ root, protectedPaths: ['*.test.ts'], definitionSha256: 'd' })).toThrow(/above the integrity limit/)
  })

  it('B2: a protected file that grows above maxFileBytes after the start is a violation', async () => {
    const name = path.join(root, 'test.test.ts')
    fs.writeFileSync(name, 'small')
    const manifest = buildIntegrityManifest({ root, protectedPaths: ['*.test.ts'], definitionSha256: 'd' })
    const fd = fs.openSync(name, 'r+')
    fs.ftruncateSync(fd, GOAL_INTEGRITY_LIMITS.maxFileBytes + 1)
    fs.closeSync(fd)
    const res = await verifyIntegrity(manifest, { definitionSha256: 'd' })
    expect(res.ok).toBe(false)
    expect(res.report).toMatch(/integrity limit: protected file test\.test\.ts has \d+ bytes/)
  })
})

describe('validateMutablePaths (review R3)', () => {
  it('refuses the list without the admin flag or with a glob the definition does not protect', async () => {
    const { validateMutablePaths } = await import('./goal-integrity.js')
    expect(validateMutablePaths(['**/*.test.ts'], { allowed: true, paths: [] })).toBeNull()
    expect(validateMutablePaths(['**/*.test.ts'], { allowed: true, paths: ['**/*.test.ts'] })).toBeNull()
    expect(validateMutablePaths(['**/*.test.ts'], { allowed: false, paths: ['**/*.test.ts'] })).toMatch(/protected_paths_mutable_by_goal/)
    expect(validateMutablePaths(['**/*.test.ts'], { allowed: true, paths: ['src/**'] })).toMatch(/unknown: src\/\*\*/)
  })
})
