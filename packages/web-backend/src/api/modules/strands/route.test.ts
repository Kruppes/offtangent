/**
 * /api/strands, /api/tags, /api/now, /api/resurface (SPEC 6.2, 6.3) against
 * a real SessionManager and in-memory database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { initDatabase, saveProviders, SessionManager, TaskStore, insertSessionSummary, putStrandProjectSuggestion } from '@axiom/core'
import type { AgentCore, Database, Tag, Thread } from '@axiom/core'
import { createStrandsRouters } from './route.js'
import { configureNowSetResolver } from '../../../now-set-limit.js'
import { ChatEventBus } from '../../../chat-event-bus.js'
import type { ChatEvent } from '../../../chat-event-bus.js'
import { generateAccessToken } from '../../../auth.js'

let db: Database
let server: http.Server
let baseUrl: string
let token: string
let otherToken: string
let sessionManager: SessionManager
let tempDataDir: string
let previousDataDir: string | undefined
let events: ChatEvent[] = []
let evicted: Array<{ userId: string; agentId: string; sessionId: string }> = []
let busySessions: string[] = []
/** What the stubbed runner reports as the model of a live turn, per session. */
let runningTurnModels: Record<string, { providerId: string; modelId: string; source?: string }> = {}
/** Stands in for the `offtangent.nowSetMax` setting. */
let nowSetMax = 4

beforeAll(async () => {
  previousDataDir = process.env.DATA_DIR
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-strands-routes-'))
  process.env.DATA_DIR = tempDataDir
  fs.mkdirSync(path.join(tempDataDir, 'agents', 'coder'), { recursive: true })

  db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(1, 'admin', 'x', 'admin')
  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(2, 'other', 'x', 'user')

  sessionManager = new SessionManager({ db, memoryDir: path.join(tempDataDir, 'memory'), timeoutMinutes: 0 })
  configureNowSetResolver(sessionManager, db, () => 'manual', () => nowSetMax)
  const agentCore = {
    getSessionManager: () => sessionManager,
    evictSessionTranscript: (userId: string, agentId: string, sessionId: string) => {
      evicted.push({ userId, agentId, sessionId })
    },
  } as unknown as AgentCore
  const bus = new ChatEventBus()
  bus.subscribe(e => events.push(e))

  const app = express()
  app.use(express.json())
  const routers = createStrandsRouters({
    db,
    getAgentCore: () => agentCore,
    chatEventBus: bus,
    getTurnRunner: () => ({
      hasActiveTurnInSession: (_user: number | string, sessionId: string) => busySessions.includes(sessionId),
      getRunningTurnModel: (_user: number | string, sessionId: string) => runningTurnModels[sessionId] ?? null,
    }),
    getNowSetMax: () => nowSetMax,
    // This suite is about the curated set; the auto ranking has its own tests.
    getNowSetMode: () => 'manual',
  })
  app.use('/api/strands', routers.strands)
  app.use('/api/tags', routers.tags)
  app.use('/api/now', routers.now)
  app.use('/api/resurface', routers.resurface)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  baseUrl = `http://localhost:${(server.address() as { port: number }).port}`
  token = generateAccessToken({ userId: 1, username: 'admin', role: 'admin' })
  otherToken = generateAccessToken({ userId: 2, username: 'other', role: 'user' })
})

afterAll(async () => {
  await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())))
  db.close()
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(tempDataDir, { recursive: true, force: true })
})

beforeEach(() => {
  db.exec('DELETE FROM chat_messages; DELETE FROM sessions; DELETE FROM tags; DELETE FROM strand_tags; DELETE FROM strand_links; DELETE FROM now_set; DELETE FROM resurface_snoozes; DELETE FROM session_summaries; DELETE FROM captures; DELETE FROM router_decisions; DELETE FROM memories; DELETE FROM tasks; DELETE FROM tool_calls; DELETE FROM projects; DELETE FROM strand_project_suggestions; DELETE FROM strand_project_dismissals; DELETE FROM strand_project_runs; DELETE FROM strand_task_dismissals;')
  events = []
  evicted = []
  busySessions = []
  runningTurnModels = {}
  nowSetMax = 4
  saveProviders({
    providers: [
      { id: 'anthropic', name: 'Anthropic', type: 'anthropic-messages', providerType: 'anthropic', provider: 'anthropic', baseUrl: 'https://example.invalid', apiKey: '', enabledModels: ['default-model'] },
      { id: 'openai', name: 'OpenAI', type: 'openai-completions', providerType: 'openai', provider: 'openai', baseUrl: 'https://example.invalid', apiKey: '', enabledModels: ['pinned-model'], modelStatuses: { 'pinned-model': 'connected' } },
    ],
    activeProvider: 'anthropic',
    activeModel: 'default-model',
    fallbackProvider: 'openai',
    fallbackModel: 'pinned-model',
  })
})

async function api(
  method: string,
  url: string,
  body?: unknown,
  bearer = token,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
}

describe('strand model selection', () => {
  it('pins a valid model, exposes its effective source, audits the change, and unpins it', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Model test')
    const pinned = await api('PATCH', `/api/strands/${strand.id}/model`, {
      providerId: 'openai', modelId: 'pinned-model',
    })
    expect(pinned.status).toBe(200)
    expect(pinned.body).toMatchObject({
      pinnedModel: { providerId: 'openai', modelId: 'pinned-model' },
      effectiveModel: { providerId: 'openai', modelId: 'pinned-model', source: 'strand' },
    })
    const detail = await api('GET', `/api/strands/${strand.id}`)
    expect(detail.body.strand).toMatchObject({
      pinnedModel: { providerId: 'openai', modelId: 'pinned-model' },
      effectiveModel: { source: 'strand' },
    })
    const audit = db.prepare("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'system'").get(strand.id) as { content: string }
    expect(audit.content).toContain('default-model → pinned-model')

    const unpinned = await api('PATCH', `/api/strands/${strand.id}/model`, { providerId: null, modelId: null })
    expect(unpinned.body).toMatchObject({ pinnedModel: null, effectiveModel: { modelId: 'default-model', source: 'global' } })
  })

  /**
   * Incident 2026-09-24: while a turn was streaming from claude-fable-5-1 the
   * header showed gpt-6-astra, because the global selection had changed in the
   * meantime and the header renders `effectiveModel`. The strand now reports
   * the model that is answering separately.
   */
  it('reports the model of the running turn next to the effective one', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Running turn')
    const idle = await api('GET', `/api/strands/${strand.id}`)
    expect((idle.body.strand as Record<string, unknown>).runningTurnModel).toBeNull()
    expect(idle.body.strand).toMatchObject({ effectiveModel: { modelId: 'default-model', source: 'global' } })

    runningTurnModels[strand.id] = { providerId: 'openai', modelId: 'pinned-model', source: 'global' }
    const live = await api('GET', `/api/strands/${strand.id}`)
    expect(live.body.strand).toMatchObject({
      runningTurnModel: { providerId: 'openai', modelId: 'pinned-model', source: 'global' },
      effectiveModel: { modelId: 'default-model', source: 'global' },
    })

    delete runningTurnModels[strand.id]
    expect(((await api('GET', `/api/strands/${strand.id}`)).body.strand as Record<string, unknown>).runningTurnModel).toBeNull()
  })

  it('rejects disabled/error models and foreign strands', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Protected')
    expect((await api('PATCH', `/api/strands/${strand.id}/model`, { providerId: 'openai', modelId: 'disabled' })).status).toBe(400)
    expect((await api('PATCH', `/api/strands/${strand.id}/model`, { providerId: 'openai', modelId: 'pinned-model' }, otherToken)).status).toBe(404)
  })
})

