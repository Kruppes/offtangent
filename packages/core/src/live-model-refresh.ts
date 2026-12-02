/**
 * Refresh of the live model list for providers whose preset sets `liveModels`
 * (Kimi Code plan, Claude subscription, ChatGPT Codex subscription, OpenAI
 * API key). The provider-specific part (request, parsing, filter, metadata)
 * lives in the adapter registry (`live-model-adapters.ts`); this runner owns
 * the token, the cache, providers.json and the baseline rule (FINDINGS D3).
 *
 * Shape follows the Ollama tag warm-up: one run after the server listens, an
 * `unref`ed interval, a fire-and-forget run when a provider is saved, and an
 * explicit refresh from the Add Model dialog. A failure is logged as one line
 * and leaves both the cached list and providers.json untouched.
 *
 * Token handling: the access token comes ONLY from `getApiKeyForProvider`,
 * whose refresh is serialized per provider and per refresh token, and is
 * handed to the adapter. Never refresh here or in an adapter — a rotated
 * refresh token presented twice revokes the whole token family (incident
 * 2026-07-22).
 */
import crypto from 'node:crypto'
import {
  buildModel,
  getApiKeyForProvider,
  getAvailableModels,
  getLiveDerivedModelCost,
  getOAuthCredentialGeneration,
  loadProviders,
  loadProvidersDecrypted,
  PROVIDER_TYPE_PRESETS,
  resolveEffectiveBaseUrl,
  saveProviders,
} from './provider-config.js'
import type { AvailableModel, ProviderConfig, ProviderType } from './provider-config.js'
import {
  getLiveModelEntry,
  getLiveModelNextAttemptAt,
  restoreLiveModelEntry,
  setLiveModelNextAttemptAt,
  setLiveModels,
} from './kimi-live-models.js'
import type { LiveModelInfo, LiveModelRejection } from './kimi-live-models.js'
import { getLiveModelAdapter, LiveModelError, LiveModelHttpError } from './live-model-adapters.js'
import { isReasonCode, isSafeModelId, partialAnswerWarning, sanitizeWarning, unsafeIdCount, unsafeIdsWarning } from './live-model-sanitize.js'
import type { LiveModelErrorCode } from './live-model-adapters.js'
import type { LiveModelAdapter, LiveModelFilterResult } from './live-model-adapters.js'

/**
 * 6 h: the plan's model list changes every few weeks, the save hook and the
 * dialog's refresh button cover the "I want it now" case, and every run costs
 * an authenticated request (and, with an expired token, the locked refresh).
 */
export const LIVE_MODEL_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000

/** Kimi: catalog model whose resolved base URL / headers the `/v1/models` call reuses. */
const KIMI_TEMPLATE_MODEL_ID = 'k3'
/** Partial-answer guard: below this share of the last list nothing gets `missingSince`. */
const PARTIAL_ANSWER_RATIO = 0.5

export interface LiveModelLogger {
  log(message: string): void
  warn(message: string): void
}

export interface LiveModelRefreshOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  logger?: LiveModelLogger
  now?: Date
}

export interface LiveModelRefreshResult {
  providerId: string
  providerName: string
  ok: boolean
  /** Ids the live list reported (empty on failure). */
  listed: string[]
  /** Ids recorded in knownModels for the first time. */
  newlyKnown: string[]
  /** Ids appended to enabledModels (subset of newlyKnown). */
  enabled: string[]
  /** Ids that dropped out of the live list in this run (kept everywhere). */
  missing: string[]
  /** True when this run recorded the baseline (`liveModelsBaselineAt` was unset). */
  baseline?: boolean
  /** Listed ids the adapter filtered out (cache only, never in knownModels). */
  rejected?: LiveModelRejection[]
  /** Visible warnings of this run (e.g. Codex client too old, partial answer). */
  warnings?: string[]
  /** Back-off after a 429 / 5xx with `retry-after` (ms from the failed request). */
  retryAfterMs?: number
  /** Fixed text of a failure (code, fixed wording, bare host); never a foreign error message. */
  error?: string
  /** Fixed failure code (review P0-1), e.g. `network_error`, `http_503`, `write_failed`. */
  errorCode?: string
}

export function hasLiveModels(providerType: string | undefined): boolean {
  return !!providerType && !!PROVIDER_TYPE_PRESETS[providerType as ProviderType]?.liveModels
}

