// eval/billing-first-payment.test.mjs   (added 2026-12-19, first-payment evidence)
//
// No FIRST paid entitlement without first-payment evidence that the server itself verified with
// Razorpay. The evidence must tie together the subscription id, the account (notes.uid), the plan,
// the catalog amount in INR, a PAID invoice of that subscription and its CAPTURED payment. This
// holds on the webhook path and on the reconcile (cron) path. When evidence is missing or the
// provider cannot be read, the record stays unpaid with a durable pending note, and verification
// is retried a bounded number of times. When evidence contradicts the plan, the subscription is
// HELD (paymentHold), exactly like PAY-1.
//
//   Part 1: evaluateFirstPayment (pure), one provider fact at a time.
//   Part 2: the gate (gateFirstPayment): fail closed, memo, bounded retries, held subscriptions.
//   Part 3: the REAL webhook / cron / subscribe / cancel / reactivate route handlers, with a
//           synthetic Razorpay behind a mocked fetch. It serves subscriptions, and also
//           GET /v1/invoices and GET /v1/payments/:id, so the PRODUCTION verifier
//           (verifyFirstPaymentWithRazorpay) runs for real.
//
// No network, no secrets, synthetic ids/keys only; MemoryStore. The checkout pause is lifted for
// this suite only (shim); the first test asserts the REAL module still pauses.
// Run: node --test --import ./eval/hooks.mjs eval/billing-first-payment.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { providerEvidence } from './shims/first-payment-fixtures.mjs'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const SHIMS = {
  'next/server': pathToFileURL(B + 'eval/shims/next-server-shim.mjs').href,
  '@/lib/trustseal/account': pathToFileURL(B + 'eval/shims/trustseal-account-shim.mjs').href,
  '@/lib/billing/pause': pathToFileURL(B + 'eval/shims/billing-pause-off-shim.mjs').href,
}
registerHooks({ resolve(s, c, n) { return SHIMS[s] ? { url: SHIMS[s], shortCircuit: true } : n(s, c) } })

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|RAZORPAY_|NEXT_PUBLIC_RAZORPAY|CRON_SECRET)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_fp'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret-fp'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_syn_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_syn_biz_m'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_fp_only'
process.env.CRON_SECRET = 'cron_synthetic_fp_only'

const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } = await imp('lib/billing/model.ts')
const FP = await imp('lib/billing/first-payment.ts')
const subscribe = await imp('app/api/trustseal/billing/subscribe/route.ts')
const cancel = await imp('app/api/trustseal/billing/cancel/route.ts')
const reactivate = await imp('app/api/trustseal/billing/reactivate/route.ts')
const webhook = await imp('app/api/trustseal/webhooks/razorpay/route.ts')
const cron = await imp('app/api/cron/billing-reconcile/route.ts')

const DAY = 86400_000
const sec = (ms) => Math.floor(ms / 1000)