describe('tags', () => {
  it('creates, lists, renames and archives tags per user', async () => {
    const created = await api('POST', '/api/tags', { name: 'Haus Dach', color: '#112233' })
    expect(created.status).toBe(201)
    const tag = created.body.tag as Tag
    expect(tag.name).toBe('haus-dach')
    expect((await api('POST', '/api/tags', { name: 'haus-dach' })).status).toBe(200)
    expect((await api('POST', '/api/tags', { name: '' })).status).toBe(400)
    expect((await api('POST', '/api/tags', { name: 'x', color: 'blue' })).body.code).toBe('invalid_tag')

    const renamed = await api('PATCH', `/api/tags/${tag.id}`, { name: 'dach', archived: true })
    expect((renamed.body.tag as Tag).name).toBe('dach')
    expect((renamed.body.tag as Tag).archived).toBe(true)
    expect(((await api('GET', '/api/tags')).body.tags as Tag[]).length).toBe(0)
    expect(((await api('GET', '/api/tags?include_archived=1')).body.tags as Tag[]).length).toBe(1)
    expect((await api('PATCH', `/api/tags/${tag.id}`, { name: 'z' }, otherToken)).status).toBe(404)
    expect(((await api('GET', '/api/tags', undefined, otherToken)).body.tags as Tag[]).length).toBe(0)
  })
})

describe('strands', () => {
  it('sets strand tags, lists by tag and exposes tags, nowRank and links on threads', async () => {
    const a = sessionManager.createThread('1', 'main', 'A')
    const b = sessionManager.createThread('1', 'coder', 'B')
    const put = await api('PUT', `/api/strands/${a.id}/tags`, { tags: ['Haus', 'geld'] })
    expect(put.status).toBe(200)
    expect((put.body.strand as Thread).tags).toEqual(['geld', 'haus'])
    expect((await api('PUT', `/api/strands/${a.id}/tags`, { tags: 'nope' })).status).toBe(400)
    expect((await api('PUT', `/api/strands/${a.id}/tags`, { tags: [] }, otherToken)).status).toBe(404)

    const all = (await api('GET', '/api/strands')).body.strands as Thread[]
    expect(all.length).toBe(2)
    const byTag = (await api('GET', '/api/strands?tag=haus')).body.strands as Thread[]
    expect(byTag.map(s => s.id)).toEqual([a.id])
    expect(((await api('GET', '/api/strands?tag=unknown')).body.strands as Thread[]).length).toBe(0)
    expect(((await api('GET', '/api/strands?agent_id=coder')).body.strands as Thread[]).map(s => s.id)).toEqual([b.id])
    expect((await api('GET', '/api/strands?agent_id=ghost')).status).toBe(400)
    expect(all.every(s => s.nowRank === null && s.links === 0)).toBe(true)
  })
})

describe('now set', () => {
  it('holds at most four strands, validates ids, orders by rank and emits now_set_changed', async () => {
    const ids = [1, 2, 3, 4, 5].map(i => sessionManager.createThread('1', 'main', `S${i}`).id)
    const tooMany = await api('PUT', '/api/now', { strandIds: ids })
    expect(tooMany.status).toBe(400)
    expect(tooMany.body.code).toBe('now_set_too_large')

    const foreign = sessionManager.createThread('2', 'main', 'Not mine')
    expect((await api('PUT', '/api/now', { strandIds: [foreign.id] })).status).toBe(400)
    expect((await api('PUT', '/api/now', { strandIds: 'x' })).status).toBe(400)

    const set = await api('PUT', '/api/now', { strandIds: [ids[2], ids[0]] })
    expect(set.status).toBe(200)
    const strands = set.body.strands as Thread[]
    expect(strands.map(s => [s.id, s.nowRank])).toEqual([[ids[2], 1], [ids[0], 2]])
    expect(events.map(e => e.type)).toEqual(['now_set_changed'])
    expect(events[0].strandIds).toEqual([ids[2], ids[0]])

    const get = (await api('GET', '/api/now')).body.strands as Thread[]
    expect(get.map(s => s.id)).toEqual([ids[2], ids[0]])
    expect(((await api('GET', '/api/strands?now=1')).body.strands as Thread[]).map(s => s.id)).toEqual([ids[2], ids[0]])
    expect(((await api('GET', '/api/now', undefined, otherToken)).body.strands as Thread[]).length).toBe(0)

    expect(((await api('PUT', '/api/now', { strandIds: [] })).body.strands as Thread[]).length).toBe(0)
  })

  it('follows the configured size, reports it and names it in the error', async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7].map(i => sessionManager.createThread('1', 'main', `S${i}`).id)

    expect((await api('GET', '/api/now')).body.max).toBe(4)
    const tooManyAtFour = await api('PUT', '/api/now', { strandIds: ids.slice(0, 5) })
    expect(tooManyAtFour.status).toBe(400)
    expect(tooManyAtFour.body.error).toBe('The now set holds at most 4 strands')

    nowSetMax = 6
    const six = await api('PUT', '/api/now', { strandIds: ids.slice(0, 6) })
    expect(six.status).toBe(200)
    expect((six.body.strands as Thread[]).map(s => s.nowRank)).toEqual([1, 2, 3, 4, 5, 6])
    expect(six.body.max).toBe(6)

    const tooManyAtSix = await api('PUT', '/api/now', { strandIds: ids })
    expect(tooManyAtSix.status).toBe(400)
    expect(tooManyAtSix.body.code).toBe('now_set_too_large')
    expect(tooManyAtSix.body.error).toBe('The now set holds at most 6 strands')
  })

  it('keeps a set that is larger than a lowered size, and lists all of it', async () => {
    const ids = [1, 2, 3, 4, 5, 6].map(i => sessionManager.createThread('1', 'main', `S${i}`).id)
    nowSetMax = 6
    expect((await api('PUT', '/api/now', { strandIds: ids })).status).toBe(200)

    nowSetMax = 2
    const after = await api('GET', '/api/now')
    expect((after.body.strands as Thread[]).map(s => s.id)).toEqual(ids)
    expect(after.body.max).toBe(2)

    // Adding more is refused while the set is over the limit — nothing is dropped.
    expect((await api('PUT', '/api/now', { strandIds: [...ids, ids[0]] })).status).toBe(400)
    expect(((await api('GET', '/api/now')).body.strands as Thread[]).length).toBe(6)

    // Shrinking the set by hand stays possible and keeps the rest.
    expect((await api('PUT', '/api/now', { strandIds: ids.slice(0, 2) })).status).toBe(200)
    expect(((await api('GET', '/api/now')).body.strands as Thread[]).map(s => s.id)).toEqual(ids.slice(0, 2))
  })
})

describe('resurface', () => {
  it('offers dormant strands outside the now set, with the strongest reason, and honours snooze', async () => {
    const dormant = sessionManager.createThread('1', 'main', 'Dormant')
    const asked = sessionManager.createThread('1', 'main', 'Open question')
    const tagged = sessionManager.createThread('1', 'main', 'Tagged')
    const fresh = sessionManager.createThread('1', 'main', 'Fresh')
    const inNow = sessionManager.createThread('1', 'main', 'In now')
    const ancient = sessionManager.createThread('1', 'main', 'Ancient')
    for (const [t, days] of [[dormant, 5], [asked, 7], [tagged, 10], [fresh, 1], [inNow, 6], [ancient, 60]] as Array<[Thread, number]>) {
      db.prepare("UPDATE sessions SET message_count = 2, last_activity = datetime('now', ?) WHERE id = ?").run(`-${days} days`, t.id)
      db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, 'user', 'hello', 'main')").run(t.id)
    }
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, 'user', 'and what about the roof?', 'main')").run(asked.id)
    insertSessionSummary(db, tagged.id, { goal: 'Roof', decisions: [], open: [], artifacts: [], next: [] }, null, 'test')
    await api('PUT', `/api/strands/${tagged.id}/tags`, { tags: ['roof'] })
    await api('PUT', `/api/strands/${inNow.id}/tags`, { tags: ['roof'] })
    await api('PUT', '/api/now', { strandIds: [inNow.id] })

    const res = await api('GET', '/api/resurface?limit=5')
    expect(res.status).toBe(200)
    const items = res.body.items as Array<{ strandId: string; reason: string; summary: string; tags: string[] }>
    expect(items.map(i => [i.strandId, i.reason])).toEqual([
      [asked.id, 'unanswered'],
      [tagged.id, 'tag_match'],
      [dormant.id, 'dormant'],
    ])
    expect(items[1].summary).toBe('Roof')
    expect(items[1].tags).toEqual(['roof'])

    expect((await api('POST', `/api/resurface/${tagged.id}/snooze`, { days: 7 })).status).toBe(204)
    expect((await api('POST', `/api/resurface/${tagged.id}/snooze`, { days: 0 })).status).toBe(400)
    expect((await api('POST', `/api/resurface/${tagged.id}/snooze`, { days: 7 }, otherToken)).status).toBe(404)
    const after = (await api('GET', '/api/resurface')).body.items as Array<{ strandId: string }>
    expect(after.map(i => i.strandId)).toEqual([asked.id, dormant.id])
  })
})

