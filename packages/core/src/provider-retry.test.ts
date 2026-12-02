/**
 * Transport retry for transient provider errors (oMLX 507 under RAM pressure,
 * 5xx, dropped connections while a local model reloads).
 *
 * Unit level: how `settings.retry` maps onto pi-ai's `maxRetries` and which
 * APIs get it. End to end: the REAL pi-ai openai-completions adapter with an
 * injected fetch, so the actual `retryProviderRequest` decides what is
 * repeated (no network access, no real credentials).
 */
import { describe, it, expect, vi } from 'vitest'
import { streamSimple as streamSimpleCompletions } from '@earendil-works/pi-ai/api/openai-completions'
import {
  DEFAULT_TASK_TRANSPORT_RETRIES_CLOUD,
  DEFAULT_TASK_TRANSPORT_RETRIES_LOCAL,
  MAX_TRANSPORT_RETRIES,
  MAX_TRANSPORT_RETRIES_WITH_TURN_RETRY,
  TIMEOUT_NOT_RETRIED_MESSAGE,
  TRANSPORT_MAX_RETRY_DELAY_MS,
  TRANSPORT_RETRY_APIS,
  applyTransportRetries,
  applyTransportRetryGuards,
  buildStreamFn,
  isBillingLimit429Body,
  isLocalTransportTarget,
  resolveTransportMaxRetries,
} from './provider-config.js'
import { isLocalUrl } from './local-endpoint.js'
import { OLLAMA_CHAT_API } from './ollama-native/chat-stream.js'

const ENABLED = { enabled: true, maxRetries: 3 }
const DISABLED = { enabled: false, maxRetries: 3 }

describe('resolveTransportMaxRetries', () => {
  it('tasks: 4 retries against a local endpoint, 2 against a cloud endpoint by default', () => {
    expect(DEFAULT_TASK_TRANSPORT_RETRIES_LOCAL).toBe(4)
    expect(DEFAULT_TASK_TRANSPORT_RETRIES_CLOUD).toBe(2)
    expect(resolveTransportMaxRetries(ENABLED, { local: true })).toBe(4)
    expect(resolveTransportMaxRetries(ENABLED, { local: false })).toBe(2)
    expect(resolveTransportMaxRetries(ENABLED)).toBe(2)
  })

  it('tasks do not follow retry.maxRetries (that is the turn-level count)', () => {
    expect(resolveTransportMaxRetries({ enabled: true, maxRetries: 0 }, { local: true })).toBe(4)
    expect(resolveTransportMaxRetries({ enabled: true, maxRetries: 10 })).toBe(2)
  })

  it('retry.taskTransportRetries overrides both defaults, capped at MAX_TRANSPORT_RETRIES', () => {
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: 1 }, { local: true })).toBe(1)
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: 3 }, { local: false })).toBe(3)
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: 0 }, { local: true })).toBe(0)
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: 50 })).toBe(MAX_TRANSPORT_RETRIES)
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: 2.7 })).toBe(2)
  })

  it('ignores a nonsense taskTransportRetries and falls back to the default', () => {
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: -1 }, { local: true })).toBe(4)
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: Number.NaN })).toBe(2)
  })

  it('caps chat (turn-level retry above) at one transport retry, whatever the task settings say', () => {
    expect(MAX_TRANSPORT_RETRIES_WITH_TURN_RETRY).toBe(1)
    expect(resolveTransportMaxRetries(ENABLED, { turnRetry: true })).toBe(1)
    expect(resolveTransportMaxRetries(ENABLED, { turnRetry: true, local: true })).toBe(1)
    expect(resolveTransportMaxRetries({ ...ENABLED, taskTransportRetries: 4 }, { turnRetry: true, local: true })).toBe(1)
    expect(resolveTransportMaxRetries({ enabled: true, maxRetries: 0 }, { turnRetry: true })).toBe(0)
  })

  it('enabled=false switches every transport retry off', () => {
    expect(resolveTransportMaxRetries(DISABLED)).toBe(0)
    expect(resolveTransportMaxRetries(DISABLED, { local: true })).toBe(0)
    expect(resolveTransportMaxRetries({ ...DISABLED, taskTransportRetries: 4 }, { local: true })).toBe(0)
    expect(resolveTransportMaxRetries(DISABLED, { turnRetry: true })).toBe(0)
  })

  it('treats a nonsense chat maxRetries as zero', () => {
    expect(resolveTransportMaxRetries({ enabled: true, maxRetries: -1 }, { turnRetry: true })).toBe(0)
    expect(resolveTransportMaxRetries({ enabled: true, maxRetries: Number.NaN }, { turnRetry: true })).toBe(0)
  })
})

