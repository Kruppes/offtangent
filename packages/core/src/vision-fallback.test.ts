import { describe, expect, it, beforeEach } from 'vitest'
import {
  applyVisionPolicy,
  clearVisionCaches,
  describeImage,
  fallbackPrivacyBlock,
  OLD_IMAGE_NOTE,
  DEFAULT_VISION_FALLBACK_MODEL,
  loadVisionSettings,
  resolveModelVision,
  stripImageData,
  visionLabel,
} from './vision-fallback.js'
import type { VisionSettings } from './vision-fallback.js'

const settings = (over: Partial<VisionSettings> = {}): VisionSettings => ({
  fallbackModel: 'qwen3.8:27b-mlx',
  fallbackBaseUrl: 'http://vision.lan:11434',
  timeoutMs: 5000,
  totalBudgetMs: 20000,
  allowRemoteFallback: false,
  maxImagesInContext: 6,
  models: {},
  ...over,
})

const IMG = { type: 'image', data: Buffer.from('fake-png-bytes').toString('base64'), mimeType: 'image/png' }

function toolResult(id: string, image = IMG) {
  return {
    role: 'toolResult', toolCallId: id, toolName: 'read_file', isError: false, timestamp: 1,
    content: [{ type: 'text', text: `Image file /w/${id}.png (10x10 px, 14 bytes). The image is attached below.` }, image],
  }
}

type FetchCall = { url: string; body: Record<string, unknown>; headers: Record<string, string> }
function fakeFetch(handler: (url: string, body: Record<string, unknown>) => { status?: number; json: unknown }) {
  const calls: FetchCall[] = []
  const fn = (async (url: string, init: { body: string; headers?: Record<string, string>; signal?: AbortSignal }) => {
    init.signal?.throwIfAborted()
    const body = JSON.parse(init.body) as Record<string, unknown>
    calls.push({ url, body, headers: init.headers ?? {} })
    const r = handler(url, body)
    return {
      ok: (r.status ?? 200) < 400, status: r.status ?? 200,
      json: async () => r.json, text: async () => JSON.stringify(r.json),
    } as Response
  }) as unknown as typeof fetch
  return { fn, calls }
}

beforeEach(() => clearVisionCaches())

describe('resolveModelVision', () => {
  it('uses Ollama /api/show capabilities for Ollama providers', async () => {
    const { fn, calls } = fakeFetch((_u, body) => ({ json: { capabilities: body.model === 'gemma4:31b-mlx' ? ['completion', 'vision'] : ['completion', 'tools'] } }))
    const provider = { id: 'p1', providerType: 'ollama-native' as const, baseUrl: 'http://mac:11434' }
    expect(await resolveModelVision({ id: 'gemma4:31b-mlx', input: ['text', 'image'] }, provider, { settings: settings(), fetchFn: fn }))
      .toEqual({ vision: true, source: 'ollama-show' })
    expect(await resolveModelVision({ id: 'qwen3-coder:30b', input: ['text', 'image'] }, provider, { settings: settings(), fetchFn: fn }))
      .toEqual({ vision: false, source: 'ollama-show' })
    expect(calls[0].url).toBe('http://mac:11434/api/show')
  })

  it('strips /v1 from legacy Ollama base URLs and treats a failing /api/show as no vision', async () => {
    const { fn, calls } = fakeFetch(() => ({ status: 500, json: {} }))
    const provider = { id: 'p2', providerType: 'ollama' as const, baseUrl: 'http://mac:11434/v1' }
    expect(await resolveModelVision({ id: 'x', input: ['text', 'image'] }, provider, { settings: settings(), fetchFn: fn }))
      .toEqual({ vision: false, source: 'ollama-show-failed' })
    expect(calls[0].url).toBe('http://mac:11434/api/show')
  })

  it('treats Anthropic/Google provider types as vision and honours operator overrides', async () => {
    const provider = { id: 'anthropic-x', providerType: 'anthropic' as const, baseUrl: 'https://api.anthropic.com' }
    expect(await resolveModelVision({ id: 'claude-x', input: ['text', 'image'] }, provider, { settings: settings() }))
      .toEqual({ vision: true, source: 'provider-type' })
    expect(await resolveModelVision({ id: 'claude-x', input: ['text', 'image'] }, provider, { settings: settings({ models: { 'claude-x': false } }) }))
      .toEqual({ vision: false, source: 'override' })
  })

  // Review finding 2: the generic model build claims ['text','image'] for
  // every model; that claim must not count as evidence of vision.
  it('does not trust the built model input for an unknown model', async () => {
    const provider = { id: 'compat', providerType: 'openai-compatible' as const, baseUrl: 'http://llm.test/v1' }
    expect(await resolveModelVision({ id: 'some-text-model', input: ['text', 'image'] }, provider, { settings: settings() }))
      .toEqual({ vision: false, source: 'unknown' })
    expect(await resolveModelVision({ id: 'some-text-model', input: ['text', 'image'] }, undefined, { settings: settings() }))
      .toEqual({ vision: false, source: 'unknown' })
    expect(await resolveModelVision({ id: 'some-text-model', input: ['text', 'image'] }, provider, { settings: settings({ models: { 'some-text-model': true } }) }))
      .toEqual({ vision: true, source: 'override' })
  })

  // Review finding 7: a down Ollama host must not cost 10 s on every turn.
  it('caches a failing /api/show briefly and sends the provider API key', async () => {
    const { fn, calls } = fakeFetch(() => ({ status: 500, json: {} }))
    const provider = { id: 'p3', providerType: 'ollama-native' as const, baseUrl: 'http://down:11434', apiKey: 'k-123' }
    for (let i = 0; i < 3; i++) {
      expect(await resolveModelVision({ id: 'm', input: ['text', 'image'] }, provider, { settings: settings(), fetchFn: fn }))
        .toEqual({ vision: false, source: 'ollama-show-failed' })
    }
    expect(calls).toHaveLength(1)
    expect(calls[0].headers.Authorization).toBe('Bearer k-123')
  })

  it('does not cache an aborted /api/show probe', async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { capabilities: ['completion', 'vision'] } }))
    const provider = { id: 'p4', providerType: 'ollama' as const, baseUrl: 'http://mac:11434' }
    const ctrl = new AbortController(); ctrl.abort()
    await expect(resolveModelVision({ id: 'v', input: ['text', 'image'] }, provider, { settings: settings(), fetchFn: fn, signal: ctrl.signal })).rejects.toThrow()
    expect(await resolveModelVision({ id: 'v', input: ['text', 'image'] }, provider, { settings: settings(), fetchFn: fn }))
      .toEqual({ vision: true, source: 'ollama-show' })
    expect(calls).toHaveLength(1)
  })
})

