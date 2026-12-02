import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GOAL_CHECK_APPROVER, type GoalCheckDefinition } from './goal-checks.js'
import {
  buildCheckEnv,
  capOutput,
  classifyExit,
  maskSecretValues,
  resolveWritePaths,
  runGoalCheck,
} from './goal-check-runner.js'
import { bwrapArgs, bwrapSandbox, detectSandbox, sandboxShortfall, unshareSandbox, writePathOutsideMask, type CheckSandbox } from './goal-sandbox.js'

/**
 * Test-only backend: runs argv directly but CLAIMS full confinement, so the
 * runner's env/timeout/kill/output logic can be tested where no namespaces
 * exist (this LXC container). It is never exported from production code.
 */
const passthrough: CheckSandbox = {
  kind: 'bwrap',
  isolatesNetwork: true,
  confinesWrites: true,
  wrap: (spec) => ({ file: spec.argv[0]!, args: spec.argv.slice(1) }),
}

let dir: string
// macOS: tmpdir lies behind the /var -> /private/var symlink; use the real path
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-runner-'))) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

function def(over: Partial<GoalCheckDefinition> = {}): GoalCheckDefinition {
  return {
    id: 'demo', argv: ['sh', '-c', 'echo ok'], cwd: dir, env_allow: ['PATH'], secrets: [], network: false,
    write_paths: [], timeout_s: 30, max_output_chars: 4000, protected_paths: [],
    approved_by: GOAL_CHECK_APPROVER, approved_at: '2026-11-20T00:00:00.000Z', definition_sha256: 'x'.repeat(64),
    ...over,
  }
}

const noRedact = (t: string): string => t

// Real sandbox probe, once per file: the real-bwrap test is reported as
// SKIPPED (not passed) where namespaces are unavailable (default Docker profile).
const realDetection = await detectSandbox()
const realSandbox = realDetection.sandbox
if (!realSandbox) console.info(`[goal-check-runner.test] no real sandbox: ${realDetection.notes.join('; ')}`)

