/**
 * Shared "is this endpoint on the local network" test, used by the lean
 * worker profile (privacy gate) and by the transport retry budget.
 *
 * Local = the hostname is loopback (`localhost`, 127.0.0.0/8, `::1`), an
 * RFC 1918 private IPv4 address (10/8, 172.16/12, 192.168/16), an mDNS
 * `*.local` name or `host.docker.internal`. Everything else (public hosts,
 * unparsable or empty URLs) is NOT local — fail closed.
 */
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+\.local|host\.docker\.internal)$/i

export function isLocalUrl(raw: string | null | undefined): boolean {
  const url = (raw ?? '').trim()
  if (!url) return false
  try {
    return LOCAL_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}