export function liveModelAdapterFor(providerType: string | undefined): LiveModelAdapter | undefined {
  return getLiveModelAdapter(PROVIDER_TYPE_PRESETS[providerType as ProviderType]?.liveModels)
}

/**
 * Request target of the list call: Kimi and Anthropic reuse the resolved base
 * URL and identity headers of a catalog model (Kimi region, Claude CLI user
 * agent); OpenAI uses the provider's base URL; Codex ignores it (fixed URL).
 */
function listRequestTarget(provider: ProviderConfig, adapter: LiveModelAdapter, catalogIds: string[]): { baseUrl: string, headers?: Record<string, string> } {
  const preset = PROVIDER_TYPE_PRESETS[provider.providerType]
  const fallback = resolveEffectiveBaseUrl(provider.providerType, provider.baseUrl) || preset?.baseUrl || ''
  if (adapter.id === 'openai' || adapter.id === 'openai-codex') return { baseUrl: fallback }
  const templateId = adapter.id === 'kimi-coding'
    ? KIMI_TEMPLATE_MODEL_ID
    : provider.enabledModels?.find(id => catalogIds.includes(id)) ?? catalogIds[0]
  if (!templateId) return { baseUrl: fallback }
  const template = buildModel(provider, templateId)
  return { baseUrl: template.baseUrl || fallback, headers: template.headers }
}

/**
 * Fetch the live list of one provider through its adapter; throws on any
 * failure. The token is resolved here exactly once (for OAuth this refreshes
 * under the per-provider lock when expired) and handed to the adapter.
 */