// ── Part 1: evaluateFirstPayment (pure) ───────────────────────────────────────────────────────────
const Q = { subscriptionId: 'sub_t', uid: 'u_t', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', expectedAmountPaise: 49900, paymentId: null, invoiceId: null }
const SNAP = { subscriptionId: 'sub_t', status: 'active', uid: 'u_t', planId: 'plan_syn_pro_m', currentStart: 1, currentEnd: 2, cancelAtCycleEnd: false, paidCount: 1 }
const INV = { id: 'inv_1', status: 'paid', subscriptionId: 'sub_t', paymentId: 'pay_1', amountPaid: 49900, currency: 'INR', createdAt: 10, paidAt: 11 }
const PAY = { id: 'pay_1', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_1', amount: 49900, currency: 'INR', amountRefunded: 0 }
const evalFP = ({ q = {}, snap = {}, inv = {}, pay = {}, invoices, payment } = {}) =>
  FP.evaluateFirstPayment({ ...Q, ...q }, snap === null ? null : { ...SNAP, ...snap }, invoices !== undefined ? invoices : [{ ...INV, ...inv }], payment !== undefined ? payment : { ...PAY, ...pay }, 1_000)

test('pure #3: exact plan amount in INR, paid invoice, captured payment → verified with full evidence', () => {
  const r = evalFP()
  assert.equal(r.status, 'verified')
  assert.deepEqual(r.evidence, { subscriptionId: 'sub_t', invoiceId: 'inv_1', paymentId: 'pay_1', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: 1_000 })
})
test('pure #4: underpaid → mismatch amount (invoice amount_paid OR payment amount)', () => {
  assert.deepEqual([evalFP({ inv: { amountPaid: 49899 } }).status, evalFP({ inv: { amountPaid: 49899 } }).reason], ['mismatch', 'amount'])
  assert.equal(evalFP({ pay: { amount: 100 } }).status, 'mismatch')
  assert.equal(evalFP({ inv: { amountPaid: 49901 } }).status, 'mismatch', 'overpaid is not the plan price either')
})
test('pure #5: wrong currency → mismatch currency (invoice or payment); a missing currency is not verified', () => {
  assert.deepEqual([evalFP({ inv: { currency: 'USD' } }).status, evalFP({ inv: { currency: 'USD' } }).reason], ['mismatch', 'currency'])
  assert.equal(evalFP({ pay: { currency: 'USD' } }).status, 'mismatch')
  assert.equal(evalFP({ inv: { currency: null } }).status, 'unavailable')
})
test('pure #6: payment not captured (authorized / captured=false) → unavailable; failed / refunded → mismatch', () => {
  assert.deepEqual([evalFP({ pay: { status: 'authorized', captured: false } }).status, evalFP({ pay: { status: 'authorized', captured: false } }).reason], ['unavailable', 'payment_not_captured'])
  assert.equal(evalFP({ pay: { captured: false } }).status, 'unavailable')
  assert.equal(evalFP({ pay: { status: 'failed', captured: false } }).status, 'mismatch')
  assert.equal(evalFP({ pay: { status: 'refunded' } }).status, 'mismatch')
  assert.equal(evalFP({ pay: { amountRefunded: 100 } }).status, 'mismatch', 'a partially refunded first payment is not full payment')
})
test('pure #7: invoice not paid (issued / partially_paid) → unavailable; void (cancelled / expired / deleted) → mismatch', () => {
  assert.deepEqual([evalFP({ inv: { status: 'issued' } }).status, evalFP({ inv: { status: 'issued' } }).reason], ['unavailable', 'invoice_not_paid'])
  assert.equal(evalFP({ inv: { status: 'partially_paid' } }).status, 'unavailable')
  for (const st of ['cancelled', 'expired', 'deleted']) assert.equal(evalFP({ inv: { status: st } }).status, 'mismatch', st)
})
test('pure #8: no invoice yet (just after activation) → unavailable invoice_missing; an incomplete list is never trusted', () => {
  assert.deepEqual(evalFP({ invoices: [], payment: null }), { status: 'unavailable', reason: 'invoice_missing' })
  assert.equal(evalFP({ invoices: 'incomplete', payment: null }).status, 'unavailable')
})
test('pure #10: provider lookup errors → unavailable (subscription, invoices, payment)', () => {
  assert.equal(evalFP({ snap: null }).status, 'unavailable')
  assert.equal(evalFP({ invoices: null, payment: null }).status, 'unavailable')
  assert.equal(evalFP({ payment: 'error' }).status, 'unavailable')
  assert.equal(evalFP({ payment: 'not_found' }).status, 'unavailable')
})
test('pure #11: subscription id mismatch (snapshot, or an invoice of another subscription) → mismatch', () => {
  assert.deepEqual([evalFP({ snap: { subscriptionId: 'sub_other' } }).status, evalFP({ snap: { subscriptionId: 'sub_other' } }).reason], ['mismatch', 'subscription_id'])
  assert.equal(evalFP({ inv: { subscriptionId: 'sub_other' } }).status, 'mismatch')
  assert.equal(evalFP({ pay: { invoiceId: 'inv_other' } }).status, 'mismatch', 'the payment must belong to that invoice')
  assert.equal(evalFP({ pay: { id: 'pay_other' } }).status, 'mismatch', 'the invoice must name that payment')
})
test('pure #12: account mismatch (notes.uid of another account, or none) → mismatch account', () => {
  assert.deepEqual([evalFP({ snap: { uid: 'u_other' } }).status, evalFP({ snap: { uid: 'u_other' } }).reason], ['mismatch', 'account'])
  assert.equal(evalFP({ snap: { uid: null } }).status, 'mismatch')
})
test('pure #13: plan mismatch (subscription on another plan than the one granted) → mismatch plan', () => {
  assert.deepEqual([evalFP({ snap: { planId: 'plan_syn_biz_m' } }).status, evalFP({ snap: { planId: 'plan_syn_biz_m' } }).reason], ['mismatch', 'plan'])
})
test('pure #2: a webhook payment reference that Razorpay cannot link to the subscription is never trusted', () => {
  assert.equal(evalFP({ q: { paymentId: 'pay_forged' }, payment: 'not_found' }).status, 'unavailable')
  assert.equal(evalFP({ q: { paymentId: 'pay_x' }, pay: { id: 'pay_x', invoiceId: null } }).status, 'unavailable', 'a payment with no invoice')
  assert.equal(evalFP({ q: { paymentId: 'pay_x' }, pay: { id: 'pay_x', invoiceId: 'inv_not_of_this_subscription' } }).status, 'unavailable')
  assert.equal(evalFP({ q: { invoiceId: 'inv_missing' } }).status, 'unavailable')
})

test('review F2 (pure): an invoice must NAME the subscription — a missing subscription_id is never accepted on the filter alone', () => {
  assert.deepEqual(evalFP({ inv: { subscriptionId: null } }), { status: 'unavailable', reason: 'invoice_subscription_unconfirmed' })
  assert.equal(evalFP({ q: { paymentId: 'pay_1' }, inv: { subscriptionId: null } }).status, 'unavailable', 'also when selected through the webhook payment reference')
  assert.equal(evalFP({ q: { invoiceId: 'inv_1' }, inv: { subscriptionId: null } }).status, 'unavailable', 'also when selected through the webhook invoice reference')
  // an unlinked (e.g. another customer's) paid invoice is never chosen as "the earliest paid invoice"
  const foreign = { ...INV, id: 'inv_0', subscriptionId: null, paymentId: 'pay_0', paidAt: 1, createdAt: 1 }
  assert.equal(evalFP({ invoices: [foreign, INV] }).status, 'verified')
  assert.equal(evalFP({ invoices: [foreign, INV] }).evidence.invoiceId, 'inv_1')
  assert.equal(FP.selectFirstPaymentId(Q, [foreign, INV]), 'pay_1')
})

// ── Part 2: the gate ──────────────────────────────────────────────────────────────────────────────
const NOWG = 1_800_000_000_000
const recordFor = (over = {}) => ({ id: 'u_t', accountId: 'u_t', plan: 'pro', interval: 'monthly', status: 'created', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_t', razorpayPlanId: 'plan_syn_pro_m', currentStart: null, currentEnd: null, cancelAtCycleEnd: false, createdAt: NOWG - DAY, updatedAt: NOWG - DAY, lastEventAt: null, ...over })
const nextActive = (over = {}) => recordFor({ status: 'active', currentStart: NOWG - 1000, currentEnd: NOWG + 30 * DAY, ...over })
const verifiedCheck = (q) => ({ status: 'verified', evidence: { subscriptionId: q.subscriptionId, invoiceId: 'inv_1', paymentId: 'pay_1', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, verifiedAt: NOWG } })

test('gate #1: no verifier / verifier throws / malformed answer → no paid entitlement, durable pending note (fail closed)', async () => {
  for (const verify of [undefined, async () => { throw new Error('boom') }, async () => null, async () => ({})]) {
    const g = await FP.gateFirstPayment(recordFor(), nextActive(), { verify, now: NOWG })
    assert.equal(g.outcome, 'pending')
    assert.equal(deriveEntitlement(g.next, NOWG).active, false)
    assert.equal(g.next.firstPaymentPending?.subscriptionId, 'sub_t')
    assert.equal(g.next.currentEnd, null, 'no paid period recorded')
  }
})
test('gate: the verified evidence must name exactly this subscription, plan and price, otherwise no grant', async () => {
  const bad = [
    (q) => ({ ...verifiedCheck(q), evidence: { ...verifiedCheck(q).evidence, subscriptionId: 'sub_other' } }),
    (q) => ({ ...verifiedCheck(q), evidence: { ...verifiedCheck(q).evidence, amount: 100 } }),
    (q) => ({ ...verifiedCheck(q), evidence: { ...verifiedCheck(q).evidence, planId: 'plan_syn_biz_m' } }),
    (q) => ({ ...verifiedCheck(q), evidence: { ...verifiedCheck(q).evidence, currency: 'USD' } }),
  ]
  for (const b of bad) assert.equal(deriveEntitlement((await FP.gateFirstPayment(recordFor(), nextActive(), { verify: async (q) => b(q), now: NOWG })).next, NOWG).active, false)
  const ok = await FP.gateFirstPayment(recordFor(), nextActive(), { verify: async (q) => verifiedCheck(q), now: NOWG })
  assert.equal(ok.outcome, 'verified'); assert.equal(deriveEntitlement(ok.next, NOWG).active, true)
  assert.equal(ok.next.firstPaymentVerified.subscriptionId, 'sub_t')
})
test('gate: a mismatch HOLDS the subscription; a held subscription is refused with NO provider call', async () => {
  const g = await FP.gateFirstPayment(recordFor(), nextActive(), { verify: async () => ({ status: 'mismatch', reason: 'amount', amount: 100, currency: 'INR' }), now: NOWG, eventId: 'evt_x' })
  assert.equal(g.outcome, 'mismatch'); assert.equal(g.next.paymentHold?.subscriptionId, 'sub_t'); assert.equal(deriveEntitlement(g.next, NOWG).active, false)
  let calls = 0
  const again = await FP.gateFirstPayment(g.next, nextActive(), { verify: async (q) => { calls++; return verifiedCheck(q) }, now: NOWG + 1 })
  assert.equal(calls, 0); assert.equal(again.outcome, 'mismatch'); assert.deepEqual(again.next.paymentHold, g.next.paymentHold)
})
test('gate #9 / bounded retries: each provider check is counted; after FIRST_PAYMENT_MAX_ATTEMPTS no more calls; a later success inside the budget grants', async () => {
  let rec = recordFor(); let calls = 0
  const unavailable = async () => { calls++; return { status: 'unavailable', reason: 'invoice_missing' } }
  for (let i = 0; i < FP.FIRST_PAYMENT_MAX_ATTEMPTS + 3; i++) rec = (await FP.gateFirstPayment(rec, nextActive(), { verify: unavailable, now: NOWG + i })).next
  assert.equal(calls, FP.FIRST_PAYMENT_MAX_ATTEMPTS, 'bounded')
  assert.equal(rec.firstPaymentPending.attempts, FP.FIRST_PAYMENT_MAX_ATTEMPTS)
  const ex = await FP.gateFirstPayment(rec, nextActive(), { verify: async (q) => { calls++; return verifiedCheck(q) }, now: NOWG + 99 })
  assert.equal(ex.outcome, 'exhausted'); assert.equal(calls, FP.FIRST_PAYMENT_MAX_ATTEMPTS); assert.equal(deriveEntitlement(ex.next, NOWG + 99).active, false)
  // the time window bounds it too
  const old = recordFor({ firstPaymentPending: { subscriptionId: 'sub_t', reason: 'invoice_missing', attempts: 1, firstAt: NOWG - FP.FIRST_PAYMENT_RETRY_WINDOW_MS - 1, lastAt: NOWG - DAY } })
  assert.equal((await FP.gateFirstPayment(old, nextActive(), { verify: async (q) => verifiedCheck(q), now: NOWG })).outcome, 'exhausted')
  // inside the budget, a later check that finds the evidence grants (and clears the note)
  const later = recordFor({ firstPaymentPending: { subscriptionId: 'sub_t', reason: 'invoice_missing', attempts: 2, firstAt: NOWG - DAY, lastAt: NOWG - 1000 } })
  const g = await FP.gateFirstPayment(later, nextActive(), { verify: async (q) => verifiedCheck(q), now: NOWG })
  assert.equal(g.outcome, 'verified'); assert.equal(g.next.firstPaymentPending, null); assert.equal(deriveEntitlement(g.next, NOWG).active, true)
})
test('review F1 (gate): a paid-tier record with a period is grant-capable whatever its status (cancelled / halted / expired), so it is verified', async () => {
  for (const status of ['cancelled', 'halted', 'expired', 'past_due']) {
    assert.equal(FP.isFirstPaidGrant(recordFor(), nextActive({ status })), true, status)
    const g = await FP.gateFirstPayment(recordFor(), nextActive({ status }), { verify: async () => ({ status: 'unavailable', reason: 'invoice_missing' }), now: NOWG })
    assert.equal(deriveEntitlement(g.next, NOWG).active, false, status)
    assert.equal(g.next.currentEnd, null, `${status}: no paid period on an unverified record`)
  }
  assert.equal(FP.isFirstPaidGrant(recordFor(), nextActive({ status: 'cancelled', currentEnd: null, currentStart: null })), false, 'no period, not a paid state: grants nothing, nothing to verify')
})

test('gate: the memo makes conflict retries reuse one provider check', async () => {
  let calls = 0; const memo = new Map(); const verify = async (q) => { calls++; return verifiedCheck(q) }
  await FP.gateFirstPayment(recordFor(), nextActive(), { verify, now: NOWG, memo })
  await FP.gateFirstPayment(recordFor(), nextActive(), { verify, now: NOWG, memo })
  assert.equal(calls, 1)
})
test('gate: renewals / already-verified / earned paid periods are NOT first grants (no provider call)', async () => {
  let calls = 0; const verify = async (q) => { calls++; return verifiedCheck(q) }
  const paid = recordFor({ status: 'active', currentStart: NOWG - 30 * DAY, currentEnd: NOWG })
  assert.equal((await FP.gateFirstPayment(paid, nextActive({ currentEnd: NOWG + 30 * DAY }), { verify, now: NOWG })).outcome, 'not_first')
  const verified = recordFor({ firstPaymentVerified: { subscriptionId: 'sub_t', invoiceId: 'i', paymentId: 'p', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: 1 } })
  assert.equal((await FP.gateFirstPayment(verified, nextActive(), { verify, now: NOWG })).outcome, 'not_first')
  assert.equal(calls, 0)
})
test('model: deriveEntitlement grants nothing while a first payment of the stored subscription is pending', () => {
  const r = nextActive()
  assert.equal(deriveEntitlement(r, NOWG).active, true)
  assert.equal(deriveEntitlement({ ...r, firstPaymentPending: { subscriptionId: 'sub_t', reason: 'x', attempts: 1, firstAt: 0, lastAt: 0 } }, NOWG).active, false)
  assert.equal(deriveEntitlement({ ...r, firstPaymentPending: { subscriptionId: 'sub_other', reason: 'x', attempts: 1, firstAt: 0, lastAt: 0 } }, NOWG).active, true)
})

test('applyAndUpsert (library path, no production caller): fail closed without a verifier; held on mismatch; granted only when verified', async () => {
  const W = await imp('lib/billing/writer.ts')
  const { parseRazorpayEvent } = await imp('lib/billing/webhook.ts')
  const T = 1_790_000_000_000
  const evt = (sid, uid, n) => parseRazorpayEvent({ entity: 'event', event: 'subscription.activated', created_at: (T + 1000) / 1000,
    payload: { subscription: { entity: { id: sid, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: T / 1000, current_end: T / 1000 + 30 * 86400, notes: { uid } } } } }, 'evt_lib_' + n)
  const cases = [
    ['none', undefined, false],
    ['throws', async () => { throw new Error('down') }, false],
    ['unavailable', async () => ({ status: 'unavailable', reason: 'invoice_missing' }), false],
    ['mismatch', async () => ({ status: 'mismatch', reason: 'amount', amount: 100, currency: 'INR' }), false],
    ['verified', async (q) => verifiedCheck(q), true],
  ]
  for (const [name, verify, granted] of cases) {
    const st = new MemoryStore(); const uid = 'u_lib_' + name; const sid = 'sub_lib_' + name
    await W.createPendingSubscription(st, { uid, interval: 'monthly', razorpaySubscriptionId: sid, razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, T)
    await W.applyAndUpsert(st, evt(sid, uid, name), undefined, undefined, verify)
    const r = (await st.get(SUBSCRIPTIONS, uid)).data
    assert.equal(deriveEntitlement(r, T + 2000).active, granted, name)
    if (name === 'mismatch') assert.equal(r.paymentHold?.subscriptionId, sid)
    if (!granted && name !== 'mismatch') assert.equal(r.firstPaymentPending?.subscriptionId, sid, name)
  }
})

// ── Part 3: the REAL routes over a synthetic Razorpay ────────────────────────────────────────────
function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = { subs, calls: [], evidence: providerEvidence(), failInvoices: false }
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    rz.calls.push(`${method} ${u.pathname}`)
    if (u.hostname !== 'api.razorpay.com') throw new Error(`unexpected host ${u.hostname}`)
    if (rz.failInvoices && u.pathname === '/v1/invoices') return new Response('{"error":{"code":"SERVER_ERROR"}}', { status: 500 })
    const fx = rz.evidence.handle(url, method); if (fx) return fx
    if (method === 'GET' && u.pathname === '/v1/subscriptions') {
      const plan = u.searchParams.get('plan_id'); const items = [...subs.values()].filter((s) => !plan || s.plan_id === plan)
      return Response.json({ entity: 'collection', count: items.length, items })
    }
    const m = u.pathname.match(/^\/v1\/subscriptions(?:\/([^/]+))?(\/cancel)?$/)
    if (!m) return new Response('{}', { status: 404 })
    const [, id, isCancel] = m
    if (method === 'POST' && !id) {
      const body = JSON.parse(init.body); const sid = `sub_fp_${++seq}`
      subs.set(sid, { id: sid, entity: 'subscription', plan_id: body.plan_id, status: 'created', paid_count: 0, notes: body.notes, short_url: `https://checkout.example.test/${sid}`, created_at: sec(Date.now()), expire_by: body.expire_by, cancel_at_cycle_end: false })
      return Response.json(subs.get(sid))
    }
    const r = subs.get(id)
    if (!r) return new Response('{}', { status: 404 })
    if (method === 'GET') return Response.json(r)
    if (method === 'POST' && isCancel) {
      const atEnd = JSON.parse(init.body).cancel_at_cycle_end === 1
      if (atEnd) r.cancel_at_cycle_end = true; else r.status = 'cancelled'
      return Response.json(r)
    }
    if (method === 'PATCH') { const b = JSON.parse(init.body); r.plan_id = b.plan_id; return Response.json(r) }
    return new Response('{}', { status: 400 })
  }
  return rz
}
const authed = (uid, body) => new Request('http://local.test/x', { method: 'POST', headers: { 'x-test-uid': uid, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
let seqE = 0
async function deliver(payload, eventId = `evt_fp_${++seqE}`) {
  const body = JSON.stringify(payload)
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body, 'utf8').digest('hex')
  const r = await webhook.POST(new Request('http://local.test/api/trustseal/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId, 'content-type': 'application/json' }, body }))
  return { status: r.status, body: await r.json() }
}
/** A signed Razorpay event from the fake's subscription; `payment` = the payment entity the event carries (if any). */
function ev(entity, type, { payment, at = Date.now() } = {}) {
  const payload = { subscription: { entity: { ...entity } } }
  if (payment) payload.payment = { entity: { entity: 'payment', status: 'captured', currency: 'INR', ...payment } }
  return { entity: 'event', event: type, created_at: sec(at), contains: Object.keys(payload), payload }
}
/** The customer authorises / a cycle renews: the fake moves the subscription on (no invoice by itself). */
function cycle(rz, sid, start) {
  const s = rz.subs.get(sid); s.status = 'active'; s.paid_count += 1
  s.current_start = sec(start); s.current_end = sec(start + 30 * DAY); s.charge_at = s.current_end
}
const rec = async (st, uid) => (await st.get(SUBSCRIPTIONS, uid))?.data ?? null
const ent = (r, at = Date.now()) => (r ? deriveEntitlement(r, at).active : false)
const ledger = async (st, id) => (await st.get(BILLING_EVENTS, id))?.data ?? null
const runCron = async () => { const r = await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } })); assert.equal(r.status, 200); return r.json() }
const providerReads = (rz) => rz.calls.filter((c) => c === 'GET /v1/invoices' || c.startsWith('GET /v1/payments/')).length
const cronWarnings = async (st, uid) => (await st.query('error_reports')).map((r) => r.data).filter((r) => r.scope === 'cron.billing_reconcile.review' && JSON.stringify(r).includes(uid))
async function checkedOut(uid, plan = 'pro') {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay()
  assert.equal((await subscribe.POST(authed(uid, { interval: 'monthly', plan }))).status, 200)
  return { st, rz, sid: 'sub_fp_1' }
}

test('precondition: the REAL pause module keeps paid checkout paused (this suite lifts it via a shim)', async () => {
  assert.equal((await imp('lib/billing/pause.ts')).PAID_BILLING_PAUSED, true)
})

test('#1 webhook: activation with NO payment evidence at Razorpay → no paid plan, pending note, review reason; cron does not grant either', async () => {
  const U = 'u_fp1'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  const id = 'evt_fp1_act'
  const r = await deliver(ev(rz.subs.get(sid), 'subscription.activated'), id)
  assert.equal(r.status, 200)
  const after = await rec(st, U)
  assert.equal(ent(after), false)
  assert.equal(after.firstPaymentPending?.subscriptionId, sid)
  assert.equal(after.currentEnd, null, 'no paid period recorded')
  assert.match(String((await ledger(st, id))?.result), /payment_unverified/)
  await runCron()
  assert.equal(ent(await rec(st, U)), false, 'reconcile does not grant from the subscription snapshot alone')
  assert.ok((await cronWarnings(st, U)).length >= 1, 'a durable review warning is reported')
})

test('#2 webhook: an activation carrying a payment id Razorpay does not have (forged / unverified reference) grants nothing', async () => {
  const U = 'u_fp2'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: 'pay_forged', amount: 49900 } }))
  assert.equal(ent(await rec(st, U)), false)
  // CHANGED 2026-12-20 (CodeRabbit PR136 architecture finding): webhook references no longer choose the
  // verified payment (the first charge is always the earliest paid invoice), so a forged payment id is
  // no longer fetched; it is refused because no invoice of this subscription carries it.
  assert.equal((await rec(st, U)).firstPaymentPending?.reason, 'payment_not_linked_to_subscription')
})

