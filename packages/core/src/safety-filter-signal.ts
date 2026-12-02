/**
 * Structured safety-filter signal from the OpenAI Responses / Codex SSE stream
 * (review R2, blocker 4).
 *
 * pi-ai turns an SSE `error` event (`{ code: 'content_filter' }`) and a
 * `response.failed` event (`response.error.code === 'content_filter'`) into a
 * plain `Error` whose text no longer carries a structural stop reason, and the
 * Codex path even drops the code from the text (`Codex error: <message>`).
 * Instead of editing `node_modules`, Offtangent observes the raw provider
 * events through pi-ai's public `onProviderStreamEvent` option and, when the
 * request's terminal error event arrives, stamps the failed assistant message
 * with `rawStopReason = 'content_filter'` — the structural field the runtime
 * already classifies as `safety_refusal` ({@link errorTextClass}). No provider
 * text is read, stored or logged; only the fixed code is compared.
 */

type ProviderStreamEventHook = (event: unknown, model: unknown) => unknown

/** Whether a raw Responses/Codex SSE event is a safety-filter failure. */
export function isContentFilterProviderEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false
  const e = event as { type?: unknown; code?: unknown; error?: { code?: unknown }; response?: { error?: { code?: unknown } } }
  if (e.type === 'error') return e.code === 'content_filter' || e.error?.code === 'content_filter'
  if (e.type === 'response.failed') return e.response?.error?.code === 'content_filter'
  return false
}

/**
 * Wrap one SDK stream call: chain an `onProviderStreamEvent` observer into the
 * options and mark the terminal `error` event of the returned stream when a
 * content-filter event was seen. The returned stream object is the one pi-ai
 * keeps pushing into after the call returns, so wrapping its `push` covers the
 * events and the final `result()` (which is the same message object).
 */
/** Responses-style APIs whose SSE body is observed through `fetch`. */
const SSE_BODY_APIS: ReadonlySet<string> = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses'])

/** Upper bound for one buffered SSE line / one event's data (bytes of text). */
const MAX_SSE_BUFFER = 1_000_000

/** Length of the longest kept field name plus its colon (`event:`). */
const KEPT_FIELD_PREFIX = 'event:'.length

/**
 * Whether a line starting with `start` can still be an `event` or `data`
 * field line. A comment (`:` first) or any other field name is not.
 */
function isKeptFieldStart(start: string): boolean {
  const colon = start.indexOf(':')
  const name = colon === -1 ? start : start.slice(0, colon)
  if (colon === -1) return 'event'.startsWith(name) || 'data'.startsWith(name)
  return name === 'event' || name === 'data'
}

/**
 * Incremental SSE event reader after the WHATWG `text/event-stream` rules
 * (review R3, blocker 2): lines end at CRLF, LF or CR (also when the CR and
 * the LF arrive in different chunks); a field line is `name:value` with one
 * optional leading space stripped; several `data:` lines of one event are
 * joined with `\n`; `event:` names the event; an empty line dispatches it;
 * a `:` line is a comment. Only the event name and the joined data of the
 * event being assembled are held, and both are dropped at dispatch — no
 * provider text is kept beyond its event, and nothing is logged.
 */
export class SseEventReader {
  private line = ''
  /**
   * Whether the current line is being kept. A comment (`:` prefix) or a field
   * other than `event`/`data` is recognised as early as possible and then
   * skipped char-free (review R4, blocker 2): it neither fills the line buffer
   * nor marks the event as overflowed, also when it spans several chunks.
   */
  private skipLine = false
  private lastWasCr = false
  private eventName = ''
  private data: string[] = []
  private dataLength = 0
  private overflow = false

  constructor(private readonly onEvent: (name: string, data: string) => void) {}

