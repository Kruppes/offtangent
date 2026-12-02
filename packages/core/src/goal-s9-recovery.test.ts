/**
 * Goal mode S9 (review gpt-6-sol M1/M2/M3/M5): restart recovery.
 * M1 a crash in checking/evaluating replays the check/evaluator of the same
 *    round from the stored final answer — no new agent round.
 * M2 an unknown external effect in the interrupted round pauses the goal
 *    (effect_uncertain) instead of starting a new agent on its own.
 * M3 a persisted effect_uncertain pause survives a restart; the answer resumes it.
 * M5 a cancelled goal ends the row `completed` (not failed); met+silent stays silent.
 */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { initDatabase } from './database.js'
import { TaskRunner } from './task-runner.js'
import { SessionManager } from './session-manager.js'
import { TaskEventBus } from './task-event-bus.js'
import { setHeuristicsOverrideForTests } from './heuristics.js'
import { advanceGoal, getGoal, initGoal } from './goal-store.js'
import { terminateGoal } from './goal-loop.js'
import { listGoalInflightCalls, noteGoalCallStarted } from './goal-effects.js'
import { setGoalCheckBackend, type GoalCheckBackend } from './goal-check-backend.js'

const mock = vi.hoisted(() => ({
  answers: [] as string[],
  prompts: [] as string[],
  verdicts: [] as string[],
  /** Optional hook: emits agent events (tool start/end) before the answer. */
  onPrompt: null as null | ((emit: (ev: unknown) => void) => void),
  /** Options the runner passed to the last Agent (beforeToolCall hook, review R2). */
  lastOpts: null as null | { beforeToolCall?: (ctx: unknown) => Promise<unknown> },
}))