test('#3 webhook: exact amount in INR (paid invoice + captured payment of this subscription) grants Pro with the evidence stored', async () => {
  const U = 'u_fp3'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  const p = rz.evidence.pay(sid, 49900)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  const r = await rec(st, U)
  assert.deepEqual([r.plan, ent(r), r.firstPaymentPending ?? null, r.paymentHold ?? null], ['pro', true, null, null])
  assert.deepEqual({ ...r.firstPaymentVerified, verifiedAt: 0 }, { subscriptionId: sid, invoiceId: p.invoiceId, paymentId: p.paymentId, amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: 0 })
})

test('#4 webhook: underpaid at Razorpay while the webhook payload CLAIMS the full price → held, no paid plan; cron does not grant', async () => {
  const U = 'u_fp4'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  const p = rz.evidence.pay(sid, 100) // the real invoice + payment: 100 paise
  const id = 'evt_fp4'
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }), id) // payload says 49900
  const r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.paymentHold?.subscriptionId, sid); assert.equal(r.currentEnd, null)
  assert.match(String((await ledger(st, id))?.result), /payment_mismatch/)
  await runCron()
  assert.equal(ent(await rec(st, U)), false); assert.equal(ent(await rec(st, U), Date.now() + 10 * DAY), false)
})

test('#5 webhook: wrong currency at Razorpay (USD) while the payload says INR → held, no paid plan', async () => {
  const U = 'u_fp5'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  const p = rz.evidence.pay(sid, 49900, { invoiceCurrency: 'USD', paymentCurrency: 'USD' })
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  const r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.paymentHold?.subscriptionId, sid)
})

