import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
process.env.TZ = 'Europe/Berlin'
import { initDatabase, listFeedItems, ScheduledTaskStore, TaskStore, TaskScheduler, type CatchupReport, type Database, type ProviderConfig, type TaskRunner } from '@axiom/core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deliverCatchupReport, handOverCatchupReport, formatCatchupReportTelegramHtml } from './cron-catchup-report.js'
import type { PushSender } from './push/sender.js'

function report(): CatchupReport {
  return {
    triggers: ['startup'],
    createdAt: new Date('2026-11-20T14:00:00Z'),
    caughtUp: [],
    missed: [],
    title: 'Cron-Läufe: 1 nachgeholt, 1 ausgefallen',
    body: 'Nachgeholt: premarket <depot>\nAusgefallen: close & report',
  }
}

describe('deliverCatchupReport', () => {
  let db: Database
  beforeEach(() => { db = initDatabase(':memory:') })
  afterEach(() => { db.close() })

  it('stores one notifying cron_report feed item, rings the doorbell and sends one Telegram message', async () => {
    const sendDetached = vi.fn()
    const send = vi.fn().mockResolvedValue(true)
    const logger = { warn: vi.fn() }
    const delivery = await deliverCatchupReport({
      db,
      getPushSender: () => ({ sendDetached } as unknown as PushSender),
      getTelegram: () => ({ getChatId: () => 42, send }),
      logger,
    }, report())

    const items = listFeedItems(db, '1')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'cron_report', title: report().title, agentId: 'main' })
    expect(delivery).toEqual({ feedItemId: items[0].id, doorbell: true, telegram: 'sent' })
    expect(sendDetached).toHaveBeenCalledTimes(1)
    expect(sendDetached.mock.calls[0][0]).toMatchObject({ kind: 'feed_item', body: 'Nachgeholt: premarket <depot>' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(42, formatCatchupReportTelegramHtml(report()))
    expect(send.mock.calls[0][1]).toContain('&lt;depot&gt;')
    expect(send.mock.calls[0][1]).toContain('close &amp; report')
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('a failing Telegram channel does not prevent the feed item', async () => {
    const logger = { warn: vi.fn() }
    const delivery = await deliverCatchupReport({
      db,
      getTelegram: () => ({ getChatId: () => 42, send: () => { throw new Error('bot down') } }),
      logger,
    }, report())
    expect(listFeedItems(db, '1')).toHaveLength(1)
    expect(delivery.feedItemId).not.toBeNull()
    expect(delivery.doorbell).toBe(false)
    expect(delivery.telegram).toBe('failed')
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('skips Telegram when no chat is linked', async () => {
    const send = vi.fn()
    const delivery = await deliverCatchupReport({
      db,
      getTelegram: () => ({ getChatId: () => null, send }),
    }, report())
    expect(delivery.telegram).toBe('skipped')
    expect(send).not.toHaveBeenCalled()
  })

  it('a failing feed write still sends Telegram; feed and Telegram both failing does not throw', async () => {
    const send = vi.fn().mockResolvedValue(true)
    const logger = { warn: vi.fn() }
    db.close() // every feed insert now throws
    const delivery = await deliverCatchupReport({
      db,
      getPushSender: () => ({ sendDetached: vi.fn() } as unknown as PushSender),
      getTelegram: () => ({ getChatId: () => 42, send }),
      logger,
    }, report())
    expect(delivery).toEqual({ feedItemId: null, doorbell: false, telegram: 'sent' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledTimes(1)

    const both = await deliverCatchupReport({
      db,
      getTelegram: () => ({ getChatId: () => 42, send: vi.fn().mockResolvedValue(false) }),
      logger,
    }, report())
    expect(both).toEqual({ feedItemId: null, doorbell: false, telegram: 'failed' })
    db = initDatabase(':memory:') // afterEach closes it again
  })
})

describe('handOverCatchupReport (review 3, R1: delivered = feed item written)', () => {
  let db: Database
  beforeEach(() => { db = initDatabase(':memory:') })
  afterEach(() => { try { db.close() } catch { /* already closed */ } })

  it('feed written, Telegram off (no bot): delivered, returned synchronously', async () => {
    const h = handOverCatchupReport({ db, getTelegram: () => null }, report())
    expect(h.feedItemId).not.toBeNull()
    expect(listFeedItems(db, '1')).toHaveLength(1)
    expect(await h.telegram).toBe('skipped')
  })

  it('feed written, Telegram and doorbell failing: still delivered', async () => {
    const logger = { warn: vi.fn() }
    const h = handOverCatchupReport({
      db,
      getPushSender: () => { throw new Error('push down') },
      getTelegram: () => ({ getChatId: () => 42, send: () => Promise.reject(new Error('bot down')) }),
      logger,
    }, report())
    expect(h.feedItemId).toBe(listFeedItems(db, '1')[0].id)
    expect(h.doorbell).toBe(false)
    expect(await h.telegram).toBe('failed')
    expect(logger.warn).toHaveBeenCalledTimes(2)
  })

  it('feed write fails: not delivered; Telegram only on the first attempt', async () => {
    const send = vi.fn().mockResolvedValue(true)
    const logger = { warn: vi.fn() }
    db.close()
    const deps = { db, getTelegram: () => ({ getChatId: () => 42, send }), logger }
    const first = handOverCatchupReport(deps, { ...report(), attempt: 1 })
    expect(first.feedItemId).toBeNull()
    expect(await first.telegram).toBe('sent')
    const retry = handOverCatchupReport(deps, { ...report(), attempt: 2 })
    expect(retry.feedItemId).toBeNull()
    expect(await retry.telegram).toBe('skipped')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('a successful retry writes the feed item without a second Telegram message', async () => {
    const send = vi.fn().mockResolvedValue(true)
    const h = handOverCatchupReport({ db, getTelegram: () => ({ getChatId: () => 42, send }) }, { ...report(), attempt: 3 })
    expect(h.feedItemId).not.toBeNull()
    expect(await h.telegram).toBe('skipped')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('scheduler + feed hand-over as wired in production (review 3, R1)', () => {
  const provider = { id: 'p', name: 'p', enabledModels: ['m'] } as unknown as ProviderConfig
  let db: Database
  let dbPath: string
  let schedulers: TaskScheduler[]

  beforeEach(() => {
    vi.useFakeTimers()
    dbPath = path.join(os.tmpdir(), `axiom-r1-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    db = initDatabase(dbPath)
    schedulers = []
  })
  afterEach(() => {
    for (const s of schedulers) s.dispose()
    vi.useRealTimers()
    try { db.close() } catch { /* ignore */ }
    try { fs.unlinkSync(dbPath) } catch { /* ignore */ }
  })

  function scheduler(telegramSend: (chatId: number | string, html: string) => Promise<boolean>): TaskScheduler {
    const taskStore = new TaskStore(db)
    const runner = { startTask: vi.fn(async () => 'ok'), getStore: () => taskStore } as unknown as TaskRunner
    const s = new TaskScheduler({
      db, taskStore, taskRunner: runner,
      getDefaultProvider: () => provider, resolveProvider: () => provider,
      // Same wiring as runtime-composition: delivered = feed item written.
      onCatchupReport: (r) => handOverCatchupReport({
        db,
        getTelegram: () => ({ getChatId: () => 42, send: telegramSend }),
        logger: { warn: () => {} },
      }, r).feedItemId !== null,
    })
    schedulers.push(s)
    return s
  }

  function seedMissed(): void {
    vi.setSystemTime(new Date('2026-11-19T09:58:00+01:00'))
    const store = new ScheduledTaskStore(db)
    const t = store.create({ name: 'premarket', prompt: 'p', schedule: '20 8 * * 1-5' })
    db.prepare('UPDATE scheduled_tasks SET last_slot_at = ? WHERE id = ?').run('2026-11-18T07:20:00.000Z', t.id)
  }
  const outbox = () => (db.prepare('SELECT COUNT(*) AS n FROM cron_catchup_outbox').get() as { n: number }).n
  const cronReports = () => listFeedItems(db, '1').filter(i => i.kind === 'cron_report')

  it('Telegram failing: the feed item counts, the outbox is cleared, no retry', async () => {
    seedMissed()
    const send = vi.fn().mockRejectedValue(new Error('telegram down'))
    scheduler(send).start()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(cronReports()).toHaveLength(1)
    expect(outbox()).toBe(0)
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(cronReports()).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('feed write failing: kept, retried, exactly one feed item once the feed works again', async () => {
    seedMissed()
    const send = vi.fn().mockResolvedValue(true)
    db.exec('ALTER TABLE feed_items RENAME TO feed_items_broken')
    scheduler(send).start()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(outbox()).toBe(1)
    await vi.advanceTimersByTimeAsync(90_000) // retry after 1 min fails as well
    expect(outbox()).toBe(1)
    db.exec('ALTER TABLE feed_items_broken RENAME TO feed_items')
    await vi.advanceTimersByTimeAsync(5 * 60_000) // retry after 5 min
    expect(cronReports()).toHaveLength(1)
    expect(cronReports()[0].body).toContain('premarket')
    expect(outbox()).toBe(0)
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
    expect(cronReports()).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(1) // fallback warning on the first attempt only
  })
})
