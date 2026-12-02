import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import BetterSqlite3 from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  attachReadPool,
  createInlineReadDb,
  createReadDbPool,
  detachReadPool,
  readDbFor,
  ReadQueryTimeoutError,
  configuredReadWorkerCount,
  type ReadDb,
} from './db-read-pool.js'

const RUNAWAY_SQL = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) AS n FROM c'

function vectorBlob(values: number[]): Buffer {
  const vector = Float32Array.from(values)
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
}

describe('db-read-pool', () => {
  let dir: string
  let dbPath: string
  let db: BetterSqlite3.Database
  let pool: ReadDb | null = null
  const silent = { log: () => {}, warn: () => {} }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pool-'))
    dbPath = path.join(dir, 'test.db')
    db = new BetterSqlite3(dbPath)
    db.pragma('journal_mode = WAL')
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, embedding BLOB)')
    db.prepare('INSERT INTO items (name, embedding) VALUES (?, ?)').run('first', vectorBlob([1, 0, 0]))
    db.prepare('INSERT INTO items (name, embedding) VALUES (?, ?)').run('second', vectorBlob([0, 1, 0]))
    db.prepare('INSERT INTO items (name, embedding) VALUES (?, ?)').run('third', vectorBlob([0.9, 0.1, 0]))
  })

  afterEach(async () => {
    await pool?.close()
    pool = null
    await detachReadPool(db)
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('runs all/get in a worker and sees rows committed after the pool started', async () => {
    pool = createReadDbPool({ dbPath, logger: silent })
    expect(await pool.all('SELECT name FROM items ORDER BY id')).toEqual([
      { name: 'first' }, { name: 'second' }, { name: 'third' },
    ])
    db.prepare('INSERT INTO items (name) VALUES (?)').run('late')
    expect(await pool.get('SELECT name FROM items WHERE name = ?', ['late'])).toEqual({ name: 'late' })
    expect(await pool.get('SELECT name FROM items WHERE name = ?', ['missing'])).toBeUndefined()
  })

  it('rejects SQL errors and writes without breaking the worker', async () => {
    pool = createReadDbPool({ dbPath, logger: silent })
    await expect(pool.all('SELECT * FROM no_such_table')).rejects.toThrow(/no such table/)
    await expect(pool.all("INSERT INTO items (name) VALUES ('x') RETURNING id")).rejects.toThrow(/readonly/)
    expect(await pool.get('SELECT count(*) AS n FROM items')).toEqual({ n: 3 })
  })

  it('cancels a runaway query, keeps the event loop free and recovers', async () => {
    const pids: number[] = []
    pool = createReadDbPool({ dbPath, size: 1, logger: silent, onWorkerStart: pid => pids.push(pid) })
    let ticks = 0
    const ticker = setInterval(() => { ticks++ }, 10)
    try {
      await expect(pool.all(RUNAWAY_SQL, [], { timeoutMs: 300, label: 'runaway' }))
        .rejects.toBeInstanceOf(ReadQueryTimeoutError)
    } finally {
      clearInterval(ticker)
    }
    expect(ticks).toBeGreaterThan(10)
    expect(await pool.get('SELECT count(*) AS n FROM items')).toEqual({ n: 3 })
    expect(pids).toHaveLength(2)
    // The query must be gone, not merely abandoned: signal 0 probes the pid.
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(() => process.kill(pids[0]!, 0)).toThrow()
    expect(() => process.kill(pids[1]!, 0)).not.toThrow()
  })

  it('returns blobs as Buffers like the inline path', async () => {
    pool = createReadDbPool({ dbPath, logger: silent })
    const row = await pool.get<{ embedding: Buffer }>('SELECT embedding FROM items WHERE id = 1')
    expect(Buffer.isBuffer(row!.embedding)).toBe(true)
    expect(row!.embedding.equals(vectorBlob([1, 0, 0]))).toBe(true)
  })

  it('serves queued jobs in order on a single worker', async () => {
    pool = createReadDbPool({ dbPath, size: 1, logger: silent })
    const results = await Promise.all([1, 2, 3, 4].map(n => pool!.get<{ v: number }>('SELECT ? AS v', [n])))
    expect(results.map(r => r?.v)).toEqual([1, 2, 3, 4])
  })

  it('scores vectors identically inline and in the worker', async () => {
    pool = createReadDbPool({ dbPath, logger: silent })
    const request = {
      sql: 'SELECT id, embedding FROM items WHERE embedding IS NOT NULL',
      query: Float32Array.from([1, 0.05, 0]),
      limit: 2,
      epoch: 0,
    }
    const viaWorker = await pool.vectorTopK(request)
    const viaInline = await createInlineReadDb(db).vectorTopK(request)
    expect(viaWorker).toEqual(viaInline)
    expect(viaWorker.map(h => h.id)).toEqual([1, 3])
  })

  it('reloads cached vectors when the epoch changes', async () => {
    pool = createReadDbPool({ dbPath, logger: silent })
    const request = {
      sql: 'SELECT id, embedding FROM items WHERE embedding IS NOT NULL',
      query: Float32Array.from([0, 0, 1]),
      limit: 1,
    }
    expect((await pool.vectorTopK({ ...request, epoch: 0 }))[0]?.score).toBe(0)
    db.prepare('INSERT INTO items (name, embedding) VALUES (?, ?)').run('fourth', vectorBlob([0, 0, 1]))
    expect((await pool.vectorTopK({ ...request, epoch: 0 }))[0]?.score).toBe(0)
    const fresh = await pool.vectorTopK({ ...request, epoch: 1 })
    expect(fresh[0]).toEqual({ id: 4, score: 1 })
  })

  it('falls back to the main connection when workers cannot start', async () => {
    const warnings: string[] = []
    pool = createReadDbPool({
      dbPath: path.join(dir, 'missing.db'),
      fallback: createInlineReadDb(db),
      logger: { log: () => {}, warn: (m: string) => { warnings.push(m) } },
    })
    for (let i = 0; i < 4; i++) {
      expect(await pool.get('SELECT count(*) AS n FROM items')).toEqual({ n: 3 })
    }
    expect(warnings.some(w => w.includes('reads continue on the main connection'))).toBe(true)
  })

  it('stays inline for in-memory databases and when disabled', async () => {
    const memory = new BetterSqlite3(':memory:')
    try {
      expect(attachReadPool(memory)).toBe(readDbFor(memory))
      expect(attachReadPool(db, { size: 0 })).toBe(readDbFor(db))
    } finally {
      memory.close()
    }
  })

  it('attaches one pool per connection and detaches back to inline', async () => {
    const attached = attachReadPool(db, { logger: silent })
    expect(attachReadPool(db)).toBe(attached)
    expect(readDbFor(db)).toBe(attached)
    expect(await attached.get('SELECT count(*) AS n FROM items')).toEqual({ n: 3 })
    await detachReadPool(db)
    expect(readDbFor(db)).not.toBe(attached)
  })

  it('reads the worker count from DB_READ_WORKERS', () => {
    expect(configuredReadWorkerCount({})).toBe(2)
    expect(configuredReadWorkerCount({ DB_READ_WORKERS: '0' })).toBe(0)
    expect(configuredReadWorkerCount({ DB_READ_WORKERS: '4' })).toBe(4)
    expect(configuredReadWorkerCount({ DB_READ_WORKERS: 'many' })).toBe(2)
    expect(configuredReadWorkerCount({ DB_READ_WORKERS: '99' })).toBe(8)
  })
})
