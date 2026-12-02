/**
 * Vision policy for the outgoing context (read_file vision fix, 2026-11-30).
 *
 * Applied in transformContext of the chat/persona runtime and of tasks, right
 * before a request leaves the process:
 *
 * 1. Context cost: only the newest `maxImagesInContext` images of tool results
 *    stay as images; older ones become a short text note (re-read to see it).
 * 2. A target model WITH vision gets the images unchanged.
 * 3. A target model WITHOUT vision gets, per image, a description from a
 *    configurable vision model (default: local Ollama qwen3.8:27b-mlx, kept
 *    loaded permanently on the Mac Studio; gemma4:31b-mlx is the documented
 *    alternative but loads ~20 GB extra), clearly
 *    labelled "[Bildbeschreibung durch <modell>, nicht das Original]". Without
 *    this, pi-ai silently replaces the image by "(image omitted …)" and
 *    Ollama text models reject or ignore images.
 *
 * Vision detection (first hit wins):
 *   settings.json vision.models[<id>] (operator override)
 *   → Ollama providers: /api/show `capabilities` contains "vision" (cached;
 *     failures cached briefly and treated as "no vision")
 *   → live model list (`imageInput`, Kimi/OpenAI live adapters)
 *   → pi-ai catalog entry of the provider type (`input`)
 *   → provider type anthropic / anthropic-oauth / google: vision
 *   → unknown: NO vision. The generic model build in provider-config.ts
 *     claims ['text','image'] for every model, so the built model's `input`
 *     is no evidence (review finding 2). A labelled description is the safe
 *     side; an operator override turns images on for such a model.
 * Images are only sent when the decision says vision AND the transport model
 * lists 'image' in `input` — pi-ai's serializers drop images otherwise, so a
 * description is the only way the model learns anything (review finding 3).
 *
 * Settings (settings.json, all optional):
 *   "vision": { "fallbackModel": "qwen3.8:27b-mlx", "fallbackBaseUrl": "http://host:11434",
 *               "timeoutMs": 120000, "totalBudgetMs": 240000, "allowRemoteFallback": false,
 *               "maxImagesInContext": 6, "models": { "<model id>": false } }
 * Env overrides (win over settings.json): OFFTANGENT_VISION_FALLBACK_MODEL,
 * OFFTANGENT_VISION_FALLBACK_URL.
 * Without fallbackBaseUrl the first native Ollama provider's base URL is used.
 *
 * Never throws: a failing fallback yields a labelled error text, the turn goes on.
 */
import crypto from 'node:crypto'
import type { Api, Model } from '@earendil-works/pi-ai'
import { loadConfig } from './config.js'
import { getLiveModelInfo } from './kimi-live-models.js'
import { findPiAiCatalogModel, loadProviders } from './provider-config.js'
import type { ProviderConfig } from './provider-config.js'

export const DEFAULT_VISION_FALLBACK_MODEL = 'qwen3.8:27b-mlx'
/** Documented alternative (same result in the 2026-11-30 comparison, but not kept loaded). */
export const ALT_VISION_FALLBACK_MODEL = 'gemma4:31b-mlx'
export const DEFAULT_MAX_IMAGES_IN_CONTEXT = 6
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_TOTAL_BUDGET_MS = 240_000
const VISION_PROVIDER_TYPES = new Set<string>(['anthropic', 'anthropic-oauth', 'google'])
const CAPS_TTL_MS = 10 * 60_000
/** Failed /api/show probes are not repeated for this long (review finding 7). */
const CAPS_FAIL_TTL_MS = 60_000
const DESCRIPTION_CACHE_MAX = 128

const OLLAMA_PROVIDER_TYPES = new Set(['ollama', 'ollama-native', 'ollama-local', 'ollama-cloud'])

export interface VisionSettings {
  fallbackModel: string
  fallbackBaseUrl: string
  timeoutMs: number
  /** Wall-clock budget for all descriptions of one context build (review finding 5). */
  totalBudgetMs: number
  /** Allow a fallback endpoint outside the private network (default false). */
  allowRemoteFallback: boolean
  maxImagesInContext: number
  models: Record<string, boolean>
}

