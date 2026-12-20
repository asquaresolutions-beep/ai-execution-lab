// TrustSeal billing — webhook PRICE GUARD (trustseal-completion-2026-12-19).
// Runtime coverage of lib/billing/plans.ts priceCheckedResolver and of the REAL production
// writer (processSubscriptionEvent) with that resolver, against the shared fake store.
// Plus a static check that the webhook route wires the guard in. No network, no Razorpay.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-price-guard.mjs
import fs from 'node:fs'
import { parseRazorpayEvent } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, createPendingSubscription } from '../lib/billing/writer.ts'
import { planIdentityForRazorpayPlanId, priceCheckedResolver } from '../lib/billing/plans.ts'
import { deriveEntitlement, SUBSCRIPTIONS } from '../lib/billing/model.ts'
import { makeFakeStore } from './lib/billing-test-store.mjs'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_biz_m' }
const BASE = (id) => planIdentityForRazorpayPlanId(id, ENV)
const FAST_RETRY = { sleep: () => new Promise((r) => setImmediate(r)), random: () => 0.5 }
const T = 1_750_000_000, DAY = 86400

// ── pure resolver ─────────────────────────────────────────────────
{
  const r = (type, amount, currency = 'INR') => priceCheckedResolver({ type, amount, currency }, BASE)
  ok('activation at the exact Pro monthly price (₹499) resolves Pro', r('subscription.activated', 49900)('plan_pro_m')?.tier === 'pro')
  ok('activation at a lower amount → no identity', r('subscription.activated', 100)('plan_pro_m') === null)
  ok('activation above the price → no identity', r('subscription.activated', 50000)('plan_pro_m') === null)
  ok('activation in USD → no identity', r('subscription.activated', 49900, 'USD')('plan_pro_m') === null)
  ok('charge at the full price resolves', r('subscription.charged', 49900)('plan_pro_m')?.tier === 'pro')
  ok('charge at a prorated amount (Pro → Business now) resolves Business', r('subscription.charged', 120000)('plan_biz_m')?.tier === 'business')
  ok('charge above the plan price → no identity', r('subscription.charged', 199901)('plan_biz_m') === null)
  ok('charge of 0 or a fraction → no identity', r('subscription.charged', 0)('plan_pro_m') === null && r('subscription.charged', 499.5)('plan_pro_m') === null)
  ok('no payment in the event (updated / cancelled) → resolved as before', priceCheckedResolver({ type: 'subscription.updated', amount: null, currency: null }, BASE)('plan_pro_y')?.interval === 'yearly')
  ok('unknown plan id stays unknown', r('subscription.activated', 49900)('plan_other') === null)
  ok('yearly price checked against the yearly option (₹4,990)', r('subscription.activated', 499000)('plan_pro_y')?.interval === 'yearly' && r('subscription.activated', 49900)('plan_pro_y') === null)
}

// ── through the production writer ─────────────────────────────────
const evt = (event, eventId, { sub = 'sub_1', plan = 'plan_pro_m', uid = 'user_P', at = T, amount, currency = 'INR' } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: {
    subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, paid_count: 1, notes: { uid } } },
    ...(amount != null ? { payment: { entity: { id: `pay_${eventId}`, amount, currency, status: 'captured' } } } : {}),
  },
}, eventId)
const ingest = (s, e) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: priceCheckedResolver(e, BASE), retry: FAST_RETRY })
const doc = async (s, uid = 'user_P') => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
{
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: 'user_P', interval: 'monthly', razorpaySubscriptionId: 'sub_1', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  const res = await ingest(s, evt('subscription.activated', 'e1', { amount: 49900 }))
  const d = await doc(s)
  ok('writer: correct first payment → Pro active', res.applied === true && d.plan === 'pro' && deriveEntitlement(d, (T + 1) * 1000).active === true)
}
{
  const s = makeFakeStore()
  const res = await ingest(s, evt('subscription.activated', 'e2', { sub: 'sub_X', uid: 'user_Q', amount: 100 }))
  const d = await doc(s, 'user_Q')
  // CHANGED 2026-12-20 (CodeRabbit PR136 #12): plan identity no longer depends on payment validity, so a
  // contradictory first payment is no longer represented as an unmapped 'free' plan. It is REFUSED and
  // durably HELD instead (stricter: no paid state, no paid period, paymentHold, payment_mismatch review).
  ok('writer: underpaid first payment → held (paymentHold), no paid state or period, payment_mismatch review pending', d?.paymentHold?.subscriptionId === 'sub_X' && d.status === 'created' && d.currentEnd == null && res.paymentMismatch === true && !res.unmappedPlan && JSON.stringify(res.pendingReviews) === '["payment_mismatch"]')
  ok('writer: underpaid first payment never entitles a paid tier', deriveEntitlement(d, (T + 1) * 1000).plan === 'free')
}
{
  const s = makeFakeStore()
  const res = await ingest(s, evt('subscription.activated', 'e3', { sub: 'sub_Y', uid: 'user_U', amount: 49900, currency: 'USD' }))
  const d = await doc(s, 'user_U')
  // CHANGED 2026-12-20 (CodeRabbit PR136 #12): held instead of 'free'/unmapped (see above); still no paid tier.
  ok('writer: non-INR first payment → held, no paid state or period, never entitled', d?.paymentHold?.subscriptionId === 'sub_Y' && d.status === 'created' && d.currentEnd == null && deriveEntitlement(d, (T + 1) * 1000).plan === 'free')
  ok('writer: non-INR payment is surfaced for review (payment_mismatch)', res.paymentMismatch === true && !res.unmappedPlan && JSON.stringify(res.pendingReviews) === '["payment_mismatch"]')
}

// ── route wiring (static; `next build` is the integration proof) ──
{
  const route = fs.readFileSync(new URL('../app/api/trustseal/webhooks/razorpay/route.ts', import.meta.url), 'utf8')
  ok('route: imports priceCheckedResolver', /import \{ priceCheckedResolver \} from '@\/lib\/billing\/plans'/.test(route))
  // CHANGED 2026-12-19 (first-payment evidence): the call now also passes the first-payment verifier;
  // the price guard and provider confirmation are still required verbatim, and so is the verifier.
  ok('route: passes the guard to processSubscriptionEvent', /processSubscriptionEvent\(store, event, digest, \{ confirm: fetchSubscriptionSnapshot, resolvePlan: priceCheckedResolver\(event\), verifyFirstPayment: verifyFirstPaymentWithRazorpay \}\)/.test(route))
  ok('route: signature still verified before parsing', route.indexOf('verifyRazorpaySignature(rawBody') < route.indexOf('JSON.parse(rawBody)'))
}

console.log(`\nbilling price guard: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