  /** Feed decoded text; dispatches every event completed by it. */
  push(text: string): void {
    let from = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i)
      if (ch !== 10 && ch !== 13) continue
      // The LF of a CRLF whose CR ended the previous chunk (or char) is no new line.
      if (ch === 10 && i === from && this.lastWasCr) { this.lastWasCr = false; from = i + 1; continue }
      this.append(text.slice(from, i))
      this.endLine()
      this.lastWasCr = ch === 13
      from = i + 1
    }
    if (from < text.length) {
      this.lastWasCr = false
      this.append(text.slice(from))
    }
  }

  /** End of stream: an unterminated last event is discarded (SSE rule). */
  end(): void {
    this.line = ''
    this.skipLine = false
    this.reset()
  }

  private append(part: string): void {
    if (this.skipLine || part === '') return
    // Decided within the first chars; a longer kept line already passed.
    if (this.line.length < KEPT_FIELD_PREFIX && !isKeptFieldStart(this.line + part.slice(0, KEPT_FIELD_PREFIX))) {
      this.skipLine = true
      this.line = ''
      return
    }
    if (this.line.length + part.length > MAX_SSE_BUFFER) { this.overflow = true; this.line = ''; this.skipLine = true; return }
    this.line += part
  }

  private endLine(): void {
    const line = this.line
    const skipped = this.skipLine
    this.line = ''
    this.skipLine = false
    if (skipped) return
    if (line === '') {
      if (!this.overflow && this.data.length > 0) this.onEvent(this.eventName, this.data.join('\n'))
      this.reset()
      return
    }
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.eventName = value
    else if (field === 'data') {
      this.dataLength += value.length + 1
      if (this.dataLength > MAX_SSE_BUFFER) { this.overflow = true; this.data = []; return }
      if (!this.overflow) this.data.push(value)
    }
  }

  private reset(): void {
    this.eventName = ''
    this.data = []
    this.dataLength = 0
    this.overflow = false
  }
}

/**
 * Whether one complete SSE event is a safety-filter failure. The `event:`
 * name stands in for a missing JSON `type` (the SDK throws on a named
 * `error` event whose JSON carries only `code`/`message`). Only events whose
 * data mentions the fixed code are parsed at all.
 */
export function isContentFilterSseEvent(name: string, data: string): boolean {
  if (!data.includes('content_filter')) return false
  let parsed: unknown
  try { parsed = JSON.parse(data) } catch { return false }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  const typed = (parsed as { type?: unknown }).type === undefined && name !== ''
    ? { ...(parsed as object), type: name }
    : parsed
  return isContentFilterProviderEvent(typed)
}

/**
 * Wrap `fetch` so each complete SSE event that mentions `content_filter` is
 * parsed and checked BEFORE the SDK reads the chunk. Needed because the
 * OpenAI SDK throws on an `event: error` frame itself (the event never
 * reaches pi-ai's `onProviderStreamEvent`), and pi-ai then flattens the
 * structured APIError to text. The body bytes pass through unchanged and
 * unbuffered: every chunk is enqueued as it arrives.
 */
function observingFetch(base: typeof fetch, onFlag: () => void): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await base(input, init)
    const type = response.headers.get('content-type') ?? ''
    if (!response.body || !type.includes('text/event-stream')) return response
    const decoder = new TextDecoder()
    const reader = new SseEventReader((name, data) => {
      if (isContentFilterSseEvent(name, data)) onFlag()
    })
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        try { reader.push(decoder.decode(chunk, { stream: true })) } catch { /* observer only */ }
        controller.enqueue(chunk)
      },
      flush() {
        try { reader.push(decoder.decode()); reader.end() } catch { /* observer only */ }
      },
    }))
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }) as typeof fetch
}

export function withSafetyFilterSignal<S, O>(
  options: O,
  call: (options: O) => S,
  api?: string,
): S {
  // Only the Responses-style APIs carry these SSE events; every other API
  // gets its options object back untouched (identity preserved).
  if (api === undefined || !SSE_BODY_APIS.has(api)) return call(options)
  let flagged = false
  const flag = () => { flagged = true }
  const opts = (options ?? {}) as { onProviderStreamEvent?: ProviderStreamEventHook; fetch?: typeof fetch }
  const previous = opts.onProviderStreamEvent
  const observed = {
    ...opts,
    onProviderStreamEvent: (event: unknown, model: unknown) => {
      if (isContentFilterProviderEvent(event)) flag()
      return previous ? previous(event, model) : undefined
    },
    fetch: observingFetch(opts.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)), flag),
  } as O
  const stream = call(observed)
  const target = stream as unknown as { push?: (event: unknown) => void }
  if (target && typeof target.push === 'function') {
    const push = target.push.bind(target)
    target.push = (event: unknown) => {
      if (flagged && typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'error') {
        const message = (event as { error?: { rawStopReason?: unknown } }).error
        if (message && typeof message === 'object') message.rawStopReason = 'content_filter'
      }
      push(event)
    }
  }
  return stream
}