export function loadVisionSettings(): VisionSettings {
  let raw: Partial<VisionSettings> = {}
  try {
    const s = loadConfig<{ vision?: Partial<VisionSettings> }>('settings.json')
    if (s?.vision && typeof s.vision === 'object') raw = s.vision
  } catch { /* defaults */ }
  const envModel = process.env.OFFTANGENT_VISION_FALLBACK_MODEL?.trim()
  const envUrl = process.env.OFFTANGENT_VISION_FALLBACK_URL?.trim()
  if (envModel) raw = { ...raw, fallbackModel: envModel }
  if (envUrl) raw = { ...raw, fallbackBaseUrl: envUrl }
  return {
    fallbackModel: typeof raw.fallbackModel === 'string' && raw.fallbackModel.trim() ? raw.fallbackModel.trim() : DEFAULT_VISION_FALLBACK_MODEL,
    fallbackBaseUrl: typeof raw.fallbackBaseUrl === 'string' && raw.fallbackBaseUrl.trim() ? ollamaNativeBase(raw.fallbackBaseUrl) : defaultOllamaBase(),
    timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : DEFAULT_TIMEOUT_MS,
    totalBudgetMs: typeof raw.totalBudgetMs === 'number' && raw.totalBudgetMs > 0 ? raw.totalBudgetMs : DEFAULT_TOTAL_BUDGET_MS,
    allowRemoteFallback: raw.allowRemoteFallback === true,
    maxImagesInContext: typeof raw.maxImagesInContext === 'number' && raw.maxImagesInContext >= 0 ? Math.floor(raw.maxImagesInContext) : DEFAULT_MAX_IMAGES_IN_CONTEXT,
    models: raw.models && typeof raw.models === 'object' ? raw.models : {},
  }
}

function ollamaNativeBase(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
}

function defaultOllamaBase(): string {
  try {
    const providers = loadProviders().providers
    const p = providers.find(x => x.providerType === 'ollama-native') ?? providers.find(x => OLLAMA_PROVIDER_TYPES.has(x.providerType))
    if (p?.baseUrl) return ollamaNativeBase(p.baseUrl)
  } catch { /* none configured */ }
  return 'http://localhost:11434'
}

// ── Vision detection ──────────────────────────────────────────────────

export type VisionSource = 'override' | 'ollama-show' | 'ollama-show-failed' | 'live' | 'catalog' | 'provider-type' | 'unknown'
export interface VisionDecision { vision: boolean; source: VisionSource }

type FetchFn = typeof fetch
const capsCache = new Map<string, { caps: string[]; at: number } | { error: string; at: number }>()

/** Test hook. */
export function clearVisionCaches(): void {
  capsCache.clear()
  descriptionCache.clear()
  pendingDescriptions.clear()
  failedDescriptions.clear()
}

