/**
 * Live model adapters, one per provider family (`ProviderTypePreset.liveModels`).
 *
 * An adapter only knows its endpoint and answer format: it gets the token
 * from the runner (`live-model-refresh.ts`, which alone calls
 * `getApiKeyForProvider`) and never touches credentials, refresh code or
 * providers.json. This module deliberately imports nothing from
 * provider-config.ts, so provider-config.ts can use it inside buildModel()
 * without an import cycle.
 */
import type { Api, Model } from '@earendil-works/pi-ai'
import { buildLiveModel, parseKimiModelsResponse } from './kimi-live-models.js'
import type { LiveModelInfo, LiveModelRejection } from './kimi-live-models.js'
import { codexClientTooOldWarning, isSafeModelId, isSafeVersion, noteUnsafeIds, safeModelName, safeToken, unsafeIdCount, unsafeIdsWarning } from './live-model-sanitize.js'

export type LiveModelAdapterId = 'kimi-coding' | 'anthropic' | 'openai-codex' | 'openai'

/**
 * Codex client version this build speaks (Codex `minimal_client_version`
 * gate, decision E3). Models that require a newer client are dropped with a
 * visible warning instead of being enabled.
 */
export const CODEX_CLIENT_VERSION = '0.170.0'
const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models'
const ANTHROPIC_VERSION = '2023-06-01'
const MAX_PAGES = 5

export interface LiveModelFetchContext {
  /** Token resolved by the runner (getApiKeyForProvider); adapters never refresh. */
  token: string
  /** Effective API base URL of the provider (Kimi: region of the sign-in). */
  baseUrl: string
  /** Extra headers of the provider's wire template (Kimi CLI identity, Claude user agent). */
  headers?: Record<string, string>
  authMethod: 'oauth' | 'api-key'
  fetchImpl: typeof fetch
  signal: AbortSignal
}

export interface LiveModelFilterContext {
  /** Ids already in knownModels (or the catalog when knownModels is missing). */
  knownIds: ReadonlySet<string>
  /** Ids of the bundled catalog incl. local override table. */
  catalogIds: ReadonlySet<string>
}

export interface LiveModelFilterResult {
  /** Models that may enter knownModels. */
  accepted: LiveModelInfo[]
  /** Listed ids filtered out (cache only, decision E5). */
  rejected: LiveModelRejection[]
  /** Visible warnings (e.g. Codex client too old). */
  warnings: string[]
}

/**
 * Fixed failure codes of a live list run (review P0-1). The message of a
 * LiveModelError is built ONLY from the code, a fixed text of this module and
 * the bare host of the request (no path, no query) — never from the message
 * of a foreign error (fetch, Response.json(), file system, OAuth refresh),
 * which may echo headers or tokens.
 */
export type LiveModelErrorCode =
  | 'network_error' | 'timeout' | 'invalid_json' | 'invalid_response' | `http_${number}`
  | 'empty_list' | 'paging_error' | 'no_usable_model' | 'no_credentials' | 'auth_failed'
  | 'no_live_list' | 'read_failed' | 'write_failed' | 'internal_error'

/**
 * An empty parsed list fails. Third review 5.3: when the sanitizer dropped
 * every entry, the failure is `no_usable_model` with the count (code and
 * number only), not a silent `empty_list`.
 */
function assertListNotEmpty(models: object & { length: number }, host: string): void {
  if (models.length > 0) return
  const unsafe = unsafeIdCount(models)
  if (unsafe > 0) throw new LiveModelError('no_usable_model', host, `no usable model in the live list (${unsafeIdsWarning(unsafe)})`)
  throw new LiveModelError('empty_list', host, 'empty model list')
}

export class LiveModelError extends Error {
  constructor(
    public readonly code: LiveModelErrorCode,
    public readonly host?: string,
    /** Fixed text of this module; default: the code. */
    text?: string,
  ) {
    super(`${text ?? code}${host ? ` from ${host}` : ''}`)
    this.name = 'LiveModelError'
  }
}

/** Bare host of a URL (no scheme, path or query); `unknown-host` when unparsable. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || 'unknown-host'
  } catch {
    return 'unknown-host'
  }
}

/** HTTP failure of a list request; `retryAfterMs` set for 429 / 503 with `retry-after`. */
export class LiveModelHttpError extends LiveModelError {
  constructor(public readonly status: number, url: string, public readonly retryAfterMs?: number) {
    super(`http_${status}`, hostOf(url), `HTTP ${status}`)
    this.name = 'LiveModelHttpError'
  }
}

