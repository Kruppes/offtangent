// getNextRunTime around DST in Europe/Berlin (plan scheduler-catchup, review 1 M4).
process.env.TZ = 'Europe/Berlin'

import { describe, it, expect } from 'vitest'
import { parseCronExpression, getNextRunTime, getNextRunTimeRaw } from './cron-parser.js'

describe('getNextRunTime: repeated local hour (fall back 25.10.2026)', () => {
  it('from inside the repeated hour it returns the next future slot, not the past first occurrence', () => {
    const f = parseCronExpression('30 2 * * *')
    const after = new Date('2026-10-25T02:10:00+01:00') // second 02:10 (CET)
    expect(getNextRunTimeRaw(f, after)!.getTime()).toBeLessThanOrEqual(after.getTime()) // the old bug: past instant
    expect(getNextRunTime(f, after)!.toISOString()).toBe('2026-10-26T01:30:00.000Z')
  })

  it('before the repeated hour the slot is the first 02:30 (CEST), as before', () => {
    const f = parseCronExpression('30 2 * * *')
    expect(getNextRunTime(f, new Date('2026-10-25T01:00:00+02:00'))!.toISOString()).toBe('2026-10-25T00:30:00.000Z')
    expect(getNextRunTime(f, new Date('2026-10-25T02:30:00+02:00'))!.toISOString()).toBe('2026-10-26T01:30:00.000Z')
  })

  it('punctual behaviour unchanged: equals the plain search whenever that returns a future instant', () => {
    const exprs = ['30 2 * * *', '*/15 * * * *', '0 * * * *', '20 8 * * 1-5', '0 3 * * *', '5 23 * * 1-5', '0 9 10 10 *']
    const ranges: Array<[string, string]> = [
      ['2026-10-24T20:00:00Z', '2026-10-25T06:00:00Z'], // fall back
      ['2026-03-28T20:00:00Z', '2026-03-29T06:00:00Z'], // spring forward
      ['2026-11-18T00:00:00Z', '2026-11-21T00:00:00Z'], // ordinary days
    ]
    let compared = 0
    for (const e of exprs) {
      const f = parseCronExpression(e)
      for (const [a, b] of ranges) {
        for (let t = Date.parse(a); t < Date.parse(b); t += 7 * 60_000 + 13_000) {
          const after = new Date(t)
          const raw = getNextRunTimeRaw(f, after)
          if (raw && raw.getTime() <= t) continue // the guarded case
          expect(getNextRunTime(f, after)?.getTime()).toBe(raw?.getTime())
          compared++
        }
      }
    }
    expect(compared).toBeGreaterThan(3000)
  })
})
