import { describe, expect, it } from 'vitest'
import {
  mergeAgentHeartbeat,
  mergeConsolidation,
  mergeFactExtraction,
  mergeHealthMonitor,
  mergeInstanceIdentity,
  mergeOfftangent,
  mergePrivacy,
  mergeRetry,
  mergeCodemode,
  mergeStt,
  mergeTasks,
  mergeTts,
  mergeWatchdog,
  normalizeSettingsPayload,
  validateEnum,
  validateHour,
  validateIntegerRange,
  validateNonEmptyString,
  validateNonNegativeNumber,
  validatePositiveNumber,
} from './schema.js'

describe('settings schema', () => {
  it('validates backup retention independently of lookback', () => {
    const settings: Record<string, unknown> = {}
    expect(mergeConsolidation({ memoryConsolidation: { backupRetention: 0 } }, settings).error).toContain('1-365')
    expect(mergeConsolidation({ memoryConsolidation: { backupRetention: 8 } }, settings).error).toBeNull()
    expect((settings.memoryConsolidation as Record<string, unknown>).backupRetention).toBe(8)
  })

  it('supports legacy healthMonitor interval payloads', () => {
    expect(normalizeSettingsPayload({
      healthMonitor: {
        intervalMinutes: 11,
      },
    })).toEqual({
      healthMonitor: {
        intervalMinutes: 11,
      },
      healthMonitorIntervalMinutes: 11,
    })
  })

  it('validates scalar helper primitives', () => {
    expect(validatePositiveNumber(0, 'sessionTimeoutMinutes')).toBe('sessionTimeoutMinutes must be a positive number')
    expect(validatePositiveNumber(5, 'sessionTimeoutMinutes')).toBeNull()

    expect(validateNonNegativeNumber(-1, 'batchingDelayMs')).toBe('batchingDelayMs must be a non-negative number')
    expect(validateNonNegativeNumber(0, 'batchingDelayMs')).toBeNull()

    expect(validateHour(24, 'agentHeartbeat.nightMode.endHour')).toBe('agentHeartbeat.nightMode.endHour must be an integer 0-23')
    expect(validateHour(3, 'agentHeartbeat.nightMode.endHour')).toBeNull()

    expect(validateIntegerRange(121, 'tasks.statusUpdates.intervalMinutes', 1, 120)).toBe('tasks.statusUpdates.intervalMinutes must be an integer 1-120')
    expect(validateIntegerRange(10, 'tasks.statusUpdates.intervalMinutes', 1, 120)).toBeNull()

    expect(validateNonEmptyString('', 'language')).toBe('language must be a non-empty string')
    expect(validateNonEmptyString('German', 'language')).toBeNull()

    expect(validateEnum('invalid', ['a', 'b'], 'field')).toBe('field must be "a" or "b"')
    expect(validateEnum('a', ['a', 'b'], 'field')).toBeNull()
  })

  it('merges health monitor settings and validates fallback trigger', () => {
    const settingsRaw: Record<string, unknown> = {}

    const invalid = mergeHealthMonitor({ healthMonitor: { fallbackTrigger: 'invalid' } }, settingsRaw)
    expect(invalid).toEqual({
      error: 'healthMonitor.fallbackTrigger must be "down" or "degraded"',
      changed: false,
    })

    const valid = mergeHealthMonitor({
      healthMonitor: {
        fallbackTrigger: 'degraded',
        notifications: { degradedToDown: false },
      },
    }, settingsRaw)

    expect(valid).toEqual({ error: null, changed: true })
    expect(settingsRaw.healthMonitor).toEqual({
      fallbackTrigger: 'degraded',
      notifications: { degradedToDown: false },
    })
  })

  it('merges nested settings groups with boundary validation', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeConsolidation({ memoryConsolidation: { lookbackDays: 0 } }, settingsRaw)).toEqual({
      error: 'memoryConsolidation.lookbackDays must be an integer 1-30',
      changed: false,
    })

    expect(mergeFactExtraction({ factExtraction: { minSessionMessages: 5 } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })

    expect(mergeAgentHeartbeat({
      agentHeartbeat: {
        nightMode: {
          startHour: 40,
        },
      },
    }, settingsRaw)).toEqual({
      error: 'agentHeartbeat.nightMode.startHour must be an integer 0-23',
      changed: false,
    })

    expect((settingsRaw.factExtraction as Record<string, unknown>).minSessionMessages).toBe(5)
  })

  it('merges watchdog thresholds and keeps abort at or above warn', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeWatchdog({ watchdog: { stallWarnMs: 500 } }, settingsRaw)).toEqual({
      error: 'watchdog.stallWarnMs must be an integer 1000-600000',
      changed: false,
    })

    expect(mergeWatchdog({ watchdog: { stallAbortMs: 5_000_000 } }, settingsRaw)).toEqual({
      error: 'watchdog.stallAbortMs must be an integer 1000-3600000',
      changed: false,
    })

    expect(mergeWatchdog({ watchdog: { stallWarnMs: 60_000, stallAbortMs: 10_000 } }, settingsRaw)).toEqual({
      error: 'watchdog.stallAbortMs must be greater than or equal to watchdog.stallWarnMs',
      changed: false,
    })

    expect(mergeWatchdog({ watchdog: { stallWarnMs: 15_000, stallAbortMs: 45_000 } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })
    expect(settingsRaw.watchdog).toEqual({ stallWarnMs: 15_000, stallAbortMs: 45_000 })

    // A partial update is validated against the stored counterpart, not the default.
    expect(mergeWatchdog({ watchdog: { stallAbortMs: 10_000 } }, settingsRaw)).toEqual({
      error: 'watchdog.stallAbortMs must be greater than or equal to watchdog.stallWarnMs',
      changed: false,
    })
  })

  it('merges codemode strictly: invalid or unknown fields reject the write, valid fields are stored', () => {
    const settingsRaw: Record<string, unknown> = {}
    expect(mergeCodemode({}, settingsRaw)).toEqual({ error: null, changed: false })
    expect(mergeCodemode({ codemode: 'on' }, settingsRaw)).toEqual({ error: 'codemode must be an object', changed: false })
    expect(mergeCodemode({ codemode: { mode: 'yolo' } }, settingsRaw).error).toContain('codemode.mode')
    expect(mergeCodemode({ codemode: { models: [''] } }, settingsRaw).error).toContain('codemode.models')
    expect(mergeCodemode({ codemode: { timeoutMs: 10 } }, settingsRaw).error).toContain('codemode.timeoutMs')
    expect(mergeCodemode({ codemode: { maxNestedCalls: 1.5 } }, settingsRaw).error).toContain('codemode.maxNestedCalls')
    expect(mergeCodemode({ codemode: { maxNestedCalls: 201 } }, settingsRaw).error).toBe('codemode.maxNestedCalls must be an integer between 1 and 200')
    expect(mergeCodemode({ codemode: { maxConcurrentNestedCalls: 0 } }, settingsRaw).error).toBe('codemode.maxConcurrentNestedCalls must be an integer between 1 and 16')
    expect(mergeCodemode({ codemode: { maxConcurrentNestedCalls: 17 } }, settingsRaw).error).toContain('codemode.maxConcurrentNestedCalls')
    expect(mergeCodemode({ codemode: { maxConcurrentNestedCalls: '4' } }, settingsRaw).error).toContain('codemode.maxConcurrentNestedCalls')
    expect(mergeCodemode({ codemode: { mode: 'coding', maxNestedCalls: '1' } }, settingsRaw).error).toContain('codemode.maxNestedCalls')
    expect(mergeCodemode({ codemode: { tools: ['email_send'] } }, settingsRaw).error).toContain('unknown field(s) tools')
    expect(settingsRaw.codemode).toBeUndefined()

    expect(mergeCodemode({ codemode: { mode: 'readonly', models: [' claude-'] } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(mergeCodemode({ codemode: { maxNestedCalls: 20 } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw.codemode).toEqual({ mode: 'readonly', models: ['claude-'], maxNestedCalls: 20 })
    expect(mergeCodemode({ codemode: { maxNestedCalls: 200, maxConcurrentNestedCalls: 16 } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw.codemode).toEqual({ mode: 'readonly', models: ['claude-'], maxNestedCalls: 200, maxConcurrentNestedCalls: 16 })
  })

  it('rejects a codemode write that a stored invalid field would keep switched off', () => {
    // Synthetic hand-edited file: a broken guardrail is already on disk.
    const settingsRaw: Record<string, unknown> = { codemode: { mode: 'off', maxNestedCalls: '1' } }
    const result = mergeCodemode({ codemode: { mode: 'coding' } }, settingsRaw)
    expect(result.changed).toBe(false)
    expect(result.error).toContain('codemode.maxNestedCalls')
    expect(settingsRaw.codemode).toEqual({ mode: 'off', maxNestedCalls: '1' })
    // Fixing the broken field in the same write is accepted.
    expect(mergeCodemode({ codemode: { mode: 'coding', maxNestedCalls: 10 } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw.codemode).toEqual({ mode: 'coding', maxNestedCalls: 10 })
  })

  it('merges the retry policy with bounded values', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeRetry({ retry: { maxRetries: 11 } }, settingsRaw)).toEqual({
      error: 'retry.maxRetries must be an integer 0-10',
      changed: false,
    })

    expect(mergeRetry({ retry: { baseDelayMs: 10 } }, settingsRaw)).toEqual({
      error: 'retry.baseDelayMs must be an integer 100-60000',
      changed: false,
    })

    expect(mergeRetry({ retry: { enabled: false, maxRetries: 0, baseDelayMs: 500 } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })
    expect(settingsRaw.retry).toEqual({ enabled: false, maxRetries: 0, baseDelayMs: 500 })
  })

  it('validates, stores and clears the optional retry.taskTransportRetries', () => {
    const settingsRaw: Record<string, unknown> = { retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 } }

    expect(mergeRetry({ retry: { taskTransportRetries: 5 } }, settingsRaw)).toEqual({
      error: 'retry.taskTransportRetries must be an integer 0-4',
      changed: false,
    })
    expect(mergeRetry({ retry: { taskTransportRetries: 1.5 } }, settingsRaw).error).toContain('retry.taskTransportRetries')
    expect(mergeRetry({ retry: { taskTransportRetries: 4 } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw.retry).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000, taskTransportRetries: 4 })
    // null clears it back to the provider-dependent default.
    expect(mergeRetry({ retry: { taskTransportRetries: null } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw.retry).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000 })
  })

  it('leaves watchdog and retry untouched when the payload omits them', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeWatchdog({}, settingsRaw)).toEqual({ error: null, changed: false })
    expect(mergeRetry({}, settingsRaw)).toEqual({ error: null, changed: false })
    expect(settingsRaw).toEqual({})
  })

  it('validates tasks, tts, and stt payload fragments', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeTasks({ tasks: { telegramDelivery: 'never' } }, settingsRaw)).toEqual({
      error: 'tasks.telegramDelivery must be "auto" or "always"',
    })

    expect(mergeTasks({ tasks: { statusUpdates: { intervalMinutes: 121 } } }, settingsRaw)).toEqual({
      error: 'tasks.statusUpdates.intervalMinutes must be an integer 1-120',
    })

    expect(mergeTasks({ tasks: { statusUpdateIntervalMinutes: 1.5 } }, settingsRaw)).toEqual({
      error: 'tasks.statusUpdateIntervalMinutes must be an integer 1-120',
    })

    expect(mergeTts({ tts: { openaiVoice: '' } }, settingsRaw)).toEqual({
      error: 'tts.openaiVoice must be a non-empty string',
    })

    expect(mergeStt({ stt: { rewrite: { providerId: 42 } } }, settingsRaw)).toEqual({
      error: 'stt.rewrite.providerId must be a string',
    })
  })

  it('accepts the gemini TTS provider and validates its fields', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeTts({ tts: { provider: 'gemini', geminiModel: ' gemini-3.1-flash-tts-preview ', geminiVoice: 'Charon', geminiStyle: 'Sprich ruhig:' } }, settingsRaw))
      .toEqual({ error: null })
    expect(settingsRaw.tts).toMatchObject({
      provider: 'gemini',
      geminiModel: 'gemini-3.1-flash-tts-preview',
      geminiVoice: 'Charon',
      geminiStyle: 'Sprich ruhig:',
    })

    expect(mergeTts({ tts: { geminiVoice: 'Nova' } }, settingsRaw)).toEqual({
      error: 'tts.geminiVoice must be one of the prebuilt Gemini voices',
    })
    expect(mergeTts({ tts: { geminiModel: '  ' } }, settingsRaw)).toEqual({
      error: 'tts.geminiModel must be a non-empty string',
    })
    expect(mergeTts({ tts: { geminiStyle: 7 } }, settingsRaw)).toEqual({
      error: 'tts.geminiStyle must be a string',
    })
    // Invalid fragments leave the accepted values untouched.
    expect((settingsRaw.tts as Record<string, unknown>).geminiVoice).toBe('Charon')
  })

  it('validates tasks.backgroundThinkingLevel against the enum', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeTasks({ tasks: { backgroundThinkingLevel: 'extreme' } }, settingsRaw)).toEqual({
      error: 'tasks.backgroundThinkingLevel must be "off" or "minimal" or "low" or "medium" or "high" or "xhigh"',
    })

    expect(mergeTasks({ tasks: { backgroundThinkingLevel: 'medium' } }, settingsRaw)).toEqual({
      error: null,
    })
    expect((settingsRaw.tasks as Record<string, unknown>).backgroundThinkingLevel).toBe('medium')
  })

  it('validates tasks.goal and refuses an evaluator provider override (Spec v2 §5)', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeTasks({ tasks: { goal: { evaluatorProviderId: 'openai-main' } } }, settingsRaw).error).toMatch(/not supported/)
    expect(mergeTasks({ tasks: { goal: { privateEvaluation: 'cloud' } } }, settingsRaw).error).toMatch(/must be one of/)
    expect(mergeTasks({ tasks: { goal: 'redacted' } }, settingsRaw)).toEqual({ error: 'tasks.goal must be an object' })
    expect(settingsRaw.tasks).toBeUndefined()

    expect(mergeTasks({ tasks: { goal: { privateEvaluation: 'local_only' } } }, settingsRaw)).toEqual({ error: null })
    expect((settingsRaw.tasks as Record<string, unknown>).goal).toEqual({ privateEvaluation: 'local_only' })
  })

  it('validates and stores the tasks.goal default overrides; null clears one', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeTasks({ tasks: { goal: { defaultBudgetUsd: 0 } } }, settingsRaw).error).toMatch(/defaultBudgetUsd must be a positive number/)
    expect(mergeTasks({ tasks: { goal: { defaultBudgetUsdCron: '5' } } }, settingsRaw).error).toMatch(/defaultBudgetUsdCron must be a positive number/)
    expect(mergeTasks({ tasks: { goal: { defaultMaxRounds: 6 } } }, settingsRaw).error).toMatch(/defaultMaxRounds must be an integer 1–5/)
    expect(mergeTasks({ tasks: { goal: { defaultMaxRounds: 2.5 } } }, settingsRaw).error).toMatch(/defaultMaxRounds/)
    expect(settingsRaw.tasks).toBeUndefined()

    expect(mergeTasks({ tasks: { goal: { defaultBudgetUsd: 4, defaultBudgetUsdCron: 2.5, defaultMaxRounds: 2 } } }, settingsRaw)).toEqual({ error: null })
    expect((settingsRaw.tasks as Record<string, unknown>).goal).toEqual({ defaultBudgetUsd: 4, defaultBudgetUsdCron: 2.5, defaultMaxRounds: 2 })

    // A failing patch leaves the stored overrides untouched.
    expect(mergeTasks({ tasks: { goal: { privateEvaluation: 'local_only', defaultMaxRounds: 9 } } }, settingsRaw).error).toMatch(/defaultMaxRounds/)
    expect((settingsRaw.tasks as Record<string, unknown>).goal).toEqual({ defaultBudgetUsd: 4, defaultBudgetUsdCron: 2.5, defaultMaxRounds: 2 })

    expect(mergeTasks({ tasks: { goal: { defaultBudgetUsd: null } } }, settingsRaw)).toEqual({ error: null })
    expect((settingsRaw.tasks as Record<string, unknown>).goal).toEqual({ defaultBudgetUsdCron: 2.5, defaultMaxRounds: 2 })

    // §10 Slots: pool size for checks + evaluator, integer 1–8, null clears.
    expect(mergeTasks({ tasks: { goal: { maxConcurrentChecks: 0 } } }, settingsRaw).error).toMatch(/maxConcurrentChecks must be an integer 1–8/)
    expect(mergeTasks({ tasks: { goal: { maxConcurrentChecks: 9 } } }, settingsRaw).error).toMatch(/maxConcurrentChecks/)
    expect(mergeTasks({ tasks: { goal: { maxConcurrentChecks: 2 } } }, settingsRaw)).toEqual({ error: null })
    expect((settingsRaw.tasks as Record<string, unknown>).goal).toEqual({ defaultBudgetUsdCron: 2.5, defaultMaxRounds: 2, maxConcurrentChecks: 2 })
    expect(mergeTasks({ tasks: { goal: { maxConcurrentChecks: null } } }, settingsRaw)).toEqual({ error: null })
    expect((settingsRaw.tasks as Record<string, unknown>).goal).toEqual({ defaultBudgetUsdCron: 2.5, defaultMaxRounds: 2 })
  })

  it('validates offtangent.nowSetMax against its range', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeOfftangent({ offtangent: { nowSetMax: 0 } }, settingsRaw)).toEqual({
      error: 'offtangent.nowSetMax must be an integer 1-12',
      changed: false,
    })
    expect(mergeOfftangent({ offtangent: { nowSetMax: 13 } }, settingsRaw)).toEqual({
      error: 'offtangent.nowSetMax must be an integer 1-12',
      changed: false,
    })
    expect(mergeOfftangent({ offtangent: { nowSetMax: 4.5 } }, settingsRaw)).toEqual({
      error: 'offtangent.nowSetMax must be an integer 1-12',
      changed: false,
    })
    expect(settingsRaw).toEqual({})

    expect(mergeOfftangent({ offtangent: { nowSetMax: 10 } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })
    expect(settingsRaw).toEqual({ offtangent: { nowSetMax: 10 } })

    expect(mergeOfftangent({}, settingsRaw)).toEqual({ error: null, changed: false })
  })

  it('validates offtangent.attentionMaxAgeHours against its range', () => {
    const settingsRaw: Record<string, unknown> = {}

    for (const bad of [0, 721, 47.5, 'soon', null]) {
      expect(mergeOfftangent({ offtangent: { attentionMaxAgeHours: bad } }, settingsRaw)).toEqual({
        error: 'offtangent.attentionMaxAgeHours must be an integer 1-720',
        changed: false,
      })
    }
    expect(settingsRaw).toEqual({})

    expect(mergeOfftangent({ offtangent: { attentionMaxAgeHours: 1 } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })
    expect(mergeOfftangent({ offtangent: { attentionMaxAgeHours: 720 } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })
    expect(settingsRaw).toEqual({ offtangent: { attentionMaxAgeHours: 720 } })
  })

  it('validates instanceIdentity as trimmed strings and lets an empty name switch the block off', () => {
    const settingsRaw: Record<string, unknown> = {}

    expect(mergeInstanceIdentity({}, settingsRaw)).toEqual({ error: null, changed: false })
    expect(mergeInstanceIdentity({ instanceIdentity: { name: 42 } }, settingsRaw)).toEqual({
      error: 'instanceIdentity.name must be a string',
      changed: false,
    })
    expect(mergeInstanceIdentity({ instanceIdentity: { notes: ['x'] } }, settingsRaw)).toEqual({
      error: 'instanceIdentity.notes must be a string',
      changed: false,
    })
    expect(mergeInstanceIdentity({ instanceIdentity: { name: 'x'.repeat(121) } }, settingsRaw)).toEqual({
      error: 'instanceIdentity.name must be at most 120 characters',
      changed: false,
    })
    expect(mergeInstanceIdentity({ instanceIdentity: { notes: 'x'.repeat(4001) } }, settingsRaw)).toEqual({
      error: 'instanceIdentity.notes must be at most 4000 characters',
      changed: false,
    })
    expect(settingsRaw).toEqual({})

    expect(mergeInstanceIdentity({ instanceIdentity: { name: '  Offtangent ', notes: ' host-a ' } }, settingsRaw)).toEqual({
      error: null,
      changed: true,
    })
    expect(settingsRaw).toEqual({ instanceIdentity: { name: 'Offtangent', notes: 'host-a' } })

    // Partial update keeps the other field.
    expect(mergeInstanceIdentity({ instanceIdentity: { name: '' } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw).toEqual({ instanceIdentity: { name: '', notes: 'host-a' } })
  })
})

describe('mergePrivacy blockedModelFamilies (T1b)', () => {
  it('stores a normalized list and leaves the mode alone', () => {
    const settingsRaw: Record<string, unknown> = { privacy: { modelGate: 'enforce' } }
    expect(mergePrivacy({ privacy: { blockedModelFamilies: [' GLM ', 'Kimi', 'glm', ''] } }, settingsRaw))
      .toEqual({ error: null, changed: true })
    expect(settingsRaw).toEqual({ privacy: { modelGate: 'enforce', blockedModelFamilies: ['glm', 'kimi'] } })
  })

  it('accepts the empty list, which turns the rule off on purpose', () => {
    const settingsRaw: Record<string, unknown> = {}
    expect(mergePrivacy({ privacy: { blockedModelFamilies: [] } }, settingsRaw)).toEqual({ error: null, changed: true })
    expect(settingsRaw).toEqual({ privacy: { blockedModelFamilies: [] } })
  })

  it.each([
    ['a string instead of a list', 'glm,kimi', 'privacy.blockedModelFamilies must be an array of strings'],
    ['a non-string entry', ['glm', 7], 'privacy.blockedModelFamilies must be an array of strings'],
    ['an entry that is not a model prefix', ['glm', 'no spaces here'], 'privacy.blockedModelFamilies entry "no spaces here" is not a valid model-family prefix'],
    ['too many entries', Array.from({ length: 51 }, (_, i) => `fam${i}`), 'privacy.blockedModelFamilies accepts at most 50 entries'],
  ])('rejects %s', (_label, value, error) => {
    const settingsRaw: Record<string, unknown> = {}
    expect(mergePrivacy({ privacy: { blockedModelFamilies: value } } as never, settingsRaw))
      .toEqual({ error, changed: false })
    expect(settingsRaw).toEqual({})
  })
})

describe('tasks concurrency settings', () => {
  it('accepts and persists the per-provider default and overrides', () => {
    const settingsRaw: Record<string, unknown> = { tasks: { maxConcurrent: 6 } }
    expect(mergeTasks({
      tasks: { maxConcurrentPerProvider: 0, maxConcurrentByProvider: { 'provider-a': 2, 'provider-b': 64 } },
    }, settingsRaw)).toEqual({ error: null })
    expect(settingsRaw.tasks).toEqual({
      maxConcurrent: 6,
      maxConcurrentPerProvider: 0,
      maxConcurrentByProvider: { 'provider-a': 2, 'provider-b': 64 },
    })
  })

  it('an empty override object clears the overrides', () => {
    const settingsRaw: Record<string, unknown> = { tasks: { maxConcurrentByProvider: { 'provider-a': 2 } } }
    expect(mergeTasks({ tasks: { maxConcurrentByProvider: {} } }, settingsRaw)).toEqual({ error: null })
    expect(settingsRaw.tasks).toEqual({ maxConcurrentByProvider: {} })
  })

  it.each([
    [-1, 'tasks.maxConcurrentPerProvider must be an integer 0-64'],
    [65, 'tasks.maxConcurrentPerProvider must be an integer 0-64'],
    [2.5, 'tasks.maxConcurrentPerProvider must be an integer 0-64'],
    ['5', 'tasks.maxConcurrentPerProvider must be an integer 0-64'],
  ])('rejects maxConcurrentPerProvider %j', (value, error) => {
    const settingsRaw: Record<string, unknown> = {}
    expect(mergeTasks({ tasks: { maxConcurrentPerProvider: value } }, settingsRaw)).toEqual({ error })
    expect(settingsRaw.tasks).toBeUndefined()
  })

  it.each([
    [[1, 2], 'tasks.maxConcurrentByProvider must be an object of provider id to integer 0-64'],
    [null, 'tasks.maxConcurrentByProvider must be an object of provider id to integer 0-64'],
    [5, 'tasks.maxConcurrentByProvider must be an object of provider id to integer 0-64'],
    [{ 'provider-a': 65 }, 'tasks.maxConcurrentByProvider.provider-a must be an integer 0-64'],
    [{ 'provider-a': -1 }, 'tasks.maxConcurrentByProvider.provider-a must be an integer 0-64'],
    [{ 'provider-a': 'two' }, 'tasks.maxConcurrentByProvider.provider-a must be an integer 0-64'],
    [{ '': 2 }, 'tasks.maxConcurrentByProvider keys must be non-empty provider ids'],
  ])('rejects maxConcurrentByProvider %j', (value, error) => {
    const settingsRaw: Record<string, unknown> = {}
    expect(mergeTasks({ tasks: { maxConcurrentByProvider: value } }, settingsRaw)).toEqual({ error })
    expect(settingsRaw.tasks).toBeUndefined()
  })

  it('keeps validating the global cap 0..64', () => {
    expect(mergeTasks({ tasks: { maxConcurrent: 65 } }, {})).toEqual({ error: 'tasks.maxConcurrent must be an integer 0-64' })
    const settingsRaw: Record<string, unknown> = {}
    expect(mergeTasks({ tasks: { maxConcurrent: 0 } }, settingsRaw)).toEqual({ error: null })
    expect(settingsRaw.tasks).toEqual({ maxConcurrent: 0 })
  })
})
