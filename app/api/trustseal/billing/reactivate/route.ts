// ─────────────────────────────────────────────────────────────────
// POST /api/trustseal/billing/reactivate  (asq-trustseal-billing-cancel-fix, billing-safety CR-2)
// Reactivate a subscription that is scheduled to cancel at cycle end. Razorpay has
// NO "un-cancel" API for a cycle-end cancellation, so reactivation = start a fresh
// subscription (same tier + interval) via the normal hosted checkout. Server-
// authoritative, works in live OR test mode. Allowed ONLY when the current
// subscription is cancel-scheduled.
//
// CR-2: the logic lives in lib/billing/reactivation.ts (runReactivation): an explicit
// replacement intent is persisted BEFORE the Razorpay subscription is created and its
// operation id is stamped into notes.op; an existing intent is always resolved first,
// so repeated / concurrent requests or a lost create response never produce a second
// subscription. Only that expected subscription can later be adopted.
//
// Non-destructive: the current entitlement stays as it is until the replacement is
// adopted; the old cycle-end-cancelling subscription will not renew (no double charge).
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { PAID_BILLING_PAUSED, BILLING_PAUSED_ERROR } from '@/lib/billing/pause'
import { requireUser } from '@/lib/trustseal/account'
import { billingRateLimited } from '@/lib/billing/route-limit'
import { getStore } from '@/lib/store/adapter'
import { createSubscription, fetchSubscriptionSnapshot, findSubscriptionByOperation, cancelSubscription, verifyFirstPaymentWithRazorpay } from '@/lib/billing/razorpay'
import { isRazorpayConfigured } from '@/lib/billing/plans'
import { runReactivation } from '@/lib/billing/reactivation'
import { reportError } from '@/lib/observability/errors'
import { storeReviewWarning } from '@/lib/billing/review-warnings'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  const user = await requireUser(req)
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  // Paid checkout pause (lib/billing/pause.ts): refuse before any store read,
  // Razorpay call or subscription write.
  if (PAID_BILLING_PAUSED) {
    return NextResponse.json({ error: BILLING_PAUSED_ERROR }, { status: 503, headers: { 'cache-control': 'private, no-store' } })
  }
  const limited = await billingRateLimited(user.uid, 'reactivate')
  if (limited) return limited
  if (!isRazorpayConfigured(process.env.RAZORPAY_KEY_ID)) {
    return NextResponse.json({ error: 'billing_not_configured' }, { status: 503 })
  }

  const result = await runReactivation(getStore(), user.uid, {
    createSubscription,
    fetchSnapshot: fetchSubscriptionSnapshot,
    findByOperation: findSubscriptionByOperation,
    // used only to retire a replacement verified unpaid + unauthenticated (lib/billing/retirement.ts)
    cancelSubscription,
    newOperationId: () => randomUUID(),
    now: () => Date.now(),
    // CodeRabbit R4-3: review warnings of replayed deferred events are stored durably (then marked)
    report: storeReviewWarning,
    // first-payment evidence: a replacement is adopted only on a provider-verified first payment
    verifyFirstPayment: verifyFirstPaymentWithRazorpay,
  })
  // CodeRabbit R3-3 / R3-4: e.g. a deferred-event replay that could not complete after a
  // successful attach / adoption (the success stands; rows stay deferred for the daily reconcile)
  if (result.review) {
    await reportError('billing.reactivate.review', new Error(result.review), { severity: 'warning', meta: { uid: user.uid, status: result.status } })
  }
  const body = result.body.shortUrl ? { ...result.body, keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID ?? null } : result.body
  return NextResponse.json(body, { status: result.status, headers: { 'cache-control': 'private, no-store' } })
}
