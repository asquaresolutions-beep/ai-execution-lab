// TrustSeal Release 1 (2026-12-22) — through the REAL routes: late refunds on the signed webhook and the
// reconcile cron, the constant-time admin / cron auth, the individual operator identity, and the two
// operator billing routes (switched OFF → 404). MemoryStore, a synthetic Razorpay (GET only), synthetic
// ids and secrets, no network. Paid billing stays PAUSED (not shimmed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createHmac } from 'node:crypto'

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|RAZORPAY_|NEXT_PUBLIC_RAZORPAY|CRON_SECRET|ADMIN_API_TOKEN|TRUSTSEAL_BILLING_OPERATOR_UIDS)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_r1refund'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret-r1refund'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.CRON_SECRET = 'synthetic-cron-secret-r1refund'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_r1refund_only'
process.env.ADMIN_API_TOKEN = 'synthetic-admin-token-r1refund'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS, BILLING_EVENTS, REFUNDS, deriveEntitlement } = await imp('lib/billing/model.ts')
const { PAID_BILLING_PAUSED } = await imp('lib/billing/pause.ts')
const { requireAdmin } = await imp('lib/admin-auth.ts')
const { isAuthorizedCron } = await imp('lib/cron-auth.ts')
const { safeEqual } = await imp('lib/security/safe-compare.ts')
const OA = await imp('lib/billing/operator-access.ts')
const webhook = await imp('app/api/trustseal/webhooks/razorpay/route.ts')
const cron = await imp('app/api/cron/billing-reconcile/route.ts')
const recheckRoute = await imp('app/api/admin/billing/period-recheck/route.ts')
const reviewRoute = await imp('app/api/admin/billing/refund-review/route.ts')

const DAY = 86_400_000
const NOW = Math.floor(Date.now() / 1000) * 1000 // Razorpay reports seconds
const UID = 'user_syn_r1refund', SID = 'sub_syn_r1refund', PAY = 'pay_syn_r1refund', INV = 'inv_syn_r1refund'
const sec = (ms) => Math.floor(ms / 1000)

