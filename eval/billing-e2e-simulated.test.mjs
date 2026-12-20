// eval/billing-e2e-simulated.test.mjs   (completion branch, 2026-12-19)
//
// SIMULATED test-mode payment flow, end to end through the REAL route handlers:
//   status → subscribe (checkout) → customer pays → signed webhook activates → status Pro
//   → renewal charge → payment failure (halted) → recovery → cancel at period end
//   → cancelled webhook → access until period end, Free after it.
// Plus the negative paths: forged signature, duplicate delivery, underpaid / wrong-currency
// activation, someone else's uid, and the refund GAP (refund events are not handled).
//
// THIS IS NOT RAZORPAY TEST MODE. Razorpay is a synthetic in-process fake behind a mocked
// global fetch (no network; every call recorded); keys, plan ids and the webhook secret are
// synthetic. The store is the in-process MemoryStore (no Firestore). No email is sent.
// The paid-checkout pause is lifted for this suite only (eval/shims/billing-pause-off-shim.mjs);
// the first test asserts the real module still pauses.
//
// Run: node --test --import ./eval/hooks.mjs eval/billing-e2e-simulated.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now needs Razorpay to confirm the
// first payment (lib/billing/first-payment.ts → GET /v1/invoices?subscription_id, GET /v1/payments/:id).
// The fake Razorpay now also serves those two read endpoints (eval/shims/first-payment-fixtures.mjs), and
// every payment an event carries is the payment Razorpay holds (same id, amount, currency).
// No assertion changed.
import { providerEvidence } from './shims/first-payment-fixtures.mjs'

const SHIMS = {
  'next/server': new URL('./shims/next-server-shim.mjs', import.meta.url).href,
  '@/lib/trustseal/account': new URL('./shims/trustseal-account-shim.mjs', import.meta.url).href,
  '@/lib/billing/pause': new URL('./shims/billing-pause-off-shim.mjs', import.meta.url).href,
}
registerHooks({ resolve(specifier, context, nextResolve) { return SHIMS[specifier] ? { url: SHIMS[specifier], shortCircuit: true } : nextResolve(specifier, context) } })

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|RAZORPAY_|NEXT_PUBLIC_RAZORPAY)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_e2e'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret-e2e'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_syn_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_syn_biz_m'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_e2e_only'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS, deriveEntitlement } = await imp('lib/billing/model.ts')
const subscribe = await imp('app/api/trustseal/billing/subscribe/route.ts')
const cancel = await imp('app/api/trustseal/billing/cancel/route.ts')
const status = await imp('app/api/trustseal/billing/status/route.ts')
const webhook = await imp('app/api/trustseal/webhooks/razorpay/route.ts')

const DAY = 86400_000
const sec = (ms) => Math.floor(ms / 1000)

/** Synthetic Razorpay: subscriptions API only, state kept in memory. */
function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = { subs, calls: [], evidence: providerEvidence() }
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    rz.calls.push(`${method} ${u.pathname}`)
    if (u.hostname !== 'api.razorpay.com') throw new Error(`unexpected host ${u.hostname}`)
    const fx = rz.evidence.handle(url, method); if (fx) return fx // first-payment evidence reads
    if (method === 'GET' && u.pathname === '/v1/subscriptions') {
      return Response.json({ entity: 'collection', count: subs.size, items: [...subs.values()] })
    }
    const m = u.pathname.match(/^\/v1\/subscriptions(?:\/([^/]+))?(\/cancel)?$/)
    if (!m) return new Response('{}', { status: 404 })
    const [, id, isCancel] = m
    if (method === 'POST' && !id) {
      const body = JSON.parse(init.body); const sid = `sub_syn_e2e_${++seq}`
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
    return new Response('{}', { status: 400 })
  }
  return rz
}