export async function fetchProviderLiveModels(
  provider: ProviderConfig,
  options: Pick<LiveModelRefreshOptions, 'fetchImpl' | 'timeoutMs'> = {},
): Promise<LiveModelInfo[]> {
  const adapter = liveModelAdapterFor(provider.providerType)
  if (!adapter) throw new LiveModelError('no_live_list', undefined, 'provider has no live model list')
  // Token first: for Kimi OAuth the credential decides the region buildModel() follows.
  // A failed OAuth refresh may carry provider text; only its code leaves here.
  let token: string | undefined
  try {
    token = await getApiKeyForProvider(provider)
  } catch {
    throw new LiveModelError('auth_failed', undefined, 'token could not be resolved')
  }
  if (!token) throw new LiveModelError('no_credentials', undefined, 'no API key or sign-in')
  const catalogIds = getAvailableModels(provider.providerType).map(m => m.id)
  const target = listRequestTarget(provider, adapter, catalogIds)
  try {
    return await adapter.fetchModels({
      token,
      baseUrl: target.baseUrl,
      headers: target.headers,
      authMethod: provider.authMethod === 'oauth' ? 'oauth' : 'api-key',
      fetchImpl: options.fetchImpl ?? fetch,
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    if (err instanceof LiveModelError) throw err
    throw new LiveModelError('internal_error')
  }
}

/** @deprecated Kimi-era name; kept for callers outside core. */
export const fetchKimiCodeLiveModels = fetchProviderLiveModels

export interface SyncLiveModelIdsOptions {
  /**
   * Ids that may be auto-enabled (catalog id, hand-made entry or a family
   * template exists, decision E2). Default: every listed id.
   */
  enableable?: readonly string[]
  /** Adapter of the provider; default: from the provider type. */
  adapter?: LiveModelAdapter
  now?: Date
}

export interface SyncLiveModelIdsResult {
  newlyKnown: string[]
  enabled: string[]
  /** This run recorded the baseline (nothing enabled, except Codex E1). */
  baseline: boolean
}

/**
 * Record live ids in providers.json (FINDINGS D3, decisions E1/E2):
 * - Kimi (legacy rule, unchanged): no `knownModels` yet → baseline = catalog
 *   ∪ live, enable nothing; otherwise new ids are appended to `knownModels`
 *   and to the END of `enabledModels`. `liveModelsBaselineAt` is not used.
 * - Other adapters without `liveModelsBaselineAt` (first successful run =
 *   migration): known ∪= live, set `liveModelsBaselineAt`, enable nothing —
 *   except openai-codex, which enables its new enableable ids once (E1).
 * - With `liveModelsBaselineAt`: new enableable ids are appended to
 *   `enabledModels` (index 0 stays the default); ids without a template only
 *   become known (E2).
 * Ids already known (also hand-made entries, deselected models) are left
 * exactly as they are; nothing is ever removed.
 */
export function syncLiveModelIds(
  providerId: string,
  liveIds: string[],
  expectedSource?: string,
  options: SyncLiveModelIdsOptions = {},
): SyncLiveModelIdsResult {
  // Fresh load, compare and save without any await in between: no other write
  // of this process can interleave, and the answer is only applied to the
  // entry it was fetched for (`expectedSource`).
  const file = loadProviders()
  const provider = file.providers.find(p => p.id === providerId)
  const none: SyncLiveModelIdsResult = { newlyKnown: [], enabled: [], baseline: false }
  if (!provider || liveIds.length === 0) return none
  if (expectedSource !== undefined && liveModelSourceKey(provider) !== expectedSource) {
    throw new StaleLiveModelAnswerError()
  }
  const adapter = options.adapter ?? liveModelAdapterFor(provider.providerType)
  const enableable = new Set(options.enableable ?? liveIds)
  const catalogIds = () => getAvailableModels(provider.providerType).map(m => m.id)

  if (!adapter || adapter.knownModelsAreBaseline) {
    if (!provider.knownModels) {
      const ids = catalogIds()
      provider.knownModels = Array.from(new Set([...ids, ...liveIds]))
      saveProviders(file)
      return { newlyKnown: provider.knownModels.filter(id => liveIds.includes(id) && !ids.includes(id)), enabled: [], baseline: true }
    }
    const known = new Set(provider.knownModels)
    const fresh = liveIds.filter(id => !known.has(id))
    if (fresh.length === 0) return none
    const enabledList = provider.enabledModels ?? []
    const enabledSet = new Set(enabledList)
    const toEnable = fresh.filter(id => !enabledSet.has(id) && enableable.has(id))
    provider.enabledModels = [...enabledList, ...toEnable]
    provider.knownModels = [...provider.knownModels, ...fresh]
    saveProviders(file)
    return { newlyKnown: fresh, enabled: toEnable, baseline: false }
  }

  const knownList = provider.knownModels ?? catalogIds()
  const known = new Set(knownList)
  const fresh = liveIds.filter(id => !known.has(id))
  const firstRun = !provider.liveModelsBaselineAt
  const enableNow = !firstRun || !!adapter.enableNewOnFirstRun
  const enabledList = provider.enabledModels ?? []
  const enabledSet = new Set(enabledList)
  const toEnable = enableNow ? fresh.filter(id => !enabledSet.has(id) && enableable.has(id)) : []
  if (!firstRun && fresh.length === 0) return none
  provider.knownModels = [...knownList, ...fresh]
  if (toEnable.length > 0) provider.enabledModels = [...enabledList, ...toEnable]
  if (firstRun) provider.liveModelsBaselineAt = (options.now ?? new Date()).toISOString()
  saveProviders(file)
  return { newlyKnown: fresh, enabled: toEnable, baseline: firstRun }
}

/**
 * Identity of what a live list answer belongs to: provider type, auth method,
 * effective base URL (Kimi region) and the credential generation — the stored
 * API key (its ciphertext hash, never the key) or the OAuth sign-in generation.
 * A plain OAuth token rotation keeps the key; a new key, a new sign-in, a
 * region or type switch changes it. Built from the raw (encrypted) entry, so
 * it never needs to decrypt anything.
 */
export function liveModelSourceKey(provider: Pick<ProviderConfig, 'id' | 'providerType' | 'authMethod' | 'baseUrl' | 'apiKey' | 'oauthCredentials'>): string {
  const credential = provider.authMethod === 'oauth'
    ? `oauth:${provider.oauthCredentials ? getOAuthCredentialGeneration(provider.id) : 'none'}`
    : `key:${crypto.createHash('sha256').update(provider.apiKey ?? '').digest('hex')}`
  return JSON.stringify([provider.providerType, provider.authMethod ?? '', resolveEffectiveBaseUrl(provider.providerType, provider.baseUrl), credential])
}

/** The provider changed (type, region, key, sign-in) while its list was fetched. */
export class StaleLiveModelAnswerError extends Error {
  constructor() {
    super('provider changed during the request (type, region, key or sign-in); answer discarded')
    this.name = 'StaleLiveModelAnswerError'
  }
}

/** Running refresh per provider id, bound to the source it was started for. */
const inflight = new Map<string, { source: string, job: Promise<LiveModelRefreshResult> }>()

function failedResult(providerId: string, providerName: string, error: string, errorCode?: string): LiveModelRefreshResult {
  return { providerId, providerName, ok: false, listed: [], newlyKnown: [], enabled: [], missing: [], error, ...(errorCode && { errorCode }) }
}

/**
 * Text and code of a failure for log, result and API (review P0-1). Only our
 * own errors keep their (fixed) message; any foreign error — fetch, JSON,
 * file system, OAuth — becomes the bare `fallback` code, its message is
 * never passed on.
 */
function describeFailure(err: unknown, fallback: LiveModelErrorCode): { error: string, errorCode: string } {
  if (err instanceof LiveModelError) return { error: err.message, errorCode: err.code }
  if (err instanceof StaleLiveModelAnswerError) return { error: err.message, errorCode: 'stale_source' }
  return { error: fallback, errorCode: fallback }
}

/**
 * Fetch, cache and sync the live list of one provider. Concurrent calls for
 * the same provider AND the same source (type, region, credential generation)
 * share one request; after a key / region / sign-in change a new request
 * starts instead of joining the old one, whose answer is then discarded.
 * Never throws.
 */
export function refreshProviderLiveModels(
  providerId: string,
  options: LiveModelRefreshOptions = {},
): Promise<LiveModelRefreshResult> {
  let raw: ProviderConfig | undefined
  try {
    raw = loadProviders().providers.find(p => p.id === providerId)
  } catch (err) {
    const { error, errorCode } = describeFailure(err, 'read_failed')
    options.logger?.warn(`[axiom] Live model refresh for provider ${providerId} could not read the providers, keeping the current list: ${error}`)
    return Promise.resolve(failedResult(providerId, providerId, error, errorCode))
  }
  if (!raw || !liveModelAdapterFor(raw.providerType)) {
    return Promise.resolve(failedResult(providerId, raw?.name ?? providerId, 'provider has no live model list', 'no_live_list'))
  }
  const waitUntil = getLiveModelNextAttemptAt(providerId)
  if (waitUntil !== undefined && waitUntil > Date.now()) {
    // FINDINGS D6: after a 429 / 5xx with retry-after nobody (interval, save
    // hook, dialog) asks again before the provider allows it.
    return Promise.resolve(failedResult(providerId, raw.name, `rate limited, next attempt after ${new Date(waitUntil).toISOString()}`))
  }
  const source = liveModelSourceKey(raw)
  const running = inflight.get(providerId)
  if (running && running.source === source) return running.job
  const job: Promise<LiveModelRefreshResult> = runRefresh(providerId, source, raw.name, options).finally(() => {
    if (inflight.get(providerId)?.job === job) inflight.delete(providerId)
  })
  inflight.set(providerId, { source, job })
  return job
}

/** Accepted ids that may be auto-enabled: catalog id, hand-made entry or a family template (E2). */
function enableableIds(provider: ProviderConfig, adapter: LiveModelAdapter, accepted: LiveModelInfo[]): string[] {
  const catalogIds = getAvailableModels(provider.providerType).map(m => m.id)
  const catalog = new Set(catalogIds)
  const hand = new Set((provider.models ?? []).map(m => m.id))
  return accepted
    .filter(m => catalog.has(m.id) || hand.has(m.id) || adapter.templateId(m, catalogIds) !== undefined)
    .map(m => m.id)
}

async function runRefresh(
  providerId: string,
  source: string,
  providerName: string,
  options: LiveModelRefreshOptions,
): Promise<LiveModelRefreshResult> {
  const base = { providerId, providerName, listed: [], newlyKnown: [], enabled: [], missing: [] }
  try {
    // Inside the try: an unreadable providers.json is one warning, not a
    // rejected promise.
    let provider: ProviderConfig | undefined
    try {
      provider = loadProvidersDecrypted().providers.find(p => p.id === providerId)
    } catch {
      throw new LiveModelError('read_failed', undefined, 'providers could not be read')
    }
    const adapter = liveModelAdapterFor(provider?.providerType)
    if (!provider || !adapter) {
      return { ...base, ok: false, error: 'provider has no live model list', errorCode: 'no_live_list' }
    }
    const models = await fetchProviderLiveModels(provider, options)
    setLiveModelNextAttemptAt(providerId, undefined)
    const listed = models.map(m => m.id)
    const catalogIds = getAvailableModels(provider.providerType).map(m => m.id)
    const filtered: LiveModelFilterResult = adapter.filter(models, {
      knownIds: new Set(provider.knownModels ?? catalogIds),
      catalogIds: new Set(catalogIds),
    })
    // Review P0-N1: ids of an unsafe shape were dropped by the parser; only
    // their number is reported. Rejections carry a safe id and a fixed code.
    const unsafe = unsafeIdCount(models)
    if (filtered.accepted.length === 0) {
      // Third review 5.3: the count also when nothing usable is left.
      const dropped = unsafe > 0 ? `; ${unsafeIdsWarning(unsafe)}` : ''
      throw new LiveModelError('no_usable_model', undefined, `no usable model in the live list (${filtered.rejected.length} filtered out${dropped})`)
    }
    const warnings = [...filtered.warnings]
    if (unsafe > 0) warnings.push(unsafeIdsWarning(unsafe))
    const rejected: LiveModelRejection[] = filtered.rejected
      .filter(r => isSafeModelId(r.id))
      .map(r => ({ id: r.id, reason: isReasonCode(r.reason) ? r.reason : 'rejected' }))
    // Partial-answer guard: a list with less than half of the last one does
    // not mark the rest as missing.
    const previous = (getLiveModelEntry(providerId)?.models ?? []).filter(m => !m.missingSince)
    const acceptedIds = new Set(filtered.accepted.map(m => m.id))
    const stillListed = previous.filter(m => acceptedIds.has(m.id)).length
    const markMissing = previous.length === 0 || stillListed >= previous.length * PARTIAL_ANSWER_RATIO
    if (!markMissing) {
      warnings.push(partialAnswerWarning(stillListed, previous.length))
    }
    const enableable = enableableIds(provider, adapter, filtered.accepted)
    // Re-check the source right before writing (no await from here on): an
    // answer for an old type / region / key / sign-in is discarded and
    // touches neither the cache nor providers.json.
    let current: ProviderConfig | undefined
    try {
      current = loadProviders().providers.find(p => p.id === providerId)
    } catch {
      throw new LiveModelError('read_failed', undefined, 'providers could not be read')
    }
    if (!current || liveModelSourceKey(current) !== source) throw new StaleLiveModelAnswerError()
    // FOLLOWUPS P2: cache first, then providers.json. A failed cache write
    // throws before providers.json is touched; a failed providers.json write
    // (or a stale source detected there) puts the previous cache entry back,
    // so cache and knownModels/enabledModels never diverge.
    const previousEntry = getLiveModelEntry(providerId)
    let missing: string[]
    try {
      missing = setLiveModels(providerId, filtered.accepted, options.now, {
        kind: adapter.id, rejected, warnings, markMissing,
      })
    } catch {
      throw new LiveModelError('write_failed', undefined, 'live model cache could not be written')
    }
    let synced: SyncLiveModelIdsResult
    try {
      synced = syncLiveModelIds(providerId, filtered.accepted.map(m => m.id), source, {
        adapter, enableable, now: options.now,
      })
    } catch (err) {
      try {
        restoreLiveModelEntry(providerId, previousEntry)
      } catch {
        options.logger?.warn(`[axiom] Provider "${providerName}": could not restore the live model cache after a failed providers.json write: write_failed`)
      }
      if (err instanceof StaleLiveModelAnswerError) throw err
      throw new LiveModelError('write_failed', undefined, 'providers.json could not be written')
    }
    const { newlyKnown, enabled, baseline } = synced
    if (baseline && !adapter.knownModelsAreBaseline) {
      const notEnabled = newlyKnown.filter(id => !enabled.includes(id))
      options.logger?.log(`[axiom] Provider "${providerName}": baseline: ${acceptedIds.size} live models recorded${enabled.length > 0 ? ` (enabled once: ${enabled.join(', ')})` : ''}${notEnabled.length > 0 ? ` (not enabled: ${notEnabled.join(', ')})` : ''}`)
    } else if (newlyKnown.length > 0) {
      options.logger?.log(`[axiom] Provider "${providerName}": new live models ${newlyKnown.join(', ')}${enabled.length > 0 ? ` (auto-enabled: ${enabled.join(', ')})` : ''}`)
    }
    const missingShown = missing.filter(isSafeModelId)
    if (missingShown.length > 0) {
      options.logger?.warn(`[axiom] Provider "${providerName}": no longer listed by the provider (kept): ${missingShown.join(', ')}`)
    }
    for (const warning of warnings) options.logger?.warn(`[axiom] Provider "${providerName}": ${warning}`)
    return {
      ...base, ok: true, listed, newlyKnown, enabled, missing, baseline,
      ...(rejected.length > 0 && { rejected }),
      ...(warnings.length > 0 && { warnings }),
    }
  } catch (err) {
    const { error, errorCode } = describeFailure(err, 'internal_error')
    const retryAfterMs = err instanceof LiveModelHttpError ? err.retryAfterMs : undefined
    if (retryAfterMs !== undefined) setLiveModelNextAttemptAt(providerId, Date.now() + retryAfterMs)
    const retry = retryAfterMs !== undefined ? ` (retry after ${Math.ceil(retryAfterMs / 1000)} s)` : ''
    options.logger?.warn(`[axiom] Live model refresh for provider "${providerName}" failed, keeping the current list: ${error}${retry}`)
    return { ...base, ok: false, error, errorCode, ...(retryAfterMs !== undefined && { retryAfterMs }) }
  }
}

/**
 * Model list for the Add Model dialog: the bundled catalog plus every live
 * model it lacks (with live name / context window). Catalog entries keep
 * their catalog metadata; nothing is dropped when it leaves the live list.
 */
export function listCatalogWithLiveModels(provider: Pick<ProviderConfig, 'id' | 'providerType'> & Partial<ProviderConfig>): AvailableModel[] {
  const catalog = getAvailableModels(provider.providerType)
  const seen = new Set(catalog.map(m => m.id))
  const entry = getLiveModelEntry(provider.id)
  // Non-Kimi adapters: price from the family template (E4), when the full
  // provider is at hand. Kimi live models keep the old shape.
  const withCost = !!entry?.kind && entry.kind !== 'kimi-coding' && !!provider.type
  const live = (entry?.models ?? [])
    .filter(m => !seen.has(m.id))
    .map(m => {
      const cost = withCost ? getLiveDerivedModelCost(provider as ProviderConfig, m.id) : undefined
      return { id: m.id, name: m.name, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}), ...(cost && { cost }) }
    })
  return [...catalog, ...live]
}

