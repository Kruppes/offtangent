import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GOAL_CHECK_APPROVER, type GoalCheckDefinition, type ParseResult } from './goal-checks.js'
import type { GoalCheckRunResult, RunGoalCheckOptions } from './goal-check-runner.js'
import { createSidecarCheckBackend, goalCheckSidecarUnavailableReason, sidecarConfigFromEnv } from './goal-sidecar-client.js'
import { goalCheckBackendFromEnv } from './goal-check-backend.js'
import { parseSidecarRequest } from './goal-sidecar-protocol.js'
import { handleGoalSidecarRequest, startGoalSidecarServer, worktreeExposeDir, type GoalSidecarServerOptions } from './goal-sidecar-server.js'

const TOKEN = 'a'.repeat(40)
const SHA = 'b'.repeat(64)

const def = (over: Partial<GoalCheckDefinition> = {}): GoalCheckDefinition => ({
  id: 'c1',
  argv: ['npx', 'vitest', 'run'],
  cwd: '<worktree>',
  env_allow: [],
  secrets: [],
  write_paths: [],
  network: false,
  timeout_s: 60,
  max_output_chars: 4000,
  protected_paths: [],
  approved_by: GOAL_CHECK_APPROVER,
  approved_at: '2026-11-20T00:00:00.000Z',
  definition_sha256: SHA,
  ...over,
})

const passResult = (over: Partial<GoalCheckRunResult> = {}): GoalCheckRunResult => ({
  status: 'pass',
  exitCode: 0,
  signal: null,
  timedOut: false,
  aborted: false,
  durationMs: 12,
  output: 'ok 3 tests',
  outputChars: 10,
  sandbox: 'bwrap',
  ...over,
})

const req = (over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, token: TOKEN, check_id: 'c1', expected_sha256: SHA, worktree: '/wt/t1', ...over })

describe('sidecar protocol', () => {
  it('accepts exactly id + sha + worktree + token', () => {
    const p = parseSidecarRequest(req(), TOKEN)
    expect(p.ok).toBe(true)
  })
  it('refuses extra keys (no command can be smuggled in)', () => {
    const p = parseSidecarRequest(JSON.stringify({ ...JSON.parse(req()), argv: ['id'] }), TOKEN)
    expect(p).toEqual({ ok: false, error: expect.stringContaining('exactly the keys') })
  })
  it('refuses a wrong or short token, bad id, bad sha, bad worktree', () => {
    expect(parseSidecarRequest(req({ token: 'x'.repeat(40) }), TOKEN)).toMatchObject({ ok: false, error: 'unauthorised' })
    expect(parseSidecarRequest(req({ token: 'short' }), 'short')).toMatchObject({ ok: false, error: 'unauthorised' })
    expect(parseSidecarRequest(req({ check_id: '../etc' }), TOKEN)).toMatchObject({ ok: false, error: 'invalid check_id' })
    expect(parseSidecarRequest(req({ expected_sha256: 'nope' }), TOKEN)).toMatchObject({ ok: false, error: 'invalid expected_sha256' })
    expect(parseSidecarRequest(req({ worktree: 'a\0b' }), TOKEN)).toMatchObject({ ok: false, error: 'invalid worktree' })
    expect(parseSidecarRequest('not json', TOKEN)).toMatchObject({ ok: false })
  })
})

