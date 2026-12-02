import { describe, it, expect, afterEach } from 'vitest'
import {
  createLocalCheckBackend,
  checkRunToOutcome,
  getGoalCheckBackend,
  setGoalCheckBackend,
  refusingCheckBackend,
  type GoalCheckBackend,
} from './goal-check-backend.js'
import { GOAL_CHECK_APPROVER, type GoalCheckDefinition } from './goal-checks.js'
import type { GoalCheckRunResult } from './goal-check-runner.js'

const def = (over: Partial<GoalCheckDefinition> = {}): GoalCheckDefinition => ({
  id: 'c1',
  argv: ['true'],
  cwd: '/wt',
  timeout_s: 10,
  network: false,
  write_paths: [],
  env_allow: [],
  secrets: [],
  max_output_chars: 4000,
  protected_paths: [],
  approved_by: GOAL_CHECK_APPROVER,
  approved_at: '2026-11-20T00:00:00Z',
  definition_sha256: 'sha-a',
  ...over,
} as GoalCheckDefinition)

const result = (over: Partial<GoalCheckRunResult>): GoalCheckRunResult => ({
  status: 'pass', exitCode: 0, signal: null, timedOut: false, aborted: false, durationMs: 5,
  output: 'ok', outputChars: 2, sandbox: 'bwrap', ...over,
})

describe('goal check backend', () => {
  afterEach(() => setGoalCheckBackend(null))

  it('maps runner statuses to check classes', () => {
    expect(checkRunToOutcome(result({ status: 'pass' })).checkClass).toBe('green')
    expect(checkRunToOutcome(result({ status: 'fail' })).checkClass).toBe('red')
    expect(checkRunToOutcome(result({ status: 'check_error' })).checkClass).toBe('check_error')
    const r = checkRunToOutcome(result({ status: 'refused', reason: 'no sandbox' }))
    expect(r.refused).toBe('no sandbox')
  })

  it('refuses a missing definition (fail closed)', async () => {
    const b = createLocalCheckBackend({ load: () => ({ ok: false, error: 'not found' }) })
    const out = await b.run({ checkId: 'c1', expectedSha256: 'sha-a', worktree: null })
    expect(out.refused).toBe('not found')
  })

  it('reports a changed sha256 as integrity violation and never runs it', async () => {
    let ran = false
    const b = createLocalCheckBackend({
      load: () => ({ ok: true, value: def({ definition_sha256: 'sha-b' }) }),
      detect: async () => ({ sandbox: null, notes: [] }),
      run: async () => { ran = true; return result({}) },
    })
    const out = await b.run({ checkId: 'c1', expectedSha256: 'sha-a', worktree: null })
    expect(out.integrityViolation).toMatch(/sha256/)
    expect(ran).toBe(false)
    const noPin = await b.run({ checkId: 'c1', expectedSha256: null, worktree: null })
    expect(noPin.integrityViolation).toBeTruthy()
  })

  it('refuses when the check cwd is not the task worktree', async () => {
    const b = createLocalCheckBackend({
      load: () => ({ ok: true, value: def() }),
      detect: async () => ({ sandbox: null, notes: [] }),
      run: async () => result({}),
    })
    const out = await b.run({ checkId: 'c1', expectedSha256: 'sha-a', worktree: '/other' })
    expect(out.refused).toMatch(/worktree/)
  })

  it('passes the sandbox through and appends detection notes on refusal', async () => {
    const b = createLocalCheckBackend({
      load: () => ({ ok: true, value: def() }),
      detect: async () => ({ sandbox: null, notes: ['bwrap unavailable: x'] }),
      run: async (_d, opts) => result({ status: opts.sandbox ? 'pass' : 'refused', reason: 'no sandbox' }),
    })
    const out = await b.run({ checkId: 'c1', expectedSha256: 'sha-a', worktree: '/wt' })
    expect(out.refused).toContain('bwrap unavailable')
  })

  it('a backend can be swapped (S3b sidecar) without touching callers', async () => {
    const seen: string[] = []
    const sidecar: GoalCheckBackend = {
      kind: 'sidecar-test',
      async run(req) { seen.push(`${req.checkId}@${req.worktree}`); return { checkClass: 'green', output: '', durationMs: 1 } },
    }
    setGoalCheckBackend(sidecar)
    expect(getGoalCheckBackend().kind).toBe('sidecar-test')
    await getGoalCheckBackend().run({ checkId: 'c1', expectedSha256: 'x', worktree: '/wt' })
    expect(seen).toEqual(['c1@/wt'])
    expect((await refusingCheckBackend.run({ checkId: 'c1', expectedSha256: 'x', worktree: null })).refused).toBeTruthy()
    setGoalCheckBackend(null)
    expect(getGoalCheckBackend().kind).toBe('local')
  })
})
