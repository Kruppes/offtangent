// Catch-up of missed cron slots (plan scheduler-catchup, operator decision 20.11.2026).
// Fake clock, real SQLite, real scheduler; the task runner is a mock.
// Cron expressions are evaluated in process-local time, production runs with
// TZ=Europe/Berlin, so this file pins the same zone.
process.env.TZ = 'Europe/Berlin'

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { ScheduledTaskStore, type CreateScheduledTaskInput, type ScheduledTask } from './scheduled-task-store.js'
import { TaskScheduler, CATCHUP_REPORT_RETRY_DELAYS_MS, CATCHUP_REPORT_MAX_AGE_MS } from './task-scheduler.js'
import type { TaskRunner } from './task-runner.js'
import type { ProviderConfig } from './provider-config.js'
import type { CatchupReport } from './cron-catchup.js'

const provider = {
  id: 'p', name: 'P', provider: 'openai', type: 'openai', baseUrl: 'http://x', apiKey: 'k', enabledModels: ['m'],
} as unknown as ProviderConfig

const SEC = 1000
const MIN = 60 * SEC

/** Wall-clock instant with explicit offset, e.g. at('2026-11-19T08:20:00+01:00'). */
const at = (iso: string) => new Date(iso)

interface StartedRun { name: string; prompt: string; at: Date }