/** fetch() with foreign errors mapped to `timeout` / `network_error` (host only). */
async function safeFetch(url: string, init: RequestInit, ctx: Pick<LiveModelFetchContext, 'fetchImpl' | 'signal'>): Promise<Response> {
  try {
    return await ctx.fetchImpl(url, init)
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name
    const timedOut = name === 'TimeoutError' || name === 'AbortError' || ctx.signal?.aborted === true
    throw new LiveModelError(timedOut ? 'timeout' : 'network_error', hostOf(url))
  }
}

/** Response.json() with a foreign parse/stream error mapped to `invalid_json`. */
async function safeJson(res: Response, url: string): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    throw new LiveModelError('invalid_json', hostOf(url))
  }
}

/** Run a parser; its own (fixed) error becomes `invalid_response` with the host. */
function parseOrThrow<T>(parse: () => T, url: string): T {
  try {
    return parse()
  } catch (err) {
    if (err instanceof LiveModelError) throw err
    throw new LiveModelError('invalid_response', hostOf(url), 'unexpected answer')
  }
}

export interface LiveModelAdapter {
  readonly id: LiveModelAdapterId
  /** GET the list (paging internal) and parse it; throws on any failure. */
  fetchModels(ctx: LiveModelFetchContext): Promise<LiveModelInfo[]>
  filter(models: LiveModelInfo[], ctx: LiveModelFilterContext): LiveModelFilterResult
  /**
   * Catalog sibling whose wire contract (api, compat, cost) a live-only model
   * inherits; undefined → the model is only recorded, never enabled.
   */
  templateId(info: Pick<LiveModelInfo, 'id' | 'family'>, catalogIds: readonly string[]): string | undefined
  /** Build the pi-ai model for a live-only id on its (already wired) template. */
  toModel(info: LiveModelInfo, template: Model<Api>): Model<Api>
  /**
   * Decision E1: enable the new visible models of the very first live run
   * once (openai-codex only). All other adapters record a strict baseline.
   */
  readonly enableNewOnFirstRun?: boolean
  /**
   * Legacy Kimi rule: an existing `knownModels` already counts as baseline
   * (behaviour before the adapter registry, kept unchanged).
   */
  readonly knownModelsAreBaseline?: boolean
}

// ── helpers ────────────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

function supported(value: unknown): boolean {
  return asRecord(value)?.supported === true
}

/** Seconds or HTTP date → ms, capped at 6 h. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined
  const cap = 6 * 60 * 60 * 1000
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, cap)
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.min(Math.max(date - now, 0), cap)
  return undefined
}

async function getJson(url: string, headers: Record<string, string>, ctx: LiveModelFetchContext): Promise<unknown> {
  const res = await safeFetch(url, { headers: { Accept: 'application/json', ...headers }, signal: ctx.signal }, ctx)
  if (!res.ok) {
    const retryAfter = res.status === 429 || res.status >= 500 ? parseRetryAfter(res.headers?.get?.('retry-after')) : undefined
    throw new LiveModelHttpError(res.status, url, retryAfter)
  }
  return safeJson(res, url)
}

/** Compare dotted versions numerically (`0.166.0` < `0.170.0`); missing parts are 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+]/).map(n => Number.parseInt(n, 10) || 0)
  const pb = b.split(/[.\-+]/).map(n => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** Version numbers inside an id (`claude-opus-5-5` → [5, 5], `gpt-6.1-sol` → [6, 1]). */
function versionOf(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number)
}

function newest(ids: string[]): string | undefined {
  return [...ids].sort((a, b) => {
    const va = versionOf(a)
    const vb = versionOf(b)
    for (let i = 0; i < Math.max(va.length, vb.length); i++) {
      const d = (vb[i] ?? -1) - (va[i] ?? -1)
      if (d !== 0) return d
    }
    return a.localeCompare(b)
  })[0]
}

const SNAPSHOT = /^(.+?)-(\d{4}-\d{2}-\d{2}|\d{8})$/
const NON_CHAT = /(^|[-_.])(embed(ding)?s?|tts|whisper|transcribe|audio|realtime|image|dall-e|moderation|search(-preview|-api)?|computer-use|sora|instruct|babbage|davinci)([-_.]|$)/i
const NON_CHAT_PREFIX = /^(text-|omni-moderation|gpt-image|chatgpt-)/i
const MOVING_ALIAS = /(^|-)latest$/i

