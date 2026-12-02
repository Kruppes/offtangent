/**
 * Execution chain per strand (incident 2026-11-22).
 *
 * Every user turn of the persona `main` ran in ONE FIFO across all strands:
 * the TurnRunner chained turns per user+persona although AgentCore's queue
 * and runtime are per strand since 5c9cc1c6. A turn that waited for task
 * injections of its own strand then blocked every other strand (head-of-line
 * blocking, waits up to 52 min).
 *
 * These tests pin the intended order:
 * - two strands of one persona run side by side;
 * - one strand stays strictly serial;
 * - a strand turn that is stuck (e.g. waiting for its own injections) does
 *   not hold up another strand;
 * - a turn without an explicit strand (a caller that leaves the session to
 *   the agent) is a persona-wide barrier, as before the fix.
 *
 * The `review 2026-11-22` block pins the findings of the independent review
 * of the fix (replay per strand, steer vs. barrier, recovered steers, a
 * throwing observer, one strand per turn).
 */
import { describe, it, expect, vi } from 'vitest'
import { initDatabase } from './database.js'
import { TurnRunner } from './turn-runner.js'
import type { TurnAgentLike, TurnEvent } from './turn-runner.js'
import type { Database } from './database.js'

const USER_ID = 7
const A = 'strand-a'
const B = 'strand-b'

function freshDb(): Database {
  const db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(USER_ID, 'tester', 'x')
  return db
}

/**
 * Event-driven wait (review 2026-11-22, flake point): every agent log line
 * and every runner event calls `notify()`, which re-checks the waiting
 * predicates. No own deadline that a loaded CI box could miss; a predicate
 * that never becomes true fails through the vitest test timeout.
 */
const waiters = new Set<() => void>()
function notify(): void {
  for (const check of [...waiters]) check()
}
function waitFor(predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const check = () => {
      if (!predicate()) return
      waiters.delete(check)
      resolve()
    }
    waiters.add(check)
  })
}

/**
 * Grace period for NEGATIVE checks ("has not started"). A slow machine can
 * only make such a check pass too easily, never fail a correct run.
 */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 30))

/**
 * Agent whose turns are keyed by their text; each turn blocks until
 * `release(text)`. `log` records `start:<text>` / `end:<text>`.
 */
function gatedAgent() {
  const gates = new Map<string, () => void>()
  const waits = new Map<string, Promise<void>>()
  const log: string[] = []
  const sessions: Array<string | undefined> = []
  const gate = (text: string) => {
    if (!waits.has(text)) waits.set(text, new Promise<void>((resolve) => { gates.set(text, resolve) }))
    return waits.get(text)!
  }
  const agent: TurnAgentLike = {
    sendMessage: async function* (_u, text, _s, _a, _agentId, sessionId) {
      log.push(`start:${text}`)
      sessions.push(sessionId)
      notify()
      await gate(text)
      yield { type: 'text', text: `re ${text}` }
      yield { type: 'done' }
      log.push(`end:${text}`)
      notify()
    },
    abort: vi.fn(),
  }
  return {
    agent,
    log,
    sessions,
    release: (text: string) => { gate(text); gates.get(text)!() },
  }
}

function setup() {
  const db = freshDb()
  const g = gatedAgent()
  const runner = new TurnRunner({ db, getAgent: () => g.agent })
  const events: TurnEvent[] = []
  runner.subscribe(USER_ID, (e) => { events.push(e); notify() })
  const ends = () => events.filter(e => e.type === 'turn_end').length
  return { db, runner, events, ends, ...g }
}

