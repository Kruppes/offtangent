import fs from 'node:fs'
import { withSafetyFilterSignal } from './safety-filter-signal.js'
import path from 'node:path'
import crypto from 'node:crypto'
import type { Api, Model, ModelAuth, OAuthAuth, OAuthCredential, Transport } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai'
import { streamSimple } from './pi-models.js'
import { loadRetryPolicy } from './turn-retry.js'
import type { RetryPolicy } from './turn-retry.js'
import { isLocalUrl } from './local-endpoint.js'
import { guardStream } from './request-overflow-guard.js'
import { OLLAMA_CHAT_API } from './ollama-native/chat-stream.js'
import { streamNativeOllama } from './ollama-native/native-request.js'
import type { ContextWindowChoice, OllamaModelFacts } from './ollama-native/context-window.js'
import { isValidNumCtxBaseline } from './ollama-native/context-window.js'
import { getBuiltinModels as getPiAiModels } from '@earendil-works/pi-ai/providers/all'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type { OAuthCredentials } from '@earendil-works/pi-ai/oauth'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { githubCopilotProvider } from '@earendil-works/pi-ai/providers/github-copilot'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import {
  KIMI_CODING_OAUTH_MODEL_PROVIDER,
  KIMI_CODING_REGIONS,
  createKimiCodingOAuth,
  kimiCliIdentityHeaders,
  kimiCodingRegionForBaseUrl,
  kimiCodingRegionOfCredential,
  redactSecrets,
  requireKimiCodingRegionOfCredential,
} from './kimi-coding-oauth.js'
import { getConfigDir, ensureConfigTemplates, loadConfig } from './config.js'
import { fsyncDirectory } from './fs-durable.js'
import { enforceThinkingOnly, getLiveModelInfo } from './kimi-live-models.js'
import { getLiveModelAdapter } from './live-model-adapters.js'
import type { LiveModelAdapterId } from './live-model-adapters.js'
// Type-only: `data-policy.ts` reads providers.json through this module, so a
// value import would be a runtime cycle.
import type { DataPolicyInput } from './data-policy.js'
import { encrypt, decrypt, isEncrypted, maskApiKey } from './encryption.js'
import { loadHeuristics } from './heuristics.js'
import {
  applySystemPromptCacheBreakpoint,
  isAnthropicMessagesApi,
  isOpenAIResponsesApi,
  loadPromptCacheSettings,
  splitSystemPromptAtCacheMarker,
} from './prompt-cache.js'
import type { PromptCacheSettings } from './prompt-cache.js'

/**
 * Claude Code CLI version to advertise in the user-agent header for Anthropic
 * requests. This ensures Anthropic treats requests as coming from a Claude Code
 * client; the API rejects too-old versions with HTTP 400
 * `claude_code_version_too_old` (e.g. `claude-fable-5-1` requires >= 2.1.251,
 * `claude-fable-5-2` requires >= 2.1.290).
 *
 * MUST stay in sync with pi-ai's `dist/api/anthropic-messages.js`
 * `claudeCodeVersion` — pi-ai does not export the value, so we duplicate it
 * here and guard the duplication with a drift test
 * (provider-config.claude-version.test.ts). Re-check on every pi-ai bump.
 */
export const CLAUDE_CODE_VERSION = '2.1.322'

/**
 * Supported provider types with presets
 */
export type ProviderType =
  | 'openai' | 'anthropic' | 'mistral' | 'ollama' | 'ollama-native' | 'openrouter' | 'deepseek' | 'kimi' | 'kimi-coding' | 'minimax' | 'zai' | 'zai-coding' | 'xai' | 'opencode-go' | 'opencode-zen' | 'openai-compatible' | 'google'
  // Legacy aliases kept for migration
  | 'ollama-local' | 'ollama-cloud'
  | 'openai-codex' | 'github-copilot' | 'anthropic-oauth' | 'kimi-coding-oauth'

export type AuthMethod = 'api-key' | 'oauth'
export type TextVerbosity = 'low' | 'medium' | 'high'
export type ProviderTransport = Transport

/**
 * System-prompt size profile for a provider.
 *
 * - `'full'` (default): the complete system prompt — identical to the
 *   behavior before this field existed. Absent field ≡ `'full'`.
 * - `'slim'`: a reduced prompt for slow/local providers (e.g. an Ollama
 *   server whose prompt evaluation runs at a few hundred tokens per second).
 *   Slim keeps all core knowledge (SOUL.md, AGENTS.md, MEMORY.md, user
 *   profile, tools overview) but only injects 1 recent daily file instead of
 *   3 and drops the wiki page listing and the docs discovery block.
 */
export type PromptProfile = 'full' | 'slim'

/**
 * Prompt-assembly knobs derived from a {@link PromptProfile}. Consumed by
 * `AgentRuntime.buildSystemPrompt()` and forwarded to `assembleSystemPrompt`.
 */
export interface PromptProfileOptions {
  /** Number of recent daily memory files injected into the prompt. */
  recentDays: number
  /** Whether the `<wiki_pages>` listing is included. */
  includeWikiPages: boolean
  /** Whether the `<axiom_docs>` discovery block is included. */
  includeAxiomDocs: boolean
}

/**
 * Map a provider's `promptProfile` to concrete prompt-assembly options.
 * `undefined` and `'full'` both resolve to the historical defaults, so
 * providers without the field keep producing a byte-identical prompt.
 */
export function resolvePromptProfileOptions(profile?: PromptProfile): PromptProfileOptions {
  if (profile === 'slim') {
    return { recentDays: 1, includeWikiPages: false, includeAxiomDocs: false }
  }
  // The lookback window is a heuristic (`heuristics.recentMemory.days`) so it
  // can be lowered without a deploy. The token cost of the block is bounded by
  // `heuristics.recentMemory.maxChars` regardless of this value.
  return {
    recentDays: loadHeuristics().recentMemory.days,
    includeWikiPages: true,
    includeAxiomDocs: true,
  }
}

export interface ProviderTypePreset {
  type: ProviderType
  label: string
  description?: string
  apiType: string // pi-ai API type (used for api-key providers)
  providerName: string
  baseUrl: string
  requiresApiKey: boolean
  urlEditable: boolean
  piAiProvider: string | null // maps to pi-ai KnownProvider for model lookup
  authMethod: AuthMethod
  oauthProviderId?: string // pi-ai OAuth provider ID
  /**
   * Provider-specific extra configuration fields beyond the common ones
   * (name/apiKey/baseUrl/models). Declared per preset so new providers can
   * add bespoke inputs (e.g. OpenCode Go's quota-dashboard credentials)
   * without growing `ProviderConfig` with provider-specific properties. The
   * values are stored in `ProviderConfig.extraFields`; fields marked `secret`
   * are encrypted at rest and never returned to the client.
   */
  extraFields?: ProviderExtraFieldDef[]
  /**
   * When true, `buildModel()` returns the pi-ai catalog model verbatim
   * (per-model `api`, `baseUrl`, cost, limits) instead of the generic build
   * that pins every model to the preset's single `apiType`. Required for
   * gateways like OpenCode Zen/Go whose models span multiple wire APIs
   * (openai-completions, anthropic-messages, google, responses) under one
   * provider entry.
   */
  resolveModelsFromCatalog?: boolean
  /**
   * Display-only hint: group this preset under "Subscription / OAuth" in the
   * UI even though it authenticates with an API key (e.g. OpenCode Go is a
   * flat-fee subscription that issues an API key rather than using OAuth).
   * Does not affect the auth flow — `authMethod` still drives that.
   */
  subscription?: boolean
  /**
   * When true, the Add Model dialog lists models fetched live from the
   * provider's own `/models` endpoint (using the stored baseUrl + apiKey)
   * instead of the static pi-ai catalog. The live list replaces the curated
   * one; the curated `getAvailableModels()` result is only used as an offline
   * fallback when the live fetch fails. Suitable for gateways whose catalog
   * changes frequently and is authoritative at the source (e.g. OpenRouter).
   */
  dynamicCatalog?: boolean
  /**
   * Live model discovery on top of the bundled pi-ai catalog: the backend
   * periodically reads the provider's own model list (`kimi-coding`:
   * `GET {region}/coding/v1/models`), records new ids in `knownModels` and
   * resolves ids without a catalog entry from the live metadata. Unlike
   * `dynamicCatalog` the catalog stays authoritative for the models it knows;
   * nothing is copied into `provider.models` (which stays the user override).
   * The value names the adapter in live-model-adapters.ts (`kimi-coding`,
   * `anthropic`, `openai-codex`, `openai`).
   */
  liveModels?: LiveModelAdapterId
  /**
   * Closed list of official endpoints for a preset with a fixed URL
   * (`urlEditable: false`) that is served from more than one region, e.g.
   * the Kimi coding plan (China `api.kimi.com` vs. international
   * `api.kimi.ai`). The UI renders a region picker instead of a free URL
   * field; any other URL is rejected on save and replaced by `baseUrl` (the
   * default) on load. For catalog-resolved presets, `buildModel()` applies
   * the selected URL to the catalog model, whose own `baseUrl` is fixed.
   */
  baseUrlOptions?: ProviderBaseUrlOption[]
}

/** One selectable official endpoint of a multi-region preset. */
export interface ProviderBaseUrlOption {
  url: string
  /** Default English label (UIs may localize). */
  label: string
}

export interface AvailableModel {
  id: string
  name: string
  contextWindow?: number
  /** USD per 1M tokens. */
  cost?: { input: number; output: number }
}

/**
 * Declarative definition of one provider-specific extra configuration field.
 * Rendered generically by the UI and persisted into `ProviderConfig.extraFields`.
 */
export interface ProviderExtraFieldDef {
  /** Stable key within the provider type (also the storage key). */
  key: string
  /** Default English label (UIs may localize via an i18n override). */
  label: string
  /** Encrypt at rest and never return the value to the client. */
  secret?: boolean
  required?: boolean
  placeholder?: string
  hint?: string
}

export const PROVIDER_TYPE_PRESETS: Record<ProviderType, ProviderTypePreset> = {
  // ── API Key providers ──
  openai: {
    type: 'openai',
    label: 'OpenAI',
    apiType: 'openai-completions',
    providerName: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'openai',
    authMethod: 'api-key',
    liveModels: 'openai',
  },
  anthropic: {
    type: 'anthropic',
    label: 'Anthropic',
    apiType: 'anthropic-messages',
    providerName: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'anthropic',
    authMethod: 'api-key',
  },
  mistral: {
    type: 'mistral',
    label: 'Mistral',
    apiType: 'mistral-conversations',
    providerName: 'mistral',
    baseUrl: 'https://api.mistral.ai',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'mistral',
    authMethod: 'api-key',
  },
  'ollama': {
    type: 'ollama',
    label: 'Ollama',
    apiType: 'openai-completions',
    providerName: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    requiresApiKey: false,
    urlEditable: true,
    piAiProvider: null,
    authMethod: 'api-key',
  },
  // Native Ollama /api/chat (plan 2026-10-05-ollama-native-context): an
  // ADDITIONAL, explicitly chosen type. The `ollama` /v1 preset above is
  // untouched; only this type can carry a per-strand num_ctx.
  'ollama-native': {
    type: 'ollama-native',
    label: 'Ollama (native /api/chat)',
    apiType: 'ollama-chat',
    providerName: 'ollama-native',
    baseUrl: 'http://localhost:11434',
    requiresApiKey: false,
    urlEditable: true,
    piAiProvider: null,
    authMethod: 'api-key',
  },
  // Legacy aliases — map to 'ollama' so existing configs still load
  'ollama-local': {
    type: 'ollama',
    label: 'Ollama',
    apiType: 'openai-completions',
    providerName: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    requiresApiKey: false,
    urlEditable: true,
    piAiProvider: null,
    authMethod: 'api-key',
  },
  'ollama-cloud': {
    type: 'ollama',
    label: 'Ollama',
    apiType: 'openai-completions',
    providerName: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    requiresApiKey: false,
    urlEditable: true,
    piAiProvider: null,
    authMethod: 'api-key',
  },
  openrouter: {
    type: 'openrouter',
    label: 'OpenRouter',
    apiType: 'openai-completions',
    providerName: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'openrouter',
    authMethod: 'api-key',
    dynamicCatalog: true,
  },
  deepseek: {
    type: 'deepseek',
    label: 'DeepSeek',
    apiType: 'openai-completions',
    providerName: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'deepseek',
    authMethod: 'api-key',
  },
  kimi: {
    type: 'kimi',
    label: 'Kimi / Moonshot',
    description: 'Moonshot Platform (pay-as-you-go) — enter your platform API key',
    apiType: 'openai-completions',
    providerName: 'moonshotai',
    baseUrl: 'https://api.moonshot.ai/v1',
    requiresApiKey: true,
    urlEditable: false,
    // First-class: use pi-ai's maintained `moonshotai` catalog so Kimi K3 gets
    // correct thinking-level mapping, pricing, and auto-tracked new models —
    // the same treatment as the coding-plan preset below.
    piAiProvider: 'moonshotai',
    authMethod: 'api-key',
    resolveModelsFromCatalog: true,
  },
  // Kimi Coding plan (subscription). This preset uses a plan-scoped API key
  // against the dedicated coding endpoint (Anthropic-messages wire API),
  // distinct from the pay-per-token Moonshot Platform (`kimi` preset above).
  // Kimi Code also offers an OAuth device login (used by Moonshot's official
  // clients); this preset does not wire it up and covers the API-key path
  // only. The plan is served from two regions: China (`api.kimi.com`, the
  // default, so existing configs keep their endpoint) and international
  // (`api.kimi.ai`); a key only works in the region it was issued for.
  // Models (incl. Kimi K3) come from pi-ai's maintained `kimi-coding` catalog.
  'kimi-coding': {
    type: 'kimi-coding',
    label: 'Kimi Coding (Subscription)',
    description: 'Flat-rate Kimi coding plan — enter your plan API key',
    apiType: 'anthropic-messages',
    providerName: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding',
    requiresApiKey: true,
    urlEditable: false,
    baseUrlOptions: [
      { url: 'https://api.kimi.com/coding', label: 'China (kimi.com)' },
      { url: 'https://api.kimi.ai/coding', label: 'International (kimi.ai)' },
    ],
    piAiProvider: 'kimi-coding',
    authMethod: 'api-key',
    resolveModelsFromCatalog: true,
    liveModels: 'kimi-coding',
    subscription: true,
  },
  minimax: {
    type: 'minimax',
    label: 'MiniMax',
    apiType: 'anthropic-messages',
    providerName: 'minimax',
    baseUrl: 'https://api.minimax.io/anthropic',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'minimax',
    authMethod: 'api-key',
  },
  zai: {
    type: 'zai',
    label: 'z.ai',
    apiType: 'openai-completions',
    providerName: 'zai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'zai',
    authMethod: 'api-key',
  },
  'zai-coding': {
    type: 'zai-coding',
    label: 'z.ai (GLM Coding Plan)',
    description: 'z.ai GLM Coding Plan subscription (flat-fee, API-key based)',
    apiType: 'openai-completions',
    providerName: 'zai',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'zai',
    authMethod: 'api-key',
    subscription: true,
  },
  xai: {
    type: 'xai',
    label: 'xAI (Grok)',
    apiType: 'openai-completions',
    providerName: 'xai',
    baseUrl: 'https://api.x.ai/v1',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'xai',
    authMethod: 'api-key',
  },
  'opencode-go': {
    type: 'opencode-go',
    label: 'OpenCode Go',
    apiType: 'openai-completions',
    providerName: 'opencode-go',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'opencode-go',
    authMethod: 'api-key',
    resolveModelsFromCatalog: true,
    subscription: true,
    extraFields: [
      {
        key: 'workspaceId',
        label: 'Workspace ID',
        placeholder: 'e.g. 0a1b2c3d',
        hint: 'From your dashboard URL: opencode.ai/workspace/[id]/go',
      },
      {
        key: 'authCookie',
        label: 'Dashboard Auth Cookie',
        secret: true,
        hint: 'The authenticated dashboard cookie (the `auth=` prefix is optional). Used only to read your usage quota.',
      },
    ],
  },
  'opencode-zen': {
    type: 'opencode-zen',
    label: 'OpenCode Zen',
    description: 'Pay-as-you-go AI gateway by the OpenCode team',
    apiType: 'openai-completions',
    providerName: 'opencode',
    baseUrl: 'https://opencode.ai/zen/v1',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'opencode',
    authMethod: 'api-key',
    resolveModelsFromCatalog: true,
  },
  'openai-compatible': {
    type: 'openai-compatible',
    label: 'OpenAI-compatible (custom)',
    description: 'Any OpenAI-compatible API (NVIDIA NIM, LM Studio, vLLM, Cloudflare AI Gateway, …)',
    apiType: 'openai-completions',
    providerName: 'openai-compatible',
    baseUrl: '',
    requiresApiKey: false,
    urlEditable: true,
    piAiProvider: null,
    authMethod: 'api-key',
  },

  google: {
    type: 'google',
    label: 'Google Gemini',
    apiType: 'google-generative-ai',
    providerName: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresApiKey: true,
    urlEditable: false,
    piAiProvider: 'google',
    authMethod: 'api-key',
  },

  // ── OAuth / Subscription providers ──
  'openai-codex': {
    type: 'openai-codex',
    label: 'ChatGPT Plus/Pro (Codex)',
    apiType: 'openai-codex-responses',
    providerName: 'openai-codex',
    baseUrl: '',
    requiresApiKey: false,
    urlEditable: false,
    piAiProvider: 'openai-codex',
    authMethod: 'oauth',
    oauthProviderId: 'openai-codex',
    liveModels: 'openai-codex',
  },
  'github-copilot': {
    type: 'github-copilot',
    label: 'GitHub Copilot',
    apiType: 'openai-completions',
    providerName: 'github-copilot',
    baseUrl: '',
    requiresApiKey: false,
    urlEditable: false,
    piAiProvider: 'github-copilot',
    authMethod: 'oauth',
    oauthProviderId: 'github-copilot',
  },
  'anthropic-oauth': {
    type: 'anthropic-oauth',
    label: 'Anthropic (Claude Pro/Max)',
    apiType: 'anthropic-messages',
    providerName: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    requiresApiKey: false,
    urlEditable: false,
    piAiProvider: 'anthropic',
    authMethod: 'oauth',
    oauthProviderId: 'anthropic',
    liveModels: 'anthropic',
  },
  // Kimi Code subscription signed in with OAuth (device code) instead of a
  // plan API key. A separate type, like anthropic / anthropic-oauth, because
  // the auth method is a property of the preset everywhere (form, OAuth
  // routes, refresh, quota); existing `kimi-coding` API-key providers keep
  // their type and behaviour unchanged. The region picked at login fixes the
  // auth host AND the API base together (see kimi-coding-oauth.ts). The
  // token is sent as `Authorization: Bearer` to the same Anthropic-messages
  // endpoint `/coding` the plan key uses (pi-ai's contract).
  'kimi-coding-oauth': {
    type: 'kimi-coding-oauth',
    label: 'Kimi Code (Subscription, OAuth)',
    description: 'Sign in with your Kimi Code account (device code)',
    apiType: 'anthropic-messages',
    providerName: KIMI_CODING_OAUTH_MODEL_PROVIDER,
    baseUrl: KIMI_CODING_REGIONS.cn.apiBaseUrl,
    requiresApiKey: false,
    urlEditable: false,
    baseUrlOptions: [
      { url: KIMI_CODING_REGIONS.cn.apiBaseUrl, label: 'China (kimi.com)' },
      { url: KIMI_CODING_REGIONS.intl.apiBaseUrl, label: 'International (kimi.ai)' },
    ],
    piAiProvider: 'kimi-coding',
    authMethod: 'oauth',
    oauthProviderId: 'kimi-coding',
    liveModels: 'kimi-coding',
    subscription: true,
  },
}