/** Shared id rules of the non-Kimi adapters (FINDINGS D2); returns the reason or undefined. */
export function genericRejectReason(id: string, allIds: ReadonlySet<string>): string | undefined {
  if (NON_CHAT.test(id) || NON_CHAT_PREFIX.test(id)) return 'non_chat'
  if (MOVING_ALIAS.test(id)) return 'latest_alias'
  const snap = SNAPSHOT.exec(id)
  if (snap && allIds.has(snap[1])) return 'dated_snapshot'
  return undefined
}

function genericFilter(
  models: LiveModelInfo[],
  ctx: LiveModelFilterContext,
  extra?: (m: LiveModelInfo) => string | undefined,
): LiveModelFilterResult {
  const all = new Set<string>([...models.map(m => m.id), ...ctx.knownIds, ...ctx.catalogIds])
  const accepted: LiveModelInfo[] = []
  const rejected: LiveModelRejection[] = []
  for (const m of models) {
    // Review P0-N1: an unsafe id never reaches rejected (the parsers already
    // drop it; this guards adapters added later).
    if (!isSafeModelId(m.id)) continue
    const reason = extra?.(m) ?? genericRejectReason(m.id, all)
    if (reason) rejected.push({ id: m.id, reason })
    else accepted.push(m)
  }
  return { accepted, rejected, warnings: [] }
}

/** Thinking map of a live model: template levels kept when the API lists the effort, else null. */
function deriveThinkingMap(info: LiveModelInfo, template: Model<Api>): Record<string, string | null> | undefined {
  const base = (template as Model<Api> & { thinkingLevelMap?: Record<string, string | null> }).thinkingLevelMap
  if (!info.reasoning) return undefined
  const efforts = info.efforts && info.efforts.length > 0 ? new Set(info.efforts) : undefined
  const map: Record<string, string | null> = { ...(base ?? {}) }
  for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const target = base && level in base ? base[level] : level
    if (!efforts) continue
    map[level] = target !== null && target !== undefined && efforts.has(target) ? target : null
  }
  if (info.thinkingOnly) {
    map.off = null
    map.minimal = null
  }
  return Object.keys(map).length > 0 ? map : undefined
}

function withMeta(info: LiveModelInfo, template: Model<Api>, extra: Partial<Model<Api>> = {}): Model<Api> {
  const contextWindow = info.contextWindow ?? template.contextWindow
  const model = {
    ...template,
    id: info.id,
    name: info.name,
    reasoning: info.reasoning,
    input: info.imageInput ? ['text', 'image'] : ['text'],
    // Decision E4: price of the family template, never 0.
    cost: { ...template.cost },
    contextWindow,
    maxTokens: Math.min(info.maxTokens ?? template.maxTokens, contextWindow),
    ...extra,
  } as Model<Api> & { thinkingLevelMap?: Record<string, string | null> }
  const map = deriveThinkingMap(info, template)
  if (map) model.thinkingLevelMap = map
  else delete model.thinkingLevelMap
  return model
}

// ── Kimi Code (moved, behaviour unchanged) ────────────────────────────────

const kimiAdapter: LiveModelAdapter = {
  id: 'kimi-coding',
  knownModelsAreBaseline: true,
  async fetchModels(ctx) {
    const url = `${ctx.baseUrl.replace(/\/+$/, '')}/v1/models`
    const res = await safeFetch(url, {
      headers: { ...ctx.headers, Accept: 'application/json', Authorization: `Bearer ${ctx.token}` },
      signal: ctx.signal,
    }, ctx)
    if (!res.ok) {
      const retryAfter = res.status === 429 || res.status >= 500 ? parseRetryAfter(res.headers?.get?.('retry-after')) : undefined
      throw new LiveModelHttpError(res.status, url, retryAfter)
    }
    const body = await safeJson(res, url)
    const models = parseOrThrow(() => parseKimiModelsResponse(body), url)
    assertListNotEmpty(models, hostOf(url))
    return models
  },
  filter(models) {
    return { accepted: models, rejected: [], warnings: [] }
  },
  templateId(_info, catalogIds) {
    return catalogIds.includes('k3') ? 'k3' : catalogIds[0]
  },
  // Unchanged Kimi builder (flat-rate plan, price 0).
  toModel(info, template) {
    return buildLiveModel(info, template)
  },
}

// ── Anthropic `GET /v1/models` ─────────────────────────────────────────────

