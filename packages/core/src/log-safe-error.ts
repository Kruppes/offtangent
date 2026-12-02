import { createHash } from 'node:crypto'
import { isContextOverflow } from '@earendil-works/pi-ai'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { isDeterministicOverflowError } from './request-overflow-guard.js'

function isOverflowText(text: string): boolean {
  if (!text) return false
  const probe = { role: 'assistant', stopReason: 'error', errorMessage: text, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } as unknown as AssistantMessage
  try { return isContextOverflow(probe) } catch { return false }
}

/**
 * Map a thrown error to a fixed, log-safe class (review K0-K2-2, MAJOR-5).
 *
 * Provider and model errors are free text: an upstream error body can quote
 * the request (= the dictation) or echo a key. Notes that end up in a server
 * log or an API response therefore never carry `Error.message`, only one of
 * the classes below. The message is READ to pick a class, it is never
 * returned, so the result is always a member of `LogSafeErrorClass` (plus a
 * three digit HTTP status, which is a number and not user content).
 */
export type LogSafeErrorClass =
  | 'timeout'
  | 'aborted'
  | 'rate_limited'
  | 'auth'
  | 'network'
  | 'model_unavailable'
  | 'context_overflow'
  | 'safety_refusal'
  | `http_${number}`
  | 'type_error'
  | 'syntax_error'
  | 'range_error'
  | 'error'
  | 'non_error'

const NAMED: Record<string, LogSafeErrorClass> = {
  TypeError: 'type_error',
  SyntaxError: 'syntax_error',
  RangeError: 'range_error',
}

export function errorClass(err: unknown): LogSafeErrorClass {
  if (typeof err !== 'object' || err === null) return 'non_error'
  const e = err as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown }
  const name = typeof e.name === 'string' ? e.name : ''
  const message = typeof e.message === 'string' ? e.message : ''
  const code = typeof e.code === 'string' ? e.code : ''

  if (name === 'TimeoutError' || /time(d)?\s*out|timeout|ETIMEDOUT/i.test(message) || code === 'ETIMEDOUT') return 'timeout'
  if (name === 'AbortError' || /\baborted\b/i.test(message)) return 'aborted'
  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : null
  if (status === 429 || /rate.?limit|too many requests|\b429\b/i.test(message)) return 'rate_limited'
  if (status === 401 || status === 403 || /\b40[13]\b|unauthori[sz]ed|forbidden|invalid.{0,20}(api.?)?key/i.test(message)) return 'auth'
  if (status !== null && Number.isInteger(status) && status >= 400 && status <= 599) return `http_${status}`
  const httpInMessage = /\b([45]\d\d)\b/.exec(message)
  if (httpInMessage) return `http_${Number(httpInMessage[1])}`
  if (/^E(CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|PIPE)$/.test(code)
    || /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|connection refused|socket hang up|fetch failed|network/i.test(message)) return 'network'
  if (/is not available|no available (model|entry)/i.test(message)) return 'model_unavailable'
  return NAMED[name] ?? (err instanceof Error ? 'error' : 'non_error')
}

/**
 * pi-ai `rawStopReason` values that mean a provider safety filter ended the
 * response: Anthropic `refusal`/`sensitive`, OpenAI-style `content_filter`
 * (Responses: `incomplete.content_filter`), Google/Vertex safety finish reasons.
 */
const SAFETY_STOP_REASONS: ReadonlySet<string> = new Set([
  'refusal', 'sensitive', 'content_filter', 'incomplete.content_filter',
  'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII',
])

/**
 * Fallback when the structural stop reason is lost (thrown error, SSE `error`
 * event): the fixed diagnostic texts pi-ai writes for a safety stop and the
 * known provider refusal texts. Each pattern is ANCHORED to the start of a
 * diagnostic head (see {@link diagnosticHeads}), so a text that merely QUOTES
 * one of them ("Example documentation: \"The model refused ...\"") is not a
 * refusal (review R2, blocker 2). Read only, never returned.
 */