function verifiedRecord() {
  const e = { kind: 'renewal', subscriptionId: SID, invoiceId: INV, paymentId: PAY, amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', periodStart: NOW - 2 * DAY, periodEnd: NOW + 28 * DAY, verifiedAt: NOW - 2 * DAY, priceSource: 'plan' }
  return {
    id: UID, accountId: UID, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: SID, razorpayPlanId: 'plan_syn_pro_m',
    currentStart: NOW - 2 * DAY, currentEnd: NOW + 28 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_prev', lastEventAt: NOW - 2 * DAY, updatedAt: NOW - 2 * DAY,
    lastPeriodVerified: e, verifiedPeriods: [{ ...e, previousEnd: NOW - 2 * DAY, previousStart: NOW - 32 * DAY, previousPlan: 'pro', previousInterval: 'monthly', previousPlanId: 'plan_syn_pro_m' }],
  }
}
function razorpay(refunds) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    calls.push(`${method} ${u.pathname}`)
    if (u.hostname !== 'api.razorpay.com') throw new Error('unexpected host')
    if (method !== 'GET') throw new Error('write to Razorpay attempted')
    const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
    if (u.pathname === `/v1/payments/${PAY}/refunds`) return J({ entity: 'collection', count: refunds.length, items: refunds })
    if (u.pathname === `/v1/subscriptions/${SID}`) return J({ id: SID, status: 'active', plan_id: 'plan_syn_pro_m', notes: { uid: UID }, current_start: sec(NOW - 2 * DAY), current_end: sec(NOW + 28 * DAY), cancel_at_cycle_end: false })
    return J({ error: {} }, 404)
  }
  return calls
}
const signed = (obj, eventId, secret = process.env.RAZORPAY_WEBHOOK_SECRET) => {
  const raw = JSON.stringify(obj)
  return new Request('https://example.invalid/api/trustseal/webhooks/razorpay', { method: 'POST', body: raw, headers: { 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex'), 'x-razorpay-event-id': eventId } })
}
const refundBody = (type, amount, id = 'rfnd_syn_r1') => ({ entity: 'event', event: type, created_at: sec(NOW), payload: { refund: { entity: { id, entity: 'refund', payment_id: PAY, amount, currency: 'INR', status: type === 'refund.processed' ? 'processed' : type === 'refund.failed' ? 'failed' : 'pending' } } } })

test('signed refund.processed (full) → the refunded period is revoked to the previous earned date; replay is a no-op', async () => {
  const mem = new MemoryStore(); setStore(mem)
  await mem.set(SUBSCRIPTIONS, UID, verifiedRecord())
  const calls = razorpay([{ id: 'rfnd_syn_r1', entity: 'refund', payment_id: PAY, amount: 49900, currency: 'INR', status: 'processed' }])
  const res = await webhook.POST(signed(refundBody('refund.processed', 49900), 'evt_syn_rf1'))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, refund: true })
  const rec = (await mem.get(SUBSCRIPTIONS, UID)).data
  assert.equal(rec.currentEnd, NOW - 2 * DAY)
  assert.equal(deriveEntitlement(rec, NOW).plan, 'free') // no grace on the restored date
  assert.equal((await mem.get(REFUNDS, 'rfnd_syn_r1')).data.status, 'processed')
  assert.equal((await mem.get(BILLING_EVENTS, 'evt_syn_rf1')).data.processed, true)
  assert.ok(calls.every((c) => c.startsWith('GET ')))
  const again = await webhook.POST(signed(refundBody('refund.processed', 49900), 'evt_syn_rf1'))
  assert.deepEqual(await again.json(), { ok: true, duplicate: true })
  assert.equal((await mem.get(SUBSCRIPTIONS, UID)).data.refundCorrections.length, 1)
  assert.equal(PAID_BILLING_PAUSED, true)
})

test('an invalid signature on a refund event → 401, nothing recorded', async () => {
  const mem = new MemoryStore(); setStore(mem)
  await mem.set(SUBSCRIPTIONS, UID, verifiedRecord())
  razorpay([])
  const res = await webhook.POST(signed(refundBody('refund.processed', 49900), 'evt_syn_rf_bad', 'whsec_wrong'))
  assert.equal(res.status, 401)
  assert.equal(await mem.get(REFUNDS, 'rfnd_syn_r1'), null)
  assert.equal((await mem.get(SUBSCRIPTIONS, UID)).data.currentEnd, NOW + 28 * DAY)
})

test('refund.created (pending) and a partial refund never shorten the paid period', async () => {
  const mem = new MemoryStore(); setStore(mem)
  await mem.set(SUBSCRIPTIONS, UID, verifiedRecord())
  razorpay([{ id: 'rfnd_syn_pend', entity: 'refund', payment_id: PAY, amount: 49900, currency: 'INR', status: 'pending' }])
  await webhook.POST(signed(refundBody('refund.created', 49900, 'rfnd_syn_pend'), 'evt_syn_rf_pend'))
  assert.equal((await mem.get(SUBSCRIPTIONS, UID)).data.currentEnd, NOW + 28 * DAY)
  razorpay([{ id: 'rfnd_syn_part', entity: 'refund', payment_id: PAY, amount: 10000, currency: 'INR', status: 'processed' }])
  await webhook.POST(signed(refundBody('refund.processed', 10000, 'rfnd_syn_part'), 'evt_syn_rf_part'))
  const rec = (await mem.get(SUBSCRIPTIONS, UID)).data
  assert.equal(rec.currentEnd, NOW + 28 * DAY)
  assert.equal(rec.refundReview.reason, 'partial_refund')
})

test('a missed refund webhook is caught by the reconcile cron; the cron response shape is unchanged', async () => {
  const mem = new MemoryStore(); setStore(mem)
  await mem.set(SUBSCRIPTIONS, UID, verifiedRecord())
  razorpay([{ id: 'rfnd_syn_missed', entity: 'refund', payment_id: PAY, amount: 49900, currency: 'INR', status: 'processed' }])
  const res = await cron.GET(new Request('https://example.invalid/api/cron/billing-reconcile', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }))
  assert.equal(res.status, 200)
  assert.deepEqual(Object.keys(await res.json()).sort(), ['healed', 'ok', 'periodVerification', 'planConflicts', 'scanned'])
  assert.equal((await mem.get(SUBSCRIPTIONS, UID)).data.currentEnd, NOW - 2 * DAY)
})

