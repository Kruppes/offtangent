/**
 * Live model adapters (Anthropic, ChatGPT Codex, OpenAI) and the runner rules
 * on top of them: FINDINGS D3 (strict baseline), decisions E1 (Codex enables
 * its new visible models once), E2 (template duty), E3/E5 (warnings and
 * filtered ids), E4 (price of the family template), FOLLOWUPS P2 (cache and
 * providers.json stay consistent). The Anthropic and Codex answers are the
 * real bodies probed on 2026-11-19 (`__fixtures__/live-models/`). No real
 * network: every request goes to a stubbed fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const saveControl = vi.hoisted(() => ({ fail: false, message: 'disk full (test)' }))

// Pass-through wrapper: only the P2 rollback test makes the providers.json
// write of the runner fail.
vi.mock('./provider-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./provider-config.js')>()
  return {
    ...actual,
    saveProviders: (...args: Parameters<typeof actual.saveProviders>) => {
      if (saveControl.fail) throw new Error(saveControl.message)
      return actual.saveProviders(...args)
    },
  }
})

import {
  addOAuthProvider,
  addProvider,
  buildModel,
  PROVIDER_TYPE_MODEL_OVERRIDES,
  getAvailableModels,
  loadProviders,
  loadProvidersDecrypted,
  saveProviders,
  updateProvider,
} from './provider-config.js'
import type { ProviderConfig } from './provider-config.js'
import { getLiveModelEntry, resetLiveModelCache } from './kimi-live-models.js'
import {
  CODEX_CLIENT_VERSION,
  compareVersions,
  genericRejectReason,
  getLiveModelAdapter,
  parseAnthropicModelsResponse,
  parseCodexModelsResponse,
  parseOpenAIModelsResponse,
  parseRetryAfter,
} from './live-model-adapters.js'
import { getLiveModelStatus, listCatalogWithLiveModels, refreshProviderLiveModels } from './live-model-refresh.js'
import { codexClientTooOldWarning, isSafeModelId, partialAnswerWarning, sanitizeWarning, unsafeIdsWarning } from './live-model-sanitize.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'live-models')
function fixture<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf-8')) as T
}

type AnthropicBody = { data: Record<string, unknown>[], has_more: boolean, first_id?: string, last_id?: string }
type CodexBody = { models: Record<string, unknown>[] }

const anthropicBody = () => fixture<AnthropicBody>('anthropic-models.json')
const codexBody = () => fixture<CodexBody>('codex-models.json')

/** Anthropic answer plus extra entries cloned from the first one under new ids. */
function anthropicWith(...extra: { id: string, line: string }[]): AnthropicBody {
  const body = anthropicBody()
  const base = body.data.find(m => m.id === 'claude-sonnet-5-5')!
  for (const e of extra) body.data.unshift({ ...structuredClone(base), id: e.id, display_name: e.id, line: e.line })
  return body
}

function codexWith(...extra: { slug: string, minimal_client_version?: string }[]): CodexBody {
  const body = codexBody()
  const base = body.models.find(m => m.slug === 'gpt-6.2-sol')!
  for (const e of extra) {
    body.models.unshift({ ...structuredClone(base), slug: e.slug, display_name: e.slug, ...(e.minimal_client_version && { minimal_client_version: e.minimal_client_version }) })
  }
  return body
}

/** OpenAI `/v1/models` carries ids only (shape of the public API). */
function openaiBody(...ids: string[]) {
  return { object: 'list', data: ids.map(id => ({ id, object: 'model', created: 1_700_000_000, owned_by: 'openai' })) }
}
const OPENAI_IDS = [
  'gpt-5.5', 'gpt-6.1-sol', 'gpt-4o', 'gpt-4o-2024-08-06', 'chatgpt-4o-latest', 'text-embedding-3-large',
  'tts-1', 'whisper-1', 'dall-e-3', 'gpt-image-1', 'omni-moderation-latest', 'gpt-realtime',
]

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function fetchSequence(...answers: (() => Response)[]) {
  let i = 0
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = answers[Math.min(i, answers.length - 1)]
    i++
    return next()
  })
}

function silentLogger() {
  return { log: vi.fn(), warn: vi.fn() }
}

function stored(id: string): ProviderConfig {
  return loadProvidersDecrypted().providers.find(p => p.id === id)!
}

function patchStored(id: string, patch: Partial<ProviderConfig>): void {
  const file = loadProviders()
  Object.assign(file.providers.find(p => p.id === id)!, patch)
  saveProviders(file)
}

const FUTURE = () => Date.now() + 3_600_000

function addCodex(enabledModels: string[], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  const created = addOAuthProvider({
    name: 'ChatGPT', providerType: 'openai-codex', enabledModels,
    oauthCredentials: { access: 'codex-access', refresh: 'codex-refresh', expires: FUTURE(), accountId: 'acct-1' },
  })
  if (Object.keys(extra).length > 0) patchStored(created.id, extra)
  return created
}

function addAnthropic(enabledModels: string[], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  const created = addOAuthProvider({
    name: 'Claude', providerType: 'anthropic-oauth', enabledModels,
    oauthCredentials: { access: 'anthropic-access', refresh: 'anthropic-refresh', expires: FUTURE() },
  })
  if (Object.keys(extra).length > 0) patchStored(created.id, extra)
  return created
}

function addOpenAI(enabledModels: string[]): ProviderConfig {
  return addProvider({ name: 'OpenAI', providerType: 'openai', apiKey: 'sk-openai-test', enabledModels })
}

let tmpDir: string
const originalDataDir = process.env.DATA_DIR

beforeEach(() => {
  saveControl.message = 'disk full (test)'
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-live-adapters-'))
  fs.mkdirSync(path.join(tmpDir, 'config'), { recursive: true })
  fs.writeFileSync(path.join(tmpDir, 'config', 'providers.json'), JSON.stringify({ providers: [] }), 'utf-8')
  process.env.DATA_DIR = tmpDir
  saveControl.fail = false
  resetLiveModelCache()
})

afterEach(() => {
  saveControl.fail = false
  resetLiveModelCache()
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  if (originalDataDir !== undefined) process.env.DATA_DIR = originalDataDir
  else delete process.env.DATA_DIR
})

// ── parsers and filters ────────────────────────────────────────────────────