describe('applyVisionPolicy', () => {
  const visionModel = { id: 'claude-x', input: ['text', 'image'] as ('text' | 'image')[] }
  const textModel = { id: 'text-only', input: ['text'] as ('text' | 'image')[] }
  const anthropic = { id: 'anthropic-x', providerType: 'anthropic' as const, baseUrl: 'https://api.anthropic.com' }

  it('returns the same array when there are no images', async () => {
    const msgs = [{ role: 'user', content: 'hi' }, { role: 'toolResult', content: [{ type: 'text', text: 'x' }] }]
    const r = await applyVisionPolicy(msgs, { model: textModel }, { settings: settings() })
    expect(r.messages).toBe(msgs)
  })

  it('leaves images untouched for a vision model', async () => {
    const msgs = [{ role: 'user', content: 'look' }, toolResult('a')]
    const r = await applyVisionPolicy(msgs, { model: visionModel, provider: anthropic }, { settings: settings() })
    expect(r.messages).toBe(msgs)
    expect(r.decision?.vision).toBe(true)
  })

  it('replaces images by a labelled description for a model without vision', async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { message: { content: 'Ein gruenes Quadrat.' } } }))
    const msgs = [{ role: 'user', content: 'look' }, toolResult('a')]
    const r = await applyVisionPolicy(msgs, { model: textModel }, { settings: settings(), fetchFn: fn })
    expect(r.described).toBe(1)
    const content = (r.messages[1] as { content: Array<{ type: string; text?: string }> }).content
    expect(content.map(c => c.type)).toEqual(['text', 'text'])
    expect(content[1].text).toBe(`${visionLabel('qwen3.8:27b-mlx')}\nEin gruenes Quadrat.`)
    expect(content[1].text).toContain('[Bildbeschreibung durch qwen3.8:27b-mlx, nicht das Original]')
    // caller's messages are not mutated
    expect((msgs[1] as { content: Array<{ type: string }> }).content[1].type).toBe('image')
    // request shape: native Ollama chat, think off, image as base64
    expect(calls[0].url).toBe('http://vision.lan:11434/api/chat')
    expect(calls[0].body).toMatchObject({ model: 'qwen3.8:27b-mlx', stream: false, think: false })
    expect((calls[0].body.messages as Array<{ images: string[] }>)[0].images).toEqual([IMG.data])
  })

  it('caches the description per image', async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { message: { content: 'Beschreibung' } } }))
    const msgs = [toolResult('a')]
    await applyVisionPolicy(msgs, { model: textModel }, { settings: settings(), fetchFn: fn })
    await applyVisionPolicy(msgs, { model: textModel }, { settings: settings(), fetchFn: fn })
    expect(calls).toHaveLength(1)
  })

  it('turns a failing fallback into a clear text instead of throwing', async () => {
    const { fn } = fakeFetch(() => ({ status: 404, json: { error: 'model not found' } }))
    const r = await applyVisionPolicy([toolResult('a')], { model: textModel }, { settings: settings(), fetchFn: fn })
    expect(r.failed).toBe(1)
    const text = (r.messages[0] as { content: Array<{ text?: string }> }).content[1].text!
    expect(text).toContain('Bild nicht sichtbar')
    expect(text).toContain('text-only')
    expect(text).toContain('HTTP 404')
  })

  it('keeps only the newest N tool-result images in the context', async () => {
    const msgs = [toolResult('a'), toolResult('b'), toolResult('c')]
    const r = await applyVisionPolicy(msgs, { model: visionModel, provider: anthropic }, { settings: settings({ maxImagesInContext: 2 }) })
    expect(r.dropped).toBe(1)
    const types = r.messages.map(m => (m as { content: Array<{ type: string; text?: string }> }).content[1])
    expect(types[0]).toEqual({ type: 'text', text: OLD_IMAGE_NOTE })
    expect(types[1].type).toBe('image')
    expect(types[2].type).toBe('image')
    expect(r.messages[1]).toBe(msgs[1])
  })
})