/**
 * Anthropic models newer than pi-ai 0.87.1. Shared by both Anthropic provider
 * types (api key and Claude subscription): the metadata belongs to the model,
 * not to the authentication. Since the 1.0.0 pin the pi-ai catalog has Sonnet
 * 5.5 too, so the subscription type resolves it from the catalog in
 * buildModel() with this entry's thinking map + compat layered on top; the
 * api-key type builds on the generic path and reads this override alone.
 */
const ANTHROPIC_MODEL_OVERRIDES: ProviderModelConfig[] = [
  // Introductory pricing ($2 in / $10 out per MTok) runs through Aug 31, 2026;
  // standard pricing afterwards is $3 in / $15 out (cacheRead $0.30, cacheWrite $3.75).
  // https://docs.claude.com/en/docs/about-claude/pricing#claude-sonnet-5-introductory-pricing
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true,
    cost: { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2.50 } },
  // Claude Sonnet 5.5 (released 2026-09-28) shares the wire contract of Claude
  // Opus 5.5: `thinking: { type: "disabled" }` is rejected (hence `off`/`minimal`
  // map to null, i.e. no thinking field at all) and the `temperature` field is
  // rejected outright, so the request must be built without it.
  // cacheRead follows the pi-ai catalog: 1.0.0 shipped 0.20, 1.5.2 ships 0.10
  // for claude-sonnet-5-5 (claude-sonnet-5 stays 0.20). The override mirrors
  // the catalog so cost accounting does not diverge from pi-ai.
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true,
    cost: { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 },
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    compat: { forceAdaptiveThinking: true, supportsTemperature: false, supportsStrictTools: true } },
]

/**
 * GPT-6.1 Sol (released 2026-09-29) was newer than pi-ai 0.87.1. Since the
 * 1.0.0 pin the generated catalog has it as well; the provider-config test
 * "is in the pinned pi-ai catalog and the local override matches its metadata"
 * guards against drift. The `openai` entry is still needed: that api-key preset
 * builds on the generic path, which reads this override, not the pi-ai catalog.
 *
 * Differences to GPT-6 Sol: half the cache read price, and no reasoning-off
 * mode (`off: null`; GPT-6 Sol maps `off` to `none`).
 */
const GPT_6_1_SOL_BASE: ProviderModelConfig = {
  id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', contextWindow: 272_000, maxTokens: 128_000, reasoning: true,
  cost: {
    input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
}

/**
 * OpenAI API key provider. The preset speaks Chat Completions, so the
 * Responses-only compat flags of pi-ai's `openai` catalog entry are not
 * carried over; the thinking map is the catalog's (`minimal` unsupported).
 */
const OPENAI_MODEL_OVERRIDES: ProviderModelConfig[] = [
  { ...GPT_6_1_SOL_BASE,
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
]

/**
 * Catalog context windows Offtangent deliberately keeps below a later pi-ai
 * catalog value. Applied on the catalog path of buildModel (OAuth / catalog
 * presets), which otherwise takes the pi-ai number verbatim.
 *
 * pi-ai 1.5.x raised `openai-codex/gpt-6.1-sol` from 272k to 500k (the
 * `openai` api-key entry stays at 272k). Offtangent keeps 272k (compaction,
 * overflow guard and the 272k long-context price tier line up there) until a
 * reviewed change adopts the larger window.
 */
const CATALOG_CONTEXT_WINDOW_PINS: Partial<Record<ProviderType, Record<string, number>>> = {
  'openai-codex': { 'gpt-6.1-sol': 272_000 },
}

/** ChatGPT subscription (Codex Responses API), pi-ai's `openai-codex` entry. */
const OPENAI_CODEX_MODEL_OVERRIDES: ProviderModelConfig[] = [
  { ...GPT_6_1_SOL_BASE,
    thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    compat: { supportsOpenAIGrammarTools: true, supportsAdditionalTools: true, supportsToolSearch: true, supportsMidConvoSystemMessages: true } },
]

/**
 * Local catalog overrides for provider types whose model list is not well
 * represented in pi-ai. Entries here take precedence over pi-ai and also feed
 * buildModel() with metadata (contextWindow, maxTokens, cost, reasoning) so
 * the UI and cost estimation work without requiring users to configure each
 * model manually.
 *
 * Keep this list in sync with the upstream provider's published catalog.
 */
export const PROVIDER_TYPE_MODEL_OVERRIDES: Partial<Record<ProviderType, ProviderModelConfig[]>> = {
  // Anthropic API (https://docs.claude.com). Remove an entry once pi-ai's
  // generated catalog picks it up.
  anthropic: ANTHROPIC_MODEL_OVERRIDES,
  'anthropic-oauth': ANTHROPIC_MODEL_OVERRIDES,
  // OpenAI API and ChatGPT subscription; same removal rule as above.
  openai: OPENAI_MODEL_OVERRIDES,
  'openai-codex': OPENAI_CODEX_MODEL_OVERRIDES,
  // Moonshot Platform API (https://platform.moonshot.ai)
  // Confirmed via GET https://api.moonshot.ai/v1/models and official pricing docs.
  // Fallback catalog only — the `kimi` preset now resolves its model list from
  // pi-ai's maintained `moonshotai` catalog (resolveModelsFromCatalog). Kept for
  // pricing fallback and as documentation of the platform line. The temperature=1
  // constraint for reasoning models is enforced by `kimiModelRequiresTemperatureOne`,
  // not per-entry `fixedTemperature`.
  kimi: [
    // K3 — 1M context, requires temperature: 1 (like the K2 reasoning models).
    { id: 'kimi-k3', name: 'Kimi K3', contextWindow: 1_048_576, maxTokens: 131_072, reasoning: true,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 } },

    // Current K2 family
    // Note: K2 reasoning models only accept `temperature: 1` (the upstream API
    // returns "invalid temperature: only 1 is allowed for this model" otherwise).
    { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', contextWindow: 262_144, maxTokens: 262_144, reasoning: true, fixedTemperature: 1,
      cost: { input: 0.95, output: 4.0, cacheRead: 0.19, cacheWrite: 0 } },
    { id: 'kimi-k2.7-code-highspeed', name: 'Kimi K2.7 Code HighSpeed', contextWindow: 262_144, maxTokens: 262_144, reasoning: true, fixedTemperature: 1,
      cost: { input: 1.9, output: 8.0, cacheRead: 0.38, cacheWrite: 0 } },
    { id: 'kimi-k2.6', name: 'Kimi K2.6', contextWindow: 262_144, maxTokens: 262_144, reasoning: true, fixedTemperature: 1,
      cost: { input: 0.95, output: 4.0, cacheRead: 0.16, cacheWrite: 0 } },
    { id: 'kimi-k2.5', name: 'Kimi K2.5', contextWindow: 262_144, maxTokens: 262_144, reasoning: true, fixedTemperature: 1,
      cost: { input: 0.6, output: 3.0, cacheRead: 0.1, cacheWrite: 0 } },
    { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking', contextWindow: 262_144, maxTokens: 262_144, reasoning: true, fixedTemperature: 1,
      cost: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 } },
    { id: 'kimi-k2-thinking-turbo', name: 'Kimi K2 Thinking Turbo', contextWindow: 262_144, maxTokens: 262_144, reasoning: true, fixedTemperature: 1,
      cost: { input: 1.15, output: 8.0, cacheRead: 0.15, cacheWrite: 0 } },
    { id: 'kimi-k2-turbo-preview', name: 'Kimi K2 Turbo (preview)', contextWindow: 262_144, maxTokens: 262_144, reasoning: false,
      cost: { input: 2.4, output: 10.0, cacheRead: 0.6, cacheWrite: 0 } },
    { id: 'kimi-k2-0905-preview', name: 'Kimi K2 0905 (preview)', contextWindow: 262_144, maxTokens: 262_144, reasoning: false,
      cost: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 } },
    { id: 'kimi-k2-0711-preview', name: 'Kimi K2 0711 (preview)', contextWindow: 131_072, maxTokens: 16_384, reasoning: false,
      cost: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 } },

    // Convenience alias that always points at the latest stable
    { id: 'kimi-latest', name: 'Kimi Latest', contextWindow: 131_072, maxTokens: 32_768, reasoning: false,
      cost: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 } },

    // Legacy moonshot-v1 line (still available on the platform)
    { id: 'moonshot-v1-auto', name: 'Moonshot v1 Auto', contextWindow: 131_072, maxTokens: 8_192, reasoning: false,
      cost: { input: 2.0, output: 5.0 } },
    { id: 'moonshot-v1-8k', name: 'Moonshot v1 8K', contextWindow: 8_192, maxTokens: 8_192, reasoning: false,
      cost: { input: 0.2, output: 1.0 } },
    { id: 'moonshot-v1-32k', name: 'Moonshot v1 32K', contextWindow: 32_768, maxTokens: 8_192, reasoning: false,
      cost: { input: 0.5, output: 1.5 } },
    { id: 'moonshot-v1-128k', name: 'Moonshot v1 128K', contextWindow: 131_072, maxTokens: 8_192, reasoning: false,
      cost: { input: 2.0, output: 5.0 } },
    { id: 'moonshot-v1-8k-vision-preview', name: 'Moonshot v1 8K Vision (preview)', contextWindow: 8_192, maxTokens: 8_192, reasoning: false,
      cost: { input: 0.2, output: 1.0 } },
    { id: 'moonshot-v1-32k-vision-preview', name: 'Moonshot v1 32K Vision (preview)', contextWindow: 32_768, maxTokens: 8_192, reasoning: false,
      cost: { input: 0.5, output: 1.5 } },
    { id: 'moonshot-v1-128k-vision-preview', name: 'Moonshot v1 128K Vision (preview)', contextWindow: 131_072, maxTokens: 8_192, reasoning: false,
      cost: { input: 2.0, output: 5.0 } },
  ],
}

/**
 * Whether a provider type's pi-ai apiType actually consumes the
 * `textVerbosity` stream option. Today only the OpenAI Codex / Responses
 * API honours it; for every other provider the value is silently ignored
 * downstream, so we drop it on persist instead of storing a no-op.
 */
export function presetSupportsTextVerbosity(providerType: ProviderType): boolean {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  return preset?.apiType === 'openai-codex-responses'
}

/**
 * Whether a provider type's pi-ai apiType actually consumes the `transport`
 * stream option. Today only the OpenAI Codex / Responses API supports the
 * WebSocket / cached-WebSocket transports; every other provider streams over
 * SSE only and the value is silently ignored. We drop the field on persist
 * for unsupported providers so it cannot accidentally diverge from runtime
 * behaviour.
 */
export function presetSupportsTransport(providerType: ProviderType): boolean {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  return preset?.apiType === 'openai-codex-responses'
}

/**
 * Pure helper: merge the configured `textVerbosity` into a `streamSimple`
 * options object. Returns `opts` unchanged when the provider has no
 * verbosity override. Exported so tests can lock the contract without
 * having to mock pi-ai's streamSimple.
 */
export function applyTextVerbosity<T extends object | undefined>(
  textVerbosity: TextVerbosity | undefined,
  opts: T,
): T {
  if (!textVerbosity) return opts
  return { ...(opts ?? {}), textVerbosity } as T
}

/**
 * Pure helper: merge the configured `transport` into a `streamSimple` options
 * object. Returns `opts` unchanged when the provider has no transport
 * override or when the override is the default `"sse"`. Exported so tests can
 * lock the contract without having to mock pi-ai's streamSimple.
 *
 * The default of `"sse"` is a no-op upstream (pi-ai also defaults to SSE), so
 * we omit it from the spread to keep call paths identity-preserving when no
 * change is requested.
 */
export function applyTransport<T extends object | undefined>(
  transport: ProviderTransport | undefined,
  opts: T,
): T {
  if (!transport || transport === 'sse') return opts
  return { ...(opts ?? {}), transport } as T
}

/**
 * Default HTTP request timeout for LLM stream calls (ms) applied to LOCAL
 * providers (Ollama). The OpenAI SDK — which pi-ai uses for
 * `openai-completions` APIs like Ollama's — defaults to 10 minutes per
 * request, and that clock covers the WHOLE request: prompt-eval wait plus
 * the entire streaming duration. A 27B local model at ~30 tok/s output /
 * ~130 tok/s prompt-eval routinely exceeds 10 minutes on turns with a large
 * context, so the SDK kills the request with "Request timed out." no matter
 * what task-level `maxDurationMinutes` is set to (that is a separate,
 * higher-level watchdog that simply never gets to fire). One hour is
 * effectively "no limit" for local inference: at 30 tok/s it still caps a
 * single turn at ~108k output tokens.
 */
export const LOCAL_REQUEST_TIMEOUT_MS = 3_600_000

/**
 * Request-timeout default by provider type. Local providers (Ollama) get
 * LOCAL_REQUEST_TIMEOUT_MS; everything else returns undefined so the SDK
 * default (10 min for OpenAI/Anthropic) keeps applying unchanged.
 */
export function getDefaultRequestTimeoutMs(providerType: ProviderType | string | undefined): number | undefined {
  if (!providerType) return undefined
  const preset = PROVIDER_TYPE_PRESETS[providerType as ProviderType]
  return preset?.type === 'ollama' || preset?.type === 'ollama-native' ? LOCAL_REQUEST_TIMEOUT_MS : undefined
}

/**
 * Resolve the effective request timeout: the global env override
 * `AXIOM_LLM_REQUEST_TIMEOUT_MS` wins when set to a positive integer,
 * otherwise the provider-type default. Exported for tests.
 */
export function resolveRequestTimeoutMs(providerType: ProviderType | string | undefined): number | undefined {
  const envRaw = process.env.AXIOM_LLM_REQUEST_TIMEOUT_MS
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return getDefaultRequestTimeoutMs(providerType)
}

/**
 * Pure helper: merge a request timeout into a `streamSimple` options object.
 * The caller's own `timeoutMs` always wins (it knows the concrete call
 * context better than a provider-wide default); when no timeout is
 * resolved, `opts` is returned unchanged (identity, no churn). Exported so
 * tests can lock the contract without mocking pi-ai's streamSimple.
 */
export function applyRequestTimeout<T extends object | undefined>(
  timeoutMs: number | undefined,
  opts: T,
): T {
  if (timeoutMs === undefined) return opts
  if (opts && (opts as { timeoutMs?: number }).timeoutMs !== undefined) return opts
  return { ...(opts ?? {}), timeoutMs } as T
}

/**
 * Hard upper bound of transport-level retries per LLM request (background
 * tasks, sub-agents, one-shot helper agents), also the cap of
 * `settings.retry.taskTransportRetries`. pi-ai's `retryProviderRequest`
 * backs off 0.5 s / 1 s / 2 s / 4 s (jitter -25 %): 2 retries sleep
 * 1.1-1.5 s in total, 4 retries 5.6-7.5 s.
 */
export const MAX_TRANSPORT_RETRIES = 4

/**
 * Default transport retries of a task request against a LOCAL endpoint
 * (see {@link isLocalTransportTarget}): 4, because the backoff of 4 retries
 * (5.6-7.5 s) bridges a 4-5 s oMLX model unload/reload (HTTP 507 "memory
 * ceiling"), 3 retries (2.6-3.5 s) do not. A local runner has no rate limit
 * to respect and no per-request bill.
 */
export const DEFAULT_TASK_TRANSPORT_RETRIES_LOCAL = 4

/**
 * Default transport retries of a task request against a CLOUD endpoint: 2.
 * Cloud 5xx/429 blips are short; more retries mostly add load to a provider
 * that is already struggling and repeat billing 429s (see
 * {@link applyTransportRetries}).
 */
export const DEFAULT_TASK_TRANSPORT_RETRIES_CLOUD = 2

/**
 * Upper bound of transport-level retries per LLM request when the caller
 * already retries the whole turn (interactive chat via turn-runner, policy
 * `settings.retry`). Kept at one so the two layers multiply to at most
 * `(retry.maxRetries + 1) * 2` HTTP attempts per LLM request (8 with the
 * defaults) instead of `(3 + 1) * (3 + 1) = 16`.
 */
export const MAX_TRANSPORT_RETRIES_WITH_TURN_RETRY = 1

/**
 * Longest server-requested retry delay (`Retry-After` / `retry-after-ms`) the
 * transport waits for; a longer one fails the request at once (pi-ai default:
 * 60 s). 20 s keeps a chat turn responsive and leaves longer waits (typically
 * hard rate limits) to the turn-level retry or the user.
 */
export const TRANSPORT_MAX_RETRY_DELAY_MS = 20_000

/**
 * Whether one LLM request goes to a local endpoint, judged by the URL the
 * request ACTUALLY targets (`model.baseUrl`, i.e. after `buildModel` resolved
 * presets/OAuth): loopback, RFC 1918, `*.local` or `host.docker.internal`
 * (shared rule {@link isLocalUrl}, also used by the lean-worker privacy gate).
 * The provider type is deliberately NOT used: an Ollama-typed provider can
 * point at a hosted endpoint, and the oMLX / llama.cpp / LM Studio runners
 * that produce the 507 reload errors are configured as OpenAI-compatible
 * providers. Unknown or unparsable URL => cloud (the smaller budget).
 * Exported for tests.
 */
export function isLocalTransportTarget(model: { baseUrl?: unknown } | null | undefined): boolean {
  const baseUrl = model?.baseUrl
  return typeof baseUrl === 'string' && isLocalUrl(baseUrl)
}

/**
 * Transport retries (pi-ai `maxRetries`) for one LLM request, derived from
 * the `settings.retry` policy:
 * - `enabled: false` => 0 (no retry on any layer);
 * - chat (`turnRetry`, a turn-level retry loop sits above):
 *   `min(maxRetries, MAX_TRANSPORT_RETRIES_WITH_TURN_RETRY)`, i.e. at most 1;
 * - task / sub-agent: `taskTransportRetries` when set (capped at
 *   {@link MAX_TRANSPORT_RETRIES}), otherwise
 *   {@link DEFAULT_TASK_TRANSPORT_RETRIES_LOCAL} for a local endpoint and
 *   {@link DEFAULT_TASK_TRANSPORT_RETRIES_CLOUD} for a cloud endpoint.
 *   `maxRetries` (the turn-level count) does not apply to tasks.
 *
 * What pi-ai does with it (`retryProviderRequest`): it repeats ONLY the
 * initial HTTP call up to the response headers, i.e. before the first
 * streamed event, for 408/409/429/5xx (incl. 507) and status-less connection
 * errors; other 4xx are thrown at once, and an aborted `signal` ends the loop
 * immediately (also during the backoff sleep). Tool calls are executed by the
 * agent loop after a stream has finished, so a transport retry can never
 * repeat a tool.
 *
 * Timeouts: a request that ran into the SDK request timeout is NOT repeated
 * ({@link applyTransportRetryGuards}, review M2) for the OpenAI/Anthropic SDK
 * adapters; the Google adapters accept no custom fetch and still retry it.
 *
 * Billing 429 (`insufficient_quota` & co.) is likewise not repeated for those
 * adapters ({@link applyTransportRetryGuards}, review M1); the Google
 * adapters still retry it.
 * Exported for tests.
 */
export function resolveTransportMaxRetries(
  policy: Pick<RetryPolicy, 'enabled' | 'maxRetries' | 'taskTransportRetries'>,
  opts: { turnRetry?: boolean; local?: boolean } = {},
): number {
  if (!policy.enabled) return 0
  if (opts.turnRetry) {
    const requested = Number.isFinite(policy.maxRetries) && policy.maxRetries > 0 ? Math.floor(policy.maxRetries) : 0
    return Math.min(requested, MAX_TRANSPORT_RETRIES_WITH_TURN_RETRY)
  }
  const configured = policy.taskTransportRetries
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return Math.min(Math.floor(configured), MAX_TRANSPORT_RETRIES)
  }
  return opts.local ? DEFAULT_TASK_TRANSPORT_RETRIES_LOCAL : DEFAULT_TASK_TRANSPORT_RETRIES_CLOUD
}

