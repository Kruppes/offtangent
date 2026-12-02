import { isRetryableAssistantError } from '@earendil-works/pi-ai'
import { isDeterministicOverflowError } from './request-overflow-guard.js'
import type { AssistantMessage, RetryPolicy as PiRetryPolicy } from '@earendil-works/pi-ai'
import { loadConfig, warnConfigReadFailed } from './config.js'
import { DEFAULT_RETRY_SETTINGS } from './contracts/settings.js'
import type { RetryInfo } from './agent-runtime-types.js'

/**
 * pi-ai's turn retry policy plus Offtangent's optional transport setting.
 * `taskTransportRetries`: transport-level retries (pi-ai `maxRetries`) per LLM
 * request of a background task / sub-agent. Unset = provider-dependent
 * default (see `resolveTransportMaxRetries` in provider-config.ts). Chat
 * requests ignore it (they keep at most one transport retry because the
 * whole turn is retried by turn-runner).
 */
export interface RetryPolicy extends PiRetryPolicy {
  taskTransportRetries?: number
}

export const DEFAULT_RETRY_ENABLED = DEFAULT_RETRY_SETTINGS.enabled
export const DEFAULT_RETRY_MAX_RETRIES = DEFAULT_RETRY_SETTINGS.maxRetries
export const DEFAULT_RETRY_BASE_DELAY_MS = DEFAULT_RETRY_SETTINGS.baseDelayMs

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  enabled: DEFAULT_RETRY_ENABLED,
  maxRetries: DEFAULT_RETRY_MAX_RETRIES,
  baseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
}