describe('applyVisionPolicy edge cases', () => {
  // Review finding 3: pi-ai drops image blocks for a model whose `input`
  // lacks 'image'. A positive decision must then still describe the image.
  it('describes the image when vision is decided but the transport model has no image input', async () => {
    const { fn } = fakeFetch(() => ({ json: { message: { content: 'Rot.' } } }))
    const model = { id: 'claude-x', input: ['text'] as ('text' | 'image')[] }
    const r = await applyVisionPolicy([toolResult('a')], { model, provider: { id: 'a', providerType: 'anthropic' as const, baseUrl: 'x' } }, { settings: settings(), fetchFn: fn })
    expect(r.decision?.vision).toBe(true)
    expect(r.transportBlocked).toBe(true)
    expect(r.described).toBe(1)
    expect((r.messages[0] as { content: Array<{ type: string; text?: string }> }).content[1].text).toContain('[Bildbeschreibung durch')
  })

  // Review finding 4: a cancelled turn must not keep describing images.
  it('aborts the fallback loop when the signal fires', async () => {
    const ctrl = new AbortController()
    let n = 0
    const { fn } = fakeFetch(() => { n++; ctrl.abort(); return { json: { message: { content: 'x' } } } })
    const textModel = { id: 'text-only', input: ['text'] as ('text' | 'image')[] }
    const imgs = ['a', 'b', 'c'].map(id => toolResult(id, { ...IMG, data: Buffer.from(`img-${id}`).toString('base64') }))
    await expect(applyVisionPolicy(imgs, { model: textModel }, { settings: settings(), fetchFn: fn, signal: ctrl.signal })).rejects.toThrow()
    expect(n).toBe(1)
  })
})