describe('parsers', () => {
  it('Anthropic: 15 models of the real answer with context, thinking-only and efforts', () => {
    const parsed = parseAnthropicModelsResponse(anthropicBody())
    expect(parsed.models).toHaveLength(15)
    expect(parsed.hasMore).toBe(false)
    const fable = parsed.models.find(m => m.id === 'claude-fable-5-2')!
    expect(fable).toMatchObject({ name: 'Claude Fable 5.2', contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true, thinkingOnly: true, imageInput: true })
    expect(fable.efforts).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'max']))
    expect(parsed.models.find(m => m.id === 'claude-haiku-5-5')?.thinkingOnly).toBe(false)
    expect(parsed.models.find(m => m.id === 'claude-opus-4-5-20251101')?.contextWindow).toBe(200_000)
    expect(() => parseAnthropicModelsResponse({ error: 'x' })).toThrow(/no data array/)
  })

  it('Codex: 12 models of the real answer, context = context_window, visibility and client version kept', () => {
    const models = parseCodexModelsResponse(codexBody())
    expect(models).toHaveLength(12)
    const sol = models.find(m => m.id === 'gpt-6.2-sol')!
    expect(sol).toMatchObject({ name: 'GPT-6.2-Sol', contextWindow: 500_000, visibility: 'list', minimalClientVersion: '0.166.0', supportedInApi: true })
    expect(sol.efforts ?? []).not.toContain('ultra')
    expect(models.find(m => m.id === 'gpt-reserve')?.visibility).toBe('hide')
  })

  it('OpenAI: ids only, families for gpt-N[-variant] and oN[-variant]', () => {
    const models = parseOpenAIModelsResponse(openaiBody('gpt-7', 'gpt-6.2-sol', 'o5-mini', 'ft:custom'))
    expect(models.map(m => [m.id, m.family])).toEqual([
      ['gpt-7', 'gpt'], ['gpt-6.2-sol', 'gpt-sol'], ['o5-mini', 'o-mini'], ['ft:custom', undefined],
    ])
  })

  it('retry-after: seconds and HTTP dates, capped at 6 h', () => {
    expect(parseRetryAfter('120')).toBe(120_000)
    expect(parseRetryAfter(new Date(10_000 + 30_000).toUTCString(), 10_000)).toBe(30_000)
    expect(parseRetryAfter('999999')).toBe(6 * 60 * 60 * 1000)
    expect(parseRetryAfter('soon')).toBeUndefined()
    expect(compareVersions('0.166.0', CODEX_CLIENT_VERSION)).toBeLessThan(0)
  })
})

