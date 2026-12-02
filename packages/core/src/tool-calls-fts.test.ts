import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import BetterSqlite3 from 'better-sqlite3'
import {
  backfillToolCallsFtsBatch,
  ensureToolCallsFts,
  startToolCallsFtsBackfill,
  toolCallsFtsBackfillCursor,
  TOOL_CALL_FTS_MAX_CHARS,
} from './tool-calls-fts.js'

function matchIds(db: BetterSqlite3.Database, query: string): number[] {
  return (db.prepare('SELECT rowid FROM tool_calls_fts WHERE tool_calls_fts MATCH ? ORDER BY rowid').all(query) as Array<{ rowid: number }>)
    .map(r => r.rowid)
}

describe('tool-calls-fts', () => {
  let db: BetterSqlite3.Database
  const insert = (input: string | null, output: string | null): number => Number(
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, input, output) VALUES (?, ?, ?, ?)')
      .run('s1', 'shell', input, output).lastInsertRowid,
  )
  const silent = { log: () => {}, warn: () => {} }

  beforeEach(() => {
    db = new BetterSqlite3(':memory:')
    db.exec(`CREATE TABLE tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT NOT NULL, input TEXT, output TEXT
    )`)
  })

  afterEach(() => db.close())

  it('marks an empty table complete and indexes new rows through the trigger', () => {
    ensureToolCallsFts(db)
    expect(toolCallsFtsBackfillCursor(db)).toBeNull()
    const id = insert('{"command":"ls /srv/gateway"}', 'config.yaml')
    expect(matchIds(db, 'gateway')).toEqual([id])
    expect(matchIds(db, 'output: config')).toEqual([id])
    expect(matchIds(db, 'input: config')).toEqual([])
  })

  it('follows updates and deletes', () => {
    ensureToolCallsFts(db)
    const id = insert('alpha', null)
    db.prepare('UPDATE tool_calls SET output = ? WHERE id = ?').run('bravo', id)
    expect(matchIds(db, 'bravo')).toEqual([id])
    db.prepare('UPDATE tool_calls SET input = ? WHERE id = ?').run('charlie', id)
    expect(matchIds(db, 'alpha')).toEqual([])
    expect(matchIds(db, 'charlie AND bravo')).toEqual([id])
    db.prepare('DELETE FROM tool_calls WHERE id = ?').run(id)
    expect(matchIds(db, 'charlie')).toEqual([])
  })

  it('indexes only a bounded prefix', () => {
    ensureToolCallsFts(db)
    const id = insert(null, `${'x '.repeat(TOOL_CALL_FTS_MAX_CHARS / 2 - 4)}inside ${'y '.repeat(50)}beyond`)
    expect(matchIds(db, 'inside')).toEqual([id])
    expect(matchIds(db, 'beyond')).toEqual([])
  })

  it('backfills pre-existing rows newest first, resumable, without duplicates', () => {
    const ids = [insert('old one', 'zulu'), insert('old two', 'zulu'), insert('old three', 'zulu')]
    ensureToolCallsFts(db)
    expect(toolCallsFtsBackfillCursor(db)).toBe(ids[2])
    expect(matchIds(db, 'zulu')).toEqual([])

    const live = insert('new', 'zulu')
    const deletedBeforeBackfill = ids[0]!
    db.prepare('DELETE FROM tool_calls WHERE id = ?').run(deletedBeforeBackfill)

    expect(backfillToolCallsFtsBatch(db, 1)).toBe(1)
    expect(matchIds(db, 'zulu')).toEqual([ids[2], live])
    expect(toolCallsFtsBackfillCursor(db)).toBe(ids[2]! - 1)

    ensureToolCallsFts(db)
    expect(toolCallsFtsBackfillCursor(db)).toBe(ids[2]! - 1)

    expect(backfillToolCallsFtsBatch(db, 10)).toBe(1)
    expect(backfillToolCallsFtsBatch(db, 10)).toBe(0)
    expect(toolCallsFtsBackfillCursor(db)).toBeNull()
    expect(matchIds(db, 'zulu')).toEqual([ids[1], ids[2], live])
    expect(backfillToolCallsFtsBatch(db, 10)).toBe(0)
  })

  it('runs the background backfill to completion', async () => {
    for (let i = 0; i < 120; i++) insert(`call ${i}`, 'yankee')
    ensureToolCallsFts(db)
    const handle = startToolCallsFtsBackfill(db, { pauseMs: 1, logger: silent })
    expect(await handle.done).toBe(120)
    expect(matchIds(db, 'yankee')).toHaveLength(120)
    expect(await startToolCallsFtsBackfill(db, { logger: silent }).done).toBe(0)
  })

  it('stops on request and resumes later', async () => {
    for (let i = 0; i < 300; i++) insert(`call ${i}`, 'xray')
    ensureToolCallsFts(db)
    const handle = startToolCallsFtsBackfill(db, { pauseMs: 5, logger: silent })
    handle.stop()
    const partial = await handle.done
    expect(partial).toBeLessThan(300)
    expect(await startToolCallsFtsBackfill(db, { pauseMs: 1, logger: silent }).done).toBe(300 - partial)
    expect(matchIds(db, 'xray')).toHaveLength(300)
  })
})