/**
 * APIs whose pi-ai implementation retries through `retryProviderRequest`
 * (OpenAI/Anthropic SDK policy: 408/409/429/5xx + connection errors, other
 * 4xx never, abort-aware backoff). Deliberately NOT listed:
 * - `openai-codex-responses`: its own loop also retries a non-retryable 4xx
 *   (the thrown error lands in the generic "network error" branch), so
 *   enabling it would repeat 400/401 requests;
 * - the native Ollama `/api/chat` module (OLLAMA_CHAT_API): Offtangent's own
 *   stream without a transport retry; the turn-level retry covers chat.
 */
export const TRANSPORT_RETRY_APIS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'google-vertex',
])

/**
 * Pure helper: merge `maxRetries` and `maxRetryDelayMs`
 * ({@link TRANSPORT_MAX_RETRY_DELAY_MS}) into a `streamSimple` options
 * object. The caller's own values always win (e.g. a probe that must not
 * retry). Exported for tests.
 */
export function applyTransportRetries<T extends object | undefined>(
  maxRetries: number,
  opts: T,
): T {
  const caller = (opts ?? {}) as { maxRetries?: number; maxRetryDelayMs?: number }
  if (caller.maxRetries !== undefined && caller.maxRetryDelayMs !== undefined) return opts
  return {
    ...(opts ?? {}),
    ...(caller.maxRetries === undefined ? { maxRetries } : {}),
    ...(caller.maxRetryDelayMs === undefined ? { maxRetryDelayMs: TRANSPORT_MAX_RETRY_DELAY_MS } : {}),
  } as T
}

/**
 * APIs whose pi-ai adapter hands `options.fetch` to an OpenAI / Anthropic SDK
 * client, so {@link applyTransportRetryGuards} can observe the attempts.
 * The Google adapters accept no custom fetch.
 */
const RETRY_GUARD_APIS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'anthropic-messages',
])

/** Message of the attempt that is refused after a transport timeout. */
export const TIMEOUT_NOT_RETRIED_MESSAGE = 'Request timed out before the response headers; transport retry skipped'

/**
 * Whether a 429 body names a quota / billing / plan limit rather than a
 * transient throttle. Reuses pi-ai's own list (`insufficient_quota`,
 * `quota exceeded`, `billing`, OpenCode/ChatGPT plan limits, Z.ai 1308, ...)
 * through `isRetryableAssistantError`: with a leading "429" its retryable
 * pattern always matches, so `false` means the non-retryable limit pattern
 * matched. Exported for tests.
 */
export function isBillingLimit429Body(body: string): boolean {
  return !isRetryableAssistantError({ stopReason: 'error', errorMessage: `429 ${body}` } as Parameters<typeof isRetryableAssistantError>[0])
}

/** undici's own header/body timeouts (Node fetch: 300 s without headers). */
const UNDICI_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])

/**
 * True when a fetch rejection is undici's header or body timeout, either as
 * the error itself or as its `cause` (Node wraps it in `TypeError: fetch
 * failed`). The SDK classifies it as `APIConnectionTimeoutError` too, so it
 * is treated like the SDK timer (review r2 F1).
 */
function isUndiciTimeout(err: unknown): boolean {
  const e = err as { code?: unknown, cause?: { code?: unknown } } | null | undefined
  const code = e?.cause?.code ?? e?.code
  if (typeof code === 'string' && UNDICI_TIMEOUT_CODES.has(code)) return true
  // A cause with an unrelated code must not hide a timeout code on the error.
  return typeof e?.code === 'string' && UNDICI_TIMEOUT_CODES.has(e.code)
}

/**
 * Two exclusions from pi-ai's transport retry that `retryProviderRequest`
 * cannot express itself (it has no predicate hook; it decides on the status
 * and the `x-should-retry` response header only). Both work through the
 * `fetch` the pi-ai adapter hands to the OpenAI / Anthropic SDK, one closure
 * per LLM request:
 *
 * 1. Timeout (review M2). The SDKs report their own request (header /
 *    first-token) timeout as a status-less `APIConnectionTimeoutError`, which
 *    pi-ai retries like a dropped connection. A long local prefill that ran
 *    into the timeout would be sent again up to N times (local presets: 1 h
 *    each) into the same busy runner queue; the turn runner made the same
 *    call for the native Ollama path ("no auto-retry" of an exceeded
 *    first-token budget). The SDK aborts the `signal` it passed to `fetch`
 *    when its timeout fires: a fetch that rejects with that signal aborted
 *    while the caller's own signal is NOT aborted timed out, and every later
 *    attempt of the SAME request is refused locally, without a network
 *    request, with an error the SDK again classifies as
 *    `APIConnectionTimeoutError` (same error class and text as before for
 *    the turn runner). pi-ai still sleeps its short, abortable backoff
 *    between the refused attempts (at most 5.6-7.5 s, no server load).
 *    undici's own header/body timeout (`UND_ERR_HEADERS_TIMEOUT` /
 *    `UND_ERR_BODY_TIMEOUT`, Node fetch: 300 s without headers, reached
 *    before the 1 h local preset timer) counts as a timeout as well.
 *    Connection refusals and resets (a model reload) stay retryable.
 * 2. Billing 429 (review M1). A 429 whose body names a quota/billing limit
 *    ({@link isBillingLimit429Body}) gets `x-should-retry: false`, so pi-ai
 *    throws it at once. Status, body and error text are unchanged.
 *
 * Returns `opts` unchanged when no transport retry is configured.
 * Exported for tests.
 */
export function applyTransportRetryGuards<T extends object | undefined>(api: string | undefined, opts: T): T {
  const o = (opts ?? {}) as { maxRetries?: number; fetch?: typeof fetch; signal?: AbortSignal }
  if (!api || !RETRY_GUARD_APIS.has(api) || !o.maxRetries || o.maxRetries <= 0) return opts
  const inner: typeof fetch = o.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  const callerSignal = o.signal
  let timedOut = false
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (timedOut) throw new Error(TIMEOUT_NOT_RETRIED_MESSAGE)
    let res: Response
    try {
      res = await inner(input, init)
    } catch (err) {
      if ((init?.signal?.aborted && !callerSignal?.aborted) || isUndiciTimeout(err)) timedOut = true
      throw err
    }
    if (res.status !== 429 || res.headers.has('x-should-retry')) return res
    const body = await res.clone().text().catch(() => '')
    if (!isBillingLimit429Body(body)) return res
    // The original body is replaced below; release it instead of leaving the
    // teed stream for the GC (review r2 F2).
    void res.body?.cancel().catch(() => {})
    const headers = new Headers(res.headers)
    headers.set('x-should-retry', 'false')
    headers.delete('content-length')
    headers.delete('content-encoding')
    return new Response(body, { status: res.status, statusText: res.statusText, headers })
  }) as typeof fetch
  return { ...(opts ?? {}), fetch: guarded } as T
}

/**
 * Build the `streamFn` callback that the agent loop hands to pi-agent-core.
 * Wraps `streamSimple` and forwards the provider's `textVerbosity`,
 * `transport` and request-timeout overrides when configured. Centralising
 * this keeps the cast in one place and makes it impossible to forget the
 * spread at a call site.
 *
 * pi-agent-core also reads `transport` directly from its `Agent` constructor
 * options and forwards it on every loop turn, so a configured non-`sse`
 * transport flows through both code paths.
 *
 * The `streamSimple` argument is injectable purely for testing; production
 * call sites should omit it so the real pi-ai implementation is used.
 *
 * It is also the single place where the prompt-cache controls are applied
 * (token audit 2026-09-17 §2): the system-prompt cache marker is stripped for
 * EVERY provider, and only for Anthropic-API models the marker position is
 * turned into a second `cache_control` breakpoint plus `cacheRetention` /
 * `sessionId`. Ollama & friends see byte-identical requests to before.
 */
export function buildStreamFn(
  provider: Pick<ProviderConfig, 'textVerbosity' | 'transport'> & Partial<Pick<ProviderConfig, 'providerType' | 'ollamaNumCtx'>> & { models?: Array<Pick<ProviderModelConfig, 'id' | 'ollamaNumCtx'>> },
  streamImpl: typeof streamSimple = streamSimple,
  cache?: StreamCacheOptions,
): typeof streamSimple {
  // Universal context-overflow guard (plan 2026-10-05-real-eco, M4): wraps
  // only the final SDK call, so the guard sees exactly the context/options the
  // SDK receives and passes them through unchanged when it allows the request.
  const guarded = guardStream(streamImpl as Parameters<typeof guardStream>[0]) as typeof streamSimple
  return ((model, context, options) => {
    const withVerbosity = applyTextVerbosity(provider.textVerbosity, options)
    const withTransport = applyTransport(provider.transport, withVerbosity)
    const withTimeout = applyRequestTimeout(
      resolveRequestTimeoutMs(provider.providerType),
      withTransport,
    )
    // Transport retry for transient provider errors (5xx incl. 507, 408/409/
    // 429, dropped connections). Policy read per request so a settings edit
    // applies without a restart; see resolveTransportMaxRetries for the bound.
    const merged = (TRANSPORT_RETRY_APIS.has((model as { api?: string }).api ?? '')
      ? applyTransportRetries(
        resolveTransportMaxRetries((cache?.loadRetryPolicy ?? loadRetryPolicy)(), {
          turnRetry: cache?.turnRetry,
          local: isLocalTransportTarget(model as { baseUrl?: unknown }),
        }),
        withTimeout,
      )
      : withTimeout) as Parameters<typeof streamSimple>[2]
    const timeoutGuarded = applyTransportRetryGuards((model as { api?: string }).api, merged)

    const { text, prefixChars } = splitSystemPromptAtCacheMarker(context.systemPrompt)
    const cleanContext = text === context.systemPrompt ? context : { ...context, systemPrompt: text }
    const withCache = applyPromptCacheOptions(model, timeoutGuarded, {
      prefixChars,
      systemPromptLength: text.length,
      sessionId: cache?.getSessionId?.(),
      settings: cache?.settings,
    })

    if ((model as { api?: unknown }).api === OLLAMA_CHAT_API) {
      // Native Ollama: own snapshot + single num_ctx decision + native guard
      // (plan 2026-10-05-ollama-native-context, M2). The shared guard keeps
      // serving every other api byte-identically.
      return streamNativeOllama(streamImpl as never, model as never, cleanContext, withCache, {
        getContextWindowChoice: cache?.getContextWindowChoice,
        providerNumCtx: provider.ollamaNumCtx,
        modelNumCtx: provider.models?.find(m => m.id === model.id)?.ollamaNumCtx,
        loadFacts: cache?.loadOllamaFacts as never,
        sessionId: cache?.getSessionId?.(),
      }) as ReturnType<typeof streamSimple>
    }
    // Structured SSE safety-filter code -> rawStopReason (review R2, blocker 4).
    return withSafetyFilterSignal(withCache, opts => guarded(model, cleanContext, opts), (model as { api?: string }).api)
  }) as typeof streamSimple
}

/** Per-call cache context handed to {@link buildStreamFn} by its owner. */
export interface StreamCacheOptions {
  /**
   * Stable id of the current strand / task session, passed to providers that
   * route prompt caches per session. Read per call because a runtime serves
   * many strands over its lifetime.
   */
  getSessionId?: () => string | undefined
  /** Settings injection for tests; production reads `settings.json`. */
  settings?: PromptCacheSettings
  /**
   * Native Ollama only: the CURRENT session's context-window choice, read once
   * per request (task sessions read their own snapshot row).
   */
  getContextWindowChoice?: () => ContextWindowChoice
  /** Native Ollama facts loader injection for tests; production: cached `/api/show`. */
  loadOllamaFacts?: (model: { baseUrl?: string; id: string }) => Promise<OllamaModelFacts>
  /**
   * True when the owner retries the whole turn itself (turn-runner, chat):
   * transport retries are then capped at
   * {@link MAX_TRANSPORT_RETRIES_WITH_TURN_RETRY} so both layers do not
   * multiply into an unreasonable number of requests.
   */
  turnRetry?: boolean
  /**
   * Source of the retry policy, read once per request. Owners that hold their
   * own policy (a runtime created with `retryPolicy`, tests) pass it here;
   * default: `settings.json` `retry` via `loadRetryPolicy()`.
   */
  loadRetryPolicy?: () => Pick<RetryPolicy, 'enabled' | 'maxRetries' | 'taskTransportRetries'>
}

/**
 * Merge the prompt-cache options into a `streamSimple` options object.
 *
 * - Anthropic Messages API: `cacheRetention`, `sessionId` and the second
 *   system-prompt breakpoint.
 * - OpenAI Responses / ChatGPT Codex: only `sessionId` (pi-ai turns it into
 *   `prompt_cache_key` + the `session-id` affinity header). `cacheRetention`
 *   is deliberately left unset: on `openai-responses` a `'long'` value adds
 *   `prompt_cache_retention: "24h"`, which not every Responses endpoint
 *   accepts, and on Codex it only matters as the `'none'` kill switch, which
 *   we honour by not sending the session id at all.
 * - Everything else: no-op, so a local Ollama keeps receiving exactly the
 *   request it received before.
 *
 * Exported for tests.
 */
export function applyPromptCacheOptions<T extends object | undefined>(
  model: { api?: unknown } | undefined,
  opts: T,
  input: {
    prefixChars: number | null
    systemPromptLength: number
    sessionId?: string
    settings?: PromptCacheSettings
  },
): T {
  const anthropic = isAnthropicMessagesApi(model?.api)
  if (!anthropic && !isOpenAIResponsesApi(model?.api)) return opts

  const settings = input.settings ?? loadPromptCacheSettings()
  let out = opts as (object | undefined)
  const changed = () => {
    if (out === opts) out = { ...(opts ?? {}) }
    return out as Record<string, unknown>
  }

  if (!anthropic) {
    if (settings.sessionAffinity && settings.retention !== 'none' && input.sessionId
      && (out as { sessionId?: unknown } | undefined)?.sessionId === undefined) {
      changed().sessionId = input.sessionId
    }
    return out as T
  }

  if ((out as { cacheRetention?: unknown } | undefined)?.cacheRetention === undefined) {
    changed().cacheRetention = settings.retention
  }

  if (settings.sessionAffinity && input.sessionId
    && (out as { sessionId?: unknown } | undefined)?.sessionId === undefined) {
    changed().sessionId = input.sessionId
  }

  if (settings.systemBreakpoint && settings.retention !== 'none' && input.prefixChars !== null) {
    const prefixChars = input.prefixChars
    const expectedLength = input.systemPromptLength
    const previous = (opts as { onPayload?: (payload: unknown, model: unknown) => unknown } | undefined)?.onPayload
    changed().onPayload = async (payload: unknown, payloadModel: unknown) => {
      const base = (previous ? await previous(payload, payloadModel) : undefined) ?? payload
      return applySystemPromptCacheBreakpoint(base, prefixChars, expectedLength) ?? base
    }
  }

  return out as T
}

/**
 * Whether a provider type serves its Add Model catalog live from the
 * provider's own `/models` endpoint instead of the static pi-ai catalog.
 */
export function isDynamicCatalogProvider(providerType: ProviderType | string): boolean {
  return Boolean(PROVIDER_TYPE_PRESETS[providerType as ProviderType]?.dynamicCatalog)
}

/**
 * Get available models for a given provider type: pi-ai's generated catalog
 * for the preset's piAiProvider, with PROVIDER_TYPE_MODEL_OVERRIDES entries
 * layered on top (added, or replacing a catalog entry of the same id).
 */
export function getAvailableModels(providerType: ProviderType): AvailableModel[] {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  const catalogModels: AvailableModel[] = preset?.piAiProvider
    ? (() => {
        try {
          return getPiAiModels(preset.piAiProvider as BuiltinProvider).map(m => toAvailableModel(m.id, m.name, m.contextWindow, m.cost))
        } catch {
          return []
        }
      })()
    : []

  const overrides = PROVIDER_TYPE_MODEL_OVERRIDES[providerType] ?? []
  const merged = new Map(catalogModels.map(m => [m.id, m]))
  for (const override of overrides) {
    merged.set(override.id, toAvailableModel(override.id, override.name ?? override.id, override.contextWindow, override.cost))
  }
  return Array.from(merged.values())
}

export interface CatalogSyncResult {
  providerId: string
  providerName: string
  added: string[]
}

/**
 * Auto-enable models that newly appeared in the pi-ai catalog since the last
 * sync. The catalog only changes with a pi-ai version bump (i.e. a new image),
 * so running this once at startup covers every way new models can arrive.
 *
 * Per configured provider whose type has a real pi-ai catalog:
 * - no `knownModels` yet → record the current catalog as baseline, enable
 *   nothing (first run after upgrade must not flood enabledModels)
 * - otherwise → append catalog ids not in `knownModels` to the END of
 *   `enabledModels` (index 0 stays the default model) and refresh the snapshot.
 *   Ids already known but unchecked by the user are left alone.
 */
export function syncNewCatalogModels(): CatalogSyncResult[] {
  const file = loadProviders()
  const results: CatalogSyncResult[] = []
  let changed = false

  for (const provider of file.providers) {
    const preset = PROVIDER_TYPE_PRESETS[provider.providerType]
    if (!preset?.piAiProvider) continue
    const catalogIds = getAvailableModels(provider.providerType).map(m => m.id)
    if (catalogIds.length === 0) continue

    if (!provider.knownModels) {
      provider.knownModels = catalogIds
      changed = true
      continue
    }

    const known = new Set(provider.knownModels)
    const fresh = catalogIds.filter(id => !known.has(id))
    if (fresh.length === 0) continue

    const enabled = provider.enabledModels ?? []
    const enabledSet = new Set(enabled)
    const toAdd = fresh.filter(id => !enabledSet.has(id))
    if (toAdd.length > 0) {
      provider.enabledModels = [...enabled, ...toAdd]
      results.push({ providerId: provider.id, providerName: provider.name, added: toAdd })
    }
    // Union, not snapshot: a model that leaves the catalog and later returns
    // must not be treated as new again (the user may have unchecked it).
    provider.knownModels = [...provider.knownModels, ...fresh]
    changed = true
  }

  if (changed) saveProviders(file)
  return results
}

// Upstream 0.27.0: catalog models carry optional contextWindow/cost overrides.
function toAvailableModel(
  id: string,
  name: string,
  contextWindow?: number,
  cost?: { input: number; output: number },
): AvailableModel {
  return {
    id,
    name,
    ...(contextWindow ? { contextWindow } : {}),
    ...(cost ? { cost: { input: cost.input, output: cost.output } } : {}),
  }
}

/**
 * Look up an override model config by provider type and model id, if any.
 */
function findOverrideModel(providerType: ProviderType | undefined, modelId: string): ProviderModelConfig | undefined {
  if (!providerType) return undefined
  const overrides = PROVIDER_TYPE_MODEL_OVERRIDES[providerType]
  return overrides?.find(m => m.id === modelId)
}

export function findPiAiCatalogModel(providerType: ProviderType | undefined, modelId: string): Model<Api> | undefined {
  if (!providerType) return undefined
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  if (!preset?.piAiProvider) return undefined
  try {
    return (getPiAiModels(preset.piAiProvider as Parameters<typeof getPiAiModels>[0]) as Model<Api>[]).find(m => m.id === modelId)
  } catch {
    return undefined
  }
}

/**
 * Moonshot's Kimi *reasoning* models reject any temperature other than 1
 * (`400 invalid temperature: only 1 is allowed for this model`). This is a
 * property of the MODEL, not the endpoint — so it must hold no matter how the
 * provider is wired: our dedicated `kimi` / `kimi-coding` presets, a generic
 * `openai-compatible` provider pointed at api.moonshot.ai, or the Anthropic-
 * messages coding endpoint. Hence: match by model id, provider-agnostic.
 *
 * Matches the confirmed reasoning families (platform + coding-plan ids); the
 * non-reasoning K2 variants (turbo/0905/0711 previews, `kimi-latest`, the
 * legacy `moonshot-v1-*` line) accept arbitrary temperatures and are excluded.
 */
