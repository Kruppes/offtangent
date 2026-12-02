import type { ChatMessage } from '~/composables/useChat'

/**
 * What in the history still needs the reader while another view (the canvas)
 * covers it. Ordered by urgency: an open question blocks the agent, an error
 * ended the turn, a running answer only informs.
 */
export type StrandAttention = 'question' | 'error' | 'running' | null

/** How far back an unanswered decision still counts as "waiting". */
const LOOKBACK = 30

function isOpenQuestion(message: ChatMessage): boolean {
  if (message.picker && !message.pickerResolvedCommand) return true
  if (message.chatAction && !message.chatAction.resolution && message.chatAction.actions.length > 0) return true
  return false
}

export function strandAttention(messages: readonly ChatMessage[], turnRunning: boolean): StrandAttention {
  const recent = messages.slice(-LOOKBACK)
  if (recent.some(isOpenQuestion)) return 'question'
  // A task that asks back is a question only while it is the newest word.
  const last = [...recent].reverse().find(message => message.role !== 'divider' && !message.isThinking)
  if (last?.isTaskResult && last.taskResultStatus === 'question') return 'question'
  if (!turnRunning && last?.errorInfo) return 'error'
  if (turnRunning) return 'running'
  return null
}