export async function ollamaCapabilities(
  baseUrl: string,
  model: string,
  fetchFn: FetchFn = fetch,
  now = Date.now(),
  options: { apiKey?: string; signal?: AbortSignal } = {},
): Promise<string[]> {
  const key = `${baseUrl}\n${model}`
  const hit = capsCache.get(key)
  if (hit && 'caps' in hit && now - hit.at < CAPS_TTL_MS) return hit.caps
  if (hit && 'error' in hit && now - hit.at < CAPS_FAIL_TTL_MS) throw new Error(`${hit.error} (cached)`)
  const timeout = AbortSignal.timeout(10_000)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`
  try {
    const res = await fetchFn(`${baseUrl}/api/show`, {
      method: 'POST', headers,
      body: JSON.stringify({ model }), signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    })
    if (!res.ok) throw new Error(`api/show HTTP ${res.status}`)
    const body = await res.json() as { capabilities?: unknown }
    const caps = Array.isArray(body.capabilities) ? body.capabilities.filter((c): c is string => typeof c === 'string') : []
    capsCache.set(key, { caps, at: now })
    return caps
  } catch (err) {
    // A caller abort says nothing about the model: do not cache it.
    if (!options.signal?.aborted) capsCache.set(key, { error: (err as Error).message?.slice(0, 120) ?? 'error', at: now })
    throw err
  }
}

export async function resolveModelVision(
  model: Pick<Model<Api>, 'id' | 'input'>,
  provider: VisionProvider | undefined,
  options: { settings?: VisionSettings; fetchFn?: FetchFn; signal?: AbortSignal } = {},
): Promise<VisionDecision> {
  const settings = options.settings ?? loadVisionSettings()
  const override = settings.models[model.id]
  if (typeof override === 'boolean') return { vision: override, source: 'override' }
  if (provider && OLLAMA_PROVIDER_TYPES.has(provider.providerType) && provider.baseUrl) {
    try {
      const caps = await ollamaCapabilities(ollamaNativeBase(provider.baseUrl), model.id, options.fetchFn, Date.now(), { apiKey: provider.apiKey || undefined, signal: options.signal })
      return { vision: caps.includes('vision'), source: 'ollama-show' }
    } catch (err) {
      if (options.signal?.aborted) throw err
      // Unknown: a text description is the safe side (an image sent to a
      // text-only Ollama model fails the request).
      return { vision: false, source: 'ollama-show-failed' }
    }
  }
  if (provider) {
    try {
      const info = getLiveModelInfo(provider.id, model.id)
      if (info && typeof info.imageInput === 'boolean') return { vision: info.imageInput, source: 'live' }
    } catch { /* no live list */ }
  }
  const catalog = provider ? findPiAiCatalogModel(provider.providerType, model.id) : undefined
  if (catalog) return { vision: Array.isArray(catalog.input) && catalog.input.includes('image'), source: 'catalog' }
  // Every chat model of these API families takes images (Claude 3+, Gemini).
  if (provider && VISION_PROVIDER_TYPES.has(provider.providerType)) return { vision: true, source: 'provider-type' }
  return { vision: false, source: 'unknown' }
}

/** Provider fields the policy reads (apiKey: Ollama-compatible endpoints behind auth). */
export type VisionProvider = Pick<ProviderConfig, 'id' | 'providerType' | 'baseUrl'> & { apiKey?: string }

// ── Fallback description ──────────────────────────────────────────────

const descriptionCache = new Map<string, string>()
/** Running requests, shared by concurrent callers (review finding 9). */
const pendingDescriptions = new Map<string, Promise<string>>()
/** Recent failures, not retried for FAIL_TTL_MS (review finding 5). */
const failedDescriptions = new Map<string, { error: string; at: number }>()
const DESCRIPTION_FAIL_TTL_MS = 60_000

const PRIVATE_HOST = /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[?::1\]?|[a-z0-9-]+|[a-z0-9.-]+\.(local|lan|internal|home\.arpa))$/i

/**
 * Review finding 1 (privacy): the fallback gets the raw image and its
 * context. It may only go to a model on a private network address that is
 * not an Ollama cloud proxy model. A remote endpoint needs the explicit
 * setting `allowRemoteFallback`, and even then never for a turn whose own
 * model is local (that turn's data must not leave the network).
 */
export function fallbackPrivacyBlock(settings: VisionSettings, targetLocal: boolean): string | null {
  let host = ''
  try { host = new URL(settings.fallbackBaseUrl).hostname } catch { return 'Fallback-URL ungueltig' }
  const cloudModel = /(^|[:-])cloud$/i.test(settings.fallbackModel)
  const local = PRIVATE_HOST.test(host) && !cloudModel
  if (local) return null
  if (!settings.allowRemoteFallback) return `Fallback ${settings.fallbackModel} @ ${host} ist nicht lokal; Fernzugriff nicht freigegeben (vision.allowRemoteFallback)`
  if (targetLocal) return `Fallback ${settings.fallbackModel} @ ${host} ist nicht lokal, das Gespraechsmodell aber lokal: Bild bleibt im Netz`
  return null
}

// qwen3.8 tends to long, over-confident answers: ask for a short factual
// description and an explicit statement of uncertainty.
const DESCRIBE_PROMPT =
  'Beschreibe dieses Bild knapp und sachlich (hoechstens 8 Saetze oder Stichpunkte) fuer jemanden, der es nicht sehen kann. ' +
  'Gib sichtbaren Text woertlich in Anfuehrungszeichen wieder. Nenne Hintergrund- und Vordergrundfarben, Formen, Anordnung; ' +
  'bei Diagrammen Achsen, Beschriftungen und Werte. Keine Deutung, keine Vermutungen als Tatsachen, keine Einleitung. ' +
  'Schliesse mit einer Zeile "Unsicher:" und nenne dort, was du nicht sicher erkennst (Zaehlungen, kleine Schrift, Details); ' +
  'wenn nichts unsicher ist, schreibe "Unsicher: nichts". Antworte auf Deutsch.'

export function visionLabel(model: string): string {
  return `[Bildbeschreibung durch ${model}, nicht das Original]`
}

export async function describeImage(
  image: { data: string; mimeType: string },
  settings: VisionSettings,
  options: { context?: string; fetchFn?: FetchFn; signal?: AbortSignal; timeoutMs?: number; now?: number } = {},
): Promise<string> {
  const prompt = options.context ? `${DESCRIBE_PROMPT}\nKontext: ${options.context.slice(0, 300)}` : DESCRIBE_PROMPT
  // Review finding 8: endpoint, model, image and prompt all shape the answer.
  const key = crypto.createHash('sha256')
    .update(settings.fallbackBaseUrl).update('\0').update(settings.fallbackModel).update('\0')
    .update(prompt).update('\0').update(image.data).digest('hex')
  const cached = descriptionCache.get(key)
  if (cached !== undefined) return cached
  const now = options.now ?? Date.now()
  const failed = failedDescriptions.get(key)
  if (failed && now - failed.at < DESCRIPTION_FAIL_TTL_MS) throw new Error(`${failed.error} (vor ${Math.round((now - failed.at) / 1000)} s, wird nicht wiederholt)`)
  options.signal?.throwIfAborted()
  let pending = pendingDescriptions.get(key)
  if (!pending) {
    // The shared request is bounded by its own timeout only, so one
    // caller's abort cannot fail a concurrent caller; each caller stops
    // waiting on its own signal below.
    pending = requestDescription(image, prompt, settings, options.fetchFn ?? fetch, options.timeoutMs ?? settings.timeoutMs)
      .then((text) => {
        if (descriptionCache.size >= DESCRIPTION_CACHE_MAX) {
          const oldest = descriptionCache.keys().next().value
          if (oldest !== undefined) descriptionCache.delete(oldest)
        }
        descriptionCache.set(key, text)
        failedDescriptions.delete(key)
        return text
      }, (err: unknown) => {
        if (failedDescriptions.size >= DESCRIPTION_CACHE_MAX) failedDescriptions.clear()
        failedDescriptions.set(key, { error: ((err as Error)?.message ?? 'Fehler').slice(0, 200), at: Date.now() })
        throw err
      })
      .finally(() => pendingDescriptions.delete(key))
    pendingDescriptions.set(key, pending)
  }
  if (!options.signal) return pending
  const signal = options.signal
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    pending!.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function requestDescription(
  image: { data: string; mimeType: string },
  prompt: string,
  settings: VisionSettings,
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<string> {
  const res = await fetchFn(`${settings.fallbackBaseUrl}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model: settings.fallbackModel, stream: false, think: false,
      messages: [{ role: 'user', content: prompt, images: [image.data] }],
      options: { temperature: 0.2 },
    }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`.trim())
  }
  const body = await res.json() as { message?: { content?: unknown } }
  const text = typeof body.message?.content === 'string' ? body.message.content.trim() : ''
  if (!text) throw new Error('leere Beschreibung')
  return text
}

// ── Context transform ─────────────────────────────────────────────────

interface Block { type?: string; text?: unknown; data?: unknown; mimeType?: unknown }
interface Msg { role?: string; content?: unknown }

function isImage(b: unknown): b is { type: 'image'; data: string; mimeType: string } {
  return !!b && typeof b === 'object' && (b as Block).type === 'image' && typeof (b as Block).data === 'string'
}

export const OLD_IMAGE_NOTE = '[Bild aus Kontext entfernt (aelteres Bild, Kontextkosten); bei Bedarf die Datei erneut mit read_file lesen]'

export interface VisionPolicyResult<T> {
  messages: T[]
  decision: VisionDecision | null
  described: number
  failed: number
  dropped: number
  /** Vision decided, but the transport model cannot carry images (described instead). */
  transportBlocked?: boolean
}

/**
 * Pure apart from the fallback call. Unchanged messages are returned by
 * reference; the caller's array is never mutated.
 */
export async function applyVisionPolicy<T>(
  messages: readonly T[],
  target: { model: Pick<Model<Api>, 'id' | 'input'>; provider?: VisionProvider },
  options: { settings?: VisionSettings; fetchFn?: FetchFn; signal?: AbortSignal } = {},
): Promise<VisionPolicyResult<T>> {
  const result: VisionPolicyResult<T> = { messages: messages as T[], decision: null, described: 0, failed: 0, dropped: 0 }
  // Cheap scan first: the common case (no images) allocates nothing.
  const positions: Array<{ m: number; b: number; tool: boolean }> = []
  messages.forEach((raw, m) => {
    const msg = raw as unknown as Msg
    if (!Array.isArray(msg?.content)) return
    msg.content.forEach((b, i) => { if (isImage(b)) positions.push({ m, b: i, tool: msg.role === 'toolResult' }) })
  })
  if (positions.length === 0) return result

  const settings = options.settings ?? loadVisionSettings()
  const replace = new Map<number, Map<number, unknown>>()
  const put = (m: number, b: number, block: unknown) => {
    let inner = replace.get(m)
    if (!inner) { inner = new Map(); replace.set(m, inner) }
    inner.set(b, block)
  }

  // 1. Context cost: keep only the newest N tool-result images.
  const toolImages = positions.filter(p => p.tool)
  const dropCount = Math.max(0, toolImages.length - settings.maxImagesInContext)
  const dropped = new Set(toolImages.slice(0, dropCount))
  for (const p of dropped) put(p.m, p.b, { type: 'text', text: OLD_IMAGE_NOTE })
  result.dropped = dropped.size

  // 2./3. Vision or fallback for the rest.
  const remaining = positions.filter(p => !dropped.has(p))
  if (remaining.length > 0) {
    const decision = await resolveModelVision(target.model, target.provider, { settings, fetchFn: options.fetchFn, signal: options.signal })
    result.decision = decision
    // Review finding 3: pi-ai drops images for a model whose `input` lacks
    // 'image', whatever the decision says. Then a description is the only way.
    const transportTakesImages = Array.isArray(target.model.input) && target.model.input.includes('image')
    if (decision.vision && !transportTakesImages) result.transportBlocked = true
    if (!decision.vision || !transportTakesImages) {
      const blocked = fallbackPrivacyBlock(settings, isLocalTarget(target.provider))
      const deadline = Date.now() + settings.totalBudgetMs
      for (const p of remaining) {
        // Review finding 4: stop at once when the turn/task is cancelled.
        options.signal?.throwIfAborted()
        const left = deadline - Date.now()
        if (blocked || left <= 0) {
          const why = blocked ?? `Zeitbudget fuer Bildbeschreibungen (${Math.round(settings.totalBudgetMs / 1000)} s) aufgebraucht`
          put(p.m, p.b, { type: 'text', text: `[Bild nicht sichtbar: ${target.model.id} hat keine Bildeingabe, und es gibt keine Bildbeschreibung (${why}).]` })
          result.failed++
          continue
        }
        const msg = messages[p.m] as unknown as Msg
        const blocks = msg.content as unknown[]
        const image = blocks[p.b] as { data: string; mimeType: string }
        const context = blocks.slice(0, p.b).map(b => (b as Block)?.type === 'text' && typeof (b as Block).text === 'string' ? (b as Block).text as string : '').filter(Boolean).pop()
        let text: string
        try {
          const description = await describeImage(image, settings, { context, fetchFn: options.fetchFn, signal: options.signal, timeoutMs: Math.min(settings.timeoutMs, left) })
          text = `${visionLabel(settings.fallbackModel)}\n${description}`
          result.described++
        } catch (err) {
          if (options.signal?.aborted) throw err
          text = `[Bild nicht sichtbar: ${target.model.id} hat keine Bildeingabe, und die Bildbeschreibung durch ${settings.fallbackModel} ist fehlgeschlagen (${(err as Error).message?.slice(0, 160) ?? 'unbekannter Fehler'}).]`
          result.failed++
        }
        put(p.m, p.b, { type: 'text', text })
      }
    }
  }

  if (replace.size === 0) return result
  result.messages = messages.map((raw, m) => {
    const inner = replace.get(m)
    if (!inner) return raw
    const msg = raw as unknown as Msg
    const content = (msg.content as unknown[]).map((b, i) => inner.has(i) ? inner.get(i) : b)
    return { ...(raw as object), content } as T
  })
  return result
}

/** A target on a local/private Ollama endpoint: its data must stay in the network. */
function isLocalTarget(provider: VisionProvider | undefined): boolean {
  if (!provider || !OLLAMA_PROVIDER_TYPES.has(provider.providerType) || provider.providerType === 'ollama-cloud') return false
  try { return PRIVATE_HOST.test(new URL(provider.baseUrl).hostname) } catch { return false }
}

/**
 * Replace image data by a short marker for persistence (chat_messages
 * metadata, tool_calls log). The live context keeps the real image.
 */
export function stripImageData<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  const r = value as unknown as { content?: unknown }
  if (!Array.isArray(r.content) || !r.content.some(isImage)) return value
  return {
    ...(value as object),
    content: r.content.map(b => isImage(b) ? { type: 'text', text: `[image ${b.mimeType}, ${Math.round(b.data.length * 3 / 4)} bytes: sent to the model, not stored]` } : b),
  } as T
}
