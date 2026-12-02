import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { createYoloTools } from './agent-runtime.js'
import {
  MAX_IMAGE_EDGE,
  prepareImageForModel,
  readImageSize,
  resizeWithPillow,
  sniffImageMime,
} from './image-input.js'

/** Minimal valid PNG (solid RGB colour), no dependencies. */
function makePng(width: number, height: number, rgb: [number, number, number] = [200, 30, 30]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3).map((_, i) => rgb[i % 3])])
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

function hasPillow(): boolean {
  try { execFileSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }); return true } catch { return false }
}

describe('sniffImageMime / readImageSize', () => {
  it('detects png, jpeg, gif, webp by magic bytes and reads the size', () => {
    const png = makePng(37, 11)
    expect(sniffImageMime(png)).toBe('image/png')
    expect(readImageSize(png, 'image/png')).toEqual({ width: 37, height: 11 })

    const gif = Buffer.from('GIF89a\x20\x00\x10\x00\x00\x00\x00', 'latin1')
    expect(sniffImageMime(gif)).toBe('image/gif')
    expect(readImageSize(gif, 'image/gif')).toEqual({ width: 32, height: 16 })

    // JPEG: SOI, APP0 (len 16), SOF0 with 8 bit, h=20, w=30.
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14),
      Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x14, 0x00, 0x1e, 0x03]), Buffer.alloc(12),
    ])
    expect(sniffImageMime(jpeg)).toBe('image/jpeg')
    expect(readImageSize(jpeg, 'image/jpeg')).toEqual({ width: 30, height: 20 })

    // WebP VP8X: canvas 400x300 stored as value-1 in 24 bit little endian.
    const webp = Buffer.alloc(30)
    webp.write('RIFF', 0, 'latin1'); webp.write('WEBP', 8, 'latin1'); webp.write('VP8X', 12, 'latin1')
    webp.writeUIntLE(399, 24, 3); webp.writeUIntLE(299, 27, 3)
    expect(sniffImageMime(webp)).toBe('image/webp')
    expect(readImageSize(webp, 'image/webp')).toEqual({ width: 400, height: 300 })
  })

  it('does not treat SVG, PDF or text as an image', () => {
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
    expect(sniffImageMime(Buffer.from('%PDF-1.7'))).toBeNull()
    expect(sniffImageMime(Buffer.from('GIF is a format'))).toBeNull()
  })
})

describe('prepareImageForModel', () => {
  it('passes a small image through unchanged', async () => {
    const png = makePng(64, 32)
    const r = await prepareImageForModel(png, 'image/png', { resize: async () => { throw new Error('must not resize') } })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.resized).toBe(false)
    expect(Buffer.from(r.data, 'base64').equals(png)).toBe(true)
    expect([r.width, r.height]).toEqual([64, 32])
  })

  it('rejects a corrupt header without throwing', async () => {
    const broken = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0])
    const r = await prepareImageForModel(broken, 'image/png')
    expect(r).toMatchObject({ ok: false, reason: 'undecodable' })
  })

  // Review finding 5: a valid-looking header on a truncated file.
  it.skipIf(!hasPillow())('rejects a small image whose header is fine but whose data is truncated', async () => {
    const png = makePng(64, 32)
    const truncated = png.subarray(0, 40)
    const r = await prepareImageForModel(truncated, 'image/png')
    expect(r).toMatchObject({ ok: false, reason: 'undecodable' })
  })

  it('rejects a small image the validator calls corrupt, accepts when no decoder exists', async () => {
    const png = makePng(8, 8)
    expect(await prepareImageForModel(png, 'image/png', { validate: async () => false })).toMatchObject({ ok: false, reason: 'undecodable' })
    expect((await prepareImageForModel(png, 'image/png', { validate: async () => null })).ok).toBe(true)
  })

  // Review finding 6: the Pillow child must die with the turn.
  it.skipIf(!hasPillow())('cancels image preparation on abort', async () => {
    const png = makePng(3200, 800)
    const ctrl = new AbortController()
    const pending = prepareImageForModel(png, 'image/png', { signal: ctrl.signal })
    ctrl.abort()
    expect(await pending).toMatchObject({ ok: false, reason: 'cancelled' })
    expect(await prepareImageForModel(png, 'image/png', { signal: ctrl.signal })).toMatchObject({ ok: false, reason: 'cancelled' })
  })

  it('refuses an oversized image when no scaler is available', async () => {
    const png = makePng(2000, 10)
    const r = await prepareImageForModel(png, 'image/png', { resize: async () => null })
    expect(r).toMatchObject({ ok: false, reason: 'resize-unavailable' })
  })

  it('refuses decompression bombs by header size', async () => {
    const png = makePng(1, 1)
    png.writeUInt32BE(20000, 16); png.writeUInt32BE(20000, 20)
    const r = await prepareImageForModel(png, 'image/png', { resize: async () => { throw new Error('must not decode') } })
    expect(r).toMatchObject({ ok: false, reason: 'too-large' })
  })

  it.skipIf(!hasPillow())('downscales a large image to the edge limit with Pillow', async () => {
    const png = makePng(3200, 800)
    const r = await prepareImageForModel(png, 'image/png', { resize: resizeWithPillow })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.resized).toBe(true)
    expect(r.width).toBe(MAX_IMAGE_EDGE)
    expect(r.height).toBe(400)
    expect([r.originalWidth, r.originalHeight]).toEqual([3200, 800])
  })
})

describe('read_file on images', () => {
  let dir: string
  let prevWorkspaceDir: string | undefined
  const readFile = (): AgentTool => createYoloTools().find(t => t.name === 'read_file')!

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-read-image-'))
    prevWorkspaceDir = process.env.WORKSPACE_DIR
    process.env.WORKSPACE_DIR = dir
  })
  afterEach(() => {
    if (prevWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR
    else process.env.WORKSPACE_DIR = prevWorkspaceDir
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('returns a PNG as a text header plus an image block', async () => {
    const file = path.join(dir, 'render.png')
    const png = makePng(120, 80, [20, 160, 40])
    fs.writeFileSync(file, png)
    const result = await readFile().execute('c1', { path: file }, undefined as never) as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
      details: Record<string, unknown>
    }
    expect(result.content.map(c => c.type)).toEqual(['text', 'image'])
    expect(result.content[0].text).toContain('120x80 px')
    expect(result.content[1].mimeType).toBe('image/png')
    expect(Buffer.from(result.content[1].data!, 'base64').equals(png)).toBe(true)
    expect(result.details).toMatchObject({ image: true, mime: 'image/png', width: 120, height: 80 })
  })

  it('keeps SVG as text', async () => {
    const file = path.join(dir, 'icon.svg')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'
    fs.writeFileSync(file, svg)
    const result = await readFile().execute('c2', { path: file }, undefined as never) as { content: Array<{ type: string; text?: string }> }
    expect(result.content).toEqual([{ type: 'text', text: svg }])
  })

  it('answers a corrupt PNG with the binary metadata text and the reason', async () => {
    const file = path.join(dir, 'broken.png')
    fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
    const result = await readFile().execute('c3', { path: file }, undefined as never) as {
      content: Array<{ type: string; text?: string }>; details: Record<string, unknown>
    }
    expect(result.content).toHaveLength(1)
    expect(result.content[0].text).toContain('binary file')
    expect(result.content[0].text).toContain('Not shown as image')
    expect(result.details).toMatchObject({ binary: true, imageError: 'undecodable' })
  })
})