interface RetrySettingsFile {
  retry?: {
    enabled?: unknown
    maxRetries?: unknown
    baseDelayMs?: unknown
    taskTransportRetries?: unknown
  }
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

/**
 * Read the auto-retry policy from `settings.json`. Config-file only for now;
 * a missing/unreadable file falls back to pi's defaults (3 retries, 2000 ms) —
 * a turn is never failed over a config problem, but the failure is logged.
 */
export function loadRetryPolicy(
  load: () => RetrySettingsFile = () => loadConfig<RetrySettingsFile>('settings.json'),
): RetryPolicy {
  let retry: RetrySettingsFile['retry']
  try {
    retry = load().retry
  } catch (err) {
    warnConfigReadFailed('settings.json', err)
    retry = undefined
  }

  const taskTransportRetries = nonNegativeInteger(retry?.taskTransportRetries, -1)
  return {
    enabled: typeof retry?.enabled === 'boolean' ? retry.enabled : DEFAULT_RETRY_ENABLED,
    maxRetries: nonNegativeInteger(retry?.maxRetries, DEFAULT_RETRY_MAX_RETRIES),
    baseDelayMs: positiveNumber(retry?.baseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS),
    // Optional: only present when settings.json carries a valid value.
    ...(taskTransportRetries >= 0 ? { taskTransportRetries } : {}),
  }
}

/**
 * Classify a failed turn via pi-ai's shared classifier, so transient provider
 * noise (429/5xx/timeouts/dropped streams) is retried while deterministic
 * failures (auth, quota, billing) fail fast. The classifier works on an
 * `AssistantMessage`, which is what a turn's error chunk boils down to here.
 */
export function isRetryableTurnError(errorMessage: string): boolean {
  // Context overflow is deterministic: retrying the same transcript repeats
  // the HTTP 400 (pi-ai's pattern list matches bare digits like "500" inside
  // token counts such as "40500"). The guard's own typed messages carry the
  // marker; a 4xx (not 429) overflow is recognised by the guard's classifier.
  // 429/5xx stay transient even when their text mentions context lengths.
  if (isDeterministicOverflowError(errorMessage)) return false
  if (isTransientCapacityError(errorMessage)) return true
  return isRetryableAssistantError({
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage,
  } as unknown as AssistantMessage)
}

/**
 * HTTP 507 (Insufficient Storage) and the oMLX "does not fit under the dynamic
 * memory ceiling" text: a local runner under RAM pressure, transient while a
 * model is unloaded/reloaded (4-5 s on oMLX). pi-ai's classifier only knows
 * 429/500/502/503/504/520/524, so these would fail fast without this check.
 *
 * Rules (review N1):
 * - 507 must be STATED as a status: leading `507 ...` (SDK `${status} ${msg}`
 *   format), `HTTP 507`, `status 507`, `"status":507`, `status code: 507`,
 *   `error: 507`, `error code 507`, `API error (507)`, `Request failed: 507`. A 507 followed by a
 *   count or position word (`507 tokens`, `HTTP 507 in url path`) is a number
 *   in free text, not a status.
 * - "insufficient storage" alone is no evidence (a 400 upload error, a full
 *   disk/ENOSPC): it counts only as the reason phrase of a stated 507, and
 *   then the 507 alone already decides.
 * - "memory ceiling" counts unless a 4xx status is stated (a client error that
 *   merely mentions a ceiling, e.g. a tool limit, is deterministic).
 */
export function isTransientCapacityError(errorMessage: string): boolean {
  if (STATED_507.test(errorMessage)) return true
  return MEMORY_CEILING.test(errorMessage) && !STATED_4XX.test(errorMessage)
}

/** Free-text continuations after a number that make it a count, not a status. */
const NOT_A_COUNT = String.raw`(?!\s*(?:tokens?|bytes?|chars?|characters?|words?|lines?|items?|messages?|files?|rows?|ms|seconds?|minutes?|[kmg]i?b|in|of|at|on|for|from|to)\b)`
/**
 * Status keywords that may precede a stated code: `HTTP 507`, `"status":507`,
 * `error code: 507`, `Request failed: 507` / `Request failed with status code
 * 507` (review r2 F6).
 */
const STATUS_KEYWORD = String.raw`\b(?:HTTP(?:\/[\d.]+)?|status(?:[ _]?code)?|error(?:[ _]?code)?|request failed(?: with status(?: code)?)?)"?\s*[:=]?\s*"?`
const statedStatus = (code: string): RegExp => new RegExp(
  String.raw`^\s*(?:HTTP(?:\/[\d.]+)?\s+)?${code}(?=[\s:{,.)]|$)${NOT_A_COUNT}`
  + String.raw`|${STATUS_KEYWORD}${code}\b${NOT_A_COUNT}`
  + String.raw`|\bAPI error \(${code}\)`,
  'i',
)
const STATED_507 = statedStatus('507')
const STATED_4XX = statedStatus('4\\d\\d')
const MEMORY_CEILING = /\bmemory ceiling\b/i

/**
 * Recognize the AbortError text a cancelled fetch/stream produces ("This
 * operation was aborted", "The user aborted a request.", `AbortError: ...`).
 * pi-ai's classifier rates these as permanent, which is right for a user
 * `/stop` but wrong for an abort the turn never asked for — the caller
 * decides which case it is.
 */
export function isAbortError(errorMessage: string): boolean {
  return /\boperation was aborted\b|\baborterror\b|\baborted a request\b/i.test(errorMessage)
}

/**
 * Recognize a provider response that rejected the CREDENTIAL, not the request
 * (HTTP 401 / `authentication_error` / `invalid x-api-key` / `invalid_token`).
 * pi-ai's classifier rates these as permanent, which is right for a wrong
 * static API key but wrong for an OAuth provider: an access token can be stale
 * in this process (or spuriously rejected by the provider edge) while a fresh
 * one is one refresh away. Incident 2026-09-24: a single
 * `401 {"type":"error","error":{"type":"authentication_error","message":"invalid
 * x-api-key"}}` killed a turn as `non_retryable` even though the very next
 * call on the same stored credential succeeded.
 *
 * Deliberately narrow: no bare `4xx`, and `429` (rate limit) must not match,
 * it is already handled as a retryable provider error.
 */
export function isAuthError(errorMessage: string): boolean {
  return /(^|[^0-9])401([^0-9]|$)|authentication_error|invalid[ _-]?x-api-key|invalid[_ -]api[_ -]?key|invalid_token|token[_ ]expired|expired[_ ]token|\bunauthorized\b/i
    .test(errorMessage)
}

/**
 * Body of the `retry_scheduled` chunk of the one credential-recovery retry.
 * Separate from {@link formatRetryScheduledContent} because this retry has no
 * backoff (the credential was just re-resolved) and does not consume the
 * configured retry budget.
 */
export function formatAuthRetryContent(): string {
  return '\u{1F504} Provider rejected the credentials \u2014 refreshed and retrying once\u2026'
}

/** Exponential backoff for a 1-indexed attempt: `base * 2^(attempt-1)`. */
export function retryDelayMs(policy: RetryPolicy, attempt: number): number {
  return policy.baseDelayMs * 2 ** (attempt - 1)
}

/**
 * Body of the `retry_scheduled` chunk. Channels that can render structured
 * data use `RetryInfo`; this text is the fallback for plain-text channels.
 */
export function formatRetryScheduledContent(retry: RetryInfo): string {
  const seconds = Math.max(1, Math.round(retry.delayMs / 1000))
  return `\u{1F504} Provider error \u2014 retrying (${retry.attempt}/${retry.maxRetries}) in ${seconds}s\u2026`
}