test('#6 webhook: payment authorized but NOT captured → pending, no paid plan', async () => {
  const U = 'u_fp6'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  const p = rz.evidence.pay(sid, 49900, { paymentStatus: 'authorized' })
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  const r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.firstPaymentPending?.reason, 'payment_not_captured'); assert.equal(r.paymentHold ?? null, null)
})

test('#7 webhook: invoice issued but NOT paid → pending, no paid plan', async () => {
  const U = 'u_fp7'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  rz.evidence.pay(sid, 49900, { invoiceStatus: 'issued' })
  await deliver(ev(rz.subs.get(sid), 'subscription.activated'))
  const r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.firstPaymentPending?.reason, 'invoice_not_paid')
})

test('#8 + #9: invoice missing right after activation → pending; it appears later → the next bounded retry (cron) grants, once', async () => {
  const U = 'u_fp8'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated'))
  let r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.firstPaymentPending?.reason, 'invoice_missing'); assert.equal(r.firstPaymentPending.attempts, 1)
  rz.evidence.pay(sid, 49900) // Razorpay generates the invoice a little later
  await runCron()
  r = await rec(st, U)
  assert.equal(ent(r), true, 'granted after the evidence appeared'); assert.equal(r.firstPaymentPending ?? null, null); assert.equal(r.firstPaymentVerified?.subscriptionId, sid)
  const reads = providerReads(rz)
  await runCron()
  assert.equal(providerReads(rz), reads, 'once verified, no further evidence reads')
})