const SAFETY_REFUSAL_PATTERNS: readonly RegExp[] = [
  /^The model refused to complete the request\b/i,
  /^Provider stopped with: (?:sensitive|refusal|SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII)\s*$/,
  /^Provider finish_reason: content_filter\s*$/,
  /^Response incomplete: content_filter\s*$/,
  // pi-ai OpenAI Responses SSE forms: `error` event -> "Error Code <code>: ...",
  // `response.failed` -> "<code>: ..." (openai-responses-shared.js).
  /^Error Code content_filter:/,
  /^content_filter:/,
  /^Cyber safeguards flagged this message\b/i,
  /^[^.]{0,80}triggered restrictions on violative \w+ content\b/i,
  /^[^.]{0,80}blocked under Anthropic'?s Usage Policy\b/i,
  /^[^.]{0,80}flagged for possible cybersecurity risk\b/i,
]

/**
 * The places a refusal diagnostic can START in a provider error text: the
 * text itself, the text after a status prefix (`400 `, `400: `, `HTTP 400 `,
 * `OpenAI API error (400): `), and the `error.message` / `message` field of a
 * JSON error body behind such a prefix.
 */
function diagnosticHeads(message: string): string[] {
  const heads = [message.trim()]
  const rest = message
    .replace(/^\s*(?:[\w .-]{1,40} API error \(\d{3}\):|(?:HTTP(?:\/[\d.]+)?\s+)?\d{3}:?)\s*/i, '')
    .trim()
  if (rest !== heads[0]) heads.push(rest)
  if (rest.startsWith('{')) {
    try {
      const body = JSON.parse(rest) as { error?: { message?: unknown } | string; message?: unknown }
      const inner = typeof body.error === 'object' && body.error !== null ? body.error.message : body.message
      if (typeof inner === 'string') heads.push(inner.trim())
    } catch {
      // not JSON: the plain heads stay
    }
  }
  return heads
}

/**
 * HTTP status classes that are never a safety verdict: auth (401/403), rate
 * limit (429), server side (5xx incl. 529 overloaded). They keep their class
 * (backoff, auth recovery, fallback) even when the body quotes a refusal text.
 * A 400 is deliberately NOT here: a refusal can arrive as an HTTP 400 body.
 */
function isTransportStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599)
}

/**
 * Status only where the text clearly states one: as the leading token (the
 * Anthropic/OpenAI SDK form `<status> <body>`, also `HTTP 503 ...`) or after an
 * explicit marker (`HTTP 503`, `status 503`, `status code 503`, `Error Code
 * 503`, pi-ai's `... API error (503):`). A bare number inside free text
 * ("Diagnostic reference: 502") is not a status.
 */