export function parseAnthropicModelsResponse(body: unknown): { models: LiveModelInfo[], hasMore: boolean, lastId?: string } {
  const root = asRecord(body)
  const data = root?.data
  if (!Array.isArray(data)) throw new Error('unexpected /v1/models answer: no data array')
  const models: LiveModelInfo[] = []
  const seen = new Set<string>()
  let unsafe = 0
  for (const raw of data) {
    const entry = asRecord(raw)
    const id = typeof entry?.id === 'string' ? entry.id.trim() : ''
    if (!entry || !id || seen.has(id)) continue
    if (entry.type !== undefined && entry.type !== 'model') continue
    // Review P0-N1: an id of an unsafe shape is dropped and only counted.
    if (!isSafeModelId(id)) {
      unsafe++
      continue
    }
    seen.add(id)
    const caps = asRecord(entry.capabilities)
    const thinking = asRecord(caps?.thinking)
    const types = asRecord(thinking?.types)
    const effort = asRecord(caps?.effort)
    const efforts = effort?.supported === true
      ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter(l => supported(effort[l]))
      : []
    const reasoning = thinking?.supported === true
    const disabledSupported = types ? supported(types.disabled) : true
    const family = safeToken(entry.line) ?? /^claude-([a-z]+)-/.exec(id)?.[1]
    models.push({
      id,
      name: safeModelName(entry.display_name) ?? id,
      contextWindow: positiveInt(entry.max_input_tokens),
      maxTokens: positiveInt(entry.max_tokens),
      reasoning,
      thinkingOnly: reasoning && !disabledSupported,
      ...(efforts.length > 0 && { efforts }),
      imageInput: supported(caps?.image_input),
      ...(family && { family }),
      adaptiveThinking: supported(types?.adaptive),
      budgetThinking: supported(types?.enabled),
    })
  }
  return { models: noteUnsafeIds(models, unsafe), hasMore: root?.has_more === true, lastId: typeof root?.last_id === 'string' ? root.last_id : undefined }
}

const anthropicAdapter: LiveModelAdapter = {
  id: 'anthropic',
  async fetchModels(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
    const headers: Record<string, string> = {
      ...ctx.headers,
      'anthropic-version': ANTHROPIC_VERSION,
      ...(ctx.authMethod === 'oauth'
        ? { Authorization: `Bearer ${ctx.token}`, 'anthropic-beta': 'oauth-2025-04-20' }
        : { 'x-api-key': ctx.token }),
    }
    const out: LiveModelInfo[] = []
    let unsafe = 0
    const cursors = new Set<string>()
    let afterId: string | undefined
    // Review P1-2: an incomplete list must never count as complete. `has_more`
    // without a new cursor (missing, repeated) and more than MAX_PAGES pages
    // fail the whole run, so nothing is cached, recorded or enabled.
    for (let page = 0; ; page++) {
      const url = `${base}/v1/models?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`
      if (page >= MAX_PAGES) throw new LiveModelError('paging_error', hostOf(url), `more than ${MAX_PAGES} pages`)
      const body = await getJson(url, headers, ctx)
      const parsed = parseOrThrow(() => parseAnthropicModelsResponse(body), url)
      out.push(...parsed.models.filter(m => !out.some(o => o.id === m.id)))
      unsafe += unsafeIdCount(parsed.models)
      if (!parsed.hasMore) break
      if (!parsed.lastId || cursors.has(parsed.lastId)) {
        throw new LiveModelError('paging_error', hostOf(url), 'has_more without an advancing cursor')
      }
      cursors.add(parsed.lastId)
      afterId = parsed.lastId
    }
    noteUnsafeIds(out, unsafe)
    assertListNotEmpty(out, hostOf(`${base}/v1/models`))
    return out
  },
  filter(models, ctx) {
    return genericFilter(models, ctx, m => (m.id.startsWith('claude-') ? undefined : 'not_claude'))
  },
  templateId(info, catalogIds) {
    const family = info.family ?? /^claude-([a-z]+)-/.exec(info.id)?.[1]
    const siblings = catalogIds.filter(id => id !== info.id && family && id.startsWith(`claude-${family}-`) && !SNAPSHOT.test(id))
    return newest(siblings) ?? (catalogIds.includes('claude-sonnet-5-5') ? 'claude-sonnet-5-5' : undefined)
  },
  toModel(info, template) {
    const compat = {
      ...(template.compat as Record<string, unknown> | undefined),
      forceAdaptiveThinking: !!info.adaptiveThinking && !info.budgetThinking,
    }
    return withMeta(info, template, { compat: compat as Model<Api>['compat'] })
  },
}