test('#10: provider lookup error (invoices 500) → pending, no paid plan; retries are bounded (≤ FIRST_PAYMENT_MAX_ATTEMPTS invoice reads)', async () => {
  const U = 'u_fp10'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  rz.failInvoices = true
  const r0 = await deliver(ev(rz.subs.get(sid), 'subscription.activated'))
  assert.equal(r0.status, 200, 'acknowledged (no Razorpay retry storm); the pending note carries the retry')
  assert.equal(ent(await rec(st, U)), false)
  assert.equal((await rec(st, U)).firstPaymentPending?.reason, 'invoice_lookup_failed')
  for (let i = 0; i < FP.FIRST_PAYMENT_MAX_ATTEMPTS + 3; i++) await runCron()
  const invoiceReads = rz.calls.filter((c) => c === 'GET /v1/invoices').length
  assert.ok(invoiceReads <= FP.FIRST_PAYMENT_MAX_ATTEMPTS, `bounded: ${invoiceReads}`)
  assert.equal((await rec(st, U)).firstPaymentPending.attempts, FP.FIRST_PAYMENT_MAX_ATTEMPTS)
  assert.equal(ent(await rec(st, U)), false)
  const w = await cronWarnings(st, U)
  assert.ok(w.some((x) => /bounded retries|manual review/.test(JSON.stringify(x))), 'exhaustion is reported for manual review')
})

