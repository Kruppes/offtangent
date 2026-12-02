import { describe, it, expect } from 'vitest'
import { createGoalCheckPool, GoalPoolAbortedError } from './goal-check-pool.js'
import { normalizeMaxConcurrentChecks, validateGoalDefaultsSettings } from './goal-params.js'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('goal check pool (§10 Slots, tasks.goal.maxConcurrentChecks)', () => {
  it('default 1: a second check waits until the first is done', async () => {
    const pool = createGoalCheckPool(() => undefined as unknown as number)
    const gate = deferred()
    const order: string[] = []
    const a = pool.run(async () => { order.push('a:start'); await gate.promise; order.push('a:end') })
    const b = pool.run(async () => { order.push('b:start') })
    await Promise.resolve()
    expect(pool.active).toBe(1)
    expect(pool.waiting).toBe(1)
    gate.resolve()
    await Promise.all([a, b])
    expect(order).toEqual(['a:start', 'a:end', 'b:start'])
    expect(pool.active).toBe(0)
  })

  it('limit is read live: raising it lets waiting jobs start', async () => {
    let limit = 1
    const pool = createGoalCheckPool(() => limit)
    const first = deferred()
    const rest = deferred()
    let running = 0
    let peak = 0
    const job = (gate: Promise<void>): Promise<void> => pool.run(async () => { running++; peak = Math.max(peak, running); await gate; running-- })
    const jobs = [job(first.promise), job(rest.promise), job(rest.promise)]
    await Promise.resolve()
    expect(pool.active).toBe(1)
    expect(pool.waiting).toBe(2)
    limit = 3
    // the finishing first job pumps the queue with the new limit: both waiters start together
    first.resolve()
    await jobs[0]
    await new Promise((r) => setTimeout(r, 0))
    expect(pool.active).toBe(2)
    expect(pool.waiting).toBe(0)
    expect(peak).toBe(2)
    rest.resolve()
    await Promise.all(jobs)
    expect(pool.active).toBe(0)
  })

  it('two parallel at limit 2, a failing job frees its slot', async () => {
    const pool = createGoalCheckPool(() => 2)
    const gate = deferred()
    const a = pool.run(async () => { await gate.promise })
    const b = pool.run(async () => { throw new Error('boom') })
    await expect(b).rejects.toThrow('boom')
    const c = pool.run(async () => 'c')
    expect(pool.active).toBe(2)
    gate.resolve()
    await a
    await expect(c).resolves.toBe('c')
    expect(pool.active).toBe(0)
  })

  it('cancel while waiting: the job never runs and the wait rejects', async () => {
    const pool = createGoalCheckPool(() => 1)
    const gate = deferred()
    const a = pool.run(async () => { await gate.promise })
    const ac = new AbortController()
    let ran = false
    const b = pool.run(async () => { ran = true }, ac.signal)
    ac.abort()
    await expect(b).rejects.toBeInstanceOf(GoalPoolAbortedError)
    expect(pool.waiting).toBe(0)
    gate.resolve()
    await a
    expect(ran).toBe(false)
    const pre = new AbortController()
    pre.abort()
    await expect(pool.run(async () => 1, pre.signal)).rejects.toBeInstanceOf(GoalPoolAbortedError)
  })

  it('a throwing or invalid limit falls back to 1, never unbounded', async () => {
    expect(normalizeMaxConcurrentChecks(0)).toBe(1)
    expect(normalizeMaxConcurrentChecks(9)).toBe(1)
    expect(normalizeMaxConcurrentChecks(2.5)).toBe(1)
    expect(normalizeMaxConcurrentChecks('4')).toBe(1)
    expect(normalizeMaxConcurrentChecks(4)).toBe(4)
    const pool = createGoalCheckPool(() => { throw new Error('settings unreadable') })
    const gate = deferred()
    const a = pool.run(async () => { await gate.promise })
    const b = pool.run(async () => undefined)
    await Promise.resolve()
    expect(pool.active).toBe(1)
    gate.resolve()
    await Promise.all([a, b])
  })

  it('save-time validation of tasks.goal.maxConcurrentChecks', () => {
    expect(validateGoalDefaultsSettings({ maxConcurrentChecks: 2 })).toBeNull()
    expect(validateGoalDefaultsSettings({ maxConcurrentChecks: null })).toBeNull()
    expect(validateGoalDefaultsSettings({ maxConcurrentChecks: 0 })).toMatch(/maxConcurrentChecks must be an integer 1–8/)
    expect(validateGoalDefaultsSettings({ maxConcurrentChecks: 9 })).toMatch(/1–8/)
    expect(validateGoalDefaultsSettings({ maxConcurrentChecks: 1.5 })).toMatch(/1–8/)
  })
})