describe('strand detail message count', () => {
  it('counts the visible conversation messages (user and assistant with text) next to the session counter', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Counter strand')
    const insert = db.prepare('INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, ?, ?, \'main\')')
    insert.run(strand.id, 'user', 'synthetic question')
    insert.run(strand.id, 'assistant', '') // tool-call-only step, no text
    insert.run(strand.id, 'tool', 'synthetic tool output')
    insert.run(strand.id, 'assistant', '   ') // whitespace only
    insert.run(strand.id, 'assistant', 'synthetic answer')
    insert.run(strand.id, 'system', 'synthetic notice')
    insert.run(strand.id, 'user', 'synthetic follow-up')
    // The session counter is maintained elsewhere (turns of the cached slot)
    // and may disagree; it must stay untouched.
    db.prepare('UPDATE sessions SET message_count = 0 WHERE id = ?').run(strand.id)

    const res = await api('GET', `/api/strands/${strand.id}`)
    expect(res.status).toBe(200)
    const detail = res.body.strand as Thread & { conversationMessageCount?: number }
    expect(detail.conversationMessageCount).toBe(3)
    expect(detail.messageCount).toBe(0)
  })
})

describe('archive and un-archive (SPEC 7.5b)', () => {
  it('hides the strand, clears pin and now slot, keeps every row, and undo puts it back', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Smoke test 3')
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, 'user', 'hello', 'main')").run(strand.id)
    db.prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run(strand.id)
    await api('PUT', '/api/now', { strandIds: [strand.id] })
    sessionManager.updateThread('1', strand.id, { pinned: true })
    events = []

    const archived = await api('PATCH', `/api/strands/${strand.id}`, { archived: true })
    expect(archived.status).toBe(200)
    expect((archived.body.strand as Thread).archived).toBe(true)
    expect((archived.body.strand as Thread).pinned).toBe(false)
    expect((archived.body.strand as Thread).nowRank).toBe(null)
    expect(events.map(e => e.type)).toEqual(['now_set_changed'])

    // Archive hides, it never destroys: session row and messages stay.
    const row = db.prepare('SELECT archived, message_count FROM sessions WHERE id = ?').get(strand.id) as { archived: number; message_count: number }
    expect(row.archived).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ?').get(strand.id) as { c: number }).c).toBe(1)

    expect(((await api('GET', '/api/strands')).body.strands as Thread[]).length).toBe(0)
    expect(((await api('GET', '/api/strands?include_archived=1')).body.strands as Thread[]).map(s => s.id)).toEqual([strand.id])

    const undone = await api('PATCH', `/api/strands/${strand.id}`, { archived: false })
    expect((undone.body.strand as Thread).archived).toBe(false)
    expect(((await api('GET', '/api/strands')).body.strands as Thread[]).map(s => s.id)).toEqual([strand.id])
  })

  it('renames, pins and refuses an empty or malformed patch', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Old title')
    const renamed = await api('PATCH', `/api/strands/${strand.id}`, { title: 'New title', pinned: true })
    expect((renamed.body.strand as Thread).title).toBe('New title')
    expect((renamed.body.strand as Thread).pinned).toBe(true)
    // Paket 4 (strand-titel): a rename over the API is the user's title.
    expect((renamed.body.strand as Thread).titleSource).toBe('manual')
    expect((renamed.body.strand as Thread).previousTitle).toBe('Old title')
    expect((db.prepare('SELECT title_source FROM sessions WHERE id = ?').get(strand.id) as { title_source: string }).title_source).toBe('manual')
    const pinnedOnly = await api('PATCH', `/api/strands/${strand.id}`, { pinned: false })
    expect((pinnedOnly.body.strand as Thread).titleSource).toBe('manual')

    expect((await api('PATCH', `/api/strands/${strand.id}`, {})).body.code).toBe('empty_patch')
    expect((await api('PATCH', `/api/strands/${strand.id}`, { archived: 'yes' })).body.code).toBe('invalid_archived')
    expect((await api('PATCH', `/api/strands/${strand.id}`, { pinned: 1 })).body.code).toBe('invalid_pinned')
    expect((await api('PATCH', `/api/strands/${strand.id}`, { title: 5 })).body.code).toBe('invalid_title')
    expect((await api('PATCH', `/api/strands/${strand.id}`, { archived: true }, otherToken)).status).toBe(404)
    expect((await api('PATCH', '/api/strands/does-not-exist', { archived: true })).status).toBe(404)
  })

  it('clears the title source only on an explicit null and refuses a blank title (review m1)', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Mein Name', null, 'main', 'manual')
    const row = () => db.prepare('SELECT title, title_source FROM sessions WHERE id = ?').get(strand.id)
    for (const blank of ['', '   ', '\t\n']) {
      const res = await api('PATCH', `/api/strands/${strand.id}`, { title: blank })
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_title')
      expect(row()).toEqual({ title: 'Mein Name', title_source: 'manual' })
    }
    const cleared = await api('PATCH', `/api/strands/${strand.id}`, { title: null })
    expect(cleared.status).toBe(200)
    expect((cleared.body.strand as Thread)).toMatchObject({ title: null, titleSource: null, previousTitle: 'Mein Name' })
    expect(row()).toEqual({ title: null, title_source: null })
    // Released: the automatic title may name the strand again.
    sessionManager.ensureThreadTitle(strand.id, 'Neues Thema')
    expect(row()).toMatchObject({ title_source: 'derived' })
  })
})

