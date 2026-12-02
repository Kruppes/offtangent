/**
 * Delivering the catch-up report of the task scheduler (plan
 * scheduler-catchup, HANDOVER decision 6): ONE bundled message per occasion
 * listing what was run late and what is finally missed.
 *
 * Existing channels only, no new one:
 *  1. a feed item of kind `cron_report` with `notify: true` (persisted first,
 *     then broadcast — see `feed-publish.ts`),
 *  2. a feed doorbell for that item (the same feed-only ring boards use; a
 *     finally missed depot slot is worth a push),
 *  3. a Telegram message through the bot of the `main` persona, because cron
 *     results already reach the operator there and an in-app-only warning would
 *     be easy to miss.
 *
 * Every step is best effort and logged; a failing channel never blocks the
 * others, and nothing here can stop a catch-up run. Delivered means the feed
 * item is written (review 3, R1); doorbell, push and Telegram are extras.
 */
import type { CatchupReport, Database } from '@axiom/core'
import type { ChatEventBus } from './chat-event-bus.js'
import { publishFeedItem } from './feed-publish.js'
import type { PushSender } from './push/sender.js'
import { sendFeedDoorbell } from './push/triggers.js'

export interface CatchupReportTelegram {
  getChatId: (userId: number) => number | string | null | undefined
  send: (chatId: number | string, html: string) => Promise<boolean> | boolean
}

export interface CatchupReportDeps {
  db: Database
  chatEventBus?: ChatEventBus | null
  getPushSender?: () => PushSender | null
  /** Telegram bot of the `main` persona; null when Telegram is off. */
  getTelegram?: () => CatchupReportTelegram | null
  /** Recipient of the report (single-user instance: 1). */
  userId?: number
  logger?: { warn: (msg: string, ...args: unknown[]) => void }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function formatCatchupReportTelegramHtml(report: Pick<CatchupReport, 'title' | 'body'>): string {
  return `⏱ <b>${escapeHtml(report.title)}</b>\n\n${escapeHtml(report.body)}`
}

export interface CatchupReportDelivery {
  feedItemId: string | null
  doorbell: boolean
  telegram: 'sent' | 'failed' | 'skipped'
}

/** Result of {@link handOverCatchupReport}: the synchronous part plus the pending Telegram send. */
export interface CatchupReportHandover {
  /**
   * Id of the persisted `cron_report` feed item. This alone decides whether
   * the report counts as delivered (review 3, R1): null = not delivered, the
   * scheduler keeps the outbox entries and hands the report over again.
   */
  feedItemId: string | null
  doorbell: boolean
  /** Telegram send still running; never rejects. Off, skipped or failed never makes the report undelivered. */
  telegram: Promise<'sent' | 'failed' | 'skipped'>
}

/**
 * Write the feed item and ring the doorbell synchronously, start the Telegram
 * send. Returns right after the durable write so the scheduler can clear its
 * outbox without waiting for Telegram (review 3, R1/R2).
 *
 * A failed feed write rings no doorbell. Telegram goes out on the first
 * attempt only (`report.attempt` missing or 1), also as the fallback warning
 * when that feed write fails; a retry sends no Telegram, so a broken database
 * does not turn into one Telegram message per retry and a successful retry
 * does not duplicate the first one.
 */
export function handOverCatchupReport(deps: CatchupReportDeps, report: CatchupReport): CatchupReportHandover {
  const log = deps.logger ?? console
  const userId = deps.userId ?? 1
  let feedItemId: string | null = null
  let doorbell = false

  const item = publishFeedItem(deps, userId, {
    kind: 'cron_report',
    title: report.title,
    body: report.body,
    agentId: 'main',
    notify: true,
  })
  if (item) {
    feedItemId = item.id
    // Nothing after the feed write may throw: a throw would count as "not
    // delivered" and the retry would write a second feed item.
    try {
      const sender = deps.getPushSender?.() ?? null
      if (sender) {
        sendFeedDoorbell(sender, {
          userId,
          agentId: 'main',
          feedItemId: item.id,
          itemKind: 'cron_report',
          title: report.title,
          body: report.body.split('\n')[0],
        })
        doorbell = true
      }
    } catch (err) {
      log.warn('[cron-catchup] Doorbell for the catch-up report failed:', err)
    }
  }

  const firstAttempt = (report.attempt ?? 1) <= 1
  const telegram = firstAttempt ? sendTelegram(deps, userId, report, log) : Promise.resolve('skipped' as const)
  return { feedItemId, doorbell, telegram }
}

async function sendTelegram(
  deps: CatchupReportDeps,
  userId: number,
  report: CatchupReport,
  log: { warn: (msg: string, ...args: unknown[]) => void },
): Promise<'sent' | 'failed' | 'skipped'> {
  try {
    const telegram = deps.getTelegram?.() ?? null
    const chatId = telegram?.getChatId(userId)
    if (!telegram || chatId === null || chatId === undefined) return 'skipped'
    const ok = await telegram.send(chatId, formatCatchupReportTelegramHtml(report))
    return ok ? 'sent' : 'failed'
  } catch (err) {
    log.warn('[cron-catchup] Telegram delivery of the catch-up report failed:', err)
    return 'failed'
  }
}

export async function deliverCatchupReport(deps: CatchupReportDeps, report: CatchupReport): Promise<CatchupReportDelivery> {
  const h = handOverCatchupReport(deps, report)
  return { feedItemId: h.feedItemId, doorbell: h.doorbell, telegram: await h.telegram }
}
