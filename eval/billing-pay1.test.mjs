// eval/billing-pay1.test.mjs  (PROPOSED, PAY-1 regression tests)
// The payment amount and currency of an activation / charge are verified against the catalog
// price of the tier it would grant, BEFORE a paid tier is granted — including the same-plan first
// activation of a /subscribe-created record (resolvePlanIdentity rules 1/2), a first charge with
// no stored record, an adopted replacement, and a later snapshot heal (reconcile).
// REAL route handlers; synthetic Razorpay behind a mocked fetch (no network); MemoryStore;
// synthetic keys / plan ids / secrets. The checkout pause is lifted for this suite only.
// Run: node --test --import ./eval/hooks.mjs eval/billing-pay1.test.mjs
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
let EVIDENCE = null // the current fake Razorpay's invoices + payments

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const SHIMS = {
  'next/server': pathToFileURL(B + 'eval/shims/next-server-shim.mjs').href,
  '@/lib/trustseal/account': pathToFileURL(B + 'eval/shims/trustseal-account-shim.mjs').href,
  '@/lib/billing/pause': pathToFileURL(B + 'eval/shims/billing-pause-off-shim.mjs').href,
}
registerHooks({ resolve(s, c, n) { return SHIMS[s] ? { url: SHIMS[s], shortCircuit: true } : n(s, c) } })

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|RAZORPAY_|NEXT_PUBLIC_RAZORPAY|CRON_SECRET)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_poc'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret-poc'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_syn_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_syn_biz_m'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_poc_only'
process.env.CRON_SECRET = 'cron_synthetic_poc_only'

const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } = await imp('lib/billing/model.ts')
const subscribe = await imp('app/api/trustseal/billing/subscribe/route.ts')
const cancel = await imp('app/api/trustseal/billing/cancel/route.ts')
const reactivate = await imp('app/api/trustseal/billing/reactivate/route.ts')
const webhook = await imp('app/api/trustseal/webhooks/razorpay/route.ts')
const cron = await imp('app/api/cron/billing-reconcile/route.ts')

const DAY = 86400_000
const sec = (ms) => Math.floor(ms / 1000)

function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = { subs, calls: [], evidence: providerEvidence() }
  EVIDENCE = rz.evidence
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    rz.calls.push(`${method} ${u.pathname}`)
    if (u.hostname !== 'api.razorpay.com') throw new Error(`unexpected host ${u.hostname}`)
    const fx = rz.evidence.handle(url, method); if (fx) return fx // first-payment evidence reads
    if (method === 'GET' && u.pathname === '/v1/subscriptions') {
      const plan = u.searchParams.get('plan_id'); const items = [...subs.values()].filter((s) => !plan || s.plan_id === plan)
      return Response.json({ entity: 'collection', count: items.length, items })
    }
    const m = u.pathname.match(/^\/v1\/subscriptions(?:\/([^/]+))?(\/cancel)?$/)
    if (!m) return new Response('{}', { status: 404 })
    const [, id, isCancel] = m
    if (method === 'POST' && !id) {
      const body = JSON.parse(init.body); const sid = `sub_poc_${++seq}`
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
async function deliver(payload, eventId = `evt_poc_${++seqE}`) {
  const body = JSON.stringify(payload)
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body, 'utf8').digest('hex')
  const r = await webhook.POST(new Request('http://local.test/api/trustseal/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId, 'content-type': 'application/json' }, body }))
  return { status: r.status, body: await r.json() }
}
function ev(entity, type, { amount, currency = 'INR', at = Date.now() } = {}) {
  const payload = { subscription: { entity: { ...entity } } }
  if (amount !== undefined) {
    const id = `pay_poc_${++seqE}`
    EVIDENCE?.pay(entity.id, amount, { paymentId: id, invoiceCurrency: currency, paymentCurrency: currency, at }) // Razorpay holds this payment
    payload.payment = { entity: { id, entity: 'payment', amount, currency, status: 'captured' } }
  }
  return { entity: 'event', event: type, created_at: sec(at), contains: Object.keys(payload), payload }
}
function pay(rz, sid, start) {
  const s = rz.subs.get(sid); s.status = 'active'; s.paid_count += 1
  s.current_start = sec(start); s.current_end = sec(start + 30 * DAY); s.charge_at = s.current_end
}
const rec = async (st, uid) => (await st.get(SUBSCRIPTIONS, uid))?.data ?? null
const ent = (r, at = Date.now()) => deriveEntitlement(r, at)
const runCron = () => cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }))