test('admin and cron auth: constant-time comparison, same behaviour', () => {
  const req = (h) => new Request('https://example.invalid/x', { headers: h })
  assert.equal(requireAdmin(req({ authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` })).ok, true)
  assert.equal(requireAdmin(req({ authorization: 'Bearer synthetic-admin-token-r1refunX' })).ok, false)
  assert.equal(requireAdmin(req({ authorization: 'Bearer synthetic-admin' })).ok, false)
  assert.equal(requireAdmin(req({})).ok, false)
  assert.equal(isAuthorizedCron(req({ authorization: `Bearer ${process.env.CRON_SECRET}` })), true)
  assert.equal(isAuthorizedCron(req({ authorization: 'Bearer nope' })), false)
  assert.equal(isAuthorizedCron(req({ 'x-vercel-cron': '1' })), false) // the header alone never authorises
  assert.equal(safeEqual('', ''), false); assert.equal(safeEqual('a', ''), false); assert.equal(safeEqual('abc', 'abc'), true)
})

test('operator identity: switch off → 404; then a VERIFIED individual token in the allowlist is required', async () => {
  const r = (tok) => new Request('https://example.invalid/x', { headers: tok ? { [OA.OPERATOR_TOKEN_HEADER]: tok } : {} })
  assert.equal(OA.OPERATOR_BILLING_ROUTES_ENABLED, false)
  assert.deepEqual(await OA.authenticateOperator(r('t')), { ok: false, status: 404, error: 'not_found' })
  const verify = async (t) => (t === 'good' ? { uid: 'opUid1', email: '' } : t === 'other' ? { uid: 'opUid9', email: '' } : null)
  const env = { [OA.OPERATOR_UIDS_ENV]: 'opUid1, opUid2' }
  assert.equal((await OA.authenticateOperator(r(null), { enabled: true, verify, env })).error, 'operator_identity_required')
  assert.equal((await OA.authenticateOperator(r('forged'), { enabled: true, verify, env })).error, 'operator_identity_required')
  assert.equal((await OA.authenticateOperator(r('other'), { enabled: true, verify, env })).error, 'operator_not_authorized')
  assert.equal((await OA.authenticateOperator(r('good'), { enabled: true, verify, env: {} })).error, 'operator_not_authorized') // unset allowlist = nobody
  assert.deepEqual(await OA.authenticateOperator(r('good'), { enabled: true, verify, env }), { ok: true, uid: 'opUid1', operator: 'fb-opUid1' })
})

test('both operator billing routes: 401 without the admin token, 404 with it (switched off), nothing written', async () => {
  const mem = new MemoryStore(); setStore(mem)
  await mem.set(SUBSCRIPTIONS, UID, verifiedRecord())
  const before = JSON.stringify((await mem.get(SUBSCRIPTIONS, UID)).data)
  for (const route of [recheckRoute, reviewRoute]) {
    const body = JSON.stringify({ uid: UID, operator: 'forged-name', reason: 'test reason', operationId: 'op_syn_route_1', paymentId: PAY, resolution: 'keep_access' })
    const noAuth = await route.POST(new Request('https://example.invalid/x', { method: 'POST', body }))
    assert.equal(noAuth.status, 401)
    const off = await route.POST(new Request('https://example.invalid/x', { method: 'POST', body, headers: { authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` } }))
    assert.equal(off.status, 404)
  }
  assert.equal(JSON.stringify((await mem.get(SUBSCRIPTIONS, UID)).data), before)
})
