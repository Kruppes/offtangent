import { afterEach, describe, expect, it } from 'vitest'
import { startEventLoopWatchdog, type EventLoopWatchdog } from './event-loop-watchdog.js'

function holdTheLoopHere(ms: number): number {
  const until = Date.now() + ms
  let spins = 0
  while (Date.now() < until) spins++
  return spins
}

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('event-loop watchdog', () => {
  let watchdog: EventLoopWatchdog | null = null

  afterEach(async () => {
    await watchdog?.stop()
    watchdog = null
  })

  it('reports the blocking function once per stall and the recovery', async () => {
    const warnings: string[] = []
    watchdog = startEventLoopWatchdog({ thresholdMs: 200, logger: { warn: (m: string) => { warnings.push(m) } } })
    await settle(150)

    holdTheLoopHere(900)
    await settle(300)

    const blocked = warnings.filter(w => w.includes('blocked for'))
    expect(blocked).toHaveLength(1)
    expect(blocked[0]).toContain('holdTheLoopHere')
    expect(blocked[0]).toContain('event-loop-watchdog.test')
    expect(warnings.some(w => w.includes('stall ended after'))).toBe(true)
  })

  it('stays silent while the loop is responsive and reports a second stall', async () => {
    const warnings: string[] = []
    watchdog = startEventLoopWatchdog({ thresholdMs: 200, logger: { warn: (m: string) => { warnings.push(m) } } })
    await settle(500)
    expect(warnings).toEqual([])

    holdTheLoopHere(600)
    await settle(300)
    holdTheLoopHere(600)
    await settle(300)
    expect(warnings.filter(w => w.includes('blocked for'))).toHaveLength(2)
  })
})