describe('filters', () => {
  it('generic rules: non-chat ids, moving aliases, snapshots of a listed alias', () => {
    const all = new Set(OPENAI_IDS)
    expect(genericRejectReason('text-embedding-3-large', all)).toBe('non_chat')
    expect(genericRejectReason('tts-1', all)).toBe('non_chat')
    expect(genericRejectReason('whisper-1', all)).toBe('non_chat')
    expect(genericRejectReason('dall-e-3', all)).toBe('non_chat')
    expect(genericRejectReason('gpt-image-1', all)).toBe('non_chat')
    expect(genericRejectReason('gpt-realtime', all)).toBe('non_chat')
    expect(genericRejectReason('chatgpt-4o-latest', all)).toBe('non_chat')
    expect(genericRejectReason('gpt-5-chat-latest', all)).toBe('latest_alias')
    expect(genericRejectReason('gpt-4o-2024-08-06', all)).toBe('dated_snapshot')
    expect(genericRejectReason('gpt-4o-2024-08-06', new Set(['gpt-4o-2024-08-06']))).toBeUndefined()
    expect(genericRejectReason('gpt-6.1-sol', all)).toBeUndefined()
  })

  it('Codex: hidden models out, too-new client version out with a visible warning', () => {
    const adapter = getLiveModelAdapter('openai-codex')!
    const models = parseCodexModelsResponse(codexWith({ slug: 'gpt-7-sol', minimal_client_version: '0.180.0' }))
    const result = adapter.filter(models, { knownIds: new Set(), catalogIds: new Set() })
    const rejected = Object.fromEntries(result.rejected.map(r => [r.id, r.reason]))
    expect(rejected['gpt-reserve']).toBe('visibility_not_list')
    expect(rejected['codex-auto-review']).toBe('visibility_not_list')
    expect(rejected['gpt-7-sol']).toBe('client_too_old')
    expect(result.accepted.map(m => m.id)).toContain('gpt-6.2-astra')
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('gpt-7-sol (needs 0.180.0)')
  })

  it('Codex (review P2-1): a missing visibility or supported_in_api is a reject, not a release', () => {
    const adapter = getLiveModelAdapter('openai-codex')!
    const body = codexWith({ slug: 'gpt-7-sol' }, { slug: 'gpt-7-astra' }, { slug: 'gpt-7-luna' })
    const bySlug = (slug: string) => body.models.find(m => m.slug === slug)!
    delete bySlug('gpt-7-sol').visibility
    delete bySlug('gpt-7-astra').supported_in_api
    bySlug('gpt-7-luna').supported_in_api = 'yes'
    const result = adapter.filter(parseCodexModelsResponse(body), { knownIds: new Set(), catalogIds: new Set() })
    const rejected = Object.fromEntries(result.rejected.map(r => [r.id, r.reason]))
    expect(rejected['gpt-7-sol']).toBe('visibility_missing')
    expect(rejected['gpt-7-astra']).toBe('api_missing')
    expect(rejected['gpt-7-luna']).toBe('api_missing')
    expect(result.accepted.map(m => m.id)).not.toEqual(expect.arrayContaining(['gpt-7-sol']))
    expect(result.accepted.map(m => m.id)).not.toContain('gpt-7-astra')
    expect(result.accepted.map(m => m.id)).not.toContain('gpt-7-luna')
    // Every visible model of the real answer carries both fields and stays accepted.
    expect(result.accepted.map(m => m.id)).toEqual(expect.arrayContaining(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-5.6-luna']))
  })
})

// ── runner: Codex (E1) ───────────────────────────────────────────────────────

describe('openai-codex (decision E1)', () => {
  it('first run enables the new visible models once, appended; default stays; deselected stay off', async () => {
    // knownModels = the catalog (gpt-6-sol among them, deselected by the user).
    const created = addCodex(['gpt-6.1-sol', 'gpt-6.1-terra'])
    expect(stored(created.id).liveModelsBaselineAt).toBeUndefined()
    const fetchImpl = fetchSequence(() => jsonResponse(codexBody()))

    const result = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })

    expect(result.ok).toBe(true)
    expect(result.baseline).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`)
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer codex-access')
    expect(headers['user-agent']).toBe(`codex_cli_rs/${CODEX_CLIENT_VERSION}`)

    const provider = stored(created.id)
    expect(provider.enabledModels).toEqual(['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra'])
    expect(provider.enabledModels).not.toContain('gpt-6-sol')
    expect(provider.knownModels).toEqual(expect.arrayContaining(['gpt-6.2-sol', 'gpt-6.2-astra']))
    expect(provider.knownModels).not.toContain('gpt-reserve')
    expect(provider.liveModelsBaselineAt).toBeTruthy()
    // Hidden ids land only in the cache (E5) and in the status of the route.
    expect(getLiveModelStatus(created.id).rejected.map(r => r.id)).toEqual(expect.arrayContaining(['gpt-reserve', 'codex-auto-review']))

    // gpt-6.2-sol is live-only and built on its family template (Codex wire, live context).
    const model = buildModel(provider, 'gpt-6.2-sol')
    const template = buildModel(provider, 'gpt-6.1-sol')
    expect(model.id).toBe('gpt-6.2-sol')
    expect(model.api).toBe(template.api)
    expect(model.contextWindow).toBe(500_000)
    expect(model.cost.input).toBeGreaterThan(0)
    expect(model.cost).toEqual(template.cost)
  })

  it('a second run enables nothing again; a deselected E1 model stays off', async () => {
    const created = addCodex(['gpt-6.1-sol'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(codexBody())), logger: silentLogger() })
    // The user deselects gpt-6.2-astra after the first run.
    patchStored(created.id, { enabledModels: ['gpt-6.1-sol', 'gpt-6.2-sol'] })

    const second = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(codexBody())), logger: silentLogger() })
    expect(second.ok).toBe(true)
    expect(second.baseline).toBe(false)
    expect(second.enabled).toEqual([])
    expect(stored(created.id).enabledModels).toEqual(['gpt-6.1-sol', 'gpt-6.2-sol'])

    // A later new model follows the normal rule (baseline set): appended.
    const third = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(codexWith({ slug: 'gpt-6.3-sol' }))), logger: silentLogger() })
    expect(third.enabled).toEqual(['gpt-6.3-sol'])
    expect(stored(created.id).enabledModels).toEqual(['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-sol'])
  })
})

// ── runner: strict baseline (D3) for Anthropic and OpenAI ──────────────────

describe('strict baseline (FINDINGS D3)', () => {
  it('anthropic-oauth: first run records the baseline and enables nothing, the next run appends', async () => {
    const created = addAnthropic(['claude-opus-5-5', 'claude-sonnet-5-5'])
    const first = await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(anthropicWith({ id: 'claude-opus-6', line: 'opus' }))),
      logger: silentLogger(),
    })
    expect(first.ok).toBe(true)
    expect(first.baseline).toBe(true)
    expect(first.enabled).toEqual([])
    let provider = stored(created.id)
    expect(provider.enabledModels).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5'])
    expect(provider.knownModels).toContain('claude-opus-6')
    expect(provider.liveModelsBaselineAt).toBeTruthy()

    const fetchImpl = fetchSequence(() => jsonResponse(anthropicWith({ id: 'claude-opus-6', line: 'opus' }, { id: 'claude-sonnet-6', line: 'sonnet' })))
    const second = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })
    expect(second.baseline).toBe(false)
    expect(second.enabled).toEqual(['claude-sonnet-6'])
    provider = stored(created.id)
    expect(provider.enabledModels).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-6'])
    // OAuth wire: Bearer + oauth beta, never x-api-key.
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toMatch(/\/v1\/models\?limit=1000$/)
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer anthropic-access')
    expect(headers['anthropic-beta']).toContain('oauth-2025-04-20')
    expect(headers['x-api-key']).toBeUndefined()
    // Live-only model on the newest sibling of its line, price of the template (E4).
    const model = buildModel(provider, 'claude-sonnet-6')
    expect(model.cost).toEqual(buildModel(provider, 'claude-sonnet-5-5').cost)
    expect(model.cost.input).toBeGreaterThan(0)
  })

  it('openai: strict baseline, filtered ids only in the cache, an id without template only becomes known', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const first = await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS, 'gpt-6.2-sol'))),
      logger: silentLogger(),
    })
    expect(first.ok).toBe(true)
    expect(first.baseline).toBe(true)
    expect(first.enabled).toEqual([])
    let provider = stored(created.id)
    expect(provider.enabledModels).toEqual(['gpt-5.5'])
    expect(provider.knownModels).toContain('gpt-6.2-sol')
    // Filtered ids never become known unless the catalog already had them (E5).
    const catalogIds = getAvailableModels('openai').map(m => m.id)
    for (const id of ['text-embedding-3-large', 'tts-1', 'whisper-1', 'dall-e-3', 'chatgpt-4o-latest', 'gpt-4o-2024-08-06']) {
      expect(provider.knownModels?.includes(id)).toBe(catalogIds.includes(id))
    }
    expect(getLiveModelStatus(created.id).rejected.map(r => r.id)).toEqual(expect.arrayContaining(['text-embedding-3-large', 'gpt-4o-2024-08-06']))

    const second = await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS, 'gpt-6.2-sol', 'gpt-7-sol', 'zeta-chat-1'))),
      logger: silentLogger(),
    })
    expect(second.newlyKnown).toEqual(['gpt-7-sol', 'zeta-chat-1'])
    // E2: zeta-chat-1 has no family template → known, never enabled.
    expect(second.enabled).toEqual(['gpt-7-sol'])
    provider = stored(created.id)
    expect(provider.enabledModels).toEqual(['gpt-5.5', 'gpt-7-sol'])
    expect(provider.knownModels).toContain('zeta-chat-1')
    // E4: price of the family template, never 0 (also in the Add Model list).
    const model = buildModel(provider, 'gpt-7-sol')
    expect(model.cost.input).toBeGreaterThan(0)
    const listed = listCatalogWithLiveModels(provider).find(m => m.id === 'gpt-7-sol')
    expect(listed?.cost?.input).toBeGreaterThan(0)
  })
})

// ── migration via the first live run, failures, hand entries ──────────────

describe('first run, failures and hand entries', () => {
  it('a failed first run leaves liveModelsBaselineAt unset and providers.json untouched', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const before = stored(created.id)
    const logger = silentLogger()
    const failed = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse({ error: 'boom' }, 500)), logger })
    expect(failed.ok).toBe(false)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    const after = stored(created.id)
    expect(after.liveModelsBaselineAt).toBeUndefined()
    expect(after.enabledModels).toEqual(before.enabledModels)
    expect(after.knownModels).toEqual(before.knownModels)
    expect(getLiveModelEntry(created.id)).toBeUndefined()

    // The next successful run is the migration: strict baseline.
    const ok = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(anthropicBody())), logger: silentLogger() })
    expect(ok.baseline).toBe(true)
    expect(stored(created.id).enabledModels).toEqual(['claude-sonnet-5-5'])
  })

  it('a failed first Codex run does not use up E1', async () => {
    const created = addCodex(['gpt-6.1-sol'])
    const failed = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse({}, 502)), logger: silentLogger() })
    expect(failed.ok).toBe(false)
    expect(stored(created.id).liveModelsBaselineAt).toBeUndefined()
    expect(stored(created.id).enabledModels).toEqual(['gpt-6.1-sol'])
    const ok = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(codexBody())), logger: silentLogger() })
    expect(ok.enabled).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
  })

  it('429 with retry-after keeps the old list and blocks further attempts until then', async () => {
    const created = addOpenAI(['gpt-5.5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    const cacheBefore = getLiveModelEntry(created.id)
    const providerBefore = stored(created.id)

    const fetchImpl = fetchSequence(() => jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '120' }))
    const limited = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })
    expect(limited.ok).toBe(false)
    expect(limited.retryAfterMs).toBe(120_000)
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toEqual(cacheBefore?.models.map(m => m.id))
    expect(stored(created.id).knownModels).toEqual(providerBefore.knownModels)
    expect(stored(created.id).enabledModels).toEqual(providerBefore.enabledModels)

    // Nobody asks again before the provider allows it.
    const again = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })
    expect(again.ok).toBe(false)
    expect(again.error).toMatch(/rate limited, next attempt after/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('hand entries claude-haiku-5-5 / claude-fable-5-2 stay untouched; the live data never changes how they build', async () => {
    // pi-ai 1.5.2 lists both ids in its anthropic catalog, so they build from
    // the catalog (long-standing precedence); without a catalog entry the
    // hand entry wins (generic path). Either way the live path is not used.
    const hand = [
      { id: 'claude-haiku-5-5', name: 'Haiku 5.5 (hand)', contextWindow: 400_000, cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875 }, compat: { forceAdaptiveThinking: true } },
      { id: 'claude-fable-5-2', name: 'Fable 5.2 (hand)', contextWindow: 300_000, cost: { input: 20, output: 100, cacheRead: 2, cacheWrite: 25 }, thinkingLevelMap: { off: null, minimal: null } },
    ] as unknown as ProviderConfig['models']
    const created = addAnthropic(['claude-fable-5-2', 'claude-haiku-5-5'], { models: hand })
    const before = structuredClone(stored(created.id).models)
    const builtBefore = ['claude-haiku-5-5', 'claude-fable-5-2'].map(id => buildModel(stored(created.id), id))

    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(anthropicBody())), logger: silentLogger() })
    expect(result.ok).toBe(true)
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toEqual(expect.arrayContaining(['claude-haiku-5-5', 'claude-fable-5-2']))
    const provider = stored(created.id)
    expect(provider.models).toEqual(before)
    expect(provider.enabledModels).toEqual(['claude-fable-5-2', 'claude-haiku-5-5'])
    const builtAfter = ['claude-haiku-5-5', 'claude-fable-5-2'].map(id => buildModel(provider, id))
    expect(builtAfter).toEqual(builtBefore)
  })

  it('a hand entry for an id outside the catalog wins over the live data', async () => {
    const hand = [{ id: 'claude-opus-6', name: 'Opus 6 (hand)', contextWindow: 333_000, cost: { input: 9, output: 45, cacheRead: 0.9, cacheWrite: 11.25 } }] as unknown as ProviderConfig['models']
    const created = addAnthropic(['claude-sonnet-5-5'], { models: hand })
    await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(anthropicWith({ id: 'claude-opus-6', line: 'opus' }))),
      logger: silentLogger(),
    })
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toContain('claude-opus-6')
    const provider = stored(created.id)
    expect(provider.models).toEqual(hand)
    const model = buildModel(provider, 'claude-opus-6')
    expect(model.name).toBe('Opus 6 (hand)')
    expect(model.contextWindow).toBe(333_000)
    expect(model.cost.input).toBe(9)
  })

  it('P2: a failed providers.json write restores the previous cache entry', async () => {
    const created = addOpenAI(['gpt-5.5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    const cacheBefore = getLiveModelEntry(created.id)
    const providerBefore = stored(created.id)

    saveControl.fail = true
    const logger = silentLogger()
    const failed = await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS, 'gpt-7-sol'))),
      logger,
    })
    saveControl.fail = false
    expect(failed.ok).toBe(false)
    // P0-1: the foreign message ("disk full (test)") never leaves the runner.
    expect(failed.errorCode).toBe('write_failed')
    expect(failed.error).not.toMatch(/disk full/)
    resetLiveModelCache()
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toEqual(cacheBefore?.models.map(m => m.id))
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).not.toContain('gpt-7-sol')
    expect(stored(created.id).knownModels).toEqual(providerBefore.knownModels)
    expect(stored(created.id).enabledModels).toEqual(['gpt-5.5'])
  })

  it('a type change deletes the baseline: the new type records a fresh one', async () => {
    const created = addOpenAI(['gpt-5.5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    expect(stored(created.id).liveModelsBaselineAt).toBeTruthy()
    updateProvider(created.id, { providerType: 'anthropic', apiKey: 'sk-ant-test' })
    expect(stored(created.id).liveModelsBaselineAt).toBeUndefined()
  })
})

// ── review fixes (REVIEW.md P0-1, P1-1, P1-2, P1-3) ─────────────────────────

const FAKE_SECRET = 'Bearer sk-ant-oat01-FAKE-review-p0-token-0123456789'

/** Everything a failed run may expose: log lines, result, cache file, status API. */
function exposedText(providerId: string, logger: ReturnType<typeof silentLogger>, result: unknown): string {
  const cacheFile = path.join(tmpDir, 'config', 'live-models.json')
  const cache = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf-8') : ''
  return [
    JSON.stringify(logger.warn.mock.calls), JSON.stringify(logger.log.mock.calls),
    JSON.stringify(result), cache, JSON.stringify(getLiveModelStatus(providerId)),
  ].join('\n')
}

describe('P0-1: foreign error texts never leave the adapter / runner boundary', () => {
  it('a fetch error carrying a token maps to network_error with the bare host only', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const fetchImpl = vi.fn(async () => { throw new TypeError(`fetch failed: ${FAKE_SECRET} https://api.anthropic.com/v1/models?key=sk-query-secret`) })
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl, logger })
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('network_error')
    expect(result.error).toBe('network_error from api.anthropic.com')
    const text = exposedText(created.id, logger, result)
    expect(text).not.toContain('sk-ant-oat01-FAKE')
    expect(text).not.toContain('sk-query-secret')
    expect(text).not.toContain('/v1/models')
    expect(stored(created.id).liveModelsBaselineAt).toBeUndefined()
  })

  it('an abort / timeout maps to timeout', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const err = new DOMException(`timed out ${FAKE_SECRET}`, 'TimeoutError')
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: vi.fn(async () => { throw err }), logger })
    expect(result.errorCode).toBe('timeout')
    expect(exposedText(created.id, logger, result)).not.toContain('sk-ant-oat01-FAKE')
  })

  it('a Response.json() failure carrying a token maps to invalid_json', async () => {
    const created = addCodex(['gpt-6.1-sol'])
    const res = jsonResponse({})
    vi.spyOn(res, 'json').mockRejectedValue(new SyntaxError(`Unexpected token in JSON at position 0: ${FAKE_SECRET}`))
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: vi.fn(async () => res), logger })
    expect(result.errorCode).toBe('invalid_json')
    expect(result.error).toMatch(/^invalid_json from [a-z0-9.-]+$/)
    expect(exposedText(created.id, logger, result)).not.toContain('sk-ant-oat01-FAKE')
  })

  it('an HTTP error keeps only status and host, never path or query', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse({ error: FAKE_SECRET }, 401)), logger })
    expect(result.errorCode).toBe('http_401')
    expect(result.error).toBe('HTTP 401 from api.openai.com')
    expect(exposedText(created.id, logger, result)).not.toContain('sk-ant-oat01-FAKE')
  })

  it('a file-system error carrying a token maps to write_failed', async () => {
    const created = addOpenAI(['gpt-5.5'])
    saveControl.fail = true
    saveControl.message = `EACCES: open ${FAKE_SECRET}`
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger })
    saveControl.fail = false
    expect(result.errorCode).toBe('write_failed')
    expect(exposedText(created.id, logger, result)).not.toContain('sk-ant-oat01-FAKE')
    expect(exposedText(created.id, logger, result)).not.toContain('EACCES')
  })
})