const authed = (uid, method = 'POST', body) => new Request('http://local.test/x', { method, headers: { 'x-test-uid': uid, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) })
let evtSeq = 0
function deliver(payload, { eventId = `evt_syn_e2e_${++evtSeq}`, secret = process.env.RAZORPAY_WEBHOOK_SECRET, tamper = false } = {}) {
  const body = JSON.stringify(payload)
  const sig = createHmac('sha256', secret).update(body, 'utf8').digest('hex')
  const sent = tamper ? body.replace('"active"', '"activX"') : body
  return webhook.POST(new Request('http://local.test/api/trustseal/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId, 'content-type': 'application/json' }, body: sent }))
}
/** A Razorpay-shaped event from the fake's current subscription state (+ optional payment). */
function event(rz, sid, type, { amount, currency = 'INR', payId } = {}) {
  const s = rz.subs.get(sid)
  const payload = { subscription: { entity: { ...s } } }
  if (amount !== undefined) {
    const id = payId ?? `pay_syn_${++evtSeq}`
    rz.evidence.pay(sid, amount, { paymentId: id, invoiceCurrency: currency, paymentCurrency: currency }) // Razorpay holds this payment
    payload.payment = { entity: { id, entity: 'payment', amount, currency, status: 'captured' } }
  }
  return { entity: 'event', event: type, created_at: sec(Date.now()), contains: Object.keys(payload), payload }
}
/** The customer completes checkout / a cycle renews: the fake moves the subscription on. */
function pay(rz, sid, start) {
  const s = rz.subs.get(sid)
  s.status = 'active'; s.paid_count += 1
  s.current_start = sec(start); s.current_end = sec(start + 30 * DAY); s.charge_at = s.current_end
}
const getStatus = async (uid) => (await status.GET(authed(uid, 'GET'))).json()

test('precondition: the REAL pause module keeps paid checkout paused (this suite lifts it via a shim)', async () => {
  assert.equal((await imp('lib/billing/pause.ts')).PAID_BILLING_PAUSED, true)
})

test('E2E (simulated): checkout → paid activation → renewal → failure → recovery → cancel → period end', async () => {
  const s = new MemoryStore(); setStore(s); const rz = fakeRazorpay(); const UID = 'u_e2e'
  assert.equal((await getStatus(UID)).plan, 'free')

  // 1. Checkout: one Razorpay subscription is created, tagged with the account uid.
  const res = await subscribe.POST(authed(UID, 'POST', { interval: 'monthly', plan: 'pro' }))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.match(body.shortUrl ?? body.checkoutUrl ?? '', /^https:\/\/checkout\.example\.test\/sub_syn_e2e_1$/)
  assert.equal(rz.calls.filter((c) => c === 'POST /v1/subscriptions').length, 1)
  const sid = 'sub_syn_e2e_1'
  assert.equal(rz.subs.get(sid).notes.uid, UID)
  assert.equal(rz.subs.get(sid).plan_id, 'plan_syn_pro_m')
  assert.equal((await getStatus(UID)).plan, 'free', 'no access before payment')

  // 2. A forged webhook (body changed after signing) is rejected and changes nothing.
  const T1 = Date.now() - DAY; pay(rz, sid, T1)
  const forged = await deliver(event(rz, sid, 'subscription.activated', { amount: 49900 }), { tamper: true })
  assert.equal(forged.status, 401)
  const wrongSecret = await deliver(event(rz, sid, 'subscription.activated', { amount: 49900 }), { secret: 'not-the-secret' })
  assert.equal(wrongSecret.status, 401)
  assert.equal((await getStatus(UID)).plan, 'free')

  // 3. Paid activation, correctly signed, exact price in INR → Pro.
  const act = await deliver(event(rz, sid, 'subscription.activated', { amount: 49900 }), { eventId: 'evt_syn_e2e_act' })
  assert.equal(act.status, 200)
  let st = await getStatus(UID)
  assert.deepEqual([st.plan, st.active, st.status, st.interval], ['pro', true, 'active', 'monthly'])
  const firstEnd = st.currentEnd
  assert.equal(firstEnd, sec(T1 + 30 * DAY) * 1000) // Razorpay timestamps are in whole seconds

  // 4. The same delivery again is a duplicate: no second grant, no change.
  const dup = await deliver(event(rz, sid, 'subscription.activated', { amount: 49900 }), { eventId: 'evt_syn_e2e_act' })
  assert.deepEqual(await dup.json(), { ok: true, duplicate: true })

  // 5. Renewal: the next cycle is charged → access extended.
  pay(rz, sid, T1 + 30 * DAY)
  assert.equal((await deliver(event(rz, sid, 'subscription.charged', { amount: 49900 }))).status, 200)
  st = await getStatus(UID)
  assert.deepEqual([st.plan, st.active], ['pro', true])
  assert.equal(st.currentEnd, sec(T1 + 60 * DAY) * 1000)

  // 6. Payment failure: Razorpay halts the subscription. By design (model.deriveEntitlement) a
  //    halted account rides out the period it already paid for, and loses access right after it.
  rz.subs.get(sid).status = 'halted'
  assert.equal((await deliver(event(rz, sid, 'subscription.halted'))).status, 200)
  st = await getStatus(UID)
  assert.equal(st.status, 'halted')
  const haltedRec = (await s.get(SUBSCRIPTIONS, UID)).data
  assert.equal(deriveEntitlement(haltedRec, haltedRec.currentEnd - 1000).active, true, 'paid period is honoured')
  assert.equal(deriveEntitlement(haltedRec, haltedRec.currentEnd + 1000).active, false, 'no access after the paid period while halted')
  assert.equal(deriveEntitlement(haltedRec, haltedRec.currentEnd + 1000).inGrace, false, 'halted gets no grace')

  // 7. Recovery: the customer pays again → Pro again.
  pay(rz, sid, Date.now() - 1000)
  assert.equal((await deliver(event(rz, sid, 'subscription.charged', { amount: 49900 }))).status, 200)
  st = await getStatus(UID)
  assert.deepEqual([st.plan, st.active, st.status], ['pro', true, 'active'])
  const periodEnd = st.currentEnd

  // 8. Cancel: scheduled at period end; Razorpay is told; access continues.
  const c = await cancel.POST(authed(UID))
  assert.equal(c.status, 200)
  assert.ok(rz.calls.includes(`POST /v1/subscriptions/${sid}/cancel`))
  st = await getStatus(UID)
  assert.deepEqual([st.plan, st.active, st.cancelAtCycleEnd], ['pro', true, true])

  // 9. Razorpay ends it at period end → the record is cancelled; access only until periodEnd.
  rz.subs.get(sid).status = 'cancelled'
  assert.equal((await deliver(event(rz, sid, 'subscription.cancelled'))).status, 200)
  const rec = (await s.get(SUBSCRIPTIONS, UID)).data
  assert.equal(rec.status, 'cancelled')
  assert.equal(deriveEntitlement(rec, periodEnd + 31 * DAY).active, false, 'no paid access long after the period end')
  assert.equal(deriveEntitlement(rec, periodEnd + 31 * DAY).plan, 'free')
})

// PAY-1 (fixed): the payment of an activation / charge is checked against the price of the tier it
// would grant, also when /subscribe already stored the tier with the same plan id
// (webhook.paymentContradictsGrant); the refused subscription is held, so reconcile cannot re-grant it.
test('E2E (simulated): underpaid or non-INR activation never grants a paid plan', async () => {
  for (const [amount, currency] of [[100, 'INR'], [49900, 'USD'], [49899, 'INR']]) {
    const s = new MemoryStore(); setStore(s); const rz = fakeRazorpay(); const UID = `u_bad_${amount}_${currency}`
    assert.equal((await subscribe.POST(authed(UID, 'POST', { interval: 'monthly', plan: 'pro' }))).status, 200)
    const sid = 'sub_syn_e2e_1'; pay(rz, sid, Date.now() - DAY)
    const r = await deliver(event(rz, sid, 'subscription.activated', { amount, currency }))
    assert.ok(r.status < 500)
    const st = await getStatus(UID)
    assert.notEqual(st.plan, 'pro', `${amount} ${currency} must not grant Pro`)
    assert.notEqual(st.plan, 'business')
  }
})

test('E2E (simulated): identity comes only from the server-set notes.uid — an event without it changes no account', async () => {
  const s = new MemoryStore(); setStore(s); const rz = fakeRazorpay()
  assert.equal((await subscribe.POST(authed('u_owner', 'POST', { interval: 'monthly', plan: 'pro' }))).status, 200)
  const sid = 'sub_syn_e2e_1'; pay(rz, sid, Date.now() - DAY)
  const before = JSON.stringify((await s.get(SUBSCRIPTIONS, 'u_owner')).data)
  const evt = event(rz, sid, 'subscription.activated', { amount: 49900 })
  delete evt.payload.subscription.entity.notes
  const r = await deliver(evt)
  assert.equal(r.status, 200)
  assert.equal(JSON.stringify((await s.get(SUBSCRIPTIONS, 'u_owner')).data), before, 'owner record unchanged')
  assert.equal((await s.query(SUBSCRIPTIONS)).length, 1, 'no other record created')
  assert.equal((await getStatus('u_owner')).plan, 'free')
})

test('GAP (documented, not a feature): refund events are not handled by the current app', async () => {
  // Razorpay refund webhooks (refund.processed / payment.refunded) are not subscription
  // events: the route accepts and ignores them, so a refund does NOT change entitlement.
  // Product decision needed (PAYMENT_IMPLEMENTATION.md, "Refunds").
  const s = new MemoryStore(); setStore(s); fakeRazorpay()
  const r = await deliver({ entity: 'event', event: 'refund.processed', created_at: sec(Date.now()), payload: { refund: { entity: { id: 'rfnd_syn', amount: 49900, currency: 'INR', payment_id: 'pay_syn' } } } })
  assert.ok(r.status === 200 || r.status === 202 || r.status === 204, `refund event status ${r.status}`)
  assert.equal((await s.query(SUBSCRIPTIONS)).length, 0)
})