test('#11: an invoice of ANOTHER subscription in the provider answer → held, no paid plan', async () => {
  const U = 'u_fp11'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  const p = rz.evidence.pay(sid, 49900)
  rz.evidence.invoices.get(p.invoiceId).subscription_id = 'sub_someone_else'
  // the fake filters by subscription_id, so put it back into this subscription's answer as the provider would mis-serve it
  const handle = rz.evidence.handle.bind(rz.evidence)
  rz.evidence.handle = (url, method) => {
    const u = new URL(url)
    if (u.pathname === '/v1/invoices') return Response.json({ entity: 'collection', count: 1, items: [rz.evidence.invoices.get(p.invoiceId)] })
    return handle(url, method)
  }
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  const r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.paymentHold?.subscriptionId, sid)
})

test('#12: account mismatch — Razorpay says the subscription belongs to another account → no paid plan for this one', async () => {
  const U = 'u_fp12'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  rz.evidence.pay(sid, 49900)
  rz.subs.get(sid).notes = { ...rz.subs.get(sid).notes, uid: 'u_attacker' }
  await deliver(ev({ ...rz.subs.get(sid), notes: { uid: U } }, 'subscription.activated')) // payload claims U
  assert.equal(ent(await rec(st, U)), false)
  assert.equal(ent(await rec(st, 'u_attacker')), false)
  await runCron()
  assert.equal(ent(await rec(st, U)), false)
})

test('#13: plan mismatch — Business record, Razorpay subscription on the Pro plan (paid at the Pro price) → no Business plan', async () => {
  const U = 'u_fp13'; const { st, rz, sid } = await checkedOut(U, 'business')
  cycle(rz, sid, Date.now() - 1000)
  rz.subs.get(sid).plan_id = 'plan_syn_pro_m'
  rz.evidence.pay(sid, 49900)
  await deliver(ev({ ...rz.subs.get(sid), plan_id: 'plan_syn_biz_m' }, 'subscription.activated'))
  const r = await rec(st, U)
  assert.ok(!(r?.plan === 'business' && ent(r)), 'never Business')
  await runCron()
  const r2 = await rec(st, U)
  assert.ok(!(r2?.plan === 'business' && ent(r2)))
})