describe('P1-1: providers.json is replaced atomically', () => {
  const providersFile = () => path.join(tmpDir, 'config', 'providers.json')

  it('a failing providers.json write leaves cache and providers.json both on the old state, no temp file', async () => {
    const created = addOpenAI(['gpt-5.5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    const cacheBefore = structuredClone(getLiveModelEntry(created.id))
    const bytesBefore = fs.readFileSync(providersFile(), 'utf-8')

    // The real file-system write fails at the rename onto providers.json.
    const realRename = fs.renameSync.bind(fs)
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === providersFile()) throw new Error(`ENOSPC: no space left ${FAKE_SECRET}`)
      return realRename(from, to)
    }) as typeof fs.renameSync)
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS, 'gpt-7-sol'))),
      logger,
    })
    rename.mockRestore()

    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('write_failed')
    expect(fs.readFileSync(providersFile(), 'utf-8')).toBe(bytesBefore)
    resetLiveModelCache()
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toEqual(cacheBefore?.models.map(m => m.id))
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).not.toContain('gpt-7-sol')
    expect(fs.readdirSync(path.join(tmpDir, 'config')).filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(exposedText(created.id, logger, result)).not.toContain('sk-ant-oat01-FAKE')
  })

  it('saveProviders keeps the mode of the existing file and replaces it by rename', () => {
    addOpenAI(['gpt-5.5'])
    fs.chmodSync(providersFile(), 0o640)
    const inodeBefore = fs.statSync(providersFile()).ino
    saveProviders(loadProviders())
    expect(fs.statSync(providersFile()).mode & 0o777).toBe(0o640)
    expect(fs.statSync(providersFile()).ino).not.toBe(inodeBefore)
    fs.chmodSync(providersFile(), 0o600)
    saveProviders(loadProviders())
    expect(fs.statSync(providersFile()).mode & 0o777).toBe(0o600)
    expect(loadProviders().providers).toHaveLength(1)
  })
})