describe('TurnRunner execution chain per strand', () => {
  it('runs two strands of the same persona side by side', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, agentId: 'main', text: 'b1' })
    await waitFor(() => log.includes('start:b1'))
    // b1 started while a1 is still blocked.
    expect(log).toEqual(['start:a1', 'start:b1'])

    release('b1')
    await waitFor(() => log.includes('end:b1'))
    expect(log).not.toContain('end:a1')
    release('a1')
    await waitFor(() => ends() === 2)
  })

  it('keeps one strand strictly serial', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1' })
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a2' })
    await waitFor(() => log.includes('start:a1'))
    await tick()
    expect(log).toEqual(['start:a1'])

    release('a2') // releasing the later turn first must not let it overtake
    await tick()
    expect(log).toEqual(['start:a1'])

    release('a1')
    await waitFor(() => ends() === 2)
    expect(log).toEqual(['start:a1', 'end:a1', 'start:a2', 'end:a2'])
  })

  it('a stuck strand (its turn waits for its own injections) does not block another strand — no head-of-line blocking', async () => {
    const { runner, log, release, ends } = setup()
    // Reproduces 2026-11-22: strand A has a running turn and a queued second
    // turn that would wait behind A's injections; B arrives afterwards.
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1' })
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a2' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, agentId: 'main', text: 'b1' })

    await waitFor(() => log.includes('start:b1'))
    release('b1')
    await waitFor(() => log.includes('end:b1'))
    // B finished while A is still stuck on its first turn.
    expect(log).toEqual(['start:a1', 'start:b1', 'end:b1'])

    release('a1')
    release('a2')
    await waitFor(() => ends() === 3)
    expect(log.indexOf('start:a2')).toBeGreaterThan(log.indexOf('end:a1'))
  })

  it('a turn without explicit strand is a persona-wide barrier: waits for all strands, later strand turns wait for it', async () => {
    const { runner, log, release, ends, sessions } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, agentId: 'main', text: 'b1' })
    // Telegram-style: no explicit strand, the agent resolves its session.
    runner.startTurn({ userId: USER_ID, sessionId: 'tg-session', agentId: 'main', text: 'tg' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, agentId: 'main', text: 'b2' })
    await waitFor(() => log.includes('start:b1'))
    await tick()
    expect(log).toEqual(['start:a1', 'start:b1'])

    release('b1')
    await waitFor(() => log.includes('end:b1'))
    await tick()
    // tg still waits for a1; b2 waits for the barrier.
    expect(log).toEqual(['start:a1', 'start:b1', 'end:b1'])

    release('a1')
    await waitFor(() => log.includes('start:tg'))
    await tick()
    expect(log).not.toContain('start:b2')

    release('tg')
    release('b2')
    await waitFor(() => ends() === 4)
    expect(log.indexOf('start:b2')).toBeGreaterThan(log.indexOf('end:tg'))
    // The legacy turn reached the agent without a strand id.
    expect(sessions[log.filter(l => l.startsWith('start:')).indexOf('start:tg')]).toBeUndefined()
  })

  it('other personas and other users stay independent', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1' })
    runner.startTurn({ userId: USER_ID, sessionId: 'tg', agentId: 'coder', text: 'coder-legacy' })
    await waitFor(() => log.includes('start:coder-legacy'))
    expect(log).toEqual(['start:a1', 'start:coder-legacy'])
    release('a1')
    release('coder-legacy')
    await waitFor(() => ends() === 2)
  })

  it('submitUserMessage into strand B while strand A runs starts B at once (no queue, no steer into A)', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1' })
    await waitFor(() => log.includes('start:a1'))
    const submitted = runner.submitUserMessage({ userId: USER_ID, sessionId: B, explicitSessionId: B, agentId: 'main', text: 'b1' })
    expect(submitted.mode).toBe('started')
    await waitFor(() => log.includes('start:b1'))

    // Same strand while its turn runs: still queued (or steered), never started.
    const again = runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a2', attachments: [] , turnModelOverride: { provider: 'x', model: 'y' } as never })
    expect(again.mode).toBe('queued')

    release('a1')
    release('b1')
    release('a2')
    await waitFor(() => ends() === 3)
  })

  it('a strand with a per-turn model override runs parallel to another strand; each turn keeps its own start model', async () => {
    const db = freshDb()
    const g = gatedAgent()
    const overrides: Array<{ text: string; override: unknown }> = []
    const agent: TurnAgentLike = {
      sendMessage: (u, text, s, a, agentId, sessionId, turnModelOverride, ...rest) => {
        overrides.push({ text, override: turnModelOverride ?? null })
        return g.agent.sendMessage(u, text, s, a, agentId, sessionId, turnModelOverride, ...rest)
      },
      abort: vi.fn(),
    }
    const GLOBAL = { providerId: 'anthropic', modelId: 'global-model', source: 'global' }
    const OVERRIDE = { providerId: 'openai', modelId: 'override-model' }
    const runner = new TurnRunner({
      db,
      getAgent: () => agent,
      // The real resolver ranks the per-turn override above everything else.
      resolveStartModel: ({ turnOverride }) => turnOverride ? { ...turnOverride, source: 'turn' } : { ...GLOBAL },
    })
    const starts: Array<{ sessionId: string; model: unknown }> = []
    let turnEnds = 0
    runner.subscribe(USER_ID, (e) => {
      if (e.type === 'turn_start') starts.push({ sessionId: e.sessionId, model: runner.getRunningTurnModel(USER_ID, e.sessionId) })
      if (e.type === 'turn_end') turnEnds++
      notify()
    })

    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, agentId: 'main', text: 'a1', turnModelOverride: OVERRIDE })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, agentId: 'main', text: 'b1' })
    await waitFor(() => g.log.includes('start:a1') && g.log.includes('start:b1'))
    // Both strands are in the agent at the same time.
    expect(g.log).toEqual(['start:a1', 'start:b1'])

    // Each running turn reports the model frozen at its own start.
    expect(runner.getRunningTurnModel(USER_ID, A)).toEqual({ ...OVERRIDE, source: 'turn' })
    expect(runner.getRunningTurnModel(USER_ID, B)).toEqual(GLOBAL)
    expect(starts).toEqual([
      { sessionId: A, model: { ...OVERRIDE, source: 'turn' } },
      { sessionId: B, model: GLOBAL },
    ])
    // The override reaches only strand A's agent call.
    expect(overrides).toEqual([
      { text: 'a1', override: OVERRIDE },
      { text: 'b1', override: null },
    ])
    expect(runner.getTurnModelOverride(USER_ID, A)).toEqual(OVERRIDE)
    expect(runner.getTurnModelOverride(USER_ID, B)).toBeNull()

    g.release('b1')
    g.release('a1')
    // The runner's turn_end, not the agent's last log line: the turn is
    // finished (and its model released) only after the runner closed it.
    await waitFor(() => turnEnds === 2)
    expect(runner.getRunningTurnModel(USER_ID, A)).toBeNull()
  })
})

