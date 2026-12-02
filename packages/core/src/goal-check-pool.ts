/**
 * Goal-mode check/evaluator pool (spec §10 "Slots").
 *
 * A check and the evaluator call hold no agent slot, but they count against a
 * small pool of their own (`tasks.goal.maxConcurrentChecks`, default 1,
 * because checks are RAM-heavy). The limit is read per acquire, so a changed
 * setting takes effect without a restart. Waiting honours the abort signal
 * (cancel_task during the wait ends the wait, nothing runs).
 */

import { GOAL_MAX_CONCURRENT_CHECKS_DEFAULT, normalizeMaxConcurrentChecks } from './goal-params.js'

export { normalizeMaxConcurrentChecks }

export class GoalPoolAbortedError extends Error {
  constructor() {
    super('goal check pool: aborted while waiting')
    this.name = 'GoalPoolAbortedError'
  }
}

export interface GoalCheckPool {
  /** Runs `fn` once a pool slot is free. Rejects with GoalPoolAbortedError when `signal` aborts during the wait. */
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>
  /** Current number of running jobs (for tests/diagnostics). */
  readonly active: number
  /** Current number of waiting jobs. */
  readonly waiting: number
}

export function createGoalCheckPool(getLimit: () => number): GoalCheckPool {
  let active = 0
  const queue: Array<{ wake: () => void }> = []

  const limit = (): number => {
    try {
      return normalizeMaxConcurrentChecks(getLimit())
    } catch {
      return GOAL_MAX_CONCURRENT_CHECKS_DEFAULT
    }
  }

  const pump = (): void => {
    while (queue.length > 0 && active < limit()) {
      const next = queue.shift()!
      active++
      next.wake()
    }
  }

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(new GoalPoolAbortedError())
    if (queue.length === 0 && active < limit()) {
      active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const entry = {
        wake: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      const onAbort = (): void => {
        const i = queue.indexOf(entry)
        if (i >= 0) queue.splice(i, 1)
        reject(new GoalPoolAbortedError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(entry)
    })
  }

  return {
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal)
      try {
        return await fn()
      } finally {
        active--
        pump()
      }
    },
    get active() {
      return active
    },
    get waiting() {
      return queue.length
    },
  }
}
