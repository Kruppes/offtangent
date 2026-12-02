import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import type { Database } from './database.js'

export interface ReadQueryOptions {
  /** Shown in the slow-query log. Never put query parameters in here. */
  label?: string
  timeoutMs?: number
}

export interface VectorTopKRequest {
  /** Must select `id` and `embedding` (Float32 blob). */
  sql: string
  params?: readonly unknown[]
  query: Float32Array
  limit: number
  /** Callers bump this when the selected vectors may have changed. */
  epoch: number
}

export interface VectorHit {
  id: number
  score: number
}

/**
 * Read-only access to the database that does not hold the event loop: on a
 * file database the queries run in child processes with their own connection,
 * on an in-memory database (tests) they run inline on the given connection.
 *
 * Processes, not worker threads: better-sqlite3 cannot interrupt a running
 * statement and terminating a thread does not stop native code, so only a
 * killed process really ends a query that exceeded its time budget.
 */
export interface ReadDb {
  all<T = unknown>(sql: string, params?: readonly unknown[], options?: ReadQueryOptions): Promise<T[]>
  get<T = unknown>(sql: string, params?: readonly unknown[], options?: ReadQueryOptions): Promise<T | undefined>
  vectorTopK(request: VectorTopKRequest, options?: ReadQueryOptions): Promise<VectorHit[]>
  close(): Promise<void>
}

export class ReadQueryTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`Database read "${label}" exceeded ${timeoutMs} ms and was cancelled`)
    this.name = 'ReadQueryTimeoutError'
  }
}

const READ_QUERY_DEFAULT_TIMEOUT_MS = 30_000
const READ_QUERY_SLOW_LOG_MS = 500
const VECTOR_CACHE_TTL_MS = 60_000

function cosineTopK(
  rows: Array<{ id: number; embedding: Buffer }>,
  query: Float32Array,
  limit: number,
): VectorHit[] {
  return rows
    .map((row) => {
      const vector = new Float32Array(new Uint8Array(row.embedding).buffer, 0, Math.floor(row.embedding.length / 4))
      const n = Math.min(query.length, vector.length)
      let dot = 0
      let normA = 0
      let normB = 0
      for (let i = 0; i < n; i++) {
        dot += query[i]! * vector[i]!
        normA += query[i]! * query[i]!
        normB += vector[i]! * vector[i]!
      }
      const denom = Math.sqrt(normA) * Math.sqrt(normB)
      return { id: row.id, score: denom === 0 ? 0 : dot / denom }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.floor(limit)))
}

export function createInlineReadDb(db: Database): ReadDb {
  return {
    all: async <T>(sql: string, params: readonly unknown[] = []) => db.prepare(sql).all(...params) as T[],
    get: async <T>(sql: string, params: readonly unknown[] = []) => db.prepare(sql).get(...params) as T | undefined,
    vectorTopK: async (request) => cosineTopK(
      db.prepare(request.sql).all(...(request.params ?? [])) as Array<{ id: number; embedding: Buffer }>,
      request.query,
      request.limit,
    ),
    close: async () => {},
  }
}

// Runs as CommonJS in the child (`node -e`). Kept as a string so the same code
// loads from `src` under vitest and from `dist` in production without a build
// step for a second entry point. The scoring must stay identical to cosineTopK.
const WORKER_SOURCE = String.raw`
'use strict'
process.title = 'offtangent-db-read'
const workerData = JSON.parse(process.env.DB_READ_WORKER_CONFIG)
const Database = require(workerData.driverPath)
const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true })
db.pragma('cache_size = -' + workerData.cacheKib)
db.pragma('temp_store = MEMORY')

const statements = new Map()
function statement(sql) {
  let stmt = statements.get(sql)
  if (!stmt) {
    if (statements.size >= 64) statements.clear()
    stmt = db.prepare(sql)
    statements.set(sql, stmt)
  }
  return stmt
}

const vectorCaches = new Map()
function loadVectors(message) {
  const key = message.sql + '\u0000' + JSON.stringify(message.params)
  const cached = vectorCaches.get(key)
  const now = Date.now()
  if (cached && cached.epoch === message.epoch && now - cached.loadedAt < workerData.vectorCacheTtlMs) return cached
  const rows = statement(message.sql).all(...message.params)
  const ids = new Array(rows.length)
  const vectors = new Array(rows.length)
  for (let r = 0; r < rows.length; r++) {
    const blob = rows[r].embedding
    ids[r] = rows[r].id
    vectors[r] = new Float32Array(new Uint8Array(blob).buffer, 0, Math.floor(blob.length / 4))
  }
  const entry = { epoch: message.epoch, loadedAt: now, ids, vectors }
  if (vectorCaches.size >= 4) vectorCaches.clear()
  vectorCaches.set(key, entry)
  return entry
}

function vectorTopK(message) {
  const { ids, vectors } = loadVectors(message)
  const query = message.query
  const hits = new Array(ids.length)
  for (let r = 0; r < ids.length; r++) {
    const vector = vectors[r]
    const n = Math.min(query.length, vector.length)
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < n; i++) {
      dot += query[i] * vector[i]
      normA += query[i] * query[i]
      normB += vector[i] * vector[i]
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB)
    hits[r] = { id: ids[r], score: denom === 0 ? 0 : dot / denom }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.floor(message.limit)))
}

process.on('disconnect', () => process.exit(0))
process.on('message', (message) => {
  try {
    let result
    if (message.op === 'vectorTopK') result = vectorTopK(message)
    else if (message.op === 'get') result = statement(message.sql).get(...message.params)
    else result = statement(message.sql).all(...message.params)
    process.send({ id: message.id, ok: true, result })
  } catch (err) {
    process.send({ id: message.id, ok: false, error: String(err && err.message ? err.message : err) })
  }
})
`