describe('sidecar request handling', () => {
  const runs: Array<{ def: GoalCheckDefinition; opts: RunGoalCheckOptions }> = []
  const base = (over: Partial<GoalSidecarServerOptions> = {}): GoalSidecarServerOptions => ({
    socketPath: '/run/goal-checks/goal-checks.sock',
    token: TOKEN,
    checksDir: '/etc/goal-checks',
    worktreesRoot: '/wt',
    load: (): ParseResult<GoalCheckDefinition> => ({ ok: true, value: def() }),
    detect: async () => ({ sandbox: { kind: 'bwrap', isolatesNetwork: true, confinesWrites: true, wrap: (s) => ({ file: 'bwrap', args: s.argv }) }, notes: [] }),
    validateWorktree: (wt) => ({ ok: true, value: wt }),
    realpath: (p) => p,
    run: async (d, o) => {
      runs.push({ def: d, opts: o })
      return passResult()
    },
    ...over,
  })
  beforeEach(() => {
    runs.length = 0
  })
  const r = (worktree: string | null = '/wt/t1') => ({ v: 1 as const, token: TOKEN, check_id: 'c1', expected_sha256: SHA, worktree })

  it('resolves <worktree> to the task worktree and hides the approval dir + socket dir', async () => {
    const res = await handleGoalSidecarRequest(r(), base())
    expect(res.status).toBe('pass')
    expect(runs[0].def.cwd).toBe('/wt/t1')
    expect(runs[0].opts.hidePaths).toEqual(expect.arrayContaining(['/data', '/etc/axiom', '/etc/goal-checks', '/run/goal-checks']))
    // S6: the whole worktree area is masked, only the task's own worktree is exposed
    expect(runs[0].opts.masks).toEqual([{ path: '/wt', expose: ['/wt/t1'] }])
  })
  it('S6 expose dir without goal_worktree is the top-level dir of the cwd', () => {
    expect(worktreeExposeDir(null, '/wt/fixed/pkg', '/wt')).toBe('/wt/fixed')
    expect(worktreeExposeDir('/wt/t1', '/wt/t1/sub', '/wt')).toBe('/wt/t1')
  })
  it('sha mismatch ⇒ integrity violation, nothing runs', async () => {
    const res = await handleGoalSidecarRequest({ ...r(), expected_sha256: 'c'.repeat(64) }, base())
    expect(res.integrityViolation).toMatch(/sha256 mismatch/)
    expect(runs).toHaveLength(0)
  })
  it('unknown definition, network check, bad worktree, cwd outside worktree ⇒ refused', async () => {
    expect((await handleGoalSidecarRequest(r(), base({ load: () => ({ ok: false, error: 'no such check' }) }))).reason).toBe('no such check')
    expect((await handleGoalSidecarRequest(r(), base({ load: () => ({ ok: true, value: def({ network: true }) }) }))).reason).toMatch(/needs network/)
    expect(
      (await handleGoalSidecarRequest(r('/etc'), base({ validateWorktree: () => ({ ok: false, error: 'outside area' }) }))).reason,
    ).toBe('outside area')
    expect((await handleGoalSidecarRequest(r(), base({ load: () => ({ ok: true, value: def({ cwd: '/etc' }) }) }))).reason).toMatch(/not inside the task worktree/)
    expect((await handleGoalSidecarRequest(r(null), base())).reason).toMatch(/needs a task worktree/)
    expect(runs).toHaveLength(0)
  })
  it('a symlinked subdirectory in the worktree is refused as cwd', async () => {
    const res = await handleGoalSidecarRequest(
      r(),
      base({ load: () => ({ ok: true, value: def({ cwd: '<worktree>/pkg' }) }), realpath: (p) => (p === '/wt/t1/pkg' ? '/etc' : p) }),
    )
    expect(res.reason).toMatch(/contains a symlink/)
    expect(runs).toHaveLength(0)
  })
  it('a fixed cwd must lie inside the worktree area', async () => {
    const res = await handleGoalSidecarRequest(r(), base({ load: () => ({ ok: true, value: def({ cwd: '/wt/t1/pkg' }) }) }))
    expect(res.status).toBe('pass')
    expect(runs[0].def.cwd).toBe('/wt/t1/pkg')
  })
})

