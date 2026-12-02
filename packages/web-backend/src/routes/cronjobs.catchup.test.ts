/**
 * Review 1 (missing regression test "PUT schedule edit"): a schedule edit
 * through the real PUT /api/cronjobs/:id route must not produce a phantom
 * missed slot of the new expression, neither at once nor after a restart.
 */
process.env.TZ = 'Europe/Berlin'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import express from 'express'
import { initDatabase, ScheduledTaskStore, TaskStore, TaskScheduler } from '@axiom/core'
import type { CatchupReport, Database, ProviderConfig, TaskRunner, TaskRuntimeScheduleBoundary } from '@axiom/core'
import { createCronjobsRouter } from './cronjobs.js'
import { generateAccessToken } from '../auth.js'

const provider = { id: 'p', name: 'p', enabledModels: ['m'] } as unknown as ProviderConfig
/** Daily cron expression for the local minute `offsetMin` from now. */
function dailyAt(offsetMin: number): string {
  const d = new Date(Date.now() + offsetMin * 60_000)
  return `${d.getMinutes()} ${d.getHours()} * * *`
}

describe('PUT /api/cronjobs/:id schedule edit and catch-up', () => {
  let db: Database
  let store: ScheduledTaskStore
  let server: http.Server
  let baseUrl: string
  let started: string[]
  let reports: CatchupReport[]
  let schedulers: TaskScheduler[]
  let current: TaskScheduler
  const token = generateAccessToken({ userId: 1, username: 'admin', role: 'admin' })

  function newScheduler(): TaskScheduler {
    const taskStore = new TaskStore(db)
    const runner = {
      startTask: vi.fn(async (task: { name: string }) => { started.push(task.name); return 'ok' }),
      getStore: () => taskStore,
    } as unknown as TaskRunner
    const s = new TaskScheduler({
      db, taskStore, taskRunner: runner,
      getDefaultProvider: () => provider, resolveProvider: () => provider,
      onCatchupReport: r => { reports.push(r); return true },
      catchup: { bundleQuietMs: 20, bundleMaxMs: 100, staggerMs: 10 },
    })
    schedulers.push(s)
    current = s
    return s
  }

  beforeEach(async () => {
    db = initDatabase(':memory:')
    store = new ScheduledTaskStore(db)
    started = []
    reports = []
    schedulers = []
    const boundary = {
      getById: (id: string) => store.getById(id),
      update: (id: string, u: Parameters<ScheduledTaskStore['update']>[1]) => store.update(id, u),
      register: (t: Parameters<TaskScheduler['registerSchedule']>[0]) => current.registerSchedule(t),
      unregister: (id: string) => current.unregisterSchedule(id),
    } as unknown as TaskRuntimeScheduleBoundary
    const app = express()
    app.use(express.json())
    app.use('/api/cronjobs', createCronjobsRouter({ db, getTaskRuntime: () => boundary }))
    server = http.createServer(app)
    await new Promise<void>(resolve => server.listen(0, resolve))
    baseUrl = `http://localhost:${(server.address() as { port: number }).port}`
  })

  afterEach(async () => {
    for (const s of schedulers) s.dispose()
    await new Promise<void>((res, rej) => server.close(e => (e ? rej(e) : res())))
    db.close()
  })

  /** Cronjob whose slots up to one hour ago are accounted for. */
  function seed(schedule: string, enabled: boolean): string {
    const t = store.create({ name: 'edited', prompt: 'p', schedule, enabled })
    const hourAgo = new Date(Date.now() - 3_600_000)
    db.prepare('UPDATE scheduled_tasks SET last_slot_at = ?, created_at = ? WHERE id = ?')
      .run(hourAgo.toISOString(), hourAgo.toISOString().replace('T', ' ').slice(0, 19), t.id)
    return t.id
  }

  async function put(id: string, body: Record<string, unknown>): Promise<number> {
    const res = await fetch(`${baseUrl}/api/cronjobs/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    return res.status
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 300))

  it('active cronjob: moving the schedule to a time already past today yields no run, also not after a restart', async () => {
    const id = seed(dailyAt(120), true)
    newScheduler().start()
    await settle()
    expect(await put(id, { schedule: dailyAt(-30) })).toBe(200)
    await settle()
    current.stop()
    newScheduler().start()
    await settle()
    expect(started).toEqual([])
    expect(reports).toHaveLength(0)
  })

  it('paused cronjob: editing the schedule and re-enabling in one PUT yields no phantom slot of the new expression', async () => {
    const id = seed(dailyAt(120), false)
    newScheduler().start()
    await settle()
    expect(await put(id, { schedule: dailyAt(-30), enabled: true })).toBe(200)
    await settle()
    current.stop()
    newScheduler().start()
    await settle()
    expect(started).toEqual([])
    expect(reports).toHaveLength(0)
  })

  it('PUT without a schedule change on a paused cronjob still catches up the slot missed while paused', async () => {
    const id = seed(dailyAt(-30), false)
    newScheduler().start()
    await settle()
    expect(await put(id, { schedule: dailyAt(-30), enabled: true })).toBe(200)
    await settle()
    expect(started).toEqual(['edited'])
    expect(reports).toHaveLength(1)
  })
})