const ledger = async (st, id) => (await st.get(BILLING_EVENTS, id))?.data ?? null

for (const [type, amount, currency] of [['subscription.activated', 100, 'INR'], ['subscription.activated', 49899, 'INR'], ['subscription.activated', 49901, 'INR'], ['subscription.activated', 49900, 'USD'], ['subscription.charged', 100, 'INR'], ['subscription.charged', 49900, 'USD']]) {
  test(`PAY-1: first payment ${type} ${amount} ${currency} on a /subscribe-created Pro record grants nothing (webhook, then reconcile)`, async () => {
    const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = `u_${type}_${amount}_${currency}`
    assert.equal((await subscribe.POST(authed(U, { interval: 'monthly', plan: 'pro' }))).status, 200)
    pay(rz, 'sub_poc_1', Date.now() - DAY)
    const id = `evt_pay1_${type}_${amount}_${currency}`
    const r = await deliver(ev(rz.subs.get('sub_poc_1'), type, { amount, currency }), id)
    assert.equal(r.status, 200)
    const after = await rec(st, U)
    assert.equal(ent(after).active, false)
    assert.equal(after.paymentHold?.subscriptionId, 'sub_poc_1')
    assert.equal(after.currentEnd, null, 'no paid period recorded')
    assert.match(String((await ledger(st, id))?.result), /payment_mismatch/, 'review reason recorded with the commit')
    assert.equal((await runCron()).status, 200)
    assert.equal(ent(await rec(st, U)).active, false, 'reconcile does not re-grant')
    assert.equal(ent(await rec(st, U), Date.now() + 10 * DAY).active, false)
  })
}

test('PAY-1: first charge of 100 paise with NO stored record grants nothing', async () => {
  const st = new MemoryStore(); setStore(st); fakeRazorpay()
  const e = { id: 'sub_nr', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: sec(Date.now() - DAY), current_end: sec(Date.now() + 29 * DAY), notes: { uid: 'u_nr' } }
  await deliver(ev(e, 'subscription.charged', { amount: 100 }))
  const r = await rec(st, 'u_nr')
  assert.ok(!r || ent(r).active === false)
})

test('PAY-1 control: exact price in INR grants Pro; a renewal at the price extends it; no hold', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_ok'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'pro' }))
  const T0 = Date.now() - DAY; pay(rz, 'sub_poc_1', T0)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 49900 }))
  let r = await rec(st, U)
  assert.deepEqual([r.plan, ent(r).active, r.paymentHold ?? null], ['pro', true, null])
  pay(rz, 'sub_poc_1', T0 + 30 * DAY)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.charged', { amount: 49900 }))
  r = await rec(st, U)
  assert.equal(r.currentEnd, sec(T0 + 60 * DAY) * 1000)
})

test('PAY-1 control: Business first payment at the Business price grants Business', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_biz'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'business' }))
  pay(rz, 'sub_poc_1', Date.now() - DAY)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 199900 }))
  const r = await rec(st, U)
  assert.deepEqual([r.plan, ent(r).active], ['business', true])
})

test('PAY-1: a Business record paid at the Pro price is refused (tier price, not any price)', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_biz_low'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'business' }))
  pay(rz, 'sub_poc_1', Date.now() - DAY)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 49900 }))
  assert.equal(ent(await rec(st, U)).active, false)
})

test('PAY-1: a renewal of an already-paid record whose payment contradicts the price keeps the paid period it had (not extended, not revoked), no hold', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_renew_bad'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'pro' }))
  const T0 = Date.now() - DAY; pay(rz, 'sub_poc_1', T0)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 49900 }))
  const before = await rec(st, U)
  pay(rz, 'sub_poc_1', T0 + 30 * DAY)
  const id = 'evt_renew_usd'
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.charged', { amount: 49900, currency: 'USD' }), id)
  const r = await rec(st, U)
  assert.equal(r.currentEnd, before.currentEnd, 'not extended')
  assert.equal(ent(r).active, true, 'still entitled for the period already paid')
  assert.equal(r.paymentHold ?? null, null)
  assert.match(String((await ledger(st, id))?.result), /payment_mismatch/)
})

