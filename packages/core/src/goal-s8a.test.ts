/**
 * Goal mode S8a (§10): lease and outbox wired into TaskRunner. Two runner
 * instances on ONE database file: a live lease blocks the other runner's
 * restart recovery, an expired one is taken over; a goal result goes out
 * through its outbox entry exactly once, also after a crash.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDatabase } from './database.js'
import { TaskRunner } from './task-runner.js'
import { SessionManager } from './session-manager.js'
import { TaskEventBus } from './task-event-bus.js'
import { setHeuristicsOverrideForTests } from './heuristics.js'
import { advanceGoal, claimGoalOutbox, getGoal, initGoal, listGoalOutbox, listPendingGoalOutbox } from './goal-store.js'
import { setGoalCheckBackend, type GoalCheckBackend } from './goal-check-backend.js'

const mock = vi.hoisted(() => ({
  answers: [] as unknown[],
  prompts: [] as string[],
  systemPrompts: [] as string[],
  verdicts: [] as string[],
  usage: null as null | { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
  emit: null as null | ((ev: unknown) => void),
  gate: null as null | Promise<void>,
}))

vi.mock('@earendil-works/pi-agent-core', () => ({
  Agent: vi.fn().mockImplementation((opts: { initialState?: { systemPrompt?: string } }) => {
    const messages: unknown[] = []
    const subs: Array<(ev: unknown) => void> = []
    if (opts?.initialState?.systemPrompt) mock.systemPrompts.push(opts.initialState.systemPrompt)
    return {
      state: { messages },
      subscribe: (fn: (ev: unknown) => void) => { subs.push(fn); return () => {} },
      abort: vi.fn(),
      prompt: async (text: string) => {
        mock.prompts.push(text)
        if (mock.gate) await mock.gate
        let answer = mock.answers.shift() ?? 'STATUS: completed\nSUMMARY:\ndone'
        if (typeof answer === 'function') answer = (answer as () => string)()
        const u = mock.usage
        const msg = {
          role: 'assistant',
          content: [{ type: 'text', text: answer }],
          usage: { input: u?.input ?? 0, output: u?.output ?? 1, cacheRead: u?.cacheRead ?? 0, cacheWrite: u?.cacheWrite ?? 0, cost: { total: u?.cost ?? 0 } },
          stopReason: 'stop',
          provider: 'ollama',
          model: 'goal-model',
        }
        messages.push(msg)
        for (const s of subs) s({ type: 'message_end', message: msg })
      },
    }
  }),
}))

vi.mock('./pi-models.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>()
  return {
    ...orig,
    completeSimple: async () => ({
      role: 'assistant',
      content: [{ type: 'text', text: mock.verdicts.shift() ?? 'VERDICT: met\nREASON: ok' }],
      usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      stopReason: 'stop',
      provider: 'ollama',
      model: 'goal-model',
    }),
  }
})

const provider = {
  id: 'goal-local', name: 'GoalLocal', providerType: 'ollama', type: 'ollama', provider: 'ollama',
  baseUrl: 'http://127.0.0.1:11434', apiKey: '', enabledModels: ['goal-model'], models: [], status: 'connected', authMethod: 'api-key',
} as never

const wait = async (ms = 60): Promise<void> => { await new Promise((r) => setTimeout(r, ms)) }

type Db = ReturnType<typeof initDatabase>
const files: string[] = []
const runners: TaskRunner[] = []
const dbs: Db[] = []
let deliveries: Array<{ runner: string; taskId: string }>

const backend: GoalCheckBackend = {
  kind: 'test',
  run: async () => ({ checkClass: 'green', output: 'check green', durationMs: 1 }),
}

function openDb(file: string): Db {
  const db = initDatabase(file)
  dbs.push(db)
  return db
}

function makeRunner(db: Db, name: string, ttlMs = 60_000): TaskRunner {
  const runner = new TaskRunner({
    db,
    buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
    getApiKey: async () => '',
    getProviderById: () => provider,
    tools: [],
    sessionManager: new SessionManager({ db }),
    taskEventBus: new TaskEventBus(),
    onTaskComplete: (taskId: string) => { deliveries.push({ runner: name, taskId }) },
    onTaskPaused: () => {},
    goalLeaseOwner: `runner-${name}`,
    goalLeaseTtlMs: ttlMs,
  } as never)
  runners.push(runner)
  return runner
}

function createGoalTask(runner: TaskRunner, db: Db): string {
  const task = runner.getStore().create({
    name: 'goal', prompt: 'Make the tests pass', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model',
  })
  const now = Date.now()
  initGoal(db, task.id, {
    condition: 'all tests green',
    checkId: 'unit-tests',
    checkSha256: 'abc',
    maxRounds: 3,
    deadlineAt: new Date(now + 3_600_000),
    deadlineCapAt: new Date(now + 7_200_000),
    budgetUsd: 5,
  })
  return task.id
}

beforeEach(() => {
  setHeuristicsOverrideForTests({ delegation: { minBriefChars: 0 } })
  deliveries = []
  mock.answers = []; mock.prompts = []; mock.systemPrompts = []; mock.verdicts = []; mock.usage = null; mock.gate = null
  setGoalCheckBackend(backend)
})
afterEach(() => {
  for (const r of runners.splice(0)) r.dispose()
  for (const d of dbs.splice(0)) { try { d.close() } catch { /* closed */ } }
  for (const f of files.splice(0)) for (const ext of ['', '-wal', '-shm']) fs.rmSync(f + ext, { force: true })
  setHeuristicsOverrideForTests(null)
  setGoalCheckBackend(null)
})

