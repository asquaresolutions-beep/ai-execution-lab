// ─────────────────────────────────────────────────────────────────
// lib/admin-auth.ts
// Minimal admin guard for write/admin API routes. Checks a bearer token
// against ADMIN_API_TOKEN. Returns the admin id when authorised, else null.
// Swap for Firebase Auth custom claims when wiring to real accounts.
// 2026-12-22: constant-time comparison (lib/security/safe-compare.ts); behaviour otherwise unchanged
// (same header, same token, same { ok, adminId } result). This is a SHARED credential: it does not
// identify an individual — routes that need one add their own check (lib/billing/operator-access.ts).
// ─────────────────────────────────────────────────────────────────
import { safeEqual, bearerToken } from '@/lib/security/safe-compare'

const ADMIN_TOKEN = process.env.ADMIN_API_TOKEN || ''

export function requireAdmin(req: Request): { ok: true; adminId: string } | { ok: false } {
  if (!ADMIN_TOKEN) return { ok: false }
  const token = bearerToken(req)
  if (token && safeEqual(token, ADMIN_TOKEN)) return { ok: true, adminId: 'admin' }
  return { ok: false }
}

// Trusted client IP behind Vercel's edge proxy.
// Vercel OVERWRITES `x-real-ip` with the real TCP peer and APPENDS the real
// client IP as the LAST `x-forwarded-for` hop. A client-supplied X-Forwarded-For
// lands to the LEFT, so we must NEVER read `x-forwarded-for[0]` — that is
// attacker-controllable and was the source of the rate-limit/credit bypass (C1).
// NOTE: correct because this app runs behind Vercel. If self-hosted behind a
// different proxy, set the trusted hop index for that proxy.
export function clientIp(req: Request): string {
  const realIp = req.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp
  const vff = req.headers.get('x-vercel-forwarded-for')
  if (vff) return vff.split(',').pop()!.trim()
  const xff = req.headers.get('x-forwarded-for')
  if (xff) return xff.split(',').pop()!.trim() // LAST hop = appended by the trusted proxy
  return 'unknown'
}
