/**
 * Raster images as model input (read_file vision fix, 2026-11-30).
 *
 * `read_file` used to answer every binary file with a metadata line, so a
 * vision-capable model never saw a PNG the agent had just rendered. This
 * module turns an image file into a pi-ai `ImageContent` block:
 *
 * - format by magic bytes only (png, jpeg, gif, webp); SVG stays text
 * - dimensions parsed from the header (no decoder needed for the common case)
 * - downscale to MAX_IMAGE_EDGE px / MAX_IMAGE_BYTES via python3 + Pillow
 *   (baked into the image, see Dockerfile). Without Pillow an image that is
 *   already within the limits passes unchanged; a larger one is refused with
 *   a clear text instead of a provider error.
 *
 * Limits: Anthropic accepts at most 5 MB base64 per image and scales anything
 * above ~1568 px anyway; OpenAI/Google accept more. 1600 px and 3.75 MB raw
 * (= 5 MB base64) stay inside every provider limit we use.
 */
import { spawn } from 'node:child_process'

export type ModelImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

export const MAX_IMAGE_EDGE = 1600
/** Raw bytes; base64 grows by 4/3, so this stays under Anthropic's 5 MB. */
export const MAX_IMAGE_BYTES = 3_750_000
/** Source files above this are not even decoded. */
export const MAX_IMAGE_SOURCE_BYTES = 40 * 1024 * 1024
/** Decompression-bomb guard: refuse headers claiming more pixels than this. */
const MAX_SOURCE_PIXELS = 100_000_000

export function sniffImageMime(buf: Uint8Array): ModelImageMime | null {
  const b = buf
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

export interface ImageSize { width: number; height: number }

/** Width/height from the file header, null when the header is unreadable. */
export function readImageSize(buf: Buffer, mime: ModelImageMime): ImageSize | null {
  try {
    if (mime === 'image/png') {
      if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null
      return valid(buf.readUInt32BE(16), buf.readUInt32BE(20))
    }
    if (mime === 'image/gif') {
      if (buf.length < 10) return null
      return valid(buf.readUInt16LE(6), buf.readUInt16LE(8))
    }
    if (mime === 'image/webp') {
      if (buf.length < 30) return null
      const chunk = buf.toString('latin1', 12, 16)
      if (chunk === 'VP8 ') {
        if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null
        return valid(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff)
      }
      if (chunk === 'VP8L') {
        if (buf[20] !== 0x2f) return null
        const bits = buf.readUInt32LE(21)
        return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
      }
      if (chunk === 'VP8X') {
        return valid(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3))
      }
      return null
    }
    // JPEG: walk the segments to the first SOFn marker.
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null
      const marker = buf[i + 1]
      if (marker === 0xff) { i += 1; continue }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      const len = buf.readUInt16BE(i + 2)
      if (len < 2) return null
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) return valid(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5))
      i += 2 + len
    }
    return null
  } catch {
    return null
  }
}

function valid(width: number, height: number): ImageSize | null {
  return width > 0 && height > 0 ? { width, height } : null
}

export interface PreparedImage {
  ok: true
  data: string
  mimeType: ModelImageMime
  width: number
  height: number
  originalWidth: number
  originalHeight: number
  originalBytes: number
  bytes: number
  resized: boolean
}

export interface ImageRejection {
  ok: false
  reason: 'undecodable' | 'too-large' | 'resize-unavailable' | 'resize-failed' | 'cancelled'
  message: string
}

export type ResizeFn = (buf: Buffer, maxEdge: number, maxBytes: number, signal?: AbortSignal) => Promise<{ data: Buffer; mime: ModelImageMime } | null>
/** Full decode check: true = decodable, false = corrupt, null = no decoder available. */
export type ValidateFn = (buf: Buffer, signal?: AbortSignal) => Promise<boolean | null>

/**
 * Prepare an image file for the model. Never throws: a broken or oversized
 * image comes back as a rejection whose message the tool returns as text.
 * The whole image is decoded once (Pillow): a header that looks fine on a
 * truncated or corrupt file must not reach a provider (review finding 5).
 */
