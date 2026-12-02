import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { TranscriptCompactor, EARLIER_MESSAGES_OPEN, EARLIER_MESSAGES_CLOSE } from './transcript-compaction.js'

function user(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: 1 } as unknown as AgentMessage
}
function assistant(text: string, toolCallId?: string): AgentMessage {
  const content: unknown[] = [{ type: 'text', text }]
  if (toolCallId) content.push({ type: 'toolCall', id: toolCallId, name: 'shell', arguments: {} })
  return { role: 'assistant', content, timestamp: 1, stopReason: toolCallId ? 'toolUse' : 'stop' } as unknown as AgentMessage
}
function toolResult(toolCallId: string, text: string): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'shell',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 1,
  } as unknown as AgentMessage
}

function roleOf(msg: AgentMessage): string {
  return (msg as { role: string }).role
}
function textOf(msg: AgentMessage): string {
  const content = (msg as { content: unknown }).content
  if (typeof content === 'string') return content
  return (content as Array<{ text?: string }>).map(b => b.text ?? '').join('')
}

/** A synthetic task transcript: one prompt, then N shell round trips. */
function buildTranscript(rounds: number, resultChars = 4000): AgentMessage[] {
  const msgs: AgentMessage[] = [user('Begin working on the task described in your system prompt.')]
  for (let i = 0; i < rounds; i++) {
    msgs.push(assistant(`step ${i}`, `tc${i}`))
    msgs.push(toolResult(`tc${i}`, `result ${i} ${'x'.repeat(resultChars)}`))
  }
  return msgs
}

describe('TranscriptCompactor', () => {
  it('opens a view that starts on an assistant message after the system messages with a user message (http_400 2026-11-12)', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 60 })
    const system = { role: 'system', content: 'prompt', timestamp: 0 } as unknown as AgentMessage
    const deferred = { role: 'system', content: [], toolsAdded: [{ name: 'ask_user' }], timestamp: 0 } as unknown as AgentMessage
    const broken = [system, deferred, assistant('step', 'tc1'), toolResult('tc1', 'r'), user('weiter')]
    const view = c.compact(broken)
    expect(view.map(roleOf)).toEqual(['system', 'system', 'user', 'assistant', 'toolResult', 'user'])
    expect(textOf(view[2])).toContain('[window_opener]')
  })

  it('returns short transcripts unchanged', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 60 })
    const msgs = buildTranscript(2)
    const view = c.compact(msgs)
    expect(view).toHaveLength(msgs.length)
    expect(c.stats().hiddenMessages).toBe(0)
    expect(c.stats().trims).toBe(0)
  })

  it('trims a long transcript and keeps the newest turns verbatim', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 60 })
    // 40 rounds x ~4000 chars = ~160.000 chars = ~40.000 estimated tokens.
    const msgs = buildTranscript(40)
    const view = c.compact(msgs)

    expect(view.length).toBeLessThan(msgs.length)
    expect(c.stats().trims).toBe(1)
    expect(c.stats().hiddenMessages).toBeGreaterThan(0)

    // First message is the digest, rendered as a user message.
    expect(roleOf(view[0])).toBe('user')
    expect(textOf(view[0])).toContain(EARLIER_MESSAGES_OPEN)
    expect(textOf(view[0])).toContain(EARLIER_MESSAGES_CLOSE)
    expect(textOf(view[0])).toContain('recall_message')

    // The tail is raw: the last messages of the transcript are passed through
    // as the very same objects, not summaries.
    expect(view[view.length - 1]).toBe(msgs[msgs.length - 1])
    expect(view[view.length - 2]).toBe(msgs[msgs.length - 2])
    expect(textOf(view[view.length - 1])).toContain('result 39')

    // And the window actually got small.
    const windowChars = view.slice(1).reduce((n, m) => n + textOf(m).length, 0)
    expect(windowChars).toBeLessThan(40 * 4000 * 0.5)
  })

  it('never opens the window on an orphan tool result', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 60 })
    const view = c.compact(buildTranscript(30))
    expect(roleOf(view[1])).not.toBe('toolResult')
  })

  it('holds the cut point between trims so the prompt prefix stays stable', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 60 })
    const msgs = buildTranscript(40)
    const first = c.compact(msgs)
    const hiddenAfterFirst = c.stats().hiddenMessages

    // Two more round trips arrive: no new trim, the digest and the whole
    // previous window are byte-identical, only the new messages are appended.
    msgs.push(assistant('step 40', 'tc40'), toolResult('tc40', 'result 40'))
    const second = c.compact(msgs)

    expect(c.stats().trims).toBe(1)
    expect(c.stats().hiddenMessages).toBe(hiddenAfterFirst)
    expect(second).toHaveLength(first.length + 2)
    expect(textOf(second[0])).toBe(textOf(first[0]))
    for (let i = 0; i < first.length; i++) {
      expect(textOf(second[i])).toBe(textOf(first[i]))
    }
  })

  it('trims again only after the window grew past the budget again', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 60 })
    const msgs = buildTranscript(40)
    c.compact(msgs)
    expect(c.stats().trims).toBe(1)

    // Small additions do not move the cut...
    for (let i = 0; i < 3; i++) {
      msgs.push(assistant(`small ${i}`, `s${i}`), toolResult(`s${i}`, 'ok'))
      c.compact(msgs)
    }
    expect(c.stats().trims).toBe(1)

    // ...a large burst does.
    for (let i = 0; i < 20; i++) {
      msgs.push(assistant(`big ${i}`, `b${i}`), toolResult(`b${i}`, 'y'.repeat(4000)))
    }
    c.compact(msgs)
    expect(c.stats().trims).toBe(2)
  })

  it('renders recallable ids for registered messages and marks the rest', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 200 })
    const msgs = buildTranscript(30)
    // Register ids the way the task runner does after persisting rows.
    c.noteToolResultId('tc0', 4711)
    c.noteMessageId(msgs[1] as unknown as object, 4710)

    const view = c.compact(msgs)
    const digest = textOf(view[0])
    expect(digest).toContain('[msg:4711] tool,')
    expect(digest).toContain('[msg:4710] assistant,')
    expect(digest).toContain('[no-id]')
  })

  it('caps the number of digest lines', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 5 })
    const view = c.compact(buildTranscript(40))
    const digest = textOf(view[0])
    const lines = digest.split('\n').filter(l => l.startsWith('[msg:') || l.startsWith('[no-id]'))
    expect(lines.length).toBeLessThanOrEqual(5)
    expect(digest).toContain('oldest not listed')
  })

  it('starts over when the transcript was reset', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 60 })
    c.compact(buildTranscript(30))
    expect(c.stats().hiddenMessages).toBeGreaterThan(0)

    const fresh = buildTranscript(1)
    const view = c.compact(fresh)
    expect(c.stats().hiddenMessages).toBe(0)
    expect(view).toHaveLength(fresh.length)
  })
})