vi.mock('@earendil-works/pi-agent-core', () => ({
  Agent: vi.fn().mockImplementation((opts: unknown) => {
    mock.lastOpts = opts as typeof mock.lastOpts
    const messages: unknown[] = []
    const subs: Array<(ev: unknown) => void> = []
    return {
      state: { messages },
      subscribe: (fn: (ev: unknown) => void) => { subs.push(fn); return () => {} },
      abort: vi.fn(),
      prompt: async (text: string) => {
        mock.prompts.push(text)
        mock.onPrompt?.((ev) => { for (const s of subs) s(ev) })
        const answer = mock.answers.shift() ?? 'STATUS: completed\nSUMMARY:\ndone'
        const msg = {
          role: 'assistant', content: [{ type: 'text', text: answer }],
          usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
          stopReason: 'stop', provider: 'ollama', model: 'goal-model',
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
      stopReason: 'stop', provider: 'ollama', model: 'goal-model',
    }),
  }
})

const provider = {
  id: 'goal-local', name: 'GoalLocal', providerType: 'ollama', type: 'ollama', provider: 'ollama',
  baseUrl: 'http://127.0.0.1:11434', apiKey: '', enabledModels: ['goal-model'], models: [], status: 'connected', authMethod: 'api-key',
} as never

const wait = async (ms = 80): Promise<void> => { await new Promise((r) => setTimeout(r, ms)) }

let db: ReturnType<typeof initDatabase>
let runner: TaskRunner
let delivered: string[]
let paused: string[]
let checkResults: Array<'green' | 'red'>
let checkCalls: number

const backend: GoalCheckBackend = {
  kind: 'test',
  run: async () => {
    checkCalls++
    const c = checkResults.shift() ?? 'green'
    return { checkClass: c, output: `check ${c}`, durationMs: 1 }
  },
}

function makeRunner(): TaskRunner {
  return new TaskRunner({
    db,
    buildModel: () => ({ id: 'goal-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never),
    getApiKey: async () => '',
    getProviderById: () => provider,
    tools: [],
    sessionManager: new SessionManager({ db }),
    taskEventBus: new TaskEventBus(),
    onTaskComplete: (_id: string, text: string) => delivered.push(text),
    onTaskPaused: (_id: string, text: string) => paused.push(text),
  } as never)
}

function runningGoalTask(opts: { checkId?: string | null; maxRounds?: number } = {}) {
  const task = runner.getStore().create({
    name: 'goal', prompt: 'Make the tests pass', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model',
  })
  const now = Date.now()
  initGoal(db, task.id, {
    condition: 'all tests green',
    checkId: opts.checkId === undefined ? 'unit-tests' : opts.checkId,
    checkSha256: opts.checkId === null ? null : 'abc',
    maxRounds: opts.maxRounds ?? 3,
    deadlineAt: new Date(now + 3_600_000),
    deadlineCapAt: new Date(now + 7_200_000),
    budgetUsd: 5,
  })
  runner.getStore().update(task.id, { status: 'running', startedAt: '2026-01-01 00:00:00', sessionId: `sess-${task.id}` })
  return task
}

function step(taskId: string, ev: Parameters<typeof advanceGoal>[3]): void {
  const res = advanceGoal(db, taskId, getGoal(db, taskId)!.version, ev)
  expect(res.ok).toBe(true)
}

beforeEach(() => {
  setHeuristicsOverrideForTests({ delegation: { minBriefChars: 0 } })
  db = initDatabase(':memory:')
  delivered = []; paused = []; checkResults = []; checkCalls = 0
  mock.answers = []; mock.prompts = []; mock.verdicts = []; mock.onPrompt = null
  setGoalCheckBackend(backend)
  runner = makeRunner()
})
afterEach(() => { runner.dispose(); db.close(); setHeuristicsOverrideForTests(null); setGoalCheckBackend(null) })

describe('M1: crash in checking/evaluating replays the same round', () => {
  it('checking: check + evaluator replayed from the stored final answer, no new agent, met', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'round_completed', hasCheck: true, finalAnswer: 'All 12 tests pass now.' })
    checkResults = ['green']
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const res = await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(res.resumed).toBe(0)
    expect(mock.prompts).toHaveLength(0)
    expect(checkCalls).toBe(1)
    expect(getGoal(db, task.id)!.state).toBe('met')
    expect(runner.getStore().list({}).length).toBe(1)
    expect(runner.getStore().getById(task.id)).toMatchObject({ status: 'completed', resultStatus: 'completed' })
    expect(delivered.join('\n')).toMatch(/All 12 tests pass now/)
  })

  it('evaluating: only the evaluator is replayed (no check, no agent)', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'round_completed', hasCheck: true, finalAnswer: 'done, see diff' })
    step(task.id, { type: 'check_finished', checkClass: 'green', outputRedacted: 'ok' })
    expect(getGoal(db, task.id)!.state).toBe('evaluating')
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const res = await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(res.resumed).toBe(0)
    expect(checkCalls).toBe(0)
    expect(mock.prompts).toHaveLength(0)
    expect(getGoal(db, task.id)!.state).toBe('met')
  })

  it('silent round stays silent after the replay (M5)', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'round_completed', hasCheck: true, resultSilent: true, finalAnswer: 'nothing to report' })
    checkResults = ['green']
    await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('met')
    expect(runner.getStore().getById(task.id)).toMatchObject({ status: 'completed', resultStatus: 'silent' })
  })

  it('red check on replay continues in a resumed copy (one new agent round), then met', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'round_completed', hasCheck: true, finalAnswer: 'first try' })
    checkResults = ['red', 'green']
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const res = await runner.recoverTasks(() => provider, provider)
    await wait(150)
    expect(res.resumed).toBe(1)
    expect(checkCalls).toBe(2)
    expect(mock.prompts).toHaveLength(1)
    const copy = runner.getStore().list({}).find((t) => t.id !== task.id)!
    expect(getGoal(db, copy.id)!.state).toBe('met')
  })
})

