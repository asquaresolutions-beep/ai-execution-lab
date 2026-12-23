// ─────────────────────────────────────────────────────────────────
// POST /api/admin/billing/period-recheck   (ADMIN — TrustSeal Release 1, 2026-12-22)
// Audited operator re-verification of one account's PENDING renewal / upgrade period claim (usually
// one whose automatic retry budget is spent). Body: { uid, reason, operationId }.
// DISABLED: lib/billing/operator-access.ts OPERATOR_BILLING_ROUTES_ENABLED = false → 404. When enabled
// it requires BOTH the shared admin token (requireAdmin, constant-time) AND an individual operator
// identity (verified Firebase ID token in the operator allowlist); the audited operator identity is the
// verified one — a request field is never trusted as identity. Per-instance burst limit here; the
// durable per-operator, per-account and per-claim bounds are in recheckPeriodPayment.
// The same verification path as the webhook and the daily reconcile (lib/billing/reconcile.ts
// recheckPeriodPayment → gatePeriodPayment → verifyPeriodPaymentWithRazorpay, read-only), committed
// conditionally: it never grants access, extends a period or records a paid period without verified
// evidence, never re-opens a mismatch and never resets attempts. Idempotent per operationId (bound to
// the account and claim). The response carries the outcome and the review detail (internal ids, plan
// id, dates, counts) only — no customer, payment or secret data.
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { requireAdmin, clientIp } from '@/lib/admin-auth'
import { getStore } from '@/lib/store/adapter'
import { recheckPeriodPayment } from '@/lib/billing/reconcile'
import { fetchSubscriptionSnapshot, verifyPeriodPaymentWithRazorpay } from '@/lib/billing/razorpay'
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
    const r = await recheckPeriodPayment(getStore(), fetchSubscriptionSnapshot, {
      uid: String(body.uid ?? ''), operator: op.operator, reason: String(body.reason ?? ''), operationId: String(body.operationId ?? ''),
    }, { verifyPeriodPayment: verifyPeriodPaymentWithRazorpay })
    if (r.status === 'refused' && r.refusal === 'invalid_request') return NextResponse.json({ ok: false, ...r }, { status: 400, headers: NO_STORE })
    if (r.status === 'refused' && r.refusal === 'operation_id_conflict') return NextResponse.json({ ok: false, ...r }, { status: 409, headers: NO_STORE })
    if (r.status === 'refused' && r.refusal === 'rate_limited') return NextResponse.json({ ok: false, ...r }, { status: 429, headers: NO_STORE })
    if (r.status === 'failed') {
      await reportError('admin.billing.period_recheck', new Error('operator recheck did not commit (contention); nothing was changed — retry with the same operationId'), { severity: 'warning', meta: { refusal: r.refusal ?? null } })
      return NextResponse.json({ ok: false, ...r }, { status: 503, headers: NO_STORE })
    }
    return NextResponse.json({ ok: r.status !== 'refused', ...r }, { headers: NO_STORE })
  } catch (err) {
    await reportError('admin.billing.period_recheck', err, { severity: 'error' })
    return NextResponse.json({ error: 'recheck_failed' }, { status: 500, headers: NO_STORE })
  }
}