describe('TranscriptCompactor with a leading system message', () => {
  // pi-agent-core 0.87 folds the system prompt and the tool declarations into
  // messages[0] (role 'system'). Hiding it leaves the model without its task
  // and without tools: the observed failure was a thinking-only turn and an
  // empty "completed" right after the first trim (2026-09-24).
  const system = { role: 'system', content: 'Task prompt', timestamp: 0 } as unknown as AgentMessage

  it('never hides the system message and never lists it in the digest', () => {
    const c = new TranscriptCompactor({ windowTokens: 5000, targetTokens: 2500, indexLines: 60 })
    const msgs = [system, ...buildTranscript(12)]
    const view = c.compact(msgs)
    expect(c.stats().trims).toBe(1)
    expect(view[0]).toBe(system)
    expect(roleOf(view[1])).toBe('user')
    expect(textOf(view[1])).toContain(EARLIER_MESSAGES_OPEN)
    expect(textOf(view[1])).not.toContain('Task prompt')
    expect(view.filter(m => roleOf(m) === 'system')).toHaveLength(1)
  })

  it('keeps the system message pinned across later trims', () => {
    const c = new TranscriptCompactor({ windowTokens: 5000, targetTokens: 2500, indexLines: 60 })
    const msgs = [system, ...buildTranscript(12)]
    c.compact(msgs)
    for (let i = 12; i < 30; i++) {
      msgs.push(assistant(`step ${i}`, `tc${i}`), toolResult(`tc${i}`, `result ${i} ${'x'.repeat(4000)}`))
    }
    const view = c.compact(msgs)
    expect(c.stats().trims).toBe(2)
    expect(view[0]).toBe(system)
    expect(view.filter(m => roleOf(m) === 'system')).toHaveLength(1)
  })
})

