/**
 * Reviewer tests of review round 4 (2026-11-22, delta review of 45334207),
 * adopted as regression tests: the three ordering tests and the legacy-queue
 * counter case are the reviewer's corrected versions, unchanged. A stopped
 * steer placeholder must release itself at once (never wait for its gate)
 * without letting a later turn of the same strand start before the turn it
 * queued behind has ended. The last describe block adds own cases.
 */
import { describe, it, expect, vi } from 'vitest'
import { initDatabase } from './database.js'
import { TurnRunner } from './turn-runner.js'
import { MessageQueue } from './message-queue.js'
import type { TurnAgentLike, TurnEvent } from './turn-runner.js'

const tick = () => new Promise<void>(r => setTimeout(r, 30))
const flush = async () => { await tick(); await tick() }
function setup(locked = false) {
  const db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash) VALUES (7, ?, ?)').run('review4', 'x')
  const releases = new Map<string, () => void>()
  const calls: string[] = []
  const events: TurnEvent[] = []
  const gate = new Promise<boolean>(() => {}) // real stop regression: never settled
  const queue = new MessageQueue()
  const produce = async function* (text: string) {
    calls.push('start:' + text)
    await new Promise<void>(resolve => { releases.set(text, resolve) }) // deliberately ignores abort
    calls.push('end:' + text)
    yield { type: 'text' as const, text: 'ok' }
    yield { type: 'done' as const }
  }
  const agent: TurnAgentLike = {
    sendMessage: async function* (_u, text) {
      if (locked) {
        const chunks = await queue.enqueue('user_message', '7', text, 'web', () => produce(text), { agentId: 'main', sessionId: 'A' })
        yield* chunks
      } else yield* produce(text)
    },
    offerSteer: vi.fn(() => ({ accepted: true as const, settled: gate })),
    abort: vi.fn(),
  }
  const runner = new TurnRunner({ db, getAgent: () => agent })
  runner.subscribe(7, e => events.push(e))
  const start = (sessionId: string, text: string, explicit = true) => runner.startTurn({ userId: 7, sessionId, ...(explicit ? { explicitSessionId: sessionId } : {}), text })
  const submit = (sessionId: string, text: string, explicit = true) => runner.submitUserMessage({ userId: 7, sessionId, ...(explicit ? { explicitSessionId: sessionId } : {}), text })
  return { runner, calls, events, releases, start, submit, agent }
}