function kimiModelRequiresTemperatureOne(modelId: string): boolean {
  const id = modelId.toLowerCase()
  return id === 'kimi-k3' || /^kimi-k3[.-]/.test(id) || id === 'k3'   // K3 (platform + coding)
    || /^kimi-k2-thinking/.test(id)                                    // K2 thinking (+turbo)
    || id === 'kimi-k2.5' || id === 'kimi-k2.6'                        // K2.5 / K2.6 reasoning
}

function catalogModelRequiresTemperatureOne(providerType: ProviderType | undefined, modelId: string): boolean {
  if (kimiModelRequiresTemperatureOne(modelId)) return true
  // Autodetect future Kimi reasoning models from catalog metadata so a new
  // `kimi-k*` reasoning id is covered before it's added to the list above.
  const catalogModel = findPiAiCatalogModel(providerType, modelId)
  return Boolean(catalogModel?.reasoning && /^kimi-k[0-9]/.test(catalogModel.id))
}

/**
 * Resolve the effective sampling temperature for a given provider+model.
 *
 * Some upstream APIs reject any temperature other than a specific value (for
 * example, Moonshot's Kimi K2 thinking models only accept `temperature: 1`).
 * Callers should route their desired temperature through this helper so such
 * constraints are honored without scattering model-specific knowledge across
 * the codebase.
 *
 * Resolution order for the constraint:
 *   1. `provider.models[].fixedTemperature` (per-provider user override)
 *   2. `PROVIDER_TYPE_MODEL_OVERRIDES[...].fixedTemperature` (local catalog)
 *   3. pi-ai catalog metadata for known Kimi K2 reasoning models
 *
 * If no constraint applies, the `requested` value is returned unchanged.
 */
export function resolveModelTemperature(
  provider: Pick<ProviderConfig, 'providerType' | 'models'>,
  modelId: string,
  requested: number,
): number {
  const configured = provider.models?.find(m => m.id === modelId)
  if (configured?.fixedTemperature !== undefined) {
    return configured.fixedTemperature
  }
  const override = findOverrideModel(provider.providerType, modelId)
  if (override?.fixedTemperature !== undefined) {
    return override.fixedTemperature
  }
  if (catalogModelRequiresTemperatureOne(provider.providerType, modelId)) {
    return 1
  }
  return requested
}

/** Default hard abort timeout for automated provider health checks (ms). */
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 15000

/**
 * Health-check timeout applied to newly created LOCAL providers (Ollama and
 * its legacy aliases). A model cold start (VRAM eviction, model reload) can
 * easily take 30–60 s; the regular 15 s default would misclassify a merely
 * cold provider as down.
 */
export const LOCAL_HEALTH_CHECK_TIMEOUT_MS = 60000

/**
 * Creation-time default for `ProviderConfig.healthCheckTimeoutMs`.
 * Only affects NEWLY created providers — existing configs without the field
 * keep resolving to DEFAULT_HEALTH_CHECK_TIMEOUT_MS in the health check.
 */
export function getDefaultHealthCheckTimeoutMs(providerType: ProviderType): number {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  return preset?.type === 'ollama' || preset?.type === 'ollama-native' ? LOCAL_HEALTH_CHECK_TIMEOUT_MS : DEFAULT_HEALTH_CHECK_TIMEOUT_MS
}

/**
 * Provider configuration as stored in providers.json
 */
export interface ProviderConfig {
  id: string
  name: string
  type: string // e.g., 'openai-completions', 'anthropic-messages'
  providerType: ProviderType // e.g., 'openai', 'anthropic', 'ollama'
  provider: string // e.g., 'openai', 'anthropic', 'xai'
  baseUrl: string
  apiKey: string // encrypted at rest
  /**
   * Native Ollama only (`ollama-native`): the operator's explicit num_ctx for
   * this server. Outranks the modelfile `num_ctx` as the baseline a strand's
   * context choice must exceed. Absent → the modelfile value, else unknown.
   */
  ollamaNumCtx?: number
  enabledModels?: string[] // list of model IDs enabled for this provider; first entry is the default/primary model
  degradedThresholdMs?: number
  /**
   * Hard abort timeout for automated health checks (ms). Absent → the
   * health check falls back to DEFAULT_HEALTH_CHECK_TIMEOUT_MS (15000), so
   * existing provider configs keep their exact pre-existing behavior.
   * Local providers (Ollama) get LOCAL_HEALTH_CHECK_TIMEOUT_MS (60000) on
   * creation because a model cold start (VRAM eviction + reload) routinely
   * exceeds 15 s and must not be classified as "down".
   */
  healthCheckTimeoutMs?: number
  textVerbosity?: TextVerbosity
  transport?: ProviderTransport
  /**
   * System-prompt size profile for this provider. Absent or `'full'` → the
   * complete prompt (historical behavior). `'slim'` → reduced prompt for
   * slow/local providers: 1 daily file instead of 3, no wiki page listing,
   * no docs discovery block. Core knowledge (SOUL.md, AGENTS.md, MEMORY.md,
   * user profile, tools) is always included. Only `'slim'` is persisted —
   * `'full'` is dropped on save since it is the default.
   */
  promptProfile?: PromptProfile
  models?: ProviderModelConfig[]
  /**
   * Where this provider's data goes and whether it trains on it
   * (`data-policy.ts`). Absent → the derived default of that module. Read by
   * the gate every AUTOMATIC model choice passes through.
   */
  dataPolicy?: DataPolicyInput
  status?: 'connected' | 'error' | 'untested'
  modelStatuses?: Record<string, 'connected' | 'error' | 'untested'>
  authMethod?: AuthMethod
  oauthCredentials?: OAuthCredentialsStored // encrypted at rest
  /**
   * Provider-specific extra field values (see `ProviderTypePreset.extraFields`).
   * Values for fields declared `secret` are encrypted at rest.
   */
  extraFields?: Record<string, string>
  /**
   * Every pi-ai catalog model id ever seen by `syncNewCatalogModels()`
   * (grow-only union). Absence means "never synced": the next sync only
   * records the baseline and must NOT auto-enable anything, otherwise the
   * whole catalog would flood enabledModels on upgrade. Models the user
   * deliberately unchecked stay in this list, so they are never re-added.
   */
  knownModels?: string[]
  /**
   * When the first live model list of this provider was recorded (ISO). Unset
   * means the next live refresh is the baseline run: its ids become known but
   * nothing is enabled (exception: openai-codex, decision E1). Cleared on a
   * provider type switch.
   */
  liveModelsBaselineAt?: string
}

/**
 * OAuth credentials as stored in providers.json (encrypted)
 */
export interface OAuthCredentialsStored {
  refresh: string // encrypted
  access: string // encrypted
  expires: number
  extra?: string // encrypted JSON of additional fields
}

export interface ProviderModelConfig {
  id: string
  name?: string
  /** Per-model override of the provider's data policy (e.g. a hosted model). */
  dataPolicy?: DataPolicyInput
  /**
   * Free-form note describing what this model is suited for. Surfaced in the
   * system prompt's `<available_providers>` block so the agent can route
   * background tasks to it. A model without a description (and that is not
   * the active/task default) is hidden from the agent's routing list.
   */
  description?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  /**
   * Maps Axiom's thinking levels onto the effort values the upstream API
   * expects. Only needed for OpenAI-compatible endpoints outside pi-ai's
   * catalog (e.g. a local Ollama server), where pi-ai has no built-in map.
   * Without an `off` entry pi-ai omits `reasoning_effort` entirely on `off`,
   * so a reasoning-capable model keeps thinking on every request.
   */
  thinkingLevelMap?: Record<string, string | null>
  /**
   * Wire-level compatibility flags handed to pi-ai verbatim (e.g. Anthropic's
   * `supportsTemperature: false` / `forceAdaptiveThinking`). Needed for models
   * the pinned pi-ai catalog does not carry yet, where `buildModel()` has to
   * supply the metadata that pi-ai would otherwise generate itself.
   */
  compat?: NonNullable<Model<Api>['compat']>
  /**
   * If set, the upstream API only accepts this exact `temperature` value and
   * rejects any other value (e.g. Moonshot's Kimi K2 thinking models require
   * `temperature: 1`). Callers should pass the requested value through
   * `resolveModelTemperature()` so this constraint is honored.
   */
  fixedTemperature?: number
  /**
   * Native Ollama only (`ollama-native`): the operator's explicit num_ctx
   * BASELINE for this model id — the window the server actually loads it with
   * when no num_ctx is sent (measured, e.g. /api/ps after a plain request).
   * Needed when the modelfile carries no num_ctx (/api/show cannot report the
   * server default). NOT the architecture maximum. Outranks the provider-wide
   * `ollamaNumCtx` and the modelfile; a strand's Eco choice is only sent when
   * it exceeds this value.
   */
  ollamaNumCtx?: number
  cost?: {
    input: number
    output: number
    cacheRead?: number
    cacheWrite?: number
    /**
     * Long-context price tiers, handed to pi-ai's `calculateCost` verbatim
     * (the highest `inputTokensAbove` below the request's input wins).
     */
    tiers?: NonNullable<Model<Api>['cost']['tiers']>
  }
}

export interface ProvidersFile {
  providers: ProviderConfig[]
  activeProvider?: string
  activeModel?: string // model ID within the active provider
  fallbackProvider?: string
  fallbackModel?: string // model ID within the fallback provider
  _comment?: string
}

/**
 * Price table for common models (cost per million tokens in USD)
 * Used as fallback when pi-mono cost data is not available
 */
export type TokenPriceTable = Record<string, { input: number; output: number }>

export const DEFAULT_PRICE_TABLE: TokenPriceTable = {
  'gpt-4o': { input: 2.50, output: 10.00 },
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'gpt-4-turbo': { input: 10.00, output: 30.00 },
  'gpt-3.5-turbo': { input: 0.50, output: 1.50 },
  'claude-sonnet-4-20250514': { input: 3.00, output: 15.00 },
  'claude-3-5-sonnet-20241022': { input: 3.00, output: 15.00 },
  'claude-3-opus-20240229': { input: 15.00, output: 75.00 },
  'claude-3-haiku-20240307': { input: 0.25, output: 1.25 },
}

/**
 * Extra-field definitions declared by a provider type's preset (empty when none).
 */
export function getProviderExtraFieldDefs(providerType: ProviderType | string): ProviderExtraFieldDef[] {
  return PROVIDER_TYPE_PRESETS[providerType as ProviderType]?.extraFields ?? []
}

function secretExtraFieldKeys(providerType: ProviderType | string): Set<string> {
  return new Set(getProviderExtraFieldDefs(providerType).filter(f => f.secret).map(f => f.key))
}

/**
 * Decrypt the secret entries of a stored `extraFields` record, leaving
 * non-secret values untouched. Returns `undefined`/the input as-is when empty.
 */
function decryptExtraFields(
  providerType: ProviderType | string,
  extraFields: Record<string, string> | undefined,
  providerName: string,
): Record<string, string> | undefined {
  if (!extraFields) return extraFields
  const secrets = secretExtraFieldKeys(providerType)
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(extraFields)) {
    out[key] = secrets.has(key)
      ? (tryDecryptField(value, `extra field "${key}" for provider "${providerName}"`) ?? value)
      : value
  }
  return out
}

/**
 * Encrypt + sanitize an incoming `extraFields` record for storage: drops empty
 * values and unknown keys, encrypts fields declared `secret`. Returns
 * `undefined` when nothing remains.
 */
function sanitizeExtraFieldsForStorage(
  providerType: ProviderType | string,
  extraFields: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!extraFields) return undefined
  const defs = getProviderExtraFieldDefs(providerType)
  const knownKeys = new Set(defs.map(f => f.key))
  const secrets = new Set(defs.filter(f => f.secret).map(f => f.key))
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(extraFields)) {
    if (!knownKeys.has(key)) continue
    const trimmed = (raw ?? '').trim()
    if (!trimmed) continue
    out[key] = secrets.has(key) ? encrypt(trimmed) : trimmed
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Merge incoming extra-field edits into the currently-stored record. Secret
 * fields left blank keep their existing (encrypted) value; non-secret fields
 * set to blank are cleared. Unknown keys are pruned.
 */
function mergeExtraFieldsForUpdate(
  providerType: ProviderType | string,
  current: Record<string, string> | undefined,
  incoming: Record<string, string>,
): Record<string, string> | undefined {
  const defs = getProviderExtraFieldDefs(providerType)
  const knownKeys = new Set(defs.map(f => f.key))
  const secrets = new Set(defs.filter(f => f.secret).map(f => f.key))
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(current ?? {})) {
    if (knownKeys.has(key)) out[key] = value
  }
  for (const [key, raw] of Object.entries(incoming)) {
    if (!knownKeys.has(key)) continue
    const trimmed = (raw ?? '').trim()
    if (secrets.has(key)) {
      if (trimmed) out[key] = encrypt(trimmed)
    } else if (trimmed) {
      out[key] = trimmed
    } else {
      delete out[key]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Produce a client-safe view of a provider's extra fields: non-secret values
 * pass through, secret values are omitted and reported as a presence boolean
 * in `extraFieldsSet`. Expects the decrypted record.
 */
export function maskProviderExtraFields(
  providerType: ProviderType | string,
  extraFields: Record<string, string> | undefined,
): { extraFields: Record<string, string>; extraFieldsSet: Record<string, boolean> } {
  const defs = getProviderExtraFieldDefs(providerType)
  const knownKeys = new Set(defs.map(f => f.key))
  const secrets = new Set(defs.filter(f => f.secret).map(f => f.key))
  const masked: Record<string, string> = {}
  const set: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(extraFields ?? {})) {
    if (!knownKeys.has(key)) continue
    if (secrets.has(key)) set[key] = Boolean(value)
    else masked[key] = value
  }
  return { extraFields: masked, extraFieldsSet: set }
}

/**
 * Load providers.json from config directory
 */
export function loadProviders(): ProvidersFile {
  const configDir = getConfigDir()
  const filePath = path.join(configDir, 'providers.json')

  if (!fs.existsSync(filePath)) {
    return { providers: [] }
  }

  const content = fs.readFileSync(filePath, 'utf-8')
  const data = JSON.parse(content) as ProvidersFile

  // Migrate legacy ollama-local / ollama-cloud → ollama
  let migrated = false
  for (const p of data.providers) {
    if (p.providerType === 'ollama-local' || p.providerType === 'ollama-cloud') {
      p.providerType = 'ollama' as ProviderType
      p.type = 'openai-completions'
      p.provider = 'ollama'
      migrated = true
    }

    // Migrate legacy `defaultModel` into enabledModels. The dedicated field is
    // gone; the default is now enabledModels[0]. Older configs may store the
    // default at a non-zero index (or omit enabledModels entirely), so fold it
    // to the front to preserve the previously selected default.
    const legacy = p as ProviderConfig & { defaultModel?: string }
    if (legacy.defaultModel !== undefined) {
      const defaultModel = legacy.defaultModel
      const rest = (legacy.enabledModels ?? []).filter(m => m !== defaultModel)
      legacy.enabledModels = defaultModel ? [defaultModel, ...rest] : rest
      delete legacy.defaultModel
      migrated = true
    }
  }
  if (migrated) {
    // Persist the migration so it only runs once
    writeProvidersFileAtomic(path.join(configDir, 'providers.json'), JSON.stringify(data, null, 2) + '\n')
  }

  return data
}

/**
 * Save providers.json to config directory
 */
export function saveProviders(data: ProvidersFile): void {
  const configDir = getConfigDir()
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true })
  }
  writeProvidersFileAtomic(path.join(configDir, 'providers.json'), JSON.stringify(data, null, 2) + '\n')
}

/**
 * Atomic replacement of providers.json (review P1-1): temp file in the same
 * directory, write + fsync, then rename over the target. A failure at any
 * step removes the temp file and leaves the old file byte for byte, so a
 * crash or full disk never leaves a truncated providers.json. The mode of
 * the existing file (0600 with credentials) is kept; a new file gets 0600.
 */
