import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskRunner } from './task-runner.js'
import type { TaskRunnerOptions } from './task-runner.js'
import { SessionManager } from './session-manager.js'
import { createTaskTool as createTaskToolUnscoped } from './task-tools.js'
import { approveCheckDefinition, GOAL_CHECK_APPROVER, type ChecksDirProbe } from './goal-checks.js'

/** Pretends `dir` is a read-only bind mount (the fixture dir itself is a writable temp dir). */
function roProbe(dir: string): ChecksDirProbe {
  return { mountinfo: () => `1 0 0:1 / / rw - ext4 x rw\n2 1 0:2 / ${fs.realpathSync(dir)} ro,relatime - ext4 x rw\n`, isWritable: () => false }
}
import { getGoal, getGoalRound } from './goal-store.js'
import { prepareGoalForCreate } from './goal-create.js'
import { markPrivateMcpSession, runInMcpPrivacyTurn } from './mcp-egress.js'
import type { ProviderConfig } from './provider-config.js'
import type { Task, CreateTaskInput, UpdateTaskInput, TaskListFilters } from './task-store.js'
import type { TaskRuntimeTaskBoundary } from './task-runtime.js'
import { setHeuristicsOverrideForTests } from './heuristics.js'

vi.mock('./provider-config.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    estimateCost: vi.fn(() => 0.001),
    // The explicit-override tests pass provider/model to create_task; the real
    // resolver reads providers.json from disk, which does not exist in tests.
    resolveProviderModelInput: vi.fn((input: { provider?: string; model?: string }) => ({
      ok: true,
      providerId: input.provider ?? 'explicit-provider-id',
      providerName: input.provider ?? 'explicit-provider',
      modelId: input.model ?? 'explicit-model',
      composite: `${input.provider ?? 'explicit-provider-id'}:${input.model ?? 'explicit-model'}`,
    })),
  }
})

vi.mock('@earendil-works/pi-agent-core', () => {
  return {
    Agent: vi.fn().mockImplementation((_options: unknown) => {
      const messages: unknown[] = []
      return {
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(() => new Promise<void>(() => { })),
        abort: vi.fn(),
        state: { get messages() { return messages } },
      }
    }),
  }
})

const mockProvider: ProviderConfig = {
  id: 'test-provider-id',
  name: 'test-provider',
  type: 'openai',
  providerType: 'openai',
  provider: 'openai',
  baseUrl: 'http://localhost:1234',
  apiKey: 'test-key',
  enabledModels: ['test-model'],
  models: [],
  status: 'connected',
  authMethod: 'api-key',
}

