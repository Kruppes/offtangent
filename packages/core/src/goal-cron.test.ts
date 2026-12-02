/**
 * Goal mode for cronjobs (Spec v2 §2.2, step S5): cronjob tools store an
 * opt-in goal (approved check required), the scheduler starts every run as its
 * own goal run (fresh lineage, round 1, cron defaults) and refuses a run whose
 * goal no longer validates.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { initDatabase, type Database } from './database.js'
import { ScheduledTaskStore } from './scheduled-task-store.js'
import { TaskStore } from './task-store.js'
import { TaskScheduler } from './task-scheduler.js'
import type { TaskRunner } from './task-runner.js'
import type { ProviderConfig } from './provider-config.js'
import { createCronjobTool, editCronjobTool } from './cronjob-tools.js'
import type { TaskRuntimeScheduleBoundary } from './task-runtime.js'
import { approveCheckDefinition, GOAL_CHECK_APPROVER, type ChecksDirProbe } from './goal-checks.js'
import { getGoal } from './goal-store.js'
import { GOAL_DEFAULT_BUDGET_USD_CRON, GOAL_DEFAULT_MAX_ROUNDS_CRON } from './goal-params.js'

const COND = 'the nightly report file exists and the check passes'

function roProbe(dir: string): ChecksDirProbe {
  return { mountinfo: () => `1 0 0:1 / / rw - ext4 x rw\n2 1 0:2 / ${fs.realpathSync(dir)} ro,relatime - ext4 x rw\n`, isWritable: () => false }
}

function boundaryFor(db: Database): TaskRuntimeScheduleBoundary {
  const store = new ScheduledTaskStore(db)
  return {
    create: (i) => store.create(i), getById: (id) => store.getById(id), list: () => store.list(),
    listEnabled: () => store.listEnabled(), update: (id, u) => store.update(id, u), delete: (id) => store.delete(id),
    register: () => {}, unregister: () => {}, triggerNow: async () => null, getActiveSchedules: () => [],
    start: () => {}, stop: () => {}, restart: () => {},
  }
}

const provider = { id: 'p', name: 'P', provider: 'openai', type: 'openai', baseUrl: '', apiKey: 'k', enabledModels: ['m'] } as ProviderConfig

describe('goal mode for cronjobs (§2.2)', () => {
  let db: Database
  let checksDir: string
  let boundary: TaskRuntimeScheduleBoundary
  let goalOpts: { maxDurationMinutes: number; systemMaxDurationMinutes: number; checksDir: string; checksProbe: ChecksDirProbe }

  beforeEach(() => {
    db = initDatabase(':memory:')
    checksDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-cron-')))
    goalOpts = { maxDurationMinutes: 30, systemMaxDurationMinutes: 60, checksDir, checksProbe: roProbe(checksDir) }
    boundary = boundaryFor(db)
    const a = approveCheckDefinition({ id: 'nightly', argv: ['true'], cwd: '/workspace' }, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir: checksDir })
    if (!a.ok) throw new Error(a.error)
  })
  afterEach(() => { db.close(); fs.rmSync(checksDir, { recursive: true, force: true }) })

  const create = (p: Record<string, unknown>) =>
    createCronjobTool({ taskRuntime: boundary, goal: goalOpts }).execute('c', { prompt: 'x', name: 'n', schedule: '0 3 * * *', ...p } as never)
  const isErr = (r: { details: unknown }) => (r.details as { error?: boolean }).error === true

  it('create_cronjob: goal without an approved check is refused (unattended → no model-only goal)', async () => {
    const r = await create({ goal_condition: COND })
    expect(isErr(r)).toBe(true)
    expect(boundary.list()).toHaveLength(0)
  })

  it('create_cronjob: unknown check id and action_type injection are refused', async () => {
    expect(isErr(await create({ goal_condition: COND, goal_check_id: 'missing' }))).toBe(true)
    expect(isErr(await create({ goal_condition: COND, goal_check_id: 'nightly', action_type: 'injection' }))).toBe(true)
    expect(boundary.list()).toHaveLength(0)
  })

  it('create_cronjob stores the goal; edit replaces it; empty goal_condition switches it off', async () => {
    const r = await create({ goal_condition: COND, goal_check_id: 'nightly' })
    expect(isErr(r), JSON.stringify(r.content)).toBe(false)
    const id = (r.details as { cronjobId: string }).cronjobId
    expect(boundary.getById(id)!.goal).toEqual({ goal_condition: COND, goal_check_id: 'nightly' })
    const edit = editCronjobTool({ taskRuntime: boundary, goal: goalOpts })
    expect(isErr(await edit.execute('e', { id, goal_condition: COND, goal_check_id: 'nightly', max_rounds: 3 } as never))).toBe(false)
    expect(boundary.getById(id)!.goal).toMatchObject({ max_rounds: 3 })
    expect(isErr(await edit.execute('e', { id, action_type: 'injection' } as never))).toBe(true)
    expect(isErr(await edit.execute('e', { id, goal_condition: '' } as never))).toBe(false)
    expect(boundary.getById(id)!.goal).toBeNull()
  })

  describe('scheduler fire', () => {
    let taskStore: TaskStore
    let startTask: ReturnType<typeof vi.fn>
    let scheduler: TaskScheduler
    beforeEach(() => {
      taskStore = new TaskStore(db)
      startTask = vi.fn().mockResolvedValue(undefined)
      scheduler = new TaskScheduler({
        db, taskStore, taskRunner: { startTask, getStore: () => taskStore } as unknown as TaskRunner,
        getDefaultProvider: () => provider, resolveProvider: () => provider, goal: goalOpts,
      })
    })
    afterEach(() => scheduler.dispose())

    it('§7: the run stores a start manifest with the protected-path hashes of the check cwd', async () => {
      const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-cron-repo-')))
      try {
        fs.writeFileSync(path.join(repo, 'x.test.ts'), 't')
        fs.writeFileSync(path.join(repo, 'x.ts'), 'c')
        const a = approveCheckDefinition({ id: 'guarded', argv: ['true'], cwd: repo, protected_paths: ['**/*.test.ts'] }, { approvedBy: GOAL_CHECK_APPROVER, adminAction: true, dir: checksDir })
        if (!a.ok) throw new Error(a.error)
        const st = new ScheduledTaskStore(db).create({ name: 'g', prompt: 'x', schedule: '0 3 * * *', goal: { goal_condition: COND, goal_check_id: 'guarded' } })
        const t = await scheduler.triggerNow(st.id)
        const m = (getGoal(db, t!)!.startManifest as { integrity?: { root: string; files: Record<string, string>; definition_sha256: string } }).integrity
        expect(m?.root).toBe(repo)
        expect(Object.keys(m?.files ?? {})).toEqual(['x.test.ts'])
        expect(m?.definition_sha256).toBe(getGoal(db, t!)!.checkSha256)
      } finally {
        fs.rmSync(repo, { recursive: true, force: true })
      }
    })

    it('each run is its own goal run with cron defaults (fresh lineage, round 0 → 1, pinned check)', async () => {
      const st = new ScheduledTaskStore(db).create({ name: 'g', prompt: 'x', schedule: '0 3 * * *', goal: { goal_condition: COND, goal_check_id: 'nightly' } })
      const t1 = await scheduler.triggerNow(st.id)
      const t2 = await scheduler.triggerNow(st.id)
      const g1 = getGoal(db, t1!)!
      const g2 = getGoal(db, t2!)!
      expect(g1).toMatchObject({ checkId: 'nightly', maxRounds: GOAL_DEFAULT_MAX_ROUNDS_CRON, budgetUsd: GOAL_DEFAULT_BUDGET_USD_CRON, state: 'running' })
      expect(g1.checkSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(g1.lineageId).not.toBe(g2.lineageId)
      expect(startTask).toHaveBeenCalledTimes(2)
    })

    it('owner overrides (tasks.goal.*) are read live per run via getDefaults', async () => {
      let defaults: { defaultBudgetUsdCron?: number; defaultMaxRounds?: number } = { defaultBudgetUsdCron: 1.5, defaultMaxRounds: 2 }
      const live = new TaskScheduler({
        db, taskStore, taskRunner: { startTask, getStore: () => taskStore } as unknown as TaskRunner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        goal: { ...goalOpts, defaults: { defaultBudgetUsdCron: 99 }, getDefaults: () => defaults },
      })
      try {
        const st = new ScheduledTaskStore(db).create({ name: 'g', prompt: 'x', schedule: '0 3 * * *', goal: { goal_condition: COND, goal_check_id: 'nightly' } })
        const t1 = await live.triggerNow(st.id)
        expect(getGoal(db, t1!)!).toMatchObject({ maxRounds: 2, budgetUsd: 1.5 })
        defaults = {}
        const t2 = await live.triggerNow(st.id)
        expect(getGoal(db, t2!)!).toMatchObject({ maxRounds: GOAL_DEFAULT_MAX_ROUNDS_CRON, budgetUsd: GOAL_DEFAULT_BUDGET_USD_CRON })
      } finally {
        live.dispose()
      }
    })

    it('a run whose check was removed is refused visibly (task failed, not started, no goal-less run)', async () => {
      const st = new ScheduledTaskStore(db).create({ name: 'g', prompt: 'x', schedule: '0 3 * * *', goal: { goal_condition: COND, goal_check_id: 'nightly' } })
      fs.rmSync(path.join(checksDir, 'nightly.json'), { force: true })
      for (const f of fs.readdirSync(checksDir)) fs.rmSync(path.join(checksDir, f), { force: true, recursive: true })
      const tid = await scheduler.triggerNow(st.id)
      expect(startTask).not.toHaveBeenCalled()
      expect(taskStore.getById(tid!)).toMatchObject({ status: 'failed' })
      expect(taskStore.getById(tid!)!.errorMessage).toMatch(/goal refused/)
      expect(new ScheduledTaskStore(db).getById(st.id)!.lastRunStatus).toBe('failed')
    })

    it('a cronjob without goal runs unchanged (no goal row)', async () => {
      const st = new ScheduledTaskStore(db).create({ name: 'plain', prompt: 'x', schedule: '0 3 * * *' })
      const tid = await scheduler.triggerNow(st.id)
      expect(getGoal(db, tid!)).toBeNull()
      expect(startTask).toHaveBeenCalledTimes(1)
    })
  })
})