const LEADING_STATUS = /^\s*(?:HTTP(?:\/[\d.]+)?\s+)?(\d{3})(?=[\s:{,.]|$)/i
const MARKED_STATUS = /\b(?:HTTP(?:\/[\d.]+)?|status(?:\s*code)?|error\s*code)\s*[:=]?\s*(\d{3})\b|\bAPI error \((\d{3})\)/i

/** Rate-limit, overload, auth, timeout and network markers: fixed technical tokens, not prose. */
const TRANSPORT_MARKERS: readonly RegExp[] = [
  /rate.?limit|too many requests|\boverloaded(?:_error)?\b/i,
  /authentication_error|permission_error|\bunauthori[sz]ed\b|invalid.{0,20}api.?key|invalid x-api-key/i,
  /ETIMEDOUT|\btimed out\b|\btimeout\b/i,
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|\bEPIPE\b|socket hang up|fetch failed|connection refused/i,
]

/** Status stated in the text (leading or marked), or null. */
export function statedStatus(message: string): number | null {
  const leading = LEADING_STATUS.exec(message)
  if (leading) return Number(leading[1])
  const marked = MARKED_STATUS.exec(message)
  if (marked) return Number(marked[1] ?? marked[2])
  return null
}

/** Class of a transport status: auth, rate limit, server side. */
function transportStatusClass(status: number): LogSafeErrorClass {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limited'
  return `http_${status}`
}

/**
 * THE classifier of a provider error that only exists as text (an assistant
 * `errorMessage`, an SSE `error` event, the message of a thrown error whose
 * structure is gone). Order (review R2, blocker 2):
 * 1. the structural pi-ai `rawStopReason` (safety stop reasons);
 * 2. our own fixed notice, by exact equality (idempotent re-sanitizing);
 * 3. a stated transport status (401/403 auth, 429, 5xx/529) or transport
 *    marker (auth, rate limit, overload, timeout, network) keeps its class;
 * 4. a proven context overflow (guard marker, parsed provider overflow, or a
 *    4xx other than 429 that pi-ai's overflow detector recognises) stays
 *    `context_overflow`;
 * 5. a known refusal diagnostic at the START of a diagnostic head;
 * 6. a status-less overflow text (pi-ai overflow patterns);
 * 7. everything else: the generic {@link errorClass}.
 * A quoted refusal sentence never wins over 3 or 4.
 */
export function errorTextClass(text: string | null | undefined, rawStopReason?: string | null): LogSafeErrorClass {
  if (typeof rawStopReason === 'string' && SAFETY_STOP_REASONS.has(rawStopReason)) return 'safety_refusal'
  const message = typeof text === 'string' ? text : ''
  if (message === SAFETY_REFUSAL_NOTICE) return 'safety_refusal'
  const status = statedStatus(message)
  if (status !== null && isTransportStatus(status)) return transportStatusClass(status)
  if (isDeterministicOverflowError(message)) return 'context_overflow'
  if (TRANSPORT_MARKERS.some(re => re.test(message))) return errorClass(new Error(message))
  if (diagnosticHeads(message).some(head => SAFETY_REFUSAL_PATTERNS.some(re => re.test(head)))) return 'safety_refusal'
  // A status-less overflow text (Anthropic `prompt is too long: ...` as a bare
  // errorMessage): pi-ai's overflow detector, which skips throttling texts.
  if (status === null && isOverflowText(message)) return 'context_overflow'
  return errorClass(new Error(message))
}

/**
 * Structured class of a THROWN provider error, decided once at the runtime
 * boundary and handed to the runner as `errorClass` on the error chunk
 * (review R2, blocker 2): a structured HTTP status of a transport class, a
 * timeout/abort error name or a network error code wins over any text in the
 * message; the message goes through {@link errorTextClass} only after that.
 */
export function providerErrorClass(err: unknown): LogSafeErrorClass {
  if (typeof err !== 'object' || err === null) return errorTextClass(typeof err === 'string' ? err : '')
  const e = err as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown }
  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : null
  if (status !== null && isTransportStatus(status)) return transportStatusClass(status)
  if (e.name === 'TimeoutError') return 'timeout'
  if (e.name === 'AbortError') return 'aborted'
  if (typeof e.code === 'string' && /^E(?:CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|PIPE)$/.test(e.code)) return 'network'
  if (e.code === 'ETIMEDOUT') return 'timeout'
  const message = typeof e.message === 'string' ? e.message : ''
  // A structured 4xx whose message lacks the status prefix: give the overflow
  // detector the status it needs.
  if (status !== null && status >= 400 && status < 500 && statedStatus(message) === null
    && isDeterministicOverflowError(`${status} ${message}`)) return 'context_overflow'
  const cls = errorTextClass(message)
  // A plain status of a non-transport class (400 etc.) stays visible.
  if (cls === 'error' && status !== null && status >= 400 && status <= 599) return `http_${status}`
  return cls
}

/** Whether a failed response was ended by a provider safety filter ({@link errorTextClass}). */
export function isSafetyRefusal(text: string | null | undefined, rawStopReason?: string | null): boolean {
  return errorTextClass(text, rawStopReason) === 'safety_refusal'
}

/** {@link isSafetyRefusal} for a thrown error ({@link providerErrorClass}). */
export function isSafetyRefusalError(err: unknown): boolean {
  return providerErrorClass(err) === 'safety_refusal'
}

/** Fixed public text for a provider error class (never provider text). */
export function publicErrorForClass(cls: LogSafeErrorClass): string {
  if (cls === 'safety_refusal') return SAFETY_REFUSAL_NOTICE
  return `The model provider reported an error (${cls}).`
}

/**
 * Fixed notice for a safety refusal. Requests in a strand carry its recent
 * history, so asking again in the same strand will likely be declined again;
 * the practical way out is a fresh strand with a short handoff. Single source
 * of the wording (review R2, should 2).
 */
