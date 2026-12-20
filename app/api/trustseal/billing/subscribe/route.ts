// ─────────────────────────────────────────────────────────────────
// POST /api/trustseal/billing/subscribe  (asq-trustseal-billing-b3)
// Server-authoritative subscription creation. Authenticated (Firebase Bearer).
// Creates a Razorpay subscription with notes.uid stamped, stores a 'created'
// reference, and returns the hosted-checkout short_url. Does NOT grant Pro — the
// activation webhook (B2.2) does that. Works in live OR test mode (any configured
// Razorpay key); refuses only when billing is unconfigured.
// No entitlement enforcement here (B4); no invoicing (B5).
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { PAID_BILLING_PAUSED, BILLING_PAUSED_ERROR } from '@/lib/billing/pause'
import { requireUser } from '@/lib/trustseal/account'
import { billingRateLimited } from '@/lib/billing/route-limit'
import { getStore } from '@/lib/store/adapter'
import { getEntitlement } from '@/lib/billing/entitlement'
import { createPendingSubscription } from '@/lib/billing/writer'
import { createSubscription, fetchSubscriptionSnapshot, findSubscriptionByOperation, cancelSubscription, verifyFirstPaymentWithRazorpay } from '@/lib/billing/razorpay'
import { planOption, isRazorpayConfigured } from '@/lib/billing/plans'
import { isPaidTier } from '@/lib/billing/webhook'
import { runCheckout } from '@/lib/billing/checkout'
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
  const limited = await billingRateLimited(user.uid, 'subscribe')
  if (limited) return limited

  // Require a configured Razorpay key (test OR live); refuse only when unconfigured.
  if (!isRazorpayConfigured(process.env.RAZORPAY_KEY_ID)) {
    return NextResponse.json({ error: 'billing_not_configured' }, { status: 503 })
  }

  let interval = ''
  let plan: 'pro' | 'business' | null = null
  try {
    const body = (await req.json()) as { interval?: string; plan?: string }
    interval = String(body?.interval ?? '')
    // The tier must be requested EXPLICITLY (the dashboard always sends it).
    if (body?.plan === 'business' || body?.plan === 'pro') plan = body.plan
  } catch { /* empty */ }
  // Explicit tier validation BEFORE any Razorpay side effect: a missing or invalid
  // plan is rejected — never silently substituted with Pro.
  if (!isPaidTier(plan)) return NextResponse.json({ error: 'invalid_plan' }, { status: 400 })
  const opt = planOption(interval, plan)
  if (!opt) return NextResponse.json({ error: 'invalid_plan' }, { status: 400 })

  // The Razorpay plan id for this tier+interval must be configured (e.g.
  // RAZORPAY_PLAN_BUSINESS_MONTHLY). Until the Business SKU is set, business
  // checkout returns plan_not_configured and the UI falls back to contact-sales.
  const planId = process.env[opt.envVar]
  if (!planId) return NextResponse.json({ error: 'plan_not_configured', plan, interval }, { status: 503 })

  // Server-authoritative fast path: a currently-entitled account cannot double-subscribe.
  // (Re-checked by runCheckout with a read that surfaces store failures, and again inside
  // the conditional write.)
  const ent = await getEntitlement(user.uid)
  if (ent.active) return NextResponse.json({ error: 'already_subscribed' }, { status: 409 })

  // CodeRabbit 8cd2e60 I3/I4/M12: resolve an open reactivation against Razorpay, reuse an
  // existing valid checkout, retire a previous unpaid one AT RAZORPAY (verified) and let ONE
  // conditional write pick the winner — lib/billing/checkout.ts. The Razorpay create and the
  // pending write below are bound to the signed-in account.
  const store = getStore()
  let result: Awaited<ReturnType<typeof runCheckout>>
  try {
    result = await runCheckout(store, { uid: user.uid, planId, tier: opt.tier, interval: opt.interval }, {
      createSubscription: ({ expireBySec }) => createSubscription({ planId, uid: user.uid, totalCount: opt.totalCount, expireBySec }),
      persistPending: ({ id, customerId, expectPrevious }) => createPendingSubscription(store, {
        uid: user.uid,
        interval: opt.interval,
        razorpaySubscriptionId: id,
        razorpayPlanId: planId,
        razorpayCustomerId: customerId,
        plan: opt.tier, // 'pro' | 'business' — preserved through all webhook transitions
      }, Date.now(), {}, { expectPrevious }),
      fetchSnapshot: fetchSubscriptionSnapshot,
      cancelSubscription,
      findByOperation: findSubscriptionByOperation,
      now: () => Date.now(),
      // CodeRabbit R4-3: review warnings of replayed deferred events are stored durably (then marked)
      report: storeReviewWarning,
      // first-payment evidence: a replacement is adopted only on a provider-verified first payment
      verifyFirstPayment: verifyFirstPaymentWithRazorpay,
    })
  } catch (err) {
    const review = (err as { review?: string })?.review
    await reportError('billing.subscribe', err, { severity: 'error', meta: { uid: user.uid, ...(review ? { review } : {}) } })
    return NextResponse.json({ error: 'checkout_failed', retryable: true }, { status: 500 })
  }
  if (result.review) {
    await reportError('billing.subscribe.review', new Error(result.review), { severity: 'warning', meta: { uid: user.uid, status: result.status } })
  }
  const body = result.body.shortUrl ? { ...result.body, keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID ?? null } : result.body
  return NextResponse.json(body, { status: result.status, headers: { 'cache-control': 'private, no-store' } })
}