/** Blobs cross the process boundary as plain Uint8Array; hand out Buffers like the inline path. */
function restoreBuffers(result: unknown): unknown {
  const fix = (row: unknown): void => {
    if (!row || typeof row !== 'object') return
    const record = row as Record<string, unknown>
    for (const key in record) {
      const value = record[key]
      if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
        record[key] = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      }
    }
  }
  if (Array.isArray(result)) result.forEach(fix)
  else fix(result)
  return result
}

function runOnFallback(fallback: ReadDb, message: Record<string, unknown>): Promise<unknown> {
  const sql = message.sql as string
  const params = message.params as unknown[]
  if (message.op === 'vectorTopK') {
    return fallback.vectorTopK({
      sql,
      params,
      query: message.query as Float32Array,
      limit: message.limit as number,
      epoch: message.epoch as number,
    })
  }
  return message.op === 'get' ? fallback.get(sql, params) : fallback.all(sql, params)
}

export interface ReadPoolOptions {
  dbPath: string
  size?: number
  defaultTimeoutMs?: number
  slowLogMs?: number
  /** Page cache per reader connection, in KiB. */
  cacheKib?: number
  /**
   * Takes over a job whose worker crashed, and every job once workers keep
   * crashing, so a broken worker setup degrades to blocking reads instead of
   * failing them. SQL errors and timeouts are never retried here.
   */
  fallback?: ReadDb
  /** Called with the pid of every reader process that starts. */
  onWorkerStart?: (pid: number) => void
  logger?: Pick<typeof console, 'log' | 'warn'>
}

interface Job {
  id: number
  message: Record<string, unknown>
  label: string
  timeoutMs: number
  pinned: boolean
  enqueuedAt: number
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

interface Slot {
  worker: ChildProcess | null
  job: Job | null
  timer: NodeJS.Timeout | null
  startedAt: number
}

export function createReadDbPool(options: ReadPoolOptions): ReadDb {
  const size = Math.max(1, Math.floor(options.size ?? 2))
  const defaultTimeoutMs = options.defaultTimeoutMs ?? READ_QUERY_DEFAULT_TIMEOUT_MS
  const slowLogMs = options.slowLogMs ?? READ_QUERY_SLOW_LOG_MS
  const logger = options.logger ?? console
  const driverPath = createRequire(import.meta.url).resolve('better-sqlite3')
  const slots: Slot[] = Array.from({ length: size }, () => ({ worker: null, job: null, timer: null, startedAt: 0 }))
  const queue: Job[] = []
  let nextId = 1
  let closed = false
  let consecutiveCrashes = 0
  const MAX_CONSECUTIVE_CRASHES = 3

  function crashed(slot: Slot, err: Error): void {
    consecutiveCrashes++
    logger.warn(`[db-read] reader failed (${err.message})${consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES && options.fallback ? '; reads continue on the main connection' : ''}`)
    const job = slot.job
    if (!job || !options.fallback) {
      settle(slot, { ok: false, error: err })
      return
    }
    runOnFallback(options.fallback, job.message).then(
      result => settle(slot, { ok: true, result }),
      error => settle(slot, { ok: false, error: error instanceof Error ? error : new Error(String(error)) }),
    )
  }

  function settle(slot: Slot, outcome: { ok: true; result: unknown } | { ok: false; error: Error }): void {
    const job = slot.job
    if (!job) return
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    slot.job = null
    const ranMs = Date.now() - slot.startedAt
    const waitedMs = slot.startedAt - job.enqueuedAt
    if (ranMs >= slowLogMs || waitedMs >= slowLogMs) {
      logger.log(`[db-read] ${job.label} took ${ranMs} ms (queued ${waitedMs} ms)`)
    }
    if (outcome.ok) job.resolve(outcome.result)
    else job.reject(outcome.error)
    dispatch()
  }

  function retire(slot: Slot): void {
    const worker = slot.worker
    slot.worker = null
    if (worker) {
      worker.removeAllListeners()
      worker.kill('SIGKILL')
    }
  }

  // A reader keeps the parent alive only while it works on a job.
  function hold(worker: ChildProcess, busy: boolean): void {
    const channel = worker.channel as { ref?: () => void; unref?: () => void } | null | undefined
    if (busy) {
      worker.ref()
      channel?.ref?.()
    } else {
      worker.unref()
      channel?.unref?.()
    }
  }

  function start(slot: Slot): ChildProcess {
    const worker = spawn(process.execPath, ['-e', WORKER_SOURCE], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
      env: {
        ...process.env,
        DB_READ_WORKER_CONFIG: JSON.stringify({
          driverPath,
          dbPath: options.dbPath,
          cacheKib: Math.max(2000, Math.floor(options.cacheKib ?? 65_536)),
          vectorCacheTtlMs: VECTOR_CACHE_TTL_MS,
        }),
      },
    })
    if (worker.pid !== undefined) options.onWorkerStart?.(worker.pid)
    worker.on('message', (reply: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      if (!slot.job || slot.job.id !== reply.id) return
      consecutiveCrashes = 0
      hold(worker, false)
      if (reply.ok) settle(slot, { ok: true, result: restoreBuffers(reply.result) })
      else settle(slot, { ok: false, error: new Error(reply.error ?? 'database read failed') })
    })
    worker.on('error', (err) => {
      retire(slot)
      crashed(slot, err instanceof Error ? err : new Error(String(err)))
    })
    worker.on('exit', (code, signal) => {
      if (slot.worker !== worker) return
      slot.worker = null
      crashed(slot, new Error(`database read process exited (${signal ?? code})`))
    })
    slot.worker = worker
    return worker
  }