describe('TaskScheduler catch-up of missed slots', () => {
  let db: Database
  let dbPath: string
  let store: ScheduledTaskStore
  let taskStore: TaskStore
  let started: StartedRun[]
  let reports: CatchupReport[]
  let injections: ScheduledTask[]
  let schedulers: TaskScheduler[]

  function newScheduler(): TaskScheduler {
    const runner = {
      startTask: vi.fn(async (task: { name: string; prompt: string }) => {
        started.push({ name: task.name, prompt: task.prompt, at: new Date() })
        return 'ok'
      }),
      getStore: () => taskStore,
    } as unknown as TaskRunner
    const s = new TaskScheduler({
      db,
      taskStore,
      taskRunner: runner,
      getDefaultProvider: () => provider,
      resolveProvider: () => provider,
      onInjection: t => { injections.push(t) },
      onCatchupReport: r => { reports.push(r); return true },
    })
    schedulers.push(s)
    return s
  }

  /** Create a cronjob whose slots up to `accountedUntil` are handled (as if it ran then). */
  function seed(input: CreateScheduledTaskInput, accountedUntil: Date): ScheduledTask {
    const t = store.create(input)
    db.prepare('UPDATE scheduled_tasks SET last_slot_at = ?, created_at = ? WHERE id = ?')
      .run(accountedUntil.toISOString(), accountedUntil.toISOString().replace('T', ' ').slice(0, 19), t.id)
    return store.getById(t.id)!
  }

  const runsOf = (name: string) => started.filter(r => r.name === name)

  beforeEach(() => {
    vi.useFakeTimers()
    dbPath = path.join(os.tmpdir(), `axiom-catchup-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    db = initDatabase(dbPath)
    store = new ScheduledTaskStore(db)
    taskStore = new TaskStore(db)
    started = []
    reports = []
    injections = []
    schedulers = []
  })

  afterEach(() => {
    for (const s of schedulers) s.dispose()
    vi.useRealTimers()
    db.close()
    try { fs.unlinkSync(dbPath) } catch { /* ignore */ }
  })

  it('restart gap inside the window: exactly one run, marked as late', async () => {
    // Real case 19.11.: premarket 08:20, process gone 98 min after a deploy restart.
    vi.setSystemTime(at('2026-11-19T09:58:00+01:00'))
    seed({ name: 'premarket', prompt: 'Depot premarket', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started).toHaveLength(1)
    expect(started[0].prompt).toBe(
      '<catchup scheduled_for="2026-11-19T08:20:00+01:00" started_at="2026-11-19T09:58:10+01:00" delay_minutes="98" trigger="startup"/>\n\nDepot premarket',
    )
    expect(reports).toHaveLength(1)
    expect(reports[0].caughtUp).toHaveLength(1)
    expect(reports[0].missed).toHaveLength(0)
    expect(reports[0].title).toBe('Cronjobs: 1 nachgeholt')
    expect(reports[0].body).toContain('premarket: Soll 19.11. 08:20, gestartet 19.11. 09:58 (98 min verspätet)')
    expect(store.list()[0].lastSlotAt).toBe('2026-11-19T07:20:00.000Z')
  })

  it('gap larger than the window: no run, one report naming the slot', async () => {
    vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
    seed({ name: 'morning', prompt: 'p', schedule: '0 6 * * *' }, at('2026-11-18T06:00:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started).toHaveLength(0)
    expect(reports).toHaveLength(1)
    expect(reports[0].caughtUp).toHaveLength(0)
    expect(reports[0].missed).toMatchObject([{ name: 'morning', windowMinutes: 180 }])
    expect(reports[0].missed[0].slot.toISOString()).toBe('2026-11-19T05:00:00.000Z')
    expect(reports[0].title).toBe('Cronjobs: 1 ausgefallen')
    expect(reports[0].body).toContain('morning: Soll 19.11. 06:00 (älter als das Nachholfenster von 180 min)')

    // A second restart does not report the same slot again.
    schedulers[0].stop()
    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(reports).toHaveLength(1)
    expect(started).toHaveLength(0)
  })

  it('paused cronjob, slot passes, reactivated within the window: one run', async () => {
    // Real case 20.11.: usopen 15:50 paused for a deploy, reactivated at 16:00.
    vi.setSystemTime(at('2026-11-20T15:00:00+01:00'))
    const job = seed({ name: 'usopen', prompt: 'Depot usopen', schedule: '50 15 * * 1-5' }, at('2026-11-19T15:50:00+01:00'))
    const scheduler = newScheduler()
    scheduler.start()
    await vi.advanceTimersByTimeAsync(20 * MIN) // 15:20: paused (PUT enabled=false → register)
    scheduler.registerSchedule(store.update(job.id, { enabled: false })!)
    await vi.advanceTimersByTimeAsync(40 * MIN) // 16:00, the 15:50 slot passed while paused
    expect(started).toHaveLength(0)

    scheduler.registerSchedule(store.update(job.id, { enabled: true })!) // cron-restore.py: PUT enabled=true
    await vi.advanceTimersByTimeAsync(2 * MIN)

    expect(started).toHaveLength(1)
    expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-11-20T15:50:00\+01:00" started_at="2026-11-20T16:00:10\+01:00" delay_minutes="10" trigger="reactivation"\/>/)
    expect(reports).toHaveLength(1)
    expect(reports[0].triggers).toEqual(['reactivation'])
  })

  it('paused cronjob at startup: no run and no report', async () => {
    vi.setSystemTime(at('2026-11-19T09:00:00+01:00'))
    seed({ name: 'paused', prompt: 'p', schedule: '30 8 * * *', enabled: false }, at('2026-11-18T08:30:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(10 * MIN)

    expect(started).toHaveLength(0)
    expect(reports).toHaveLength(0)
    expect(store.list()[0].enabled).toBe(false)
  })

  it('three restarts within ten minutes: one catch-up run, not three', async () => {
    vi.setSystemTime(at('2026-11-19T09:58:00+01:00'))
    seed({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))

    for (let i = 0; i < 3; i++) {
      const s = newScheduler()
      s.start()
      await vi.advanceTimersByTimeAsync(3 * MIN)
      s.stop()
    }

    expect(runsOf('premarket')).toHaveLength(1)
    expect(reports).toHaveLength(1)
  })

  it('restart before a staggered start: the pending slot runs once after the restart', async () => {
    vi.setSystemTime(at('2026-11-19T09:58:00+01:00'))
    seed({ name: 'a', prompt: 'p', schedule: '0 8 * * *' }, at('2026-11-18T08:00:00+01:00'))
    seed({ name: 'b', prompt: 'p', schedule: '0 9 * * *' }, at('2026-11-18T09:00:00+01:00'))

    const first = newScheduler()
    first.start()
    await vi.advanceTimersByTimeAsync(15 * SEC) // a started at +10 s, b due at +40 s
    first.stop()
    expect(runsOf('a')).toHaveLength(1)
    expect(runsOf('b')).toHaveLength(0)
    // stop() still delivers the report of what already happened.
    expect(reports).toHaveLength(1)
    expect(reports[0].caughtUp.map(r => r.name)).toEqual(['a'])

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(runsOf('a')).toHaveLength(1)
    expect(runsOf('b')).toHaveLength(1)
    expect(reports).toHaveLength(2)
  })

  it('high-frequency cronjob (*/15): no catch-up flood, the next regular run follows', async () => {
    vi.setSystemTime(at('2026-11-19T10:05:00+01:00'))
    seed({ name: 'every15', prompt: 'p', schedule: '*/15 * * * *' }, at('2026-11-19T07:00:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(started).toHaveLength(0)
    expect(reports).toHaveLength(0)
    expect(store.list()[0].lastSlotAt).toBe('2026-11-19T09:00:00.000Z') // 10:00 local, accounted for

    await vi.advanceTimersByTimeAsync(9 * MIN) // 10:16
    expect(started).toHaveLength(1)
    expect(started[0].prompt).toBe('p') // regular run, no marker
  })

  it('one-time cronjob (fixed day and month): caught up once', async () => {
    vi.setSystemTime(at('2026-11-19T15:00:00+01:00'))
    seed({ name: 'once', prompt: 'p', schedule: '30 14 19 11 *' }, at('2026-11-19T10:00:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started).toHaveLength(1)
    expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-11-19T14:30:00\+01:00" .*delay_minutes="30"/)
  })

  it('injection (reminder, one-time): delivered late with a prefix, then auto-disabled', async () => {
    vi.setSystemTime(at('2026-11-20T09:45:00+01:00'))
    seed({ name: 'reminder', prompt: 'Zahnarzt anrufen', schedule: '0 9 20 11 *', actionType: 'injection' }, at('2026-11-19T12:00:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(injections).toHaveLength(1)
    expect(injections[0].prompt).toBe('(Nachgeholt – Soll 20.11. 09:00, 45 min verspätet) Zahnarzt anrufen')
    expect(store.list()[0].enabled).toBe(false)
    expect(reports).toHaveLength(1)
    expect(reports[0].caughtUp[0].taskId).toMatch(/^injection-/)
  })

  it('several due cronjobs: oldest first, 30 s apart, one report', async () => {
    vi.setSystemTime(at('2026-11-19T09:30:00+01:00'))
    seed({ name: 'c0900', prompt: 'p', schedule: '0 9 * * *' }, at('2026-11-18T09:00:00+01:00'))
    seed({ name: 'a0800', prompt: 'p', schedule: '0 8 * * *' }, at('2026-11-18T08:00:00+01:00'))
    seed({ name: 'b0830', prompt: 'p', schedule: '30 8 * * *' }, at('2026-11-18T08:30:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started.map(r => r.name)).toEqual(['a0800', 'b0830', 'c0900'])
    // setTimeout(0) fires after 1 ms (Node and fake timers), so compare to the second.
    expect(started.map(r => r.at.toISOString().slice(0, 19) + 'Z')).toEqual([
      '2026-11-19T08:30:10Z', '2026-11-19T08:30:40Z', '2026-11-19T08:31:10Z',
    ])
    expect(reports).toHaveLength(1)
    expect(reports[0].caughtUp).toHaveLength(3)
  })

  it('late timer with a live but stalled process: caught up via the catch-up path, no extra run', async () => {
    vi.setSystemTime(at('2026-11-19T11:00:00+01:00'))
    seed({ name: 'noon', prompt: 'p', schedule: '0 12 * * *' }, at('2026-11-18T12:00:00+01:00'))
    newScheduler().start()
    await vi.advanceTimersByTimeAsync(59 * MIN + 59 * SEC) // 11:59:59
    vi.setSystemTime(at('2026-11-19T12:20:00+01:00')) // event loop blocked 20 min
    await vi.advanceTimersByTimeAsync(2 * MIN)

    expect(started).toHaveLength(1)
    expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-11-19T12:00:00\+01:00" started_at="2026-11-19T12:20:11\+01:00" delay_minutes="20" trigger="late_timer"\/>/)
    expect(reports).toHaveLength(1)
  })

  it('window 0: never catch up, report the slot as missed', async () => {
    vi.setSystemTime(at('2026-11-19T08:40:00+01:00'))
    seed({ name: 'strict', prompt: 'p', schedule: '30 8 * * *', catchupWindowMinutes: 0 }, at('2026-11-18T08:30:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started).toHaveLength(0)
    expect(reports).toHaveLength(1)
    expect(reports[0].missed).toMatchObject([{ name: 'strict', windowMinutes: 0 }])
    expect(reports[0].body).toContain('strict: Soll 19.11. 08:30 (Nachholen abgeschaltet)')
  })

  it('per-cronjob window wider than the default: a 4 h old slot is caught up', async () => {
    vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
    seed({ name: 'wide', prompt: 'p', schedule: '0 6 * * *', catchupWindowMinutes: 300 }, at('2026-11-18T06:00:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started).toHaveLength(1)
    expect(started[0].prompt).toMatch(/delay_minutes="240"/)
  })

  it('older missed slots are not caught up, only the most recent one', async () => {
    vi.setSystemTime(at('2026-11-19T12:10:00+01:00'))
    seed({ name: 'hourly', prompt: 'p', schedule: '0 9-12 * * *' }, at('2026-11-19T08:00:00+01:00'))

    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)

    expect(started).toHaveLength(1)
    expect(started[0].prompt).toMatch(/scheduled_for="2026-11-19T12:00:00\+01:00"/)
    expect(reports[0].caughtUp[0].olderMissed).toBe(3)
    expect(reports[0].body).toContain('3 ältere Termine nicht nachgeholt')
  })

  it('a newly created cronjob yields no catch-up (no slot since its creation)', async () => {
    vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
    const scheduler = newScheduler()
    scheduler.start()
    const job = store.create({ name: 'fresh', prompt: 'p', schedule: '0 9 * * *' })
    scheduler.registerSchedule(job)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(started).toHaveLength(0)
    expect(reports).toHaveLength(0)
  })

  it('editing the schedule of an active cronjob creates no phantom missed slot', async () => {
    vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
    const job = seed({ name: 'edit', prompt: 'p', schedule: '0 18 * * *' }, at('2026-11-18T18:00:00+01:00'))
    const scheduler = newScheduler()
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1 * MIN)
    scheduler.registerSchedule(store.update(job.id, { schedule: '30 9 * * *' })!) // 09:30 already past today
    await vi.advanceTimersByTimeAsync(5 * MIN)
    // A later restart must not treat today's 09:30 as missed either.
    scheduler.stop()
    newScheduler().start()
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(started).toHaveLength(0)
    expect(reports).toHaveLength(0)
  })

  describe('DST Europe/Berlin', () => {
    it('spring forward (29.03.2026): delay is measured in real minutes', async () => {
      // 02:00 CET → 03:00 CEST. Down from 01:00 CET to 04:00 CEST (2 real hours).
      vi.setSystemTime(at('2026-03-29T04:00:00+02:00'))
      seed({ name: 'dst', prompt: 'p', schedule: '0 3 * * *' }, at('2026-03-28T03:00:00+01:00'))

      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)

      expect(started).toHaveLength(1)
      expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-03-29T03:00:00\+02:00" started_at="2026-03-29T04:00:10\+02:00" delay_minutes="60"/)
    })

    it('fall back (25.10.2026): the doubled 02:30 is ONE slot (its first occurrence) and runs once', async () => {
      // 03:00 CEST → 02:00 CET; 02:30 exists twice (00:30Z and 01:30Z). Same
      // slot set as getNextRunTime: the first occurrence (review 1, M4).
      vi.setSystemTime(at('2026-10-25T03:30:00+01:00'))
      seed({ name: 'dst', prompt: 'p', schedule: '30 2 * * *' }, at('2026-10-24T02:30:00+02:00'))

      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)

      expect(started).toHaveLength(1)
      expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-10-25T02:30:00\+02:00" .*delay_minutes="120"/)
      expect(reports[0].caughtUp[0].olderMissed).toBe(0)
    })
  })

  describe('real cases 19./20.11.2026', () => {
    it('19.11. evening: close 22:15 and positions check 23:05 after the stall 19:50–23:05 (restart)', async () => {
      vi.setSystemTime(at('2026-11-19T23:05:30+01:00'))
      seed({ name: 'close', prompt: 'Depot close', schedule: '15 22 * * 1-5' }, at('2026-11-18T22:15:00+01:00'))
      seed({ name: 'positions', prompt: 'Positions-Check', schedule: '5 23 * * 1-5' }, at('2026-11-18T23:05:00+01:00'))

      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)

      expect(started.map(r => r.name)).toEqual(['close', 'positions'])
      expect(started[0].prompt).toMatch(/scheduled_for="2026-11-19T22:15:00\+01:00" started_at="2026-11-19T23:05:40\+01:00" delay_minutes="51"/)
      expect(started[1].prompt).toMatch(/scheduled_for="2026-11-19T23:05:00\+01:00" started_at="2026-11-19T23:06:10\+01:00" delay_minutes="1"/)
      expect(reports).toHaveLength(1)
      expect(reports[0].caughtUp).toHaveLength(2)
    })

    it('19.11. evening: close 22:15 caught up 50 min late when the live process resumes at 23:05', async () => {
      vi.setSystemTime(at('2026-11-19T19:50:00+01:00'))
      seed({ name: 'close', prompt: 'Depot close', schedule: '15 22 * * 1-5' }, at('2026-11-18T22:15:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(at('2026-11-19T22:14:59+01:00').getTime() - Date.now())
      vi.setSystemTime(at('2026-11-19T23:04:59+01:00')) // blocked until 23:05
      await vi.advanceTimersByTimeAsync(2 * MIN)

      expect(started).toHaveLength(1)
      expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-11-19T22:15:00\+01:00" started_at="2026-11-19T23:05:10\+01:00" delay_minutes="50" trigger="late_timer"\/>/)
    })
  })

  describe('review 1 regressions', () => {
    it('B2: a fixed date 41 days old is reported as missed', async () => {
      vi.setSystemTime(at('2026-11-20T12:00:00+01:00'))
      seed({ name: 'old41', prompt: 'p', schedule: '0 9 10 10 *' }, at('2025-10-10T09:00:00+02:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(started).toHaveLength(0)
      expect(reports).toHaveLength(1)
      expect(reports[0].missed.map(m => [m.name, m.slot.toISOString()])).toEqual([['old41', '2026-10-10T07:00:00.000Z']])
    })

    it('B2: a fixed date 50 days old is found and reported even with the widest window (7 d)', async () => {
      vi.setSystemTime(at('2026-11-20T12:00:00+01:00'))
      seed({ name: 'old50', prompt: 'p', schedule: '0 12 1 10 *', catchupWindowMinutes: 7 * 24 * 60 }, at('2025-10-01T12:00:00+02:00'))
      // Window 7 d < 50 d: missed as well, but found (not silently dropped).
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(started).toHaveLength(0)
      expect(reports[0].missed.map(m => [m.name, m.slot.toISOString(), m.olderMissed])).toEqual([['old50', '2026-10-01T10:00:00.000Z', 0]])
    })

    it('M4: fall back 25.10.2026, the job ran at the first 02:30, a restart in the repeated hour does not run it again', async () => {
      vi.setSystemTime(at('2026-10-25T02:45:00+01:00'))
      seed({ name: 'dst', prompt: 'p', schedule: '30 2 * * *' }, at('2026-10-25T02:30:00+02:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(10 * MIN)
      expect(started).toHaveLength(0)
      expect(reports).toHaveLength(0)
    })

    it('M4: regular path and restart in the repeated hour together start the doubled 02:30 once', async () => {
      vi.setSystemTime(at('2026-10-25T01:00:00+02:00'))
      seed({ name: 'dst', prompt: 'p', schedule: '30 2 * * *' }, at('2026-10-24T02:30:00+02:00'))
      const first = newScheduler()
      first.start()
      await vi.advanceTimersByTimeAsync(at('2026-10-25T02:40:00+02:00').getTime() - Date.now())
      expect(started).toHaveLength(1) // regular, 02:30 CEST
      expect(started[0].prompt.startsWith('<catchup')).toBe(false)
      // Clock runs on into the repeated hour; restart at 02:20 CET.
      await vi.advanceTimersByTimeAsync(at('2026-10-25T02:20:00+01:00').getTime() - Date.now())
      first.stop()
      const second = newScheduler()
      second.start()
      await vi.advanceTimersByTimeAsync(at('2026-10-26T01:00:00+01:00').getTime() - Date.now())
      expect(started).toHaveLength(1)
      expect(reports).toHaveLength(0)
      // The next regular run is armed for 26.10. 02:30 CET.
      await vi.advanceTimersByTimeAsync(at('2026-10-26T02:31:00+01:00').getTime() - Date.now())
      expect(started).toHaveLength(2)
      expect(started[1].at.toISOString()).toBe('2026-10-26T01:30:00.000Z')
    })

    it('B1: clock jumps back one hour before the armed timer fires: the injection fires once, at the real 10:00', async () => {
      vi.setSystemTime(at('2026-11-20T09:59:00+01:00'))
      seed({ name: 'remind', prompt: 'p', schedule: '0 10 * * *', actionType: 'injection' }, at('2026-11-19T10:00:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      vi.setSystemTime(at('2026-11-20T08:59:30+01:00')) // NTP step back; the 10:00 timer fires at wall 09:00
      const fired: string[] = []
      const before = injections.length
      for (let i = 0; i < 100; i++) {
        await vi.advanceTimersByTimeAsync(1 * MIN) // natural progress to 10:39
        if (injections.length > before + fired.length) fired.push(new Date().toISOString())
      }
      expect(injections).toHaveLength(1)
      expect(fired[0] >= '2026-11-20T09:00:00.000Z').toBe(true) // not before the real 10:00 local
      expect(reports).toHaveLength(0)
    })

    it('B1: a regular timer whose slot was already claimed (catch-up ran it) does not start again', async () => {
      vi.setSystemTime(at('2026-11-20T09:59:00+01:00'))
      const t = seed({ name: 'remind', prompt: 'p', schedule: '0 10 * * *', actionType: 'injection' }, at('2026-11-19T10:00:00+01:00'))
      newScheduler().start()
      // Another path accounted for the 10:00 slot meanwhile.
      store.claimSlot(t.id, at('2026-11-20T10:00:00+01:00').toISOString())
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(injections).toHaveLength(0)
    })

    it('B1: punctual regular runs are unchanged (start time, prompt without marker, last_slot_at)', async () => {
      vi.setSystemTime(at('2026-11-20T08:00:00+01:00'))
      const t = seed({ name: 'reg', prompt: 'Depot premarket', schedule: '20 8 * * 1-5' }, at('2026-11-19T08:20:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(21 * MIN)
      expect(started).toHaveLength(1)
      expect(started[0]).toMatchObject({ name: 'reg', prompt: 'Depot premarket' })
      expect(started[0].at.toISOString()).toBe('2026-11-20T07:20:00.000Z')
      expect(store.getById(t.id)!.lastSlotAt).toBe('2026-11-20T07:20:00.000Z')
      expect(reports).toHaveLength(0)
    })

    it('M2: a one-time injection caught up the next day is auto-disabled', async () => {
      vi.setSystemTime(at('2026-11-20T09:00:00+01:00'))
      const t = seed({ name: 'once', prompt: 'Termin', schedule: '0 9 19 11 *', actionType: 'injection', catchupWindowMinutes: 2 * 24 * 60 }, at('2025-11-19T09:00:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(injections).toHaveLength(1)
      expect(injections[0].prompt).toMatch(/Termin$/)
      expect(store.getById(t.id)!.enabled).toBe(false)
    })

    it('M2: one-time limit unchanged for a punctual fire (yearly date fired on time is disabled, weekly is not)', async () => {
      vi.setSystemTime(at('2026-11-20T08:59:00+01:00'))
      const once = seed({ name: 'once', prompt: 'p', schedule: '0 9 20 11 *', actionType: 'injection' }, at('2025-11-20T09:00:00+01:00'))
      const weekly = seed({ name: 'weekly', prompt: 'p', schedule: '0 9 * * 5', actionType: 'injection' }, at('2026-11-13T09:00:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(injections.map(i => i.name).sort()).toEqual(['once', 'weekly'])
      expect(store.getById(once.id)!.enabled).toBe(false)
      expect(store.getById(weekly.id)!.enabled).toBe(true)
    })

    it('M1: stop while a claimed catch-up start is still pending: the report comes once, after the start returns', async () => {
      vi.setSystemTime(at('2026-11-19T09:00:00+01:00'))
      seed({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))
      let release: (() => void) | null = null
      const runner = {
        startTask: vi.fn(() => new Promise<string>(resolve => { release = () => resolve('ok') })),
        getStore: () => taskStore,
      } as unknown as TaskRunner
      const s = new TaskScheduler({
        db, taskStore, taskRunner: runner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        onCatchupReport: r => { reports.push(r); return true },
      })
      schedulers.push(s)
      s.start()
      await vi.advanceTimersByTimeAsync(15 * SEC) // claimed, startTask pending
      expect(release).not.toBeNull()
      s.stop()
      expect(reports).toHaveLength(0) // not yet: the run is still starting
      release!()
      await vi.advanceTimersByTimeAsync(1 * SEC)
      expect(reports).toHaveLength(1)
      expect(reports[0].caughtUp.map(r => [r.name, Boolean(r.taskId)])).toEqual([['premarket', true]])
      // Restart: the claimed slot is neither run nor reported again.
      s.start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(reports).toHaveLength(1)
    })

    it('M1: stop with one run started and one still queued: the started run is reported, the queued one comes after the restart', async () => {
      vi.setSystemTime(at('2026-11-19T09:00:00+01:00'))
      seed({ name: 'a', prompt: 'p', schedule: '0 8 * * *' }, at('2026-11-18T08:00:00+01:00'))
      seed({ name: 'b', prompt: 'p', schedule: '30 8 * * *' }, at('2026-11-18T08:30:00+01:00'))
      const s = newScheduler()
      s.start()
      await vi.advanceTimersByTimeAsync(15 * SEC) // a started, b waits for its 30 s slot
      s.stop()
      expect(reports).toHaveLength(1)
      expect(reports[0].caughtUp.map(r => r.name)).toEqual(['a'])
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(started.map(r => r.name)).toEqual(['a', 'b'])
      expect(reports).toHaveLength(2)
      expect(reports[1].caughtUp.map(r => r.name)).toEqual(['b'])
    })

    it('m1: a catch-up whose goal start is refused is reported as failed, not as caught up', async () => {
      vi.setSystemTime(at('2026-11-19T09:00:00+01:00'))
      const checksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catchup-goal-'))
      try {
        const t = seed({ name: 'nightly', prompt: 'p', schedule: '0 8 * * *' }, at('2026-11-18T08:00:00+01:00'))
        // Goal points to a check that does not exist: initCronGoalRun refuses.
        db.prepare('UPDATE scheduled_tasks SET goal_json = ? WHERE id = ?')
          .run(JSON.stringify({ goal_condition: 'the nightly report file exists and the check passes', goal_check_id: 'missing' }), t.id)
        const runner = { startTask: vi.fn(async () => 'ok'), getStore: () => taskStore } as unknown as TaskRunner
        const s = new TaskScheduler({
          db, taskStore, taskRunner: runner,
          getDefaultProvider: () => provider, resolveProvider: () => provider,
          goal: { maxDurationMinutes: 30, systemMaxDurationMinutes: 60, checksDir },
          onCatchupReport: r => { reports.push(r); return true },
        })
        schedulers.push(s)
        s.start()
        await vi.advanceTimersByTimeAsync(2 * MIN)
        expect(runner.startTask).not.toHaveBeenCalled()
        expect(reports).toHaveLength(1)
        const run = reports[0].caughtUp[0]
        expect(run.taskId).toBeTruthy() // the failed task stays linked
        expect(run.error).toMatch(/goal/i)
        expect(reports[0].title).toBe('Cronjobs: 1 ausgefallen')
        expect(reports[0].body).toContain('nightly: Soll 19.11. 08:00 (Nachhol-Start fehlgeschlagen:')
        expect(reports[0].body).not.toContain('Nachgeholt:')
      } finally {
        fs.rmSync(checksDir, { recursive: true, force: true })
      }
    })

    it('late 24 h intermediate wake-up, no slot passed meanwhile: no run, no report, the next slot fires on time', async () => {
      vi.setSystemTime(at('2026-11-20T10:00:00+01:00'))
      seed({ name: 'monthly', prompt: 'p', schedule: '0 9 1 * *' }, at('2026-11-01T09:00:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN - SEC) // 21.11. 09:59:59, wake-up due at 10:00
      vi.setSystemTime(at('2026-11-21T13:00:00+01:00')) // event loop blocked 3 h
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(started).toHaveLength(0)
      expect(reports).toHaveLength(0)
      // Re-armed: the 01.12. 09:00 slot fires as a regular, punctual run.
      await vi.advanceTimersByTimeAsync(at('2026-12-01T09:00:30+01:00').getTime() - Date.now())
      expect(started).toHaveLength(1)
      expect(started[0].prompt).toBe('p')
      expect(started[0].at.toISOString()).toBe(at('2026-12-01T09:00:00+01:00').toISOString())
      expect(reports).toHaveLength(0)
    })

    it('late 24 h intermediate wake-up across the slot: caught up once via late_timer, not again later', async () => {
      vi.setSystemTime(at('2026-11-29T10:00:00+01:00'))
      seed({ name: 'monthly', prompt: 'p', schedule: '0 9 1 * *' }, at('2026-11-01T09:00:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN - SEC) // 30.11. 09:59:59
      vi.setSystemTime(at('2026-12-01T10:00:00+01:00')) // stalled across the 01.12. 09:00 slot
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(started).toHaveLength(1)
      expect(started[0].prompt).toMatch(/^<catchup scheduled_for="2026-12-01T09:00:00\+01:00" [^>]*trigger="late_timer"\/>/)
      expect(reports).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(3 * 24 * 60 * MIN)
      expect(started).toHaveLength(1)
      expect(reports).toHaveLength(1)
    })

    it('reactivation while a claimed catch-up start is still pending: one run, one report', async () => {
      vi.setSystemTime(at('2026-11-19T09:00:00+01:00'))
      const job = seed({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))
      let release: (() => void) | null = null
      const runner = {
        startTask: vi.fn(() => new Promise<string>(resolve => { release = () => resolve('ok') })),
        getStore: () => taskStore,
      } as unknown as TaskRunner
      const s = new TaskScheduler({
        db, taskStore, taskRunner: runner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        onCatchupReport: r => { reports.push(r); return true },
      })
      schedulers.push(s)
      s.start()
      await vi.advanceTimersByTimeAsync(15 * SEC) // slot claimed, startTask pending
      expect(release).not.toBeNull()
      s.registerSchedule(store.update(job.id, { enabled: false })!)
      s.registerSchedule(store.update(job.id, { enabled: true })!)
      await vi.advanceTimersByTimeAsync(2 * MIN)
      release!()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(runner.startTask).toHaveBeenCalledTimes(1)
      expect(reports).toHaveLength(1)
      expect(reports[0].caughtUp.map(r => r.name)).toEqual(['premarket'])
    })

    it('one-time limit: a yearly date (next slot 365 d later) is disabled after a punctual fire, a monthly one is not', async () => {
      vi.setSystemTime(at('2026-11-20T08:59:00+01:00'))
      const yearly = seed({ name: 'yearly', prompt: 'p', schedule: '0 9 20 11 *', actionType: 'injection' }, at('2025-11-20T09:00:00+01:00'))
      const monthly = seed({ name: 'monthly', prompt: 'p', schedule: '0 9 20 * *', actionType: 'injection' }, at('2026-10-20T09:00:00+02:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(injections.map(i => i.name).sort()).toEqual(['monthly', 'yearly'])
      expect(store.getById(yearly.id)!.enabled).toBe(false)
      expect(store.getById(monthly.id)!.enabled).toBe(true)
    })

    it('store.update: a changed schedule sets last_slot_at to the edit time (also backwards, review 2 N2), an unchanged one leaves it', () => {
      vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
      const job = seed({ name: 'e', prompt: 'p', schedule: '0 18 * * *' }, at('2026-11-18T18:00:00+01:00'))
      store.update(job.id, { schedule: '0 18 * * *', name: 'renamed' })
      expect(store.getById(job.id)!.lastSlotAt).toBe(at('2026-11-18T18:00:00+01:00').toISOString())
      store.update(job.id, { schedule: '30 9 * * *' })
      expect(store.getById(job.id)!.lastSlotAt).toBe(at('2026-11-19T10:00:00+01:00').toISOString())
      // A later claim of the OLD expression (clock was ahead) does not survive
      // a schedule change: it means nothing for the new expression.
      store.claimSlot(job.id, at('2026-11-20T09:30:00+01:00').toISOString())
      store.update(job.id, { schedule: '0 7 * * *' })
      expect(store.getById(job.id)!.lastSlotAt).toBe(at('2026-11-19T10:00:00+01:00').toISOString())
      // Unchanged schedule (e.g. only enabled toggled): the claim stays.
      store.claimSlot(job.id, at('2026-11-20T07:00:00+01:00').toISOString())
      store.update(job.id, { schedule: '0 7 * * *', enabled: false })
      expect(store.getById(job.id)!.lastSlotAt).toBe(at('2026-11-20T07:00:00+01:00').toISOString())
    })
  })

  describe('review 2 regressions', () => {
    /**
     * Simulate a hard process end (kill, crash: no stop()): every timer of the
     * old process is gone, its pending promises never settle, the SQLite file
     * is closed and opened again by a fresh process.
     */
    function killAndReopen(): void {
      // clearAllTimers() also resets the fake clock; the wall clock keeps running.
      const now = Date.now()
      vi.clearAllTimers()
      vi.setSystemTime(now)
      schedulers.length = 0 // the dead process never runs stop()/dispose()
      db.close()
      db = initDatabase(dbPath)
      store = new ScheduledTaskStore(db)
      taskStore = new TaskStore(db)
    }

    /** Scheduler whose task starts never return (process dies inside startTask). */
    function hangingScheduler(): TaskScheduler {
      const runner = {
        startTask: vi.fn(() => new Promise<string>(() => { /* never settles */ })),
        getStore: () => taskStore,
      } as unknown as TaskRunner
      const s = new TaskScheduler({
        db, taskStore, taskRunner: runner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        onCatchupReport: r => { reports.push(r); return true },
      })
      schedulers.push(s)
      return s
    }

    it('N1 (a): hard kill after the catch-up claim, before the start returns: no second run, reported once as started', async () => {
      vi.setSystemTime(at('2026-11-19T09:58:00+01:00'))
      seed({ name: 'premarket', prompt: 'Depot premarket', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))
      hangingScheduler().start()
      await vi.advanceTimersByTimeAsync(15 * SEC) // slot claimed, task row created, startTask pending
      const created = taskStore.list({}).filter(t => t.triggerType === 'cronjob')
      expect(created).toHaveLength(1)
      expect(reports).toHaveLength(0)

      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(started).toHaveLength(0) // claimed slot is not started again
      expect(reports).toHaveLength(1)
      expect(reports[0].missed).toHaveLength(0)
      expect(reports[0].caughtUp).toMatchObject([{ name: 'premarket', taskId: created[0].id }])
      expect(reports[0].caughtUp[0].error).toBeUndefined()
      expect(reports[0].caughtUp[0].slot.toISOString()).toBe('2026-11-19T07:20:00.000Z')

      // A further restart reports nothing again.
      schedulers[0].stop()
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(1)
      expect(started).toHaveLength(0)
    })

    it('N1 (a): claimed run without a task row after the kill is reported as "Start nicht bestätigt (Prozessende)", not started again', async () => {
      vi.setSystemTime(at('2026-11-19T09:58:00+01:00'))
      seed({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))
      hangingScheduler().start()
      await vi.advanceTimersByTimeAsync(15 * SEC)
      // The process died before the task row was committed.
      db.prepare("DELETE FROM tasks WHERE trigger_type = 'cronjob'").run()

      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(started).toHaveLength(0)
      expect(reports).toHaveLength(1)
      expect(reports[0].caughtUp).toMatchObject([{ name: 'premarket', taskId: null, error: 'Start nicht bestätigt (Prozessende)' }])
      expect(reports[0].body).toContain('premarket: Soll 19.11. 08:20 (Nachhol-Start fehlgeschlagen: Start nicht bestätigt (Prozessende))')
    })

    it('N1 (b): hard kill after slots were recorded as missed/started, before the bundle report: each reported exactly once', async () => {
      vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
      seed({ name: 'morning', prompt: 'p', schedule: '0 6 * * *' }, at('2026-11-18T06:00:00+01:00')) // outside the window → missed
      seed({ name: 'a', prompt: 'p', schedule: '0 9 * * *' }, at('2026-11-18T09:00:00+01:00'))
      seed({ name: 'b', prompt: 'p', schedule: '30 9 * * *' }, at('2026-11-18T09:30:00+01:00'))
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(15 * SEC) // morning recorded as missed, a started, b waits 30 s
      expect(started.map(r => r.name)).toEqual(['a'])
      expect(reports).toHaveLength(0)

      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      // a is not started again; b (never claimed) is caught up by the new process.
      expect(started.map(r => r.name)).toEqual(['a', 'b'])
      const missed = reports.flatMap(r => r.missed.map(m => m.name))
      const caughtUp = reports.flatMap(r => r.caughtUp.map(c => c.name))
      expect(missed).toEqual(['morning'])
      expect(caughtUp.sort()).toEqual(['a', 'b'])
      expect(reports.flatMap(r => r.caughtUp).every(c => c.taskId && !c.error)).toBe(true)

      const count = reports.length
      schedulers[0].stop()
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(count)
    })

    it('N1 (c): clean stop() and restart: no second report', async () => {
      vi.setSystemTime(at('2026-11-19T10:00:00+01:00'))
      seed({ name: 'morning', prompt: 'p', schedule: '0 6 * * *' }, at('2026-11-18T06:00:00+01:00'))
      seed({ name: 'a', prompt: 'p', schedule: '0 9 * * *' }, at('2026-11-18T09:00:00+01:00'))
      seed({ name: 'b', prompt: 'p', schedule: '30 9 * * *' }, at('2026-11-18T09:30:00+01:00'))
      const s = newScheduler()
      s.start()
      await vi.advanceTimersByTimeAsync(15 * SEC) // b still queued
      s.stop()
      expect(reports).toHaveLength(1)
      expect(reports[0].missed.map(m => m.name)).toEqual(['morning'])
      expect(reports[0].caughtUp.map(c => c.name)).toEqual(['a'])

      // The stopped process ends; a new process opens the same file.
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(2)
      expect(reports[1].missed).toHaveLength(0)
      expect(reports[1].caughtUp.map(c => c.name)).toEqual(['b'])
      expect(started.map(r => r.name)).toEqual(['a', 'b'])
    })

    it('N1 (c): stop() with a pending start, the start returns, then restart: reported once', async () => {
      vi.setSystemTime(at('2026-11-19T09:00:00+01:00'))
      seed({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))
      let release: (() => void) | null = null
      const runner = {
        startTask: vi.fn(() => new Promise<string>(resolve => { release = () => resolve('ok') })),
        getStore: () => taskStore,
      } as unknown as TaskRunner
      const s = new TaskScheduler({
        db, taskStore, taskRunner: runner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        onCatchupReport: r => { reports.push(r); return true },
      })
      s.start()
      await vi.advanceTimersByTimeAsync(15 * SEC)
      s.stop()
      release!()
      await vi.advanceTimersByTimeAsync(1 * SEC)
      expect(reports).toHaveLength(1)
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(1)
      expect(started).toHaveLength(0)
    })

    it('N1: the regular path does not depend on the report outbox (table missing: punctual run still starts)', async () => {
      vi.setSystemTime(at('2026-11-20T08:19:00+01:00'))
      const job = seed({ name: 'premarket', prompt: 'Depot premarket', schedule: '20 8 * * 1-5' }, at('2026-11-19T08:20:00+01:00'))
      db.exec('DROP TABLE IF EXISTS cron_catchup_outbox')
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(started).toHaveLength(1)
      expect(started[0].prompt).toBe('Depot premarket')
      expect(started[0].at.toISOString()).toBe('2026-11-20T07:20:00.000Z')
      expect(store.getById(job.id)!.lastSlotAt).toBe('2026-11-20T07:20:00.000Z')
      expect(reports).toHaveLength(0)
    })

    it('N2: paused job edited at 10:00, clock back to 09:00, schedule moved to 09:30 and re-enabled: the 09:30 run starts', async () => {
      vi.setSystemTime(at('2026-11-20T10:00:00+01:00'))
      const job = seed({ name: 'edit', prompt: 'p', schedule: '0 18 * * *' }, at('2026-11-19T18:00:00+01:00'))
      const s = newScheduler()
      s.start()
      s.registerSchedule(store.update(job.id, { enabled: false })!)
      s.registerSchedule(store.update(job.id, { schedule: '0 12 * * *' })!) // edit while paused at 10:00
      vi.setSystemTime(at('2026-11-20T09:00:00+01:00')) // wall clock steps back one hour
      s.registerSchedule(store.update(job.id, { schedule: '30 9 * * *', enabled: true })!)
      await vi.advanceTimersByTimeAsync(31 * MIN)
      expect(started).toHaveLength(1)
      expect(started[0].prompt).toBe('p')
      expect(started[0].at.toISOString()).toBe('2026-11-20T08:30:00.000Z')
      expect(reports).toHaveLength(0)
      // Exactly once: no second fire of the same slot.
      await vi.advanceTimersByTimeAsync(60 * MIN)
      expect(started).toHaveLength(1)
    })
  })

  describe('review 3 regressions (R1: report delivery)', () => {
    function killAndReopen(): void {
      const now = Date.now()
      vi.clearAllTimers()
      vi.setSystemTime(now)
      schedulers.length = 0
      db.close()
      db = initDatabase(dbPath)
      store = new ScheduledTaskStore(db)
      taskStore = new TaskStore(db)
    }

    /**
     * Scheduler whose report hook follows `outcome` per call: 'ok' delivers,
     * 'throw' throws, 'false' returns false, 'reject' returns a rejecting promise,
     * 'void' returns nothing, 'promise-undefined' returns a promise resolving to
     * undefined, 'truthy' returns 1, 'promise-truthy' a promise resolving to 'true'
     * (R1b: none of the last four is a confirmation).
     */
    type Outcome = 'ok' | 'throw' | 'false' | 'reject' | 'void' | 'promise-undefined' | 'truthy' | 'promise-truthy'
    function deliveryScheduler(outcome: (attempt: number) => Outcome, catchup?: Record<string, unknown>) {
      const calls: CatchupReport[] = []
      const callTimes: number[] = []
      const runner = {
        startTask: vi.fn(async (task: { name: string; prompt: string }) => {
          started.push({ name: task.name, prompt: task.prompt, at: new Date() })
          return 'ok'
        }),
        getStore: () => taskStore,
      } as unknown as TaskRunner
      const s = new TaskScheduler({
        db, taskStore, taskRunner: runner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        catchup,
        onCatchupReport: (r) => {
          calls.push(r)
          callTimes.push(Date.now())
          const o = outcome(calls.length)
          if (o === 'throw') throw new Error('feed write failed')
          if (o === 'false') return false
          if (o === 'reject') return Promise.reject(new Error('feed write failed'))
          if (o === 'void') return undefined
          if (o === 'promise-undefined') return Promise.resolve(undefined)
          if (o === 'truthy') return 1
          if (o === 'promise-truthy') return Promise.resolve('true')
          reports.push(r)
          return true
        },
      } as ConstructorParameters<typeof TaskScheduler>[0])
      schedulers.push(s)
      return { s, calls, callTimes }
    }

    const outboxCount = () => (db.prepare('SELECT COUNT(*) AS n FROM cron_catchup_outbox').get() as { n: number }).n

    function seedOne(): void {
      vi.setSystemTime(at('2026-11-19T09:58:00+01:00'))
      seed({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' }, at('2026-11-18T08:20:00+01:00'))
      seed({ name: 'morning', prompt: 'p', schedule: '0 6 * * *' }, at('2026-11-18T06:00:00+01:00')) // missed
    }

    let errorSpy: ReturnType<typeof vi.spyOn>
    beforeEach(() => { errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
    afterEach(() => { errorSpy.mockRestore() })

    it('R1: hook throws once: entries stay in the outbox, the same report is delivered once after 1 min', async () => {
      seedOne()
      const { calls } = deliveryScheduler(n => n === 1 ? 'throw' : 'ok')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(calls).toHaveLength(1)
      expect(calls[0].attempt).toBe(1)
      expect(reports).toHaveLength(0)
      expect(outboxCount()).toBe(2)
      expect(started).toHaveLength(1) // the catch-up run itself is not affected

      await vi.advanceTimersByTimeAsync(1 * MIN)
      expect(calls).toHaveLength(2)
      expect(calls[1].attempt).toBe(2)
      expect(reports).toHaveLength(1)
      expect(reports[0].title).toBe(calls[0].title)
      expect(reports[0].body).toBe(calls[0].body)
      expect(reports[0].missed.map(m => m.name)).toEqual(['morning'])
      expect(reports[0].caughtUp.map(c => c.name)).toEqual(['premarket'])
      expect(outboxCount()).toBe(0)

      // No further attempts, and a restart reports nothing again.
      await vi.advanceTimersByTimeAsync(3 * 60 * MIN)
      expect(calls).toHaveLength(2)
      schedulers[0].stop()
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(1)
      expect(started).toHaveLength(1)
    })

    it('R1: hook returns false or rejects: retried after 1, 5, 15 min, delivered on the 4th attempt', async () => {
      seedOne()
      const { calls, callTimes } = deliveryScheduler(n => n === 1 ? 'false' : n === 2 ? 'reject' : n === 3 ? 'throw' : 'ok')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(20 * MIN)
      expect(calls).toHaveLength(3)
      expect(outboxCount()).toBe(2)
      expect(reports).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(calls).toHaveLength(4)
      expect(calls.map(c => c.attempt)).toEqual([1, 2, 3, 4])
      expect(callTimes.slice(1).map((t, i) => t - callTimes[i])).toEqual([1 * MIN, 5 * MIN, 15 * MIN])
      expect(calls.every(c => c.body === calls[0].body)).toBe(true)
      expect(reports).toHaveLength(1)
      expect(outboxCount()).toBe(0)
    })

    it('R1b: a hook returning nothing (void) is NOT delivered: entries stay, retried, delivered once on true', async () => {
      seedOne()
      const { calls } = deliveryScheduler(n => n === 1 ? 'void' : 'ok')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(calls).toHaveLength(1)
      expect(reports).toHaveLength(0)
      expect(outboxCount()).toBe(2)
      expect(errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('delivery failed (attempt 1: hook did not confirm'))).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1 * MIN)
      expect(calls).toHaveLength(2)
      expect(reports).toHaveLength(1)
      expect(outboxCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(3 * 60 * MIN)
      expect(calls).toHaveLength(2)
      expect(reports).toHaveLength(1)
    })

    it('R1b: a promise resolving to undefined is NOT delivered: entries stay, retried, delivered once on true', async () => {
      seedOne()
      const { calls } = deliveryScheduler(n => n === 1 ? 'promise-undefined' : 'ok')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(calls).toHaveLength(1)
      expect(reports).toHaveLength(0)
      expect(outboxCount()).toBe(2)
      await vi.advanceTimersByTimeAsync(1 * MIN)
      expect(calls).toHaveLength(2)
      expect(reports).toHaveLength(1)
      expect(outboxCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(3 * 60 * MIN)
      expect(calls).toHaveLength(2)
    })

    it('R1b: truthy values other than true (1, a promise of \'true\') are NOT delivered', async () => {
      seedOne()
      const { calls } = deliveryScheduler(n => n === 1 ? 'truthy' : n === 2 ? 'promise-truthy' : 'ok')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      await vi.advanceTimersByTimeAsync(1 * MIN)
      expect(calls).toHaveLength(2)
      expect(reports).toHaveLength(0)
      expect(outboxCount()).toBe(2)
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(calls).toHaveLength(3)
      expect(reports).toHaveLength(1)
      expect(outboxCount()).toBe(0)
    })

    /** Scheduler without any report hook (R1b). */
    function noHookScheduler(catchup?: Record<string, unknown>): TaskScheduler {
      const runner = {
        startTask: vi.fn(async (task: { name: string; prompt: string }) => {
          started.push({ name: task.name, prompt: task.prompt, at: new Date() })
          return 'ok'
        }),
        getStore: () => taskStore,
      } as unknown as TaskRunner
      const s = new TaskScheduler({
        db, taskStore, taskRunner: runner,
        getDefaultProvider: () => provider, resolveProvider: () => provider,
        catchup,
      } as ConstructorParameters<typeof TaskScheduler>[0])
      schedulers.push(s)
      return s
    }
    const noHookLines = () => errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('no delivery hook configured'))

    it('R1b: without a hook the outbox stays filled with an error log, then one DROPPED line at the age limit', async () => {
      seedOne()
      // Age limit 3 h instead of 7 d keeps the fake clock run short; same code path.
      noHookScheduler({ reportMaxAgeMs: 3 * 60 * MIN }).start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(started).toHaveLength(1)
      expect(outboxCount()).toBe(2)
      expect(noHookLines()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2 * 60 * MIN)
      expect(outboxCount()).toBe(2)
      // Only on the existing retry plan: attempts at 0, 1, 6, 21, 81 min.
      expect(noHookLines()).toHaveLength(5)
      expect(errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('DROPPED'))).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(61 * MIN)
      expect(outboxCount()).toBe(0)
      const dropped = errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('DROPPED'))
      expect(dropped).toHaveLength(1)
      expect(dropped[0]).toContain('no delivery hook configured')
      expect(dropped[0]).toContain('morning')
      expect(dropped[0]).toContain('premarket')
      const linesAtDrop = errorSpy.mock.calls.length
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN)
      expect(errorSpy.mock.calls.length).toBe(linesAtDrop) // no further lines
    })

    it('R1b: without a hook, then stop() and a restart with a hook: the report comes exactly once', async () => {
      seedOne()
      const s = noHookScheduler()
      s.start()
      await vi.advanceTimersByTimeAsync(2 * MIN)
      expect(outboxCount()).toBe(2)
      expect(noHookLines()).toHaveLength(2)
      s.stop()
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(1)
      expect(reports[0].missed.map(m => m.name)).toEqual(['morning'])
      expect(reports[0].caughtUp.map(c => c.name)).toEqual(['premarket'])
      expect(started).toHaveLength(1)
      expect(outboxCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(3 * 60 * MIN)
      expect(reports).toHaveLength(1)
    })

    it('R1: undelivered, then clean stop() and a new process: the report comes once after the restart', async () => {
      seedOne()
      const { calls } = deliveryScheduler(() => 'throw')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(calls).toHaveLength(1)
      schedulers[0].stop()
      await vi.advanceTimersByTimeAsync(10 * MIN)
      expect(calls).toHaveLength(1) // no retry timer after stop()
      expect(outboxCount()).toBe(2)

      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(1)
      expect(reports[0].missed.map(m => m.name)).toEqual(['morning'])
      expect(reports[0].caughtUp).toMatchObject([{ name: 'premarket' }])
      expect(reports[0].caughtUp[0].error).toBeUndefined()
      expect(started).toHaveLength(1) // not started again
      expect(outboxCount()).toBe(0)
    })

    it('R1: undelivered, then hard kill: the report comes once after the restart', async () => {
      seedOne()
      deliveryScheduler(() => 'false')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(2 * MIN) // first attempt and one retry failed
      expect(outboxCount()).toBe(2)
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(1)
      expect(reports[0].missed.map(m => m.name)).toEqual(['morning'])
      expect(reports[0].caughtUp.map(c => c.name)).toEqual(['premarket'])
      expect(started).toHaveLength(1)
      expect(outboxCount()).toBe(0)
    })

    it('R1: same-process restart (stop/start of the same scheduler) re-hands an undelivered report once', async () => {
      seedOne()
      const { s, calls } = deliveryScheduler(n => n === 1 ? 'throw' : 'ok')
      s.start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      s.stop()
      s.start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(calls).toHaveLength(2)
      expect(reports).toHaveLength(1)
      expect(outboxCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(2 * 60 * MIN)
      expect(calls).toHaveLength(2)
    })

    it('R1: default retry plan and age limit: 1, 5, 15, 60 min (then hourly), 7 days', () => {
      expect(CATCHUP_REPORT_RETRY_DELAYS_MS).toEqual([1 * MIN, 5 * MIN, 15 * MIN, 60 * MIN])
      expect(CATCHUP_REPORT_MAX_AGE_MS).toBe(7 * 24 * 60 * MIN)
    })

    it('R1: never deliverable: retries until the age limit, then dropped once with an error log containing the report', async () => {
      seedOne()
      // Age limit 3 h instead of 7 d keeps the fake clock run short; same code path.
      const { calls, callTimes } = deliveryScheduler(() => 'throw', { reportMaxAgeMs: 3 * 60 * MIN })
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      expect(calls).toHaveLength(1)
      const first = callTimes[0]
      await vi.advanceTimersByTimeAsync(2 * 60 * MIN)
      expect(outboxCount()).toBe(2)
      expect(errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('DROPPED'))).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(61 * MIN)
      expect(outboxCount()).toBe(0)
      // Attempts at 0, 1, 6, 21, 81, 141 min, the last one on the 3 h limit
      // (counted from the bundle close, a few ms before the first hand-over).
      expect(callTimes.map(t => Math.round((t - first) / SEC) / 60)).toEqual([0, 1, 6, 21, 81, 141, 180])
      const dropped = errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('DROPPED'))
      expect(dropped).toHaveLength(1)
      expect(dropped[0]).toContain(calls[0].title)
      expect(dropped[0]).toContain('morning')
      expect(dropped[0]).toContain('premarket')
      await vi.advanceTimersByTimeAsync(24 * 60 * MIN)
      expect(calls).toHaveLength(7) // no further attempts
      expect(reports).toHaveLength(0)
      // A restart finds nothing to report.
      schedulers[0].stop()
      killAndReopen()
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(reports).toHaveLength(0)
    })

    it('R1: outbox entries older than the age limit are dropped at start with an error log, newer ones reported', async () => {
      seedOne()
      const { calls } = deliveryScheduler(() => 'throw')
      schedulers[0].start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      schedulers[0].stop()
      killAndReopen()
      // The morning entry was written 8 days ago, the premarket one stays fresh.
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * MIN).toISOString().replace('T', ' ').slice(0, 19)
      db.prepare("UPDATE cron_catchup_outbox SET created_at = ? WHERE kind = 'missed'").run(eightDaysAgo)
      expect(calls).toHaveLength(1)
      newScheduler().start()
      await vi.advanceTimersByTimeAsync(5 * MIN)
      const dropped = errorSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('DROPPED'))
      expect(dropped).toHaveLength(1)
      expect(dropped[0]).toContain('morning: ausgefallen')
      expect(reports).toHaveLength(1)
      expect(reports[0].missed).toHaveLength(0)
      expect(reports[0].caughtUp.map(c => c.name)).toEqual(['premarket'])
      expect(outboxCount()).toBe(0)
    })

    it('R1: a second occasion while a report is undelivered does not duplicate it', async () => {
      seedOne()
      const { s } = deliveryScheduler(n => n <= 2 ? 'throw' : 'ok')
      s.start()
      await vi.advanceTimersByTimeAsync(30 * SEC)
      // Reactivation of a paused job yields a new occasion before the retry.
      const late = seed({ name: 'late', prompt: 'p', schedule: '30 9 * * *' }, at('2026-11-18T09:30:00+01:00'))
      s.registerSchedule(store.update(late.id, { enabled: false })!)
      s.registerSchedule(store.update(late.id, { enabled: true })!)
      await vi.advanceTimersByTimeAsync(30 * MIN)
      expect(reports.flatMap(r => [...r.missed.map(m => m.name), ...r.caughtUp.map(c => c.name)]).sort())
        .toEqual(['late', 'morning', 'premarket'])
      expect(outboxCount()).toBe(0)
    })
  })
})