describe('local endpoint rule (isLocalTransportTarget / isLocalUrl)', () => {
  it.each([
    'http://localhost:11434/v1',
    'http://127.0.0.1:8000/v1',
    'http://[::1]:8080/v1',
    'http://10.0.0.5:1234/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.254/v1',
    'http://192.168.1.20:8000/v1',
    'http://workstation.local:8000/v1',
    'http://host.docker.internal:11434',
  ])('%s is local', (url) => {
    expect(isLocalUrl(url)).toBe(true)
    expect(isLocalTransportTarget({ baseUrl: url })).toBe(true)
  })

  it.each([
    'https://api.openai.com/v1',
    'https://api.anthropic.com',
    'https://ollama.com/api',
    'http://172.32.0.1/v1', // outside 172.16/12
    'http://11.0.0.1/v1',
    'http://192.169.0.1/v1',
    'http://localhost.evil.com/v1',
    'http://omlx.invalid/v1',
    '',
    'not a url',
  ])('%s is not local', (url) => {
    expect(isLocalUrl(url)).toBe(false)
    expect(isLocalTransportTarget({ baseUrl: url })).toBe(false)
  })

  it('a missing baseUrl counts as cloud (smaller budget)', () => {
    expect(isLocalTransportTarget({})).toBe(false)
    expect(isLocalTransportTarget(undefined)).toBe(false)
    expect(isLocalTransportTarget({ baseUrl: 42 })).toBe(false)
  })
})

describe('applyTransportRetries', () => {
  it('adds the budget and the 20 s delay cap, never overrides caller values, does not mutate the input', () => {
    expect(TRANSPORT_MAX_RETRY_DELAY_MS).toBe(20_000)
    const opts = { maxRetries: 0, maxRetryDelayMs: 5_000, temperature: 0.1 }
    expect(applyTransportRetries(3, opts)).toBe(opts)
    expect(applyTransportRetries(3, { maxRetries: 0 })).toEqual({ maxRetries: 0, maxRetryDelayMs: 20_000 })
    expect(applyTransportRetries(3, { maxRetryDelayMs: 0 })).toEqual({ maxRetries: 3, maxRetryDelayMs: 0 })
    const plain = { temperature: 0.1 }
    const out = applyTransportRetries(3, plain)
    expect(out).toEqual({ temperature: 0.1, maxRetries: 3, maxRetryDelayMs: 20_000 })
    expect(plain).toEqual({ temperature: 0.1 })
  })
})

describe('isBillingLimit429Body', () => {
  it.each([
    '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}',
    '{"error":{"message":"Quota exceeded for this month"}}',
    '{"error":{"message":"Please check your billing details"}}',
  ])('quota/billing body: %s', (body) => {
    expect(isBillingLimit429Body(body)).toBe(true)
  })

  it.each([
    '{"error":{"message":"Rate limit reached for requests","type":"requests","code":"rate_limit_exceeded"}}',
    '{"error":{"message":"Too many requests"}}',
    '',
  ])('transient throttle body: %s', (body) => {
    expect(isBillingLimit429Body(body)).toBe(false)
  })
})

describe('applyTransportRetryGuards', () => {
  it('is a no-op without a transport retry or for APIs without a custom fetch', () => {
    const none = { maxRetries: 0 }
    expect(applyTransportRetryGuards('openai-completions', none)).toBe(none)
    const google = { maxRetries: 2 }
    expect(applyTransportRetryGuards('google-generative-ai', google)).toBe(google)
    expect(applyTransportRetryGuards(undefined, google)).toBe(google)
  })

  it('wraps the caller fetch instead of replacing it', async () => {
    const inner = vi.fn(async () => new Response('ok'))
    const out = applyTransportRetryGuards('anthropic-messages', { maxRetries: 2, fetch: inner as unknown as typeof fetch })
    expect(out.fetch).not.toBe(inner)
    await out.fetch!('http://x.invalid')
    expect(inner).toHaveBeenCalledTimes(1)
  })
})