describe('fallback privacy, budget, cache', () => {
  const textModel = { id: 'text-only', input: ['text'] as ('text' | 'image')[] }
  const ok = () => fakeFetch(() => ({ json: { message: { content: 'Beschreibung' } } }))

  // Review finding 1: the raw image must not leave the network unasked.
  it('blocks a remote or cloud fallback unless allowed, and always for a local target', async () => {
    expect(fallbackPrivacyBlock(settings(), false)).toBeNull()
    expect(fallbackPrivacyBlock(settings({ fallbackBaseUrl: 'http://192.168.1.20:11434' }), true)).toBeNull()
    expect(fallbackPrivacyBlock(settings({ fallbackBaseUrl: 'https://api.example.com' }), false)).toContain('nicht lokal')
    expect(fallbackPrivacyBlock(settings({ fallbackModel: 'qwen3-vl:235b-cloud' }), false)).toContain('nicht lokal')
    expect(fallbackPrivacyBlock(settings({ fallbackBaseUrl: 'https://api.example.com', allowRemoteFallback: true }), false)).toBeNull()
    expect(fallbackPrivacyBlock(settings({ fallbackBaseUrl: 'https://api.example.com', allowRemoteFallback: true }), true)).toContain('lokal')

    const { fn, calls } = ok()
    const localTarget = { id: 'o', providerType: 'ollama-native' as const, baseUrl: 'http://192.168.1.20:11434' }
    const r = await applyVisionPolicy([toolResult('a')], { model: textModel, provider: localTarget }, {
      settings: settings({ fallbackBaseUrl: 'https://api.example.com', allowRemoteFallback: true, models: { 'text-only': false } }), fetchFn: fn,
    })
    expect(calls).toHaveLength(0)
    expect(r.failed).toBe(1)
    expect((r.messages[0] as { content: Array<{ text?: string }> }).content[1].text).toContain('Bild nicht sichtbar')
  })

  // Review finding 5: a failure is not retried on every context build.
  it('does not retry a failed description within the backoff window', async () => {
    const { fn, calls } = fakeFetch(() => ({ status: 500, json: {} }))
    await applyVisionPolicy([toolResult('a')], { model: textModel }, { settings: settings(), fetchFn: fn })
    const r = await applyVisionPolicy([toolResult('a')], { model: textModel }, { settings: settings(), fetchFn: fn })
    expect(calls).toHaveLength(1)
    expect(r.failed).toBe(1)
  })

  it('stops describing once the total budget is used up', async () => {
    const { fn, calls } = ok()
    const imgs = ['a', 'b'].map(id => toolResult(id, { ...IMG, data: Buffer.from(`img-${id}`).toString('base64') }))
    const r = await applyVisionPolicy(imgs, { model: textModel }, { settings: settings({ totalBudgetMs: -1 }), fetchFn: fn })
    expect(calls).toHaveLength(0)
    expect(r.failed).toBe(2)
    expect((r.messages[0] as { content: Array<{ text?: string }> }).content[1].text).toContain('Zeitbudget')
  })

  // Review finding 8: endpoint and context are part of the cache key.
  it('keys the cache by endpoint and context', async () => {
    const { fn, calls } = ok()
    await describeImage(IMG, settings(), { fetchFn: fn, context: 'a' })
    await describeImage(IMG, settings(), { fetchFn: fn, context: 'a' })
    await describeImage(IMG, settings(), { fetchFn: fn, context: 'b' })
    await describeImage(IMG, settings({ fallbackBaseUrl: 'http://other.lan:11434' }), { fetchFn: fn, context: 'a' })
    expect(calls).toHaveLength(3)
  })

  // Review finding 9: concurrent callers share one request.
  it('deduplicates concurrent requests for the same image', async () => {
    const { fn, calls } = ok()
    const [a, b] = await Promise.all([describeImage(IMG, settings(), { fetchFn: fn }), describeImage(IMG, settings(), { fetchFn: fn })])
    expect(a).toBe('Beschreibung')
    expect(b).toBe('Beschreibung')
    expect(calls).toHaveLength(1)
  })
})

describe('stripImageData', () => {
  it('replaces base64 data by a marker and leaves text results alone', () => {
    const plain = { content: [{ type: 'text', text: 'x' }] }
    expect(stripImageData(plain)).toBe(plain)
    const stripped = stripImageData({ content: [{ type: 'text', text: 'hdr' }, IMG], details: { a: 1 } })
    expect(JSON.stringify(stripped)).not.toContain(IMG.data)
    expect(stripped.content[1]).toMatchObject({ type: 'text' })
    expect(stripped.details).toEqual({ a: 1 })
  })
})

describe('loadVisionSettings', () => {
  it('defaults to qwen3.8:27b-mlx and lets env override model and URL', () => {
    const prev = { m: process.env.OFFTANGENT_VISION_FALLBACK_MODEL, u: process.env.OFFTANGENT_VISION_FALLBACK_URL }
    try {
      delete process.env.OFFTANGENT_VISION_FALLBACK_MODEL
      expect(DEFAULT_VISION_FALLBACK_MODEL).toBe('qwen3.8:27b-mlx')
      process.env.OFFTANGENT_VISION_FALLBACK_MODEL = 'gemma4:31b-mlx'
      process.env.OFFTANGENT_VISION_FALLBACK_URL = 'http://other:11434/v1/'
      const s = loadVisionSettings()
      expect(s.fallbackModel).toBe('gemma4:31b-mlx')
      expect(s.fallbackBaseUrl).toBe('http://other:11434')
    } finally {
      if (prev.m === undefined) delete process.env.OFFTANGENT_VISION_FALLBACK_MODEL; else process.env.OFFTANGENT_VISION_FALLBACK_MODEL = prev.m
      if (prev.u === undefined) delete process.env.OFFTANGENT_VISION_FALLBACK_URL; else process.env.OFFTANGENT_VISION_FALLBACK_URL = prev.u
    }
  })
})