describe('create_task goal mode (S2)', () => {
  const tmpFiles: string[] = []
  let db: Database
  let runner: TaskRunner
  let sessionManager: SessionManager
  const completions: { taskId: string; agentId: string | null }[] = []

  function tmpDbPath(): string {
    const p = path.join(os.tmpdir(), `axiom-task-tools-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    tmpFiles.push(p)
    return p
  }

  function buildBoundary(): TaskRuntimeTaskBoundary {
    const store = runner.getStore()
    return {
      create: (input: CreateTaskInput) => store.create(input),
      getById: (id: string) => store.getById(id),
      list: (filters?: TaskListFilters) => store.list(filters),
      update: (id: string, updates: UpdateTaskInput) => store.update(id, updates),
      start: (task: Task, provider, overrides, parentSessionId) =>
        runner.startTask(task, provider, overrides, parentSessionId),
      resume: (taskId: string, message: string) => runner.resumeTask(taskId, message),
      abort: (taskId: string, reason?: string) => runner.abortTask(taskId, reason),
      isRunning: (taskId: string) => runner.isRunning(taskId),
      getRunningIds: () => runner.getRunningTaskIds(),
      isPaused: (taskId: string) => runner.isPaused(taskId),
      getPausedIds: () => runner.getPausedTaskIds(),
      cleanupStalePaused: () => runner.cleanupStalePausedTasks(),
      recover: (getProvider, defaultProvider) => runner.recoverTasks(getProvider, defaultProvider),
    }
  }

  // Review 3 / P2: create_task refuses an unknown privacy scope. In
  // production every tool call runs inside the runtime's MCP privacy turn
  // (a clean strand here) with the database wired; the fixture mirrors that.
  function createTaskTool(o: Parameters<typeof createTaskToolUnscoped>[0]): ReturnType<typeof createTaskToolUnscoped> {
    const tool = createTaskToolUnscoped({ db, ...o })
    return { ...tool, execute: (...args: Parameters<typeof tool.execute>) => runInMcpPrivacyTurn({ sessionId: 'test-clean-turn', private: false }, () => tool.execute(...args)) }
  }

  beforeEach(() => {
    // The thin brief gate (SPEC 10.8) is exercised in its own block below;
    // the legacy cases use one line prompts.
    setHeuristicsOverrideForTests({ delegation: { minBriefChars: 0 } })
    db = initDatabase(tmpDbPath())
    // Review 4 / P2: the clean turn strand is a real sessions row.
    // (no owner row: the cases below insert their own users)
    db.prepare("INSERT INTO sessions (id, type) VALUES ('test-clean-turn', 'interactive')").run()
    sessionManager = new SessionManager({ db })

    const options: TaskRunnerOptions = {
      db,
      buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
      getApiKey: async () => 'test-key',
      tools: [],
      memoryDir: undefined,
      onTaskComplete: (taskId, _injection, agentId) => { completions.push({ taskId, agentId }) },
      sessionManager,
    }
    completions.length = 0
    runner = new TaskRunner(options)
  })

  afterEach(() => {
    setHeuristicsOverrideForTests(null)
    runner.dispose()
    db.close()
    for (const f of tmpFiles) {
      try { fs.unlinkSync(f) } catch {
        // Cleanup failures should not mask the test result.
      }
    }
    tmpFiles.length = 0
  })

  let checksDir: string
  const COND = 'packages/core tests pass and the branch is pushed.'

  beforeEach(() => {
    checksDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-checks-tt-'))) // macOS: tmpdir lies behind the /var -> /private/var symlink, which the gate refuses by design
    db.prepare("INSERT INTO users (id, username, " + ['pass', 'word_hash'].join('') + ") VALUES (1, 'u', 'h')").run()
    db.prepare("INSERT INTO sessions (id, user_id, source, type) VALUES ('strand-1', 1, 'web', 'interactive')").run()
  })
  afterEach(() => {
    fs.rmSync(checksDir, { recursive: true, force: true })
  })

  function tool(extra: Partial<Parameters<typeof createTaskToolUnscoped>[0]> = {}) {
    return createTaskTool({
      taskRuntime: buildBoundary(),
      getDefaultProvider: () => mockProvider,
      resolveProvider: () => mockProvider,
      defaultMaxDurationMinutes: 30,
      maxDurationMinutesCap: 120,
      db,
      getCurrentUserId: () => 1,
      getCurrentAgentId: () => 'main',
      getParentSessionId: () => 'strand-1',
      goalChecksDir: checksDir,
      // Temp dirs are writable; the read-only gate itself is covered in goal-checks.test.ts.
      goalChecksProbe: roProbe(checksDir),
      resolveContextWindow: () => 100_000,
      ...extra,
    })
  }

  function text(r: { content: Array<{ type: string; text?: string }> }): string {
    return r.content.map((c) => c.text ?? '').join('\n')
  }

  it('a task without goal_condition has no goal state', async () => {
    const r = await tool().execute('c0', { prompt: 'plain task', name: 'plain' })
    const id = (r.details as { taskId: string }).taskId
    expect(getGoal(db, id)).toBeNull()
    runner.abortTask(id, 'cleanup')
  })

  it('initialises the goal with the 2026-11-20 defaults and round 1 open', async () => {
    const before = Date.now()
    const r = await tool().execute('c1', { prompt: 'do it', name: 'goal', goal_condition: COND })
    const id = (r.details as { taskId: string }).taskId
    const g = getGoal(db, id)!
    expect(g).toMatchObject({ state: 'running', round: 1, version: 1, maxRounds: 3, budgetUsd: 10, maxContextTokens: 200_000, checkId: null, lineageId: id })
    const deadline = Date.parse(g.deadlineAt ?? "")
    expect(deadline - before).toBeGreaterThanOrEqual(90 * 60_000 - 5_000)
    expect(deadline - before).toBeLessThanOrEqual(90 * 60_000 + 5_000)
    expect(getGoalRound(db, id, 1)).not.toBeNull()
    expect(text(r)).toContain('Goal mode: rounds 1..3, budget 10 USD, deadline 90 min, no check')
    runner.abortTask(id, 'cleanup')
  })

  it('getGoalDefaults (settings tasks.goal.*) replaces the constant budget and rounds', async () => {
    const r = await tool({ getGoalDefaults: () => ({ defaultBudgetUsd: 2.5, defaultMaxRounds: 2 }) }).execute('cd', { prompt: 'do it', name: 'goal', goal_condition: COND })
    const id = (r.details as { taskId: string }).taskId
    expect(getGoal(db, id)).toMatchObject({ maxRounds: 2, budgetUsd: 2.5 })
    expect(text(r)).toContain('Goal mode: rounds 1..2, budget 2.5 USD')
    runner.abortTask(id, 'cleanup')
  })

  it('refuses invalid goal parameters before any task row exists', async () => {
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n
    const n0 = count()
    for (const bad of [
      { goal_condition: 'short' },
      { max_rounds: 2 },
      { goal_condition: COND, max_rounds: 9 },
      { goal_condition: COND, goal_deadline_minutes: 241 },
      { goal_condition: COND, goal_check_id: 'npm test' },
      { goal_condition: COND, goal_check_id: 'not-approved' },
      { goal_condition: COND, goal_reset_budget: true },
    ]) {
      const r = await tool().execute('cx', { prompt: 'x', name: 'x', ...bad })
      expect((r.details as { error?: boolean }).error).toBe(true)
    }
    expect(count()).toBe(n0)
  })

  it('pins the sha256 of an approved check definition', async () => {
    const a = approveCheckDefinition(
      { id: 'core-tests', argv: ['npx', 'vitest', 'run'], cwd: '/workspace/ot-x' },
      { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir: checksDir },
    )
    if (!a.ok) throw new Error(a.error)
    const r = await tool().execute('c2', { prompt: 'do it', name: 'goal', goal_condition: COND, goal_check_id: 'core-tests', max_rounds: 2 })
    const id = (r.details as { taskId: string }).taskId
    expect(getGoal(db, id)).toMatchObject({ checkId: 'core-tests', checkSha256: a.value.definition_sha256, maxRounds: 2 })
    runner.abortTask(id, 'cleanup')
  })

  it('continuation_of a goal task inherits lineage and used rounds', async () => {
    const first = await tool().execute('c3', { prompt: 'do it', name: 'goal', goal_condition: COND })
    const firstId = (first.details as { taskId: string }).taskId
    runner.abortTask(firstId, 'cleanup')
    runner.getStore().update(firstId, { sessionId: 'strand-1' })
    const second = await tool().execute('c4', { prompt: 'continue', name: 'goal 2', goal_condition: COND, continuation_of: firstId })
    expect((second.details as { error?: boolean }).error).toBeFalsy()
    const secondId = (second.details as { taskId: string }).taskId
    expect(getGoal(db, secondId)).toMatchObject({ lineageId: firstId, round: 2 })
    runner.abortTask(secondId, 'cleanup')

    const exhausted = prepareGoalForCreate({ goal_condition: COND, max_rounds: 2 }, {
      db, triggerType: 'agent', maxDurationMinutes: 30, systemMaxDurationMinutes: 120, continuationOf: secondId,
    })
    expect(exhausted.ok).toBe(false)
  })

  it('classifyGoalDataClass (S4): tool calls, child sessions, fork parent, worker_profile', () => {
    const store = runner.getStore()
    db.prepare("INSERT INTO sessions (id, type, parent_session_id) VALUES ('ts-clean', 'task', 'strand-1')").run()
    db.prepare("INSERT INTO sessions (id, type, parent_session_id) VALUES ('ts-mail', 'task', 'strand-1')").run()
    db.prepare("INSERT INTO sessions (id, type, parent_session_id) VALUES ('ts-clean2', 'task', 'strand-1')").run()
    db.prepare("INSERT INTO sessions (id, type, parent_session_id) VALUES ('ts-child', 'task', 'ts-clean2')").run()
    db.prepare("INSERT INTO sessions (id, type, parent_session_id) VALUES ('ts-fork', 'task', 'strand-1')").run()
    const call = db.prepare('INSERT INTO tool_calls (session_id, tool_name) VALUES (?, ?)')
    call.run('ts-clean', 'shell')
    call.run('ts-mail', 'email_read')
    call.run('ts-child', 'calendar_list')
    call.run('strand-1', 'ask_connector')

    const mk = (sessionId: string, extra: Partial<CreateTaskInput> = {}) =>
      store.create({ name: 'g', prompt: 'p', triggerType: 'user', sessionId, ...extra }).id

    expect(runner.classifyGoalDataClass(mk('ts-clean'))).toEqual({ dataClass: 'normal', reasons: [] })
    expect(runner.classifyGoalDataClass(mk('ts-mail'))).toEqual({ dataClass: 'private', reasons: ['private_tool:email_read'] })
    expect(runner.classifyGoalDataClass(mk('ts-clean2')).reasons).toEqual(['private_tool:calendar_list'])
    // context_mode fork carries the parent chat into the task → the parent's tools
    // count, and so do its other child sessions: their task results are injected
    // into that strand (fail closed).
    expect(runner.classifyGoalDataClass(mk('ts-fork', { contextMode: 'fork' })).reasons.sort()).toEqual(['private_tool:ask_connector', 'private_tool:email_read'])
    expect(runner.classifyGoalDataClass(mk('ts-fork')).dataClass).toBe('normal')
    expect(runner.classifyGoalDataClass(mk('ts-clean', { workerProfile: 'lean_local' })).reasons).toEqual(['worker_profile:lean_local'])
    // Same MCP rule as the cloud loop-detector lock: a private marker on the task session.
    db.prepare("INSERT INTO sessions (id, type, parent_session_id) VALUES ('ts-mcp', 'task', 'strand-1')").run()
    expect(markPrivateMcpSession(db, 'ts-mcp')).toBe(true)
    expect(runner.classifyGoalDataClass(mk('ts-mcp')).reasons).toContain('mcp_private_session')
    expect(runner.classifyGoalDataClass('missing')).toEqual({ dataClass: 'private', reasons: ['task_not_found'] })
  })

  it('S16 no goal setup on the host: a check-backed goal is refused up front, a check-less goal still starts', () => {
    const a = approveCheckDefinition({ id: 'unit', argv: ['npm', 'test'], cwd: '/workspace/ot-x' }, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir: checksDir })
    if (!a.ok) throw new Error(a.error)
    const off = () => 'goal checks are off on this host: the check sidecar is not running'
    const base = { db, triggerType: 'agent', maxDurationMinutes: 30, systemMaxDurationMinutes: 120, checksDir, checksProbe: roProbe(checksDir), checkBackendUnavailable: off }
    expect(prepareGoalForCreate({ goal_condition: COND, goal_check_id: 'unit' }, base)).toEqual({ ok: false, error: off() })
    const judgeOnly = prepareGoalForCreate({ goal_condition: COND }, base)
    expect(judgeOnly.ok && judgeOnly.goal?.checkSha256).toBeNull()
    expect(prepareGoalForCreate({ goal_condition: COND, goal_check_id: 'unit' }, { ...base, checkBackendUnavailable: () => null }).ok).toBe(true)
  })

  it('S3b worktree: <worktree> check needs one, area enforced, inherited by continuation_of', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wtroot-')))
    fs.mkdirSync(path.join(root, 't1'))
    const prevEnv = process.env.AXIOM_GOAL_WORKTREES_DIR
    process.env.AXIOM_GOAL_WORKTREES_DIR = root
    try {
      const a = approveCheckDefinition(
        { id: 'wt-tests', argv: ['npx', 'vitest', 'run'], cwd: '<worktree>' },
        { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir: checksDir },
      )
      if (!a.ok) throw new Error(a.error)
      const base = { db, triggerType: 'agent', maxDurationMinutes: 30, systemMaxDurationMinutes: 120, checksDir, checksProbe: roProbe(checksDir) }
      const noWt = prepareGoalForCreate({ goal_condition: COND, goal_check_id: 'wt-tests' }, base)
      expect(noWt).toMatchObject({ ok: false, error: expect.stringContaining('needs a task worktree') })
      const outside = prepareGoalForCreate({ goal_condition: COND, goal_check_id: 'wt-tests', goal_worktree: '/etc' }, base)
      expect(outside).toMatchObject({ ok: false, error: expect.stringContaining('worktree area') })

      const r = await tool().execute('cw', { prompt: 'x', name: 'wt', goal_condition: COND, goal_check_id: 'wt-tests', goal_worktree: path.join(root, 't1') })
      expect((r.details as { error?: boolean }).error).toBeFalsy()
      const firstId = (r.details as { taskId: string }).taskId
      expect(getGoal(db, firstId)?.worktree).toBe(path.join(root, 't1'))
      runner.abortTask(firstId, 'cleanup')
      const cont = prepareGoalForCreate({ goal_condition: COND, goal_check_id: 'wt-tests' }, { ...base, continuationOf: firstId })
      expect(cont.ok && cont.goal?.params.worktree).toBe(path.join(root, 't1'))
    } finally {
      if (prevEnv === undefined) delete process.env.AXIOM_GOAL_WORKTREES_DIR
      else process.env.AXIOM_GOAL_WORKTREES_DIR = prevEnv
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('cron goal runs need an approved check (validated in the shared helper)', () => {
    const r = prepareGoalForCreate({ goal_condition: COND }, { db, triggerType: 'cronjob', maxDurationMinutes: 30, systemMaxDurationMinutes: 120, checksDir, checksProbe: roProbe(checksDir) })
    expect(r.ok).toBe(false)
  })
})
