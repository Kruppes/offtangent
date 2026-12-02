/**
 * email-attachment-token.ts — short lived link tokens for the attachments of
 * a held mail (M6).
 *
 * The attachment preview is loaded through `<object data>`, `<img src>` and
 * `<a href>`, none of which can send an Authorization header. Putting the
 * access JWT into that URL (`?token=`) leaks the whole session into browser
 * history, server logs and — through the Referer header or the PDF viewer —
 * into whatever the document links to.
 *
 * A link token is therefore NOT the session: it is a capability for exactly
 * one attachment of one send-log entry, for five minutes. The attachment is
 * named by its index AND a fingerprint of its frozen copy (frozenPath +
 * sha256): an edit that removes an earlier attachment shifts the indices, and
 * a link issued for the old position must not open whatever moved into it. Nothing is
 * stored: the HMAC is the state, revocation is the expiry. Same scheme as
 * artifact-token.ts, with its own domain separated key so neither token can
 * ever verify as the other or as an access JWT.
 */
import crypto from 'node:crypto'

const KIND = 'mail-att'
const VERSION = 'v2'
/** Long enough to open the preview, short enough to be worthless when leaked. */
export const EMAIL_ATTACHMENT_TOKEN_TTL_SECONDS = 300

export interface EmailAttachmentTokenClaims {
  kind: typeof KIND
  id: string
  index: number
  fingerprint: string
  exp: number
}

/** Stable identity of one frozen copy: its batch path and content hash. */
export function emailAttachmentFingerprint(attachment: { frozenPath?: string; sha256?: string }): string {
  if (!attachment.frozenPath || !attachment.sha256) throw new Error('Attachment is not frozen')
  return crypto.createHash('sha256')
    .update(`${attachment.frozenPath}\0${attachment.sha256}`)
    .digest('base64url')
    .slice(0, 22)
}

const FINGERPRINT_PATTERN = /^[A-Za-z0-9_-]{22}$/

function secret(): Buffer {
  const base = process.env.EMAIL_ATTACHMENT_TOKEN_SECRET
    ?? process.env.JWT_SECRET
    ?? 'axiom-dev-secret-change-me'
  return crypto.createHmac('sha256', base).update('offtangent:email-attachment-link:v1').digest()
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url')
}

const ID_PATTERN = /^[0-9a-fA-F-]{36}$/

export function mintEmailAttachmentToken(
  id: string,
  index: number,
  fingerprint: string,
  ttlSeconds = EMAIL_ATTACHMENT_TOKEN_TTL_SECONDS,
): { token: string; expiresAt: string } {
  if (!ID_PATTERN.test(id)) throw new Error('Invalid send log id')
  if (!Number.isInteger(index) || index < 0 || index > 999) throw new Error('Invalid attachment index')
  if (!FINGERPRINT_PATTERN.test(fingerprint)) throw new Error('Invalid attachment fingerprint')
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const payload = `${KIND}.${VERSION}.${id}.${index}.${fingerprint}.${exp}`
  return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(exp * 1000).toISOString() }
}

/**
 * Verifies a link token for exactly this entry, index and frozen copy. Any
 * other entry, index or attachment (an edit shifted the list), a tampered or
 * expired token, or a non-string yields null.
 */
export function verifyEmailAttachmentToken(
  token: unknown,
  id: string,
  index: number,
  fingerprint: string,
): EmailAttachmentTokenClaims | null {
  if (typeof token !== 'string' || token.length > 512) return null
  const parts = token.split('.')
  if (parts.length !== 7) return null
  const [kind, version, tokenId, rawIndex, tokenFingerprint, rawExp, signature] = parts
  if (kind !== KIND || version !== VERSION) return null
  if (!ID_PATTERN.test(tokenId)) return null
  if (!FINGERPRINT_PATTERN.test(tokenFingerprint)) return null
  if (!/^\d{1,3}$/.test(rawIndex) || !/^\d{1,15}$/.test(rawExp)) return null

  const expected = sign(`${kind}.${version}.${tokenId}.${rawIndex}.${tokenFingerprint}.${rawExp}`)
  const given = Buffer.from(signature)
  const want = Buffer.from(expected)
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null

  const exp = Number(rawExp)
  if (exp * 1000 <= Date.now()) return null
  if (tokenId !== id || Number(rawIndex) !== index) return null
  if (tokenFingerprint !== fingerprint) return null

  return { kind: KIND, id: tokenId, index: Number(rawIndex), fingerprint: tokenFingerprint, exp }
}