/** Warnings and filtered-out ids of the last successful live run (decision E3/E5). */
export interface LiveModelStatus {
  fetchedAt?: string
  warnings: string[]
  rejected: LiveModelRejection[]
}

export function getLiveModelStatus(providerId: string): LiveModelStatus {
  const entry = getLiveModelEntry(providerId)
  return {
    ...(entry?.fetchedAt && { fetchedAt: entry.fetchedAt }),
    // Review P0-N1: a cache written before the fix may hold free text; only
    // safe ids and fixed codes leave here.
    warnings: (Array.isArray(entry?.warnings) ? entry.warnings : []).map(sanitizeWarning),
    rejected: (entry?.rejected ?? [])
      .filter(r => isSafeModelId(r.id))
      .map(r => ({ id: r.id, reason: isReasonCode(r.reason) ? r.reason : 'rejected' })),
  }
}

/** Fire-and-forget refresh after a provider was created or saved. No network under vitest. */
export function scheduleLiveModelRefreshForProvider(
  provider: Pick<ProviderConfig, 'id' | 'providerType'>,
  logger?: LiveModelLogger,
): void {
  if (process.env.VITEST) return
  if (!hasLiveModels(provider.providerType)) return
  void refreshProviderLiveModels(provider.id, { logger }).catch(() => {})
}

export interface LiveModelRefresher {
  start(): void
  stop(): void
  refreshNow(): Promise<LiveModelRefreshResult[]>
}

export function createLiveModelRefresher(options: LiveModelRefreshOptions & { intervalMs?: number } = {}): LiveModelRefresher {
  const intervalMs = options.intervalMs ?? LIVE_MODEL_REFRESH_INTERVAL_MS
  let timer: ReturnType<typeof setInterval> | null = null

  async function refreshNow(): Promise<LiveModelRefreshResult[]> {
    if (process.env.VITEST && !options.fetchImpl) return []
    let targets: ProviderConfig[]
    try {
      targets = loadProviders().providers.filter(p => hasLiveModels(p.providerType))
    } catch {
      options.logger?.warn('[axiom] Live model refresh could not read the providers: read_failed')
      return []
    }
    // Sequential: each provider may need its own (locked) token refresh.
    const results: LiveModelRefreshResult[] = []
    for (const provider of targets) results.push(await refreshProviderLiveModels(provider.id, options))
    return results
  }

  return {
    start() {
      void refreshNow().catch(() => {})
      if (timer) clearInterval(timer)
      timer = setInterval(() => { void refreshNow().catch(() => {}) }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
    refreshNow,
  }
}
