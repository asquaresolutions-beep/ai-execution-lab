// POST /api/trustseal/billing/upgrade  (asq-trustseal-hardening)
// In-place Pro → Business upgrade — NO cancel/rebuy. Updates the existing Razorpay
// subscription's plan to the Business plan, then persists plan='business' locally
// so entitlement transitions immediately; the subscription.updated webhook
// reconciles (applyTransition preserves the tier). Authenticated; safe-guarded:
//   • requires an ACTIVE paid subscription that is currently 'pro' (not business)
//   • requires the Business plan id to be configured (RAZORPAY_PLAN_BUSINESS_MONTHLY)
import { NextResponse } from 'next/server'
import { PAID_BILLING_PAUSED, BILLING_PAUSED_ERROR } from '@/lib/billing/pause'
import { requireUser } from '@/lib/trustseal/account'
import { billingRateLimited } from '@/lib/billing/route-limit'
import { getStore } from '@/lib/store/adapter'
import { getEntitlement, getSubscription } from '@/lib/billing/entitlement'
import { updateSubscriptionPlan } from '@/lib/billing/razorpay'
import { casMutateSubscription } from '@/lib/billing/writer'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  const user = await requireUser(req)
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  // Paid checkout pause (lib/billing/pause.ts): refuse before any store read,
  // Razorpay call or subscription write.
  if (PAID_BILLING_PAUSED) {
    return NextResponse.json({ error: BILLING_PAUSED_ERROR }, { status: 503, headers: { 'cache-control': 'private, no-store' } })
  }
  const limited = await billingRateLimited(user.uid, 'upgrade')
  if (limited) return limited

  const ent = await getEntitlement(user.uid)
  if (!ent.active || ent.plan !== 'pro') {
    // Only an active Pro account can upgrade in place (free → use /subscribe;
    // already-business → nothing to do).
    return NextResponse.json({ error: 'not_eligible', plan: ent.plan }, { status: 409 })
  }
  const businessPlanId = process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY
  if (!businessPlanId) return NextResponse.json({ error: 'plan_not_configured' }, { status: 503 })

  const sub = await getSubscription(user.uid)
  if (!sub?.razorpaySubscriptionId) return NextResponse.json({ error: 'no_subscription' }, { status: 409 })
  // Owner decision 5 (3 Dec 2026): no in-place upgrade while a reactivation is unresolved or a
  // cancellation is scheduled — no Razorpay call, no entitlement change.
  if (sub.replacementIntent) return NextResponse.json({ error: 'reactivation_pending' }, { status: 409 })
  if (sub.cancelAtCycleEnd) return NextResponse.json({ error: 'cancel_scheduled' }, { status: 409 })

  const ok = await updateSubscriptionPlan(sub.razorpaySubscriptionId, businessPlanId)
  if (!ok) return NextResponse.json({ error: 'razorpay_error' }, { status: 502 })

  // Persist immediately so entitlement reflects Business now; the webhook will
  // reconcile (applyTransition preserves the tier set here; if the webhook lands
  // first, the configured Business plan id resolves to business/monthly anyway).
  // The only Business plan used here is MONTHLY, so the interval is stored with it —
  // a later reactivation then re-buys Business Monthly, not an unconfigured yearly.
  // CR-3: a CONDITIONAL write on the fresh record — applied only if it still refers to
  // the subscription we just changed in Razorpay; otherwise nothing is written and the
  // subscription.updated webhook / reconcile bring the record in line.
  let outcome: 'written' | 'target_changed' | 'pending' = 'pending'
  try {
    const { result } = await casMutateSubscription(getStore(), user.uid, (current) => {
      if (!current || current.razorpaySubscriptionId !== sub.razorpaySubscriptionId) return { next: null, result: 'target_changed' as const }
      return { next: { ...current, plan: 'business', interval: 'monthly', razorpayPlanId: businessPlanId, updatedAt: Date.now() }, result: 'written' as const }
    })
    outcome = result
  } catch { /* retries exhausted / store error: Razorpay already changed the plan — the webhook / reconcile reconcile it */ }

  // CodeRabbit I5: report what actually happened, never "business" when the write did not happen.
  if (outcome === 'target_changed') {
    await reportError('billing.upgrade.review', new Error('plan changed at Razorpay but the account moved to another subscription meanwhile'), {
      severity: 'warning', meta: { uid: user.uid, subscriptionId: sub.razorpaySubscriptionId },
    })
    return NextResponse.json({ error: 'upgrade_target_changed' }, { status: 409 })
  }
  if (outcome === 'pending') return NextResponse.json({ ok: true, plan: 'business', pending: true }, { status: 202, headers: { 'cache-control': 'private, no-store' } })
  return NextResponse.json({ ok: true, plan: 'business' }, { headers: { 'cache-control': 'private, no-store' } })
}