describe('M2/M3: unknown external effect at the crash pauses; the pause survives restarts', () => {
  it('shell call in the interrupted round → effect_uncertain pause, no new agent; second restart keeps it; answer resumes', async () => {
    const task = runningGoalTask()
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, input, output, status) VALUES (?, ?, ?, ?, ?)').run(
      `sess-${task.id}`, 'shell', JSON.stringify({ command: 'curl -X POST https://example.invalid/send' }), JSON.stringify('ok'), 'success',
    )
    const res = await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(res.resumed).toBe(0)
    expect(mock.prompts).toHaveLength(0)
    expect(getGoal(db, task.id)!.state).toBe('effect_uncertain')
    expect(runner.getStore().getById(task.id)).toMatchObject({ status: 'paused', resultStatus: 'question' })
    expect(paused.length).toBeGreaterThan(0)

    // M3: a second restart (fresh runner on the same DB) keeps the pause.
    runner.dispose()
    runner = makeRunner()
    const res2 = await runner.recoverTasks(() => provider, provider)
    expect(res2).toMatchObject({ resumed: 0, failed: 0 })
    expect(getGoal(db, task.id)!.state).toBe('effect_uncertain')
    expect(runner.getStore().getById(task.id)!.status).toBe('paused')

    // The user's answer confirms and continues in a resumed copy.
    checkResults = ['green']
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    expect(await runner.resumeTask(task.id, 'The POST did not go out, repeat it.')).toBe(true)
    await wait(150)
    const copy = runner.getStore().list({}).find((t) => t.id !== task.id)!
    expect(copy).toBeDefined()
    expect(mock.prompts).toHaveLength(1)
    expect(copy.prompt).toMatch(/The POST did not go out/)
    expect(copy.prompt).toMatch(/curl -X POST/)
    expect(getGoal(db, copy.id)!.state).toBe('met')
    expect(runner.getStore().getById(task.id)!.status).toBe('failed')
  })

  it('R5: pause time over a restart does not count — the deadline moves (capped) on the restart resume path too', async () => {
    const task = runningGoalTask() // deadline now+1h, cap now+2h
    const t0 = Date.now()
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, input, output, status) VALUES (?, ?, ?, ?, ?)').run(
      `sess-${task.id}`, 'shell', JSON.stringify({ command: 'curl -X POST https://example.invalid/send' }), JSON.stringify('ok'), 'success',
    )
    await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('effect_uncertain')
    // Server change while paused: a fresh runner on the same DB.
    runner.dispose()
    runner = makeRunner()
    await runner.recoverTasks(() => provider, provider)
    // The user answers 90 minutes later: the original deadline (t0+1h) has
    // passed, the cap (t0+2h) has not. Only Date is faked; timers stay real.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t0 + 90 * 60_000)
      checkResults = ['green']
      mock.verdicts = ['VERDICT: met\nREASON: ok']
      expect(await runner.resumeTask(task.id, 'Not sent, repeat it.')).toBe(true)
      await wait(150)
      const copy = runner.getStore().list({}).find((t) => t.id !== task.id)!
      expect(copy).toBeDefined()
      const g = getGoal(db, copy.id)!
      expect(g.state).toBe('met') // not exhausted_deadline
      expect(mock.prompts).toHaveLength(1)
      // Shifted by the ~90 min pause, capped at t0+2h.
      expect(Date.parse(g.deadlineAt!)).toBeGreaterThan(t0 + 90 * 60_000)
      expect(Date.parse(g.deadlineAt!)).toBeLessThanOrEqual(Date.parse(g.deadlineCapAt!))
    } finally {
      vi.useRealTimers()
    }
  })

  it('effect call still in flight at the crash (no tool_calls row yet) → effect_uncertain pause (review M2 rest)', async () => {
    const task = runningGoalTask()
    // The runner journals the call at tool_execution_start; the crash hits
    // before tool_execution_end, so tool_calls has no row for it.
    noteGoalCallStarted(db, task.id, 'call-1', 'email_send', { to: ['a@example.invalid'], subject: 'hi', body: 'x' })
    const res = await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(res.resumed).toBe(0)
    expect(mock.prompts).toHaveLength(0)
    const goal = getGoal(db, task.id)!
    expect(goal.state).toBe('effect_uncertain')
    expect(paused.join('\n')).toMatch(/\[action\] email_send.*in flight at restart/)
    expect(runner.getStore().getById(task.id)!.status).toBe('paused')
    // Consumed by the decision: a later restart does not count it again.
    expect(listGoalInflightCalls(db, task.id)).toHaveLength(0)
  })

  it('read-only call in flight at the crash does not pause', async () => {
    const task = runningGoalTask()
    noteGoalCallStarted(db, task.id, 'call-2', 'read_file', { path: 'a.txt' })
    expect(listGoalInflightCalls(db, task.id)).toHaveLength(0)
    await runner.recoverTasks(() => provider, provider)
    await wait(150)
    expect(getGoal(db, task.id)!.state).not.toBe('effect_uncertain')
  })

  it('the runner journals an effect call at tool start and clears it at tool end', async () => {
    const seen: number[] = []
    let taskId = ''
    mock.onPrompt = (emit) => {
      emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'email_send', args: { to: ['a@example.invalid'], subject: 's', body: 'b' } })
      seen.push(listGoalInflightCalls(db, taskId).length)
      emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'email_send', result: { content: [{ type: 'text', text: 'sent' }], details: { status: 'sent' } }, isError: false })
      seen.push(listGoalInflightCalls(db, taskId).length)
    }
    checkResults = ['green']
    const t = runner.getStore().create({ name: 'goal', prompt: 'Send the report', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model' })
    const now = Date.now()
    initGoal(db, t.id, {
      condition: 'report sent', checkId: 'unit-tests', checkSha256: 'abc', maxRounds: 2,
      deadlineAt: new Date(now + 3_600_000), deadlineCapAt: new Date(now + 7_200_000), budgetUsd: 5,
    })
    taskId = t.id
    await runner.startTask(runner.getStore().getById(t.id)!, provider)
    await wait(200)
    expect(seen).toEqual([1, 0])
  })

  it('R2: a failed journal INSERT blocks the effect call before it runs (fail closed); the tool never starts', async () => {
    const decisions: unknown[] = []
    let ran = 0
    mock.onPrompt = () => { /* replaced below once the task id is known */ }
    checkResults = ['green']
    const t = runner.getStore().create({ name: 'goal', prompt: 'Send the report', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model' })
    const now = Date.now()
    initGoal(db, t.id, {
      condition: 'report sent', checkId: 'unit-tests', checkSha256: 'abc', maxRounds: 2,
      deadlineAt: new Date(now + 3_600_000), deadlineCapAt: new Date(now + 7_200_000), budgetUsd: 5,
    })
    // The journal table refuses every write (disk full, lock, broken schema …).
    db.exec("CREATE TRIGGER r2_fail BEFORE INSERT ON goal_inflight_calls BEGIN SELECT RAISE(ABORT, 'journal write failed'); END")
    mock.onPrompt = () => {
      const hook = mock.lastOpts?.beforeToolCall
      if (!hook) throw new Error('runner passed no beforeToolCall hook')
      void hook({ toolCall: { id: 'r2-1', name: 'email_send' }, args: { to: ['a@example.invalid'], subject: 's', body: 'b' } })
        .then((d) => { decisions.push(d); if (!d) ran++ })
      void hook({ toolCall: { id: 'r2-2', name: 'read_file' }, args: { path: 'a.txt' } })
        .then((d) => decisions.push(d))
    }
    await runner.startTask(runner.getStore().getById(t.id)!, provider)
    await wait(200)
    expect(decisions[0]).toMatchObject({ block: true, reason: expect.stringMatching(/could not be journaled/) })
    expect(ran).toBe(0)
    // A read-only call is not journaled and not blocked.
    expect(decisions[1]).toBeUndefined()
  })

  it('Review3 B1: an effect call issued by a codemode script is journaled before it runs (fail closed on INSERT failure)', async () => {
    const decisions: unknown[] = []
    let ran = 0
    checkResults = ['green']
    const t = runner.getStore().create({ name: 'goal', prompt: 'Deploy', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model' })
    const now = Date.now()
    initGoal(db, t.id, {
      condition: 'deployed', checkId: 'unit-tests', checkSha256: 'abc', maxRounds: 2,
      deadlineAt: new Date(now + 3_600_000), deadlineCapAt: new Date(now + 7_200_000), budgetUsd: 5,
    })
    db.exec("CREATE TRIGGER b1_fail BEFORE INSERT ON goal_inflight_calls BEGIN SELECT RAISE(ABORT, 'journal write failed'); END")
    mock.onPrompt = () => {
      const hook = mock.lastOpts?.beforeToolCall
      if (!hook) throw new Error('runner passed no beforeToolCall hook')
      // Nested id `<outer>/cm-<n>`: issued by a codemode script, not the model.
      void hook({ toolCall: { id: 'outer-1/cm-1', name: 'shell' }, args: { command: 'ssh host touch /remote/changed' } })
        .then((d) => { decisions.push(d); if (!d) ran++ })
      void hook({ toolCall: { id: 'outer-1/cm-2', name: 'read_file' }, args: { path: 'a.txt' } })
        .then((d) => decisions.push(d))
    }
    await runner.startTask(runner.getStore().getById(t.id)!, provider)
    await wait(200)
    expect(decisions[0]).toMatchObject({ block: true, reason: expect.stringMatching(/could not be journaled/) })
    expect(ran).toBe(0)
    expect(decisions[1]).toBeUndefined()
  })

  it('Review3 B1: a nested effect call stays journaled until its codemode call ends; a crash inside the codemode call pauses (effect_uncertain)', async () => {
    const seen: number[] = []
    let taskId = ''
    mock.onPrompt = (emit) => {
      const hook = mock.lastOpts!.beforeToolCall!
      emit({ type: 'tool_execution_start', toolCallId: 'cm', toolName: 'codemode', args: { code: 'await tools.shell(...)' } })
      void hook({ toolCall: { id: 'cm/cm-1', name: 'shell' }, args: { command: 'ssh host touch /remote/changed' } }).then(() => {
        seen.push(listGoalInflightCalls(db, taskId).length)
        emit({ type: 'tool_execution_end', toolCallId: 'cm', toolName: 'codemode', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false })
        seen.push(listGoalInflightCalls(db, taskId).length)
      })
    }
    checkResults = ['green']
    const t = runner.getStore().create({ name: 'goal', prompt: 'Deploy', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model' })
    const now = Date.now()
    initGoal(db, t.id, {
      condition: 'deployed', checkId: 'unit-tests', checkSha256: 'abc', maxRounds: 2,
      deadlineAt: new Date(now + 3_600_000), deadlineCapAt: new Date(now + 7_200_000), budgetUsd: 5,
    })
    taskId = t.id
    await runner.startTask(runner.getStore().getById(t.id)!, provider)
    await wait(200)
    // Journaled before it ran, cleared only with the end of the codemode call.
    expect(seen).toEqual([1, 0])

    // Crash while the codemode call runs: the nested row survives → pause.
    const crashed = runningGoalTask()
    noteGoalCallStarted(db, crashed.id, 'cm2/cm-1', 'shell', { command: 'ssh host touch /remote/changed' })
    await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(getGoal(db, crashed.id)!.state).toBe('effect_uncertain')
    expect(paused.join('\n')).toMatch(/\[action\] shell.*in flight at restart/)
  })

  it('non-goal paused tasks are still failed at restart (unchanged)', async () => {
    const plain = runner.getStore().create({ name: 'plain', prompt: 'x', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model' })
    runner.getStore().update(plain.id, { status: 'paused', resultStatus: 'question' })
    await runner.recoverTasks(() => provider, provider)
    expect(runner.getStore().getById(plain.id)!.status).toBe('failed')
  })
})

describe('M5: terminal goal state maps to the row status', () => {
  it('cancel requested before the restart → goal cancelled, row completed (not failed)', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'cancel_requested' })
    const res = await runner.recoverTasks(() => provider, provider)
    expect(res.failed).toBe(0)
    expect(getGoal(db, task.id)!.state).toBe('cancelled')
    expect(runner.getStore().getById(task.id)).toMatchObject({ status: 'completed', resultStatus: 'completed' })
  })

  it('goal already cancelled before the restart → row completed', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'cancel_requested' })
    terminateGoal(db, task.id, 'error', 'cancelled by user')
    expect(getGoal(db, task.id)!.state).toBe('cancelled')
    await runner.recoverTasks(() => provider, provider)
    expect(runner.getStore().getById(task.id)).toMatchObject({ status: 'completed' })
  })

  it('goal met+silent before the restart → row silent', async () => {
    const task = runningGoalTask()
    step(task.id, { type: 'round_completed', hasCheck: true, resultSilent: true, finalAnswer: 'x' })
    step(task.id, { type: 'check_finished', checkClass: 'green', outputRedacted: 'ok' })
    step(task.id, { type: 'verdict', verdict: 'met', reason: 'ok' })
    expect(getGoal(db, task.id)!.state).toBe('met')
    await runner.recoverTasks(() => provider, provider)
    expect(runner.getStore().getById(task.id)).toMatchObject({ status: 'completed', resultStatus: 'silent' })
  })
})