test('#14: duplicate activation / replay — redelivery is a duplicate (no second check); a second activation of a verified subscription makes no provider read', async () => {
  const U = 'u_fp14'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated'), 'evt_fp14_a')
  const pendingReads = providerReads(rz)
  const dup = await deliver(ev(rz.subs.get(sid), 'subscription.activated'), 'evt_fp14_a')
  assert.equal(dup.body.duplicate, true); assert.equal(providerReads(rz), pendingReads, 'a duplicate never re-checks')
  assert.equal(ent(await rec(st, U)), false, 'replay does not grant')
  assert.equal((await rec(st, U)).firstPaymentPending.attempts, 1)
  rz.evidence.pay(sid, 49900)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated'), 'evt_fp14_b') // a NEW delivery retries the check
  assert.equal(ent(await rec(st, U)), true)
  const reads = providerReads(rz)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated'), 'evt_fp14_c')
  await deliver(ev(rz.subs.get(sid), 'subscription.activated'), 'evt_fp14_b')
  assert.equal(providerReads(rz), reads, 'verified once; replays and repeats read nothing')
  assert.equal(ent(await rec(st, U)), true)
})

test('#15 reconcile: Razorpay says ACTIVE (paid_count 1) but has no paid invoice / payment → cron grants nothing, reports it', async () => {
  const U = 'u_fp15'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000) // no webhook at all; only the snapshot says active
  await runCron()
  const r = await rec(st, U)
  assert.equal(ent(r), false); assert.equal(r.firstPaymentPending?.subscriptionId, sid)
  assert.ok((await cronWarnings(st, U)).some((w) => /first payment/.test(JSON.stringify(w))))
  // a paid-but-not-captured payment is still not enough
  rz.evidence.pay(sid, 49900, { paymentStatus: 'authorized' })
  await runCron()
  assert.equal(ent(await rec(st, U)), false)
})

test('#16 reconcile: valid evidence → cron heals the record to Pro with the evidence', async () => {
  const U = 'u_fp16'; const { st, rz, sid } = await checkedOut(U)
  cycle(rz, sid, Date.now() - 1000)
  rz.evidence.pay(sid, 49900)
  await runCron()
  const r = await rec(st, U)
  assert.deepEqual([r.plan, ent(r), r.firstPaymentVerified?.subscriptionId], ['pro', true, sid])
})

test('review F1 (webhook): a never-paid checkout + a signed subscription.cancelled (paid_count 1, future period) grants NOTHING without evidence — and a later activation is still verified', async () => {
  const U = 'u_rf1'; const { st, rz, sid } = await checkedOut(U)
  const s = rz.subs.get(sid); Object.assign(s, { status: 'cancelled', paid_count: 1, current_start: sec(Date.now() - DAY), current_end: sec(Date.now() + 29 * DAY) })
  await deliver(ev(s, 'subscription.cancelled'))
  let r = await rec(st, U)
  assert.equal(ent(r), false, 'no access from a cancelled event alone'); assert.equal(r.currentEnd, null, 'no paid period recorded')
  assert.equal(r.firstPaymentPending?.subscriptionId, sid)
  Object.assign(s, { status: 'active' })
  await deliver(ev(s, 'subscription.activated'))
  r = await rec(st, U)
  assert.equal(ent(r), false, 'the earlier unverified event does not make the record look already paid')
  await runCron()
  assert.equal(ent(await rec(st, U)), false, 'reconcile does not grant either')
})

test('review F1 control (webhook): a customer who DID pay and then cancelled keeps the remaining paid period (verified)', async () => {
  const U = 'u_rf1c'; const { st, rz, sid } = await checkedOut(U)
  const s = rz.subs.get(sid); Object.assign(s, { status: 'cancelled', paid_count: 1, current_start: sec(Date.now() - DAY), current_end: sec(Date.now() + 29 * DAY) })
  rz.evidence.pay(sid, 49900)
  await deliver(ev(s, 'subscription.cancelled'))
  const r = await rec(st, U)
  assert.deepEqual([r.status, ent(r), ent(r, Date.now() + 30 * DAY), r.firstPaymentVerified?.subscriptionId], ['cancelled', true, false, sid])
})

test('review F1 (reconcile): an expired / completed snapshot cannot leave a period that a later ACTIVE snapshot turns into an unverified grant', async () => {
  for (const status of ['expired', 'completed', 'cancelled']) {
    const U = `u_rf1r_${status}`; const { st, rz, sid } = await checkedOut(U)
    const s = rz.subs.get(sid); Object.assign(s, { status, paid_count: 1, current_start: sec(Date.now() - DAY), current_end: sec(Date.now() + 29 * DAY) })
    await runCron()
    let r = await rec(st, U)
    assert.equal(ent(r), false, status); assert.equal(r.currentEnd, null, `${status}: no paid period without evidence`)
    Object.assign(s, { status: 'active' })
    await runCron()
    r = await rec(st, U)
    assert.equal(ent(r), false, `${status} then active: still not granted without evidence`)
  }
})

test('#17: a valid renewal of a verified subscription extends the period with NO new first-payment check', async () => {
  const U = 'u_fp17'; const { st, rz, sid } = await checkedOut(U)
  const T0 = Date.now() - DAY; cycle(rz, sid, T0)
  const p = rz.evidence.pay(sid, 49900)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  assert.equal(ent(await rec(st, U)), true)
  const reads = providerReads(rz)
  cycle(rz, sid, T0 + 30 * DAY)
  await deliver(ev(rz.subs.get(sid), 'subscription.charged', { payment: { id: 'pay_fp17_renewal', amount: 49900 } }))
  const r = await rec(st, U)
  assert.equal(r.currentEnd, sec(T0 + 60 * DAY) * 1000); assert.equal(ent(r, T0 + 45 * DAY), true)
  assert.equal(providerReads(rz), reads, 'renewals are not re-verified as first payments')
})