describe('TranscriptCompactor message shape', () => {
  it('merges the digest into the window when it opens on a user message', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 60 })
    const msgs: AgentMessage[] = []
    for (let i = 0; i < 20; i++) {
      msgs.push(assistant(`step ${i}`, `tc${i}`), toolResult(`tc${i}`, 'x'.repeat(4000)))
    }
    // A follow-up question answered by the user lands late in the transcript.
    msgs.push(user('here is my answer'), assistant('thanks', 'tcz'), toolResult('tcz', 'ok'))

    const view = c.compact(msgs)
    expect(c.stats().hiddenMessages).toBeGreaterThan(0)
    // No two user messages in a row anywhere in the view.
    const roles = view.map(roleOf)
    for (let i = 1; i < roles.length; i++) {
      expect(roles[i] === 'user' && roles[i - 1] === 'user').toBe(false)
    }
    const firstUser = view.find(m => roleOf(m) === 'user')!
    expect(textOf(firstUser)).toContain(EARLIER_MESSAGES_OPEN)
    expect(textOf(firstUser)).toContain('here is my answer')
  })
})


describe('TranscriptCompactor provider usage', () => {
  function measured(text: string, input: number): AgentMessage {
    return { ...assistant(text), usage: { input, cacheRead: 0, cacheWrite: 0, output: 1 } } as unknown as AgentMessage
  }

  it('trims using measured context even when the chars heuristic fits', () => {
    const events: Array<{ tokensBefore: number; tokensAfter: number }> = []
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 10, onTrim: e => events.push(e) })
    const msgs = [user('x'.repeat(4000)), assistant('y'.repeat(4000)), user('z'.repeat(4000)), measured('abcd', 10000)]
    c.compact(msgs)
    expect(c.stats().trims).toBe(1)
    expect(events[0].tokensBefore).toBe(10001)
    expect(events[0].tokensAfter).toBeLessThanOrEqual(3000)

    // The retained response still describes the OLD prefix. Repeated transforms,
    // retries and new tool results must not repeatedly compact using that usage.
    c.compact(msgs)
    msgs.push(user('next'))
    c.compact(msgs)
    expect(c.stats().trims).toBe(1)
    msgs.push(measured('abcd', 10000))
    c.compact(msgs)
    expect(c.stats().trims).toBe(2)
  })

  it('preserves the body-only budget by subtracting the pinned prompt estimate', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 10 })
    const system = { role: 'system', content: 's'.repeat(32000), timestamp: 0 } as unknown as AgentMessage
    const msgs = [system, user('abcd'), measured('abcd', 10000)]
    expect(c.compact(msgs)).toEqual(msgs)
    expect(c.stats().trims).toBe(0)
  })

  it('accepts usage again from the first response after a transcript reset', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 10 })
    c.compact(buildTranscript(40))
    expect(c.stats().trims).toBe(1)
    // The usage already in the replacement transcript is not trusted (see the
    // next test); a response that arrives after the reset is.
    const msgs = [user('x'.repeat(4000)), measured('abcd', 100)]
    c.compact(msgs)
    expect(c.stats().trims).toBe(1)
    msgs.push(user('y'.repeat(4000)), measured('abcd', 10000))
    c.compact(msgs)
    expect(c.stats().trims).toBe(2)
  })

  it('does not trust a usage from before a reset that measured a trimmed view', () => {
    const events: Array<{ tokensBefore: number }> = []
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 10, onTrim: e => events.push(e) })
    c.compact(buildTranscript(40))
    expect(c.stats().trims).toBe(1)
    // Shorter replacement: its only usage (3.200) measured some trimmed view,
    // the full transcript sent now is 10.001 tokens by the fallback.
    const msgs = [user('x'.repeat(40000)), measured('abcd', 3200)]
    const view = c.compact(msgs)
    expect(c.stats().trims).toBe(2)
    expect(events[1].tokensBefore).toBe(10001)
    expect(view.some(m => m === msgs[0])).toBe(false)
  })

  it('keeps counting replayed thinking signatures in the task path', () => {
    const c = new TranscriptCompactor({ windowTokens: 6000, targetTokens: 3000, indexLines: 10 })
    const msgs = [
      user('abcd'),
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'abcd', thinkingSignature: 'x'.repeat(40000) }], timestamp: 1, stopReason: 'stop' } as unknown as AgentMessage,
    ]
    c.compact(msgs)
    expect(c.stats().trims).toBe(1)
  })
})