// ── ChatGPT Codex `GET /backend-api/codex/models` ──────────────────────────

const CODEX_FAMILY = /-(sol|terra|luna|astra)$/

export interface CodexModelInfo extends LiveModelInfo {
  /** `list`, another safe token, or `invalid` for a value of an unsafe shape (review P0-N1). */
  visibility?: string
  supportedInApi?: boolean
  /** `minimal_client_version` was sent but is no plain version number (review P0-N1). */
  clientVersionInvalid?: boolean
}

export function parseCodexModelsResponse(body: unknown): CodexModelInfo[] {
  const list = asRecord(body)?.models
  if (!Array.isArray(list)) throw new Error('unexpected codex /models answer: no models array')
  const out: CodexModelInfo[] = []
  const seen = new Set<string>()
  let unsafe = 0
  for (const raw of list) {
    const entry = asRecord(raw)
    const id = typeof entry?.slug === 'string' ? entry.slug.trim() : ''
    if (!entry || !id || seen.has(id)) continue
    // Review P0-N1: an id of an unsafe shape is dropped and only counted.
    if (!isSafeModelId(id)) {
      unsafe++
      continue
    }
    seen.add(id)
    const clientVersion = entry.minimal_client_version
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : []
    const efforts = levels
      .map(l => (typeof l === 'string' ? l : asRecord(l)?.effort))
      .filter((e): e is string => typeof e === 'string' && ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(e))
    const modalities = Array.isArray(entry.input_modalities) ? entry.input_modalities : []
    out.push({
      id,
      name: safeModelName(entry.display_name) ?? id,
      // Conservative window, not max_context_window (FINDINGS D4).
      contextWindow: positiveInt(entry.context_window),
      reasoning: levels.length > 0,
      thinkingOnly: false,
      ...(efforts.length > 0 && { efforts }),
      ...(safeToken(entry.default_reasoning_level) && { defaultEffort: safeToken(entry.default_reasoning_level) }),
      imageInput: modalities.includes('image'),
      family: CODEX_FAMILY.exec(id)?.[1] ?? 'sol',
      ...(isSafeVersion(clientVersion) && { minimalClientVersion: clientVersion }),
      ...(clientVersion !== undefined && clientVersion !== null && !isSafeVersion(clientVersion) && { clientVersionInvalid: true }),
      ...(entry.visibility !== undefined && entry.visibility !== null && { visibility: safeToken(entry.visibility) ?? 'invalid' }),
      ...(typeof entry.supported_in_api === 'boolean' && { supportedInApi: entry.supported_in_api }),
    })
  }
  return noteUnsafeIds(out, unsafe)
}

/** ChatGPT account id from the access token's JWT claim (as pi-ai's extractAccountId); never logs the token. */
export function codexAccountIdFromToken(token: string): string | undefined {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return undefined
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as Record<string, unknown>
    const id = asRecord(payload['https://api.openai.com/auth'])?.chatgpt_account_id
    return typeof id === 'string' && id ? id : undefined
  } catch {
    return undefined
  }
}

const codexAdapter: LiveModelAdapter = {
  id: 'openai-codex',
  enableNewOnFirstRun: true,
  async fetchModels(ctx) {
    const accountId = codexAccountIdFromToken(ctx.token)
    const url = `${CODEX_MODELS_URL}?client_version=${CODEX_CLIENT_VERSION}`
    const body = await getJson(url, {
      Authorization: `Bearer ${ctx.token}`,
      ...(accountId && { 'chatgpt-account-id': accountId }),
      originator: 'codex_cli_rs',
      'user-agent': `codex_cli_rs/${CODEX_CLIENT_VERSION}`,
    }, ctx)
    const models = parseOrThrow(() => parseCodexModelsResponse(body), url)
    assertListNotEmpty(models, hostOf(url))
    return models
  },
  filter(models, ctx) {
    const result = genericFilter(models, ctx, raw => {
      const m = raw as CodexModelInfo
      // Review P2-1: only an explicit `visibility: "list"` and an explicit
      // `supported_in_api: true` release a model; a missing field is a reject.
      // Review P0-N1: reasons are fixed codes, no upstream value inside.
      if (m.visibility === undefined) return 'visibility_missing'
      if (m.visibility !== 'list') return 'visibility_not_list'
      if (m.supportedInApi === undefined) return 'api_missing'
      if (m.supportedInApi !== true) return 'api_unsupported'
      if (m.clientVersionInvalid) return 'client_version_invalid'
      if (m.minimalClientVersion && compareVersions(m.minimalClientVersion, CODEX_CLIENT_VERSION) > 0) return 'client_too_old'
      return undefined
    })
    const byId = new Map(models.map(m => [m.id, m as CodexModelInfo]))
    const tooNew = result.rejected.filter(r => r.reason === 'client_too_old')
    if (tooNew.length > 0) {
      // Ids are safe (parser); a version is only shown in its plain numeric form.
      const entries = tooNew.map(r => ({ id: r.id, needs: byId.get(r.id)?.minimalClientVersion }))
      result.warnings.push(codexClientTooOldWarning(CODEX_CLIENT_VERSION, entries))
    }
    return result
  },
  templateId(info, catalogIds) {
    const family = info.family ?? CODEX_FAMILY.exec(info.id)?.[1] ?? 'sol'
    return newest(catalogIds.filter(id => id !== info.id && id.endsWith(`-${family}`) && /^gpt-\d/.test(id)))
  },
  toModel(info, template) {
    return withMeta(info, template, { maxTokens: Math.min(template.maxTokens, info.contextWindow ?? template.contextWindow) })
  },
}