export async function prepareImageForModel(
  buf: Buffer,
  mime: ModelImageMime,
  options: { maxEdge?: number; maxBytes?: number; resize?: ResizeFn; validate?: ValidateFn; signal?: AbortSignal } = {},
): Promise<PreparedImage | ImageRejection> {
  const maxEdge = options.maxEdge ?? MAX_IMAGE_EDGE
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES
  const resize = options.resize ?? resizeWithPillow
  const validate = options.validate ?? validateWithPillow
  if (buf.length > MAX_IMAGE_SOURCE_BYTES) {
    return { ok: false, reason: 'too-large', message: `image file too large to load (${buf.length} bytes, limit ${MAX_IMAGE_SOURCE_BYTES})` }
  }
  const size = readImageSize(buf, mime)
  if (!size) return { ok: false, reason: 'undecodable', message: 'header not decodable (corrupt or truncated?)' }
  if (size.width * size.height > MAX_SOURCE_PIXELS) {
    return { ok: false, reason: 'too-large', message: `image too large to decode (${size.width}x${size.height} px)` }
  }
  if (options.signal?.aborted) return { ok: false, reason: 'cancelled', message: 'image read cancelled' }
  const fits = Math.max(size.width, size.height) <= maxEdge && buf.length <= maxBytes
  if (fits) {
    let valid: boolean | null
    try {
      valid = await validate(buf, options.signal)
    } catch {
      if (options.signal?.aborted) return { ok: false, reason: 'cancelled', message: 'image read cancelled' }
      valid = false
    }
    // null: no decoder installed; the header check above is all we can do.
    if (valid === false) return { ok: false, reason: 'undecodable', message: 'image data not decodable (corrupt or truncated?)' }
    return {
      ok: true, data: buf.toString('base64'), mimeType: mime,
      width: size.width, height: size.height, originalWidth: size.width, originalHeight: size.height,
      originalBytes: buf.length, bytes: buf.length, resized: false,
    }
  }
  let out: { data: Buffer; mime: ModelImageMime } | null
  try {
    out = await resize(buf, maxEdge, maxBytes, options.signal)
  } catch (err) {
    if (options.signal?.aborted) return { ok: false, reason: 'cancelled', message: 'image read cancelled' }
    return { ok: false, reason: 'resize-failed', message: `image could not be downscaled: ${(err as Error).message.slice(0, 200)}` }
  }
  if (!out) {
    return { ok: false, reason: 'resize-unavailable', message: `image is ${size.width}x${size.height} px / ${buf.length} bytes (limit ${maxEdge} px / ${maxBytes} bytes) and no image scaler (python3 + Pillow) is available` }
  }
  const outMime = sniffImageMime(out.data)
  const outSize = outMime ? readImageSize(out.data, outMime) : null
  if (!outMime || !outSize || out.data.length > maxBytes || Math.max(outSize.width, outSize.height) > maxEdge) {
    return { ok: false, reason: 'resize-failed', message: 'image downscale produced no usable result' }
  }
  return {
    ok: true, data: out.data.toString('base64'), mimeType: outMime,
    width: outSize.width, height: outSize.height, originalWidth: size.width, originalHeight: size.height,
    originalBytes: buf.length, bytes: out.data.length, resized: true,
  }
}

// Pillow script: reads the image from stdin. Mode "verify": full decode,
// no output. Mode "resize": writes PNG (or JPEG when the PNG is still above
// the byte limit) to stdout. Exit 3 = Pillow missing.
const PILLOW_SCRIPT = `
import sys, io
try:
    from PIL import Image
except ImportError:
    sys.exit(3)
Image.MAX_IMAGE_PIXELS = 100_000_000
mode, edge, limit = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
im = Image.open(io.BytesIO(sys.stdin.buffer.read()))
im.seek(0)
im.load()
if mode == 'verify':
    sys.exit(0)
im.thumbnail((edge, edge))
has_alpha = im.mode in ('RGBA', 'LA', 'PA') or (im.mode == 'P' and 'transparency' in im.info)
im = im.convert('RGBA' if has_alpha else 'RGB')
b = io.BytesIO(); im.save(b, 'PNG', optimize=True)
if b.tell() > limit:
    flat = im.convert('RGB')
    for q in (88, 80, 70, 60, 50):
        b = io.BytesIO(); flat.save(b, 'JPEG', quality=q)
        if b.tell() <= limit: break
sys.stdout.buffer.write(b.getvalue())
`

/**
 * Run the Pillow script. Resolves null when python3/Pillow is missing.
 * Killed on abort (review finding 6) or after 60 s.
 */
function runPillow(buf: Buffer, args: string[], signal?: AbortSignal): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('python3', ['-c', PILLOW_SCRIPT, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      resolve(null)
      return
    }
    const out: Buffer[] = []
    let err = ''
    let aborted = false
    const onAbort = () => { aborted = true; child.kill('SIGKILL') }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    child.stdout!.on('data', (d: Buffer) => out.push(d))
    child.stderr!.on('data', (d: Buffer) => { if (err.length < 2000) err += d.toString() })
    child.on('error', (e: NodeJS.ErrnoException) => { done(); if (e.code === 'ENOENT') resolve(null); else reject(e) })
    child.on('close', (code) => {
      done()
      if (aborted) { reject(new Error('aborted')); return }
      if (code === 3) { resolve(null); return }
      if (code !== 0) { reject(new Error((err.trim().split('\n').pop() || `python3 exited with ${code}`))); return }
      resolve(Buffer.concat(out))
    })
    child.stdin!.on('error', () => { /* child died early; close handler reports */ })
    child.stdin!.end(buf)
  })
}

/** Downscale with python3 + Pillow; null when Pillow is not installed. */
export const resizeWithPillow: ResizeFn = async (buf, maxEdge, maxBytes, signal) => {
  const data = await runPillow(buf, ['resize', String(maxEdge), String(maxBytes)], signal)
  if (data === null) return null
  const mime = sniffImageMime(data)
  if (!mime) throw new Error('scaler returned no image')
  return { data, mime }
}

/** Full decode with python3 + Pillow; null when Pillow is not installed. */
export const validateWithPillow: ValidateFn = async (buf, signal) => {
  try {
    return (await runPillow(buf, ['verify', '0', '0'], signal)) === null ? null : true
  } catch (err) {
    if (signal?.aborted) throw err
    return false
  }
}

/** One-line header that precedes the image block in the tool result. */
export function describePreparedImage(path: string, img: PreparedImage): string {
  const scaled = img.resized
    ? `, downscaled for the model to ${img.width}x${img.height} px (${img.mimeType}, ${img.bytes} bytes)`
    : ''
  return `Image file ${path} (${img.originalWidth}x${img.originalHeight} px, ${img.originalBytes} bytes${scaled}). The image is attached below.`
}
