// ─────────────────────────────────────────────────────────────────
// lib/cron-auth.ts
// Authenticates Vercel cron invocations. Vercel sends
//   Authorization: Bearer <CRON_SECRET>
// on scheduled requests. We also accept the same secret for manual
// triggering. Rejects everything else.
// ─────────────────────────────────────────────────────────────────

import { env } from '@/lib/env'
import { safeEqual, bearerToken } from '@/lib/security/safe-compare'

export function isAuthorizedCron(req: Request): boolean {
  if (!env.cronSecret) return false
  // 2026-12-22: constant-time comparison. (The former `x-vercel-cron` branch required the same token
  // and so granted nothing extra; the header alone never authorises.)
  return safeEqual(bearerToken(req), env.cronSecret)
}
