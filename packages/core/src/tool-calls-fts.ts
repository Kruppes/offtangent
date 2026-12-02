import type { Database } from './database.js'

/** Indexed prefix of `tool_calls.input` / `.output`, in characters each. */
export const TOOL_CALL_FTS_MAX_CHARS = 4000

const PENDING_MARKER = 'tool_calls_fts_backfill_v1:pending'
const DONE_MARKER = 'tool_calls_fts_backfill_v1'

function ensureMarkerTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_backfills (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')),
      detail TEXT
    );
  `)
}

/**
 * Full-text index over tool call inputs and outputs, so searching them no
 * longer scans the whole `tool_calls` table. Contentless: the index holds
 * only tokens of a bounded prefix, the text stays in `tool_calls`.
 *
 * Rows that existed before the index are indexed by the background backfill;
 * until it finishes, a search finds only the newest part of the history.
 */
export function ensureToolCallsFts(db: Database): void {
  ensureMarkerTable(db)
  const existed = !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls_fts'",
  ).get()

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS tool_calls_fts USING fts5(
      input,
      output,
      content='',
      contentless_delete=1,
      tokenize="unicode61 remove_diacritics 2"
    );

    CREATE TRIGGER IF NOT EXISTS tool_calls_fts_insert AFTER INSERT ON tool_calls BEGIN
      INSERT INTO tool_calls_fts(rowid, input, output) VALUES (
        new.id,
        substr(coalesce(new.input, ''), 1, ${TOOL_CALL_FTS_MAX_CHARS}),
        substr(coalesce(new.output, ''), 1, ${TOOL_CALL_FTS_MAX_CHARS})
      );
    END;

    CREATE TRIGGER IF NOT EXISTS tool_calls_fts_delete AFTER DELETE ON tool_calls BEGIN
      DELETE FROM tool_calls_fts WHERE rowid = old.id;
    END;

    CREATE TRIGGER IF NOT EXISTS tool_calls_fts_update AFTER UPDATE OF input, output ON tool_calls BEGIN
      DELETE FROM tool_calls_fts WHERE rowid = old.id;
      INSERT INTO tool_calls_fts(rowid, input, output) VALUES (
        new.id,
        substr(coalesce(new.input, ''), 1, ${TOOL_CALL_FTS_MAX_CHARS}),
        substr(coalesce(new.output, ''), 1, ${TOOL_CALL_FTS_MAX_CHARS})
      );
    END;
  `)

  if (existed) return
  const { maxId } = db.prepare('SELECT coalesce(max(id), 0) AS maxId FROM tool_calls').get() as { maxId: number }
  if (maxId === 0) {
    db.prepare('INSERT OR IGNORE INTO schema_backfills (id, detail) VALUES (?, ?)').run(DONE_MARKER, 'empty table')
  } else {
    db.prepare('INSERT OR REPLACE INTO schema_backfills (id, detail) VALUES (?, ?)').run(PENDING_MARKER, String(maxId))
  }
}

/** Highest row id the backfill still has to index, or null when it is complete. */
export function toolCallsFtsBackfillCursor(db: Database): number | null {
  const row = db.prepare('SELECT detail FROM schema_backfills WHERE id = ?').get(PENDING_MARKER) as { detail: string } | undefined
  if (!row) return null
  const cursor = Number.parseInt(row.detail, 10)
  return Number.isFinite(cursor) ? cursor : null
}

/**
 * Index one batch of pre-existing rows, newest first. The cursor moves in the
 * same transaction as the index rows, so an interrupted run resumes without
 * indexing a row twice. Returns the number of rows indexed (0 = complete).
 */
export function backfillToolCallsFtsBatch(db: Database, batchSize: number): number {
  const cursor = toolCallsFtsBackfillCursor(db)
  if (cursor === null) return 0
  const step = db.transaction((): number => {
    const rows = db.prepare(
      `SELECT id,
              substr(coalesce(input, ''), 1, ${TOOL_CALL_FTS_MAX_CHARS}) AS input,
              substr(coalesce(output, ''), 1, ${TOOL_CALL_FTS_MAX_CHARS}) AS output
       FROM tool_calls WHERE id <= ? ORDER BY id DESC LIMIT ?`,
    ).all(cursor, batchSize) as Array<{ id: number; input: string; output: string }>
    if (rows.length === 0) {
      db.prepare('DELETE FROM schema_backfills WHERE id = ?').run(PENDING_MARKER)
      db.prepare('INSERT OR REPLACE INTO schema_backfills (id, detail) VALUES (?, ?)').run(DONE_MARKER, 'complete')
      return 0
    }
    const insert = db.prepare('INSERT INTO tool_calls_fts(rowid, input, output) VALUES (?, ?, ?)')
    for (const row of rows) insert.run(row.id, row.input, row.output)
    db.prepare('UPDATE schema_backfills SET detail = ? WHERE id = ?')
      .run(String(rows[rows.length - 1]!.id - 1), PENDING_MARKER)
    return rows.length
  })
  return step()
}

export interface ToolCallsFtsBackfillOptions {
  /** Upper bound for one batch on the event loop; the batch size adapts to it. */
  targetBatchMs?: number
  pauseMs?: number
  logger?: Pick<typeof console, 'log' | 'warn'>
}

export interface ToolCallsFtsBackfillHandle {
  done: Promise<number>
  stop: () => void
}

/**
 * Run the backfill in small slices between other work. It writes through the
 * main connection (SQLite has one writer), so each slice is kept short rather
 * than moved to a thread.
 */
export function startToolCallsFtsBackfill(db: Database, options: ToolCallsFtsBackfillOptions = {}): ToolCallsFtsBackfillHandle {
  const targetBatchMs = options.targetBatchMs ?? 20
  const pauseMs = options.pauseMs ?? 60
  const logger = options.logger ?? console
  let batchSize = 50
  let total = 0
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  const startedAt = Date.now()
  let finish: (indexed: number) => void = () => {}

  const done = new Promise<number>((resolve) => {
    finish = resolve
    if (toolCallsFtsBackfillCursor(db) === null) {
      resolve(0)
      return
    }
    logger.log('[tool-calls-fts] indexing existing tool calls in the background')
    const tick = (): void => {
      if (stopped) {
        resolve(total)
        return
      }
      try {
        const t0 = performance.now()
        const indexed = backfillToolCallsFtsBatch(db, batchSize)
        const took = performance.now() - t0
        total += indexed
        if (indexed === 0) {
          logger.log(`[tool-calls-fts] indexed ${total} tool calls in ${Math.round((Date.now() - startedAt) / 1000)} s`)
          resolve(total)
          return
        }
        if (took > targetBatchMs * 1.5) batchSize = Math.max(10, Math.floor(batchSize / 2))
        else if (took < targetBatchMs / 2) batchSize = Math.min(200, Math.ceil(batchSize * 1.5))
      } catch (err) {
        logger.warn(`[tool-calls-fts] backfill stopped (${(err as Error).message}); it resumes on the next start`)
        resolve(total)
        return
      }
      timer = setTimeout(tick, pauseMs)
      timer.unref?.()
    }
    timer = setTimeout(tick, pauseMs)
    timer.unref?.()
  })

  return {
    done,
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      finish(total)
    },
  }
}
