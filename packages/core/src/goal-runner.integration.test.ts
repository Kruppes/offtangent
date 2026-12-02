/**
 * Goal mode S5: round loop wired into TaskRunner (first run + resume path,
 * check backend, evaluator on the task's own (local) provider, cancel,
 * per-request budget, <goal> block in the system prompt incl. custom prompts).
 */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { initDatabase } from './database.js'
import { TaskRunner } from './task-runner.js'
import { SessionManager } from './session-manager.js'
import { TaskEventBus } from './task-event-bus.js'
import { setHeuristicsOverrideForTests } from './heuristics.js'
import { advanceGoal, getGoal, initGoal, isGoalTerminal, listGoalRounds } from './goal-store.js'
import { setGoalCheckBackend, type GoalCheckBackend } from './goal-check-backend.js'

const mock = vi.hoisted(() => ({
  answers: [] as unknown[],
  prompts: [] as string[],
  systemPrompts: [] as string[],
  verdicts: [] as string[],
  usage: null as null | { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
  emit: null as null | ((ev: unknown) => void),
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

let db: ReturnType<typeof initDatabase>
let runner: TaskRunner
let delivered: string[]
let paused: string[]
let checkResults: Array<'green' | 'red' | 'check_error'>
let checkCalls: number

const backend: GoalCheckBackend = {
  kind: 'test',
  run: async () => {
    checkCalls++
    const c = checkResults.shift() ?? 'green'
    return { checkClass: c, output: `check ${c}`, durationMs: 1 }
  },
}

function createGoalTask(opts: { checkId?: string | null; maxRounds?: number; budgetUsd?: number; deadlineMs?: number; customPrompt?: boolean } = {}) {
  const task = runner.getStore().create({
    name: 'goal', prompt: 'Make the tests pass', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model',
  })
  const now = Date.now()
  initGoal(db, task.id, {
    condition: 'all tests green',
    checkId: opts.checkId === undefined ? 'unit-tests' : opts.checkId,
    checkSha256: opts.checkId === null ? null : 'abc',
    maxRounds: opts.maxRounds ?? 3,
    deadlineAt: new Date(now + (opts.deadlineMs ?? 3_600_000)),
    deadlineCapAt: new Date(now + 7_200_000),
    budgetUsd: opts.budgetUsd ?? 5,
  })
  return task
}

beforeEach(() => {
  setHeuristicsOverrideForTests({ delegation: { minBriefChars: 0 } })
  db = initDatabase(':memory:')
  delivered = []; paused = []; checkResults = []; checkCalls = 0
  mock.answers = []; mock.prompts = []; mock.systemPrompts = []; mock.verdicts = []; mock.usage = null
  setGoalCheckBackend(backend)
  runner = new TaskRunner({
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
})
afterEach(() => { runner.dispose(); db.close(); setHeuristicsOverrideForTests(null); setGoalCheckBackend(null) })

describe('goal round loop in TaskRunner (S5)', () => {
  it('red check → continuation in the SAME agent → green + met ends completed', async () => {
    checkResults = ['red', 'green']
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const task = createGoalTask()
    await runner.startTask(task, provider)
    await wait()
    const row = runner.getStore().getById(task.id)!
    expect(row.status).toBe('completed')
    expect(getGoal(db, task.id)!.state).toBe('met')
    expect(checkCalls).toBe(2)
    expect(mock.prompts).toHaveLength(2)
    expect(mock.prompts[1]).toMatch(/<goal_continuation round=2>/)
    expect(listGoalRounds(db, task.id).length).toBe(2)
    expect(mock.systemPrompts[0]).toMatch(/<goal>[\s\S]*all tests green[\s\S]*<\/goal>/)
  })

  it('max rounds used with a red check ends not_met_exhausted (result failed)', async () => {
    checkResults = ['red', 'red']
    const task = createGoalTask({ maxRounds: 2 })
    await runner.startTask(task, provider)
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('not_met_exhausted')
    expect(mock.prompts).toHaveLength(2)
    // §3.3: the round result stays readable, marked as "goal not met".
    const row = runner.getStore().getById(task.id)!
    expect(row.status).toBe('completed')
    expect(row.resultSummary ?? '').not.toBe('done')
    expect(row.resultSummary ?? '').toMatch(/done/)
  })

  it('check refused by the backend fails closed (no green, no extra round)', async () => {
    setGoalCheckBackend({ kind: 'refuse', run: async () => ({ checkClass: 'check_error', output: '', durationMs: 0, refused: 'no sandbox' }) })
    const task = createGoalTask()
    await runner.startTask(task, provider)
    await wait()
    const g = getGoal(db, task.id)!
    expect(g.state).not.toBe('met')
    expect(mock.prompts).toHaveLength(1)
  })

  it('question pauses the goal round; resume settles the same round', async () => {
    mock.answers = ['STATUS: question\nSUMMARY:\nWhich branch?', 'STATUS: completed\nSUMMARY:\ndone']
    checkResults = ['green']
    const task = createGoalTask()
    await runner.startTask(task, provider)
    await wait()
    expect(runner.getStore().getById(task.id)!.status).toBe('paused')
    expect(getGoal(db, task.id)!.round).toBe(1)
    await runner.resumeTask(task.id, 'main')
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('met')
    expect(getGoal(db, task.id)!.round).toBe(1)
    expect(runner.getStore().getById(task.id)!.status).toBe('completed')
  })

  it('cancel wins: abort while the check runs ends the goal cancelled', async () => {
    let release: () => void = () => {}
    setGoalCheckBackend({
      kind: 'slow',
      run: (req) => new Promise((resolve) => {
        release = () => resolve({ checkClass: 'green', output: '', durationMs: 1 })
        req.signal?.addEventListener('abort', () => resolve({ checkClass: 'check_error', output: 'aborted', durationMs: 1 }))
      }),
    })
    const task = createGoalTask()
    const started = runner.startTask(task, provider)
    await wait(30)
    runner.abortTask(task.id, 'Aborted by user')
    release()
    await started.catch(() => {})
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('cancelled')
    expect(runner.getStore().getById(task.id)!.status).toBe('failed')
    expect(mock.prompts).toHaveLength(1)
  })

  it('budget is enforced per request over the lineage (cache write counted)', async () => {
    mock.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000, cost: 0.6 }
    const task = createGoalTask({ budgetUsd: 0.5 })
    await runner.startTask(task, provider)
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('exhausted_budget')
    expect(runner.getStore().getById(task.id)!.status).toBe('failed')
    expect(checkCalls).toBe(0)
  })

  it('no check: evaluator decides (§3.3 row "kein Check" + met → met), no check backend call', async () => {
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const task = createGoalTask({ checkId: null })
    await runner.startTask(task, provider)
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('met')
    expect(mock.prompts.length).toBe(1)
    expect(checkCalls).toBe(0)
  })

  it('no check: evaluator not_met → next round with the gaps, then met', async () => {
    mock.verdicts = ['VERDICT: not_met\nREASON: missing docs\nGAPS:\n- write README', 'VERDICT: met\nREASON: ok']
    const task = createGoalTask({ checkId: null })
    await runner.startTask(task, provider)
    await wait()
    expect(getGoal(db, task.id)!.state).toBe('met')
    expect(mock.prompts).toHaveLength(2)
    expect(mock.prompts[1]).toMatch(/write README/)
  })

  it('<goal> block is also added to a custom system prompt (custom cron)', async () => {
    const task = createGoalTask()
    await runner.startTask(task, provider, { systemPromptOverride: 'CUSTOM CRON PROMPT' } as never)
    await wait()
    const sp = mock.systemPrompts[0]
    expect(sp).toMatch(/CUSTOM CRON PROMPT/)
    expect(sp).toMatch(/<goal>/)
  })

  it('non-goal tasks are untouched (no check, single prompt, no goal block)', async () => {
    const task = runner.getStore().create({ name: 'plain', prompt: 'x', triggerType: 'agent', provider: 'GoalLocal', model: 'goal-model' })
    await runner.startTask(task, provider)
    await wait()
    expect(runner.getStore().getById(task.id)!.status).toBe('completed')
    expect(checkCalls).toBe(0)
    expect(mock.systemPrompts[0]).not.toMatch(/<goal>/)
  })
})

describe('goal restart recovery (third path, §10/§11)', () => {
  it('interrupted goal moves to the resumed copy: same lineage/round, restart marked, runs the same loop to met', async () => {
    const task = createGoalTask()
    runner.getStore().update(task.id, { status: 'running', startedAt: '2026-01-01 00:00:00' })
    const before = getGoal(db, task.id)!
    checkResults = ['green']
    mock.verdicts = ['VERDICT: met\nREASON: ok']
    const res = await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(res.resumed).toBe(1)
    expect(getGoal(db, task.id)!.state).toBe('error')
    const copy = runner.getStore().list({}).find((t) => t.id !== task.id)!
    const g = getGoal(db, copy.id)!
    expect(g.lineageId).toBe(before.lineageId)
    expect(g.deadlineAt).toBe(before.deadlineAt)
    expect(g.checkSha256).toBe('abc')
    expect(listGoalRounds(db, copy.id)[0]).toMatchObject({ round: 1, restart: true })
    expect(g.state).toBe('met')
    expect(runner.getStore().getById(copy.id)!.status).toBe('completed')
    expect(mock.systemPrompts[0]).toMatch(/<goal>/)
  })

  // S7 fault injection (§10): crash at the boundary after the agent round (state
  // `checking`) and during the continuation (state `continuing`, round 2 not
  // opened yet). The resumed copy repeats the interrupted round (restart-marked),
  // the round is not counted twice and the lineage limit stays shared.
  for (const crashIn of ['checking', 'continuing'] as const) {
    it(`crash in ${crashIn}: resumed copy repeats round 1 once, not counted twice, ends met`, async () => {
      const task = createGoalTask({ maxRounds: 2 })
      runner.getStore().update(task.id, { status: 'running', startedAt: '2026-01-01 00:00:00' })
      let v = getGoal(db, task.id)!.version
      expect(advanceGoal(db, task.id, v, { type: 'round_completed', hasCheck: true })).toMatchObject({ ok: true, to: 'checking' })
      if (crashIn === 'continuing') {
        v = getGoal(db, task.id)!.version
        expect(advanceGoal(db, task.id, v, { type: 'check_finished', checkClass: 'red', outputRedacted: '1 failed' })).toMatchObject({ ok: true, to: 'continuing' })
      }
      checkResults = ['green']
      mock.verdicts = ['VERDICT: met\nREASON: ok']
      const res = await runner.recoverTasks(() => provider, provider)
      await wait()
      expect(res.resumed).toBe(1)
      expect(getGoal(db, task.id)!.state).toBe('error')
      const copy = runner.getStore().list({}).find((t) => t.id !== task.id)!
      const rounds = listGoalRounds(db, copy.id)
      expect(rounds.map((r) => r.round)).toEqual([1])
      expect(rounds[0]).toMatchObject({ restart: true, verdict: 'met' })
      expect(getGoal(db, copy.id)).toMatchObject({ state: 'met', round: 1, maxRounds: 2 })
      expect(checkCalls).toBe(1)
      expect(mock.prompts).toHaveLength(1)
    })
  }

  it('cancel requested before the restart wins: cancelled, no resumed copy', async () => {
    const task = createGoalTask()
    runner.getStore().update(task.id, { status: 'running', startedAt: '2026-01-01 00:00:00' })
    advanceGoal(db, task.id, getGoal(db, task.id)!.version, { type: 'cancel_requested' })
    const res = await runner.recoverTasks(() => provider, provider)
    await wait()
    expect(res.resumed).toBe(0)
    expect(getGoal(db, task.id)!.state).toBe('cancelled')
    expect(runner.getStore().list({}).length).toBe(1)
    expect(mock.prompts).toHaveLength(0)
  })

  it('paused goal task at restart: row failed, goal closed (no open goal on a dead row)', async () => {
    const task = createGoalTask()
    runner.getStore().update(task.id, { status: 'paused', resultStatus: 'question', resultSummary: 'which?' })
    await runner.recoverTasks(() => provider, provider)
    expect(runner.getStore().getById(task.id)!.status).toBe('failed')
    expect(isGoalTerminal(getGoal(db, task.id)!.state)).toBe(true)
  })
})