describe('goal check runner: fail-closed', () => {
  it('refuses without any sandbox and never starts the command', async () => {
    const marker = path.join(dir, 'ran')
    const r = await runGoalCheck(def({ argv: ['touch', marker] }), { sandbox: null, redact: noRedact })
    expect(r.status).toBe('refused')
    expect(r.reason).toMatch(/no working sandbox/)
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('refuses with a sandbox that cannot confine writes (unshare fallback)', async () => {
    const r = await runGoalCheck(def(), { sandbox: unshareSandbox(), redact: noRedact })
    expect(r.status).toBe('refused')
    expect(r.reason).toMatch(/cannot restrict writes/)
  })

  it('refuses network:false when the backend cannot cut the network', () => {
    const noNet: CheckSandbox = { ...passthrough, isolatesNetwork: false }
    expect(sandboxShortfall(noNet, { network: false })).toMatch(/network/)
    expect(sandboxShortfall(noNet, { network: true })).toBeNull()
  })

  it('refuses a missing cwd and relative or root write paths', async () => {
    expect((await runGoalCheck(def({ cwd: path.join(dir, 'nope') }), { sandbox: passthrough })).status).toBe('refused')
    expect(resolveWritePaths(['rel/x'], dir, '/t').ok).toBe(false)
    expect(resolveWritePaths(['/'], dir, '/t').ok).toBe(false)
    expect(resolveWritePaths(['/a/../etc'], dir, '/t').ok).toBe(false)
  })

  it('refuses when cancelled before start', async () => {
    const ac = new AbortController()
    ac.abort()
    expect((await runGoalCheck(def(), { sandbox: passthrough, signal: ac.signal })).status).toBe('refused')
  })

  it('detectSandbox reports no sandbox when both probes fail', async () => {
    const d = await detectSandbox(async (file) => ({ code: 1, stderr: `${file}: Operation not permitted\n` }))
    expect(d.sandbox).toBeNull()
    expect(d.notes.join(' ')).toMatch(/bwrap unavailable.*Operation not permitted/)
    expect(d.notes.join(' ')).toMatch(/unshare unavailable/)
  })

  it('detectSandbox prefers bwrap and probes it with net + ro root', async () => {
    const calls: string[][] = []
    const d = await detectSandbox(async (file, args) => { calls.push([file, ...args]); return { code: 0, stderr: '' } })
    expect(d.sandbox?.kind).toBe('bwrap')
    expect(calls[0]).toEqual(expect.arrayContaining(['bwrap', '--unshare-all', '--ro-bind', '/']))
    expect(calls[0]).not.toContain('--share-net')
  })
})

describe('goal check runner: execution', () => {
  it('classifies exit codes per spec §4 (125 has no special meaning)', () => {
    expect(classifyExit(0, null, false, false)).toBe('pass')
    expect(classifyExit(1, null, false, false)).toBe('fail')
    expect(classifyExit(125, null, false, false)).toBe('fail')
    expect(classifyExit(126, null, false, false)).toBe('check_error')
    expect(classifyExit(null, 'SIGKILL', false, false)).toBe('check_error')
    expect(classifyExit(0, null, true, false)).toBe('check_error')
    expect(classifyExit(0, null, false, true)).toBe('check_error')
  })

  it('runs argv without a shell: metacharacters stay literal', async () => {
    const r = await runGoalCheck(def({ argv: ['echo', '$HOME', '; touch x', '`id`'] }), { sandbox: passthrough, redact: noRedact })
    expect(r.status).toBe('pass')
    expect(r.output.trim()).toBe('$HOME ; touch x `id`')
    expect(fs.existsSync(path.join(dir, 'x'))).toBe(false)
  })

  it('passes only env_allow + named secrets + a private TMPDIR', async () => {
    const env = { PATH: process.env.PATH, HOME: '/root', AXIOM_TOKEN: 'tok-should-not-leak', KEEP: 'k', GH: 'ghsecretvalue123' }
    const r = await runGoalCheck(def({ argv: ['sh', '-c', 'env | sort'], env_allow: ['PATH', 'KEEP'], secrets: ['GH'] }), { sandbox: passthrough, env, redact: noRedact })
    expect(r.status).toBe('pass')
    expect(r.output).toMatch(/^KEEP=k$/m)
    expect(r.output).toMatch(/^TMPDIR=.*goal-check-demo-/m)
    expect(r.output).not.toMatch(/HOME=|AXIOM_TOKEN|tok-should-not-leak/)
    // the secret is passed to the process but its value never reaches the output
    expect(r.output).toMatch(/^GH=\[secret:GH\]$/m)
    expect(r.output).not.toContain('ghsecretvalue123')
  })

  it('buildCheckEnv falls back to a fixed PATH only when PATH is allowed', () => {
    expect(buildCheckEnv({ env_allow: ['PATH'], secrets: [] }, {}, '/t').PATH).toMatch(/\/usr\/bin/)
    expect(buildCheckEnv({ env_allow: [], secrets: [] }, { PATH: '/x' }, '/t').PATH).toBeUndefined()
  })

  it('removes its private TMPDIR afterwards', async () => {
    const r = await runGoalCheck(def({ argv: ['sh', '-c', 'echo "$TMPDIR"; touch "$TMPDIR/f"'] }), { sandbox: passthrough, redact: noRedact, tmpRoot: dir })
    expect(r.status).toBe('pass')
    expect(fs.existsSync(r.output.trim())).toBe(false)
  })

  it('red exit is fail with output kept', async () => {
    const r = await runGoalCheck(def({ argv: ['sh', '-c', 'echo FAILED one; exit 3'] }), { sandbox: passthrough, redact: noRedact })
    expect(r).toMatchObject({ status: 'fail', exitCode: 3 })
    expect(r.output).toContain('FAILED one')
  })

  it('timeout kills the whole process group, including grandchildren', async () => {
    const pidFile = path.join(dir, 'grandchild.pid')
    const started = Date.now()
    const r = await runGoalCheck(
      def({ argv: ['sh', '-c', `sleep 30 & echo $! > ${pidFile}; wait`], timeout_s: 1 }),
      { sandbox: passthrough, redact: noRedact, killGraceMs: 200 },
    )
    expect(r.status).toBe('check_error')
    expect(r.timedOut).toBe(true)
    expect(r.reason).toMatch(/timeout/)
    expect(Date.now() - started).toBeLessThan(10_000)
    const gpid = Number(fs.readFileSync(pidFile, 'utf8'))
    await new Promise((res) => setTimeout(res, 300))
    expect(() => process.kill(gpid, 0)).toThrow()
  })

  it('abort (cancel_task) kills the group and reports check_error', async () => {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 300)
    const r = await runGoalCheck(def({ argv: ['sleep', '30'] }), { sandbox: passthrough, signal: ac.signal, redact: noRedact, killGraceMs: 200 })
    expect(r).toMatchObject({ status: 'check_error', aborted: true, reason: 'cancelled' })
  })

  it('caps huge output (bounded capture + head/tail cut) and keeps the tail', async () => {
    const r = await runGoalCheck(
      def({ argv: ['sh', '-c', 'yes line | head -n 200000; echo THE-END'], max_output_chars: 1000 }),
      { sandbox: passthrough, redact: noRedact },
    )
    expect(r.status).toBe('pass')
    expect(r.outputChars).toBeGreaterThan(1_000_000)
    expect(r.output.length).toBeLessThanOrEqual(1000)
    expect(r.output).toContain('THE-END')
    expect(r.output).toMatch(/cut/)
  })

  it('applies the redaction hook after secret masking', async () => {
    const r = await runGoalCheck(def({ argv: ['echo', 'token=abc'] }), { sandbox: passthrough, redact: (t) => t.replace('abc', '[R]') })
    expect(r.output.trim()).toBe('token=[R]')
  })

  it('capOutput and maskSecretValues are pure helpers', () => {
    expect(capOutput('a'.repeat(50), 100)).toBe('a'.repeat(50))
    expect(capOutput('a'.repeat(500) + 'Z', 100).endsWith('Z')).toBe(true)
    expect(maskSecretValues('x-abcd-y', ['S'], { S: 'abcd' })).toBe('x-[secret:S]-y')
    expect(maskSecretValues('x-ab-y', ['S'], { S: 'ab' })).toBe('x-ab-y')
  })
})

describe('bwrap command line', () => {
  it('cuts network unless allowed, ro root, rw only write paths, hides /data', () => {
    const a = bwrapArgs({ argv: ['npx', 'vitest'], cwd: '/workspace/wt', writePaths: ['/workspace/wt/node_modules/.vite', '/tmp/t'], network: false, hidePaths: ['/data', '/etc/axiom'] }).args
    expect(a).toContain('--unshare-all')
    expect(a).not.toContain('--share-net')
    expect(a.join(' ')).toContain('--ro-bind / /')
    expect(a.join(' ')).toContain('--tmpfs /data --remount-ro /data')
    expect(a.join(' ')).toContain('--bind /workspace/wt/node_modules/.vite /workspace/wt/node_modules/.vite')
    expect(a.join(' ')).toContain('--chdir /workspace/wt -- npx vitest')
    const n = bwrapArgs({ argv: ['x'], cwd: '/data/wt', writePaths: [], network: true, hidePaths: ['/data'] }).args
    expect(n).toContain('--share-net')
    expect(n).not.toContain('--tmpfs') // cwd inside /data: not hidden
  })

  it('S6 worktree mask: tmpfs over the area, own worktree back ro, remount ro, write paths rw after', () => {
    const a = bwrapArgs({
      argv: ['x'], cwd: '/wt/t1', writePaths: ['/wt/t1/out', '/tmp/t'], network: false, hidePaths: [],
      masks: [{ path: '/wt', expose: ['/wt/t1'] }],
    }).args.join(' ')
    expect(a).toContain('--tmpfs /wt --ro-bind /wt/t1 /wt/t1 --remount-ro /wt --bind /wt/t1/out /wt/t1/out')
    expect(a.indexOf('--remount-ro /wt')).toBeLessThan(a.indexOf('--bind /wt/t1/out'))
  })

  it('S6 mask: write path or cwd in another worktree of the area ⇒ refused', async () => {
    const area = path.join(dir, 'area')
    fs.mkdirSync(path.join(area, 't1'), { recursive: true })
    fs.mkdirSync(path.join(area, 't2'), { recursive: true })
    const masks = [{ path: area, expose: [path.join(area, 't1')] }]
    expect(writePathOutsideMask([path.join(area, 't2', 'out')], masks)).toBe(path.join(area, 't2', 'out'))
    expect(writePathOutsideMask([path.join(area, 't1', 'out'), '/tmp/x'], masks)).toBeNull()
    const w = await runGoalCheck(def({ cwd: path.join(area, 't1'), write_paths: [path.join(area, 't2')] }), { sandbox: passthrough, redact: noRedact, masks })
    expect(w.status).toBe('refused')
    expect(w.reason).toMatch(/masked worktree area/)
    const c = await runGoalCheck(def({ cwd: path.join(area, 't2') }), { sandbox: passthrough, redact: noRedact, masks })
    expect(c.status).toBe('refused')
    expect(c.reason).toMatch(/masked worktree area/)
    const ok = await runGoalCheck(def({ cwd: path.join(area, 't1') }), { sandbox: passthrough, redact: noRedact, masks })
    expect(ok.status).toBe('pass')
  })

  // Real sandbox: only where bwrap can create namespaces (not in the default
  // Docker profile). Run on a host or opt-in container; skipped otherwise.
  it.skipIf(realSandbox?.kind !== 'bwrap')('real bwrap: no network, writes only to write paths', async () => {
    const w = path.join(dir, 'w')
    const r = await runGoalCheck(def({
      argv: ['sh', '-c', `touch ${w}/ok && echo W_OK; touch ${dir}/evil 2>/dev/null && echo DIR_WRITABLE || echo DIR_RO; tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " " | tr "\\n" ,`],
      write_paths: [w],
    }), { sandbox: bwrapSandbox(), redact: noRedact })
    expect(r.output).toContain('W_OK')
    expect(r.output).toContain('DIR_RO')
    expect(r.output).not.toMatch(/eth0/)
  })

  it.skipIf(realSandbox?.kind !== 'bwrap')('real bwrap: S6 mask hides other worktrees', async () => {
    const area = path.join(dir, 'marea')
    fs.mkdirSync(path.join(area, 't1', 'out'), { recursive: true })
    fs.mkdirSync(path.join(area, 't2'), { recursive: true })
    fs.writeFileSync(path.join(area, 't2', 'secret.txt'), 'OTHER_WT')
    const r = await runGoalCheck(def({
      cwd: path.join(area, 't1'),
      argv: ['sh', '-c', `cat ${area}/t2/secret.txt 2>/dev/null || echo NO_T2; ls ${area}; touch out/ok && echo OUT_OK`],
      write_paths: ['<cwd>/out'],
    }), { sandbox: bwrapSandbox(), redact: noRedact, masks: [{ path: area, expose: [path.join(area, 't1')] }] })
    expect(r.output).toContain('NO_T2')
    expect(r.output).not.toContain('OTHER_WT')
    expect(r.output).toContain('OUT_OK')
  })
})