describe('delete preview and hard delete (SPEC 7.5b)', () => {
  function seedStrand(title = 'Smoke test 3'): Thread {
    const strand = sessionManager.createThread('1', 'main', title)
    const other = sessionManager.createThread('1', 'main', 'Neighbour')
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, 'user', 'hello', 'main')").run(strand.id)
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, 'assistant', 'hi', 'main')").run(strand.id)
    db.prepare("INSERT INTO captures (id, user_id, text, strand_id, status) VALUES ('cap-1', '1', 'note', ?, 'filed')").run(strand.id)
    db.prepare("INSERT INTO router_decisions (id, capture_id, action, confidence, state) VALUES ('dec-1', 'cap-1', 'append', 0.9, 'applied')").run()
    db.prepare("INSERT INTO strand_links (id, from_strand, to_strand) VALUES ('link-1', ?, ?)").run(strand.id, other.id)
    db.prepare("INSERT INTO resurface_snoozes (user_id, strand_id, snoozed_until) VALUES ('1', ?, '2099-01-01')").run(strand.id)
    db.prepare("INSERT INTO tool_calls (session_id, tool_name, input) VALUES (?, 'shell', 'ls')").run(strand.id)
    db.prepare("INSERT INTO memories (user_id, session_id, content, source) VALUES (1, ?, 'the roof costs 25k', 'fact')").run(strand.id)
    insertSessionSummary(db, strand.id, { goal: 'Roof', decisions: [], open: [], artifacts: [], next: [] }, null, 'test')
    return strand
  }

  it('previews what would disappear, including the facts', async () => {
    const strand = seedStrand()
    await api('PUT', `/api/strands/${strand.id}/tags`, { tags: ['roof'] })
    await api('PUT', '/api/now', { strandIds: [strand.id] })

    const preview = await api('GET', `/api/strands/${strand.id}/delete-preview`)
    expect(preview.status).toBe(200)
    expect(preview.body.title).toBe('Smoke test 3')
    expect(preview.body.messages).toBe(2)
    expect(preview.body.captures).toBe(1)
    expect(preview.body.decisions).toBe(1)
    expect(preview.body.attachments).toBe(0)
    expect(preview.body.tags).toBe(1)
    expect(preview.body.links).toBe(1)
    expect(preview.body.nowSlot).toBe(true)
    expect(preview.body.snoozes).toBe(1)
    expect(preview.body.summaries).toBe(1)
    expect(preview.body.toolCalls).toBe(1)
    expect(preview.body.facts).toEqual([{ id: expect.any(Number), text: 'the roof costs 25k' }])

    expect((await api('GET', `/api/strands/${strand.id}/delete-preview`, undefined, otherToken)).status).toBe(404)
    expect((await api('GET', '/api/strands/nope/delete-preview')).status).toBe(404)
  })

  it('requires confirm=1, answers 403 for a foreign strand and 404 for an unknown one', async () => {
    const strand = seedStrand()
    const missing = await api('DELETE', `/api/strands/${strand.id}`)
    expect(missing.status).toBe(400)
    expect(missing.body.code).toBe('confirm_required')
    expect((db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id = ?').get(strand.id) as { c: number }).c).toBe(1)

    const foreign = sessionManager.createThread('2', 'main', 'Not mine')
    const refused = await api('DELETE', `/api/strands/${foreign.id}?confirm=1`)
    expect(refused.status).toBe(403)
    expect(refused.body.code).toBe('forbidden')
    expect((await api('DELETE', '/api/strands/unknown-id?confirm=1')).status).toBe(404)
  })

  it('cascades over every table, evicts the transcript and keeps facts by default', async () => {
    const strand = seedStrand()
    await api('PUT', `/api/strands/${strand.id}/tags`, { tags: ['roof'] })
    await api('PUT', '/api/now', { strandIds: [strand.id] })
    events = []

    const res = await api('DELETE', `/api/strands/${strand.id}?confirm=1`)
    expect(res.status).toBe(200)
    expect(res.body.deleted).toMatchObject({
      messages: 2, captures: 1, decisions: 1, attachments: 0,
      tags: 1, links: 1, nowSlot: true, snoozes: 1, summaries: 1, toolCalls: 1, facts: 0,
    })

    const count = (sql: string, ...params: unknown[]): number =>
      (db.prepare(sql).get(...params) as { c: number }).c
    expect(count('SELECT COUNT(*) AS c FROM sessions WHERE id = ?', strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ?', strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM captures WHERE strand_id = ?', strand.id)).toBe(0)
    expect(count("SELECT COUNT(*) AS c FROM router_decisions WHERE capture_id = 'cap-1'")).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM strand_tags WHERE strand_id = ?', strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM strand_links WHERE from_strand = ? OR to_strand = ?', strand.id, strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM now_set WHERE strand_id = ?', strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM resurface_snoozes WHERE strand_id = ?', strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM session_summaries WHERE session_id = ?', strand.id)).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM tool_calls WHERE session_id = ?', strand.id)).toBe(0)
    // Knowledge is not deleted silently (SPEC 2.2 / 7.5b).
    expect(count('SELECT COUNT(*) AS c FROM memories WHERE session_id = ?', strand.id)).toBe(1)
    // The tag row and the neighbour strand survive.
    expect(count("SELECT COUNT(*) AS c FROM tags WHERE name = 'roof'")).toBe(1)
    expect(count('SELECT COUNT(*) AS c FROM sessions')).toBe(1)

    expect(evicted).toEqual([{ userId: '1', agentId: 'main', sessionId: strand.id }])
    expect(events.map(e => e.type)).toEqual(['now_set_changed'])
    expect(events[0].strandIds).toEqual([])
    expect(((await api('GET', '/api/strands?include_archived=1')).body.strands as Thread[]).map(s => s.id)).not.toContain(strand.id)
  })

  it('deletes the facts only when the client asks for it', async () => {
    const strand = seedStrand()
    const res = await api('DELETE', `/api/strands/${strand.id}?confirm=1&delete_facts=1`)
    expect(res.status).toBe(200)
    expect((res.body.deleted as { facts: number }).facts).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS c FROM memories WHERE session_id = ?').get(strand.id) as { c: number }).c).toBe(0)
  })

  it('removes attachment files of this strand but keeps files referenced elsewhere', async () => {
    const strand = sessionManager.createThread('1', 'main', 'With files')
    const keeper = sessionManager.createThread('1', 'main', 'Keeps the shared file')
    const uploadsDir = path.join(tempDataDir, 'uploads', '2026', '09', '14')
    fs.mkdirSync(uploadsDir, { recursive: true })
    fs.writeFileSync(path.join(uploadsDir, 'only.txt'), 'x')
    fs.writeFileSync(path.join(uploadsDir, 'shared.txt'), 'y')
    const file = (name: string) => ({
      kind: 'file', originalName: name, storedName: name,
      relativePath: `2026/09/14/${name}`, urlPath: `/api/uploads/2026/09/14/${name}`,
      mimeType: 'text/plain', size: 1,
    })
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, metadata, agent_id) VALUES (?, 1, 'user', 'a', ?, 'main')")
      .run(strand.id, JSON.stringify({ files: [file('only.txt'), file('shared.txt')] }))
    db.prepare("INSERT INTO chat_messages (session_id, user_id, role, content, metadata, agent_id) VALUES (?, 1, 'user', 'b', ?, 'main')")
      .run(keeper.id, JSON.stringify({ files: [file('shared.txt')] }))

    expect((await api('GET', `/api/strands/${strand.id}/delete-preview`)).body.attachments).toBe(1)
    const res = await api('DELETE', `/api/strands/${strand.id}?confirm=1`)
    expect((res.body.deleted as { attachments: number }).attachments).toBe(1)
    expect(fs.existsSync(path.join(uploadsDir, 'only.txt'))).toBe(false)
    expect(fs.existsSync(path.join(uploadsDir, 'shared.txt'))).toBe(true)
  })

  it('refuses delete and archive with 409 strand_busy while a turn or a delegated task runs', async () => {
    const strand = seedStrand()
    busySessions = [strand.id]

    const busyDelete = await api('DELETE', `/api/strands/${strand.id}?confirm=1`)
    expect(busyDelete.status).toBe(409)
    expect(busyDelete.body.code).toBe('strand_busy')
    const busyArchive = await api('PATCH', `/api/strands/${strand.id}`, { archived: true })
    expect(busyArchive.status).toBe(409)
    expect(busyArchive.body.code).toBe('strand_busy')
    // Un-archiving (the undo of the swipe) is never blocked.
    expect((await api('PATCH', `/api/strands/${strand.id}`, { archived: false })).status).toBe(200)
    expect((db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id = ?').get(strand.id) as { c: number }).c).toBe(1)
    expect(evicted).toEqual([])

    busySessions = []
    db.prepare("INSERT INTO tasks (id, name, prompt, status, trigger_type, session_id) VALUES ('task-1', 'n', 'p', 'running', 'agent', ?)").run(strand.id)
    const taskBusy = await api('DELETE', `/api/strands/${strand.id}?confirm=1`)
    expect(taskBusy.status).toBe(409)
    expect(taskBusy.body.code).toBe('strand_busy')

    db.prepare("UPDATE tasks SET status = 'completed' WHERE id = 'task-1'").run()
    expect((await api('DELETE', `/api/strands/${strand.id}?confirm=1`)).status).toBe(200)
  })
})

/**
 * GET /api/strands/:id/tasks — the catch-up read for the strand activity
 * view. A client that opens the page mid-wave (or reconnects after a missed
 * `task_started` frame) must see the whole tree, sub-tasks included.
 */