describe('P1-2: an incomplete Anthropic paging is a failure', () => {
  function page(ids: string[], hasMore: boolean, lastId?: string): AnthropicBody {
    const body = anthropicBody()
    return { data: body.data.filter(m => ids.includes(String(m.id))), has_more: hasMore, ...(lastId && { last_id: lastId }) }
  }

  async function expectNothingWritten(created: ProviderConfig, before: ProviderConfig, result: Awaited<ReturnType<typeof refreshProviderLiveModels>>) {
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('paging_error')
    expect(getLiveModelEntry(created.id)).toBeUndefined()
    const after = stored(created.id)
    expect(after.liveModelsBaselineAt).toBeUndefined()
    expect(after.knownModels).toEqual(before.knownModels)
    expect(after.enabledModels).toEqual(before.enabledModels)
  }

  it('has_more without a cursor fails: no cache, no baseline, no activation', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const before = stored(created.id)
    const result = await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(page(['claude-sonnet-5-5'], true))),
      logger: silentLogger(),
    })
    await expectNothingWritten(created, before, result)
  })

  it('has_more with a cursor that does not advance fails', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const before = stored(created.id)
    const fetchImpl = fetchSequence(
      () => jsonResponse(page(['claude-sonnet-5-5'], true, 'cursor-a')),
      () => jsonResponse(page(['claude-sonnet-5-5'], true, 'cursor-a')),
    )
    const result = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })
    await expectNothingWritten(created, before, result)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('MAX_PAGES pages that still report has_more fail', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const before = stored(created.id)
    let n = 0
    const fetchImpl = vi.fn(async () => jsonResponse(page(['claude-sonnet-5-5'], true, `cursor-${n++}`)))
    const result = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })
    await expectNothingWritten(created, before, result)
    expect(fetchImpl).toHaveBeenCalledTimes(5)
  })

  it('a complete multi-page answer (has_more false on the last page) still succeeds', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const all = anthropicBody().data.map(m => String(m.id))
    const fetchImpl = fetchSequence(
      () => jsonResponse(page(all.slice(0, 5), true, all[4])),
      () => jsonResponse(page(all.slice(5), false, all[all.length - 1])),
    )
    const result = await refreshProviderLiveModels(created.id, { fetchImpl, logger: silentLogger() })
    expect(result.ok).toBe(true)
    // Same accepted list as the one-page answer (snapshots of a listed alias are filtered either way).
    const single = addOAuthProvider({
      name: 'Claude one page', providerType: 'anthropic-oauth', enabledModels: ['claude-sonnet-5-5'],
      oauthCredentials: { access: 'anthropic-access-2', refresh: 'anthropic-refresh-2', expires: FUTURE() },
    })
    await refreshProviderLiveModels(single.id, { fetchImpl: fetchSequence(() => jsonResponse(anthropicBody())), logger: silentLogger() })
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id).sort()).toEqual(getLiveModelEntry(single.id)?.models.map(m => m.id).sort())
    expect(getLiveModelEntry(created.id)?.models.length).toBeGreaterThan(10)
    expect(String(fetchImpl.mock.calls[1][0])).toContain(`after_id=${encodeURIComponent(all[4])}`)
  })
})

describe('P1-3: live-derived models (not in the catalog): override table and hand entry win', () => {
  const saved = PROVIDER_TYPE_MODEL_OVERRIDES['anthropic-oauth']
  afterEach(() => {
    if (saved === undefined) delete PROVIDER_TYPE_MODEL_OVERRIDES['anthropic-oauth']
    else PROVIDER_TYPE_MODEL_OVERRIDES['anthropic-oauth'] = saved
  })

  it('an override-table entry for a live-only id wins over the live data; a hand entry wins over both', async () => {
    PROVIDER_TYPE_MODEL_OVERRIDES['anthropic-oauth'] = [
      ...(saved ?? []),
      { id: 'claude-opus-6', name: 'Opus 6 (override)', contextWindow: 222_000, maxTokens: 32_000, reasoning: true, cost: { input: 7, output: 35, cacheRead: 0.7, cacheWrite: 8.75 } },
    ]
    const created = addAnthropic(['claude-sonnet-5-5'])
    await refreshProviderLiveModels(created.id, {
      fetchImpl: fetchSequence(() => jsonResponse(anthropicWith({ id: 'claude-opus-6', line: 'opus' }))),
      logger: silentLogger(),
    })
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toContain('claude-opus-6')
    const fromOverride = buildModel(stored(created.id), 'claude-opus-6')
    expect(fromOverride.name).toBe('Opus 6 (override)')
    expect(fromOverride.contextWindow).toBe(222_000)
    expect(fromOverride.maxTokens).toBe(32_000)
    expect(fromOverride.cost.input).toBe(7)

    patchStored(created.id, { models: [{ id: 'claude-opus-6', name: 'Opus 6 (hand)', contextWindow: 111_000, maxTokens: 16_000, reasoning: true, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }] as unknown as ProviderConfig['models'] })
    const fromHand = buildModel(stored(created.id), 'claude-opus-6')
    expect(fromHand.name).toBe('Opus 6 (hand)')
    expect(fromHand.contextWindow).toBe(111_000)
    expect(fromHand.maxTokens).toBe(16_000)
    expect(fromHand.cost.input).toBe(3)
  })
})

