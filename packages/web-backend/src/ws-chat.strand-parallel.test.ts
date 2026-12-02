/**
 * Strand turn chains over the real WebSocket path (incident 2026-11-22).
 *
 * Two messages over one socket into two strands of the SAME persona must
 * both start right away: the second strand neither waits behind the first
 * one's turn in the TurnRunner nor is it announced as waiting
 * (`message.queued`, `queued`, `turn_queued`). Before the fix the runner
 * chained every user turn of a persona, so strand B's turn sat behind strand
 * A's and was reported as `message.queued` (waiting for A's turn).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { WebSocket } from 'ws'
import { initDatabase } from '@axiom/core'
import type { AgentCore, ResponseChunk, TurnEvent } from '@axiom/core'
import { createApp } from './app.js'
import { generateAccessToken } from './auth.js'
import { setupWebSocketChat } from './ws-chat.js'

let previousDataDir: string | undefined
let tempDataDir: string

beforeAll(() => {
  previousDataDir = process.env.DATA_DIR
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-ws-strand-parallel-'))
  process.env.DATA_DIR = tempDataDir
})

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(tempDataDir, { recursive: true, force: true })
})

async function waitFor(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

describe('ws-chat: two strands of one persona', () => {
  it('two messages into two strands both start at once, without message.queued / queued / turn_queued', async () => {
    const db = initDatabase(':memory:')
    // Agent turns block until released, keyed by strand id.
    const gates = new Map<string, () => void>()
    const running = new Map<string, number>()
    const started: string[] = []
    const sendMessage = vi.fn(async function* (
      _u: string, _text: string, _s?: string, _a?: unknown, _agentId?: string, sessionId?: string,
    ): AsyncGenerator<ResponseChunk> {
      const strand = sessionId ?? '(none)'
      started.push(strand)
      running.set(strand, (running.get(strand) ?? 0) + 1)
      await new Promise<void>((resolve) => { gates.set(strand, resolve) })
      yield { type: 'text', text: `answer ${strand}` }
      yield { type: 'done' }
      running.set(strand, (running.get(strand) ?? 1) - 1)
    })
    const sessionManager = {
      getOrCreateSession: vi.fn((userId: string, source: string, agentId?: string) => (
        { id: `sess-${agentId ?? 'main'}`, userId, source, startedAt: 0, lastActivity: 0, messageCount: 0, summaryWritten: false, restored: false }
      )),
      assertSessionAccess: vi.fn((_userId: string, sessionId: string) => ({ id: sessionId })),
      getSession: vi.fn(() => undefined),
    }
    const agentCore = {
      sendMessage,
      abort: vi.fn(),
      getSessionManager: () => sessionManager,
      getPendingMessageCount: () => 0,
      // AgentCore's queue view is per strand (as in production): a strand
      // with a running turn reports position 2 for the next one.
      describeQueue: (_agentId: string, sessionId?: string | null) => ({
        position: 1 + (sessionId ? (running.get(sessionId) ?? 0) : 0),
        blockedBy: null,
      }),
    } as unknown as AgentCore

    const app = createApp({ db })
    const server = http.createServer(app)
    const { wss, turnRunner } = setupWebSocketChat(server, db, agentCore)
    await new Promise<void>((resolve) => server.listen(0, resolve))
    const port = (server.address() as { port: number }).port
    const token = generateAccessToken({ userId: 1, username: 'admin', role: 'admin' })

    const runnerEvents: TurnEvent[] = []
    const detach = turnRunner.subscribe(1, (e) => { runnerEvents.push(e) })
    const frames: Array<Record<string, unknown>> = []
    const ws = new WebSocket(`ws://localhost:${port}/ws/chat?token=${token}`)
    ws.on('message', (data) => { frames.push(JSON.parse(data.toString()) as Record<string, unknown>) })
    try {
      await new Promise<void>((resolve, reject) => { ws.on('open', () => resolve()); ws.on('error', reject) })
      await waitFor(() => frames.length > 0) // authenticated

      ws.send(JSON.stringify({ type: 'message', content: 'first', agentId: 'main', sessionId: 'strand-a' }))
      await waitFor(() => started.includes('strand-a'))
      ws.send(JSON.stringify({ type: 'message', content: 'second', agentId: 'main', sessionId: 'strand-b' }))

      // B's turn reaches the agent while A's turn is still blocked.
      await waitFor(() => started.includes('strand-b'))
      expect(started).toEqual(['strand-a', 'strand-b'])
      const turnStarts = runnerEvents.filter(e => e.type === 'turn_start').map(e => e.sessionId)
      expect(turnStarts).toEqual(['strand-a', 'strand-b'])

      // Reconnect while both strands run (review 2026-11-22, finding 1): the
      // new socket gets one replay per strand, each bracketed and tagged with
      // its own sessionId, so the client can route both.
      const replayFrames: Array<Record<string, unknown>> = []
      const ws2 = new WebSocket(`ws://localhost:${port}/ws/chat?token=${token}`)
      ws2.on('message', (data) => { replayFrames.push(JSON.parse(data.toString()) as Record<string, unknown>) })
      try {
        await new Promise<void>((resolve, reject) => { ws2.on('open', () => resolve()); ws2.on('error', reject) })
        await waitFor(() => replayFrames.filter(f => f.type === 'turn_replay_start').length >= 2)
        expect(replayFrames.filter(f => f.type === 'turn_replay_start').map(f => f.sessionId)).toEqual(['strand-a', 'strand-b'])
      } finally {
        ws2.close()
      }

      // B answers and finishes while A is still running.
      gates.get('strand-b')!()
      await waitFor(() => frames.some(f => f.type === 'done' && f.sessionId === 'strand-b'))
      expect(frames.some(f => f.type === 'done' && f.sessionId === 'strand-a')).toBe(false)

      gates.get('strand-a')!()
      await waitFor(() => frames.some(f => f.type === 'done' && f.sessionId === 'strand-a'))

      // Neither message was announced as waiting.
      const waiting = frames.filter(f => f.type === 'message.queued' || f.type === 'queued' || f.type === 'turn_queued')
      expect(waiting).toEqual([])
      // Both turns ran in their own strand.
      expect(sendMessage.mock.calls.map(c => c[5])).toEqual(['strand-a', 'strand-b'])
    } finally {
      detach()
      ws.close()
      await new Promise<void>((r) => setTimeout(r, 20))
      for (const c of wss.clients) c.terminate()
      wss.close()
      await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())))
    }
  }, 20_000) // above the 15 s waitFor deadline, so a hang reports which wait failed
})