function writeProvidersFileAtomic(filePath: string, content: string): void {
  let mode = 0o600
  try {
    mode = fs.statSync(filePath).mode & 0o777
  } catch {
    // no file yet: keep 0600
  }
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`)
  let fd: number | undefined
  try {
    fd = fs.openSync(tmp, 'wx', mode)
    // openSync honours the umask; make the mode exact before any content lands.
    fs.fchmodSync(fd, mode)
    fs.writeFileSync(fd, content, 'utf-8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmp, filePath)
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* already closed */ }
    }
    try { fs.rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw err
  }
  // Follow-up review P1-N1: the rename is only durable once the directory
  // entry is on disk.
  fsyncDirectory(path.dirname(filePath))
}

function normalizeBaseUrlForCompare(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase()
}

/**
 * Returns the canonical option URL when `url` is one of the preset's
 * `baseUrlOptions` (trailing slashes / case ignored), otherwise null.
 */
export function matchPresetBaseUrlOption(
  preset: Pick<ProviderTypePreset, 'baseUrlOptions'> | undefined,
  url: string | undefined | null,
): string | null {
  if (!preset?.baseUrlOptions?.length || !url) return null
  const wanted = normalizeBaseUrlForCompare(url)
  return preset.baseUrlOptions.find(o => normalizeBaseUrlForCompare(o.url) === wanted)?.url ?? null
}

/**
 * The base URL a provider actually talks to. Editable presets keep the stored
 * URL; fixed presets use the preset URL, except multi-region presets
 * (`baseUrlOptions`) which keep a stored URL from their allowed list and fall
 * back to the preset default for anything else (incl. legacy configs).
 */
export function resolveEffectiveBaseUrl(
  providerType: ProviderType,
  storedBaseUrl: string | undefined | null,
): string {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  if (!preset || preset.urlEditable) return storedBaseUrl ?? ''
  return matchPresetBaseUrlOption(preset, storedBaseUrl) ?? preset.baseUrl
}

/**
 * Validates a caller-supplied base URL for a multi-region preset. Returns the
 * canonical option URL, the input unchanged when it is empty or the preset
 * has no `baseUrlOptions`, and throws for a URL outside the allowed list.
 */
function validatePresetBaseUrlInput(
  providerType: ProviderType,
  baseUrl: string | undefined,
): string | undefined {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  if (!preset?.baseUrlOptions?.length || !baseUrl) return baseUrl
  const match = matchPresetBaseUrlOption(preset, baseUrl)
  if (!match) {
    const allowed = preset.baseUrlOptions.map(o => o.url).join(', ')
    throw new Error(`Invalid base URL for ${preset.label}: must be one of ${allowed}`)
  }
  return match
}

/**
 * Get providers with API keys decrypted
 */
export function loadProvidersDecrypted(): ProvidersFile {
  const file = loadProviders()
  return {
    ...file,
    providers: file.providers.map(p => {
      // Sync fixed URLs from presets (handles preset URL changes)
      const preset = PROVIDER_TYPE_PRESETS[p.providerType]
      const baseUrl = (preset && !preset.urlEditable) ? resolveEffectiveBaseUrl(p.providerType, p.baseUrl) : p.baseUrl

      const decryptedApiKey = tryDecryptField(p.apiKey, `API key for provider "${p.name}"`) ?? p.apiKey
      const decryptedExtraFields = decryptExtraFields(p.providerType, p.extraFields, p.name)

      let decryptedOAuth: OAuthCredentialsStored | undefined
      if (p.oauthCredentials) {
        try {
          decryptedOAuth = decryptOAuthCredentials(p.oauthCredentials)
        } catch (err) {
          console.warn(`[axiom] Skipping OAuth credentials for provider "${p.name}": ${(err as Error).message}`)
          decryptedOAuth = undefined
        }
      }

      return {
        ...p,
        baseUrl,
        apiKey: decryptedApiKey,
        extraFields: decryptedExtraFields,
        oauthCredentials: decryptedOAuth,
      }
    }),
  }
}

/**
 * Get providers with API keys masked for display
 */
export type MaskedProviderConfig = ProviderConfig & {
  apiKeyMasked: string
  extraFieldsSet: Record<string, boolean>
}

export type MaskedProvidersFile = Omit<ProvidersFile, 'providers'> & {
  providers: MaskedProviderConfig[]
}

export function loadProvidersMasked(): MaskedProvidersFile {
  const file = loadProvidersDecrypted() // Already syncs URLs from presets
  return {
    ...file,
    providers: file.providers.map(p => {
      const { extraFields, extraFieldsSet } = maskProviderExtraFields(p.providerType, p.extraFields)
      return {
        ...p,
        apiKey: '', // Never send real key to frontend
        apiKeyMasked: p.apiKey ? maskApiKey(p.apiKey) : '',
        extraFields,
        extraFieldsSet,
        oauthCredentials: p.oauthCredentials ? { refresh: '', access: '', expires: p.oauthCredentials.expires } : undefined,
      }
    }),
  }
}

/**
 * Encrypt OAuth credentials for storage
 */
export function encryptOAuthCredentials(creds: OAuthCredentials): OAuthCredentialsStored {
  const { refresh, access, expires, ...extra } = creds
  return {
    refresh: encrypt(refresh),
    access: encrypt(access),
    expires,
    extra: Object.keys(extra).length > 0 ? encrypt(JSON.stringify(extra)) : undefined,
  }
}

/**
 * Attempt to decrypt a single encrypted field, returning `undefined` on
 * failure (logs a warning). Lets callers skip unreadable fields instead of
 * bringing down the entire server when e.g. the encryption key rotated.
 */
function tryDecryptField(value: string | undefined, label: string): string | undefined {
  if (!value) return value
  if (!isEncrypted(value)) return value
  try {
    return decrypt(value)
  } catch (err) {
    console.warn(`[axiom] Failed to decrypt ${label}: ${(err as Error).message}. Field will be treated as absent. Set ENCRYPTION_KEY correctly or re-enter the value via the web UI.`)
    return undefined
  }
}

/**
 * Decrypt OAuth credentials from storage. Individual fields that fail to
 * decrypt are dropped with a warning rather than throwing — this keeps the
 * server booting even when a stale `providers.json` has credentials
 * encrypted under a previous key.
 */
function decryptOAuthCredentials(stored: OAuthCredentialsStored): OAuthCredentialsStored {
  return {
    refresh: tryDecryptField(stored.refresh, 'OAuth refresh token') ?? stored.refresh,
    access: tryDecryptField(stored.access, 'OAuth access token') ?? stored.access,
    expires: stored.expires,
    extra: stored.extra ? (tryDecryptField(stored.extra, 'OAuth extra payload') ?? stored.extra) : stored.extra,
  }
}

/**
 * Convert stored OAuth credentials to pi-ai OAuthCredentials format
 */
export function storedToOAuthCredentials(stored: OAuthCredentialsStored): OAuthCredentials {
  const base: OAuthCredentials = {
    refresh: stored.refresh,
    access: stored.access,
    expires: stored.expires,
  }
  if (stored.extra) {
    try {
      const extraFields = JSON.parse(stored.extra) as Record<string, unknown>
      Object.assign(base, extraFields)
    } catch {
      // Ignore parse errors
    }
  }
  return base
}

/**
 * Generate a unique provider ID
 */
function generateProviderId(): string {
  return crypto.randomUUID()
}

/**
 * Add a new provider (API key based)
 */
export function addProvider(input: {
  name: string
  providerType: ProviderType
  baseUrl?: string
  apiKey?: string
  enabledModels: string[]
  degradedThresholdMs?: number
  healthCheckTimeoutMs?: number
  textVerbosity?: TextVerbosity
  transport?: ProviderTransport
  promptProfile?: PromptProfile
  /** Optional data policy (region/training); absent → derived default. */
  dataPolicy?: DataPolicyInput
  extraFields?: Record<string, string>
}): ProviderConfig {
  const preset = PROVIDER_TYPE_PRESETS[input.providerType]
  if (!preset) {
    throw new Error(`Unknown provider type: ${input.providerType}`)
  }

  const file = loadProviders()

  // Check for duplicate name
  if (file.providers.some(p => p.name === input.name)) {
    throw new Error(`Provider with name "${input.name}" already exists`)
  }

  const validatedBaseUrl = validatePresetBaseUrlInput(input.providerType, input.baseUrl)

  // Models may be added after creation via the "Add Model" flow, so a provider
  // can be created with no enabled models yet.
  const enabledModels = input.enabledModels ?? []

  const provider: ProviderConfig = {
    id: generateProviderId(),
    name: input.name,
    type: preset.apiType,
    providerType: input.providerType,
    provider: preset.providerName,
    baseUrl: validatedBaseUrl || preset.baseUrl,
    apiKey: input.apiKey ? encrypt(input.apiKey) : '',
    enabledModels,
    degradedThresholdMs: input.degradedThresholdMs ?? 5000,
    healthCheckTimeoutMs: input.healthCheckTimeoutMs ?? getDefaultHealthCheckTimeoutMs(input.providerType),
    ...(input.textVerbosity && presetSupportsTextVerbosity(input.providerType)
      && { textVerbosity: input.textVerbosity }),
    ...(input.transport && input.transport !== 'sse' && presetSupportsTransport(input.providerType)
      && { transport: input.transport }),
    // 'full' is the default — only persist the non-default 'slim' value.
    ...(input.promptProfile === 'slim' && { promptProfile: input.promptProfile }),
    ...(input.dataPolicy && (input.dataPolicy.region || input.dataPolicy.training)
      ? { dataPolicy: input.dataPolicy }
      : {}),
    ...((() => {
      const extra = sanitizeExtraFieldsForStorage(input.providerType, input.extraFields)
      return extra ? { extraFields: extra } : {}
    })()),
    status: 'untested',
    authMethod: preset.authMethod,
  }

  file.providers.push(provider)

  // If this is the first provider, make it active
  if (file.providers.length === 1) {
    file.activeProvider = provider.id
    if (enabledModels[0]) file.activeModel = enabledModels[0]
  }

  saveProviders(file)
  return provider
}

/**
 * Base URL of an OAuth provider. Kimi Code: the region recorded in the
 * credential wins, so auth host and API base always match; other presets use
 * the validated region choice or the preset default.
 */
function oauthProviderBaseUrl(
  providerType: ProviderType,
  baseUrl: string | undefined,
  credentials: OAuthCredentials,
): string {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  if (preset?.oauthProviderId === 'kimi-coding') {
    // A fresh sign-in always records its region; no guessing from the URL.
    const region = requireKimiCodingRegionOfCredential(credentials as { region?: unknown })
    return KIMI_CODING_REGIONS[region].apiBaseUrl
  }
  return resolveEffectiveBaseUrl(providerType, validatePresetBaseUrlInput(providerType, baseUrl)) || preset.baseUrl
}

/**
 * Add a new OAuth-authenticated provider
 */
export function addOAuthProvider(input: {
  name: string
  providerType: ProviderType
  enabledModels: string[]
  degradedThresholdMs?: number
  healthCheckTimeoutMs?: number
  textVerbosity?: TextVerbosity
  transport?: ProviderTransport
  oauthCredentials: OAuthCredentials
  /** Region choice of a multi-region preset (validated against its options). */
  baseUrl?: string
}): ProviderConfig {
  const preset = PROVIDER_TYPE_PRESETS[input.providerType]
  if (!preset) {
    throw new Error(`Unknown provider type: ${input.providerType}`)
  }
  if (preset.authMethod !== 'oauth') {
    throw new Error(`Provider type "${input.providerType}" does not use OAuth`)
  }

  const file = loadProviders()

  // Check for duplicate name
  if (file.providers.some(p => p.name === input.name)) {
    throw new Error(`Provider with name "${input.name}" already exists`)
  }

  const enabledModels = input.enabledModels ?? []

  const provider: ProviderConfig = {
    id: generateProviderId(),
    name: input.name,
    type: preset.apiType,
    providerType: input.providerType,
    provider: preset.providerName,
    baseUrl: oauthProviderBaseUrl(input.providerType, input.baseUrl, input.oauthCredentials),
    apiKey: '',
    enabledModels,
    degradedThresholdMs: input.degradedThresholdMs ?? 5000,
    healthCheckTimeoutMs: input.healthCheckTimeoutMs ?? getDefaultHealthCheckTimeoutMs(input.providerType),
    ...(input.textVerbosity && presetSupportsTextVerbosity(input.providerType)
      && { textVerbosity: input.textVerbosity }),
    ...(input.transport && input.transport !== 'sse' && presetSupportsTransport(input.providerType)
      && { transport: input.transport }),
    status: 'untested',
    authMethod: 'oauth',
    oauthCredentials: encryptOAuthCredentials(input.oauthCredentials),
  }

  file.providers.push(provider)

  if (file.providers.length === 1) {
    file.activeProvider = provider.id
    if (enabledModels[0]) file.activeModel = enabledModels[0]
  }

  saveProviders(file)
  return provider
}

/**
 * Update an existing provider
 */
export function updateProvider(id: string, input: {
  name?: string
  providerType?: ProviderType
  baseUrl?: string
  apiKey?: string
  enabledModels?: string[]
  degradedThresholdMs?: number
  healthCheckTimeoutMs?: number
  textVerbosity?: TextVerbosity | null
  transport?: ProviderTransport | null
  promptProfile?: PromptProfile | null
  /** `null` clears the block and falls back to the derived data policy. */
  dataPolicy?: DataPolicyInput | null
  extraFields?: Record<string, string>
}): ProviderConfig {
  const file = loadProviders()
  const index = file.providers.findIndex(p => p.id === id)
  if (index === -1) {
    throw new Error(`Provider not found: ${id}`)
  }

  const existing = file.providers[index]

  // Check for duplicate name (if name is being changed)
  if (input.name && input.name !== existing.name && file.providers.some(p => p.name === input.name)) {
    throw new Error(`Provider with name "${input.name}" already exists`)
  }

  const providerTypeChanged = Boolean(input.providerType && input.providerType !== existing.providerType)

  // If providerType is being changed, update derived fields
  if (providerTypeChanged && input.providerType) {
    const preset = PROVIDER_TYPE_PRESETS[input.providerType]
    if (!preset) {
      throw new Error(`Unknown provider type: ${input.providerType}`)
    }
    existing.providerType = input.providerType
    existing.type = preset.apiType
    existing.provider = preset.providerName
    existing.authMethod = preset.authMethod
    delete existing.extraFields
    // The live list of the old type no longer applies: the next refresh of
    // the new type records a fresh baseline.
    delete existing.liveModelsBaselineAt
    if (!input.baseUrl) {
      existing.baseUrl = preset.baseUrl
    }
    // Credentials belong to the type (and host) that issued them. Carrying
    // them over would send e.g. an Anthropic access token to api.kimi.com, so
    // every type change drops them: OAuth types need a new sign-in, API-key
    // types a key entered together with the change.
    delete existing.oauthCredentials
    invalidateOAuthCredentialState(existing.id)
    if (input.apiKey === undefined) existing.apiKey = ''
  }

  if (input.name !== undefined) existing.name = input.name
  if (input.baseUrl !== undefined) {
    existing.baseUrl = validatePresetBaseUrlInput(existing.providerType, input.baseUrl) ?? input.baseUrl
  }
  if (input.apiKey !== undefined) existing.apiKey = input.apiKey ? encrypt(input.apiKey) : ''
  if (input.enabledModels !== undefined) {
    existing.enabledModels = input.enabledModels
  }
  if (input.degradedThresholdMs !== undefined) existing.degradedThresholdMs = input.degradedThresholdMs
  if (input.healthCheckTimeoutMs !== undefined) existing.healthCheckTimeoutMs = input.healthCheckTimeoutMs
  if (input.extraFields !== undefined) {
    existing.extraFields = mergeExtraFieldsForUpdate(existing.providerType, existing.extraFields, input.extraFields)
  }
  if (input.textVerbosity !== undefined) {
    if (input.textVerbosity === null || !presetSupportsTextVerbosity(existing.providerType)) {
      // Either the caller explicitly cleared the value or the (possibly
      // newly-changed) provider type does not consume textVerbosity. In
      // both cases we drop it rather than persisting a no-op.
      delete existing.textVerbosity
    } else {
      existing.textVerbosity = input.textVerbosity
    }
  } else if (existing.textVerbosity && !presetSupportsTextVerbosity(existing.providerType)) {
    // Provider type was switched to one that does not support textVerbosity
    // — strip the now-orphaned value so it does not silently persist.
    delete existing.textVerbosity
  }
  if (input.transport !== undefined) {
    if (input.transport === null || input.transport === 'sse' || !presetSupportsTransport(existing.providerType)) {
      // Caller explicitly cleared, asked for the SSE default, or switched to
      // a provider type that does not consume `transport`. In all three
      // cases we drop the field rather than persisting a no-op.
      delete existing.transport
    } else {
      existing.transport = input.transport
    }
  } else if (existing.transport && !presetSupportsTransport(existing.providerType)) {
    // Provider type was switched to one that does not support transport
    // — strip the now-orphaned value so it does not silently persist.
    delete existing.transport
  }
  if (input.promptProfile !== undefined) {
    if (input.promptProfile === null || input.promptProfile === 'full') {
      // Caller explicitly cleared the value or asked for the default — drop
      // the field rather than persisting a no-op.
      delete existing.promptProfile
    } else {
      existing.promptProfile = input.promptProfile
    }
  }
  if (input.dataPolicy !== undefined) {
    // An empty block means "use the derived default" (data-policy.ts), so it
    // is removed instead of written as `{}`.
    const next = input.dataPolicy && (input.dataPolicy.region || input.dataPolicy.training)
      ? {
          ...(input.dataPolicy.region ? { region: input.dataPolicy.region } : {}),
          ...(input.dataPolicy.training ? { training: input.dataPolicy.training } : {}),
        }
      : null
    if (next) existing.dataPolicy = next
    else delete existing.dataPolicy
  }

  // For providers with fixed URLs, always sync from preset
  const currentPreset = PROVIDER_TYPE_PRESETS[existing.providerType]
  if (currentPreset && !currentPreset.urlEditable) {
    existing.baseUrl = resolveEffectiveBaseUrl(existing.providerType, existing.baseUrl)
  }

  // Kimi Code OAuth: the token is bound to the region that issued it. A
  // region (base URL) change keeps the token only if it still matches that
  // region; otherwise the token is dropped and a new sign-in is needed —
  // never silently sent to the other region's host.
  if (currentPreset?.oauthProviderId === 'kimi-coding' && existing.oauthCredentials) {
    const tokenRegion = (() => {
      try {
        return kimiCodingRegionOfCredential(
          storedToOAuthCredentials(decryptOAuthCredentials(existing.oauthCredentials!)) as { region?: unknown },
        )
      } catch {
        return null
      }
    })()
    const urlRegion = kimiCodingRegionForBaseUrl(resolveEffectiveBaseUrl(existing.providerType, existing.baseUrl))
    if (!tokenRegion || tokenRegion !== urlRegion) {
      delete existing.oauthCredentials
      invalidateOAuthCredentialState(existing.id)
    }
  }

  // Reset status when config changes
  existing.status = 'untested'

  file.providers[index] = existing
  saveProviders(file)
  return existing
}

/** Thrown when a provider id does not resolve to a configured provider. */
export class ProviderNotFoundError extends Error {
  constructor(providerId: string) {
    super(`Provider not found: ${providerId}`)
    this.name = 'ProviderNotFoundError'
  }
}

/**
 * Patch a single model entry within a provider's `models[]` array, creating
 * the entry on the fly when it does not exist yet. Default metadata
 * (name, context window, reasoning, cost) is populated from the local
 * `PROVIDER_TYPE_MODEL_OVERRIDES` catalog or the pi-ai catalog so a freshly
 * created entry is usable by `buildModel()` immediately; only the fields
 * supplied in `patch` are overwritten.
 */
export function updateProviderModel(
  providerId: string,
  modelId: string,
  patch: {
    name?: string
    description?: string
    contextWindow?: number
    cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
    /** ollama-native only; null removes the override. */
    reasoning?: boolean | null
    /** ollama-native only; null removes the configured baseline. */
    ollamaNumCtx?: number | null
  },
): ProviderConfig {
  const file = loadProviders()
  const provider = file.providers.find(p => p.id === providerId)
  if (!provider) {
    throw new ProviderNotFoundError(providerId)
  }
  // Native-only metadata: rejected (before any write) for every other type so
  // the /v1 and hosted wires can never change through this path.
  const nativeOnly = (['reasoning', 'ollamaNumCtx'] as const).filter(k => patch[k] !== undefined)
  if (nativeOnly.length > 0 && provider.providerType !== 'ollama-native') {
    throw new Error(`${nativeOnly.join(', ')} can only be set for native Ollama providers (ollama-native)`)
  }
  if (patch.ollamaNumCtx !== undefined && patch.ollamaNumCtx !== null && !isValidNumCtxBaseline(patch.ollamaNumCtx)) {
    throw new Error(`invalid ollamaNumCtx ${String(patch.ollamaNumCtx)}`)
  }

  if (!provider.models) provider.models = []
  let entry = provider.models.find(m => m.id === modelId)
  if (!entry) {
    const override = findOverrideModel(provider.providerType, modelId)
    if (override) {
      entry = { ...override, cost: override.cost ? { ...override.cost } : undefined }
    } else {
      const piModel = findPiAiCatalogModel(provider.providerType, modelId)
      entry = piModel
        ? {
            id: modelId,
            name: piModel.name,
            contextWindow: piModel.contextWindow,
            maxTokens: piModel.maxTokens,
            reasoning: piModel.reasoning,
            cost: {
              input: piModel.cost.input,
              output: piModel.cost.output,
              cacheRead: piModel.cost.cacheRead,
              cacheWrite: piModel.cost.cacheWrite,
            },
          }
        : { id: modelId }
    }
    provider.models.push(entry)
  }

  if (patch.name !== undefined) {
    const trimmed = patch.name.trim()
    entry.name = trimmed ? trimmed : undefined
  }

  if (patch.description !== undefined) {
    const trimmed = patch.description.trim()
    entry.description = trimmed ? trimmed : undefined
  }

  if (patch.contextWindow !== undefined && patch.contextWindow > 0) {
    entry.contextWindow = patch.contextWindow
  }

  if (patch.reasoning === null) delete entry.reasoning
  else if (patch.reasoning !== undefined) entry.reasoning = patch.reasoning

  if (patch.ollamaNumCtx === null) delete entry.ollamaNumCtx
  else if (patch.ollamaNumCtx !== undefined) entry.ollamaNumCtx = patch.ollamaNumCtx

  if (patch.cost) {
    if (!entry.cost) entry.cost = { input: 0, output: 0 }
    if (patch.cost.input !== undefined) entry.cost.input = patch.cost.input
    if (patch.cost.output !== undefined) entry.cost.output = patch.cost.output
    if (patch.cost.cacheRead !== undefined) entry.cost.cacheRead = patch.cost.cacheRead
    if (patch.cost.cacheWrite !== undefined) entry.cost.cacheWrite = patch.cost.cacheWrite
  }

  saveProviders(file)
  return provider
}

/**
 * Kimi Code region of a provider entry, derived from its effective base URL.
 * `null` for every other provider type.
 */
function kimiRegionOfEntry(provider: Pick<ProviderConfig, 'providerType' | 'baseUrl'>): string | null {
  if (PROVIDER_TYPE_PRESETS[provider.providerType]?.oauthProviderId !== 'kimi-coding') return null
  return kimiCodingRegionForBaseUrl(resolveEffectiveBaseUrl(provider.providerType, provider.baseUrl))
}

/**
 * Store the credentials of a completed sign-in (new login / "Renew token").
 *
 * The write is conditional: `expectedProviderType` and `expectedBaseUrl`
 * describe the entry as it was when the sign-in started. If the type or the
 * (Kimi) region changed in the meantime the sign-in is discarded with an error
 * instead of being written into an entry it was not issued for. A Kimi token
 * is only stored together with the region that issued it: the base URL follows
 * the token only when the entry still has the region the login started from
 * (a deliberate region change via "Renew token"); without `expectedBaseUrl` a
 * token of another region is refused instead of silently moving the entry.
 *
 * Any in-flight refresh of the previous sign-in is invalidated, so its late
 * result can never overwrite the new credentials.
 */
export function updateOAuthCredentials(
  id: string,
  credentials: OAuthCredentials,
  options?: { expectedProviderType?: ProviderType | string; expectedBaseUrl?: string | null },
): void {
  const file = loadProviders()
  const provider = file.providers.find(p => p.id === id)
  if (!provider) return
  if (options?.expectedProviderType && provider.providerType !== options.expectedProviderType) {
    throw new Error(
      `Provider "${provider.name}" is no longer of type ${options.expectedProviderType}; sign-in discarded.`,
    )
  }
  if (PROVIDER_TYPE_PRESETS[provider.providerType]?.oauthProviderId === 'kimi-coding') {
    const tokenRegion = requireKimiCodingRegionOfCredential(credentials as { region?: unknown })
    const entryRegion = kimiRegionOfEntry(provider)
    if (options?.expectedBaseUrl !== undefined) {
      const startRegion = kimiRegionOfEntry({ providerType: provider.providerType, baseUrl: options.expectedBaseUrl ?? '' })
      if (entryRegion !== startRegion) {
        throw new Error(
          `The region of provider "${provider.name}" changed while signing in; sign-in discarded. Sign in again.`,
        )
      }
      // Keep the API base on the region of the (re-)issued token.
      provider.baseUrl = oauthProviderBaseUrl(provider.providerType, provider.baseUrl, credentials)
    } else if (tokenRegion !== entryRegion) {
      throw new Error(
        `The sign-in for provider "${provider.name}" belongs to another region; sign-in discarded. Sign in again.`,
      )
    }
  }
  provider.oauthCredentials = encryptOAuthCredentials(credentials)
  invalidateOAuthCredentialState(id)
  saveProviders(file)
}

/**
 * Delete a provider
 */
export function deleteProvider(id: string): void {
  const file = loadProviders()
  const index = file.providers.findIndex(p => p.id === id)
  if (index === -1) {
    throw new Error(`Provider not found: ${id}`)
  }

  // Cannot delete the active provider
  if (file.activeProvider === id) {
    throw new Error('Cannot delete the active provider. Set another provider as active first.')
  }

  // Clean up fallback if it points to this provider
  if (file.fallbackProvider === id) {
    delete file.fallbackProvider
    delete file.fallbackModel
  }

  file.providers.splice(index, 1)
  invalidateOAuthCredentialState(id)
  saveProviders(file)
}

/**
 * Set the active provider
 */
export function setActiveProvider(id: string, modelId?: string): void {
  const file = loadProviders()
  const provider = file.providers.find(p => p.id === id)
  if (!provider) {
    throw new Error(`Provider not found: ${id}`)
  }
  file.activeProvider = id
  if (modelId !== undefined) {
    file.activeModel = modelId
  } else {
    file.activeModel = getProviderDefaultModel(provider)
  }
  saveProviders(file)
}

/**
 * Set the active model ID (within the current active provider).
 */
export function setActiveModel(modelId: string): void {
  const file = loadProviders()
  if (!file.activeProvider) {
    throw new Error('No active provider set')
  }
  const provider = file.providers.find(p => p.id === file.activeProvider)
  if (!provider) {
    throw new Error('Active provider not found')
  }
  const enabled = provider.enabledModels ?? []
  if (!enabled.includes(modelId)) {
    throw new Error(`Model "${modelId}" is not enabled for provider "${provider.name}"`)
  }
  file.activeModel = modelId
  saveProviders(file)
}

/**
 * Get the active model ID.
 */
export function getActiveModelId(): string | null {
  const file = loadProviders()
  if (!file.activeProvider) return null
  const provider = file.providers.find(p => p.id === file.activeProvider)
  if (!provider) return null
  return file.activeModel ?? (getProviderDefaultModel(provider) || null)
}

/**
 * Update a provider's status
 */
export function updateProviderStatus(id: string, status: 'connected' | 'error' | 'untested', modelId?: string): void {
  const file = loadProviders()
  const provider = file.providers.find(p => p.id === id)
  if (!provider) return

  if (modelId) {
    // Update per-model status
    if (!provider.modelStatuses) provider.modelStatuses = {}
    provider.modelStatuses[modelId] = status
    // Also derive overall provider status from model statuses
    const enabled = provider.enabledModels ?? []
    const statuses = enabled.map(m => provider.modelStatuses?.[m] ?? 'untested')
    if (statuses.every(s => s === 'connected')) provider.status = 'connected'
    else if (statuses.some(s => s === 'error')) provider.status = 'error'
    else provider.status = 'untested'
  } else {
    provider.status = status
  }

  saveProviders(file)
}

/**
 * Get the fallback provider configuration (decrypted), or null if not configured.
 */
export function getFallbackProvider(): ProviderConfig | null {
  const file = loadProvidersDecrypted()
  if (!file.fallbackProvider) return null

  const found = file.providers.find(p => p.id === file.fallbackProvider)
  return found ?? null
}

/**
 * Set the fallback provider by ID. Validates that the ID exists and is not the active provider.
 */
export function setFallbackProvider(id: string, modelId?: string): void {
  const file = loadProviders()
  const provider = file.providers.find(p => p.id === id)
  if (!provider) {
    throw new Error(`Provider not found: ${id}`)
  }
  if (file.activeProvider === id) {
    // Only reject if both provider AND model match the active selection
    const activeProviderConfig = file.providers.find(p => p.id === file.activeProvider)
    const activeModel = file.activeModel ?? (activeProviderConfig ? getProviderDefaultModel(activeProviderConfig) : undefined)
    const fbModel = modelId ?? getProviderDefaultModel(provider)
    if (activeModel === fbModel) {
      throw new Error('Fallback cannot be the same provider and model as the active selection')
    }
  }
  file.fallbackProvider = id
  if (modelId !== undefined) {
    file.fallbackModel = modelId
  } else {
    file.fallbackModel = getProviderDefaultModel(provider)
  }
  saveProviders(file)
}

/**
 * Clear the fallback provider setting.
 */
export function clearFallbackProvider(): void {
  const file = loadProviders()
  delete file.fallbackProvider
  delete file.fallbackModel
  saveProviders(file)
}

/**
 * Get the fallback model ID.
 */
export function getFallbackModelId(): string | null {
  const file = loadProviders()
  if (!file.fallbackProvider) return null
  const provider = file.providers.find(p => p.id === file.fallbackProvider)
  if (!provider) return null
  return file.fallbackModel ?? (getProviderDefaultModel(provider) || null)
}

/**
 * Get the active provider configuration
 */
export function getActiveProvider(): ProviderConfig | null {
  const file = loadProvidersDecrypted()
  if (file.providers.length === 0) return null

  if (file.activeProvider) {
    const found = file.providers.find(p => p.id === file.activeProvider)
    if (found) return found
  }

  // Default to first provider
  return file.providers[0]
}

/**
 * Resolve the pi-ai OAuthAuth implementation for one of our supported OAuth
 * provider ids. Since pi-ai 0.80.8 the standalone oauth helper module
 * (`getOAuthProvider`/`getOAuthApiKey`) is gone; each provider object now
 * carries its auth flows under `provider.auth.oauth`.
 */
const PI_OAUTH_PROVIDER_FACTORIES: Record<string, () => { auth?: { oauth?: OAuthAuth } }> = {
  'anthropic': anthropicProvider,
  'github-copilot': githubCopilotProvider,
  'openai-codex': openaiCodexProvider,
  // Own region-aware device flow (pi-ai's is pinned to the China host). The
  // shared instance refreshes against the region stored in each credential.
  'kimi-coding': () => ({ auth: { oauth: createKimiCodingOAuth() } }),
}

const piOAuthAuthCache = new Map<string, OAuthAuth | null>()

export function getPiOAuthAuth(oauthProviderId: string): OAuthAuth | null {
  let cached = piOAuthAuthCache.get(oauthProviderId)
  if (cached === undefined) {
    const factory = PI_OAUTH_PROVIDER_FACTORIES[oauthProviderId]
    cached = factory ? factory().auth?.oauth ?? null : null
    piOAuthAuthCache.set(oauthProviderId, cached)
  }
  return cached
}

/**
 * The OAuth flow for a NEW sign-in. Region-aware flows (Kimi Code) need the
 * region before the device code is requested; it is derived from the chosen
 * base URL so auth host and API base can never diverge. All other providers
 * get the shared {@link getPiOAuthAuth} instance.
 */
export function getOAuthAuthForLogin(providerType: ProviderType, baseUrl?: string | null): OAuthAuth | null {
  const preset = PROVIDER_TYPE_PRESETS[providerType]
  if (!preset?.oauthProviderId) return null
  if (preset.oauthProviderId === 'kimi-coding') {
    return createKimiCodingOAuth(kimiCodingRegionForBaseUrl(resolveEffectiveBaseUrl(providerType, baseUrl)))
  }
  return getPiOAuthAuth(preset.oauthProviderId)
}

/**
 * Last request auth resolved per provider id. `OAuthAuth.toAuth()` may carry
 * a per-credential `baseUrl` (GitHub Copilot proxy endpoint) that pi-ai
 * < 0.80.8 applied via the now-removed `modifyModels`; `buildModel` (sync)
 * picks it up from here after `getApiKeyForProvider` (async) resolved it.
 */
const lastResolvedModelAuth = new Map<string, ModelAuth>()

/**
 * In-flight OAuth refresh per provider id. Anthropic (and other providers with
 * rotating refresh tokens) REVOKE the entire token family when an already-
 * rotated refresh token is presented again — so two concurrent turns that both
 * see an expired token and both call `refresh()` with the same stored refresh
 * token trigger a reuse-revocation and lock the account out (incident
 * 2026-07-22, surfaced under heavy parallel load). Coalescing concurrent
 * refreshes into a single call — and re-reading the freshest stored credential
 * inside it — guarantees each rotated refresh token is used exactly once.
 */
const inFlightOAuthRefresh = new Map<string, Promise<OAuthCredential>>()

/**
 * Running `refresh()` calls keyed by the ISSUER and the identity of the
 * refresh token they present (SHA-256, never the token itself), across all
 * provider entries. The per-provider lock above does not cover two entries
 * that hold the same stored credential (a duplicated provider, or the same
 * account added twice): both would present the same rotating refresh token,
 * and the second presentation is a reuse that revokes the token family
 * (review 2026-11, blocker). A second caller with the same issuer and refresh
 * token joins the running call instead. The issuer is part of the key: the
 * same token string at another issuer (another provider type, another Kimi
 * region / base URL) is a different credential and must never be joined or
 * handed over (review round 2, blocker).
 */
const inFlightRefreshByToken = new Map<string, Promise<OAuthCredential>>()

/**
 * Hard deadline of one `refresh()` call. The AbortSignal handed to the issuer
 * carries the same deadline, but a provider implementation that ignores the
 * signal must not keep every waiter (and both lock maps) blocked forever, so
 * the wait itself is raced against this timer as well.
 */
export const OAUTH_REFRESH_TIMEOUT_MS = 30_000

/**
 * Issuer identity of a stored OAuth entry: provider type plus effective API
 * base URL (for Kimi Code: the region). Tokens are only ever shared between
 * entries with the same issuer identity.
 */
function oauthIssuerKey(entry: Pick<ProviderConfig, 'providerType' | 'baseUrl'>): string {
  return `${entry.providerType}\u0000${resolveEffectiveBaseUrl(entry.providerType, entry.baseUrl)}`
}

function refreshTokenKey(issuerKey: string, refreshToken: string): string {
  return crypto.createHash('sha256').update(issuerKey).update('\u0000').update(refreshToken).digest('hex')
}

/**
 * One `refresh()` call with a hard deadline (see `OAUTH_REFRESH_TIMEOUT_MS`).
 * On expiry the signal is aborted and the returned promise rejects, whether
 * or not the issuer honours the signal. Residual risk (documented, not
 * solvable client-side): when the deadline hits after the issuer already
 * rotated server-side, the successor is lost and the stored, now consumed
 * refresh token is presented on the next attempt.
 */
function refreshWithDeadline(oauthAuth: OAuthAuth, credential: OAuthCredential): Promise<OAuthCredential> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`OAuth token refresh timed out after ${Math.round(OAUTH_REFRESH_TIMEOUT_MS / 1000)}s`)
      controller.abort(err)
      reject(err)
    }, OAUTH_REFRESH_TIMEOUT_MS)
    ;(timer as { unref?: () => void }).unref?.()
  })
  let call: Promise<OAuthCredential>
  try {
    call = Promise.resolve(oauthAuth.refresh(credential, controller.signal))
  } catch (err) {
    call = Promise.reject(err)
  }
  return Promise.race([call, deadline]).finally(() => clearTimeout(timer))
}

/** Where a shared-token refresh comes from: the presenting entry and its issuer. */
interface SharedRefreshOrigin {
  ownProviderId: string
  /** `null` for a caller-supplied credential without a stored entry: never shared. */
  issuerKey: string | null
}

/**
 * Present `base.refresh` to the issuer at most once per process and issuer:
 * join a running refresh of the same token at the same issuer, otherwise run
 * it and, on success, hand the successor to every other entry of the same
 * issuer that still stores the presented access and refresh token
 * (`propagateRotatedOAuthCredentials`), so none of them presents it later.
 * A joined result that is already expired is refreshed with ITS refresh
 * token. Every hop redacts its error against every credential presented so
 * far in the chain, so a waiter never receives a token in message, stack or
 * cause.
 */
async function refreshOncePerToken(
  oauthAuth: OAuthAuth,
  base: OAuthCredential,
  origin: SharedRefreshOrigin,
  force: boolean,
): Promise<OAuthCredential> {
  const lockScope = origin.issuerKey ?? `unshared\u0000${origin.ownProviderId}`
  const seen: OAuthCredential[] = [base]
  let current = base
  for (let hop = 0; hop < 4; hop++) {
    const key = refreshTokenKey(lockScope, current.refresh)
    const pending = inFlightRefreshByToken.get(key)
    if (pending) {
      const joined = await pending
      // `force`: the caller's access token was rejected; the joined result is
      // a different, fresh one. A non-rotating issuer (same refresh token
      // back) may be asked again; a rotated, already expired result continues
      // the chain with its own refresh token.
      if (force || Date.now() < joined.expires) return joined
      if (joined.refresh !== current.refresh) {
        current = joined
        seen.push(joined)
        continue
      }
    }
    const presented = current
    const secrets = [...seen]
    const run = refreshWithDeadline(oauthAuth, presented).catch((err: unknown) => {
      throw redactOAuthError(err, secrets)
    })
    inFlightRefreshByToken.set(key, run)
    try {
      const rotated = await run
      if (origin.issuerKey !== null) propagateRotatedOAuthCredentials(presented, rotated, origin.ownProviderId, origin.issuerKey)
      return rotated
    } finally {
      if (inFlightRefreshByToken.get(key) === run) inFlightRefreshByToken.delete(key)
    }
  }
  throw new Error('OAuth refresh did not converge (refresh token chain too long)')
}

/**
 * After `presented` was sent to the issuer and `rotated` came back: store the
 * successor in every OTHER OAuth entry of the same issuer (provider type and
 * effective base URL / region) whose stored access AND refresh token are the
 * presented ones (the expiry is not compared: identical tokens are the same
 * credential). An entry holding anything else — a newer access token of a
 * non-rotating issuer, another issuer's credential with the same token
 * string — is left alone. Load,
 * compare and save run synchronously (no await gap). The generation is not
 * bumped: the entries keep the same sign-in, only rotated.
 */
function propagateRotatedOAuthCredentials(
  presented: OAuthCredential,
  rotated: OAuthCredential,
  ownProviderId: string,
  issuerKey: string,
): void {
  try {
    const file = loadProviders()
    const { type: _type, ...toStore } = rotated
    let changed = false
    for (const entry of file.providers) {
      if (entry.id === ownProviderId || entry.authMethod !== 'oauth' || !entry.oauthCredentials) continue
      if (oauthIssuerKey(entry) !== issuerKey) continue
      let stored: OAuthCredentials
      try {
        stored = storedToOAuthCredentials(decryptOAuthCredentials(entry.oauthCredentials))
      } catch {
        continue
      }
      // Identical access AND refresh token = the same credential; the stored
      // expiry is metadata and may differ by a clock tick between entries
      // signed in from one login (review round 4). Ignoring it keeps the
      // successor flowing to every holder of the consumed refresh token,
      // while a newer access token (non-rotating issuer) still differs.
      if (stored.refresh !== presented.refresh || stored.access !== presented.access) continue
      const entryRegion = kimiRegionOfEntry(entry)
      if (entryRegion !== null && kimiCodingRegionOfCredential(rotated as { region?: unknown }) !== entryRegion) continue
      entry.oauthCredentials = encryptOAuthCredentials(toStore as OAuthCredentials)
      lastResolvedModelAuth.delete(entry.id)
      changed = true
    }
    if (changed) saveProviders(file)
  } catch (err) {
    console.warn(`[axiom] Could not hand the rotated OAuth token to entries sharing it: ${(err as Error).message}`)
  }
}

/** Token-free stand-in for a cause that cannot be redacted safely. */
const REDACTED_CAUSE = '[cause redacted]'

/** Deepest cause level that is redacted in place; anything deeper is replaced. */
const MAX_REDACTED_CAUSE_DEPTH = 5

/**
 * Error whose message, stack and cause chain no longer contain any
 * access/refresh token of `creds`. Mutates the error in place where possible
 * (keeps its class); a frozen error is replaced by a plain one without cause.
 * The chain is walked with a WeakSet (cycles are safe). A cause beyond
 * `MAX_REDACTED_CAUSE_DEPTH`, or a non-Error object cause that cannot be
 * serialised (e.g. cyclic), is replaced by `[cause redacted]` instead of
 * being kept as is (review round 3).
 */
function redactOAuthError(err: unknown, creds: ReadonlyArray<Partial<OAuthCredential> | undefined>): Error {
  const secrets = creds.flatMap(c => [c?.access, c?.refresh])
  const error = err instanceof Error ? err : new Error(redactSecrets(String(err), secrets))
  const visited = new WeakSet<object>()
  const scrub = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return redactSecrets(value, secrets)
    if (value === null || typeof value !== 'object') return value
    // Already being redacted further up the chain (cycle back to an error).
    if (visited.has(value)) return value
    if (depth > MAX_REDACTED_CAUSE_DEPTH) return REDACTED_CAUSE
    visited.add(value)
    if (!(value instanceof Error)) {
      // A plain object cause (e.g. a response body): replace it by its
      // redacted JSON when it carries a token; an object that cannot be
      // serialised (cycle, throwing getter) is replaced entirely.
      let json: string
      try {
        json = JSON.stringify(value)
      } catch {
        return REDACTED_CAUSE
      }
      if (typeof json !== 'string') return REDACTED_CAUSE
      const redacted = redactSecrets(json, secrets)
      return redacted === json ? value : redacted
    }
    for (const field of ['message', 'stack'] as const) {
      const text = value[field]
      if (typeof text !== 'string') continue
      const redacted = redactSecrets(text, secrets)
      if (redacted !== text) value[field] = redacted
    }
    if (value.cause !== undefined) {
      const cause = scrub(value.cause, depth + 1)
      if (cause !== value.cause) value.cause = cause
    }
    return value
  }
  try {
    scrub(error, 0)
  } catch {
    return new Error(redactSecrets(error.message, secrets))
  }
  return error
}

/**
 * Generation of the stored OAuth sign-in per provider id. Bumped whenever the
 * credential is replaced or invalidated outside a refresh: type change, region
 * change that drops the token, provider deletion, new sign-in. A refresh that
 * started under an older generation must not persist or hand out its result.
 */
const oauthCredentialGeneration = new Map<string, number>()

/**
 * Invalidate everything derived from the current OAuth sign-in of a provider:
 * bump its generation, forget the cached request auth and detach a running
 * refresh, so later callers start from the new state instead of joining (and
 * receiving the token of) the old one.
 */
function invalidateOAuthCredentialState(providerId: string): void {
  oauthCredentialGeneration.set(providerId, (oauthCredentialGeneration.get(providerId) ?? 0) + 1)
  lastResolvedModelAuth.delete(providerId)
  inFlightOAuthRefresh.delete(providerId)
}

/**
 * Current generation of the stored OAuth sign-in of a provider (bumped on new
 * sign-in, type change, region change that drops the token, deletion — not on
 * a plain token rotation). Lets callers bind work to one sign-in.
 */
export function getOAuthCredentialGeneration(providerId: string): number {
  return oauthCredentialGeneration.get(providerId) ?? 0
}

/** Thrown when the provider entry changed while its OAuth token was refreshed. */
export class OAuthCredentialsChangedError extends Error {
  constructor(providerId: string, detail: string) {
    super(
      `OAuth sign-in of provider ${providerId} changed during the token refresh (${detail}); `
      + 'the refreshed token was discarded. Sign in again via "Renew token" if the provider stays unavailable.',
    )
    this.name = 'OAuthCredentialsChangedError'
  }
}

/** State of a stored OAuth entry a refresh result is bound to. */
interface OAuthRefreshSnapshot {
  generation: number
  providerType: ProviderType
  authMethod: ProviderConfig['authMethod']
  /** Effective API base URL (for Kimi Code: the region). */
  baseUrl: string
  /** Hash of the stored credential; never the token itself. */
  credentialFingerprint: string
}

function oauthCredentialFingerprint(credentials: OAuthCredentials): string {
  return crypto.createHash('sha256').update(JSON.stringify(credentials)).digest('hex')
}

/**
 * Read the stored entry of `providerId` with its decrypted credential.
 * `undefined` when there is no such entry. Throws when the stored credential
 * cannot be decrypted (a refresh with a guessed credential would be wrong).
 */
function readOAuthRefreshState(providerId: string):
  | { snapshot: OAuthRefreshSnapshot | null; credentials: OAuthCredentials | null; entry: ProviderConfig }
  | undefined {
  const entry = loadProviders().providers.find(p => p.id === providerId)
  if (!entry) return undefined
  const credentials = entry.oauthCredentials
    ? storedToOAuthCredentials(decryptOAuthCredentials(entry.oauthCredentials))
    : null
  return {
    entry,
    credentials,
    snapshot: credentials
      ? {
          generation: oauthCredentialGeneration.get(providerId) ?? 0,
          providerType: entry.providerType,
          authMethod: entry.authMethod,
          baseUrl: resolveEffectiveBaseUrl(entry.providerType, entry.baseUrl),
          credentialFingerprint: oauthCredentialFingerprint(credentials),
        }
      : null,
  }
}

/** Why `current` is not the state `expected` was taken from, or null if it still is. */
function oauthSnapshotMismatch(expected: OAuthRefreshSnapshot, current: OAuthRefreshSnapshot | null): string | null {
  if (!current) return 'credentials removed'
  if (current.providerType !== expected.providerType || current.authMethod !== expected.authMethod) return 'provider type changed'
  if (current.baseUrl !== expected.baseUrl) return 'region or base URL changed'
  if (current.generation !== expected.generation || current.credentialFingerprint !== expected.credentialFingerprint) {
    return 'credentials replaced'
  }
  return null
}

/**
 * Compare-and-set for a refresh result: persist `rotated` only if the entry is
 * still exactly the one the refresh started from (same type, base URL/region,
 * credential and generation). Load, compare and save run synchronously, so no
 * other write can interleave. The base URL is never touched here.
 */
function storedMatches(entry: ProviderConfig, credential: OAuthCredentials): boolean {
  if (!entry.oauthCredentials) return false
  try {
    const stored = storedToOAuthCredentials(decryptOAuthCredentials(entry.oauthCredentials))
    return stored.access === credential.access && stored.refresh === credential.refresh && stored.expires === credential.expires
  } catch {
    return false
  }
}

function persistRefreshedOAuthCredentials(
  providerId: string,
  expected: OAuthRefreshSnapshot | null,
  rotated: OAuthCredentials,
): void {
  const file = loadProviders()
  const entry = file.providers.find(p => p.id === providerId)
  if (!expected) {
    // No stored entry when the refresh started (caller-supplied credential):
    // nothing to persist — unless an entry appeared meanwhile, which the
    // rotated token was not issued for.
    if (entry) throw new OAuthCredentialsChangedError(providerId, 'provider created')
    return
  }
  if (!entry) throw new OAuthCredentialsChangedError(providerId, 'provider deleted')
  // Report the most specific cause: a type or region switch also drops the
  // credentials, but the switch is what the user did.
  if (entry.providerType !== expected.providerType || entry.authMethod !== expected.authMethod) {
    throw new OAuthCredentialsChangedError(providerId, 'provider type changed')
  }
  if (resolveEffectiveBaseUrl(entry.providerType, entry.baseUrl) !== expected.baseUrl) {
    throw new OAuthCredentialsChangedError(providerId, 'region or base URL changed')
  }
  let current: OAuthRefreshSnapshot | null = null
  if (entry.oauthCredentials) {
    let stored: OAuthCredentials
    try {
      stored = storedToOAuthCredentials(decryptOAuthCredentials(entry.oauthCredentials))
    } catch {
      throw new OAuthCredentialsChangedError(providerId, 'stored credentials unreadable')
    }
    current = {
      generation: oauthCredentialGeneration.get(providerId) ?? 0,
      providerType: entry.providerType,
      authMethod: entry.authMethod,
      baseUrl: resolveEffectiveBaseUrl(entry.providerType, entry.baseUrl),
      credentialFingerprint: oauthCredentialFingerprint(stored),
    }
  }
  // The entry already holds exactly this credential: another entry sharing
  // the refresh token rotated it and handed the successor over
  // (`propagateRotatedOAuthCredentials`). Nothing to write.
  if (current && current.generation === expected.generation && storedMatches(entry, rotated)) return
  const mismatch = oauthSnapshotMismatch(expected, current)
  if (mismatch) throw new OAuthCredentialsChangedError(providerId, mismatch)
  // A Kimi token is bound to its region: never store one whose region is not
  // the entry's (the refresh follows the stored region, so this is a guard).
  const entryRegion = kimiRegionOfEntry(entry)
  if (entryRegion !== null && kimiCodingRegionOfCredential(rotated as { region?: unknown }) !== entryRegion) {
    throw new OAuthCredentialsChangedError(providerId, 'token region does not match the provider region')
  }
  entry.oauthCredentials = encryptOAuthCredentials(rotated)
  saveProviders(file)
}

export async function refreshOAuthCredentialsLocked(
  providerId: string,
  oauthAuth: OAuthAuth,
  fallbackCreds: OAuthCredential,
  options?: { force?: boolean; expectedProviderType?: ProviderType },
): Promise<OAuthCredential> {
  const existing = inFlightOAuthRefresh.get(providerId)
  if (existing) return existing

  const run = (async (): Promise<OAuthCredential> => {
    // Re-read the freshest stored credential: a refresh that JUST completed (in
    // this process) may already have rotated the token, in which case we must
    // not refresh again with the now-stale one. The state read here is what the
    // result will be bound to (compare-and-set below).
    let base = fallbackCreds
    let snapshot: OAuthRefreshSnapshot | null = null
    const state = readOAuthRefreshState(providerId)
    if (state) {
      if (options?.expectedProviderType && state.entry.providerType !== options.expectedProviderType) {
        throw new OAuthCredentialsChangedError(providerId, 'provider type changed')
      }
      if (state.entry.authMethod !== 'oauth' || !state.credentials || !state.snapshot) {
        // The sign-in was removed (type/region change) after the caller loaded
        // it: refreshing the caller's stale copy would resurrect it.
        throw new OAuthCredentialsChangedError(providerId, 'credentials removed')
      }
      base = { type: 'oauth', ...state.credentials }
      snapshot = state.snapshot
    }
    // `force` (the provider rejected the token before it expired on paper)
    // skips the expiry gate — but only if nobody else rotated in the
    // meantime. A credential that differs from the caller's is already the
    // fresh one, and rotating again would burn a refresh token for nothing.
    if (options?.force) {
      if (base.access !== fallbackCreds.access) return base
    } else if (Date.now() < base.expires) {
      return base
    }

    // pi-ai 0.84.1: OAuthAuth.refresh(credential, signal) requires an AbortSignal.
    // 30s cap mirrors upstream pi-oauth.ts; a hung refresh must not wedge the turn.
    let rotated: OAuthCredential
    try {
      // One presentation per refresh token across all entries (see
      // `inFlightRefreshByToken`), not only per provider id.
      rotated = await refreshOncePerToken(
        oauthAuth,
        base,
        { ownProviderId: providerId, issuerKey: state ? oauthIssuerKey(state.entry) : null },
        options?.force === true,
      )
    } catch (err) {
      // The message may end up in logs, the chat or the quota panel: strip any
      // token a transport layer may have echoed into it.
      throw redactOAuthError(err, [base, fallbackCreds])
    }
    const { type: _type, ...toStore } = rotated
    // The entry may have changed while the refresh was running (type or region
    // switch, credentials removed, new sign-in, provider deleted). Then the
    // rotated token is discarded — neither stored nor handed to any waiter.
    persistRefreshedOAuthCredentials(providerId, snapshot, toStore as OAuthCredentials)
    return rotated
  })()

  inFlightOAuthRefresh.set(providerId, run)
  // Only clear our own slot: an invalidation may have detached this run and a
  // newer refresh may already occupy it.
  void run
    .finally(() => {
      if (inFlightOAuthRefresh.get(providerId) === run) inFlightOAuthRefresh.delete(providerId)
    })
    .catch(() => {})
  return run
}

/**
 * Forced refreshes per provider id, so a burst of authentication failures
 * (several turns hitting the same rejecting provider) rotates the token once
 * instead of once per turn.
 */
const lastForcedOAuthRefresh = new Map<string, number>()
export const FORCED_OAUTH_REFRESH_MIN_INTERVAL_MS = 60_000

/**
 * Recover from a provider that answered an authentication error: for an OAuth
 * provider the stored credential is refreshed out of band (outside the normal
 * `expires` gate, since the provider just declared the token invalid) and the
 * caller is told that retrying the call is worthwhile.
 *
 * Returns false for API-key providers — a wrong static key stays wrong, and
 * retrying it only doubles the failure.
 *
 * Never throws: a failed refresh still returns true for OAuth providers,
 * because the stored token may be perfectly valid and the 401 spurious
 * (incident 2026-09-24: the very same credential worked one second earlier and
 * one minute later).
 */
export async function recoverOAuthAfterAuthFailure(
  providerId: string,
  now: number = Date.now(),
): Promise<boolean> {
  let provider: ProviderConfig | undefined
  try {
    provider = loadProvidersDecrypted().providers.find(p => p.id === providerId)
  } catch (err) {
    console.warn(`[axiom] Could not read providers while recovering ${providerId}: ${(err as Error).message}`)
    return false
  }
  if (!provider || provider.authMethod !== 'oauth' || !provider.oauthCredentials) return false

  const last = lastForcedOAuthRefresh.get(providerId) ?? 0
  if (now - last < FORCED_OAUTH_REFRESH_MIN_INTERVAL_MS) return true
  lastForcedOAuthRefresh.set(providerId, now)

  const preset = PROVIDER_TYPE_PRESETS[provider.providerType]
  const oauthAuth = preset?.oauthProviderId ? getPiOAuthAuth(preset.oauthProviderId) : null
  if (!oauthAuth) return true

  try {
    const creds: OAuthCredential = { type: 'oauth', ...storedToOAuthCredentials(provider.oauthCredentials) }
    const refreshed = await refreshOAuthCredentialsLocked(provider.id, oauthAuth, creds, {
      force: true,
      expectedProviderType: provider.providerType,
    })
    // Never log token material, only the new lifetime.
    console.warn(
      `[axiom] Provider ${providerId} rejected the access token; OAuth credentials re-resolved `
      + `(valid until ${new Date(refreshed.expires).toISOString()}).`,
    )
  } catch (err) {
    // A failed refresh is not a verdict about the stored token: retry anyway.
    const creds = (() => {
      try {
        return storedToOAuthCredentials(provider.oauthCredentials!)
      } catch {
        return undefined
      }
    })()
    const message = redactSecrets((err as Error).message, [creds?.access, creds?.refresh])
    console.error(`[axiom] Forced OAuth refresh for ${providerId} failed: ${message}`)
  }
  return true
}

/**
 * Get API key for a provider, handling OAuth token refresh
 */
export async function getApiKeyForProvider(provider: ProviderConfig): Promise<string> {
  // An OAuth provider without a stored sign-in (e.g. after a type or region
  // change dropped the old credentials) has no usable token: never fall back
  // to a leftover API key or a placeholder.
  if (provider.authMethod === 'oauth' && !provider.oauthCredentials) {
    throw new Error(`Provider "${provider.name}" is not signed in. Use "Renew token" in the provider settings to sign in.`)
  }
  // API key providers: return the key directly
  if (provider.authMethod !== 'oauth' || !provider.oauthCredentials) {
    // For providers that don't require an API key (e.g., local Ollama),
    // return a dummy key to satisfy downstream libraries (like the OpenAI SDK)
    // that require a non-empty API key string.
    if (!provider.apiKey) {
      const preset = PROVIDER_TYPE_PRESETS[provider.providerType]
      if (preset && !preset.requiresApiKey) {
        return 'no-key'
      }
    }
    return provider.apiKey
  }

  const preset = PROVIDER_TYPE_PRESETS[provider.providerType]
  if (!preset?.oauthProviderId) {
    return provider.apiKey
  }

  const oauthAuth = getPiOAuthAuth(preset.oauthProviderId)
  if (!oauthAuth) {
    throw new Error(`Unknown OAuth provider: ${preset.oauthProviderId}`)
  }

  // Convert stored credentials to pi-ai format
  let creds: OAuthCredential = { type: 'oauth', ...storedToOAuthCredentials(provider.oauthCredentials) }
  // Sign-in generation this resolution belongs to; a type/region change or new
  // sign-in during the awaits below must not leave its stale request auth behind.
  const generation = oauthCredentialGeneration.get(provider.id) ?? 0

  // Refresh when expired — serialized per provider so concurrent turns never
  // present the same rotated refresh token twice (which revokes the whole
  // family; incident 2026-07-22). refresh() surfaces the real failure cause
  // (e.g. `invalid_grant` when the refresh token itself expired and a UI
  // re-login is required) instead of a generic message.
  //
  // NOTE (upstream 0.84.1 merge): upstream replaced this locked path with
  // `getOAuthApiKey()` from pi-oauth.ts, which refreshes WITHOUT a per-provider
  // lock. We keep our serialized refresh deliberately — the SDK helper does not
  // guarantee that two concurrent turns never present the same rotated refresh
  // token (the exact failure that caused 4× Anthropic OAuth revokes in July).
  if (Date.now() >= creds.expires) {
    creds = await refreshOAuthCredentialsLocked(provider.id, oauthAuth, creds, {
      expectedProviderType: provider.providerType,
    })
  }

  const modelAuth = await oauthAuth.toAuth(creds)
  if ((oauthCredentialGeneration.get(provider.id) ?? 0) !== generation) {
    throw new OAuthCredentialsChangedError(provider.id, 'provider changed while resolving the token')
  }
  lastResolvedModelAuth.set(provider.id, modelAuth)

  if (!modelAuth.apiKey) {
    throw new Error(`Failed to get API key for OAuth provider ${provider.name}. Re-login may be required.`)
  }

  return modelAuth.apiKey
}

/**
 * Build a pi-ai Model object from a provider config
 */
export function getConfiguredPriceTable(): TokenPriceTable {
  try {
    ensureConfigTemplates()
    const settings = loadConfig<{ tokenPriceTable?: TokenPriceTable }>('settings.json')
    return {
      ...DEFAULT_PRICE_TABLE,
      ...(settings.tokenPriceTable ?? {}),
    }
  } catch {
    return { ...DEFAULT_PRICE_TABLE }
  }
}

/**
 * The provider's default/primary model id. Historically a dedicated
 * `defaultModel` field; now derived as the first enabled model.
 */
export function getProviderDefaultModel(provider: Pick<ProviderConfig, 'enabledModels'>): string {
  return provider.enabledModels?.[0] ?? ''
}

/** Copilot token format: `tid=...;exp=...;proxy-ep=proxy.individual.githubcopilot.com;...` */
function copilotBaseUrlFromToken(token: string): string | undefined {
  const proxyHost = token.match(/proxy-ep=([^;]+)/)?.[1]
  return proxyHost ? `https://${proxyHost.replace(/^proxy\./, 'api.')}` : undefined
}