// ── follow-up review P0-N1: upstream values never leave as free text ───────

describe('P0-N1: upstream values in a valid answer are never passed on', () => {
  // A formally valid answer whose fields echo a credential.
  const LEAK = 'Bearer sk-ant-oat01-FAKE-LEAK-0123456789'
  // Matches the id pattern itself, so only the credential check drops it.
  const LEAK_ID = 'sk-ant-oat01-FAKE-LEAK'
  const providersFile = () => path.join(tmpDir, 'config', 'providers.json')

  function leakText(providerId: string, logger: ReturnType<typeof silentLogger>, result: unknown, models: unknown): string {
    return [exposedText(providerId, logger, result), fs.readFileSync(providersFile(), 'utf-8'), JSON.stringify(models)].join('\n')
  }

  it('Codex: secret in slug, visibility, minimal_client_version and display_name', async () => {
    const created = addCodex(['gpt-6.1-sol'])
    const body = codexWith({ slug: 'gpt-7-sol' }, { slug: 'gpt-7-terra' }, { slug: 'gpt-7-luna' }, { slug: LEAK }, { slug: LEAK_ID }, { slug: 'gpt-7-astra' })
    const bySlug = (slug: string) => body.models.find(m => m.slug === slug)!
    bySlug('gpt-7-sol').visibility = LEAK
    bySlug('gpt-7-terra').minimal_client_version = LEAK
    bySlug('gpt-7-luna').display_name = LEAK
    bySlug('gpt-7-astra').default_reasoning_level = LEAK
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(body)), logger })

    expect(result.ok).toBe(true)
    const rejected = Object.fromEntries((result.rejected ?? []).map(r => [r.id, r.reason]))
    expect(rejected['gpt-7-sol']).toBe('visibility_not_list')
    expect(rejected['gpt-7-terra']).toBe('client_version_invalid')
    expect(result.listed).toContain('gpt-7-luna')
    expect(getLiveModelEntry(created.id)?.models.find(m => m.id === 'gpt-7-luna')?.name).toBe('gpt-7-luna')
    expect(result.warnings).toContain('2 ids with unsafe format dropped')
    for (const r of result.rejected ?? []) expect(r.reason).toMatch(/^[a-z][a-z_-]*$/)
    const models = listCatalogWithLiveModels(stored(created.id))
    const text = leakText(created.id, logger, result, models)
    expect(text).not.toContain('sk-ant-oat01-FAKE')
    expect(text).not.toContain('Bearer')
  })

  it('Codex: a too-new client version is only shown in its plain numeric form', () => {
    const adapter = getLiveModelAdapter('openai-codex')!
    const result = adapter.filter(parseCodexModelsResponse(codexWith({ slug: 'gpt-7-sol', minimal_client_version: '0.180.0' })), { knownIds: new Set(), catalogIds: new Set() })
    expect(result.warnings[0]).toContain('gpt-7-sol (needs 0.180.0)')
    expect(result.warnings[0]).not.toContain('have')
  })

  it('Anthropic: secret in id, display_name and line', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    const body = anthropicWith({ id: 'claude-opus-6', line: LEAK }, { id: LEAK, line: 'opus' }, { id: LEAK_ID, line: 'opus' }, { id: 'claude-haiku-6', line: 'haiku' })
    body.data.find(m => m.id === 'claude-haiku-6')!.display_name = LEAK
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(body)), logger })

    expect(result.ok).toBe(true)
    expect(result.listed).toEqual(expect.arrayContaining(['claude-opus-6', 'claude-haiku-6']))
    expect(result.warnings).toContain('2 ids with unsafe format dropped')
    const entry = getLiveModelEntry(created.id)
    expect(entry?.models.find(m => m.id === 'claude-haiku-6')?.name).toBe('claude-haiku-6')
    expect(entry?.models.find(m => m.id === 'claude-opus-6')?.family).toBe('opus')
    const models = listCatalogWithLiveModels(stored(created.id))
    const text = leakText(created.id, logger, result, models)
    expect(text).not.toContain('sk-ant-oat01-FAKE')
    expect(text).not.toContain('Bearer')
  })

  it('OpenAI: an unsafe id is dropped and counted, never listed or rejected', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS, LEAK, `text-${LEAK_ID}`))), logger })
    expect(result.ok).toBe(true)
    expect(result.warnings).toContain('2 ids with unsafe format dropped')
    expect(leakText(created.id, logger, result, [])).not.toContain('sk-ant-oat01-FAKE')
  })

  it('a cache written before the fix: status only passes safe ids and fixed codes', async () => {
    const created = addOpenAI(['gpt-5.5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    const cacheFile = path.join(tmpDir, 'config', 'live-models.json')
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'))
    raw[created.id].rejected = [{ id: 'gpt-x', reason: `hidden (visibility ${LEAK})` }, { id: LEAK, reason: 'non_chat' }]
    fs.writeFileSync(cacheFile, JSON.stringify(raw))
    resetLiveModelCache()
    expect(getLiveModelStatus(created.id).rejected).toEqual([{ id: 'gpt-x', reason: 'rejected' }])
  })

  it('third review 5.1: a stored warning with free text is replaced by warning_redacted', async () => {
    const created = addOpenAI(['gpt-5.5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    const cacheFile = path.join(tmpDir, 'config', 'live-models.json')
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'))
    raw[created.id].warnings = [
      `Codex client 0.99.0 is too old for gpt-7-sol (needs 9.0 ${LEAK})`,
      `needs ${LEAK_ID}`,
      'Codex client 0.99.0 is too old for gpt-7-sol (needs 0.180.0); raise CODEX_CLIENT_VERSION after checking the wire',
      '2 ids with unsafe format dropped',
    ]
    fs.writeFileSync(cacheFile, JSON.stringify(raw))
    resetLiveModelCache()
    const status = getLiveModelStatus(created.id)
    expect(status.warnings).toEqual([
      'warning_redacted', 'warning_redacted',
      'Codex client 0.99.0 is too old for gpt-7-sol (needs 0.180.0); raise CODEX_CLIENT_VERSION after checking the wire',
      '2 ids with unsafe format dropped',
    ])
    expect(JSON.stringify(status)).not.toContain('sk-ant-oat01-FAKE')
    expect(JSON.stringify(status)).not.toContain('Bearer')
  })

  it('5.5: every real warning template passes the read path unchanged', () => {
    const real = [
      codexClientTooOldWarning(CODEX_CLIENT_VERSION, [{ id: 'gpt-7-sol', needs: '0.180.0' }, { id: 'gpt-7-luna' }, { id: 'gpt-7.1-astra', needs: '1.2.3.4' }]),
      codexClientTooOldWarning('0.99.0', [{ id: 'gpt-7-sol' }]),
      unsafeIdsWarning(2),
      partialAnswerWarning(3, 10),
    ]
    expect(real[0]).toContain(';')
    for (const w of real) expect(sanitizeWarning(w)).toBe(w)
  })

  it('5.5: the reviewer example and any free text become warning_redacted', () => {
    for (const w of [
      'Codex client 0.99.0 is too old for gpt-7-sol (needs 9.0 privateAccessCode123)',
      'Codex client 0.99.0 is too old for gpt-7-sol (needs 9.0)',
      'Codex client 0.99.0 is too old for gpt-7-sol (needs 9.0 x); raise CODEX_CLIENT_VERSION after checking the wire',
      `Codex client 0.99.0 is too old for ${LEAK_ID}; raise CODEX_CLIENT_VERSION after checking the wire`,
      'Codex client abc is too old for gpt-7-sol; raise CODEX_CLIENT_VERSION after checking the wire',
      'Codex client 0.99.0 is too old for ; raise CODEX_CLIENT_VERSION after checking the wire',
      'x ids with unsafe format dropped', '2 ids with unsafe format dropped privateAccessCode123',
      'only 1 of 2 previously listed models in the answer',
      'hello world', 'privateAccessCode123', '', 42, null,
      unsafeIdsWarning(2) + ' '.repeat(3000),
    ]) expect(sanitizeWarning(w)).toBe('warning_redacted')
  })

  it('5.5 E3 end to end: a Codex client warning stays readable in getLiveModelStatus', async () => {
    const created = addCodex(['gpt-5.5'])
    const body = codexWith({ slug: 'gpt-7-sol', minimal_client_version: '99.0.0' }, { slug: 'gpt-7-luna', minimal_client_version: '98.1' })
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(body)), logger: silentLogger() })
    const expected = `Codex client ${CODEX_CLIENT_VERSION} is too old for gpt-7-luna (needs 98.1), gpt-7-sol (needs 99.0.0); raise CODEX_CLIENT_VERSION after checking the wire`
    expect(result.warnings, JSON.stringify(result.warnings)).toContain(expected)
    resetLiveModelCache()
    const status = getLiveModelStatus(created.id)
    expect(status.warnings).toContain(expected)
    expect(status.warnings).not.toContain('warning_redacted')
  })

  it('third review 5.2: plain words in ids are no secret, credential shapes still are', () => {
    for (const id of ['claude-sonnet-token-2027', 'kimi-token-1', 'gpt-7-token', 'o5-secret-agent', 'gpt-apikey-1', 'password-model']) {
      expect(isSafeModelId(id), id).toBe(true)
    }
    for (const id of [LEAK_ID, 'bearer-x', 'sk-proj-abc', 'x-oat01-y', 'eyJhbGciOiJIUzI1', 'ghp_abc', 'xoxb-1', 'AKIA' + 'ABCDEFGHIJKLMNOP', 'a'.repeat(32)]) {
      expect(isSafeModelId(id), id).toBe(false)
    }
  })

  it('third review 5.3: every id unsafe -> no_usable_model with the count in result and log', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const logger = silentLogger()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(LEAK, LEAK_ID))), logger })
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('no_usable_model')
    expect(result.error).toContain('2 ids with unsafe format dropped')
    const logged = logger.warn.mock.calls.map(c => String(c[0])).join('\n')
    expect(logged).toContain('2 ids with unsafe format dropped')
    expect(leakText(created.id, logger, result, [])).not.toContain('sk-ant-oat01-FAKE')
    expect(leakText(created.id, logger, result, [])).not.toContain('Bearer')
  })
})

