import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { TaskRunner } from './task-runner.js'
import type { TaskRunnerOptions } from './task-runner.js'
import { SessionManager } from './session-manager.js'
import type { ProviderConfig } from './provider-config.js'
import { buildCatchupMarker } from './cron-catchup.js'

vi.mock('./provider-config.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return { ...original, estimateCost: vi.fn(() => 0.001) }
})

const captured: { systemPrompts: string[]; prompts: string[] } = { systemPrompts: [], prompts: [] }

// Minimal PiAgent double: records the system prompt and the kickoff message
// (first user message) the runner actually sends.
vi.mock('@earendil-works/pi-agent-core', () => ({
  Agent: vi.fn().mockImplementation((options: { initialState?: { systemPrompt?: string } }) => {
    captured.systemPrompts.push(options.initialState?.systemPrompt ?? '')
    let subscribeFn: ((event: unknown) => void) | null = null
    const messages: unknown[] = []
    return {
      subscribe: vi.fn((fn: (event: unknown) => void) => {
        subscribeFn = fn
        return () => { subscribeFn = null }
      }),
      prompt: vi.fn(async (text: string) => {
        captured.prompts.push(text)
        const assistantMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: done' }],
          provider: 'test-provider',
          model: 'test-model',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
        }
        subscribeFn?.({ type: 'message_end', message: assistantMessage })
        subscribeFn?.({ type: 'agent_end', messages: [] })
        messages.push(assistantMessage)
      }),
      abort: vi.fn(),
      state: { get messages() { return messages } },
    }
  }),
}))

const mockProvider: ProviderConfig = {
  id: 'test-provider-id',
  name: 'test-provider',
  type: 'openai',
  providerType: 'openai',
  provider: 'openai',
  baseUrl: 'http://localhost:1234',
  apiKey: 'test-key',
  enabledModels: ['test-model'],
  models: [],
  status: 'connected',
  authMethod: 'api-key',
}

const GENERIC_KICKOFF = 'Begin working on the task described in your system prompt. Work autonomously and report your results when done.'

describe('TaskRunner: catch-up marker reaches the model (review 1, M3)', () => {
  let db: Database
  let store: TaskStore
  let runner: TaskRunner
  let dbPath: string
  const marker = buildCatchupMarker(new Date('2026-11-19T07:20:00Z'), new Date('2026-11-19T08:58:00Z'), 'startup')

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `ot-task-catchup-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    db = initDatabase(dbPath)
    store = new TaskStore(db)
    captured.systemPrompts = []
    captured.prompts = []
    const options: TaskRunnerOptions = {
      db,
      buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
      getApiKey: async () => 'test-key',
      tools: [],
      onTaskComplete: () => {},
      sessionManager: new SessionManager({ db }),
    }
    runner = new TaskRunner(options)
  })

  afterEach(() => {
    runner.dispose()
    db.close()
    try { fs.unlinkSync(dbPath) } catch { /* ignore */ }
  })

  async function run(prompt: string, systemPromptOverride?: string): Promise<void> {
    const task = store.create({ name: 'premarket', prompt, triggerType: 'cronjob' })
    await runner.startTask(task, mockProvider, systemPromptOverride ? { systemPromptOverride } : undefined)
    await vi.waitFor(() => expect(captured.prompts).toHaveLength(1))
  }

  it('with systemPromptOverride: the marker is in the kickoff that is actually sent', async () => {
    await run(`${marker}\n\nRun the premarket scan.`, 'You are the premarket analyst.')
    expect(captured.systemPrompts[0]).toContain('You are the premarket analyst.')
    expect(captured.systemPrompts[0]).not.toContain('<catchup')
    expect(captured.prompts[0].startsWith(marker)).toBe(true)
    expect(captured.prompts[0]).toContain(GENERIC_KICKOFF)
  })

  it('without override: the marker stays in the system prompt and the kickoff is unchanged', async () => {
    await run(`${marker}\n\nRun the premarket scan.`)
    expect(captured.systemPrompts[0]).toContain(marker)
    expect(captured.prompts[0]).toBe(GENERIC_KICKOFF)
  })

  it('a punctual run with override (no marker) keeps the generic kickoff, as on main', async () => {
    await run('Run the premarket scan.', 'You are the premarket analyst.')
    expect(captured.prompts[0]).toBe(GENERIC_KICKOFF)
  })
})