describe('buildStreamFn transport-retry wiring', () => {
  function call(api: string, cache: Parameters<typeof buildStreamFn>[2], opts?: object) {
    const fake = vi.fn().mockReturnValue({ ok: true })
    const fn = buildStreamFn({}, fake as never, cache)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fn({ id: 'm', api } as any, { systemPrompt: 'p', messages: [] } as any, opts as any)
    return fake.mock.calls[0]![2] as Record<string, unknown> | undefined
  }

  it('passes the task budget for every SDK-backed api', () => {
    for (const api of TRANSPORT_RETRY_APIS) {
      if (api === 'anthropic-messages') continue // cache options covered elsewhere
      expect(call(api, { loadRetryPolicy: () => ENABLED })?.maxRetries, api).toBe(2)
      expect(call(api, { loadRetryPolicy: () => ENABLED })?.maxRetryDelayMs, api).toBe(20_000)
    }
  })

  it('picks the local or cloud task budget from the model baseUrl', () => {
    const fake = vi.fn().mockReturnValue({ ok: true })
    const fn = buildStreamFn({}, fake as never, { loadRetryPolicy: () => ENABLED })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fn({ id: 'm', api: 'openai-completions', baseUrl: 'http://192.168.1.20:8000/v1' } as any, { systemPrompt: 'p', messages: [] } as any, undefined)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fn({ id: 'm', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' } as any, { systemPrompt: 'p', messages: [] } as any, undefined)
    expect(fake.mock.calls[0]![2].maxRetries).toBe(4)
    expect(fake.mock.calls[1]![2].maxRetries).toBe(2)
  })

  it('passes one retry for chat (turnRetry) and zero when retry is disabled', () => {
    expect(call('openai-completions', { loadRetryPolicy: () => ENABLED, turnRetry: true })?.maxRetries).toBe(1)
    expect(call('openai-completions', { loadRetryPolicy: () => DISABLED })?.maxRetries).toBe(0)
  })

  it('leaves Codex and native Ollama alone (no safe transport retry there)', () => {
    expect(call('openai-codex-responses', { loadRetryPolicy: () => ENABLED })).not.toHaveProperty('maxRetries')
    expect(TRANSPORT_RETRY_APIS.has(OLLAMA_CHAT_API)).toBe(false)
  })

  it('keeps an explicit caller maxRetries', () => {
    expect(call('openai-completions', { loadRetryPolicy: () => ENABLED }, { maxRetries: 0 })?.maxRetries).toBe(0)
  })
})

// --- End to end through the real pi-ai openai-completions adapter ----------

const model = {
  id: 'inkling-test', name: 'inkling-test', api: 'openai-completions', provider: 'omlx-test',
  baseUrl: 'http://omlx.invalid/v1', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 1_000,
}
const context = { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }

function okSse(): Response {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
    id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'inkling-test',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
  const body = chunk({ role: 'assistant', content: 'Hello' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status, headers: { 'content-type': 'application/json' },
  })
}

/**
 * fetch that answers with `responses` in order (the last one repeats). Each
 * entry is a factory, so every attempt gets a fresh, unread body; a factory
 * that throws simulates a dropped connection.
 */
type Reply = () => Response
function scriptedFetch(responses: Reply[]) {
  const calls: number[] = []
  const fetchImpl = (async () => {
    calls.push(Date.now())
    return responses[Math.min(calls.length - 1, responses.length - 1)]!()
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

async function run(
  responses: Reply[],
  policy: { enabled: boolean, maxRetries: number, taskTransportRetries?: number },
  extra: { turnRetry?: boolean, signal?: AbortSignal, baseUrl?: string, options?: object } = {},
) {
  const { fetchImpl, calls } = scriptedFetch(responses)
  return runWithFetch(fetchImpl, calls, policy, extra)
}

async function runWithFetch(
  fetchImpl: typeof fetch,
  calls: number[],
  policy: { enabled: boolean, maxRetries: number, taskTransportRetries?: number },
  extra: { turnRetry?: boolean, signal?: AbortSignal, baseUrl?: string, options?: object } = {},
) {
  const fn = buildStreamFn({}, streamSimpleCompletions as never, { loadRetryPolicy: () => policy, turnRetry: extra.turnRetry })
  const m = extra.baseUrl ? { ...model, baseUrl: extra.baseUrl } : model
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stream = await fn(m as any, context as any, { apiKey: 'test-key', fetch: fetchImpl, signal: extra.signal, ...extra.options } as any)
  const events: Array<{ type: string, [k: string]: unknown }> = []
  for await (const event of stream as AsyncIterable<{ type: string }>) events.push(event)
  const last = events[events.length - 1]!
  return { calls, events, last }
}

/** Error text of a terminal `error` event. */
function errorText(last: { [k: string]: unknown }): string {
  const err = last.error as { errorMessage?: string } | undefined
  return err?.errorMessage ?? ''
}

describe('transport retry end to end (real pi-ai openai-completions)', () => {
  it('retries a 507 "memory ceiling" answer and then streams the reply', async () => {
    const { calls, last, events } = await run([
      () => errorResponse(507, 'Model inkling does not fit under the dynamic memory ceiling'),
      okSse,
    ], ENABLED)
    expect(calls).toHaveLength(2)
    expect(last.type).toBe('done')
    // Nothing was streamed from the failed attempt: the first event is the
    // start of the successful one.
    expect(events.filter(e => e.type === 'start')).toHaveLength(1)
  }, 15_000)

  it('retries a 503 and a dropped connection', async () => {
    const drop = (): Response => { throw new TypeError('fetch failed') }
    const { calls, last } = await run([() => errorResponse(503, 'reloading'), drop, okSse], ENABLED)
    expect(calls).toHaveLength(3)
    expect(last.type).toBe('done')
  }, 15_000)

  it('never repeats a request once tokens were streamed (mid-stream drop)', async () => {
    const midStreamDrop = (): Response => {
      const first = `data: ${JSON.stringify({
        id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'inkling-test',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Partial' }, finish_reason: null }],
      })}\n\n`
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(first))
          setTimeout(() => controller.error(new TypeError('terminated')), 10)
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const { calls, last, events } = await run([midStreamDrop, okSse], ENABLED)
    expect(calls).toHaveLength(1)
    expect(events.some(e => e.type === 'text_delta')).toBe(true)
    expect(last.type).toBe('error')
  })

  it('does not retry 400, 401, 403 or 404', async () => {
    for (const status of [400, 401, 403, 404]) {
      const { calls, last } = await run([() => errorResponse(status, `client error ${status}`), okSse], ENABLED)
      expect(calls, String(status)).toHaveLength(1)
      expect(last.type, String(status)).toBe('error')
    }
  })

  it('enabled=false: a 507 fails on the first attempt', async () => {
    const { calls, last } = await run([() => errorResponse(507, 'memory ceiling'), okSse], DISABLED)
    expect(calls).toHaveLength(1)
    expect(last.type).toBe('error')
  })

  it('stops after the capped budget (chat: 1 transport retry = 2 attempts)', async () => {
    const { calls, last } = await run([() => errorResponse(507, 'memory ceiling')], ENABLED, { turnRetry: true })
    expect(calls).toHaveLength(2)
    expect(last.type).toBe('error')
  }, 15_000)

  it('stops after the cloud task budget (2 retries = 3 attempts)', async () => {
    const { calls, last } = await run([() => errorResponse(503, 'still reloading')], ENABLED)
    expect(calls).toHaveLength(3)
    expect(last.type).toBe('error')
  }, 15_000)

  it('local task budget (4 retries = 5 attempts) bridges a 4-5 s oMLX reload', async () => {
    // 507 for the first ~4.5 s, then the model is back. Backoff of 4 retries
    // sleeps 5.6-7.5 s in total, so the 5th attempt lands after the reload.
    const start = Date.now()
    const reloadMs = 4_500
    const { calls, last } = await run([
      () => (Date.now() - start < reloadMs
        ? errorResponse(507, 'Model does not fit under the dynamic memory ceiling')
        : okSse()),
    ], ENABLED, { baseUrl: 'http://192.168.1.20:8000/v1' })
    expect(last.type).toBe('done')
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.length).toBeLessThanOrEqual(5)
    expect(calls[calls.length - 1]! - start).toBeGreaterThanOrEqual(reloadMs)
  }, 20_000)

  it('stops after the local task budget (4 retries = 5 attempts)', async () => {
    const { calls, last } = await run([() => errorResponse(507, 'memory ceiling')], ENABLED, { baseUrl: 'http://127.0.0.1:8000/v1' })
    expect(calls).toHaveLength(5)
    expect(last.type).toBe('error')
  }, 20_000)

  it('retry.taskTransportRetries overrides the default budget', async () => {
    const { calls } = await run([() => errorResponse(503, 'down')], { ...ENABLED, taskTransportRetries: 1 }, { baseUrl: 'http://127.0.0.1:8000/v1' })
    expect(calls).toHaveLength(2)
  }, 15_000)

  it('chat stays at 2 attempts against a local endpoint', async () => {
    const { calls } = await run([() => errorResponse(507, 'memory ceiling')], ENABLED, { turnRetry: true, baseUrl: 'http://127.0.0.1:8000/v1' })
    expect(calls).toHaveLength(2)
  }, 15_000)

  it('retries a rate-limit 429 but not a billing 429 (insufficient_quota)', async () => {
    const throttle = () => new Response(JSON.stringify({ error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }), {
      status: 429, headers: { 'content-type': 'application/json', 'retry-after-ms': '10' },
    })
    const throttled = await run([throttle, okSse], ENABLED)
    expect(throttled.calls).toHaveLength(2)
    expect(throttled.last.type).toBe('done')

    const billing = () => new Response(JSON.stringify({
      error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' },
    }), { status: 429, headers: { 'content-type': 'application/json' } })
    const billed = await run([billing, okSse], ENABLED)
    expect(billed.calls).toHaveLength(1)
    expect(billed.last.type).toBe('error')
    // Status and provider text reach the caller unchanged.
    expect(errorText(billed.last)).toMatch(/429/)
    expect(errorText(billed.last)).toMatch(/exceeded your current quota/)
  }, 15_000)

  it('a server Retry-After above 20 s fails at once instead of sleeping', async () => {
    const started = Date.now()
    const { calls, last } = await run([
      () => new Response(JSON.stringify({ error: { message: 'slow down' } }), {
        status: 503, headers: { 'content-type': 'application/json', 'retry-after': '30' },
      }),
      okSse,
    ], ENABLED)
    expect(calls).toHaveLength(1)
    expect(last.type).toBe('error')
    expect(errorText(last)).toMatch(/retry delay/)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('does not repeat a request that ran into the request timeout (review M2)', async () => {
    const calls: number[] = []
    // A runner stuck in prefill: never answers, only reacts to the SDK abort.
    const hanging = ((_url: unknown, init?: RequestInit) => {
      calls.push(Date.now())
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        const fail = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
        if (signal?.aborted) return fail()
        signal?.addEventListener('abort', fail, { once: true })
      })
    }) as unknown as typeof fetch
    const { last } = await runWithFetch(hanging, calls, ENABLED, {
      baseUrl: 'http://127.0.0.1:8000/v1', options: { timeoutMs: 100 },
    })
    expect(calls).toHaveLength(1)
    expect(last.type).toBe('error')
    expect((last as { reason?: string }).reason).toBe('error')
    expect(errorText(last)).toMatch(/timed out/i)
  }, 15_000)

  it.each(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])(
    'does not repeat a request that ran into the undici timeout %s (review r2 F1)',
    async (code) => {
      const calls: number[] = []
      // Node fetch gives up on its own (300 s without headers) and wraps the
      // undici error in `TypeError: fetch failed`; the SDK signal is untouched.
      const undiciTimeout = ((_url: unknown, init?: RequestInit) => {
        calls.push(Date.now())
        expect(init?.signal?.aborted ?? false).toBe(false)
        const cause = Object.assign(new Error('Headers Timeout Error'), { code })
        return Promise.reject(new TypeError('fetch failed', { cause }))
      }) as unknown as typeof fetch
      // Local endpoint: the largest budget (4 retries) would otherwise apply.
      const { last } = await runWithFetch(undiciTimeout, calls, ENABLED, { baseUrl: 'http://127.0.0.1:8000/v1' })
      expect(calls).toHaveLength(1)
      expect(last.type).toBe('error')
      expect((last as { reason?: string }).reason).toBe('error')
    },
    15_000,
  )
})

describe('regex/guard edge: a guarded later attempt never reaches the network', () => {
  it('refuses the follow-up attempt with the SDK timeout wording', async () => {
    const controller = new AbortController()
    const inner = vi.fn(async (_u: unknown, init?: RequestInit) => {
      controller.abort()
      expect(init?.signal?.aborted).toBe(true)
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    })
    const out = applyTransportRetryGuards('openai-completions', { maxRetries: 2, fetch: inner as unknown as typeof fetch })
    await expect(out.fetch!('http://x.invalid', { signal: controller.signal })).rejects.toThrow('aborted')
    await expect(out.fetch!('http://x.invalid', {})).rejects.toThrow(TIMEOUT_NOT_RETRIED_MESSAGE)
    expect(inner).toHaveBeenCalledTimes(1)
    expect(TIMEOUT_NOT_RETRIED_MESSAGE).toMatch(/timed? ?out/i)
  })

  it.each([
    ['cause code', new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) })],
    ['own code', Object.assign(new Error('Body Timeout Error'), { code: 'UND_ERR_BODY_TIMEOUT' })],
  ])('an undici timeout (%s) blocks the follow-up attempt (review r2 F1)', async (_label, error) => {
    const inner = vi.fn(async () => { throw error })
    const out = applyTransportRetryGuards('openai-completions', { maxRetries: 4, fetch: inner as unknown as typeof fetch })
    await expect(out.fetch!('http://x.invalid', {})).rejects.toBe(error)
    await expect(out.fetch!('http://x.invalid', {})).rejects.toThrow(TIMEOUT_NOT_RETRIED_MESSAGE)
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['ECONNRESET cause', new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })],
    ['ECONNREFUSED cause', new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })],
    ['plain fetch failed', new TypeError('fetch failed')],
  ])('a connection drop (%s) stays retryable', async (_label, error) => {
    let n = 0
    const inner = vi.fn(async () => {
      if (++n === 1) throw error
      return new Response('ok')
    })
    const out = applyTransportRetryGuards('openai-completions', { maxRetries: 4, fetch: inner as unknown as typeof fetch })
    await expect(out.fetch!('http://x.invalid', {})).rejects.toBe(error)
    await expect(out.fetch!('http://x.invalid', {})).resolves.toBeInstanceOf(Response)
    expect(inner).toHaveBeenCalledTimes(2)
  })

  it('a billing 429 releases the original response body (review r2 F2)', async () => {
    const text = JSON.stringify({ error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } })
    let original: Response | undefined
    const inner = vi.fn(async () => {
      original = new Response(text, { status: 429, headers: { 'content-type': 'application/json' } })
      return original
    })
    const out = applyTransportRetryGuards('openai-completions', { maxRetries: 2, fetch: inner as unknown as typeof fetch })
    const res = await out.fetch!('http://x.invalid', {})
    await new Promise(resolve => setTimeout(resolve, 0))
    // Cancelling marks the original stream as disturbed; the clone read alone does not.
    expect(original!.bodyUsed).toBe(true)
    expect(res).not.toBe(original)
    expect(res.status).toBe(429)
    expect(res.headers.get('x-should-retry')).toBe('false')
    expect(await res.text()).toBe(text)
  })

  it('a rate-limit 429 keeps its original, readable body', async () => {
    const text = JSON.stringify({ error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } })
    let original: Response | undefined
    const inner = vi.fn(async () => {
      original = new Response(text, { status: 429, headers: { 'content-type': 'application/json' } })
      return original
    })
    const out = applyTransportRetryGuards('openai-completions', { maxRetries: 2, fetch: inner as unknown as typeof fetch })
    const res = await out.fetch!('http://x.invalid', {})
    expect(res).toBe(original)
    expect(await res.text()).toBe(text)
  })

  it('a user abort is not mistaken for a timeout', async () => {
    const user = new AbortController()
    let n = 0
    const inner = vi.fn(async (_u: unknown, init?: RequestInit) => {
      n++
      if (n === 1) {
        user.abort()
        expect(init?.signal?.aborted).toBe(true)
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      }
      return new Response('ok')
    })
    const out = applyTransportRetryGuards('openai-completions', { maxRetries: 2, signal: user.signal, fetch: inner as unknown as typeof fetch })
    await expect(out.fetch!('http://x.invalid', { signal: user.signal })).rejects.toThrow('aborted')
    await expect(out.fetch!('http://x.invalid', {})).resolves.toBeInstanceOf(Response)
  })

  it('an abort during the backoff ends the request at once, without another attempt', async () => {
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 100)
    // 503 forever: without the abort this would sleep ~3 s over 3 retries.
    const { calls, last } = await run([() => errorResponse(503, 'reloading')], ENABLED, { signal: controller.signal })
    expect(calls).toHaveLength(1)
    expect(last.type).toBe('error')
    expect((last as { reason?: string }).reason).toBe('aborted')
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})
