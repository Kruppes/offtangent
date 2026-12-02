import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { initDatabase, type Database } from './database.js'
import { createEmailSendLogEntry, initEmailSendLogTable, updateEmailSendLogEntry } from './email-send-log.js'
import { buildGoalEffectJournal, effectJournalText, effectUncertainReason, goalEffectKind, inflightGoalEffects, noteGoalCallStarted } from './goal-effects.js'
import { externalActionKind } from './external-actions.js'
import { ensureGoalSchema } from './goal-store.js'

describe('goal effect journal (§9)', () => {
  let db: Database

  beforeEach(() => {
    db = initDatabase(':memory:')
    initEmailSendLogTable(db)
    db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'fixture', 'none')").run()
    db.prepare("INSERT INTO sessions (id, user_id, agent_id) VALUES ('s1', 1, 'main'), ('other', 1, 'main')").run()
    db.prepare("INSERT INTO sessions (id, user_id, agent_id, parent_session_id) VALUES ('child', 1, 'main', 's1')").run()
  })
  afterEach(() => db.close())

  function call(session: string, name: string, input: unknown, output: unknown, status: 'success' | 'error' = 'success', ts = '2026-11-20 10:05:00'): void {
    db.prepare('INSERT INTO tool_calls (timestamp, session_id, tool_name, input, output, status) VALUES (?, ?, ?, ?, ?, ?)').run(
      ts, session, name, JSON.stringify(input), output === null ? null : JSON.stringify(output), status,
    )
  }

  function mailLog(status: 'pending' | 'sent' | 'sending' | 'rejected'): string {
    return createEmailSendLogEntry(db, { accountId: 'a', accountName: 'a', status, to: ['x@y.example'], subject: 's', bodyText: 'b' }).id
  }

  it('classifies done / pending / blocked / unknown and skips repeatable tools', () => {
    call('s1', 'publish_board', { key: 'k', title: 't' }, { content: [] })
    call('s1', 'write_file', { path: 'a' }, { content: [] })
    call('s1', 'web_fetch', { url: 'https://x' }, { content: [] })
    call('s1', 'send_file_to_user', { path: 'f' }, null)
    call('s1', 'shell', { command: 'git push origin main' }, { content: [] })
    call('s1', 'shell', { command: 'ls -la' }, { content: [] })
    call('s1', 'mcp_github_create_issue', {}, { content: [] })
    const j = buildGoalEffectJournal(db, ['s1'], '2026-11-20T10:00:00.000Z')
    expect(j.map((e) => [e.tool, e.class])).toEqual([
      ['publish_board', 'done'],
      ['send_file_to_user', 'unknown'],
      ['shell', 'unknown'],
      ['mcp_github_create_issue', 'unknown'],
    ])
    expect(j.find((e) => e.tool === 'shell')!.provenance).toBe('inferred')
  })

  it('reconciles mail with the send log (the log wins over the stored tool result)', () => {
    const sent = mailLog('pending')
    updateEmailSendLogEntry(db, sent, { status: 'sent' })
    const pending = mailLog('pending')
    const rejected = mailLog('rejected')
    const sending = mailLog('sending')
    call('s1', 'email_send', { to: ['a@b.example'], subject: '1' }, { details: { logId: sent, status: 'pending' } })
    call('s1', 'email_send', { to: ['a@b.example'], subject: '2' }, { details: { logId: pending, status: 'pending' } })
    call('s1', 'email_send', { to: ['a@b.example'], subject: '3' }, { details: { logId: rejected, status: 'pending' } })
    call('s1', 'email_send', { to: ['a@b.example'], subject: '4' }, { details: { logId: sending } })
    call('s1', 'email_send', { to: ['a@b.example'], subject: '5' }, null)
    call('s1', 'email_send', { to: ['a@b.example'], subject: '6' }, { details: { status: 'sent' } })
    const j = buildGoalEffectJournal(db, ['s1'], null)
    expect(j.map((e) => e.class)).toEqual(['done', 'pending_approval', 'blocked', 'unknown', 'unknown', 'done'])
  })

  it('merge main H4: a mail with outcome unknown (status failed + send_outcome unknown) is unknown, never blocked/not executed', () => {
    // main H4 (3c563060 ff.) closes an SMTP timeout / crashed send as
    // status 'failed' + send_outcome 'unknown'. The mail may be out, so the
    // goal journal must not tell the next round it was not executed.
    const timedOut = mailLog('sending')
    updateEmailSendLogEntry(db, timedOut, { status: 'failed', sendOutcome: 'unknown' })
    const definite = mailLog('sending')
    updateEmailSendLogEntry(db, definite, { status: 'failed' })
    call('s1', 'email_send', { to: ['a@b.example'], subject: '1' }, { details: { logId: timedOut, status: 'failed', outcome: 'unknown' } }, 'error')
    call('s1', 'email_send', { to: ['a@b.example'], subject: '2' }, { details: { logId: definite, status: 'failed' } }, 'error')
    // Without a readable log entry the tool result's own doubt counts.
    call('s1', 'email_send', { to: ['a@b.example'], subject: '3' }, { details: { outcome: 'unknown', status: 'failed' } }, 'error')
    call('s1', 'email_send', { to: ['a@b.example'], subject: '4' }, { details: { status: 'failed', notRecorded: true } }, 'error')
    const j = buildGoalEffectJournal(db, ['s1'], null)
    expect(j.map((e) => e.class)).toEqual(['unknown', 'blocked', 'unknown', 'unknown'])
    expect(j[0].line).toContain('outcome unknown')
  })

  // Review of f3e8692e (gpt-6-sol, 2026-11-20): states the precedence rule
  // in mailClass depends on; the send log entry, when readable, decides.
  it('merge main H4 (review f3e8692e): logId without entry, null outcome, settled doubt, notRecorded after takeover', () => {
    const mailCall = (subject: string, details: Record<string, unknown>, status: 'success' | 'error' = 'error') =>
      call('s1', 'email_send', { to: ['a@b.example'], subject }, { details }, status)
    // (1) logId present, entry missing: the result's own doubt counts.
    mailCall('1a', { logId: 'gone-1', status: 'failed', outcome: 'unknown' })
    mailCall('1b', { logId: 'gone-2', notRecorded: true })
    mailCall('1c', { logId: 'gone-3', status: 'failed' })
    // (2) entry with sendOutcome null while the result says outcome unknown:
    // the log is the authority, so a definitive 'failed' there is blocked
    // and a 'sent' there is done.
    const nullFailed = mailLog('sending')
    updateEmailSendLogEntry(db, nullFailed, { status: 'failed' })
    mailCall('2a', { logId: nullFailed, status: 'failed', outcome: 'unknown' })
    const nullSent = mailLog('sent')
    mailCall('2b', { logId: nullSent, status: 'failed', outcome: 'unknown' })
    // (3) an earlier unknown settled by a later 'sent' (found_in_sent after a
    // Sent-folder hit, or a plain successful resend clearing the outcome).
    const foundInSent = mailLog('sending')
    updateEmailSendLogEntry(db, foundInSent, { status: 'failed', sendOutcome: 'unknown' })
    updateEmailSendLogEntry(db, foundInSent, { status: 'sent', sendOutcome: 'found_in_sent' })
    mailCall('3a', { logId: foundInSent, status: 'failed', outcome: 'unknown' })
    const resent = mailLog('sending')
    updateEmailSendLogEntry(db, resent, { status: 'failed', sendOutcome: 'unknown' })
    updateEmailSendLogEntry(db, resent, { status: 'sent', sendOutcome: null })
    mailCall('3b', { logId: resent, status: 'failed', outcome: 'unknown' })
    expect(buildGoalEffectJournal(db, ['s1'], null).map((e) => [e.line.match(/subject="?([^"\s]+)/)?.[1] ?? e.line, e.class])).toEqual([
      ['1a', 'unknown'], ['1b', 'unknown'], ['1c', 'blocked'],
      ['2a', 'blocked'], ['2b', 'done'],
      ['3a', 'done'], ['3b', 'done'],
    ])
  })

  it('merge main H4 (review f3e8692e): notRecorded of an attempt a newer attempt took over follows the entry', () => {
    // Attempt a1 hangs, the recovery sweep closes it as unknown, a confirmed
    // retry a2 takes the entry over; a1's late conditional write misses
    // (attemptId a1) and its result carries notRecorded.
    const takeover = (): string => {
      const id = createEmailSendLogEntry(db, { accountId: 'a', accountName: 'a', status: 'sending', to: ['x@y.example'], subject: 's', bodyText: 'b', sendAttemptId: 'a1' }).id
      updateEmailSendLogEntry(db, id, { status: 'failed', sendOutcome: 'unknown' }, { attemptId: 'a1', fromStatus: ['sending'] })
      // the claim of a confirmed retry (email-approval.ts transition(), not exported)
      db.prepare("UPDATE email_send_log SET status = 'sending', send_attempt_id = 'a2' WHERE id = ?").run(id)
      expect(updateEmailSendLogEntry(db, id, { status: 'failed' }, { attemptId: 'a1', fromStatus: ['sending'] })).toBeNull()
      return id
    }
    const newerSent = takeover()
    updateEmailSendLogEntry(db, newerSent, { status: 'sent', sendOutcome: null }, { attemptId: 'a2' })
    const newerFailed = takeover()
    // a definite failure of the confirmed retry leaves the earlier unknown
    updateEmailSendLogEntry(db, newerFailed, { status: 'failed' }, { attemptId: 'a2', fromStatus: ['sending'] })
    const newerRunning = takeover()
    call('s1', 'email_send', { to: ['a@b.example'], subject: 'n1' }, { details: { logId: newerSent, notRecorded: true } }, 'error')
    call('s1', 'email_send', { to: ['a@b.example'], subject: 'n2' }, { details: { logId: newerFailed, notRecorded: true } }, 'error')
    call('s1', 'email_send', { to: ['a@b.example'], subject: 'n3' }, { details: { logId: newerRunning, outcome: 'unknown', notRecorded: true } }, 'error')
    expect(buildGoalEffectJournal(db, ['s1'], null).map((e) => e.class)).toEqual(['done', 'unknown', 'unknown'])
  })

  it('includes child sessions, excludes other sessions and calls before the round start', () => {
    call('child', 'publish_board', { key: 'c' }, { content: [] })
    call('other', 'publish_board', { key: 'o' }, { content: [] })
    call('s1', 'publish_board', { key: 'old' }, { content: [] }, 'success', '2026-11-20 09:59:59')
    const j = buildGoalEffectJournal(db, ['s1'], '2026-11-20T10:00:00.000Z')
    expect(j).toHaveLength(1)
    expect(j[0].line).toContain('key="c"')
  })

  it('an error result of a non-mail effect is unknown (it may have happened)', () => {
    call('s1', 'canvas_write', { key: 'k' }, { content: [] }, 'error')
    expect(buildGoalEffectJournal(db, ['s1'], null)[0].class).toBe('unknown')
  })

  it('texts: continuation never asks to repeat; pause reason lists only unknown entries', () => {
    call('s1', 'publish_board', { key: 'k' }, { content: [] })
    call('s1', 'shell', { command: 'curl -X POST https://api.example/x' }, { content: [] })
    const j = buildGoalEffectJournal(db, ['s1'], null)
    const text = effectJournalText(j)
    expect(text).toContain('Do NOT repeat')
    expect(text).toContain('never repeat them')
    const reason = effectUncertainReason(j)
    expect(reason).toContain('http write')
    expect(reason).not.toContain('publish_board')
    expect(effectJournalText([])).toBe('')
  })
  it('Review3 B1: a codemode call lists its nested effect calls as unknown; missing/incomplete log is unknown', () => {
    const cm = (calls: unknown[], complete = true): unknown => ({ content: [], details: { codemode: { calls, complete, ok: true, durationMs: 1 } } })
    call('s1', 'codemode', { code: 'x' }, cm([
      { name: 'read_file', args: JSON.stringify({ path: 'a' }), ok: true, durationMs: 1 },
      { name: 'shell', args: JSON.stringify({ command: 'ssh host touch /remote/changed' }), ok: true, durationMs: 1 },
      { name: 'shell', args: '{"command": "ls -la', ok: true, durationMs: 1 },
      { name: 'shell', args: JSON.stringify({ command: 'ls -la' }), ok: true, durationMs: 1 },
    ]))
    call('s1', 'codemode', { code: 'y' }, cm([{ name: 'read_file', args: '{}', ok: true, durationMs: 1 }]))
    call('s1', 'codemode', { code: 'z' }, cm([], false))
    call('s1', 'codemode', { code: 'w' }, { content: [{ type: 'text', text: 'boom' }] }, 'error')
    const j = buildGoalEffectJournal(db, ['s1'], null)
    expect(j.map((e) => [e.tool, e.class])).toEqual([
      ['shell', 'unknown'],
      ['shell', 'unknown'],
      ['codemode', 'unknown'],
      ['codemode', 'unknown'],
    ])
    expect(j[0].line).toMatch(/via codemode, outcome unknown/)
    expect(j[2].line).toMatch(/further calls not logged/)
    expect(j[3].line).toMatch(/no call log/)
  })
  it('Review3 B1 audit: generate delivers files to the user (internal send_file_to_user) and counts as an effect', () => {
    call('s1', 'generate', { prompt: 'p' }, { content: [], details: { uploadedFiles: [] } })
    call('s1', 'generate', { prompt: 'q' }, { content: [], details: { error: true } })
    call('s1', 'generate', { prompt: 'r' }, null)
    const j = buildGoalEffectJournal(db, ['s1'], null)
    expect(j.map((e) => [e.tool, e.class])).toEqual([
      ['generate', 'done'],
      ['generate', 'unknown'],
      ['generate', 'unknown'],
    ])
    ensureGoalSchema(db)
    noteGoalCallStarted(db, 't1', 'c1', 'generate', { prompt: 'p' })
    expect(inflightGoalEffects(db, 't1').map((e) => [e.tool, e.class])).toEqual([['generate', 'unknown']])
  })

  it('Review4 rest: for goal tasks an unknown tool without mcp_ prefix is journaled fail-closed as unclassified; read-only tools are not; non-goal classification unchanged', () => {
    ensureGoalSchema(db)
    noteGoalCallStarted(db, 't1', 'c1', 'some_new_dynamic_tool', { x: 1 })
    expect(inflightGoalEffects(db, 't1').map((e) => [e.tool, e.class])).toEqual([['some_new_dynamic_tool', 'unknown']])
    expect(goalEffectKind('some_new_dynamic_tool', {})).toBe('unclassified')
    // Non-goal inventory stays as before.
    expect(externalActionKind('some_new_dynamic_tool', {})).toBeNull()
    // Explicit read-only / no-effect list: never journaled.
    for (const name of [
      'read_file', 'list_files', 'web_search', 'web_fetch', 'read_chat_history', 'recall_message', 'search_memories',
      'list_agent_skills', 'email_list', 'email_folders', 'email_read', 'list_tasks', 'get_task', 'list_cronjobs',
      'get_cronjob', 'calendar_events', 'gmail_search', 'gmail_read_thread', 'gmail_list_attachments',
      'gmail_read_attachment', 'provider_quota', 'interview_list', 'interview_result', 'interview_transcript',
      'eco_context', 'codemode', 'write_file', 'edit_file', 'ask_user',
    ]) {
      const k = goalEffectKind(name, {})
      expect(k === null || k === 'repeatable', name).toBe(true)
    }
    // A shell command without effect pattern stays heuristic (not journaled), one with a pattern is an effect.
    expect(goalEffectKind('shell', { command: 'ls -la' })).toBeNull()
    expect(goalEffectKind('shell', { command: 'git push origin main' })).toBe('effect')
    noteGoalCallStarted(db, 't1', 'c2', 'read_file', { path: 'a' })
    noteGoalCallStarted(db, 't1', 'c3', 'list_files', { path: '.' })
    expect(inflightGoalEffects(db, 't1')).toHaveLength(1)
  })
})
