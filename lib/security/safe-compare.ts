// ─────────────────────────────────────────────────────────────────
// lib/security/safe-compare.ts  (2026-12-22, TrustSeal Release 1 admin-security review)
// Constant-time comparison of a presented credential with the expected secret. Both values are hashed
// (SHA-256) first so the comparison runs over equal-length buffers: neither the content nor the length
// of the secret leaks through timing. An empty expected or presented value never matches.
// ─────────────────────────────────────────────────────────────────
import { createHash, timingSafeEqual } from 'node:crypto'

export function safeEqual(presented: unknown, expected: unknown): boolean {
  if (typeof presented !== 'string' || typeof expected !== 'string' || !presented || !expected) return false
  const a = createHash('sha256').update(presented, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

/** The bearer token of an Authorization header ('' when absent). */
export function bearerToken(req: Request): string {
  const header = req.headers.get('authorization') || ''
  return header.replace(/^Bearer\s+/i, '').trim()
}