describe('review 2026-11-22: ordering, replay and robustness', () => {
  it('finding 2: a steer into strand A is refused while an earlier persona barrier waits (reviewer test)', async () => {
    const { runner, agent, log, release, ends } = setup()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'running' })
    await waitFor(() => log.includes('start:running'))
    runner.startTurn({ userId: USER_ID, sessionId: B, text: 'barrier' })
    const offer = runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: A, text: 'later message', messageId: null })
    expect(offer).toEqual({ accepted: false, reason: 'turn_queued' })
    expect(agent.offerSteer).not.toHaveBeenCalled()
    release('running')
    release('barrier')
    await waitFor(() => ends() === 2)
  })

  it('finding 2: submitUserMessage falls back to a queued turn that runs after the earlier barrier', async () => {
    const { runner, agent, log, release, ends } = setup()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'running' })
    await waitFor(() => log.includes('start:running'))
    runner.startTurn({ userId: USER_ID, sessionId: B, text: 'barrier' })
    const submitted = runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'later' })
    expect(submitted.mode).toBe('queued')
    expect(agent.offerSteer).not.toHaveBeenCalled()

    release('running')
    await waitFor(() => log.includes('start:barrier'))
    await tick()
    expect(log).not.toContain('start:later')
    release('barrier')
    release('later')
    await waitFor(() => ends() === 3)
    expect(log.filter(l => l.startsWith('start:'))).toEqual(['start:running', 'start:barrier', 'start:later'])
  })

  it('finding 2: without a waiting barrier the steer into the running strand turn is still offered', async () => {
    const { runner, agent, log, release, ends } = setup()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'other strand' })
    await waitFor(() => log.includes('start:running') && log.includes('start:other strand'))
    const offer = runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: A, text: 'steer', messageId: null })
    expect(offer.accepted).toBe(true)
    expect(agent.offerSteer).toHaveBeenCalledTimes(1)
    release('running')
    release('other strand')
    await waitFor(() => ends() === 2)
  })

  it('finding 1: a new subscriber gets the replay of BOTH live parallel strands (reviewer test)', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'running-a' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'running-b' })
    await waitFor(() => log.includes('start:running-a') && log.includes('start:running-b'))
    const replayed: TurnEvent[] = []
    runner.subscribe(USER_ID, e => { if (e.replay) replayed.push(e) })
    // One bracketed replay per strand, never interleaved, each event names its strand.
    expect(replayed.filter(e => e.type === 'turn_start').map(e => e.sessionId)).toEqual([A, B])
    const firstB = replayed.findIndex(e => e.sessionId === B)
    expect(replayed.slice(0, firstB).every(e => e.sessionId === A)).toBe(true)
    expect(replayed.slice(firstB).every(e => e.sessionId === B)).toBe(true)
    release('running-a')
    release('running-b')
    await waitFor(() => ends() === 2)
  })

  it('finding 1: after both parallel strands finished, a reconnect inside the retention window replays each strand once', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'done-a' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'done-b' })
    await waitFor(() => log.includes('start:done-a') && log.includes('start:done-b'))
    release('done-a')
    release('done-b')
    await waitFor(() => ends() === 2)
    const replayed: TurnEvent[] = []
    runner.subscribe(USER_ID, e => { if (e.replay) replayed.push(e) })
    expect(replayed.filter(e => e.type === 'turn_start').map(e => e.sessionId)).toEqual([A, B])
    expect(replayed.filter(e => e.type === 'turn_end').map(e => e.sessionId)).toEqual([A, B])
  })

  it('finding 4: a recovered steer joins its own strand chain and runs parallel to another strand', async () => {
    const { db, runner, log, release, ends, sessions } = setup()
    db.prepare("INSERT INTO sessions (id, user_id, agent_id, source) VALUES (?, ?, 'main', 'web')").run(B, USER_ID)
    const row = Number(db.prepare(
      "INSERT INTO chat_messages (session_id, user_id, role, content, agent_id, metadata) VALUES (?, ?, 'user', 'lost steer', 'main', ?)",
    ).run(B, USER_ID, JSON.stringify({ steer: true, turnId: 'old-turn' })).lastInsertRowid)
    expect(row).toBeGreaterThan(0)

    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a1' })
    await waitFor(() => log.includes('start:a1'))
    expect(runner.recoverUndeliveredSteers()).toBe(1)
    // Not a persona barrier: it starts while strand A still runs ...
    await waitFor(() => log.includes('start:lost steer'))
    // ... in exactly its own strand.
    expect(sessions[1]).toBe(B)
    // ... and a later strand-A turn is not held up behind it.
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a2' })
    release('a1')
    await waitFor(() => log.includes('start:a2'))
    expect(log).not.toContain('end:lost steer')
    release('lost steer')
    release('a2')
    await waitFor(() => ends() === 3)
  })

  it('finding 5: a throwing onTurnStart observer neither wedges the turn nor its strand', async () => {
    const db = freshDb()
    const g = gatedAgent()
    const runner = new TurnRunner({ db, getAgent: () => g.agent, onTurnStart: () => { throw new Error('observer down') } })
    const events: TurnEvent[] = []
    runner.subscribe(USER_ID, (e) => { events.push(e); notify() })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'first' })
      runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'second' })
      await waitFor(() => g.log.includes('start:first'))
      g.release('first')
      await waitFor(() => g.log.includes('start:second'))
      g.release('second')
      await waitFor(() => events.filter(e => e.type === 'turn_end').length === 2)
      expect(runner.hasActiveTurn(USER_ID)).toBe(false)
      expect(runner.hasActiveTurnInSession(USER_ID, A)).toBe(false)
    } finally {
      errors.mockRestore()
    }
  })

  it('finding 6: the started/queued answer follows the strand the turn is chained in, also when sessionId differs', async () => {
    const { runner, log, release, ends } = setup()
    // Rows go to A, but the turn names strand B: it runs in B's chain.
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: B, text: 'named b' })
    await waitFor(() => log.includes('start:named b'))
    // A message for strand B waits for that turn in B's chain, so the runner
    // must answer "queued", not "started".
    const submitted = runner.submitUserMessage({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b next' })
    expect(submitted.mode).toBe('queued')
    await tick()
    expect(log).not.toContain('start:b next')
    // Strand A is free: its message really starts at once.
    const other = runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a now' })
    expect(other.mode).toBe('started')
    await waitFor(() => log.includes('start:a now'))
    release('named b')
    release('b next')
    release('a now')
    await waitFor(() => ends() === 3)
  })
  it('round 2, finding A: a steer into B is refused while an earlier legacy steer placeholder is unsettled (reviewer test)', async () => {
    const { runner, agent, log, release, ends } = setup()
    let settle!: (delivered: boolean) => void
    const unsettled = new Promise<boolean>((resolve) => { settle = resolve })
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: unsettled }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-running' })
    await waitFor(() => log.includes('start:a-running') && log.includes('start:b-running'))
    // A message without a named strand (legacy web client) steered into A:
    // should it fall back, its placeholder runs as a persona barrier.
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, text: 'a-legacy-steer' }).mode).toBe('steered')
    expect(runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: B, text: 'b-later', messageId: null }))
      .toEqual({ accepted: false, reason: 'turn_queued' })
    expect(agent.offerSteer).toHaveBeenCalledTimes(1)
    // The real submit path: the B message queues behind the placeholder.
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-later' }).mode).toBe('queued')
    settle(false)
    release('a-running')
    release('b-running')
    await waitFor(() => log.includes('start:a-legacy-steer'))
    await tick()
    expect(log).not.toContain('start:b-later')
    release('a-legacy-steer')
    await waitFor(() => log.includes('start:b-later'))
    release('b-later')
    await waitFor(() => ends() === 4)
    expect(log.filter(l => l.startsWith('start:'))).toEqual(['start:a-running', 'start:b-running', 'start:a-legacy-steer', 'start:b-later'])
  })

  it('round 2, finding A: once the legacy placeholder\'s steer is delivered, steers into B are offered again', async () => {
    const { runner, agent, log, release, ends } = setup()
    let settle!: (delivered: boolean) => void
    const unsettled = new Promise<boolean>((resolve) => { settle = resolve })
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: unsettled }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-running' })
    await waitFor(() => log.includes('start:a-running') && log.includes('start:b-running'))
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, text: 'a-legacy-steer' }).mode).toBe('steered')
    settle(true)
    await unsettled
    await tick()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    expect(runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: B, text: 'b-later', messageId: null }).accepted).toBe(true)
    release('a-running')
    release('b-running')
    await waitFor(() => ends() === 2)
    expect(log).not.toContain('start:a-legacy-steer')
  })

  it('round 2, finding A: a fallen-back legacy placeholder keeps its place ahead of later messages of every strand', async () => {
    const { runner, agent, log, release, ends } = setup()
    let settle!: (delivered: boolean) => void
    const unsettled = new Promise<boolean>((resolve) => { settle = resolve })
    let taken = false
    agent.offerSteer = vi.fn(() => {
      if (taken) return { accepted: false as const, reason: 'slot_taken' as const }
      taken = true
      return { accepted: true as const, settled: unsettled }
    })
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    await waitFor(() => log.includes('start:a-running'))
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, text: 'legacy-steer' }).mode).toBe('steered')
    // Later messages of A (strand and legacy) and of an idle strand B queue.
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-later' }).mode).toBe('queued')
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-later' }).mode).toBe('queued')
    settle(false)
    release('a-running')
    await waitFor(() => log.includes('start:legacy-steer'))
    await tick()
    expect(log).not.toContain('start:a-later')
    expect(log).not.toContain('start:b-later')
    release('legacy-steer')
    await waitFor(() => log.includes('start:a-later') && log.includes('start:b-later'))
    release('a-later')
    release('b-later')
    await waitFor(() => ends() === 4)
    expect(log.filter(l => l.startsWith('start:')).slice(0, 2)).toEqual(['start:a-running', 'start:legacy-steer'])
  })

  it('round 2, finding A: a steer into B is still refused while a real (non-placeholder) barrier waits', async () => {
    const { runner, agent, log, release, ends } = setup()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-running' })
    await waitFor(() => log.includes('start:a-running') && log.includes('start:b-running'))
    // A legacy message that is NOT steered (no slot) queues as a barrier.
    agent.offerSteer = vi.fn(() => ({ accepted: false as const, reason: 'not_in_tool_phase' as const }))
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, text: 'barrier' }).mode).toBe('queued')
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    expect(runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: B, text: 'b-later', messageId: null }))
      .toEqual({ accepted: false, reason: 'turn_queued' })
    release('a-running')
    release('b-running')
    await waitFor(() => log.includes('start:barrier'))
    release('barrier')
    await waitFor(() => ends() === 3)
  })

  // Systematic pass over stop x steer x barrier x strand (review 2026-11-22
  // round 2). Each test pins one cell of the matrix in the task report.
  it('matrix: a web stop of strand A ends A\'s running and queued turns; strand B\'s running and queued turns run on in order', async () => {
    const { runner, log, release, ends, events } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a1' })
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a2' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b1' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b2' })
    await waitFor(() => log.includes('start:a1') && log.includes('start:b1'))
    expect(runner.abortTurnInSession(USER_ID, A)).toBe(true)
    release('a1')
    await waitFor(() => ends() === 2)
    // a2 was queued before the stop: stopped with it, never reached the model.
    expect(log).not.toContain('start:a2')
    expect(log).not.toContain('start:b2')
    release('b1')
    await waitFor(() => log.includes('start:b2'))
    release('b2')
    await waitFor(() => ends() === 4)
    expect(log.filter(l => l.startsWith('start:'))).toEqual(['start:a1', 'start:b1', 'start:b2'])
    expect(events.some(e => e.type === 'turn_end')).toBe(true)
  })

  it('matrix: a message into A sent after A\'s stop is never steered into the stopped run; it queues and runs after it', async () => {
    const { runner, agent, log, release, ends } = setup()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-stopped' })
    await waitFor(() => log.includes('start:a-stopped'))
    expect(runner.abortTurnInSession(USER_ID, A)).toBe(true)
    // The stopped run still winds down (its stream has not ended yet).
    expect(runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: A, text: 'after stop', messageId: null }))
      .toEqual({ accepted: false, reason: 'no_run' })
    const submitted = runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'after stop' })
    expect(submitted.mode).not.toBe('steered')
    expect(agent.offerSteer).not.toHaveBeenCalled()
    release('a-stopped')
    await waitFor(() => log.includes('start:after stop'))
    release('after stop')
    await waitFor(() => ends() === 2)
  })

  it('matrix: a stop of strand A while a steer into A is unsettled discards that steer (sent before the stop), also when it falls back', async () => {
    const { runner, agent, log, release, ends } = setup()
    let settle!: (delivered: boolean) => void
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: new Promise<boolean>((resolve) => { settle = resolve }) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-running' })
    await waitFor(() => log.includes('start:a-running') && log.includes('start:b-running'))
    const steered = runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-steer' })
    expect(steered.mode).toBe('steered')
    expect(runner.abortTurnInSession(USER_ID, A)).toBe(true)
    settle(false)
    release('a-running')
    await waitFor(() => ends() === 2)
    expect(log).not.toContain('start:a-steer')
    // B was never touched by A's stop.
    expect(log).not.toContain('end:b-running')
    release('b-running')
    await waitFor(() => ends() === 3)
    expect(log).toContain('end:b-running')
  })

  it('matrix: stopping the strand of a waiting persona barrier ends the barrier; turns queued behind it still run, nothing hangs', async () => {
    const { runner, log, release, ends } = setup()
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    await waitFor(() => log.includes('start:a-running'))
    runner.startTurn({ userId: USER_ID, sessionId: B, text: 'barrier' })
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-later' })
    expect(runner.abortTurnInSession(USER_ID, B)).toBe(true)
    await tick()
    // A's running turn was not hit by B's stop.
    expect(log).not.toContain('end:a-running')
    release('a-running')
    await waitFor(() => log.includes('start:a-later'))
    expect(log).not.toContain('start:barrier')
    release('a-later')
    await waitFor(() => ends() === 3)
  })

  it('matrix: a queued turn of strand B does not block a steer into strand A (strand-local overtake rule)', async () => {
    const { runner, agent, log, release, ends } = setup()
    agent.offerSteer = vi.fn(() => ({ accepted: true as const, settled: Promise.resolve(true) }))
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-running' })
    runner.startTurn({ userId: USER_ID, sessionId: B, explicitSessionId: B, text: 'b-queued' })
    await waitFor(() => log.includes('start:a-running') && log.includes('start:b-running'))
    expect(runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: A, text: 'steer a', messageId: null }).accepted).toBe(true)
    // ...but a steer into B is refused: b-queued waits in B.
    expect(runner.offerSteerToLiveTurn({ agentUserId: String(USER_ID), sessionId: B, text: 'steer b', messageId: null }))
      .toEqual({ accepted: false, reason: 'turn_queued' })
    release('a-running')
    release('b-running')
    await waitFor(() => log.includes('start:b-queued'))
    release('b-queued')
    await waitFor(() => ends() === 3)
  })

  it('matrix: a second steer into A behind an unsettled strand placeholder of A is offered to the agent (its slot orders it), and a fallback runs both in order', async () => {
    const { runner, agent, log, release, ends } = setup()
    let settleFirst!: (delivered: boolean) => void
    const offers: string[] = []
    agent.offerSteer = vi.fn((_agentId: string, _s: string, text: string) => {
      offers.push(text)
      if (offers.length === 1) return { accepted: true as const, settled: new Promise<boolean>((resolve) => { settleFirst = resolve }) }
      return { accepted: false as const, reason: 'slot_taken' as const }
    }) as unknown as typeof agent.offerSteer
    runner.startTurn({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'a-running' })
    await waitFor(() => log.includes('start:a-running'))
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'first' }).mode).toBe('steered')
    expect(runner.submitUserMessage({ userId: USER_ID, sessionId: A, explicitSessionId: A, text: 'second' }).mode).toBe('queued')
    expect(agent.offerSteer).toHaveBeenCalledTimes(2)
    settleFirst(false)
    release('a-running')
    await waitFor(() => log.includes('start:first'))
    await tick()
    expect(log).not.toContain('start:second')
    release('first')
    await waitFor(() => log.includes('start:second'))
    release('second')
    await waitFor(() => ends() === 3)
    expect(log.filter(l => l.startsWith('start:'))).toEqual(['start:a-running', 'start:first', 'start:second'])
  })
})