export const SAFETY_REFUSAL_NOTICE = "The provider's safety filter declined this request (safety_refusal). "
  + 'It was not retried. Requests in this strand carry its recent history, so asking again here will likely be declined again. '
  + 'Start a new strand with a short handoff instead.'

/**
 * The one provider-error text a user ever sees (chat bubble, persisted error
 * row, retry notice, task-injection frame) — review K0-K2-4 #2/#3. A fixed,
 * readable sentence plus the class; the provider's own message stays inside
 * the process (retry and auth classifiers) and is never shown, stored or
 * logged, because it can echo the request (= a dictation).
 */
export function publicProviderError(text: string | null | undefined, rawStopReason?: string | null): string {
  const cls = errorTextClass(text, rawStopReason)
  if (cls === 'safety_refusal') return SAFETY_REFUSAL_NOTICE
  return `The model provider reported an error (${cls}).`
}

/**
 * Attach the raw provider text to an `error` chunk as a NON-enumerable
 * property (review K0-K2-5, hardening): the in-process classifiers still read
 * `chunk.rawError`, but `JSON.stringify`, `util.inspect`/`console.*`,
 * `Object.keys` and object spread never see it. A spread copy therefore loses
 * the field; a forwarder that must keep it calls this helper again.
 */
export function withRawError<T extends object>(chunk: T, rawError: string | undefined): T & { rawError?: string } {
  if (rawError !== undefined) {
    Object.defineProperty(chunk, 'rawError', { value: rawError, enumerable: false, writable: true, configurable: true })
  }
  return chunk as T & { rawError?: string }
}

/**
 * Record of a provider rejection (http_400 incident 2026-11-12) that keeps no
 * free text of the provider message (it can echo the request). Guarantees per
 * field:
 * - `status`: a number 400-499.
 * - `type`: a member of {@link PROVIDER_ERROR_TYPES} or the fixed word
 *   {@link OTHER_ERROR_TYPE}; any other provider value is dropped.
 * - `path`: a root from the fixed root list, followed only by numeric indexes
 *   and members of {@link PATH_FIELD_NAMES}; the first other segment and
 *   everything after it are replaced by {@link PATH_CUT_MARKER}.
 * - `phrases`: members of the fixed phrase list only.
 * - `fingerprint`: 12 hex characters of the sha256 of the provider message,
 *   so two occurrences can be matched (a hash, not the text).
 * - `window`: built from our own request structure, not from the provider text.
 */
export interface ProviderErrorDiagnostic {
  status?: number
  type?: string
  path?: string
  phrases?: string[]
  fingerprint: string
  /** `describeHistoryStructure` of the window that was sent (roles, block types, tool-call ordinals; no ids, capped at MAX_STRUCTURE_CHARS). */
  window?: string
}

/** Fixed phrases of provider validation errors that say WHAT is wrong, never with user content. */
const DIAGNOSTIC_PHRASES: readonly string[] = [
  'system message', 'tool blocks', 'first message', 'first user message', 'tools[]',
  'tool_use', 'tool_result', 'tool_use_id', 'tool_addition', 'tool_removal', 'tool_reference',
  'thinking', 'redacted_thinking', 'signature', 'cache_control', 'output_config', 'effort',
  'must be followed', 'must immediately follow', 'must start with', 'cannot be empty', 'empty',
  'non-empty', 'alternate', 'roles', 'user', 'assistant', 'final assistant', 'prefill',
  'duplicate', 'not found', 'unexpected', 'too long', 'too many', 'maximum', 'invalid', 'unknown',
]

/**
 * Provider `error.type` values kept as they are: the Anthropic error types and
 * the OpenAI-style ones this code base already handles. Anything else becomes
 * {@link OTHER_ERROR_TYPE}, so a provider can never put request text here.
 */
export const PROVIDER_ERROR_TYPES: ReadonlySet<string> = new Set([
  // Anthropic
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'api_error', 'overloaded_error', 'billing_error',
  'timeout_error',
  // OpenAI-style / OpenAI-compatible servers
  'server_error', 'insufficient_quota', 'exceed_context_size_error',
])
export const OTHER_ERROR_TYPE = 'other'

