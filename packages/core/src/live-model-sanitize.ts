/**
 * Upstream value guard of the live model lists (review P0-N1).
 *
 * Everything a provider's `/models` answer carries is untrusted: a proxy or
 * a broken upstream may echo a header (`Authorization: Bearer …`) into any
 * field of a formally valid answer. Only values of a narrow, known shape may
 * leave the parser and reach rejections, warnings, the log, the cache or the
 * API; free text never does. This module imports nothing, so both
 * kimi-live-models.ts and live-model-adapters.ts can use it.
 */

/** Shape of a model id that may be stored, logged or shown. */
export const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/
/** Shape of a display name; anything else falls back to the id. */
const SAFE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:()/+-]{0,99}$/
/** Shape of a short enum-like value (effort level, family). */
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
/** Shape of a client version that may be compared and shown. */
export const SAFE_VERSION = /^\d{1,4}(\.\d{1,4}){0,3}$/
/**
 * Credential-like content even inside an otherwise well-shaped value:
 * auth scheme words, key prefixes, JWT heads and long unbroken runs.
 */
// Third review 5.2: shape-based only; plain words (token, secret, …) would
// reject legitimate model names such as `claude-sonnet-token-2027`.
const SECRET_LIKE = /bearer|(^|[^a-z0-9])sk[-_]|oat\d\d|eyj[a-z0-9_-]{8,}|ghp_|xox[abp]-|akia[0-9a-z]{12}|[A-Za-z0-9+_=]{32,}/i

export function isSafeModelId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_MODEL_ID.test(value) && !SECRET_LIKE.test(value)
}

/** A display name of a safe shape, else undefined (the caller uses the id). */
export function safeModelName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.trim()
  return SAFE_MODEL_NAME.test(name) && !SECRET_LIKE.test(name) ? name : undefined
}

/** A short enum-like value (effort, family) of a safe shape, else undefined. */
export function safeToken(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_TOKEN.test(value) && !SECRET_LIKE.test(value) ? value : undefined
}

export function isSafeVersion(value: unknown): value is string {
  return typeof value === 'string' && SAFE_VERSION.test(value)
}

/** Fixed shape of a rejection reason code. */
const REASON_CODE = /^[a-z][a-z_-]{0,39}$/

export function isReasonCode(value: unknown): value is string {
  return typeof value === 'string' && REASON_CODE.test(value)
}

// Number of upstream entries a parser dropped for an unsafe id, attached to
// the returned list without changing its type.
const unsafeIdCounts = new WeakMap<object, number>()

export function noteUnsafeIds<T extends object>(list: T, count: number): T {
  if (count > 0) unsafeIdCounts.set(list, count)
  else unsafeIdCounts.delete(list)
  return list
}

export function unsafeIdCount(list: object): number {
  return unsafeIdCounts.get(list) ?? 0
}

/** The only warning text about dropped ids: a count, never the ids. */
export function unsafeIdsWarning(count: number): string {
  return `${count} ids with unsafe format dropped`
}

/** Partial-answer warning of a refresh run. */
export function partialAnswerWarning(stillListed: number, previous: number): string {
  return `only ${stillListed} of ${previous} previously listed models in the answer; treated as partial, nothing marked missing`
}

/** One entry of the Codex client warning: an id, optionally with its needed version. */
export interface CodexTooOldEntry { id: string, needs?: string }

/** Codex client too old for some models (visible warning E3). */
export function codexClientTooOldWarning(clientVersion: string, entries: CodexTooOldEntry[]): string {
  const list = entries.map(e => (isSafeVersion(e.needs) ? `${e.id} (needs ${e.needs})` : e.id))
  return `Codex client ${clientVersion} is too old for ${list.join(', ')}; raise CODEX_CLIENT_VERSION after checking the wire`
}

/** Upper bound of a stored warning, independent of its template. */
const MAX_WARNING_LENGTH = 2000

function isSafeCodexEntry(entry: string): boolean {
  const m = /^(\S+) \(needs (\S+)\)$/.exec(entry)
  return m ? isSafeModelId(m[1]) && isSafeVersion(m[2]) : isSafeModelId(entry)
}

/**
 * Allowlist of the warning templates this code produces (review 5.5). Every
 * template is anchored and its parameters are checked strictly; anything
 * else, including free text of a safe character set, is not passed on.
 */
function isKnownWarning(value: string): boolean {
  if (/^\d{1,9} ids with unsafe format dropped$/.test(value)) return true
  if (/^only \d{1,9} of \d{1,9} previously listed models in the answer; treated as partial, nothing marked missing$/.test(value)) return true
  const codex = /^Codex client (\S+) is too old for (.+); raise CODEX_CLIENT_VERSION after checking the wire$/.exec(value)
  if (codex && isSafeVersion(codex[1])) {
    const entries = codex[2].split(', ')
    return entries.length > 0 && entries.every(isSafeCodexEntry)
  }
  return false
}

/**
 * A stored warning as it may leave the cache (third review 5.1, 5.5): only
 * the known templates with strictly shaped parameters pass.
 */
export function sanitizeWarning(value: unknown): string {
  return typeof value === 'string' && value.length <= MAX_WARNING_LENGTH && isKnownWarning(value) ? value : 'warning_redacted'
}
