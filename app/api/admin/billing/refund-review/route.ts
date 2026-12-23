// ─────────────────────────────────────────────────────────────────
// POST /api/admin/billing/refund-review   (ADMIN — TrustSeal Release 1, 2026-12-22)
// Operator resolution of an OPEN refund review (lib/billing/refunds.ts resolveRefundReview):
// { uid, paymentId, resolution: 'keep_access' | 'revoke_period', reason }. revoke_period is accepted only
// where the automatic rule itself would revoke (full refund of the latest renewal with a recorded restore
// point); anything else needs a deliberate manual correction. One conditional commit; audited.
// DISABLED: OPERATOR_BILLING_ROUTES_ENABLED = false → 404. When enabled: shared admin token (requireAdmin,
// constant-time) AND an individual operator identity (verified Firebase ID token in the allowlist).
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { requireAdmin, clientIp } from '@/lib/admin-auth'
import { getStore } from '@/lib/store/adapter'
import { resolveRefundReview } from '@/lib/billing/refunds'
import { OPERATOR_BILLING_ROUTES_ENABLED, authenticateOperator } from '@/lib/billing/operator-access'
import { rateLimit } from '@/lib/trustseal/rate-limit'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'cache-control': 'private, no-store' }

export async function POST(req: Request) {
  const auth = requireAdmin(req)
  if (!auth.ok) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!OPERATOR_BILLING_ROUTES_ENABLED) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE })
  const burst = rateLimit(`billing-operator:${clientIp(req)}`, 10, 60_000) // per instance only
  if (!burst.ok) return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: NO_STORE })
  const op = await authenticateOperator(req)
  if (!op.ok) return NextResponse.json({ error: op.error }, { status: op.status, headers: NO_STORE })
  let body: Record<string, unknown>
  try {
    const j = await req.json()
    if (!j || typeof j !== 'object' || Array.isArray(j)) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE })
    body = j as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE })
  }
  try {
    const resolution = body.resolution === 'keep_access' || body.resolution === 'revoke_period' ? body.resolution : null
    if (!resolution) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE })
    const r = await resolveRefundReview(getStore(), { uid: String(body.uid ?? ''), paymentId: String(body.paymentId ?? ''), resolution, operator: op.operator, reason: String(body.reason ?? '') })
    if (r.status === 'refused') return NextResponse.json({ ok: false, ...r }, { status: r.refusal === 'invalid_request' ? 400 : 409, headers: NO_STORE })
    return NextResponse.json({ ok: true, ...r }, { headers: NO_STORE })
  } catch (err) {
    await reportError('admin.billing.refund_review', err, { severity: 'error' })
    return NextResponse.json({ error: 'refund_review_failed' }, { status: 500, headers: NO_STORE })
  }
}
