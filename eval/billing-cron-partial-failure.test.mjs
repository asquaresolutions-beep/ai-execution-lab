// TrustSeal billing (PR #138 F11) — through the REAL billing-reconcile cron route: the refund sweep and the
// operator-operation recovery run independently (a failure of one never skips the other) and the
// response reflects incomplete work. MemoryStore behind a fault-injecting wrapper, synthetic Razorpay
// (GET only), synthetic ids and secrets, no network. Paid billing stays PAUSED (not shimmed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|RAZORPAY_|NEXT_PUBLIC_RAZORPAY|CRON_SECRET|ADMIN_API_TOKEN|TRUSTSEAL_BILLING_OPERATOR_UIDS)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_f11'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret-f11'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.CRON_SECRET = 'synthetic-cron-secret-f11'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS, REFUND_CHECKS, OPERATOR_OPS } = await imp('lib/billing/model.ts')
const { PAID_BILLING_PAUSED } = await imp('lib/billing/pause.ts')
const cron = await imp('app/api/cron/billing-reconcile/route.ts')

const DAY = 86_400_000
const NOW = Math.floor(Date.now() / 1000) * 1000
const UID = 'user_syn_f11', SID = 'sub_syn_f11', PAY = 'pay_syn_f11', INV = 'inv_syn_f11'
const sec = (ms) => Math.floor(ms / 1000)

function record() {
  const e = { kind: 'renewal', subscriptionId: SID, invoiceId: INV, paymentId: PAY, amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', periodStart: NOW - 2 * DAY, periodEnd: NOW + 28 * DAY, verifiedAt: NOW - 2 * DAY, priceSource: 'plan' }
  return {
    id: UID, accountId: UID, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: SID, razorpayPlanId: 'plan_syn_pro_m',
    currentStart: NOW - 2 * DAY, currentEnd: NOW + 28 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_prev', lastEventAt: NOW - 2 * DAY, updatedAt: NOW - 2 * DAY,
    lastPeriodVerified: e, verifiedPeriods: [{ ...e, previousEnd: NOW - 2 * DAY, previousStart: NOW - 32 * DAY, previousPlan: 'pro', previousInterval: 'monthly', previousPlanId: 'plan_syn_pro_m' }],
  }
}
function razorpay() {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    if (u.hostname !== 'api.razorpay.com') throw new Error('unexpected host')
    if (method !== 'GET') throw new Error('write to Razorpay attempted')
    const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
    if (u.pathname === `/v1/payments/${PAY}/refunds`) return J({ entity: 'collection', count: 0, items: [] })
    if (u.pathname === `/v1/subscriptions/${SID}`) return J({ id: SID, status: 'active', plan_id: 'plan_syn_pro_m', notes: { uid: UID }, current_start: sec(NOW - 2 * DAY), current_end: sec(NOW + 28 * DAY), cancel_at_cycle_end: false })
    return J({ error: {} }, 404)
  }
}
/** A MemoryStore whose `fail(method, collection)` call throws; every call is counted per collection. */
async function faultyStore(fail) {
  const m = new MemoryStore()
  await m.set(SUBSCRIPTIONS, UID, record())
  const seen = []
  const s = new Proxy(m, {
    get(target, prop) {
      const v = target[prop]
      if (typeof v !== 'function') return v
      return async (...args) => {
        seen.push(`${String(prop)} ${args[0]}`)
        if (fail(String(prop), args[0])) throw new Error(`synthetic ${String(prop)} failure on ${args[0]}`)
        return v.apply(target, args)
      }
    },
  })
  setStore(s)
  return seen
}
const call = () => cron.GET(new Request('https://example.invalid/api/cron/billing-reconcile', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }))

test('a failing refund sweep does not skip operator recovery; the response reports incomplete work (500)', async () => {
  assert.equal(PAID_BILLING_PAUSED, true)
  razorpay()
  const seen = await faultyStore((method, c) => method === 'get' && c === REFUND_CHECKS)
  const res = await call()
  const body = await res.json()
  assert.equal(res.status, 500)
  assert.equal(body.ok, false)
  assert.deepEqual(body.incomplete, ['refunds_failed'])
  assert.ok(seen.some((x) => x === `query ${OPERATOR_OPS}`), 'operator recovery still ran')
  assert.equal(typeof body.scanned, 'number') // the account sweep's aggregate counts are still reported
  assert.ok(!JSON.stringify(body).includes(UID), 'aggregate labels only, no account ids')
})

test('a failing operator recovery does not hide the refund sweep result; the response reports it', async () => {
  razorpay()
  const seen = await faultyStore((method, c) => method === 'query' && c === OPERATOR_OPS)
  const res = await call()
  const body = await res.json()
  assert.equal(res.status, 500)
  assert.equal(body.ok, false)
  assert.deepEqual(body.incomplete, ['operator_recovery_failed'])
  assert.ok(seen.some((x) => x === `get ${REFUND_CHECKS}`), 'the refund sweep ran')
})

test('a complete run answers ok: true with the unchanged response shape', async () => {
  razorpay()
  await faultyStore(() => false)
  const res = await call()
  const body = await res.json()
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.deepEqual(Object.keys(body).sort(), ['healed', 'ok', 'periodVerification', 'planConflicts', 'scanned'])
})