test('PAY-1 control: an in-place Pro → Business change charging a prorated amount (≤ Business price) still applies', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_prorate'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'pro' }))
  const T0 = Date.now() - 5 * DAY; pay(rz, 'sub_poc_1', T0)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 49900, at: T0 }))
  rz.subs.get('sub_poc_1').plan_id = 'plan_syn_biz_m'; rz.subs.get('sub_poc_1').paid_count += 1
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.charged', { amount: 125000 }))
  const r = await rec(st, U)
  assert.deepEqual([r.plan, ent(r).active, r.paymentHold ?? null], ['business', true, null])
})

test('PAY-1: an underpaid reactivation replacement is NOT adopted; the old paid period is kept; reconcile does not adopt it', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_react_bad'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'pro' }))
  const T0 = Date.now() - 10 * DAY; pay(rz, 'sub_poc_1', T0)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 49900, at: T0 }))
  await cancel.POST(authed(U))
  assert.equal((await reactivate.POST(authed(U))).status, 200)
  const newId = [...rz.subs.keys()].find((k) => k !== 'sub_poc_1')
  pay(rz, newId, Date.now() - 1000)
  await deliver(ev(rz.subs.get(newId), 'subscription.activated', { amount: 100 }))
  let r = await rec(st, U)
  assert.equal(r.razorpaySubscriptionId, 'sub_poc_1', 'not adopted')
  assert.equal(r.paymentHold?.subscriptionId, newId)
  assert.equal(ent(r).active, true, 'old paid period still honoured')
  assert.equal(ent(r, sec(T0 + 35 * DAY) * 1000).active, false, 'and it ends with the old period (+ the usual 3-day grace)')
  await runCron()
  r = await rec(st, U)
  assert.equal(r.razorpaySubscriptionId, 'sub_poc_1', 'reconcile does not adopt a held replacement')
})

test('PAY-1 control: a reactivation replacement paid at the price is adopted', async () => {
  const st = new MemoryStore(); setStore(st); const rz = fakeRazorpay(); const U = 'u_react_ok'
  await subscribe.POST(authed(U, { interval: 'monthly', plan: 'pro' }))
  const T0 = Date.now() - 10 * DAY; pay(rz, 'sub_poc_1', T0)
  await deliver(ev(rz.subs.get('sub_poc_1'), 'subscription.activated', { amount: 49900, at: T0 }))
  await cancel.POST(authed(U))
  await reactivate.POST(authed(U))
  const newId = [...rz.subs.keys()].find((k) => k !== 'sub_poc_1')
  pay(rz, newId, Date.now() - 1000)
  await deliver(ev(rz.subs.get(newId), 'subscription.activated', { amount: 49900 }))
  const r = await rec(st, U)
  assert.deepEqual([r.razorpaySubscriptionId, ent(r).active, r.paymentHold ?? null], [newId, true, null])
})

test('PAY-1: deriveEntitlement grants nothing while the stored subscription is held, whatever its status/period', async () => {
  const sub = { id: 'u', accountId: 'u', plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_h', razorpayPlanId: 'plan_syn_pro_m', currentStart: Date.now() - DAY, currentEnd: Date.now() + 29 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: 0 }
  assert.equal(deriveEntitlement(sub, Date.now()).active, true)
  assert.equal(deriveEntitlement({ ...sub, paymentHold: { subscriptionId: 'sub_h', eventId: 'e', amount: 100, currency: 'INR', at: 0 } }, Date.now()).active, false)
  assert.equal(deriveEntitlement({ ...sub, paymentHold: { subscriptionId: 'sub_other', eventId: 'e', amount: 100, currency: 'INR', at: 0 } }, Date.now()).active, true, 'a hold on another subscription does not affect the stored one')
})