describe('strand task tree', () => {
  function insertTask(over: {
    id: string
    name: string
    status?: string
    sessionId?: string | null
    parentTaskId?: string | null
    triggerType?: string
    resultStatus?: string | null
    errorMessage?: string | null
    createdAt?: string
  }): void {
    db.prepare(
      `INSERT INTO tasks (id, name, prompt, status, trigger_type, trigger_source_id, session_id, result_status, error_message, agent_id, created_at)
       VALUES (?, ?, 'p', ?, ?, ?, ?, ?, ?, 'main', ?)`,
    ).run(
      over.id,
      over.name,
      over.status ?? 'running',
      over.triggerType ?? 'agent',
      over.parentTaskId ?? null,
      over.sessionId ?? null,
      over.resultStatus ?? null,
      over.errorMessage ?? null,
      over.createdAt ?? `2025-09-15 10:00:${String(over.id.length).padStart(2, '0')}`,
    )
  }

  function taskSession(id: string, parent: string): void {
    db.prepare(
      `INSERT INTO sessions (id, source, type, parent_session_id, session_user) VALUES (?, 'system', 'task', ?, '1')`,
    ).run(id, parent)
  }

  it('returns an empty tree for a strand without tasks', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Quiet')
    const res = await api('GET', `/api/strands/${strand.id}/tasks`)
    expect(res.status).toBe(200)
    expect(res.body.tasks).toEqual([])
    expect(res.body.activeCount).toBe(0)
    expect(res.body.include).toBe('active')
    expect(typeof res.body.generatedAt).toBe('string')
  })

  it('returns the delegated task and its sub-tasks, recursively', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Wave')
    taskSession('sess-wave', strand.id)
    insertTask({ id: 'wave', name: 'Wave', sessionId: 'sess-wave' })
    // Sub-task: session without a parent (background task tools pass null),
    // linked only via trigger_source_id.
    insertTask({ id: 'sub', name: 'Sub', parentTaskId: 'wave' })
    insertTask({ id: 'subsub', name: 'SubSub', parentTaskId: 'sub' })
    db.prepare('UPDATE tasks SET provider = ?, model = ? WHERE id = ?').run('Anthropic', 'claude-opus-5-5', 'wave')
    db.prepare('UPDATE tasks SET provider = ?, model = ? WHERE id = ?').run('OpenAI', 'gpt-6-sol', 'sub')

    const res = await api('GET', `/api/strands/${strand.id}/tasks`)
    expect(res.status).toBe(200)
    const tasks = res.body.tasks as Array<Record<string, unknown>>
    expect(tasks.map(t => t.id)).toEqual(['wave', 'sub', 'subsub'])
    expect(tasks.map(t => t.depth)).toEqual([0, 1, 2])
    expect(tasks.map(t => t.parentTaskId)).toEqual([null, 'wave', 'sub'])
    expect(tasks.map(t => [t.provider, t.model])).toEqual([
      ['Anthropic', 'claude-opus-5-5'], ['OpenAI', 'gpt-6-sol'], [null, null],
    ])
    expect(tasks[0]!.hasChildren).toBe(true)
    expect(tasks[2]!.hasChildren).toBe(false)
    expect(res.body.activeCount).toBe(3)
  })

  it('keeps failed tasks visible with their reason and hides finished ones unless include=all', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Mixed')
    taskSession('sess-done', strand.id)
    taskSession('sess-fail', strand.id)
    insertTask({ id: 'done', name: 'Done', status: 'completed', resultStatus: 'completed', sessionId: 'sess-done' })
    insertTask({ id: 'fail', name: 'Fail', status: 'failed', resultStatus: 'failed', errorMessage: 'exit 1', sessionId: 'sess-fail' })

    const active = await api('GET', `/api/strands/${strand.id}/tasks?include=active`)
    const activeTasks = active.body.tasks as Array<Record<string, unknown>>
    expect(activeTasks.map(t => t.id)).toEqual(['fail'])
    expect(activeTasks[0]!.errorMessage).toBe('exit 1')

    const all = await api('GET', `/api/strands/${strand.id}/tasks?include=all`)
    expect((all.body.tasks as Array<Record<string, unknown>>).map(t => t.id).sort()).toEqual(['done', 'fail'])
  })

  it('rejects an unknown include value and a foreign strand', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Guarded')
    const bad = await api('GET', `/api/strands/${strand.id}/tasks?include=everything`)
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe('invalid_include')

    const foreign = await api('GET', `/api/strands/${strand.id}/tasks`, undefined, otherToken)
    expect(foreign.status).toBe(404)
    expect((await api('GET', '/api/strands/does-not-exist/tasks')).status).toBe(404)
  })

  it('W6c: dismisses finished entries, reports dismissedAt, restores them and refuses live, foreign and unknown ids', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Ack')
    taskSession('sess-ack-done', strand.id)
    taskSession('sess-ack-fail', strand.id)
    taskSession('sess-ack-live', strand.id)
    insertTask({ id: 'ack-done', name: 'Done', status: 'completed', resultStatus: 'completed', sessionId: 'sess-ack-done' })
    insertTask({ id: 'ack-fail', name: 'Fail', status: 'failed', resultStatus: 'failed', errorMessage: 'exit 1', sessionId: 'sess-ack-fail' })
    insertTask({ id: 'ack-live', name: 'Live', status: 'running', sessionId: 'sess-ack-live' })

    const before = await api('GET', `/api/strands/${strand.id}/tasks?include=all`)
    expect((before.body.tasks as Array<Record<string, unknown>>).every(t => t.dismissedAt === null)).toBe(true)

    const ok = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['ack-done', 'ack-fail', 'ack-done'] })
    expect(ok.status).toBe(200)
    expect(ok.body.dismissed).toEqual(['ack-done', 'ack-fail'])
    expect(typeof ok.body.dismissedAt).toBe('string')

    const after = await api('GET', `/api/strands/${strand.id}/tasks?include=all`)
    const byId = Object.fromEntries((after.body.tasks as Array<Record<string, unknown>>).map(t => [t.id, t.dismissedAt]))
    expect(byId['ack-done']).toBe(ok.body.dismissedAt)
    expect(byId['ack-fail']).toBe(ok.body.dismissedAt)
    expect(byId['ack-live']).toBeNull()

    // Idempotent: a retry keeps the first timestamp.
    await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['ack-done'] })
    const again = await api('GET', `/api/strands/${strand.id}/tasks?include=all`)
    expect((again.body.tasks as Array<Record<string, unknown>>).find(t => t.id === 'ack-done')!.dismissedAt).toBe(ok.body.dismissedAt)

    const live = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['ack-live'] })
    expect(live.status).toBe(409)
    expect(live.body.code).toBe('task_live')

    const unknown = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['nope'] })
    expect(unknown.status).toBe(404)
    expect(unknown.body.code).toBe('task_not_found')

    for (const bad of [{}, { ids: [] }, { ids: [''] }, { ids: [42] }, { ids: Array.from({ length: 201 }, (_, i) => `t${i}`) }]) {
      const res = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, bad)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_ids')
    }

    const foreign = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['ack-done'] }, otherToken)
    expect(foreign.status).toBe(404)
    const foreignUndo = await api('POST', `/api/strands/${strand.id}/activity/undismiss`, { ids: ['ack-done'] }, otherToken)
    expect(foreignUndo.status).toBe(404)

    const restored = await api('POST', `/api/strands/${strand.id}/activity/undismiss`, { ids: ['ack-done'] })
    expect(restored.status).toBe(200)
    expect(restored.body.restored).toEqual(['ack-done'])
    const final = await api('GET', `/api/strands/${strand.id}/tasks?include=all`)
    const finalById = Object.fromEntries((final.body.tasks as Array<Record<string, unknown>>).map(t => [t.id, t.dismissedAt]))
    expect(finalById['ack-done']).toBeNull()
    expect(finalById['ack-fail']).toBe(ok.body.dismissedAt)
  })

  it('dismisses a new failed task in a strand with more tasks than the tree node cap', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Crowded')
    for (let i = 0; i < 230; i++) {
      const id = `crowd-old-${i}`
      taskSession(`sess-${id}`, strand.id)
      const minute = String(i % 60).padStart(2, '0')
      const hour = String(Math.floor(i / 60)).padStart(2, '0')
      insertTask({ id, name: `Old ${i}`, status: 'completed', resultStatus: 'completed', sessionId: `sess-${id}`, createdAt: `2026-10-31 ${hour}:${minute}:00` })
    }
    taskSession('sess-crowd-new-fail', strand.id)
    insertTask({ id: 'crowd-new-fail', name: 'New fail', status: 'failed', resultStatus: 'failed', errorMessage: 'exit 1', sessionId: 'sess-crowd-new-fail', createdAt: '2026-11-23 09:00:00' })
    taskSession('sess-crowd-new-live', strand.id)
    insertTask({ id: 'crowd-new-live', name: 'New live', status: 'running', sessionId: 'sess-crowd-new-live', createdAt: '2026-11-23 09:05:00' })

    const all = await api('GET', `/api/strands/${strand.id}/tasks?include=all`)
    const allIds = (all.body.tasks as Array<Record<string, unknown>>).map(t => t.id)
    expect(all.body.truncated).toBe(true)
    expect(allIds).toContain('crowd-new-fail')
    expect(allIds).not.toContain('crowd-old-0')

    const ok = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['crowd-new-fail', 'crowd-old-0'] })
    expect(ok.status).toBe(200)
    expect(ok.body.dismissed).toEqual(['crowd-new-fail', 'crowd-old-0'])

    const live = await api('POST', `/api/strands/${strand.id}/activity/dismiss`, { ids: ['crowd-new-live'] })
    expect(live.status).toBe(409)
    expect(live.body.code).toBe('task_live')

    const active = await api('GET', `/api/strands/${strand.id}/tasks?include=active`)
    const failed = (active.body.tasks as Array<Record<string, unknown>>).find(t => t.id === 'crowd-new-fail')
    expect(failed?.dismissedAt).toBe(ok.body.dismissedAt)
  })

  it('never leaks the tasks of another strand', async () => {
    const mine = sessionManager.createThread('1', 'main', 'Mine')
    const other = sessionManager.createThread('1', 'main', 'Other')
    taskSession('sess-other', other.id)
    insertTask({ id: 'other-task', name: 'Other', sessionId: 'sess-other' })

    expect((await api('GET', `/api/strands/${mine.id}/tasks`)).body.tasks).toEqual([])
    expect(((await api('GET', `/api/strands/${other.id}/tasks`)).body.tasks as unknown[]).length).toBe(1)
  })
})

