// ─────────────────────────────────────────────────────────────────
// POST /api/trustseal/billing/cancel  (asq-trustseal-billing-b3)
// Authenticated cancel request (at cycle end). Server-authoritative: this only
// asks Razorpay to cancel; the local subscription state changes when the resulting
// subscription.cancelled webhook is processed (B2.2), and reconcile (B2.3) is the
// backstop. Works in live OR test mode. No local state mutation here.
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { requireUser } from '@/lib/trustseal/account'
import { billingRateLimited } from '@/lib/billing/route-limit'
import { getStore } from '@/lib/store/adapter'
import { getSubscription } from '@/lib/billing/entitlement'
import { setCancelScheduled } from '@/lib/billing/writer'
import { cancelSubscription } from '@/lib/billing/razorpay'
import { isRazorpayConfigured } from '@/lib/billing/plans'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  const user = await requireUser(req)
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const limited = await billingRateLimited(user.uid, 'cancel')
  if (limited) return limited
  if (!isRazorpayConfigured(process.env.RAZORPAY_KEY_ID)) {
    return NextResponse.json({ error: 'billing_not_configured' }, { status: 503 })
  }

  const sub = await getSubscription(user.uid)
  if (!sub?.razorpaySubscriptionId) return NextResponse.json({ error: 'no_subscription' }, { status: 404 })

  const ok = await cancelSubscription(sub.razorpaySubscriptionId, true)
  if (!ok) return NextResponse.json({ error: 'razorpay_error' }, { status: 502 })

  // Persist the scheduled-cancel immediately (Razorpay confirmed it). Status stays
  // 'active' until the cycle-end webhook; the webhook + reconcile keep it in sync.
  // Entitlement is unaffected — Pro continues until currentEnd.
  // CodeRabbit M16: the flag is written only on the subscription Razorpay just confirmed.
  const persisted = await setCancelScheduled(getStore(), user.uid, sub.razorpaySubscriptionId, true)
  if (persisted === 'subscription_changed') {
    await reportError('billing.cancel.review', new Error('cancel confirmed for a subscription that is no longer the current one'), {
      severity: 'warning', meta: { uid: user.uid, subscriptionId: sub.razorpaySubscriptionId },
    })
    return NextResponse.json({ error: 'subscription_changed' }, { status: 409 })
  }

  return NextResponse.json({ ok: true, pending: 'cancel_at_cycle_end' }, { headers: { 'cache-control': 'private, no-store' } })
}