/**
 * Kimi coding plan wire, pinned to what the pi-ai 1.0.0 catalog shipped.
 *
 * pi-ai 1.5.0 moved the whole `kimi-coding` catalog from Anthropic Messages
 * (`https://api.kimi.com/coding`) to OpenAI Chat Completions
 * (`https://api.kimi.com/coding/v1`, Kimi-specific `reasoning_effort` /
 * `reasoning_content` compat). Offtangent keeps the Anthropic Messages wire
 * the presets (`apiType`), the region switch (China / international base
 * without `/v1`), API-key auth (`x-api-key`) and the OAuth Bearer rewrite
 * (`withBearerAuth`) are built for; a protocol migration is a separate,
 * reviewed change and not part of the dependency bump.
 *
 * Per known model the 1.0.0 compat flags and thinking map are restored
 * exactly (the 1.5.2 entries only carry OpenAI-completions compat). Models
 * the catalog added later (e.g. `k3.1-pro`) get the common 1.0.0 baseline
 * (`forceAdaptiveThinking`) and keep their catalog thinking map.
 */
const KIMI_CODING_ANTHROPIC_WIRE_API = 'anthropic-messages'
const KIMI_CODING_THINKING_MAP_V1: NonNullable<Model<Api>['thinkingLevelMap']> = {
  off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
}
const KIMI_CODING_ANTHROPIC_WIRE: Record<string, { compat: Record<string, unknown>; thinkingLevelMap?: Model<Api>['thinkingLevelMap'] }> = {
  'k3': { compat: { allowEmptySignature: true, forceAdaptiveThinking: true }, thinkingLevelMap: KIMI_CODING_THINKING_MAP_V1 },
  'k3-256k': { compat: { forceAdaptiveThinking: true }, thinkingLevelMap: KIMI_CODING_THINKING_MAP_V1 },
  'kimi-for-coding': { compat: { allowEmptySignature: true, forceAdaptiveThinking: true }, thinkingLevelMap: KIMI_CODING_THINKING_MAP_V1 },
  // 1.0.0 had no thinking map for HighSpeed (pi-ai default mapping applies).
  'kimi-for-coding-highspeed': { compat: { forceAdaptiveThinking: true } },
}