describe('project suggestions (running assignment, Stufe 2)', () => {
  function project(id: string, name: string, archived = false): void {
    db.prepare(
      `INSERT INTO projects (id, user_id, name, color, archived, created_at, updated_at)
       VALUES (?, '1', ?, NULL, ?, datetime('now'), datetime('now'))`,
    ).run(id, name, archived ? 1 : 0)
  }

  it('delivers the open suggestion with the strand and drops it on accept', async () => {
    project('prj_haus', 'Haus & Handwerk')
    const strand = sessionManager.createThread('1', 'main', 'Dachrinne')
    expect(putStrandProjectSuggestion(db, {
      strandId: strand.id, userId: '1', projectId: 'prj_haus', confidence: 0.63, reason: 'Dachrinne am Haus',
    })).toBe(true)

    const listed = (await api('GET', '/api/strands')).body.strands as Thread[]
    expect(listed[0]!.projectSuggestion).toMatchObject({
      projectId: 'prj_haus',
      projectName: 'Haus & Handwerk',
      confidence: 0.63,
      reason: 'Dachrinne am Haus',
    })

    const accepted = await api('POST', `/api/strands/${strand.id}/project-suggestion/accept`)
    expect(accepted.status).toBe(200)
    expect((accepted.body.strand as Thread).projectId).toBe('prj_haus')
    expect((accepted.body.strand as Thread).projectSuggestion).toBeNull()

    const again = await api('POST', `/api/strands/${strand.id}/project-suggestion/accept`)
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('project_already_set')
  })

  it('buries a dismissed suggestion for good', async () => {
    project('prj_haus', 'Haus & Handwerk')
    const strand = sessionManager.createThread('1', 'main', 'Dachrinne')
    putStrandProjectSuggestion(db, {
      strandId: strand.id, userId: '1', projectId: 'prj_haus', confidence: 0.63, reason: 'Dachrinne am Haus',
    })

    const dismissed = await api('POST', `/api/strands/${strand.id}/project-suggestion/dismiss`)
    expect(dismissed.status).toBe(200)
    expect((dismissed.body.strand as Thread).projectSuggestion).toBeNull()
    expect((dismissed.body.strand as Thread).projectId).toBeNull()

    expect(putStrandProjectSuggestion(db, {
      strandId: strand.id, userId: '1', projectId: 'prj_haus', confidence: 0.74, reason: 'immer noch',
    })).toBe(false)
    const listed = (await api('GET', '/api/strands')).body.strands as Thread[]
    expect(listed[0]!.projectSuggestion).toBeNull()

    const second = await api('POST', `/api/strands/${strand.id}/project-suggestion/dismiss`)
    expect(second.status).toBe(404)
    expect(second.body.code).toBe('suggestion_not_found')
  })

  it('answers 404 without a suggestion, for a foreign strand and for an unknown id', async () => {
    project('prj_haus', 'Haus & Handwerk')
    const strand = sessionManager.createThread('1', 'main', 'Ohne Vorschlag')
    expect((await api('POST', `/api/strands/${strand.id}/project-suggestion/accept`)).status).toBe(404)
    expect((await api('POST', `/api/strands/${strand.id}/project-suggestion/dismiss`)).status).toBe(404)

    putStrandProjectSuggestion(db, {
      strandId: strand.id, userId: '1', projectId: 'prj_haus', confidence: 0.6, reason: 'x',
    })
    expect((await api('POST', `/api/strands/${strand.id}/project-suggestion/accept`, undefined, otherToken)).status).toBe(404)
    expect((await api('POST', '/api/strands/nope/project-suggestion/accept')).status).toBe(404)
  })

  it('never shows a suggestion on a strand that already has a project', async () => {
    project('prj_haus', 'Haus & Handwerk')
    project('prj_auto', 'Auto')
    const strand = sessionManager.createThread('1', 'main', 'Schon abgelegt')
    putStrandProjectSuggestion(db, {
      strandId: strand.id, userId: '1', projectId: 'prj_haus', confidence: 0.6, reason: 'x',
    })
    sessionManager.updateThread('1', strand.id, { projectId: 'prj_auto' })

    const listed = (await api('GET', '/api/strands')).body.strands as Thread[]
    expect(listed[0]!.projectId).toBe('prj_auto')
    expect(listed[0]!.projectSuggestion).toBeNull()
  })

  it('accepts an archived project the classifier proposed', async () => {
    project('prj_old', 'Olkus', true)
    const strand = sessionManager.createThread('1', 'main', 'Altes Projekt')
    putStrandProjectSuggestion(db, {
      strandId: strand.id, userId: '1', projectId: 'prj_old', confidence: 0.6, reason: 'x',
    })
    const accepted = await api('POST', `/api/strands/${strand.id}/project-suggestion/accept`)
    expect(accepted.status).toBe(200)
    expect((accepted.body.strand as Thread).projectId).toBe('prj_old')
  })
})

/**
 * GET /api/strands/:id/context — the status bar contract (plan 2026-09-24).
 * All fixtures are synthetic: invented session ids, invented token counts.
 */
