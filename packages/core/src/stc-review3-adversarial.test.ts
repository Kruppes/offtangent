/**
 * Reviewer tests of review round 3 (2026-11-22), adopted as regression tests.
 * The first one was red on e08cb5d1 (deploy condition 1).
 */
import { describe, it, expect, vi } from 'vitest'
import { TurnRunner } from './turn-runner.js'
import type { TurnAgentLike } from './turn-runner.js'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await tick() }
  throw new Error('timed out')
}
function fixture() {
  const started: string[] = []
  const release = new Map<string, () => void>()
  let settle!: (value: boolean) => void
  const pending = new Promise<boolean>(resolve => { settle = resolve })
  const agent: TurnAgentLike = {
    sendMessage: async function* (_user, text) {
      started.push(text)
      await new Promise<void>(resolve => release.set(text, resolve))
      yield { type: 'done' }
    },
    abort: vi.fn(),
    offerSteer: vi.fn(() => ({ accepted: true as const, settled: pending })),
  }
  const runner = new TurnRunner({ db: null, getAgent: () => agent })
  const start = (sessionId: string, text: string) => runner.startTurn({ userId: 7, sessionId, explicitSessionId: sessionId, text })
  return { runner, agent, started, release, settle, start }
}

describe('review3: stop x steer x persona barrier x reconnect', () => {
  it('abort of a legacy accepted steer whose agent never settles releases its persona barrier (review3 negative, now fixed)', async () => {
    const f = fixture()
    f.start('a', 'a1'); f.start('b', 'b1')
    await until(() => f.started.length === 2)
    expect(f.runner.submitUserMessage({ userId: 7, sessionId: 'a', text: 'legacy' }).mode).toBe('steered')
    f.runner.abortTurnInSession(7, 'a')
    f.release.get('a1')!()
    const offer = f.runner.offerSteerToLiveTurn({ agentUserId: '7', sessionId: 'b', text: 'b-steer' })
    expect(offer).toMatchObject({ accepted: false, reason: 'turn_queued' })
    f.release.get('b1')!()
    await until(() => !f.runner.hasActiveTurnInSession(7, 'b'))
    const c = f.runner.submitUserMessage({ userId: 7, sessionId: 'b', explicitSessionId: 'b', text: 'b-after-stop' })
    // On e08cb5d1 this was 'queued' behind the dead barrier (and never ran).
    // With the fix the stop already released the placeholder, so B may start
    // at once; the liveness check below is the point of this test.
    expect(['queued', 'started']).toContain(c.mode)
    // Expected post-stop liveness: abort must release the already cancelled placeholder,
    // even if the external agent did not settle its steer promise.
    for (let i = 0; i < 8; i++) await tick()
    const didRun = f.started.includes('b-after-stop')
    f.settle(false)
    await until(() => f.started.includes('b-after-stop'))
    f.release.get('b-after-stop')!()
    expect(didRun).toBe(true)
  })

  it('no_run on an aborted A does not lose the next A message', async () => {
    const f = fixture()
    f.start('a', 'a1')
    await until(() => f.started.includes('a1'))
    f.runner.abortTurnInSession(7, 'a')
    expect(f.runner.offerSteerToLiveTurn({ agentUserId: '7', sessionId: 'a', text: 'a-after-stop' })).toMatchObject({ accepted: false, reason: 'no_run' })
    const next = f.runner.submitUserMessage({ userId: 7, sessionId: 'a', explicitSessionId: 'a', text: 'a-after-stop' })
    expect(next.mode).toBe('queued')
    f.release.get('a1')!()
    await until(() => f.started.includes('a-after-stop'))
    f.release.get('a-after-stop')!()
    await until(() => !f.runner.hasActiveTurn(7))
  })

  it('a rejected steer after an A stop cannot take B past an earlier persona barrier, B replays on reconnect', async () => {
    const f = fixture()
    f.start('a', 'a1'); f.start('b', 'b1')
    await until(() => f.started.length === 2)
    f.runner.submitUserMessage({ userId: 7, sessionId: 'a', text: 'legacy' })
    const replay: string[] = []
    const unsub = f.runner.subscribe(7, e => replay.push(`${e.type}:${e.sessionId}`))
    expect(replay).toContain('turn_start:b')
    unsub()
    f.runner.abortTurnInSession(7, 'a')
    expect(f.runner.offerSteerToLiveTurn({ agentUserId: '7', sessionId: 'b', text: 'later' }))
      .toMatchObject({ accepted: false, reason: 'turn_queued' })
    f.settle(false)
    f.release.get('a1')!(); f.release.get('b1')!()
    await until(() => !f.runner.hasActiveTurn(7))
    expect(f.started).toEqual(['a1', 'b1'])
  })

  it('a delivered legacy steer removes its barrier even after A was stopped, B can steer while still running', async () => {
    const f = fixture()
    f.start('a', 'a1'); f.start('b', 'b1')
    await until(() => f.started.length === 2)
    expect(f.runner.submitUserMessage({ userId: 7, sessionId: 'a', text: 'legacy' }).mode).toBe('steered')
    f.runner.abortTurnInSession(7, 'a')
    f.settle(true)
    await tick()
    expect(f.runner.offerSteerToLiveTurn({ agentUserId: '7', sessionId: 'b', text: 'b-steer' }).accepted).toBe(true)
    f.release.get('a1')!(); f.release.get('b1')!()
    await until(() => !f.runner.hasActiveTurn(7))
    expect(f.started).toEqual(['a1', 'b1'])
  })
})