/** Re-pin a `kimi-coding` catalog model to the Anthropic Messages wire. */
function pinKimiCodingAnthropicWire(model: Model<Api>): Model<Api> {
  const known = KIMI_CODING_ANTHROPIC_WIRE[model.id]
  const { thinkingLevelMap: catalogThinkingMap, compat: _openAiCompat, ...rest } = model
  const thinkingLevelMap = known ? known.thinkingLevelMap : catalogThinkingMap
  return {
    ...rest,
    api: KIMI_CODING_ANTHROPIC_WIRE_API as Api,
    compat: (known?.compat ?? { forceAdaptiveThinking: true }) as Model<Api>['compat'],
    ...(thinkingLevelMap && { thinkingLevelMap }),
  } as Model<Api>
}

/**
 * Catalog model whose wire contract (api, compat flags, image limits) a
 * live-discovered model of the same plan inherits. K3 carries the flags the
 * Kimi coding endpoint needs (adaptive thinking, empty signatures).
 */
/**
 * Wire fixes a catalog model gets on the catalog path (local override of the
 * thinking map / compat flags, pinned context window), applied to the
 * catalog sibling a live-only model inherits its contract from.
 */
function applyCatalogWireFixes(providerType: ProviderType, template: Model<Api>): Model<Api> {
  let out = template
  const wire = findOverrideModel(providerType, template.id)
  if (wire?.thinkingLevelMap || wire?.compat) {
    out = {
      ...out,
      ...(wire.thinkingLevelMap && { thinkingLevelMap: wire.thinkingLevelMap }),
      ...(wire.compat && { compat: wire.compat as Model<Api>['compat'] }),
    }
  }
  const pinned = CATALOG_CONTEXT_WINDOW_PINS[providerType]?.[template.id]
  return pinned !== undefined ? { ...out, contextWindow: pinned } : out
}

