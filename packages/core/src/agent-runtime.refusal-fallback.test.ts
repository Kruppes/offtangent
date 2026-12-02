/**
 * Review 2026-11-22 (safety_refusal), blocker 1: a pre-stream error that is a
 * provider safety refusal must not switch to the fallback provider and must
 * not send the prompt again. Every extra attempt is another flagged request
 * on the account. Errors that are not refusals keep the fallback unchanged.
 *
 * Same stand-in technique as agent-runtime.log-safety.test.ts: the private
 * generator `executePromptWithRetry` runs on a minimal object, no provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PiAgentRuntimeForTests as AgentRuntime } from './agent-runtime.js'
import { SAFETY_REFUSAL_NOTICE } from './log-safe-error.js'
import { SteerSlot } from './steer.js'

interface Probe {
  self: Record<string, unknown>
  prompts: string[]
  swaps: number
}

function standIn(fail: () => Error): Probe {
  const probe: Probe = { self: {}, prompts: [], swaps: 0 }
  const stop = new Error('fallback attempt reached')
  probe.self = {
    agentId: 'main',
    currentSessionId: null,
    askUserBlockingClaimed: false,
    promptChannel: 'web',
    promptUser: undefined,
    providerManager: {
      getOperatingMode: () => 'normal',
      getFallbackProvider: () => ({ id: 'fallback' }),
      // Reaching the swap is the observable "would retry on the fallback";
      // stop there so no second attempt has to be simulated.
      swapToFallback: () => { probe.swaps++; throw stop },
    },
    steerSlot: new SteerSlot(),
    agent: {
      subscribe: () => () => {},
      prompt: async (text: string) => { probe.prompts.push(text); throw fail() },
      continue: async () => { throw fail() },
      abort: () => {},
      state: { messages: [] },
    },
    refreshAskUserOffer: () => {},
    refreshSystemPrompt: () => {},
    refreshCodemodeTool: () => {},
    refreshMcpTools: async () => {},
    processEvent: () => [],
    sanitizeInMemoryHistory: () => false,
    clearMessages: () => {},
  }
  return probe
}

type Chunk = { type: string; error?: string; safetyRefusal?: boolean }

async function drive(probe: Probe): Promise<{ chunks: Chunk[]; thrown: unknown }> {
  const run = (AgentRuntime.prototype as unknown as Record<string, (...args: unknown[]) => AsyncIterable<Chunk>>)
    .executePromptWithRetry!.call(probe.self, 'synthetic prompt', 'sess-refusal-1')
  const chunks: Chunk[] = []
  try {
    for await (const chunk of run) chunks.push(chunk)
  } catch (err) {
    return { chunks, thrown: err }
  }
  return { chunks, thrown: null }
}

let spies: Array<ReturnType<typeof vi.spyOn>> = []
beforeEach(() => {
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
    vi.spyOn(console, level).mockImplementation(() => {}))
})
afterEach(() => { for (const spy of spies) spy.mockRestore() })

describe('pre-stream safety refusal never reaches the fallback (blocker 1)', () => {
  const refusals: Array<[string, () => Error]> = [
    // The reviewer's probe: the number is free text, not an HTTP status.
    ['refusal text with a 5xx-looking number in free text',
      () => new Error('Cyber safeguards flagged this message. Diagnostic reference: 502.')],
    ['refusal delivered as an HTTP 400 body',
      () => Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Cyber safeguards flagged this message."}}'), { status: 400 })],
    ['pi-ai default refusal text',
      () => new Error('The model refused to complete the request')],
  ]

  for (const [name, fail] of refusals) {
    it(`${name}: one prompt, no swap, fixed notice`, async () => {
      const probe = standIn(fail)
      const { chunks, thrown } = await drive(probe)
      expect(thrown).toBeNull()
      expect(probe.prompts).toEqual(['synthetic prompt'])
      expect(probe.swaps).toBe(0)
      expect(chunks).toEqual([
        { type: 'error', error: SAFETY_REFUSAL_NOTICE, safetyRefusal: true, errorClass: 'safety_refusal' },
        { type: 'done' },
      ])
    })
  }

  // Counter-checks: everything that is not a refusal keeps the fallback.
  const transport: Array<[string, () => Error]> = [
    ['plain 503', () => Object.assign(new Error('503 Service Unavailable'), { status: 503 })],
    ['503 quoting a refusal formula',
      () => Object.assign(new Error('503 Service Unavailable: quoted example "Cyber safeguards flagged this message"'), { status: 503 })],
    ['429 quoting a refusal formula',
      () => Object.assign(new Error('429 rate_limit_error: quoted example "The model refused to complete the request"'), { status: 429 })],
    ['ECONNRESET quoting a refusal formula',
      () => Object.assign(new Error('ECONNRESET while sending "Cyber safeguards flagged this message"'), { code: 'ECONNRESET' })],
  ]

  for (const [name, fail] of transport) {
    it(`${name}: still swaps to the fallback`, async () => {
      const probe = standIn(fail)
      const { thrown } = await drive(probe)
      expect((thrown as Error | null)?.message).toBe('fallback attempt reached')
      expect(probe.swaps).toBe(1)
    })
  }
})
