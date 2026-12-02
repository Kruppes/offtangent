/**
 * `GET /api/strands?q=` (web redesign W1): title + message content search,
 * against a real SessionManager and an in-memory database with the FTS index.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { initDatabase, SessionManager } from '@axiom/core'
import type { AgentCore, Database, Thread } from '@axiom/core'
import { createStrandsRouters } from './route.js'
import { escapeLike, excerptAround, searchStrands, toFtsPrefixQuery } from './search.js'
import { parseSearchQuery } from './schema.js'
import { generateAccessToken } from '../../../auth.js'

type Strand = Thread & { matchSnippet?: string }

let db: Database
let server: http.Server
let baseUrl: string
let token: string
let otherToken: string
let sessionManager: SessionManager
let tempDataDir: string
let previousDataDir: string | undefined

beforeAll(async () => {
  previousDataDir = process.env.DATA_DIR
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strand-search-'))
  process.env.DATA_DIR = tempDataDir
  db = initDatabase(':memory:')
  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(1, 'first', 'x', 'admin')
  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(2, 'second', 'x', 'user')
  sessionManager = new SessionManager({ db, memoryDir: path.join(tempDataDir, 'memory'), timeoutMinutes: 0 })
  const agentCore = { getSessionManager: () => sessionManager } as unknown as AgentCore
  const app = express()
  app.use(express.json())
  const routers = createStrandsRouters({ db, getAgentCore: () => agentCore, getNowSetMode: () => 'manual' })
  app.use('/api/strands', routers.strands)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  baseUrl = `http://localhost:${(server.address() as { port: number }).port}`
  token = generateAccessToken({ userId: 1, username: 'first', role: 'admin' })
  otherToken = generateAccessToken({ userId: 2, username: 'second', role: 'user' })
})

afterAll(async () => {
  await new Promise<void>((res, rej) => server.close(e => (e ? rej(e) : res())))
  db.close()
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(tempDataDir, { recursive: true, force: true })
})

beforeEach(() => {
  db.exec('DELETE FROM chat_messages; DELETE FROM strand_tags; DELETE FROM tags; DELETE FROM sessions;')
})

function strand(title: string, userId = '1', activity?: string): Thread {
  const created = sessionManager.createThread(userId, 'main', title)
  if (activity) db.prepare('UPDATE sessions SET last_activity = ? WHERE id = ?').run(activity, created.id)
  return created
}

function message(sessionId: string, content: string, role: 'user' | 'assistant' | 'tool' = 'user', userId = 1): void {
  db.prepare('INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, ?, ?, ?, ?)').run(sessionId, userId, role, content, 'main')
}

async function list(query: string, bearer = token): Promise<{ status: number; strands: Strand[]; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/strands?${query}`, { headers: { Authorization: `Bearer ${bearer}` } })
  const body = await res.json() as Record<string, unknown>
  return { status: res.status, strands: (body.strands as Strand[] | undefined) ?? [], body }
}

describe('strand search query helpers', () => {
  it('escapes LIKE wildcards and the escape character', async () => {
    expect(escapeLike('100%_a\\b')).toBe('100\\%\\_a\\\\b')
  })

  it('builds quoted prefix terms and drops FTS syntax', async () => {
    expect(toFtsPrefixQuery('roof repair')).toBe('"roof"* "repair"*')
    expect(toFtsPrefixQuery('a" OR NEAR(x*')).toBe('"a"* "OR"* "NEAR"* "x"*')
    expect(toFtsPrefixQuery('%%__')).toBe('"__"*')
    expect(toFtsPrefixQuery('%% -- ')).toBeNull()
  })

  it('validates q: blank is no search, 2..200 characters, single string only', async () => {
    expect(parseSearchQuery(undefined)).toEqual({ ok: true, value: undefined })
    expect(parseSearchQuery('   ')).toEqual({ ok: true, value: undefined })
    expect(parseSearchQuery(' ab ')).toEqual({ ok: true, value: 'ab' })
    expect(parseSearchQuery('a')).toMatchObject({ ok: false, code: 'invalid_q' })
    expect(parseSearchQuery('x'.repeat(201))).toMatchObject({ ok: false, code: 'invalid_q' })
    expect(parseSearchQuery('x'.repeat(200))).toMatchObject({ ok: true })
    expect(parseSearchQuery(['ab', 'cd'])).toMatchObject({ ok: false, code: 'invalid_q' })
  })

  it('returns message hits with a plain excerpt before title-only hits', async () => {
    const byTitle = strand('Garden lamp plan')
    const byMessage = strand('Unrelated title')
    message(byMessage.id, 'We should replace the lamp in the hallway before winter.')
    const hits = await searchStrands(db, 1, 'lamp', { includeArchived: false })
    expect(hits.ids).toEqual([byMessage.id, byTitle.id])
    expect(hits.snippets.get(byMessage.id)).toContain('lamp')
    expect(hits.snippets.has(byTitle.id)).toBe(false)
  })
})

describe('strand search without a usable FTS index (LIKE fallback)', () => {
  it('searches message content with an escaped, parameterised LIKE and builds an excerpt', async () => {
    const plain = initDatabase(':memory:')
    try {
      plain.exec(`
        DROP TRIGGER IF EXISTS chat_messages_fts_insert;
        DROP TRIGGER IF EXISTS chat_messages_fts_delete;
        DROP TRIGGER IF EXISTS chat_messages_fts_update;
        DROP TABLE IF EXISTS chat_messages_fts;
      `)
      plain.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(1, 'first', 'x', 'admin')
      const manager = new SessionManager({ db: plain, memoryDir: path.join(tempDataDir, 'memory-like'), timeoutMinutes: 0 })
      const say = (id: string, content: string, role = 'user') => plain.prepare('INSERT INTO chat_messages (session_id, user_id, role, content, agent_id) VALUES (?, ?, ?, ?, ?)').run(id, 1, role, content, 'main')
      const lamp = manager.createThread('1', 'main', 'Unrelated title')
      say(lamp.id, 'We should replace the LAMP in the hallway before winter.')
      const percent = manager.createThread('1', 'main', 'Second')
      say(percent.id, 'The offer was 100% off for members.')
      const digits = manager.createThread('1', 'main', 'Third')
      say(digits.id, 'The offer was 1000 off for members.')
      const tool = manager.createThread('1', 'main', 'Fourth')
      say(tool.id, 'lamp inventory', 'tool')
      const archived = manager.createThread('1', 'main', 'Fifth')
      say(archived.id, 'old lamp receipt')
      plain.prepare('UPDATE sessions SET archived = 1 WHERE id = ?').run(archived.id)

      const hits = await searchStrands(plain, 1, 'lamp', { includeArchived: false })
      expect(hits.ids).toEqual([lamp.id])
      expect(hits.snippets.get(lamp.id)).toBe('We should replace the LAMP in the hallway before winter.')
      expect((await searchStrands(plain, 1, 'lamp', { includeArchived: true })).ids.sort()).toEqual([lamp.id, archived.id].sort())
      // `%` is literal: "100%" must not match "1000".
      expect((await searchStrands(plain, 1, '100%', { includeArchived: false })).ids).toEqual([percent.id])
      expect((await searchStrands(plain, 1, "x' OR '1'='1", { includeArchived: false })).ids).toEqual([])
    } finally {
      plain.close()
    }
  })

  it('caps an oversized query itself instead of trusting the route (review m6)', async () => {
    const hit = strand('Plain title')
    message(hit.id, `lamp ${'x'.repeat(300)}`)
    const huge = `lamp ${'x'.repeat(100000)}`
    const started = Date.now()
    const hits = await searchStrands(db, 1, huge, { includeArchived: false })
    expect(Date.now() - started).toBeLessThan(2000)
    // Same answer as the query cut to STRAND_SEARCH_MAX_LENGTH.
    expect(hits.ids).toEqual((await searchStrands(db, 1, huge.slice(0, 200), { includeArchived: false })).ids)
    expect(hits.ids).toEqual([hit.id])
    expect(await searchStrands(db, 1, ' '.repeat(100000), { includeArchived: false })).toEqual({ ids: [], snippets: new Map(), titleIds: [], metaIds: [] })
  })

  it('searches message content literally when the query has no word characters', async () => {
    const percent = strand('Plain title')
    message(percent.id, 'Battery at 5%% right now')
    strand('Another title')
    const hits = await searchStrands(db, 1, '%%', { includeArchived: false })
    expect(hits.ids).toEqual([percent.id])
    expect(hits.snippets.get(percent.id)).toContain('5%%')
  })

  it('cuts a long fallback excerpt around the match', async () => {
    const text = `${'a'.repeat(100)} needle ${'b'.repeat(100)}`
    const excerpt = excerptAround(text, 'NEEDLE')
    expect(excerpt.startsWith('…')).toBe(true)
    expect(excerpt.endsWith('…')).toBe(true)
    expect(excerpt).toContain('needle')
    expect(excerpt.length).toBeLessThan(140)
  })
})

describe('GET /api/strands?q=', () => {
  it('finds strands by title and by message content, with a snippet for message hits', async () => {
    const titleHit = strand('Quarterly budget review', '1', '2026-09-01 10:00:00')
    const messageHit = strand('Weekly sync', '1', '2026-09-02 10:00:00')
    const miss = strand('Something else', '1', '2026-09-03 10:00:00')
    message(messageHit.id, 'The budget for the trip needs another look.')
    message(miss.id, 'Nothing to see here.')

    const res = await list('q=budget')
    expect(res.status).toBe(200)
    // Title hits rank before message hits, even with older activity.
    expect(res.strands.map(s => s.id)).toEqual([titleHit.id, messageHit.id])
    expect(res.strands[0]!.matchSnippet).toBeUndefined()
    expect(res.strands[1]!.matchSnippet).toContain('budget')
  })

  it('finds a German compound by its beginning (Hausordnung finds Hausordnungen, also with umlauts)', async () => {
    const hit = strand('Plain')
    message(hit.id, 'Die Hausordnungen für das Erdgeschoss liegen bei Müller.', 'assistant')
    strand('Other')
    expect((await list('q=Hausordnung')).strands.map(s => s.id)).toEqual([hit.id])
    expect((await list('q=hausordn')).strands.map(s => s.id)).toEqual([hit.id])
    expect((await list('q=Mueller')).strands).toEqual([])
    expect((await list('q=Mull')).strands.map(s => s.id)).toEqual([hit.id])
  })

  it('matches the word being typed as a prefix and is case-insensitive', async () => {
    const hit = strand('Plain')
    message(hit.id, 'Photosynthesis explained in short.', 'assistant')
    expect((await list('q=PHOTOSYN')).strands.map(s => s.id)).toEqual([hit.id])
  })

  it('ignores tool rows and strands of other users', async () => {
    const own = strand('Own strand')
    message(own.id, 'secretword appears only in a tool row', 'tool')
    const foreign = strand('Foreign strand', '2')
    message(foreign.id, 'secretword in a foreign strand', 'user', 2)
    expect((await list('q=secretword')).strands).toEqual([])
    expect((await list('q=secretword', otherToken)).strands.map(s => s.id)).toEqual([foreign.id])
  })

  it('treats SQL and LIKE special characters literally', async () => {
    const percent = strand('Discount 100% off')
    const underscore = strand('file_name notes')
    strand('filename notes')
    strand('Discount 1000 off')
    expect((await list(`q=${encodeURIComponent('100%')}`)).strands.map(s => s.id)).toEqual([percent.id])
    expect((await list(`q=${encodeURIComponent('e_n')}`)).strands.map(s => s.id)).toEqual([underscore.id])
    const injection = await list(`q=${encodeURIComponent("x' OR '1'='1")}`)
    expect(injection.status).toBe(200)
    expect(injection.strands).toEqual([])
    const fts = await list(`q=${encodeURIComponent('"unbalanced NEAR(')}`)
    expect(fts.status).toBe(200)
  })

  it('hides archived strands unless include_archived=1', async () => {
    const archived = strand('Archived harbour notes')
    sessionManager.updateThread('1', archived.id, { archived: true })
    const live = strand('Live harbour notes')
    expect((await list('q=harbour')).strands.map(s => s.id)).toEqual([live.id])
    expect((await list('q=harbour&include_archived=1')).strands.map(s => s.id).sort()).toEqual([archived.id, live.id].sort())
  })

  it('paginates the hits with limit/offset and combines with other filters', async () => {
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const s = strand(`Meadow ${i}`, '1', `2026-09-0${i + 1} 10:00:00`)
      ids.unshift(s.id)
    }
    strand('Other topic', '1', '2026-09-09 10:00:00')
    const first = await list('q=meadow&limit=2&offset=0')
    const second = await list('q=meadow&limit=2&offset=2')
    const third = await list('q=meadow&limit=2&offset=4')
    expect([...first.strands, ...second.strands, ...third.strands].map(s => s.id)).toEqual(ids)
    expect(third.strands).toHaveLength(1)
    expect((await list('q=meadow&agent_id=main&limit=100')).strands).toHaveLength(5)
    expect((await list('q=meadow&unread=1')).status).toBe(200)
  })

  it('ranks title hits, then tag/preview hits, then content hits before LIMIT/OFFSET, with stable pages', async () => {
    // 130 strands that only mention the word in an older message, all with a
    // newer activity than the one title hit at the very end of the inbox.
    const contentIds: string[] = []
    const stamp = (i: number) => `2026-10-${String(1 + Math.floor(i / 24)).padStart(2, '0')} ${String(i % 24).padStart(2, '0')}:00:00`
    for (let i = 0; i < 130; i++) {
      const s = strand(`Topic ${i}`, '1', stamp(i + 20))
      message(s.id, 'We set up the mac mini for the build.')
      message(s.id, 'Done, next step tomorrow.', 'assistant')
      contentIds.unshift(s.id)
    }
    // Same activity for two content hits: the id tiebreaker keeps pages apart.
    db.prepare('UPDATE sessions SET last_activity = ? WHERE id IN (?, ?)').run(stamp(80), contentIds[10], contentIds[11])
    const pinnedContent = contentIds[60]!
    sessionManager.updateThread('1', pinnedContent, { pinned: true })
    const preview = strand('Shopping list', '1', stamp(5))
    message(preview.id, 'Buy a new mac charger.')
    const tagged = strand('Hardware', '1', stamp(4))
    message(tagged.id, 'The mac keyboard is broken.')
    message(tagged.id, 'Ordered a replacement.', 'assistant')
    db.prepare('INSERT INTO tags (id, user_id, name) VALUES (?, ?, ?)').run('tag-macos', '1', 'macos')
    db.prepare('INSERT INTO strand_tags (strand_id, tag_id) VALUES (?, ?)').run(tagged.id, 'tag-macos')
    const titleHit = strand('Mac Studio setup', '1', '2026-01-01 08:00:00')
    message(titleHit.id, 'Unrelated content.')
    strand('No hit at all', '1', '2026-12-01 08:00:00')

    const first = await list('q=mac&limit=100&offset=0')
    expect(first.status).toBe(200)
    expect(first.strands).toHaveLength(100)
    expect(first.strands[0]!.id).toBe(titleHit.id)
    // Tag and preview hits share one class, latest activity first.
    expect(first.strands.slice(1, 3).map(s => s.id)).toEqual([preview.id, tagged.id])
    // Inside the content class the inbox order holds: pinned, then activity.
    expect(first.strands[3]!.id).toBe(pinnedContent)

    const second = await list('q=mac&limit=100&offset=100')
    const third = await list('q=mac&limit=100&offset=200')
    expect(third.strands).toEqual([])
    const all = [...first.strands, ...second.strands].map(s => s.id)
    expect(all).toHaveLength(133)
    expect(new Set(all).size).toBe(133)
    expect(all.slice(3)).toEqual([pinnedContent, ...contentIds.filter(id => id !== pinnedContent)].sort((a, b) => {
      const row = (id: string) => db.prepare('SELECT last_activity, started_at FROM sessions WHERE id = ?').get(id) as { last_activity: string; started_at: string }
      if (a === pinnedContent) return -1
      if (b === pinnedContent) return 1
      const ra = row(a)
      const rb = row(b)
      return rb.last_activity.localeCompare(ra.last_activity) || rb.started_at.localeCompare(ra.started_at) || (a < b ? -1 : a > b ? 1 : 0)
    }))
    // Small pages walk the same order without gaps or duplicates.
    const paged: string[] = []
    for (let offset = 0; offset < 140; offset += 7) paged.push(...(await list(`q=mac&limit=7&offset=${offset}`)).strands.map(s => s.id))
    expect(paged).toEqual(all)
    // Without q nothing changes: pinned first, then the newest activity.
    const plain = await list('limit=3')
    expect(plain.strands.map(s => s.id)).toEqual([pinnedContent, db.prepare("SELECT id FROM sessions WHERE title = 'No hit at all'").pluck().get(), contentIds.find(id => id !== pinnedContent)])
  })

  it('rejects a too short, too long or repeated q with 400 invalid_q', async () => {
    expect((await list('q=a')).body).toMatchObject({ code: 'invalid_q' })
    expect((await list(`q=${'x'.repeat(201)}`)).status).toBe(400)
    expect((await list('q=ab&q=cd')).status).toBe(400)
    expect((await list('q=')).status).toBe(200)
  })

  it('requires authentication', async () => {
    const res = await fetch(`${baseUrl}/api/strands?q=test`)
    expect(res.status).toBe(401)
  })
})

describe('independent review', () => {
  it('review: 16382 title hits remain pageable without exceeding the parameter limit', async () => {
    const seed = strand('Needle title')
    db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 16381)
      INSERT INTO sessions(id, user_id, source, type, started_at, session_user, agent_id, title)
      SELECT 'bulk-' || n.x, s.user_id, s.source, s.type, s.started_at, s.session_user, s.agent_id, s.title
      FROM n CROSS JOIN sessions s WHERE s.id = ?`).run(seed.id)
    const result = await list('q=needle&limit=100')
    expect(result.status).toBe(200)
    expect(result.strands).toHaveLength(100)
  })
  it('review: a matching tag alone must not add new hits', async () => {
    const onlyTag = strand('No relevant title')
    message(onlyTag.id, 'unrelated text')
    db.prepare('INSERT INTO tags(id, user_id, name) VALUES (?, ?, ?)').run('tag-only', '1', 'needle')
    db.prepare('INSERT INTO strand_tags(strand_id, tag_id) VALUES (?, ?)').run(onlyTag.id, 'tag-only')
    expect((await list('q=needle')).strands).toEqual([])
  })
  it('review: equal content-only hits still get the advertised id tiebreaker', async () => {
    const seed = strand('Unrelated topic', '1', '2026-01-01')
    const create = db.prepare(`INSERT INTO sessions(id, user_id, source, type, started_at, last_activity, session_user, agent_id, title)
      SELECT ?, user_id, source, type, started_at, last_activity, session_user, agent_id, title FROM sessions WHERE id = ?`)
    // Deliberately insert z before a; both have identical timestamps.
    create.run('zz-last', seed.id); create.run('aa-first', seed.id)
    for (const id of ['zz-last', 'aa-first']) { message(id, 'needle in an old message'); message(id, 'other preview', 'assistant') }
    const hits = await searchStrands(db, 1, 'needle', { includeArchived: false })
    expect(hits.titleIds).toEqual([]); expect(hits.metaIds).toEqual([])
    expect((await list('q=needle&limit=1&offset=0')).strands.map(s => s.id)).toEqual(['aa-first'])
    expect((await list('q=needle&limit=1&offset=1')).strands.map(s => s.id)).toEqual(['zz-last'])
  })
  it('review: now filter preserves search class order', async () => {
    const content = strand('Content topic'); message(content.id, 'needle old content'); message(content.id, 'unrelated preview', 'assistant')
    const title = strand('Needle title')
    db.prepare('INSERT INTO now_set(user_id, strand_id, rank) VALUES (?, ?, ?)').run('1', content.id, 1)
    db.prepare('INSERT INTO now_set(user_id, strand_id, rank) VALUES (?, ?, ?)').run('1', title.id, 2)
    const result = await list('q=needle&now=1')
    expect(result.status).toBe(200)
    expect(result.strands.map(s => s.id)).toEqual([title.id, content.id])
  })

  it('review: project, persona, archive, user and pinned constraints survive ranking', async () => {
    db.prepare('INSERT INTO projects(id, user_id, name) VALUES (?, ?, ?)').run('p1', '1', 'One')
    db.prepare('INSERT INTO projects(id, user_id, name) VALUES (?, ?, ?)').run('p2', '1', 'Two')
    const a = strand('Needle old pinned', '1', '2026-01-01'); const b = strand('Needle new', '1', '2026-10-01')
    const otherProject = strand('Needle other project'); const otherPersona = strand('Needle other persona')
    const archived = strand('Needle archived'); const foreign = strand('Needle foreign', '2')
    db.prepare("UPDATE sessions SET project_id = 'p1', agent_id = 'main' WHERE id IN (?, ?, ?, ?)").run(a.id, b.id, otherPersona.id, archived.id)
    db.prepare("UPDATE sessions SET project_id = 'p2', agent_id = 'main' WHERE id = ?").run(otherProject.id)
    db.prepare("UPDATE sessions SET agent_id = 'reviewer' WHERE id = ?").run(otherPersona.id)
    sessionManager.updateThread('1', a.id, { pinned: true })
    sessionManager.updateThread('1', archived.id, { archived: true })
    const result = await list('q=needle&project_id=p1&agent_id=main')
    expect(result.status).toBe(200); expect(result.strands.map(s => s.id)).toEqual([a.id, b.id])
    expect((await list('q=needle&project_id=p1&agent_id=main&include_archived=1')).strands.map(s => s.id)).toContain(archived.id)
    expect((await list('q=needle', otherToken)).strands.map(s => s.id)).toEqual([foreign.id])
  })

  it('pages through 40000 title hits (beyond the SQLite variable limit) without gaps', async () => {
    const seed = strand('Needle title')
    db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 39999)
      INSERT INTO sessions(id, user_id, source, type, started_at, session_user, agent_id, title)
      SELECT 'bulk-' || printf('%05d', n.x), s.user_id, s.source, s.type, s.started_at, s.session_user, s.agent_id, s.title
      FROM n CROSS JOIN sessions s WHERE s.id = ?`).run(seed.id)
    const first = await list('q=needle&limit=100')
    expect(first.status).toBe(200)
    expect(first.strands).toHaveLength(100)
    const last = await list('q=needle&limit=100&offset=39950')
    expect(last.status).toBe(200)
    expect(last.strands).toHaveLength(50)
    // Equal timestamps: the id tiebreaker makes the last page deterministic.
    expect(last.strands.at(-1)!.id).toBe([seed.id, 'bulk-39999'].sort().at(-1))
  })
})