function tmpDb(): string {
  const f = path.join(os.tmpdir(), `axiom-goal-s8a-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  files.push(f)
  return f
}

describe('S8a: goal lease in TaskRunner, two runners on one database', () => {
  it('runner A holds the lease while running; runner B neither fails nor resumes the goal; A delivers once', async () => {
    const file = tmpDb()
    const dbA = openDb(file)
    const dbB = openDb(file)
    const a = makeRunner(dbA, 'A')
    const b = makeRunner(dbB, 'B')
    const id = createGoalTask(a, dbA)
    let open!: () => void
    mock.gate = new Promise<void>((r) => { open = r })
    await a.startTask(a.getStore().getById(id)!, provider)
    await wait(20)
    expect(getGoal(dbB, id)!.leaseOwner).toBe('runner-A')

    const res = await b.recoverTasks(() => provider, provider)
    expect(res).toEqual({ resumed: 0, failed: 0 })
    expect(b.getStore().list({}).map((t) => t.id)).toEqual([id]) // no "(resumed)" copy
    expect(b.getStore().getById(id)!.status).toBe('running')

    mock.verdicts = ['VERDICT: met\nREASON: ok']
    open()
    await wait(120)
    expect(getGoal(dbA, id)!.state).toBe('met')
    expect(a.getStore().getById(id)!.status).toBe('completed')
    expect(getGoal(dbA, id)!.leaseOwner).toBeNull() // released at the end of the run
    expect(deliveries).toEqual([{ runner: 'A', taskId: id }])
    expect(listPendingGoalOutbox(dbA, id)).toHaveLength(0)
    // Further drains on either runner deliver nothing again.
    expect(b.deliverPendingGoalResults()).toBe(0)
    expect(a.deliverPendingGoalResults()).toBe(0)
    expect(deliveries).toHaveLength(1)
  })

  it('a second runner cannot start the same goal while the lease is live', async () => {
    const file = tmpDb()
    const dbA = openDb(file)
    const dbB = openDb(file)
    const a = makeRunner(dbA, 'A')
    const b = makeRunner(dbB, 'B')
    const id = createGoalTask(a, dbA)
    mock.gate = new Promise<void>(() => {}) // A never finishes its round
    await a.startTask(a.getStore().getById(id)!, provider)
    await wait(20)
    await expect(b.startTask(b.getStore().getById(id)!, provider)).rejects.toThrow(/goal lease/)
    expect(mock.prompts).toHaveLength(1)
    expect(getGoal(dbB, id)!.leaseOwner).toBe('runner-A')
    expect(b.getStore().getById(id)!.status).toBe('running') // B must not fail A's row
  })

  it('runner A renews its lease while it runs (short TTL), so B still cannot take over', async () => {
    const file = tmpDb()
    const dbA = openDb(file)
    const dbB = openDb(file)
    const a = makeRunner(dbA, 'A', 300)
    const b = makeRunner(dbB, 'B', 300)
    const id = createGoalTask(a, dbA)
    mock.gate = new Promise<void>(() => {})
    await a.startTask(a.getStore().getById(id)!, provider)
    await wait(700) // > 2 TTLs: only the renewal keeps the lease alive
    expect(getGoal(dbB, id)!.leaseOwner).toBe('runner-A')
    expect(new Date(getGoal(dbB, id)!.leaseUntil!).getTime()).toBeGreaterThan(Date.now())
    expect(await b.recoverTasks(() => provider, provider)).toEqual({ resumed: 0, failed: 0 })
  })

  it('crashed runner A (lease expired): runner B takes the goal over and ends it met, one delivery', async () => {
    const file = tmpDb()
    const dbA = openDb(file)
    const a = makeRunner(dbA, 'A', 200)
    const id = createGoalTask(a, dbA)
    mock.gate = new Promise<void>(() => {})
    await a.startTask(a.getStore().getById(id)!, provider)
    await wait(20)
    // "Crash": A stops renewing (its timers die with it), the row stays running.
    a.dispose = () => {}
    clearInterval((a as unknown as { goalLeaseTimer: ReturnType<typeof setInterval> }).goalLeaseTimer)
    ;(a as unknown as { runningTasks: Map<string, unknown> }).runningTasks.clear()
    await wait(260)
    mock.gate = null
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const dbB = openDb(file)
    const b = makeRunner(dbB, 'B')
    const res = await b.recoverTasks(() => provider, provider)
    await wait(150)
    expect(res.resumed).toBe(1)
    const copy = b.getStore().list({}).find((t) => t.id !== id)!
    expect(getGoal(dbB, copy.id)!.state).toBe('met')
    expect(getGoal(dbB, id)!.state).toBe('error')
    // Old row: its pointer entry is retired silently; the copy's result goes out once.
    expect(listPendingGoalOutbox(dbB)).toHaveLength(0)
    expect(deliveries).toEqual([{ runner: 'B', taskId: copy.id }])
  })
})

describe('S8a: goal outbox delivery exactly once after a crash', () => {
  it('crash between goal `met` and the row update: restart closes the row and delivers once; a second runner delivers nothing', async () => {
    const file = tmpDb()
    const db1 = openDb(file)
    const r1 = makeRunner(db1, 'A')
    const id = createGoalTask(r1, db1)
    r1.getStore().update(id, { status: 'running', startedAt: '2026-01-01 00:00:00' })
    let v = getGoal(db1, id)!.version
    advanceGoal(db1, id, v, { type: 'round_completed', hasCheck: false })
    v = getGoal(db1, id)!.version
    expect(advanceGoal(db1, id, v, { type: 'verdict', verdict: 'met' })).toMatchObject({ ok: true, to: 'met' })
    r1.dispose(); db1.close() // crash: outbox entry written, nothing delivered

    const dbB = openDb(file)
    const dbC = openDb(file)
    const b = makeRunner(dbB, 'B')
    const c = makeRunner(dbC, 'C')
    const [rb, rc] = await Promise.all([b.recoverTasks(() => provider, provider), c.recoverTasks(() => provider, provider)])
    await wait(50)
    expect(rb.resumed + rc.resumed).toBe(0) // no "(resumed)" copy of a finished goal
    expect(b.getStore().list({})).toHaveLength(1)
    expect(b.getStore().getById(id)!.status).toBe('completed')
    expect(deliveries.map((d) => d.taskId)).toEqual([id])
    expect(listGoalOutbox(dbB, id).every((e) => e.deliveredAt)).toBe(true)
  })

  it('deliverer crashed after its claim: the claim expires and the entry is delivered once', async () => {
    const file = tmpDb()
    const db = openDb(file)
    const r = makeRunner(db, 'A')
    const id = createGoalTask(r, db)
    const v = getGoal(db, id)!.version
    advanceGoal(db, id, v, { type: 'terminate', state: 'error', reason: 'boom' })
    r.getStore().update(id, { status: 'failed', completedAt: '2026-01-01 00:00:00' })
    const entry = listPendingGoalOutbox(db, id)[0]!
    const t0 = new Date()
    expect(claimGoalOutbox(db, id, entry.goalVersion, t0, 'dead-runner', 100)).toBe(true)
    expect(r.deliverPendingGoalResults()).toBe(0) // live foreign claim: hands off
    await wait(150)
    expect(r.deliverPendingGoalResults()).toBe(1)
    expect(r.deliverPendingGoalResults()).toBe(0)
    expect(deliveries).toEqual([{ runner: 'A', taskId: id }])
  })

  it('a failing channel releases the claim; the next tick delivers exactly once', async () => {
    const file = tmpDb()
    const db = openDb(file)
    let fail = true
    const r = new TaskRunner({
      db,
      buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
      getApiKey: async () => '',
      getProviderById: () => provider,
      tools: [],
      sessionManager: new SessionManager({ db }),
      taskEventBus: new TaskEventBus(),
      onTaskComplete: (taskId: string) => { if (fail) throw new Error('channel down'); deliveries.push({ runner: 'A', taskId }) },
      goalLeaseOwner: 'runner-A',
    } as never)
    runners.push(r)
    const id = createGoalTask(r, db)
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    await r.startTask(r.getStore().getById(id)!, provider)
    await wait(120)
    expect(r.getStore().getById(id)!.status).toBe('completed')
    expect(listPendingGoalOutbox(db, id)).toHaveLength(1)
    fail = false
    expect(r.deliverPendingGoalResults()).toBe(1)
    expect(r.deliverPendingGoalResults()).toBe(0)
    expect(deliveries).toEqual([{ runner: 'A', taskId: id }])
  })

  it('M4: a crash after the channel call but before `delivered` replays with the SAME key (target dedupes)', async () => {
    const file = tmpDb()
    const db = openDb(file)
    const keys: string[] = []
    let crash = true
    const r = new TaskRunner({
      db,
      buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
      getApiKey: async () => '',
      getProviderById: () => provider,
      tools: [],
      sessionManager: new SessionManager({ db }),
      taskEventBus: new TaskEventBus(),
      onTaskComplete: (_taskId: string, _inj: string, _agent: string | null, delivery?: { key: string }) => {
        keys.push(delivery?.key ?? 'NO-KEY')
        // The channel accepted the message, then the process "dies" before the mark.
        if (crash) throw new Error('crash after channel accept')
      },
      goalLeaseOwner: 'runner-A',
    } as never)
    runners.push(r)
    const id = createGoalTask(r, db)
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    await r.startTask(r.getStore().getById(id)!, provider)
    await wait(120)
    crash = false
    expect(r.deliverPendingGoalResults()).toBe(1)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(/^goal-outbox:/)
    expect(keys[1]).toBe(keys[0])
  })

  it('R1: an async channel (parent resume) is acknowledged only after it settled; a crash before keeps the entry pending, a rejection releases the claim', async () => {
    const file = tmpDb()
    const db = openDb(file)
    const keys: string[] = []
    let settle: (() => void) | null = null
    let mode: 'hang' | 'reject' | 'ok' = 'hang'
    const make = (dbX: typeof db, owner: string) => new TaskRunner({
      db: dbX,
      buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
      getApiKey: async () => '',
      getProviderById: () => provider,
      tools: [],
      sessionManager: new SessionManager({ db }),
      taskEventBus: new TaskEventBus(),
      // Like the backend: routeTaskOutcome awaits the parent resume.
      onTaskComplete: (_taskId: string, _inj: string, _agent: string | null, delivery?: { key: string }) => {
        keys.push(delivery?.key ?? 'NO-KEY')
        if (mode === 'hang') return new Promise<void>((res) => { settle = res })
        if (mode === 'reject') return Promise.reject(new Error('parent resume failed'))
        return Promise.resolve()
      },
      goalLeaseOwner: owner,
    } as never)
    const r = make(db, 'runner-A')
    runners.push(r)
    const id = createGoalTask(r, db)
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    await r.startTask(r.getStore().getById(id)!, provider)
    await wait(120)
    expect(r.getStore().getById(id)!.status).toBe('completed')
    expect(keys).toHaveLength(1)
    // The resume is still in flight: the "process dies" now. The entry must still be pending.
    expect(listPendingGoalOutbox(db, id)).toHaveLength(1)
    // Restart: a second runner instance (process B) after the dead claim expired replays it.
    const b = make(openDb(file), 'runner-B')
    runners.push(b)
    const entry = listPendingGoalOutbox(db, id)[0]!
    db.prepare('UPDATE goal_outbox SET claimed_until = ? WHERE task_id = ? AND goal_version = ?')
      .run(new Date(Date.now() - 1000).toISOString(), id, entry.goalVersion)
    mode = 'reject'
    b.deliverPendingGoalResults()
    await b.settleGoalDeliveries()
    expect(keys).toHaveLength(2)
    expect(listPendingGoalOutbox(db, id)).toHaveLength(1) // rejection: not acknowledged
    expect((db.prepare("SELECT claimed_by FROM goal_outbox WHERE task_id = ? AND kind = 'result'").get(id) as { claimed_by: string | null }).claimed_by).toBeNull() // claim released
    mode = 'ok'
    b.deliverPendingGoalResults()
    await b.settleGoalDeliveries()
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1) // the same key every time: the channel dedupes
    expect(listPendingGoalOutbox(db, id)).toHaveLength(0)
    ;(settle as null | (() => void))?.()
  })

  it('Review3 B2: the same runner never starts a second delivery of an entry whose async delivery is still open (lease tick / restart retry); a live slow delivery keeps its claim past the TTL', async () => {
    const file = tmpDb()
    const db = openDb(file)
    const keys: string[] = []
    let settle: (() => void) | null = null
    const make = (dbX: typeof db, owner: string) => new TaskRunner({
      db: dbX,
      buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
      getApiKey: async () => '',
      getProviderById: () => provider,
      tools: [],
      sessionManager: new SessionManager({ db }),
      taskEventBus: new TaskEventBus(),
      onTaskComplete: (_taskId: string, _inj: string, _agent: string | null, delivery?: { key: string }) => {
        keys.push(delivery?.key ?? 'NO-KEY')
        return new Promise<void>((res) => { settle = res })
      },
      goalLeaseOwner: owner,
      goalLeaseTtlMs: 600,
    } as never)
    const a = make(db, 'runner-A')
    runners.push(a)
    const id = createGoalTask(a, db)
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    await a.startTask(a.getStore().getById(id)!, provider)
    await wait(120)
    expect(keys).toHaveLength(1)
    // Lease-tick retry and restart-style retry of the same runner while the
    // first (async) delivery is still open: no second start.
    a.deliverPendingGoalResults()
    await a.recoverTasks(() => provider, provider)
    await wait(450) // > one lease tick (TTL/3)
    expect(keys).toHaveLength(1)
    // Same owner id at the store level: a live claim is not re-entered either.
    const entry = listPendingGoalOutbox(db, id)[0]!
    expect(claimGoalOutbox(db, id, entry.goalVersion, new Date(), 'runner-A')).toBe(false)
    // The open delivery renews its claim on the lease tick: a second
    // instance cannot take it over once the original TTL has passed.
    const b = make(openDb(file), 'runner-B')
    runners.push(b)
    db.prepare("UPDATE goal_outbox SET claimed_until = ? WHERE task_id = ? AND kind = 'result'").run(new Date(Date.now() - 1000).toISOString(), id)
    await wait(300) // one lease tick of runner A renews the claim
    const until = (db.prepare("SELECT claimed_until FROM goal_outbox WHERE task_id = ? AND kind = 'result'").get(id) as { claimed_until: string }).claimed_until
    expect(Date.parse(until)).toBeGreaterThan(Date.now() + 30_000)
    expect(claimGoalOutbox(db, id, entry.goalVersion, new Date(), 'runner-B')).toBe(false)
    expect(keys).toHaveLength(1)
    ;(settle as null | (() => void))?.()
    await a.settleGoalDeliveries()
    expect(listPendingGoalOutbox(db, id)).toHaveLength(0)
    expect(keys).toHaveLength(1)
  })

  it('Review4 M1: a delivery callback that never settles times out — claim released, no endless renewal, retry with backoff, escalation after the attempt limit; a late result of an old attempt never acknowledges', async () => {
    const file = tmpDb()
    const db = openDb(file)
    const keys: string[] = []
    const settles: Array<() => void> = []
    const errors: unknown[][] = []
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a) })
    const r = new TaskRunner({
      db,
      buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
      getApiKey: async () => '',
      getProviderById: () => provider,
      tools: [],
      sessionManager: new SessionManager({ db }),
      taskEventBus: new TaskEventBus(),
      onTaskComplete: (_taskId: string, _inj: string, _agent: string | null, delivery?: { key: string }) => {
        keys.push(delivery?.key ?? 'NO-KEY')
        return new Promise<void>((res) => { settles.push(res) }) // never settles on its own
      },
      goalLeaseOwner: 'runner-A',
      goalLeaseTtlMs: 300, // lease tick every 100 ms
      goalDeliveryTimeoutMs: 150,
      goalDeliveryBackoffMs: 100,
      goalDeliveryMaxAttempts: 3,
    } as never)
    runners.push(r)
    const id = createGoalTask(r, db)
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    await r.startTask(r.getStore().getById(id)!, provider)
    await wait(60)
    expect(keys).toHaveLength(1)
    // The hanging attempt is bounded: settle resolves, the claim is released.
    const settled = await Promise.race([r.settleGoalDeliveries().then(() => true), wait(1000).then(() => false)])
    expect(settled).toBe(true)
    const row = () => db.prepare("SELECT claimed_by, claimed_until, delivered_at, delivery_attempts, escalated_at, last_error FROM goal_outbox WHERE task_id = ? AND kind = 'result'").get(id) as {
      claimed_by: string | null; claimed_until: string | null; delivered_at: string | null; delivery_attempts: number; escalated_at: string | null; last_error: string | null
    }
    expect(row().delivery_attempts).toBeGreaterThanOrEqual(1)
    expect(row().last_error).toMatch(/timed out/)
    // A late result of the timed-out first attempt must not acknowledge.
    settles[0]!()
    await wait(10)
    expect(row().delivered_at).toBeNull()
    // Retries continue with backoff until the attempt limit, then escalate visibly and stop.
    for (let i = 0; i < 40 && !row().escalated_at; i++) await wait(50)
    expect(row().escalated_at).not.toBeNull()
    expect(row().delivery_attempts).toBe(3)
    expect(row().claimed_by).toBeNull()
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1) // same dedupe key on every attempt
    await wait(400)
    expect(keys).toHaveLength(3) // escalated: no further automatic attempts
    expect(r.deliverPendingGoalResults()).toBe(0)
    expect(errors.some((a) => String(a[0]).includes('escalated'))).toBe(true)
    for (const s of settles) s()
    await wait(10)
    expect(row().delivered_at).toBeNull() // late settles of old attempts never acknowledge
    errSpy.mockRestore()
  })
})
