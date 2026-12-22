// ─────────────────────────────────────────────────────────────────
// lib/billing/operator-access.ts  (TrustSeal Release 1, 2026-12-22)
// Access to the operator billing endpoints (period recheck, refund review). Three gates, all required:
//   1. OPERATOR_BILLING_ROUTES_ENABLED — a CODE switch, false: the endpoints answer 404 until a reviewed
//      change turns it on. It must stay false in Production until individual operator identity is
//      configured and reviewed (owner action; see docs/trustseal/operator-billing-access.md).
//   2. the shared admin bearer token (requireAdmin, constant-time) — necessary, not sufficient: it does
//      not identify a person.
//   3. an INDIVIDUAL identity: a Firebase ID token (x-trustseal-operator-token), verified by the existing
//      RS256 verifier (lib/auth/verify-token.ts), whose uid is in the operator allowlist variable
//      TRUSTSEAL_BILLING_OPERATOR_UIDS (comma-separated uids; unset / empty ⇒ nobody). The operator
//      identity recorded in audit entries comes from the VERIFIED token, never from a request field.
// Values of the variable are never logged or returned.
// ─────────────────────────────────────────────────────────────────
import { verifyFirebaseIdToken } from '@/lib/auth/verify-token'
import type { VerifiedUser } from '@/lib/auth/verify-token'
import { safeEqual } from '@/lib/security/safe-compare'

/** CODE switch (reviewed change only). Disabled: operator billing endpoints answer 404. */
export const OPERATOR_BILLING_ROUTES_ENABLED: boolean = false
export const OPERATOR_UIDS_ENV = 'TRUSTSEAL_BILLING_OPERATOR_UIDS'
export const OPERATOR_TOKEN_HEADER = 'x-trustseal-operator-token'

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/

/** PURE: the configured operator uids (malformed entries dropped; unset ⇒ empty ⇒ nobody). */
export function operatorAllowlist(env: Record<string, string | undefined> = process.env): string[] {
  return (env[OPERATOR_UIDS_ENV] ?? '').split(',').map((s) => s.trim()).filter((s) => UID_RE.test(s))
}

export type OperatorAuth = { ok: true; operator: string; uid: string } | { ok: false; status: 403 | 404; error: 'not_found' | 'operator_identity_required' | 'operator_not_authorized' }

/**
 * Authenticate the INDIVIDUAL operator of a request that already passed requireAdmin. `enabled`
 * defaults to the code switch; tests inject the verifier and env. Never throws.
 */
export async function authenticateOperator(
  req: Request,
  deps: { enabled?: boolean; verify?: (token: string) => Promise<VerifiedUser | null>; env?: Record<string, string | undefined> } = {},
): Promise<OperatorAuth> {
  if (!(deps.enabled ?? OPERATOR_BILLING_ROUTES_ENABLED)) return { ok: false, status: 404, error: 'not_found' }
  const token = (req.headers.get(OPERATOR_TOKEN_HEADER) || '').trim()
  if (!token || token.length > 4096) return { ok: false, status: 403, error: 'operator_identity_required' }
  let user: VerifiedUser | null = null
  try { user = await (deps.verify ?? verifyFirebaseIdToken)(token) } catch { user = null }
  if (!user || !UID_RE.test(user.uid)) return { ok: false, status: 403, error: 'operator_identity_required' }
  const allowed = operatorAllowlist(deps.env ?? process.env)
  // constant-time membership (every entry compared)
  let hit = false
  for (const a of allowed) hit = safeEqual(user.uid, a) || hit
  if (!hit) return { ok: false, status: 403, error: 'operator_not_authorized' }
  return { ok: true, uid: user.uid, operator: `fb-${user.uid}`.slice(0, 64) }
}