describe('sidecar over a real Unix socket', () => {
  let dir: string
  let server: net.Server | null = null
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-sidecar-'))
  })
  afterEach(async () => {
    if (server) await new Promise((res) => server!.close(() => res(null)))
    server = null
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const start = async (over: Partial<GoalSidecarServerOptions> = {}) => {
    const socketPath = path.join(dir, 's.sock')
    server = await startGoalSidecarServer({
      socketPath,
      token: TOKEN,
      worktreesRoot: '/wt',
      load: () => ({ ok: true, value: def() }),
      detect: async () => ({ sandbox: { kind: 'bwrap', isolatesNetwork: true, confinesWrites: true, wrap: (s) => ({ file: 'bwrap', args: s.argv }) }, notes: [] }),
      validateWorktree: (wt) => ({ ok: true, value: wt }),
      realpath: (p) => p,
      run: async () => passResult({ output: 'token=sk-live-123 ok' }),
      log: () => {},
      ...over,
    })
    return socketPath
  }
  const backend = (socketPath: string, token = TOKEN) =>
    createSidecarCheckBackend({ socketPath, token, redact: (t) => t.replace(/sk-live-\d+/g, '[REDACTED]'), timeoutMs: 5000 })

  it('green check round trip, output redacted on the app side', async () => {
    const sp = await start()
    const out = await backend(sp).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1' })
    expect(out).toMatchObject({ checkClass: 'green', output: 'token=[REDACTED] ok' })
  })
  it('red check ⇒ red; sha mismatch ⇒ integrity violation', async () => {
    const sp = await start({ run: async () => passResult({ status: 'fail', exitCode: 1, output: 'FAIL' }) })
    expect(await backend(sp).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1' })).toMatchObject({ checkClass: 'red' })
    const iv = await backend(sp).run({ checkId: 'c1', expectedSha256: 'c'.repeat(64), worktree: '/wt/t1' })
    expect(iv.integrityViolation).toMatch(/sha256 mismatch/)
  })
  it('wrong token ⇒ refused', async () => {
    const sp = await start()
    const out = await backend(sp, 'z'.repeat(40)).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1' })
    expect(out.refused).toBe('unauthorised')
  })
  it('sidecar not reachable ⇒ refused (fail closed)', async () => {
    const out = await backend(path.join(dir, 'missing.sock')).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1' })
    expect(out.checkClass).toBe('check_error')
    expect(out.refused).toMatch(/unreachable/)
  })
  it('missing token on the app side ⇒ refused without connecting', async () => {
    const out = await backend(path.join(dir, 'missing.sock'), '').run({ checkId: 'c1', expectedSha256: SHA, worktree: null })
    expect(out.refused).toMatch(/token/)
  })
  it('busy beyond maxConcurrent ⇒ refused', async () => {
    let release: () => void = () => {}
    const sp = await start({
      maxConcurrent: 1,
      run: () => new Promise((res) => (release = () => res(passResult()))),
    })
    const first = backend(sp).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1' })
    await new Promise((r) => setTimeout(r, 50))
    const second = await backend(sp).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1' })
    expect(second.refused).toMatch(/busy/)
    release()
    expect((await first).checkClass).toBe('green')
  })
  it('cancel closes the connection and aborts the check in the sidecar', async () => {
    let sawAbort = false
    const sp = await start({
      run: (_d, o) =>
        new Promise((res) => {
          o.signal?.addEventListener('abort', () => {
            sawAbort = true
            res(passResult({ status: 'check_error', aborted: true }))
          })
        }),
    })
    const ac = new AbortController()
    const p = backend(sp).run({ checkId: 'c1', expectedSha256: SHA, worktree: '/wt/t1', signal: ac.signal })
    await new Promise((r) => setTimeout(r, 50))
    ac.abort()
    const out = await p
    expect(out.checkClass).toBe('check_error')
    await new Promise((r) => setTimeout(r, 50))
    expect(sawAbort).toBe(true)
  })
  it('server refuses to start with a short token', async () => {
    await expect(startGoalSidecarServer({ socketPath: path.join(dir, 'x.sock'), token: 'short' })).rejects.toThrow(/token/)
  })
})

describe('sidecar config from the app environment', () => {
  it('none without socket; token from file', () => {
    expect(sidecarConfigFromEnv({})).toBeNull()
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-tok-'))
    fs.writeFileSync(path.join(d, 't'), TOKEN + '\n')
    expect(sidecarConfigFromEnv({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: '/s.sock', AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: path.join(d, 't') })).toEqual({
      socketPath: '/s.sock',
      token: TOKEN,
    })
    fs.rmSync(d, { recursive: true, force: true })
  })
})

// S16: the sidecar is opt-in (compose profile "goal"). A host without the goal
// setup gets /dev/null as token file, an empty socket volume and no sidecar.
describe('host without goal setup (compose profile off)', () => {
  const SOCK = '/run/goal-checks/sidecar.sock'
  let d: string
  beforeEach(() => {
    d = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-nosetup-'))
  })
  afterEach(() => fs.rmSync(d, { recursive: true, force: true }))

  it('token file /dev/null, missing or a directory: empty token, no throw', () => {
    const env = (file: string) => ({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: SOCK, AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: file })
    expect(sidecarConfigFromEnv(env('/dev/null'))).toEqual({ socketPath: SOCK, token: '' })
    expect(sidecarConfigFromEnv(env(path.join(d, 'missing.token')))).toEqual({ socketPath: SOCK, token: '' })
    // what Docker short syntax would have created for a missing source file
    fs.mkdirSync(path.join(d, 'goal-check.token'))
    expect(sidecarConfigFromEnv(env(path.join(d, 'goal-check.token')))).toEqual({ socketPath: SOCK, token: '' })
  })

  it('the production backend refuses (fail closed) without token or without socket and never runs locally', async () => {
    const req = { checkId: 'c1', expectedSha256: SHA, worktree: '/workspace/goal-worktrees/t1' }
    const noToken = goalCheckBackendFromEnv({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: SOCK, AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: '/dev/null' })
    expect(noToken.kind).toBe('sidecar')
    expect(await noToken.run(req)).toMatchObject({ checkClass: 'check_error', refused: expect.stringContaining('token missing') })

    const tokenFile = path.join(d, 't')
    fs.writeFileSync(tokenFile, TOKEN)
    const noSocket = goalCheckBackendFromEnv({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: path.join(d, 'absent.sock'), AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: tokenFile })
    expect(noSocket.kind).toBe('sidecar')
    expect(await noSocket.run(req)).toMatchObject({ checkClass: 'check_error', refused: expect.stringContaining('unreachable') })
  })

  it('names the missing piece up front: token first, then socket; null once both exist', () => {
    const tokenFile = path.join(d, 't')
    fs.writeFileSync(tokenFile, TOKEN)
    const sock = path.join(d, 'sidecar.sock')
    expect(goalCheckSidecarUnavailableReason({}, () => false)).toBeNull()
    expect(
      goalCheckSidecarUnavailableReason({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: sock, AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: '/dev/null' }, () => true),
    ).toMatch(/goal checks are off.*token.*--profile goal/)
    expect(
      goalCheckSidecarUnavailableReason({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: sock, AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: tokenFile }),
    ).toMatch(/goal checks are off.*not running.*--profile goal/)
    fs.writeFileSync(sock, '')
    expect(
      goalCheckSidecarUnavailableReason({ AXIOM_GOAL_CHECK_SIDECAR_SOCKET: sock, AXIOM_GOAL_CHECK_SIDECAR_TOKEN_FILE: tokenFile }),
    ).toBeNull()
  })
})