// ── OpenAI API `GET /v1/models` (API key) ──────────────────────────────────

/** Chat families the adapter can derive metadata for (decision E2). */
const OPENAI_FAMILY = /^(?:gpt-(\d+(?:\.\d+)?)(?:-(mini|nano|pro|sol|terra|luna|astra|codex))?|o(\d+)(?:-(mini|pro))?)$/

export function parseOpenAIModelsResponse(body: unknown): LiveModelInfo[] {
  const data = asRecord(body)?.data
  if (!Array.isArray(data)) throw new Error('unexpected /v1/models answer: no data array')
  const out: LiveModelInfo[] = []
  const seen = new Set<string>()
  let unsafe = 0
  for (const raw of data) {
    const entry = asRecord(raw)
    const id = typeof entry?.id === 'string' ? entry.id.trim() : ''
    if (!entry || !id || seen.has(id)) continue
    // Review P0-N1: an id of an unsafe shape is dropped and only counted.
    if (!isSafeModelId(id)) {
      unsafe++
      continue
    }
    seen.add(id)
    const fam = OPENAI_FAMILY.exec(id)
    const family = fam ? (fam[1] !== undefined ? `gpt${fam[2] ? `-${fam[2]}` : ''}` : `o${fam[4] ? `-${fam[4]}` : ''}`) : undefined
    // The list carries no metadata; everything else comes from the template.
    out.push({ id, name: id, reasoning: false, thinkingOnly: false, imageInput: true, ...(family && { family }) })
  }
  return noteUnsafeIds(out, unsafe)
}

const openaiAdapter: LiveModelAdapter = {
  id: 'openai',
  async fetchModels(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const url = `${base.endsWith('/v1') ? base : `${base}/v1`}/models`
    const body = await getJson(url, { Authorization: `Bearer ${ctx.token}` }, ctx)
    const models = parseOrThrow(() => parseOpenAIModelsResponse(body), url)
    assertListNotEmpty(models, hostOf(url))
    return models
  },
  filter(models, ctx) {
    return genericFilter(models, ctx)
  },
  templateId(info, catalogIds) {
    const family = info.family
    if (!family) return undefined
    const [kind, variant] = family.split('-') as [string, string | undefined]
    const pattern = kind === 'gpt'
      ? new RegExp(`^gpt-\\d+(?:\\.\\d+)?${variant ? `-${variant}` : ''}$`)
      : new RegExp(`^o\\d+${variant ? `-${variant}` : ''}$`)
    return newest(catalogIds.filter(id => id !== info.id && pattern.test(id)))
  },
  toModel(info, template) {
    // No live metadata at all: the template supplies everything but id/name.
    return { ...template, id: info.id, name: info.name, cost: { ...template.cost } }
  },
}

export const LIVE_MODEL_ADAPTERS: Record<LiveModelAdapterId, LiveModelAdapter> = {
  'kimi-coding': kimiAdapter,
  anthropic: anthropicAdapter,
  'openai-codex': codexAdapter,
  openai: openaiAdapter,
}

export function getLiveModelAdapter(id: string | undefined): LiveModelAdapter | undefined {
  return id ? LIVE_MODEL_ADAPTERS[id as LiveModelAdapterId] : undefined
}