// ── follow-up review P1-N1: durability and the crash between both files ────

describe('P1-N1: directory fsync after the rename', () => {
  const LEAK_DETAIL = '/secret/path-detail'
  const configDir = () => path.join(tmpDir, 'config')

  function traceFs() {
    const order: string[] = []
    const dirFds = new Set<number>()
    let dirOpens = 0
    const realOpen = fs.openSync.bind(fs)
    const realClose = fs.closeSync.bind(fs)
    // fd numbers are reused after close: track the open directory fds only.
    vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
      dirFds.delete(fd)
      return realClose(fd)
    }) as typeof fs.closeSync)
    const realFsync = fs.fsyncSync.bind(fs)
    const realRename = fs.renameSync.bind(fs)
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const fd = realOpen(p, flags ?? 'r', mode)
      if (String(p) === configDir()) {
        dirFds.add(fd)
        dirOpens++
      }
      return fd
    }) as typeof fs.openSync)
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      order.push(`rename:${path.basename(String(to))}`)
      return realRename(from, to)
    }) as typeof fs.renameSync)
    const fsync = vi.spyOn(fs, 'fsyncSync').mockImplementation(((fd: number) => {
      order.push(dirFds.has(fd) ? 'fsync:dir' : 'fsync:file')
      return realFsync(fd)
    }) as typeof fs.fsyncSync)
    return { order, dirFds, fsync, realFsync, opens: () => dirOpens }
  }

  afterEach(() => vi.restoreAllMocks())

  it('providers.json and the live model cache: file fsync, rename, directory fsync', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const trace = traceFs()
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    expect(result.ok).toBe(true)
    expect(trace.order).toEqual([
      'fsync:file', 'rename:live-models.json', 'fsync:dir',
      'fsync:file', 'rename:providers.json', 'fsync:dir',
    ])
  })

  it('a directory fsync the platform does not support is swallowed; both saves succeed', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const trace = traceFs()
    trace.fsync.mockImplementation(((fd: number) => {
      if (trace.dirFds.has(fd)) throw Object.assign(new Error('EINVAL: invalid argument, fsync'), { code: 'EINVAL' })
      return trace.realFsync(fd)
    }) as typeof fs.fsyncSync)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
    expect(result.ok).toBe(true)
    expect(trace.opens()).toBe(2)
    expect(trace.dirFds.size).toBe(0)
    expect(warn.mock.calls.join('\n')).not.toContain('Directory fsync')
    vi.restoreAllMocks()
    resetLiveModelCache()
    expect(getLiveModelEntry(created.id)?.models.map(m => m.id)).toContain('gpt-5.5')
    expect(stored(created.id).liveModelsBaselineAt).toBeTruthy()
  })

  for (const code of ['EIO', 'ENOSPC']) {
    it(`third review 5.4: ${code} on the directory fsync is logged with its code; the save stays consistent`, async () => {
      const created = addOpenAI(['gpt-5.5'])
      const trace = traceFs()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      trace.fsync.mockImplementation(((fd: number) => {
        if (trace.dirFds.has(fd)) throw Object.assign(new Error(`${code}: failure, fsync ${LEAK_DETAIL}`), { code })
        return trace.realFsync(fd)
      }) as typeof fs.fsyncSync)
      const result = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(openaiBody(...OPENAI_IDS))), logger: silentLogger() })
      expect(result.ok).toBe(true)
      expect(trace.opens()).toBe(2)
      expect(trace.dirFds.size).toBe(0)
      const warned = warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('Directory fsync'))
      expect(warned).toHaveLength(2)
      for (const m of warned) {
        expect(m).toContain(`(${code})`)
        expect(m).not.toContain(LEAK_DETAIL)
      }
      vi.restoreAllMocks()
      resetLiveModelCache()
      const ids = getLiveModelEntry(created.id)?.models.map(m => m.id) ?? []
      // Cache and providers.json agree: every cached model is listed and known.
      expect(ids).toContain('gpt-5.5')
      for (const id of ids) expect(result.listed).toContain(id)
      expect(stored(created.id).liveModelsBaselineAt).toBeTruthy()
      expect(stored(created.id).knownModels).toEqual(expect.arrayContaining(ids))
      expect(fs.readdirSync(configDir()).filter(f => f.includes('tmp'))).toEqual([])
    })
  }
})

