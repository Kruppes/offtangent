import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  approveCheckDefinition,
  computeCheckSha256,
  listCheckDefinitionIds,
  loadCheckDefinition,
  mountOptionsFor,
  parseCheckBody,
  verifyChecksDirReadOnly,
  goalChecksDir,
  GOAL_CHECKS_DIR_DEFAULT,
  GOAL_CHECK_APPROVER,
  type ChecksDirProbe,
  isValidCheckCwd,
  resolveCheckCwd,
  validateGoalWorktree,
} from './goal-checks.js'

/** Pretends `dir` is a read-only bind mount (fixture temp dirs are writable). */
function roProbe(dir: string): ChecksDirProbe {
  return { mountinfo: () => `1 0 0:1 / / rw - ext4 x rw\n2 1 0:2 / ${fs.realpathSync(dir)} ro,relatime - ext4 x rw\n`, isWritable: () => false }
}

const body = {
  id: 'core-tests',
  argv: ['npx', 'vitest', 'run', 'packages/core'],
  cwd: '/workspace/ot-x',
  env_allow: ['PATH', 'NODE_OPTIONS'],
  network: false,
  write_paths: ['$TMPDIR'],
  protected_paths: ['packages/core/src/**/*.test.ts', 'package.json'],
}

describe('goal-checks', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-checks-'))) // macOS: tmpdir lies behind the /var -> /private/var symlink, which the gate refuses by design
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('parses a body and fills defaults', () => {
    const r = parseCheckBody(body)
    expect(r.ok && r.value).toMatchObject({ secrets: [], timeout_s: 600, max_output_chars: 4000, network: false })
  })

  it('§7 protected_paths_mutable_by_goal: optional boolean; absent/false keeps the sha of existing definitions', () => {
    const plain = parseCheckBody(body)
    const off = parseCheckBody({ ...body, protected_paths_mutable_by_goal: false })
    const on = parseCheckBody({ ...body, protected_paths_mutable_by_goal: true })
    expect(plain.ok && off.ok && on.ok).toBe(true)
    if (!plain.ok || !off.ok || !on.ok) return
    expect('protected_paths_mutable_by_goal' in off.value).toBe(false)
    expect(on.value.protected_paths_mutable_by_goal).toBe(true)
    expect(computeCheckSha256(off.value, GOAL_CHECK_APPROVER, 'x')).toBe(computeCheckSha256(plain.value, GOAL_CHECK_APPROVER, 'x'))
    expect(computeCheckSha256(on.value, GOAL_CHECK_APPROVER, 'x')).not.toBe(computeCheckSha256(plain.value, GOAL_CHECK_APPROVER, 'x'))
    expect(parseCheckBody({ ...body, protected_paths_mutable_by_goal: 'yes' }).ok).toBe(false)
  })

  it('rejects shell strings, relative cwd, bad env names and long timeouts', () => {
    expect(parseCheckBody({ ...body, argv: 'npm test' }).ok).toBe(false)
    expect(parseCheckBody({ ...body, argv: [] }).ok).toBe(false)
    expect(parseCheckBody({ ...body, cwd: 'rel/path' }).ok).toBe(false)
    expect(parseCheckBody({ ...body, env_allow: ['PATH; rm'] }).ok).toBe(false)
    expect(parseCheckBody({ ...body, timeout_s: 1200 }).ok).toBe(false)
    expect(parseCheckBody({ ...body, id: '../x' }).ok).toBe(false)
  })

  it('only the operator may approve, and only as admin action', () => {
    expect(approveCheckDefinition(body, { approvedBy: 'main', adminAction: true, dir }).ok).toBe(false)
    expect(approveCheckDefinition(body, { approvedBy: GOAL_CHECK_APPROVER, adminAction: false as unknown as true, dir }).ok).toBe(false)
    expect(listCheckDefinitionIds(dir)).toEqual([])
  })

  it('approve → load round-trips and verifies the sha', () => {
    const now = new Date('2026-11-20T08:00:00Z')
    const a = approveCheckDefinition(body, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir, now })
    expect(a.ok).toBe(true)
    const l = loadCheckDefinition('core-tests', dir, roProbe(dir))
    expect(l.ok && l.value.definition_sha256).toBe(a.ok && a.value.definition_sha256)
    expect(listCheckDefinitionIds(dir)).toEqual(['core-tests'])
    expect(fs.statSync(path.join(dir, 'core-tests.json')).mode & 0o777).toBe(0o600)
  })

  it('a definition edited after approval is rejected', () => {
    approveCheckDefinition(body, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir })
    const file = path.join(dir, 'core-tests.json')
    const def = JSON.parse(fs.readFileSync(file, 'utf8'))
    def.network = true
    fs.writeFileSync(file, JSON.stringify(def))
    const l = loadCheckDefinition('core-tests', dir, roProbe(dir))
    expect(l.ok).toBe(false)
    if (!l.ok) expect(l.error).toMatch(/sha256 mismatch/)
  })

  it('a self-stamped definition by another approver is rejected even with a matching hash', () => {
    const p = parseCheckBody(body)
    if (!p.ok) throw new Error(p.error)
    const at = '2026-11-20T08:00:00.000Z'
    const forged = { ...p.value, approved_by: 'main', approved_at: at, definition_sha256: computeCheckSha256(p.value, 'main', at) }
    fs.writeFileSync(path.join(dir, 'core-tests.json'), JSON.stringify(forged))
    expect(loadCheckDefinition('core-tests', dir, roProbe(dir)).ok).toBe(false)
  })

  it('rejects id/file mismatch, missing files, symlinks and invalid ids', () => {
    approveCheckDefinition(body, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir })
    fs.copyFileSync(path.join(dir, 'core-tests.json'), path.join(dir, 'other.json'))
    expect(loadCheckDefinition('other', dir, roProbe(dir)).ok).toBe(false)
    expect(loadCheckDefinition('missing', dir, roProbe(dir)).ok).toBe(false)
    expect(loadCheckDefinition('../core-tests', dir, roProbe(dir)).ok).toBe(false)
    fs.symlinkSync(path.join(dir, 'core-tests.json'), path.join(dir, 'link.json'))
    expect(loadCheckDefinition('link', dir, roProbe(dir)).ok).toBe(false)
  })

  describe('read-only approval storage (Main finding 2026-11-20)', () => {
    it('default dir is the host bind mount, env override allowed but still gated', () => {
      expect(goalChecksDir({})).toBe(GOAL_CHECKS_DIR_DEFAULT)
      expect(goalChecksDir({ AXIOM_GOAL_CHECKS_DIR: '/x/y' })).toBe('/x/y')
      expect(goalChecksDir({ AXIOM_GOAL_CHECKS_DIR: 'rel' })).toBe(GOAL_CHECKS_DIR_DEFAULT)
    })

    it('a valid definition in a WRITABLE directory is refused with the real probe (fail-closed)', () => {
      expect(approveCheckDefinition(body, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir }).ok).toBe(true)
      const l = loadCheckDefinition('core-tests', dir)
      expect(l.ok).toBe(false)
      if (!l.ok) {
        expect(l.error).toMatch(/^goal checks are disabled: /)
        // Linux reads /proc/self/mountinfo; elsewhere (macOS) the mount table is missing, which also fails closed.
        expect(l.error).toMatch(process.platform === 'linux' ? /(not on a read-only mount|is writable)/ : /mount table not readable/)
      }
    })

    it('a missing directory is refused', () => {
      const r = verifyChecksDirReadOnly(path.join(dir, 'nope'), roProbe(dir))
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/does not exist/)
      expect(loadCheckDefinition('core-tests', path.join(dir, 'nope')).ok).toBe(false)
    })

    it('a ro mount that is still writable for the process is refused', () => {
      const p = roProbe(dir)
      expect(verifyChecksDirReadOnly(dir, p).ok).toBe(true)
      expect(verifyChecksDirReadOnly(dir, { ...p, isWritable: () => true }).ok).toBe(false)
    })

    it('a rw mount is refused even if access() says not writable', () => {
      const real = fs.realpathSync(dir)
      const probe: ChecksDirProbe = { mountinfo: () => `2 1 0:2 / ${real} rw,relatime - ext4 x ro\n`, isWritable: () => false }
      expect(verifyChecksDirReadOnly(dir, probe).ok).toBe(false)
    })

    it('a symlinked directory is refused', () => {
      const target = path.join(dir, 'target')
      fs.mkdirSync(target)
      const link = path.join(dir, 'link')
      fs.symlinkSync(target, link)
      expect(verifyChecksDirReadOnly(link, roProbe(target)).ok).toBe(false)
    })

    it('a rw over-mount on top of a ro mount wins (later line, same mount point)', () => {
      const real = fs.realpathSync(dir)
      const mi = `2 1 0:2 / ${real} ro - ext4 x rw\n3 2 0:3 / ${real} rw - tmpfs y rw\n`
      expect(mountOptionsFor(real, mi)).toEqual(['rw'])
      expect(verifyChecksDirReadOnly(dir, { mountinfo: () => mi, isWritable: () => false }).ok).toBe(false)
    })

    it('mountOptionsFor picks the longest prefix and unescapes spaces', () => {
      const mi = '1 0 0:1 / / rw - ext4 a rw\n2 1 0:2 / /etc/axiom/goal\\040checks ro,nosuid - ext4 b rw\n3 1 0:3 / /etc/axiom/goal ro - ext4 c rw\n'
      expect(mountOptionsFor('/etc/axiom/goal checks', mi)).toEqual(['ro', 'nosuid'])
      expect(mountOptionsFor('/etc/axiom/goalx', mi)).toEqual(['rw'])
      expect(mountOptionsFor('/etc/axiom/goal/sub', mi)).toEqual(['ro'])
    })
  })
})