describe('review3 deploy condition 1: a stopped steer placeholder is released by the stop itself', () => {
  it('B runs a new turn while the stopped A still winds down and its steer never settles', async () => {
    const f = fixture()
    f.start('a', 'a1'); f.start('b', 'b1')
    await until(() => f.started.length === 2)
    expect(f.runner.submitUserMessage({ userId: 7, sessionId: 'a', text: 'legacy' }).mode).toBe('steered')
    f.runner.abortTurnInSession(7, 'a')
    // a1 is NOT released: the stopped run of A hangs (provider ignores the abort).
    f.release.get('b1')!()
    await until(() => !f.runner.hasActiveTurnInSession(7, 'b'))
    f.runner.submitUserMessage({ userId: 7, sessionId: 'b', explicitSessionId: 'b', text: 'b-after-stop' })
    await until(() => f.started.includes('b-after-stop'))
    f.release.get('b-after-stop')!()
    await until(() => !f.runner.hasActiveTurnInSession(7, 'b'))
    // The stopped steer falls back later: it was sent before the stop and stays stopped.
    f.settle(false)
    f.release.get('a1')!()
    await until(() => !f.runner.hasActiveTurn(7))
    expect(f.started).toEqual(['a1', 'b1', 'b-after-stop'])
  })

  it('without a stop the unsettled legacy placeholder still holds B back (barrier kept)', async () => {
    const f = fixture()
    f.start('a', 'a1'); f.start('b', 'b1')
    await until(() => f.started.length === 2)
    expect(f.runner.submitUserMessage({ userId: 7, sessionId: 'a', text: 'legacy' }).mode).toBe('steered')
    f.release.get('a1')!(); f.release.get('b1')!()
    await until(() => !f.runner.hasActiveTurnInSession(7, 'b'))
    expect(f.runner.submitUserMessage({ userId: 7, sessionId: 'b', explicitSessionId: 'b', text: 'b2' }).mode).toBe('queued')
    for (let i = 0; i < 8; i++) await tick()
    expect(f.started).toEqual(['a1', 'b1'])
    f.settle(false)
    await until(() => f.started.includes('legacy'))
    f.release.get('legacy')!()
    await until(() => f.started.includes('b2'))
    f.release.get('b2')!()
    await until(() => !f.runner.hasActiveTurn(7))
    expect(f.started).toEqual(['a1', 'b1', 'legacy', 'b2'])
  })
})