describe('external actions in the task digest', () => {
  // Successful sends carry details.status 'sent', like the real email_send tool.
  function mailResult(toolCallId: string, text: string): AgentMessage {
    return { ...toolResult(toolCallId, text), toolName: 'email_send', details: { status: 'sent' } } as unknown as AgentMessage
  }
  function transcript(count: number, failed = false, secret = false): AgentMessage[] {
    const msgs = buildTranscript(1)
    const call = (msgs[1] as { content: unknown[] }).content[1] as { name: string; arguments: unknown }
    call.name = 'email_send'
    call.arguments = { to: [secret ? 'secret12345678901234567890@example.com' : 'reader@example.com'] }
    const result = msgs[2] as { toolName: string; details?: unknown }
    result.toolName = 'email_send'
    result.details = failed ? { status: 'failed', error: true } : { status: 'sent' }
    for (let i = 1; i < count; i++) {
      const a = assistant(`step ${i}`, `mail${i}`) as { content: unknown[] }
      const b = a.content[1] as { name: string; arguments: unknown }
      b.name = 'email_send'
      b.arguments = { to: ['reader@example.com'] }
      msgs.push(a as AgentMessage, mailResult(`mail${i}`, 'x'.repeat(4000)))
    }
    return msgs
  }
  it('retains the earliest completed action beyond indexLines and keeps the cache stable', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 })
    const msgs = transcript(20)
    const first = textOf(c.compact(msgs)[0])
    expect(first).toContain('[action] email_send to="reader@example.com": completed')
    expect(textOf(c.compact(msgs)[0])).toBe(first)
  })
  it('marks details.error failures rather than completed actions', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 })
    expect(textOf(c.compact(transcript(20, true))[0])).toContain('[action] email_send to="reader@example.com": failed')
  })
  it('reports an unknown outcome when no tool result is recorded', () => {
    const msgs = transcript(20)
    msgs.splice(2, 1)
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 })
    expect(textOf(c.compact(msgs)[0])).toContain('[action] email_send to="reader@example.com": outcome unknown')
  })
  it('keeps a send after 200 hidden mixed repeatable calls', () => {
    const msgs = transcript(1)
    for (let i = 0; i < 200; i++) {
      const a = assistant(`step ${i}`, `repeat${i}`) as { content: unknown[] }
      const b = a.content[1] as { name: string; arguments: unknown }
      b.name = i % 2 ? 'write_file' : 'web_fetch'
      b.arguments = { path: `file${i}` }
      msgs.push(a as AgentMessage, toolResult(`repeat${i}`, 'x'.repeat(4000)))
    }
    msgs.push(user('x'.repeat(20000))) // All 200 calls are outside the retained tail.
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    expect(digest).toContain('[action] email_send to="reader@example.com": completed')
    expect(digest).toContain('write_file ×100')
    expect(digest).toContain('web_fetch ×100')
    expect(digest).not.toContain('[action] write_file path=')
  })
  it('retains the last 60 distinct harmful actions independently of repeatable tools', () => {
    const msgs = transcript(1)
    for (let i = 0; i < 80; i++) {
      const a = assistant(`step ${i}`, `mail${i}`) as { content: unknown[] }
      const b = a.content[1] as { name: string; arguments: unknown }
      b.name = 'email_send'
      b.arguments = { to: [`recipient${i}@example.com`] }
      msgs.push(a as AgentMessage, mailResult(`mail${i}`, 'x'.repeat(4000)))
    }
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    expect(digest).toContain('older external actions not listed')
    expect(digest.split('\n').filter(l => l.startsWith('[action]')).length).toBe(60)
    expect(digest).not.toContain('recipient0@example.com')
  })
  it('folds only consecutive identical action, target and outcome lines', () => {
    const msgs = transcript(1)
    for (const [index, to] of ['reader@example.com', 'other@example.com', 'reader@example.com'].entries()) {
      const a = assistant(`step ${index}`, `fold${index}`) as { content: unknown[] }
      const b = a.content[1] as { name: string; arguments: unknown }
      b.name = 'email_send'
      b.arguments = { to: [to] }
      msgs.push(a as AgentMessage, mailResult(`fold${index}`, 'x'.repeat(4000)))
    }
    for (let i = 0; i < 15; i++) msgs.push(assistant(`ordinary ${i}`, `ordinary${i}`), toolResult(`ordinary${i}`, 'x'.repeat(4000)))
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    expect(digest.split('\n').filter(line => line.startsWith('[action] email_send to="reader@example.com"')))
      .toEqual(['[action] email_send to="reader@example.com": completed ×2', '[action] email_send to="reader@example.com": completed'])
    expect(digest).toContain('[action] email_send to="other@example.com": completed')
  })
  it('marks a result awaiting approval', () => {
    const msgs = transcript(20)
    ;(msgs[2] as { details?: unknown }).details = { status: 'pending' }
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    expect(digest).toContain('email_send to="reader@example.com": pending approval, do not resend')
    expect(digest).not.toContain('email_send to="reader@example.com": completed ×19')
  })
  it('marks a blocked send and an unknown SMTP outcome instead of completed', () => {
    const msgs = transcript(20)
    ;(msgs[2] as { details?: unknown }).details = { status: 'blocked' }
    ;(msgs[4] as { details?: unknown }).details = { status: 'sending', outcome: 'unknown' }
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    expect(digest).toContain('email_send to="reader@example.com": blocked, not sent')
    expect(digest).toContain('email_send to="reader@example.com": outcome unknown, check send log')
  })
  it('lists shell calls with an external effect and counts MCP calls as effects unknown', () => {
    const msgs = transcript(1)
    const calls: Array<[string, unknown]> = [
      ['shell', { command: 'git -C /workspace/repo push origin loop/paket1' }],
      ['shell', { command: 'curl -s -X POST https://api.example.com/items -d @body.json' }],
      ['shell', { command: 'ls -la /workspace' }],
      ['mcp_github_create_issue', { title: 'x' }],
    ]
    for (const [index, [name, args]] of calls.entries()) {
      const a = assistant(`step ${index}`, `sh${index}`) as { content: unknown[] }
      const b = a.content[1] as { name: string; arguments: unknown }
      b.name = name
      b.arguments = args
      msgs.push(a as AgentMessage, toolResult(`sh${index}`, 'x'.repeat(4000)))
    }
    for (let i = 0; i < 15; i++) msgs.push(assistant(`ordinary ${i}`, `ordinary${i}`), toolResult(`ordinary${i}`, 'x'.repeat(4000)))
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    expect(digest).toContain('[action] shell effect="git push" cmd="git -C /workspace/repo push origin loop/paket1": ran, check state before repeating')
    expect(digest).toContain('[action] shell effect="http write"')
    expect(digest).not.toContain('cmd="ls -la /workspace"')
    expect(digest).toContain('[action] effects unknown, check state before repeating: mcp_github_create_issue ×1')
    expect(digest).toContain('best effort')
  })
  it('names the tools of capped actions instead of dropping them silently', () => {
    const msgs = transcript(1)
    for (let i = 0; i < 70; i++) {
      const a = assistant(`step ${i}`, `cap${i}`) as { content: unknown[] }
      const b = a.content[1] as { name: string; arguments: unknown }
      b.name = i < 5 ? 'shell' : 'email_send'
      b.arguments = i < 5 ? { command: `ssh host${i} uptime` } : { to: [`r${i}@example.com`] }
      msgs.push(a as AgentMessage, i < 5 ? toolResult(`cap${i}`, 'x'.repeat(4000)) : mailResult(`cap${i}`, 'x'.repeat(4000)))
    }
    const digest = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(msgs)[0])
    const countLine = digest.split('\n').find(line => line.includes('older external actions not listed'))!
    expect(countLine).toMatch(/^\(\d+ older external actions not listed: .*; check the external state before repeating any of them\)$/)
    expect(countLine).toContain('shell ×5')
    expect(countLine).toMatch(/email_send ×\d+/)
    // Retained plus omitted covers every recorded effect.
    const omittedCount = Number(/^\((\d+)/.exec(countLine)![1])
    expect(omittedCount + digest.split('\n').filter(l => l.startsWith('[action] ')).length).toBeGreaterThanOrEqual(70)
  })
  it('limits retained actions and redacts token-like targets', () => {
    const c = new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 })
    const digest = textOf(c.compact(transcript(80, false, true))[0])
    expect(digest).toContain('older external actions not listed')
    expect(digest.split('\n').filter(l => l.startsWith('[action]')).length).toBe(1)
    expect(digest).toContain('×60')
    const visible = textOf(new TranscriptCompactor({ windowTokens: 4000, targetTokens: 2000, indexLines: 2 }).compact(transcript(20, false, true))[0])
    expect(visible).toContain('email_send to="[redacted]": completed')
    expect(visible).not.toContain('secret12345678901234567890')
    expect(digest).not.toContain('secret12345678901234567890')
  })
})