describe('goal worktree (S3b)', () => {
  let root: string
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wt-')))
    fs.mkdirSync(path.join(root, 't1', 'pkg'), { recursive: true })
    fs.symlinkSync('/etc', path.join(root, 'link'))
    fs.writeFileSync(path.join(root, 'file'), 'x')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('accepts an existing directory inside the area', () => {
    expect(validateGoalWorktree(path.join(root, 't1'), root)).toEqual({ ok: true, value: path.join(root, 't1') })
  })
  it('refuses relative, unnormalised, the area itself, outside, symlink, file, missing', () => {
    expect(validateGoalWorktree('t1', root).ok).toBe(false)
    expect(validateGoalWorktree(`${root}/t1/../t1`, root).ok).toBe(false)
    expect(validateGoalWorktree(root, root).ok).toBe(false)
    expect(validateGoalWorktree('/etc', root).ok).toBe(false)
    expect(validateGoalWorktree(path.join(root, 'link'), root)).toMatchObject({ ok: false, error: expect.stringContaining('symlink') })
    expect(validateGoalWorktree(path.join(root, 'file'), root)).toMatchObject({ ok: false, error: expect.stringContaining('not a directory') })
    expect(validateGoalWorktree(path.join(root, 'nope'), root)).toMatchObject({ ok: false, error: expect.stringContaining('does not exist') })
  })
  it('resolves <worktree>[/rel] and enforces "cwd inside the allowed worktree"', () => {
    const wt = path.join(root, 't1')
    expect(resolveCheckCwd('<worktree>', wt, root)).toEqual({ ok: true, value: wt })
    expect(resolveCheckCwd('<worktree>/pkg', wt, root)).toEqual({ ok: true, value: path.join(wt, 'pkg') })
    expect(resolveCheckCwd('<worktree>', null, root).ok).toBe(false)
    expect(resolveCheckCwd('/etc', wt, root)).toMatchObject({ ok: false, error: expect.stringContaining('not inside the task worktree') })
    expect(resolveCheckCwd(path.join(root, 'other'), null, root).ok).toBe(true)
    expect(resolveCheckCwd('/etc', null, root)).toMatchObject({ ok: false, error: expect.stringContaining('worktree area') })
    expect(resolveCheckCwd('/etc', null, null)).toEqual({ ok: true, value: '/etc' }) // dev backend, no mount boundary
  })
  it('cwd syntax: <worktree>/.. is invalid', () => {
    expect(isValidCheckCwd('<worktree>/../x')).toBe(false)
    expect(isValidCheckCwd('<worktree>//x')).toBe(false)
    expect(isValidCheckCwd('<worktree>/a/b')).toBe(true)
    expect(isValidCheckCwd('relative')).toBe(false)
  })
})
