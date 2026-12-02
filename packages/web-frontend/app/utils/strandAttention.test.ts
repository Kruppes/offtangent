import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '~/composables/useChat'
import { strandAttention } from './strandAttention'

const text = (content: string): ChatMessage => ({ role: 'assistant', content })

describe('strandAttention', () => {
  it('is quiet for a finished, plain history', () => {
    expect(strandAttention([text('a'), text('b')], false)).toBeNull()
  })
  it('reports a running answer', () => {
    expect(strandAttention([text('a')], true)).toBe('running')
  })
  it('reports an unresolved approval before a running answer', () => {
    const ask: ChatMessage = { role: 'system', content: '', chatAction: { messageId: 'm', kind: 'k', refId: 'r', text: 'Send?', actions: [{ actionId: 'y', label: 'Yes' }] } }
    expect(strandAttention([ask, text('later')], true)).toBe('question')
  })
  it('ignores a resolved approval and a resolved picker', () => {
    const done: ChatMessage = { role: 'system', content: '', chatAction: { messageId: 'm', kind: 'k', refId: 'r', text: 'Send?', actions: [{ actionId: 'y', label: 'Yes' }], resolution: 'sent' } }
    const picked = { role: 'system', content: '', picker: { title: 'x', options: [] }, pickerResolvedCommand: '/x' } as unknown as ChatMessage
    expect(strandAttention([done, picked], false)).toBeNull()
  })
  it('reports a task question only while it is the newest message', () => {
    const question: ChatMessage = { role: 'system', content: 'Which one?', isTaskResult: true, taskResultStatus: 'question' }
    expect(strandAttention([text('a'), question], false)).toBe('question')
    expect(strandAttention([question, text('answered')], false)).toBeNull()
  })
  it('reports a turn error that is the newest word', () => {
    const failed = { role: 'assistant', content: '', errorInfo: { cause: 'provider', error: 'boom' } } as unknown as ChatMessage
    expect(strandAttention([text('a'), failed], false)).toBe('error')
    expect(strandAttention([failed, text('retry ok')], false)).toBeNull()
  })
})