describe('strand context telemetry', () => {
  function logRequest(sessionId: string, row: {
    provider?: string; model?: string; prompt?: number; completion?: number
    cacheRead?: number; cacheWrite?: number; at?: string
  }) {
    db.prepare(
      `INSERT INTO token_usage (timestamp, provider, model, prompt_tokens, completion_tokens, cache_read, cache_write, estimated_cost, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      row.at ?? '2026-09-24 10:00:00',
      row.provider ?? 'anthropic',
      row.model ?? 'default-model',
      row.prompt ?? 0,
      row.completion ?? 0,
      row.cacheRead ?? 0,
      row.cacheWrite ?? 0,
      sessionId,
    )
  }

  function logVoiceNote(sessionId: string, at: string) {
    db.prepare(
      `INSERT INTO token_usage (timestamp, provider, model, prompt_tokens, completion_tokens, cache_read, cache_write, estimated_cost, session_id, kind)
       VALUES (?, 'gemini', 'tts-preview', 420, 0, 0, 0, 0, ?, 'voice_note')`,
    ).run(at, sessionId)
  }

  it('ignores a voice-note estimate booked on the strand and keeps the last real request', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Voice note strand')
    logRequest(strand.id, { prompt: 3_000, cacheRead: 90_000, at: '2026-09-24 10:00:00' })
    logVoiceNote(strand.id, '2026-09-24 10:09:00')
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.status).toBe(200)
    expect(res.body.measurement).toMatchObject({
      state: 'measured',
      requestTokens: 93_000,
      measuredProviderId: 'anthropic',
      measuredAt: '2026-09-24T10:00:00Z',
      stale: false,
      estimated: false,
    })
  })

  it('reports the last request only, cache tokens included, never the billing total', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Context test')
    logRequest(strand.id, { prompt: 40_000, at: '2026-09-24 10:00:00' })
    logRequest(strand.id, { prompt: 2_000, cacheRead: 30_000, cacheWrite: 500, completion: 800, at: '2026-09-24 10:05:00' })
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.status).toBe(200)
    expect(res.body.measurement).toMatchObject({
      state: 'measured',
      requestTokens: 32_500,
      inputTokens: 2_000,
      cacheReadTokens: 30_000,
      cacheWriteTokens: 500,
      outputTokens: 800,
      measuredAt: '2026-09-24T10:05:00Z',
      measuredModelId: 'default-model',
      stale: false,
      estimated: false,
    })
  })

  it('answers unknown (null, not zero) for a strand that never ran', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Fresh')
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.status).toBe(200)
    expect(res.body.measurement).toMatchObject({ state: 'unknown', requestTokens: null, measuredAt: null })
    // No transcript metric row yet -> no trim basis at all, and no invented one.
    expect(res.body.transcript).toMatchObject({ state: 'unknown', estimatedTokens: null, budgetTokens: null })
  })

  it('reports the output cap as a cap and never as a usable input budget', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Cap')
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    const budget = res.body.budget as Record<string, unknown>
    // The runtime never subtracts maxTokens from the input side (it is catalog
    // metadata), so no derived "usable budget" may appear in the contract.
    expect(Object.keys(budget).sort()).toEqual(['contextWindow', 'outputCapSource', 'outputCapTokens'])
    if (budget.outputCapTokens !== null) expect(budget.outputCapSource).toBe('model_catalog')
  })

  it('keeps the transcript trim basis separate from the measured request total', async () => {
    // A big system prompt plus memory makes the REQUEST large while the
    // transcript the trimmer sees stays small. Comparing the request total
    // against the 24k transcript budget would light up permanently.
    const strand = sessionManager.createThread('1', 'main', 'Big prompt, short talk')
    logRequest(strand.id, { prompt: 4_000, cacheRead: 176_000, at: '2026-09-24 11:00:00' })
    db.prepare(
      `INSERT INTO tool_calls (timestamp, session_id, tool_name, input, output, duration_ms, status)
       VALUES (?, ?, 'strand_context', ?, '{}', 0, 'success')`,
    ).run('2026-09-24 11:00:00', strand.id, JSON.stringify({ budgetTokens: 24_000, keptTokens: 6_200, trimmed: 0 }))
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.measurement).toMatchObject({ requestTokens: 180_000 })
    expect(res.body.transcript).toMatchObject({
      state: 'measured', estimatedTokens: 6_200, budgetTokens: 24_000, at: '2026-09-24T11:00:00Z', estimated: true,
    })
    // The trim basis is the transcript one, far below its budget.
    const transcript = res.body.transcript as { estimatedTokens: number; budgetTokens: number }
    expect(transcript.estimatedTokens / transcript.budgetTokens).toBeLessThan(0.3)
  })

  it('marks a measurement from another provider as stale even when the model id matches', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Provider switch')
    logRequest(strand.id, { provider: 'openrouter', model: 'default-model', prompt: 3_000 })
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.measurement).toMatchObject({ measuredProviderId: 'openrouter', measuredModelId: 'default-model', stale: true })
    expect(res.body.model).toMatchObject({ providerId: 'anthropic', modelId: 'default-model' })
  })

  it('does not call a measurement stale just because the provider id is a uuid', async () => {
    // Regression, found on the emulator: every provider created through the UI
    // has a uuid id, while token_usage stores the pi-ai provider slug. The
    // status bar showed "other model" on a strand that had never switched.
    const uuid = '4ac0eadd-973b-42b5-a661-d5418426a11f'
    saveProviders({
      providers: [
        { id: 'anthropic', name: 'Anthropic', type: 'anthropic-messages', providerType: 'anthropic', provider: 'anthropic', baseUrl: 'https://example.invalid', apiKey: '', enabledModels: ['default-model'] },
        { id: uuid, name: 'ollama', type: 'openai-completions', providerType: 'ollama', provider: 'ollama', baseUrl: 'https://example.invalid', apiKey: '', enabledModels: ['qwen3.8:27b-mlx'], modelStatuses: { 'qwen3.8:27b-mlx': 'connected' } },
      ],
      activeProvider: 'anthropic',
      activeModel: 'default-model',
      fallbackProvider: uuid,
      fallbackModel: 'qwen3.8:27b-mlx',
    })
    const strand = sessionManager.createThread('1', 'main', 'Uuid provider')
    await api('PATCH', `/api/strands/${strand.id}/model`, { providerId: uuid, modelId: 'qwen3.8:27b-mlx' })
    logRequest(strand.id, { provider: 'ollama', model: 'qwen3.8:27b-mlx', prompt: 18_450 })
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.model).toMatchObject({ providerId: uuid, modelId: 'qwen3.8:27b-mlx' })
    expect(res.body.measurement).toMatchObject({ measuredProviderId: 'ollama', requestTokens: 18_450, stale: false })
  })

  it('still marks a real provider change stale when the current provider has a uuid id', async () => {
    const uuid = '4ac0eadd-973b-42b5-a661-d5418426a11f'
    saveProviders({
      providers: [
        { id: 'anthropic', name: 'Anthropic', type: 'anthropic-messages', providerType: 'anthropic', provider: 'anthropic', baseUrl: 'https://example.invalid', apiKey: '', enabledModels: ['default-model'] },
        { id: uuid, name: 'ollama', type: 'openai-completions', providerType: 'ollama', provider: 'ollama', baseUrl: 'https://example.invalid', apiKey: '', enabledModels: ['qwen3.8:27b-mlx'], modelStatuses: { 'qwen3.8:27b-mlx': 'connected' } },
      ],
      activeProvider: 'anthropic',
      activeModel: 'default-model',
      fallbackProvider: uuid,
      fallbackModel: 'qwen3.8:27b-mlx',
    })
    const strand = sessionManager.createThread('1', 'main', 'Uuid provider switch')
    await api('PATCH', `/api/strands/${strand.id}/model`, { providerId: uuid, modelId: 'qwen3.8:27b-mlx' })
    logRequest(strand.id, { provider: 'openrouter', model: 'qwen3.8:27b-mlx', prompt: 4_000 })
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.measurement).toMatchObject({ measuredProviderId: 'openrouter', stale: true })
  })

  it('marks a measurement taken on another model as stale', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Model switch')
    logRequest(strand.id, { model: 'old-model', prompt: 5_000 })
    await api('PATCH', `/api/strands/${strand.id}/model`, { providerId: 'openai', modelId: 'pinned-model' })
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.measurement).toMatchObject({ measuredModelId: 'old-model', stale: true })
    expect(res.body.model).toMatchObject({ modelId: 'pinned-model', source: 'strand' })
  })

  it('reports the resolver source of the current model, not a guessed inheritance', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Inherited')
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.model).toMatchObject({ providerId: 'anthropic', modelId: 'default-model', source: 'global' })
  })

  it('surfaces the last real compaction and ignores untrimmed metric rows', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Compaction')
    db.prepare(
      `INSERT INTO tool_calls (timestamp, session_id, tool_name, input, output, duration_ms, status)
       VALUES (?, ?, 'strand_context', ?, '{}', 0, 'success')`,
    ).run('2026-09-24 09:00:00', strand.id, JSON.stringify({ budgetTokens: 24_000, keptTokens: 22_000, trimmed: 5 }))
    db.prepare(
      `INSERT INTO tool_calls (timestamp, session_id, tool_name, input, output, duration_ms, status)
       VALUES (?, ?, 'strand_context', ?, '{}', 0, 'success')`,
    ).run('2026-09-24 09:10:00', strand.id, JSON.stringify({ budgetTokens: 24_000, keptTokens: 23_000, trimmed: 0 }))
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.body.lastCompaction).toMatchObject({ droppedMessages: 5, keptTokens: 22_000, at: '2026-09-24T09:00:00Z' })
  })

  it('never mixes two strands of the same persona runtime', async () => {
    const a = sessionManager.createThread('1', 'main', 'A')
    const b = sessionManager.createThread('1', 'main', 'B')
    logRequest(a.id, { prompt: 11_111 })
    logRequest(b.id, { prompt: 77_777 })
    expect((await api('GET', `/api/strands/${a.id}/context`)).body.measurement).toMatchObject({ requestTokens: 11_111 })
    expect((await api('GET', `/api/strands/${b.id}/context`)).body.measurement).toMatchObject({ requestTokens: 77_777 })
  })

  it('does not leak a foreign strand (404, no measurement)', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Private')
    logRequest(strand.id, { prompt: 9_000 })
    const res = await api('GET', `/api/strands/${strand.id}/context`, undefined, otherToken)
    expect(res.status).toBe(404)
    expect(res.body).not.toHaveProperty('measurement')
  })

  it('reports effective project scope only for empty project strands, retained scope after assignment and switching', async () => {
    db.prepare("INSERT INTO projects(id,user_id,name) VALUES ('scope-A','1','A'),('scope-B','1','B')").run()
    const fresh = sessionManager.createThread('1', 'main', 'Fresh', 'scope-B')
    const first = await api('GET', `/api/strands/${fresh.id}/context`)
    expect(first.body.isolation).toMatchObject({ effectivePolicy: 'project-isolated', dataScope: 'project', historyRetained: false })
    const retained = sessionManager.createThread('1', 'main', 'Retained')
    db.prepare("INSERT INTO chat_messages(session_id,role,content) VALUES (?,'user','RETAINED_SENTINEL')").run(retained.id)
    for (const project of ['scope-A', 'scope-B', 'scope-A']) {
      db.prepare('UPDATE sessions SET project_id=? WHERE id=?').run(project, retained.id)
      const res = await api('GET', `/api/strands/${retained.id}/context`)
      expect(res.body.isolation).toMatchObject({ policy: 'project-isolated', effectivePolicy: 'strand-only', dataScope: 'strand', historyRetained: true })
    }
  })

  it('reports the persisted strand-only policy instead of project-isolated', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Strand only')
    db.prepare("UPDATE sessions SET context_policy='strand-only' WHERE id=?").run(strand.id)
    const res = await api('GET', `/api/strands/${strand.id}/context`)
    expect(res.status).toBe(200)
    expect(res.body.isolation).toMatchObject({ policy: 'strand-only', dataScope: 'strand' })
  })

  it('returns metadata only and rejects foreign-owner context reads and stale-persona provenance', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Fixture')
    const { recordContextManifest } = await import('@axiom/core')
    recordContextManifest(db, strand.id, 'main', '<scoped_memory>PRIVATE_SENTINEL</scoped_memory>', [])
    const own = await api('GET', `/api/strands/${strand.id}/context`)
    expect(own.status).toBe(200)
    expect(own.body.isolation).toMatchObject({ policy: 'project-isolated', dataScope: 'strand', provenance: { sources: expect.any(Array) } })
    expect(JSON.stringify(own.body)).not.toContain('PRIVATE_SENTINEL')
    const foreign = await api('GET', `/api/strands/${strand.id}/context`, undefined, otherToken)
    expect(foreign.status).toBe(404)
    expect(foreign.body).not.toHaveProperty('isolation')
    db.prepare("UPDATE sessions SET agent_id = 'coder' WHERE id = ?").run(strand.id)
    const switched = await api('GET', `/api/strands/${strand.id}/context`)
    expect((switched.body.isolation as { provenance: unknown }).provenance).toBeNull()
  })

  it('requires authentication', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Auth')
    const res = await fetch(`${baseUrl}/api/strands/${strand.id}/context`)
    expect(res.status).toBe(401)
  })
})


describe('strand persona and working mode', () => {
  it('preserves identity for historical strands and persists all transitions without losing history or workers', async () => {
    const legacy = sessionManager.createThread('1', 'coder', 'Direct specialist')
    expect(legacy).toMatchObject({ agentId: 'coder', workingMode: 'main' })
    db.prepare('INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, 1, ?, ?, ?)')
      .run(legacy.id, 'user', 'Original context', 'coder')
    const store = new TaskStore(db)
    const worker = store.create({ name: 'Specialist worker', prompt: 'work', triggerType: 'user', agentId: 'coder', delegatedBy: 'main', sessionId: legacy.id })
    store.update(worker.id, { status: 'running' })
    const transitions = [
      { agentId: 'main', workingMode: 'auto' },
      { workingMode: 'main' },
      { agentId: 'coder' },
      { agentId: 'main', workingMode: 'auto' },
      { agentId: 'coder' },
      { agentId: 'main', workingMode: 'main' },
    ] as const
    for (const patch of transitions) {
      const result = await api('PATCH', `/api/strands/${legacy.id}`, patch)
      expect(result.status).toBe(200)
      const expected = { agentId: 'agentId' in patch ? patch.agentId : 'main', workingMode: 'workingMode' in patch ? patch.workingMode : 'main' }
      expect(result.body.strand).toMatchObject(expected)
      expect((await api('GET', `/api/strands/${legacy.id}`)).body.strand).toMatchObject(expected)
      expect(store.getById(worker.id)).toMatchObject({ agentId: 'coder', delegatedBy: 'main', status: 'running' })
    }
    const rows = db.prepare('SELECT content, metadata FROM chat_messages WHERE session_id = ? ORDER BY id').all(legacy.id) as Array<{ content: string; metadata: string | null }>
    expect(rows[0].content).toBe('Original context')
    expect(rows.slice(1)).toHaveLength(transitions.length)
    expect(rows.slice(1).every(row => JSON.parse(row.metadata!).type === 'strand_identity_change')).toBe(true)
    expect(evicted.some(e => e.agentId === 'coder' && e.sessionId === legacy.id)).toBe(true)
    const count = rows.length
    expect((await api('PATCH', `/api/strands/${legacy.id}`, { workingMode: 'main' })).status).toBe(200)
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?').get(legacy.id)).toEqual({ n: count })
  })

  it('rejects archived folder personas through HTTP but permits the current identity no-op', async () => {
    fs.mkdirSync(path.join(tempDataDir, 'agents', 'oldie'), { recursive: true })
    db.prepare('INSERT INTO personas (id, archived) VALUES (?, 1)').run('oldie')
    try {
      const strand = sessionManager.createThread('1', 'main', 'Archived validation')
      const result = await api('PATCH', `/api/strands/${strand.id}`, { agentId: 'oldie' })
      expect(result.status).toBe(400)
      expect(result.body.code).toBe('unknown_agent')
      expect(sessionManager.getThread('1', strand.id)?.agentId).toBe('main')
      expect(evicted).toEqual([])
      expect(db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?').get(strand.id)).toEqual({ n: 0 })
      const historical = sessionManager.createThread('1', 'oldie', 'Historical archived persona')
      expect((await api('PATCH', `/api/strands/${historical.id}`, { agentId: 'oldie' })).status).toBe(200)
      expect((await api('PATCH', `/api/strands/${historical.id}`, { agentId: 'main' })).status).toBe(200)
    } finally {
      db.prepare('DELETE FROM personas WHERE id = ?').run('oldie')
      fs.rmSync(path.join(tempDataDir, 'agents', 'oldie'), { recursive: true, force: true })
    }
  })

  it('rejects unknown persona, invalid mode, specialist Auto, foreign ownership and active turns atomically', async () => {
    const strand = sessionManager.createThread('1', 'main', 'Validation')
    for (const patch of [{ agentId: 'missing' }, { agentId: '' }, { workingMode: 'bogus' }, { agentId: 'coder', workingMode: 'auto' }]) {
      expect((await api('PATCH', `/api/strands/${strand.id}`, patch)).status).toBe(400)
    }
    const foreign = sessionManager.createThread('2', 'main', 'Other user')
    expect((await api('PATCH', `/api/strands/${foreign.id}`, { workingMode: 'auto' })).status).toBe(404)
    busySessions.push(strand.id)
    expect((await api('PATCH', `/api/strands/${strand.id}`, { workingMode: 'auto' })).status).toBe(409)
    expect((await api('PATCH', `/api/strands/${strand.id}`, { agentId: 'coder' })).status).toBe(409)
    expect(sessionManager.getThread('1', strand.id)).toMatchObject({ agentId: 'main', workingMode: 'main' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?').get(strand.id)).toEqual({ n: 0 })
  })
})