describe('review4: stopped placeholders must preserve predecessor ordering', () => {
  it('strand: new A2 must wait for aborted-but-unfinished A1 after P was stopped', async () => {
    const s = setup()
    const a1 = s.start('A', 'A1')
    await flush()
    expect(s.calls).toContain('start:A1')
    expect(s.submit('A', 'P').mode).toBe('steered')
    s.runner.abortTurnInSession(7, 'A')
    await flush()
    const a2 = s.start('A', 'A2')
    await flush()
    console.log('STRAND', JSON.stringify({ calls: s.calls, events: s.events.map(e => `${e.type}:${e.turnId}`), a1: a1.turnId, a2: a2.turnId }))
    expect(s.events.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(false)
    expect(s.events.some(e => e.type === 'turn_end' && e.turnId === a1.turnId)).toBe(false)
    s.releases.get('A1')!()
    await flush()
    expect(s.events.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(true)
    s.releases.get('A2')!()
    await flush()
  })

  it('AgentCore-style MessageQueue serializes execution and TurnRunner turn_start/replay', async () => {
    const s = setup(true)
    const a1 = s.start('A', 'A1')
    await flush()
    expect(s.submit('A', 'P').mode).toBe('steered')
    s.runner.abortTurnInSession(7, 'A')
    await flush()
    const a2 = s.start('A', 'A2')
    await flush()
    const replay: TurnEvent[] = []
    s.runner.subscribe(7, e => replay.push(e))
    console.log('LOCK', JSON.stringify({ calls: s.calls, events: s.events.map(e => `${e.type}:${e.turnId}`), replay: replay.map(e => `${e.type}:${e.turnId}`), a1: a1.turnId, a2: a2.turnId }))
    expect(s.calls).toEqual(['start:A1']) // the queue still owns the strand
    expect(s.events.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(false)
    expect(replay.some(e => e.type === 'turn_start' && e.turnId === a1.turnId)).toBe(true)
    expect(replay.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(false) // replay picks oldest
    s.releases.get('A1')!()
    await flush()
    expect(s.calls).toContain('start:A2')
    expect(s.events.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(true)
    s.releases.get('A2')!()
    await flush()
  })

  it('legacy persona barrier: C2 may bypass the cancelled legacy persona barrier without delaying other strands', async () => {
    const s = setup()
    const a1 = s.start('A', 'A1')
    s.start('B', 'B1')
    await flush()
    expect(s.submit('B', 'P', false).mode).toBe('steered')
    s.runner.abortTurnInSession(7, 'B')
    await flush()
    const c2 = s.start('C', 'C2')
    await flush()
    console.log('BARRIER', JSON.stringify({ calls: s.calls, events: s.events.map(e => `${e.type}:${e.turnId}`), a1: a1.turnId, c2: c2.turnId }))
    expect(s.events.some(e => e.type === 'turn_start' && e.turnId === c2.turnId)).toBe(true)
    expect(s.events.some(e => e.type === 'turn_end' && e.turnId === a1.turnId)).toBe(false)
    for (const text of ['A1', 'B1', 'C2']) s.releases.get(text)?.()
    await flush()
  })
})

describe('review4: legacy predecessor / abort / strand routing', () => {
  it('legacy A1 has a persona-level AgentCore queue; explicit A2 still waits for its strand predecessor', async () => {
    const db = initDatabase(':memory:')
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (7, ?, ?)').run('review4', 'x')
    const queueByAgentKey = new Map<string, MessageQueue>()
    const releases = new Map<string, () => void>()
    const calls: string[] = []
    const events: TurnEvent[] = []
    const agent: TurnAgentLike = {
      sendMessage: async function* (_u, text, _source, _files, _agent, sessionId) {
        const key = sessionId ?? 'legacy-persona'
        let queue = queueByAgentKey.get(key)
        if (!queue) { queue = new MessageQueue(); queueByAgentKey.set(key, queue) }
        const chunks = await queue.enqueue('user_message', '7', text, 'web', async function* () {
          calls.push('start:' + text)
          await new Promise<void>(resolve => releases.set(text, resolve)) // ignores abort
          calls.push('end:' + text)
          yield { type: 'done' as const }
        }, { agentId: 'main', sessionId: sessionId ?? null })
        yield* chunks
      },
      offerSteer: vi.fn(() => ({ accepted: true as const, settled: new Promise<boolean>(() => {}) })),
      abort: vi.fn(),
    }
    const runner = new TurnRunner({ db, getAgent: () => agent })
    runner.subscribe(7, e => events.push(e))
    const start = (text: string, explicit = false) => runner.startTurn({ userId: 7, sessionId: 'A', ...(explicit ? { explicitSessionId: 'A' } : {}), text })
    const a1 = start('A1')
    await flush()
    expect(calls).toEqual(['start:A1'])
    expect(runner.submitUserMessage({ userId: 7, sessionId: 'A', text: 'P' }).mode).toBe('steered')
    runner.abortTurnInSession(7, 'A')
    await flush()
    const a2 = start('A2', true)
    await flush()
    console.log('LEGACY-QUEUE', JSON.stringify({ calls, events: events.map(e => `${e.type}:${e.turnId}`), a1: a1.turnId, a2: a2.turnId }))
    expect(calls).toEqual(['start:A1'])
    expect(events.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(false)
    expect(events.some(e => e.type === 'turn_end' && e.turnId === a1.turnId)).toBe(false)
    releases.get('A1')!()
    await flush()
    expect(calls).toContain('start:A2')
    releases.get('A2')!()
    await flush()
  })
})

describe('review4: a stopped placeholder drops only itself from its chain', () => {
  it('a legacy successor in strand A waits for the legacy A1 after a stopped legacy placeholder', async () => {
    const s = setup()
    const a1 = s.start('A', 'A1', false) // legacy turn: persona-wide chain
    await flush()
    expect(s.calls).toEqual(['start:A1'])
    expect(s.submit('A', 'P', false).mode).toBe('steered')
    s.runner.abortTurnInSession(7, 'A')
    await flush()
    const a2 = s.start('A', 'A2', false)
    await flush()
    expect(s.calls).toEqual(['start:A1'])
    expect(s.events.some(e => e.type === 'turn_start' && e.turnId === a2.turnId)).toBe(false)
    s.releases.get('A1')!()
    await flush()
    expect(s.events.some(e => e.type === 'turn_end' && e.turnId === a1.turnId)).toBe(true)
    expect(s.calls).toEqual(['start:A1', 'end:A1', 'start:A2'])
    s.releases.get('A2')!()
    await flush()
    expect(s.calls).not.toContain('start:P')
  })

  it('the chains drain completely although the stopped steer gates never settle', async () => {
    const s = setup()
    s.start('A', 'A1')
    s.start('B', 'B1')
    await flush()
    expect(s.submit('A', 'P1', false).mode).toBe('steered')
    s.runner.abortTurnInSession(7, 'A')
    await flush()
    expect(s.submit('B', 'P2').mode).toBe('steered')
    s.runner.abortTurnInSession(7, 'B')
    await flush()
    s.start('A', 'A2')
    s.start('B', 'B2', false)
    await flush()
    expect(s.calls).toEqual(['start:A1', 'start:B1'])
    for (const text of ['A1', 'B1']) s.releases.get(text)!()
    await flush()
    s.releases.get('A2')!()
    await flush()
    s.releases.get('B2')!()
    await flush()
    const at = (c: string) => s.calls.indexOf(c)
    expect(s.calls).toHaveLength(8)
    expect(at('start:A2')).toBeGreaterThan(at('end:A1'))
    expect(at('start:B2')).toBeGreaterThan(Math.max(at('end:A2'), at('end:B1')))
    expect(s.runner.hasActiveTurn(7)).toBe(false)
    // No chain entry may stay behind for a gate that never settles.
    expect((s.runner as unknown as { queues: Map<string, Promise<void>> }).queues.size).toBe(0)
  })
})