/**
 * Main's decision (follow-up review P1-N1): no joint two-file commit. A crash
 * after the cache write and before the providers.json write leaves "cache
 * new, providers.json old". Simulated by putting providers.json back to its
 * bytes before the run and keeping the new cache; the next successful run
 * with the same answer must end in exactly the state of the run without the
 * crash.
 */
describe('P1-N1: "cache new, providers.json old" heals on the next run', () => {
  const providersFile = () => path.join(tmpDir, 'config', 'providers.json')
  const T1 = new Date('2026-11-20T10:00:00.000Z')
  const T2 = new Date('2026-11-20T16:00:00.000Z')

  type Snapshot = { known?: string[], enabled?: string[], baselineAt?: string, cache: string }
  function snapshot(id: string): Snapshot {
    const p = stored(id)
    resetLiveModelCache()
    return { known: p.knownModels, enabled: p.enabledModels, baselineAt: p.liveModelsBaselineAt, cache: JSON.stringify(getLiveModelEntry(id)) }
  }

  async function crashAndRecover(id: string, answer: () => Response, now: Date) {
    const before = fs.readFileSync(providersFile(), 'utf-8')
    const reference = await refreshProviderLiveModels(id, { fetchImpl: fetchSequence(answer), logger: silentLogger(), now })
    const expected = snapshot(id)
    // Crash: the cache write landed, the providers.json write did not.
    fs.writeFileSync(providersFile(), before)
    const recovered = await refreshProviderLiveModels(id, { fetchImpl: fetchSequence(answer), logger: silentLogger(), now })
    const actual = snapshot(id)
    for (const list of [actual.known ?? [], actual.enabled ?? []]) expect(new Set(list).size).toBe(list.length)
    return { reference, recovered, expected, actual }
  }

  it('Codex, crash in the first run (no liveModelsBaselineAt): E1 happens exactly once', async () => {
    const created = addCodex(['gpt-6.1-sol'])
    const { reference, recovered, expected, actual } = await crashAndRecover(created.id, () => jsonResponse(codexBody()), T1)
    expect(reference.baseline).toBe(true)
    expect(reference.enabled.length).toBeGreaterThan(0)
    expect(actual).toEqual(expected)
    expect(recovered).toMatchObject({ ok: true, baseline: true, newlyKnown: reference.newlyKnown, enabled: reference.enabled })
    // A third run (no crash) enables nothing: E1 is used up once.
    const third = await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(codexBody())), logger: silentLogger(), now: T2 })
    expect(third).toMatchObject({ ok: true, baseline: false, newlyKnown: [], enabled: [] })
    expect(stored(created.id).enabledModels).toEqual(expected.enabled)
  })

  it('Codex with baseline: a deselected model stays off, a new model is enabled once', async () => {
    const created = addCodex(['gpt-6.1-sol'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(codexBody())), logger: silentLogger(), now: T1 })
    expect(stored(created.id).enabledModels).toContain('gpt-6.2-sol')
    patchStored(created.id, { enabledModels: stored(created.id).enabledModels!.filter(id => id !== 'gpt-6.2-sol') })

    const { reference, recovered, expected, actual } = await crashAndRecover(created.id, () => jsonResponse(codexWith({ slug: 'gpt-7-sol' })), T2)
    expect(reference).toMatchObject({ ok: true, baseline: false, newlyKnown: ['gpt-7-sol'], enabled: ['gpt-7-sol'] })
    expect(actual).toEqual(expected)
    expect(recovered).toMatchObject({ ok: true, baseline: false, newlyKnown: ['gpt-7-sol'], enabled: ['gpt-7-sol'] })
    expect(actual.enabled).not.toContain('gpt-6.2-sol')
    expect(actual.enabled?.filter(id => id === 'gpt-7-sol')).toHaveLength(1)
  })

  it('Anthropic with baseline and a model gone from the list: same final state', async () => {
    const created = addAnthropic(['claude-sonnet-5-5'])
    await refreshProviderLiveModels(created.id, { fetchImpl: fetchSequence(() => jsonResponse(anthropicBody())), logger: silentLogger(), now: T1 })
    patchStored(created.id, { enabledModels: ['claude-sonnet-5-5'] })
    const next = () => {
      const body = anthropicWith({ id: 'claude-opus-6', line: 'opus' })
      body.data = body.data.filter(m => m.id !== 'claude-opus-4-6')
      return jsonResponse(body)
    }
    const { reference, recovered, expected, actual } = await crashAndRecover(created.id, next, T2)
    expect(reference).toMatchObject({ ok: true, newlyKnown: ['claude-opus-6'], missing: ['claude-opus-4-6'] })
    expect(actual).toEqual(expected)
    expect(recovered).toMatchObject({ ok: true, newlyKnown: ['claude-opus-6'], enabled: reference.enabled })
    // Only difference: the "no longer listed" note was already recorded in
    // the cache by the crashed run, so the recovery run does not repeat it.
    expect(recovered.missing).toEqual([])
    expect(actual.enabled).toEqual(expect.arrayContaining(['claude-sonnet-5-5']))
  })

  it('OpenAI, crash in the first run: baseline recorded once, nothing enabled', async () => {
    const created = addOpenAI(['gpt-5.5'])
    const { reference, recovered, expected, actual } = await crashAndRecover(created.id, () => jsonResponse(openaiBody(...OPENAI_IDS)), T1)
    expect(reference).toMatchObject({ ok: true, baseline: true, enabled: [] })
    expect(actual).toEqual(expected)
    expect(recovered).toMatchObject({ ok: true, baseline: true, newlyKnown: reference.newlyKnown, enabled: [] })
    expect(actual.enabled).toEqual(['gpt-5.5'])
  })
})