  function run(slot: Slot, job: Job): void {
    slot.job = job
    slot.startedAt = Date.now()
    slot.timer = setTimeout(() => {
      logger.warn(`[db-read] ${job.label} cancelled after ${job.timeoutMs} ms`)
      retire(slot)
      settle(slot, { ok: false, error: new ReadQueryTimeoutError(job.label, job.timeoutMs) })
    }, job.timeoutMs)
    slot.timer.unref?.()
    try {
      const worker = slot.worker ?? start(slot)
      hold(worker, true)
      worker.send({ ...job.message, id: job.id })
    } catch (err) {
      retire(slot)
      crashed(slot, err instanceof Error ? err : new Error(String(err)))
    }
  }

  function dispatch(): void {
    for (let i = 0; i < queue.length;) {
      const job = queue[i]!
      // Vector jobs stay on slot 0 so only one worker holds the matrix.
      const slot = job.pinned ? (slots[0]!.job ? undefined : slots[0]) : slots.find(s => !s.job)
      if (!slot) {
        i++
        continue
      }
      queue.splice(i, 1)
      run(slot, job)
    }
  }

  function submit<T>(message: Record<string, unknown>, queryOptions: ReadQueryOptions | undefined, pinned = false): Promise<T> {
    if (closed) return Promise.reject(new Error('database read pool is closed'))
    if (options.fallback && consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
      return runOnFallback(options.fallback, message) as Promise<T>
    }
    return new Promise<T>((resolve, reject) => {
      queue.push({
        id: nextId++,
        message,
        label: queryOptions?.label ?? 'query',
        timeoutMs: queryOptions?.timeoutMs ?? defaultTimeoutMs,
        pinned,
        enqueuedAt: Date.now(),
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      dispatch()
    })
  }

  return {
    all: (sql, params = [], queryOptions) => submit({ op: 'all', sql, params: [...params] }, queryOptions),
    get: (sql, params = [], queryOptions) => submit({ op: 'get', sql, params: [...params] }, queryOptions),
    vectorTopK: (request, queryOptions) => submit({
      op: 'vectorTopK',
      sql: request.sql,
      params: [...(request.params ?? [])],
      query: request.query,
      limit: request.limit,
      epoch: request.epoch,
    }, queryOptions, true),
    close: async () => {
      closed = true
      const err = new Error('database read pool is closed')
      for (const job of queue.splice(0)) job.reject(err)
      for (const slot of slots) {
        retire(slot)
        settle(slot, { ok: false, error: err })
      }
    },
  }
}

const attached = new WeakMap<Database, ReadDb>()
const inline = new WeakMap<Database, ReadDb>()

/** Worker count from `DB_READ_WORKERS` (0 disables the pool). */
export function configuredReadWorkerCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DB_READ_WORKERS
  if (raw === undefined || raw.trim() === '') return 2
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, 8) : 2
}

/**
 * Start worker-backed reads for this connection. A no-op for in-memory
 * databases and when `DB_READ_WORKERS=0`; `readDbFor` then stays inline.
 */
export function attachReadPool(db: Database, options: Omit<ReadPoolOptions, 'dbPath'> = {}): ReadDb {
  const existing = attached.get(db)
  if (existing) return existing
  const size = options.size ?? configuredReadWorkerCount()
  if (db.memory || size === 0) return readDbFor(db)
  const pool = createReadDbPool({ fallback: createInlineReadDb(db), ...options, size, dbPath: db.name })
  attached.set(db, pool)
  return pool
}

export async function detachReadPool(db: Database): Promise<void> {
  const pool = attached.get(db)
  attached.delete(db)
  await pool?.close()
}

export function readDbFor(db: Database): ReadDb {
  const pool = attached.get(db)
  if (pool) return pool
  let fallback = inline.get(db)
  if (!fallback) {
    fallback = createInlineReadDb(db)
    inline.set(db, fallback)
  }
  return fallback
}