/**
 * Price of a live-only model as derived from its family template (E4), for
 * the Add Model dialog. Undefined when no template exists or the price is 0.
 */
export function getLiveDerivedModelCost(provider: ProviderConfig, id: string): { input: number; output: number } | undefined {
  const cost = liveDerivedModelConfig(provider, id)?.cost
  if (!cost || (!cost.input && !cost.output)) return undefined
  return { input: cost.input ?? 0, output: cost.output ?? 0 }
}

/**
 * Generic-build metadata of a live-only model (API-key providers such as
 * `openai`): derived from its family sibling in the local override table or
 * the pi-ai catalog (decision E4: the sibling's price, never 0). Undefined
 * without live data or without a family template; the generic defaults then
 * apply, and the refresh never enables such an id (template duty, E2).
 */
function liveDerivedModelConfig(provider: ProviderConfig, id: string): ProviderModelConfig | undefined {
  const adapter = getLiveModelAdapter(PROVIDER_TYPE_PRESETS[provider.providerType]?.liveModels)
  if (!adapter) return undefined
  const info = getLiveModelInfo(provider.id, id)
  if (!info) return undefined
  const templateId = adapter.templateId(info, getAvailableModels(provider.providerType).map(m => m.id))
  if (!templateId) return undefined
  const sibling = findOverrideModel(provider.providerType, templateId)
  const catalog = findPiAiCatalogModel(provider.providerType, templateId)
  const template: Model<Api> | undefined = catalog
    ? applyCatalogWireFixes(provider.providerType, catalog)
    : sibling
      ? {
          id: templateId,
          name: sibling.name ?? templateId,
          api: provider.type as Api,
          provider: provider.provider,
          baseUrl: provider.baseUrl,
          reasoning: sibling.reasoning ?? false,
          ...(sibling.thinkingLevelMap && { thinkingLevelMap: sibling.thinkingLevelMap }),
          ...(sibling.compat && { compat: sibling.compat as Model<Api>['compat'] }),
          input: ['text', 'image'],
          cost: {
            input: sibling.cost?.input ?? 0,
            output: sibling.cost?.output ?? 0,
            cacheRead: sibling.cost?.cacheRead ?? 0,
            cacheWrite: sibling.cost?.cacheWrite ?? 0,
          },
          contextWindow: sibling.contextWindow ?? 128000,
          maxTokens: sibling.maxTokens ?? 16384,
        } as Model<Api>
      : undefined
  if (!template) return undefined
  const built = adapter.toModel(info, template) as Model<Api> & { thinkingLevelMap?: Record<string, string | null> }
  return {
    id,
    name: built.name,
    contextWindow: built.contextWindow,
    maxTokens: built.maxTokens,
    reasoning: built.reasoning,
    ...(built.thinkingLevelMap && { thinkingLevelMap: built.thinkingLevelMap }),
    ...(built.compat && { compat: built.compat as NonNullable<Model<Api>['compat']> }),
    cost: { input: built.cost.input, output: built.cost.output, cacheRead: built.cost.cacheRead, cacheWrite: built.cost.cacheWrite },
  }
}

export function buildModel(provider: ProviderConfig, modelId?: string): Model<Api> {
  const model = buildModelFromSources(provider, modelId)
  // Thinking-only Kimi Code models (K3.1 Pro) answer HTTP 400 to "thinking
  // disabled"; whatever source the metadata came from, `off` must stay null.
  return PROVIDER_TYPE_PRESETS[provider.providerType]?.liveModels === 'kimi-coding' ? enforceThinkingOnly(model) : model
}

function buildModelFromSources(provider: ProviderConfig, modelId?: string): Model<Api> {
  const id = modelId ?? getProviderDefaultModel(provider)
  const preset = PROVIDER_TYPE_PRESETS[provider.providerType]

  // Look up the model from pi-ai to get the correct per-model api type and
  // metadata. This path covers OAuth providers as well as api-key gateways
  // (OpenCode Zen/Go) whose catalog spans multiple wire APIs under one entry.
  if (preset?.piAiProvider && (preset.authMethod === 'oauth' || preset.resolveModelsFromCatalog)) {
    try {
      const piAiModels = getPiAiModels(preset.piAiProvider as Parameters<typeof getPiAiModels>[0])

      // GitHub Copilot routes each account through its own proxy endpoint,
      // encoded in the access token; the catalog only carries the default one.
      // Derive the baseUrl eagerly from the token (upstream 0.84.1) so it is
      // correct even before the first request populates lastResolvedModelAuth.
      let models: Model<Api>[] = piAiModels as Model<Api>[]
      if (preset.oauthProviderId === 'github-copilot' && provider.oauthCredentials) {
        const baseUrl = copilotBaseUrlFromToken(
          storedToOAuthCredentials(provider.oauthCredentials).access,
        )
        if (baseUrl) models = models.map(m => ({ ...m, baseUrl }))
      }

      // `let` (not const): the resolvedAuth.baseUrl override below reassigns it.
      let piModel = models.find(m => m.id === id)

      if (piModel && preset.piAiProvider === 'kimi-coding') {
        piModel = pinKimiCodingAnthropicWire(piModel)
      }

      // Live-discovered model (Kimi Code `/coding/v1/models`) without a catalog
      // entry: build it from the live metadata on a catalog wire template.
      // Precedence (deliberately NOT "override beats everything"):
      // - id in the pi-ai catalog: the catalog entry is used as is; a
      //   provider.models entry for the same id (name, context, …) is ignored
      //   on this path (long-standing behaviour, kept for all providers). The
      //   only exception are the wire fields `thinkingLevelMap` / `compat` of
      //   the local override table (`findOverrideModel`, applied below), plus
      //   the thinking-only guard at the end of buildModel().
      // - id NOT in the catalog: a provider.models entry wins (generic path
      //   below), so a hand-made entry also wins over the live data;
      // - otherwise the live data.
      // A local override entry (hand-made catalog line) also beats live data.
      const adapter = getLiveModelAdapter(preset.liveModels)
      if (!piModel && adapter && !provider.models?.some(m => m.id === id) && !findOverrideModel(provider.providerType, id)) {
        const info = getLiveModelInfo(provider.id, id)
        const templateId = info ? adapter.templateId(info, models.map(m => m.id)) : undefined
        let template = templateId ? models.find(m => m.id === templateId) : undefined
        if (template) {
          // pi-ai >= 1.5 ships the Kimi catalog template on the OpenAI
          // Completions wire; a live model inherits the same pinned Anthropic
          // Messages wire (api + K3 compat) its catalog siblings get above.
          if (preset.piAiProvider === 'kimi-coding') template = pinKimiCodingAnthropicWire(template)
          else template = applyCatalogWireFixes(provider.providerType, template)
          piModel = adapter.toModel(info!, template)
        }
      }

      if (piModel && preset.baseUrlOptions?.length) {
        // Multi-region preset (Kimi coding plan): the catalog pins one region's
        // URL on every model, so apply the region the provider is configured for.
        piModel = { ...piModel, baseUrl: resolveEffectiveBaseUrl(provider.providerType, provider.baseUrl) }
      }

      if (piModel && preset.oauthProviderId === 'kimi-coding') {
        // Kimi Code OAuth: the token belongs to the region that issued it, so
        // the API base follows the credential's region (stored at login), not
        // a possibly diverging base URL. Distinct provider id so pi-models.ts
        // sends the token as `Authorization: Bearer` (pi-ai's contract), and
        // the optional, default-off CLI identity headers.
        // A credential without a region yields no token at all
        // (`toAuth`/`refresh` demand a new sign-in), so the base-URL region
        // below only shapes the model object and never carries a token.
        const region = kimiCodingRegionOfCredential(
          (provider.oauthCredentials ? storedToOAuthCredentials(provider.oauthCredentials) : undefined) as { region?: unknown } | undefined,
        ) ?? kimiCodingRegionForBaseUrl(provider.baseUrl)
        const cliHeaders = kimiCliIdentityHeaders()
        piModel = {
          ...piModel,
          provider: KIMI_CODING_OAUTH_MODEL_PROVIDER,
          baseUrl: KIMI_CODING_REGIONS[region].apiBaseUrl,
          ...(Object.keys(cliHeaders).length > 0 && { headers: { ...piModel.headers, ...cliHeaders } }),
        }
      }

      if (piModel) {
        // Per-credential endpoint rewriting (GitHub Copilot proxy baseUrl)
        // moved from the removed `modifyModels` hook into `OAuthAuth.toAuth()`
        // in pi-ai 0.80.8. Apply the last resolved request auth for this
        // provider; `getApiKeyForProvider` populates it before any request.
        const resolvedAuth = lastResolvedModelAuth.get(provider.id)
        if (resolvedAuth?.baseUrl) {
          piModel = { ...piModel, baseUrl: resolvedAuth.baseUrl }
        }

        // A local override that pins the wire contract (thinking map / compat
        // flags) wins over the catalog entry, as the override table promises.
        // pi-ai 1.0.0 lists Claude Sonnet 5.5 as a managed-effort model
        // (`supportsMidConvoEffort`), which always sends adaptive thinking at
        // effort "high" — even for thinking=off. Our override keeps `off` free
        // of any thinking field, which the task policy relies on for its
        // off/minimal cells. Only overrides that set these fields apply here.
        const wireOverride = findOverrideModel(provider.providerType, id)
        if (wireOverride?.thinkingLevelMap || wireOverride?.compat) {
          piModel = {
            ...piModel,
            ...(wireOverride.thinkingLevelMap && { thinkingLevelMap: wireOverride.thinkingLevelMap }),
            ...(wireOverride.compat && { compat: wireOverride.compat as Model<Api>['compat'] }),
          }
        }

        const pinnedContextWindow = CATALOG_CONTEXT_WINDOW_PINS[provider.providerType]?.[id]
        if (pinnedContextWindow !== undefined) {
          piModel = { ...piModel, contextWindow: pinnedContextWindow }
        }

        // For Anthropic OAuth, inject the Claude Code CLI user-agent header
        if (provider.providerType === 'anthropic-oauth') {
          return {
            ...piModel,
            headers: {
              ...piModel.headers,
              'user-agent': `claude-cli/${CLAUDE_CODE_VERSION}`,
            },
          }
        }
        return piModel
      }
    } catch {
      // Fall through to generic build
    }
  }

  // Generic build for API key providers or fallback.
  // Resolution for per-model metadata: provider.models (user override) → local
  // PROVIDER_TYPE_MODEL_OVERRIDES catalog → configured price table → zero.
  const modelConfig = provider.models?.find(m => m.id === id)
    ?? findOverrideModel(provider.providerType, id)
    ?? liveDerivedModelConfig(provider, id)
  const priceFallback = getConfiguredPriceTable()[id] ?? { input: 0, output: 0 }

  // For Anthropic providers, set the user-agent header to advertise as Claude Code CLI
  const isAnthropicProvider = provider.providerType === 'anthropic' || provider.providerType === 'anthropic-oauth'
  const headers = isAnthropicProvider ? { 'user-agent': `claude-cli/${CLAUDE_CODE_VERSION}` } : undefined

  return {
    id,
    name: modelConfig?.name ?? id,
    api: provider.type as Api,
    provider: provider.provider,
    baseUrl: provider.baseUrl,
    reasoning: modelConfig?.reasoning ?? false,
    ...(modelConfig?.thinkingLevelMap && { thinkingLevelMap: modelConfig.thinkingLevelMap }),
    ...(modelConfig?.compat && { compat: modelConfig.compat as Model<Api>['compat'] }),
    input: ['text', 'image'],
    cost: {
      input: modelConfig?.cost?.input ?? priceFallback.input,
      output: modelConfig?.cost?.output ?? priceFallback.output,
      cacheRead: modelConfig?.cost?.cacheRead ?? 0,
      cacheWrite: modelConfig?.cost?.cacheWrite ?? 0,
      ...(modelConfig?.cost?.tiers && { tiers: modelConfig.cost.tiers }),
    },
    contextWindow: modelConfig?.contextWindow ?? 128000,
    maxTokens: modelConfig?.maxTokens ?? 16384,
    ...(headers && { headers }),
  }
}

/**
 * Parse a composite provider:model ID string into its parts.
 * Supports formats:
 *   - "providerId:modelId" → { providerId, modelId }
 *   - "providerId"         → { providerId, modelId: undefined }
 *   - "" / undefined        → { providerId: '', modelId: undefined }
 *
 * When modelId is undefined, callers should fall back to the provider's default model (the first enabled model).
 */
export function parseProviderModelId(value?: string): { providerId: string; modelId?: string } {
  if (!value) return { providerId: '' }
  const colonIdx = value.indexOf(':')
  if (colonIdx === -1) return { providerId: value }
  return {
    providerId: value.slice(0, colonIdx),
    modelId: value.slice(colonIdx + 1) || undefined,
  }
}

/**
 * Resolve a composite provider:model ID to a provider config and model.
 * Returns null if the provider is not found.
 */
export function resolveProviderModelId(value?: string): {
  provider: ProviderConfig
  modelId?: string
} | null {
  const { providerId, modelId } = parseProviderModelId(value)
  if (!providerId) return null
  const file = loadProvidersDecrypted()
  const provider = file.providers.find(p => p.id === providerId)
  if (!provider) return null
  return { provider, modelId }
}

/** Lower-case, separators (space, dot, underscore, slash) folded to `-`. */
function normalizeModelKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s._/]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
}

type ModelMatchMode = 'exact' | 'case' | 'lenient'
const MODEL_MATCH_MODES: readonly ModelMatchMode[] = ['exact', 'case', 'lenient']

/**
 * Find an enabled model of `provider` for a user-facing key.
 *
 * Three tiers, the caller takes the first that yields a hit (fix 2026-10-19,
 * review finding 5):
 * - `exact`: byte-identical id;
 * - `case`: case-insensitive id (several hits are reported as ambiguous);
 * - `lenient`: name match, so "Opus 4.6" or "opus-4.6" finds
 *   `claude-opus-4-6`: the normalized key equals the normalized id or display
 *   name, or the normalized id ends with `-<key>`.
 */
function matchEnabledModels(provider: ProviderConfig, modelKey: string, mode: ModelMatchMode): string[] {
  const enabled = provider.enabledModels ?? []
  if (mode === 'exact') return enabled.filter(m => m === modelKey)
  if (mode === 'case') return enabled.filter(m => m.toLowerCase() === modelKey.toLowerCase())
  const key = normalizeModelKey(modelKey)
  if (!key) return []
  return enabled.filter(id => {
    const normalizedId = normalizeModelKey(id)
    if (normalizedId === key || normalizedId.endsWith(`-${key}`)) return true
    const name = provider.models?.find(m => m.id === id)?.name
    return typeof name === 'string' && normalizeModelKey(name) === key
  })
}

/**
 * Resolve a user-friendly `(provider, model)` pair into a concrete provider
 * and model id. Used by agent tools like `create_cronjob`, `edit_cronjob`,
 * and `create_task` where the user may specify any combination of:
 *
 *   - both provider + model   → validate the model is enabled for that provider
 *   - provider only           → use the provider's default model
 *   - model only              → search providers for one whose enabledModels
 *                               contains the model; unique match wins
 *   - neither                 → `{ ok: false, error: 'none-specified' }`
 *
 * Provider lookup is case-insensitive on both `id` and `name`, matching the
 * pattern used by `resolveProvider` in runtime-composition.
 */
export function resolveProviderModelInput(input: {
  provider?: string | null
  model?: string | null
}): { ok: true; providerId: string; providerName: string; modelId: string; composite: string } | { ok: false; error: string } {
  const providerKey = input.provider?.trim() || ''
  const modelKey = input.model?.trim() || ''

  if (!providerKey && !modelKey) {
    return { ok: false, error: 'No provider or model specified.' }
  }

  const providers = loadProvidersDecrypted().providers

  // Case 1 & 2: provider (with or without model) given
  if (providerKey) {
    const match = providers.find(
      p => p.id === providerKey || p.name.toLowerCase() === providerKey.toLowerCase(),
    )
    if (!match) {
      return { ok: false, error: `Provider "${providerKey}" not found. Available providers: ${providers.map(p => p.name).join(', ') || '(none)'}.` }
    }

    const enabledModels = match.enabledModels ?? []

    let modelId: string
    if (modelKey) {
      let candidates: string[] = []
      for (const mode of MODEL_MATCH_MODES) {
        candidates = matchEnabledModels(match, modelKey, mode)
        if (candidates.length > 0) break
      }
      if (candidates.length > 1) {
        return { ok: false, error: `Model "${modelKey}" is ambiguous for provider "${match.name}": ${candidates.join(', ')}. Pass the exact id.` }
      }
      if (candidates.length === 0) {
        return { ok: false, error: `Model "${modelKey}" is not enabled for provider "${match.name}". Enabled models: ${enabledModels.join(', ') || '(none)'}.` }
      }
      modelId = candidates[0]!
    } else {
      modelId = getProviderDefaultModel(match)
    }

    return { ok: true, providerId: match.id, providerName: match.name, modelId, composite: `${match.id}:${modelId}` }
  }

  // Case 3: model only — search all providers for any enabled model that matches
  // A byte-identical id wins, then a case-insensitive id, then the lenient
  // name match — each tier only runs when no provider matched the previous
  // one, so an existing exact call never changes its target.
  const collect = (mode: ModelMatchMode): Array<{ provider: ProviderConfig; modelId: string }> =>
    providers.flatMap(p => matchEnabledModels(p, modelKey, mode).map(modelId => ({ provider: p, modelId })))
  let hits: Array<{ provider: ProviderConfig; modelId: string }> = []
  for (const mode of MODEL_MATCH_MODES) {
    hits = collect(mode)
    if (hits.length > 0) break
  }

  if (hits.length === 0) {
    return { ok: false, error: `Model "${modelKey}" not found in any configured provider. Configured providers: ${providers.map(p => `${p.name} (${(p.enabledModels ?? []).join(', ')})`).join('; ') || '(none)'}.` }
  }
  if (hits.length > 1) {
    return { ok: false, error: `Model "${modelKey}" is ambiguous — matches ${hits.map(h => `${h.provider.name}: ${h.modelId}`).join(', ')}. Specify the provider and/or the exact model id.` }
  }

  const { provider: match, modelId } = hits[0]!
  return { ok: true, providerId: match.id, providerName: match.name, modelId, composite: `${match.id}:${modelId}` }
}

/**
 * Estimate cost from token counts using price table or model cost data
 */
export function estimateCost(
  model: Model<Api>,
  promptTokens: number,
  completionTokens: number,
  cacheReadTokens: number = 0,
  cacheWriteTokens: number = 0,
): number {
  // Model cost is per million tokens. `cost` can be absent on a partially
  // built Model (e.g. the placeholder used on the task resume path, or a model
  // the registry has no pricing for) — treat a missing entry as zero instead of
  // throwing, so accounting never kills a running task.
  const cost = model.cost
  const inputCost = (promptTokens / 1_000_000) * (cost?.input ?? 0)
  const outputCost = (completionTokens / 1_000_000) * (cost?.output ?? 0)
  const cacheReadCost = (cacheReadTokens / 1_000_000) * (cost?.cacheRead ?? 0)
  const cacheWriteCost = (cacheWriteTokens / 1_000_000) * (cost?.cacheWrite ?? 0)
  return inputCost + outputCost + cacheReadCost + cacheWriteCost
}
