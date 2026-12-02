import { Worker } from 'node:worker_threads'

/**
 * Names the code that holds the event loop. A worker thread watches a
 * heartbeat the main thread writes on a timer; when it stays silent the worker
 * pauses the main thread through the inspector, logs the JavaScript call
 * stack (function names and source positions only, no values) and resumes it.
 *
 * A stall inside native code (a long SQLite call) is reported with the frame
 * that made the call, as soon as that call returns to JavaScript.
 */

export interface EventLoopWatchdogOptions {
  /** Silence after which a stall is reported. */
  thresholdMs?: number
  heartbeatMs?: number
  maxFrames?: number
  /**
   * Receives the reports on the main thread, i.e. only once the stall is
   * over. Without it the worker writes to stderr itself, which also works
   * while the main thread never returns.
   */
  logger?: Pick<typeof console, 'warn'>
}

export interface EventLoopWatchdog {
  stop: () => Promise<void>
}

const EVENT_LOOP_STALL_THRESHOLD_MS = 5_000

const WORKER_SOURCE = String.raw`
'use strict'
const { parentPort, workerData } = require('node:worker_threads')
const inspector = require('node:inspector')
const fs = require('node:fs')
const beats = new Int32Array(workerData.shared)
const { thresholdMs, heartbeatMs, maxFrames } = workerData

let lastBeat = Atomics.load(beats, 0)
let lastChange = Date.now()
let reported = false
let capturing = false

function report(message) {
  if (!workerData.direct) {
    parentPort.postMessage(message)
    return
  }
  let text
  if (message.type === 'recovered') text = '[event-loop] stall ended after ' + Math.round(message.stalledMs) + ' ms'
  else if (message.lines && message.lines.length > 0) text = '[event-loop] blocked for ' + Math.round(message.stalledMs) + ' ms, main thread at:\n  ' + message.lines.join('\n  ')
  else text = '[event-loop] blocked for ' + Math.round(message.stalledMs) + ' ms, no stack available' + (message.error ? ' (' + message.error + ')' : '')
  // Synchronous on the file descriptor: process.stderr of a worker is relayed
  // by the main thread, which is the one that is stuck.
  try { fs.writeSync(2, text + '\n') } catch {}
}

function captureStack(stalledMs) {
  capturing = true
  const session = new inspector.Session()
  let done = false
  const finish = (lines) => {
    if (done) return
    done = true
    capturing = false
    try { session.post('Debugger.disable') } catch {}
    try { session.disconnect() } catch {}
    report({ type: 'stall', stalledMs, lines })
  }
  try {
    session.connectToMainThread()
  } catch (err) {
    capturing = false
    report({ type: 'stall', stalledMs, lines: null, error: String(err && err.message ? err.message : err) })
    return
  }
  const scriptUrls = new Map()
  session.on('Debugger.scriptParsed', (event) => {
    if (event.params.url) scriptUrls.set(event.params.scriptId, event.params.url)
  })
  session.on('Debugger.paused', (event) => {
    const lines = (event.params.callFrames || []).slice(0, maxFrames).map((frame) => {
      const url = frame.url || scriptUrls.get(frame.location.scriptId)
      const where = url ? url.replace(/^file:\/\//, '') : '<unknown>'
      return (frame.functionName || '(anonymous)') + ' ' + where + ':' + (frame.location.lineNumber + 1)
    })
    session.post('Debugger.resume', () => finish(lines))
  })
  session.post('Debugger.enable', () => session.post('Debugger.pause'))
  // The pause lands when the main thread next runs JavaScript; give up after a
  // while so a later stall can still be reported.
  setTimeout(() => finish(null), 60000).unref()
}

setInterval(() => {
  const beat = Atomics.load(beats, 0)
  const now = Date.now()
  if (beat !== lastBeat) {
    if (reported) report({ type: 'recovered', stalledMs: now - lastChange })
    lastBeat = beat
    lastChange = now
    reported = false
    return
  }
  if (!reported && !capturing && now - lastChange >= thresholdMs) {
    reported = true
    captureStack(now - lastChange)
  }
}, heartbeatMs)
`

export function startEventLoopWatchdog(options: EventLoopWatchdogOptions = {}): EventLoopWatchdog {
  const thresholdMs = options.thresholdMs ?? EVENT_LOOP_STALL_THRESHOLD_MS
  const heartbeatMs = options.heartbeatMs ?? Math.max(20, Math.min(250, Math.floor(thresholdMs / 10)))
  const logger = options.logger
  const shared = new SharedArrayBuffer(4)
  const beats = new Int32Array(shared)

  const heartbeat = setInterval(() => { Atomics.add(beats, 0, 1) }, heartbeatMs)
  heartbeat.unref?.()

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { shared, thresholdMs, heartbeatMs, maxFrames: options.maxFrames ?? 30, direct: !logger },
  })
  worker.unref()
  worker.on('message', (message: { type: string; stalledMs: number; lines?: string[] | null; error?: string }) => {
    if (!logger) return
    if (message.type === 'recovered') {
      logger.warn(`[event-loop] stall ended after ${Math.round(message.stalledMs)} ms`)
      return
    }
    if (message.lines && message.lines.length > 0) {
      logger.warn(`[event-loop] blocked for ${Math.round(message.stalledMs)} ms, main thread at:\n  ${message.lines.join('\n  ')}`)
    } else {
      logger.warn(`[event-loop] blocked for ${Math.round(message.stalledMs)} ms, no stack available${message.error ? ` (${message.error})` : ''}`)
    }
  })
  worker.on('error', (err) => {
    (logger ?? console).warn(`[event-loop] watchdog stopped (${err.message})`)
  })

  return {
    stop: async () => {
      clearInterval(heartbeat)
      worker.removeAllListeners()
      await worker.terminate()
    },
  }
}