test('#18: an invalid later renewal (USD) does not extend — and does not revoke the period already earned', async () => {
  const U = 'u_fp18'; const { st, rz, sid } = await checkedOut(U)
  const T0 = Date.now() - DAY; cycle(rz, sid, T0)
  const p = rz.evidence.pay(sid, 49900)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  const before = await rec(st, U)
  cycle(rz, sid, T0 + 30 * DAY)
  await deliver(ev(rz.subs.get(sid), 'subscription.charged', { payment: { id: 'pay_fp18_bad', amount: 49900, currency: 'USD' } }))
  const r = await rec(st, U)
  assert.equal(r.currentEnd, before.currentEnd, 'not extended'); assert.equal(ent(r), true, 'earned period kept'); assert.equal(r.paymentHold ?? null, null)
  assert.equal(r.firstPaymentVerified?.subscriptionId, sid, 'the earlier evidence is kept')
})

test('#19: a valid prorated in-place Pro → Business change applies (not a first payment; no evidence read)', async () => {
  const U = 'u_fp19'; const { st, rz, sid } = await checkedOut(U)
  const T0 = Date.now() - 5 * DAY; cycle(rz, sid, T0)
  const p = rz.evidence.pay(sid, 49900)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 }, at: T0 }))
  const reads = providerReads(rz)
  rz.subs.get(sid).plan_id = 'plan_syn_biz_m'; rz.subs.get(sid).paid_count += 1
  await deliver(ev(rz.subs.get(sid), 'subscription.charged', { payment: { id: 'pay_fp19_prorated', amount: 125000 } }))
  const r = await rec(st, U)
  assert.deepEqual([r.plan, ent(r), r.paymentHold ?? null], ['business', true, null])
  assert.equal(providerReads(rz), reads)
})

async function paidThenReactivated(U) {
  const { st, rz, sid } = await checkedOut(U)
  const T0 = Date.now() - 10 * DAY; cycle(rz, sid, T0)
  const p = rz.evidence.pay(sid, 49900)
  await deliver(ev(rz.subs.get(sid), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 }, at: T0 }))
  assert.equal(ent(await rec(st, U)), true, 'setup: paid')
  await cancel.POST(authed(U))
  assert.equal((await reactivate.POST(authed(U))).status, 200)
  const newId = [...rz.subs.keys()].find((k) => k !== sid)
  return { st, rz, sid, newId, T0 }
}

test('#20: an invalid replacement first payment (Razorpay: 100 paise; payload claims the price) is NOT adopted; old paid period kept; cron does not adopt', async () => {
  const U = 'u_fp20'; const { st, rz, sid, newId, T0 } = await paidThenReactivated(U)
  cycle(rz, newId, Date.now() - 1000)
  const p = rz.evidence.pay(newId, 100)
  await deliver(ev(rz.subs.get(newId), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  let r = await rec(st, U)
  assert.equal(r.razorpaySubscriptionId, sid, 'not adopted'); assert.equal(r.paymentHold?.subscriptionId, newId)
  assert.equal(ent(r), true, 'old paid period still honoured'); assert.equal(ent(r, sec(T0 + 35 * DAY) * 1000), false)
  await runCron()
  r = await rec(st, U)
  assert.equal(r.razorpaySubscriptionId, sid, 'reconcile does not adopt a held replacement')
})

test('#20b: a replacement with NO evidence yet is not adopted (pending); once Razorpay has it, the cron adopts it', async () => {
  const U = 'u_fp20b'; const { st, rz, sid, newId } = await paidThenReactivated(U)
  cycle(rz, newId, Date.now() - 1000)
  await deliver(ev(rz.subs.get(newId), 'subscription.activated'))
  assert.equal((await rec(st, U)).razorpaySubscriptionId, sid, 'not adopted without evidence')
  rz.evidence.pay(newId, 49900)
  await runCron()
  const r = await rec(st, U)
  assert.deepEqual([r.razorpaySubscriptionId, ent(r), r.firstPaymentVerified?.subscriptionId], [newId, true, newId])
})

test('control: a valid replacement first payment is adopted by its webhook', async () => {
  const U = 'u_fp20c'; const { st, rz, newId } = await paidThenReactivated(U)
  cycle(rz, newId, Date.now() - 1000)
  const p = rz.evidence.pay(newId, 49900)
  await deliver(ev(rz.subs.get(newId), 'subscription.activated', { payment: { id: p.paymentId, amount: 49900 } }))
  const r = await rec(st, U)
  assert.deepEqual([r.razorpaySubscriptionId, ent(r), r.paymentHold ?? null], [newId, true, null])
})

test('static: every route that applies Razorpay state passes the PRODUCTION verifier', async () => {
  const fs = await import('node:fs')
  for (const p of ['app/api/trustseal/webhooks/razorpay/route.ts', 'app/api/cron/billing-reconcile/route.ts', 'app/api/trustseal/billing/subscribe/route.ts', 'app/api/trustseal/billing/reactivate/route.ts']) {
    const src = fs.readFileSync(B + p, 'utf8')
    assert.match(src, /import \{[^}]*\bverifyFirstPaymentWithRazorpay\b[^}]*\} from '@\/lib\/billing\/razorpay'/, p)
    assert.match(src, /verifyFirstPayment: verifyFirstPaymentWithRazorpay\b/, p)
  }
})