/**
 * Request field names a provider path may name after its root (Anthropic
 * Messages API and the OpenAI-style chat fields the runtime sends). A path
 * segment that is neither a number nor in this list is never kept.
 */
export const PATH_FIELD_NAMES: ReadonlySet<string> = new Set([
  'content', 'role', 'type', 'text', 'name', 'input', 'id', 'tool_use_id', 'is_error',
  'source', 'data', 'media_type', 'url', 'file_id', 'cache_control', 'ttl',
  'thinking', 'redacted_thinking', 'signature', 'citations', 'title', 'context',
  'input_schema', 'properties', 'items', 'required', 'description', 'custom', 'strict',
  'budget_tokens', 'disable_parallel_tool_use', 'effort', 'format', 'schema', 'user_id',
  'edits', 'trigger', 'keep',
  'tool_calls', 'tool_call_id', 'function', 'arguments', 'parameters', 'image_url', 'detail',
  'reasoning_content',
])
/** Replaces the first path segment that is neither a number nor a known field, and everything after it. */
export const PATH_CUT_MARKER = '<cut>'

const PATH_RE = /\b((?:messages|system|tools|tool_choice|thinking|output_config|metadata|context_management)(?:\.[A-Za-z_]{1,40}|\.\d{1,6}){0,8})\s*:/

/** Keep the root and the leading numeric / known-field segments; cut at the first other segment. */
function safePath(matched: string | undefined): string | undefined {
  if (matched === undefined) return undefined
  const [root, ...segments] = matched.split('.')
  const kept = [root]
  for (const segment of segments) {
    if (!/^\d{1,6}$/.test(segment) && !PATH_FIELD_NAMES.has(segment)) {
      kept.push(PATH_CUT_MARKER)
      break
    }
    kept.push(segment)
  }
  return kept.join('.')
}

/**
 * Structural diagnostic of a raw provider error text (pi-ai `errorMessage`,
 * e.g. `400 {"type":"error","error":{"type":"invalid_request_error","message":"..."}}`).
 * Returns null when the text carries no 4xx status (5xx, network, abort: the
 * existing class already says everything).
 */
export function providerErrorDiagnostic(raw: string | null | undefined): ProviderErrorDiagnostic | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const statusMatch = /^\s*(4\d\d)\b/.exec(raw) ?? /"status"\s*:\s*(4\d\d)\b/.exec(raw)
  if (!statusMatch) return null
  const status = Number(statusMatch[1])
  let type: string | undefined
  let message = raw
  const brace = raw.indexOf('{')
  if (brace >= 0) {
    try {
      const body = JSON.parse(raw.slice(brace)) as { error?: { type?: unknown; message?: unknown }; type?: unknown; message?: unknown }
      const err = body.error && typeof body.error === 'object' ? body.error : body
      if (typeof err.type === 'string') type = err.type
      if (typeof err.message === 'string') message = err.message
    } catch {
      // Not JSON: fall back to the raw text for path and phrases.
    }
  }
  if (type !== undefined && !PROVIDER_ERROR_TYPES.has(type)) type = OTHER_ERROR_TYPE
  const path = safePath(PATH_RE.exec(message)?.[1])
  const lower = message.toLowerCase()
  const phrases = DIAGNOSTIC_PHRASES.filter(p => lower.includes(p))
  return {
    status,
    ...(type ? { type } : {}),
    ...(path ? { path } : {}),
    ...(phrases.length > 0 ? { phrases } : {}),
    fingerprint: createHash('sha256').update(message).digest('hex').slice(0, 12),
  }
}

/**
 * One log line for a diagnostic. It prints only the fields of
 * {@link ProviderErrorDiagnostic}, so it carries no provider free text (see the
 * per-field guarantees there).
 */
export function formatProviderErrorDiagnostic(d: ProviderErrorDiagnostic): string {
  return `status=${d.status ?? 'n/a'} type=${d.type ?? 'n/a'} path=${d.path ?? 'n/a'} `
    + `phrases=[${(d.phrases ?? []).join('|')}] fp=${d.fingerprint}`
    + (d.window !== undefined ? ` window=${d.window}` : '')
}
