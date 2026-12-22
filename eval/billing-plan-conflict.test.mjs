// Release 1 — plan-conflict observability through the REAL routes (parity with Phase 1).
// The reconcile cron (CRON_SECRET-gated) returns aggregate plan-conflict counts only and lists open
// conflicts in one review warning (internal account id, tiers, mode, time; no email, payment or secret
// data); the webhook route flags a newly recorded conflict for review without changing its public
// response; every conflict is audited once and resolved only by valid plan evidence. MemoryStore, a
// synthetic Razorpay (GET only), synthetic ids, no network; paid billing stays PAUSED (not shimmed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createHmac } from 'node:crypto'

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|RAZORPAY_|NEXT_PUBLIC_RAZORPAY|CRON_SECRET)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_r1conflict'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret-r1conflict'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_syn_biz_m'
process.env.CRON_SECRET = 'synthetic-cron-secret-r1conflict'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_r1conflict_only'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS, BILLING_EVENTS, AUDIT_LOG, deriveEntitlement } = await imp('lib/billing/model.ts')
const { PAID_BILLING_PAUSED } = await imp('lib/billing/pause.ts')
const cron = await imp('app/api/cron/billing-reconcile/route.ts')
const webhook = await imp('app/api/trustseal/webhooks/razorpay/route.ts')

const DAY = 86_400_000
const sec = (ms) => Math.floor(ms / 1000)
const NOW = Date.now()
const UID = 'user_syn_r1conflict', SID = 'sub_syn_r1conflict'
const EMAIL = 'owner-syn@example.invalid'

function razorpay() {
  const subs = new Map(); const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    calls.push(`${method} ${u.pathname}`)
    if (u.hostname !== 'api.razorpay.com') throw new Error('unexpected host')
    if (method !== 'GET') throw new Error('a write to Razorpay is never allowed here')
    // CHANGED 2026-12-22 (renewal payment verification): the synthetic Razorpay also answers the two
    // documented read endpoints the renewal check uses: the subscription's invoice for its CURRENT cycle
    // (billing_start / billing_end, paid at the catalog price of its plan) and that invoice's captured payment.
    if (u.pathname === '/v1/invoices') {
      const s = subs.get(u.searchParams.get('subscription_id'))
      const items = s ? [{ id: `inv_rz_${s.id}_${s.current_start}`, entity: 'invoice', subscription_id: s.id, status: 'paid', payment_id: `pay_rz_${s.id}_${s.current_start}`, amount_paid: PRICE[s.plan_id], currency: 'INR', billing_start: s.current_start, billing_end: s.current_end }] : []
      return Response.json({ entity: 'collection', count: items.length, items })
    }
    const pm = u.pathname.match(/^\/v1\/payments\/pay_rz_(.+)_(\d+)$/)
    if (pm) {
      const s = subs.get(pm[1])
      return s ? Response.json({ id: `pay_rz_${s.id}_${pm[2]}`, entity: 'payment', status: 'captured', captured: true, invoice_id: `inv_rz_${s.id}_${pm[2]}`, amount: PRICE[s.plan_id], currency: 'INR', amount_refunded: 0 }) : new Response('{}', { status: 404 })
    }
    // CHANGED 2026-12-22 (B1, Release 1): the synthetic Razorpay also serves the plan entity (GET
    // /v1/plans/:id) at the plan's price, as the real Razorpay does. A renewal is no longer verified on
    // the catalog price when the plan cannot be read, so without this endpoint the valid evidence of
    // this scenario would (correctly) stay pending.
    const pl = u.pathname.match(/^\/v1\/plans\/([^/]+)$/)
    if (pl) {
      const id = decodeURIComponent(pl[1])
      return PRICE[id] ? Response.json({ id, entity: 'plan', period: 'monthly', interval: 1, item: { amount: PRICE[id], currency: 'INR' } }) : new Response('{}', { status: 404 })
    }
    const m = u.pathname.match(/^\/v1\/subscriptions\/([^/]+)$/)
    const r = m && subs.get(m[1])
    return r ? Response.json(r) : new Response('{}', { status: 404 })
  }
  return { subs, calls }
}
const businessRecord = (over = {}) => ({
  id: UID, accountId: UID, plan: 'business', interval: 'monthly', status: 'active', razorpayCustomerId: null,
  razorpaySubscriptionId: SID, razorpayPlanId: 'plan_syn_biz_m', currentStart: NOW - 10 * DAY, currentEnd: NOW + 20 * DAY,
  cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_r0', lastEventAt: NOW - 10 * DAY, updatedAt: NOW - 10 * DAY, ...over,
})
const PRICE = { plan_syn_pro_m: 49900, plan_syn_biz_m: 199900 }
// CHANGED 2026-12-22 (renewal payment verification): the synthetic subscription is on its NEXT cycle
// (it starts where the stored period ends, 30 days), a renewal the provider can evidence; the old cycle
// (stored start, 60-day end) would now be held as unverifiable.
const rzSub = (planId, over = {}) => ({ id: SID, entity: 'subscription', plan_id: planId, status: 'active', paid_count: 2, notes: { uid: UID }, current_start: sec(NOW + 20 * DAY), current_end: sec(NOW + 50 * DAY), cancel_at_cycle_end: false, ...over })
async function freshStore(record) {
  const s = new MemoryStore(); setStore(s)
  if (record) await s.set(SUBSCRIPTIONS, UID, record)
  await s.set('ts_accounts', UID, { uid: UID, email: EMAIL }) // an email exists in the store; it must never be reported
  return s
}
const cronReq = (auth) => new Request('http://local.test/api/cron/billing-reconcile', { headers: auth ? { authorization: auth } : {} })
const runCron = async () => { const r = await cron.GET(cronReq(`Bearer ${process.env.CRON_SECRET}`)); assert.equal(r.status, 200); return { text: await r.clone().text(), body: await r.json() } }
const rec = async (s) => (await s.get(SUBSCRIPTIONS, UID))?.data ?? null
const reports = async (s, scope) => (await s.query('error_reports')).map((r) => r.data).filter((r) => r.scope === scope)
const auditsOf = async (s, prefix) => (await s.query(AUDIT_LOG)).map((r) => ({ id: r.id, ...r.data })).filter((a) => String(a.action).startsWith(prefix))

test('paid billing stays PAUSED (the real module; not shimmed here)', () => { assert.equal(PAID_BILLING_PAUSED, true) })

test('cron: requires CRON_SECRET — no / wrong bearer → 401, no Razorpay call, no write', async () => {
  const s = await freshStore(businessRecord())
  const rz = razorpay(); rz.subs.set(SID, rzSub('plan_syn_pro_m'))
  const before = JSON.stringify(await rec(s))
  for (const auth of [null, 'Bearer wrong-secret', 'Basic abc', `Bearer ${process.env.CRON_SECRET}x`]) {
    const r = await cron.GET(cronReq(auth))
    assert.equal(r.status, 401)
    assert.deepEqual(await r.json(), { error: 'unauthorized' })
  }
  assert.equal(rz.calls.length, 0)
  assert.equal(JSON.stringify(await rec(s)), before)
  assert.equal((await s.query(AUDIT_LOG)).length, 0)
  assert.equal((await s.query('error_reports')).length, 0)
})

test('cron: an earned Business record on a Pro id is NOT downgraded; counted, warned (internal id only), audited once, then resolved by valid evidence', async () => {
  const s = await freshStore(businessRecord())
  const rz = razorpay(); rz.subs.set(SID, rzSub('plan_syn_pro_m'))
  const r1 = await runCron()
  // CHANGED 2026-12-22: the response also carries the aggregate period-verification counts (counts only)
  assert.deepEqual(r1.body, { ok: true, scanned: 1, healed: 1, planConflicts: { open: 1, detected: 1, resolved: 0, auditPending: 0 }, periodVerification: { verified: 0, pending: 0, mismatch: 0, exhausted: 0 } })
  assert.ok(!r1.text.includes(UID) && !r1.text.includes(EMAIL), 'the response carries counts only')
  const d = await rec(s)
  assert.equal(d.plan, 'business'); assert.equal(d.currentEnd, NOW + 20 * DAY); assert.equal(d.planConflict.mode, 'reduce_only')
  assert.equal(deriveEntitlement(d, NOW).plan, 'business')
  const w = await reports(s, 'cron.billing_reconcile.plan_conflict')
  assert.equal(w.length, 1); assert.equal(w[0].severity, 'warning')
  assert.equal(w[0].meta.accounts.length, 1)
  assert.deepEqual(Object.keys(w[0].meta.accounts[0]).sort(), ['detectedAt', 'mode', 'newlyDetected', 'seenTier', 'storedTier', 'uid'])
  assert.equal(w[0].meta.accounts[0].uid, UID)
  assert.ok(!JSON.stringify(w).includes(EMAIL) && !/pay_|cust_|secret|amount/i.test(JSON.stringify(w)))
  assert.equal((await auditsOf(s, 'billing.plan_conflict')).length, 1)
  assert.equal(rz.calls.every((c) => c.startsWith('GET ')), true)

  const r2 = await runCron()
  assert.deepEqual(r2.body.planConflicts, { open: 1, detected: 0, resolved: 0, auditPending: 0 })
  assert.equal((await auditsOf(s, 'billing.plan_conflict')).length, 1, 'no duplicate audit entry')

  rz.subs.set(SID, rzSub('plan_syn_biz_m'))
  const r3 = await runCron()
  assert.deepEqual(r3.body.planConflicts, { open: 0, detected: 0, resolved: 1, auditPending: 0 })
  const d3 = await rec(s)
  assert.equal(d3.plan, 'business'); assert.equal(d3.currentEnd, sec(NOW + 50 * DAY) * 1000); assert.equal(d3.planConflict.resolvedBy, 'reconcile')
  assert.equal((await auditsOf(s, 'billing.plan_conflict_resolved')).length, 1)
  const r4 = await runCron()
  assert.deepEqual(r4.body.planConflicts, { open: 0, detected: 0, resolved: 0, auditPending: 0 })
})

test('cron: a consistent renewal reports zero conflicts and no warning', async () => {
  const s = await freshStore(businessRecord())
  const rz = razorpay(); rz.subs.set(SID, rzSub('plan_syn_biz_m'))
  const r = await runCron()
  assert.deepEqual(r.body.planConflicts, { open: 0, detected: 0, resolved: 0, auditPending: 0 })
  assert.equal((await reports(s, 'cron.billing_reconcile.plan_conflict')).length, 0)
})

test('webhook: a charge on a Pro id for an earned Business record → review flag + audit; public response unchanged; no renew audit', async () => {
  const s = await freshStore(businessRecord())
  razorpay()
  const body = JSON.stringify({ entity: 'event', event: 'subscription.charged', created_at: sec(NOW), payload: {
    subscription: { entity: { id: SID, plan_id: 'plan_syn_pro_m', status: 'active', current_start: sec(NOW), current_end: sec(NOW + 30 * DAY), notes: { uid: UID } } },
    payment: { entity: { id: 'pay_syn_r1c', amount: 49900, currency: 'INR', status: 'captured' } },
  } })
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex')
  const res = await webhook.POST(new Request('http://local.test/api/trustseal/webhooks/razorpay', { method: 'POST', body, headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_syn_r1c1' } }))
  assert.equal(res.status, 200)
  const out = await res.json()
  assert.deepEqual(Object.keys(out).sort(), ['applied', 'ok', 'status'])
  const d = await rec(s)
  assert.equal(d.plan, 'business'); assert.equal(d.currentEnd, NOW + 20 * DAY); assert.equal(d.planConflict.source, 'webhook')
  const ledger = (await s.get(BILLING_EVENTS, 'evt_syn_r1c1')).data
  assert.equal(ledger.processed, true); assert.equal(ledger.result, 'applied:active;review=plan_conflict')
  const w = await reports(s, 'webhook.razorpay.review')
  assert.equal(w.length, 1); assert.equal(w[0].meta.reason, 'plan_conflict'); assert.equal(w[0].meta.subject, UID)
  assert.ok(!JSON.stringify(w).includes(EMAIL) && !JSON.stringify(w).includes('pay_syn'))
  const a = await auditsOf(s, 'billing.plan_conflict')
  assert.equal(a.length, 1); assert.equal(a[0].meta.eventId, 'evt_syn_r1c1')
  assert.equal((await auditsOf(s, 'billing.renew')).length, 0, 'a conflict-only write is not a renewal')

  // the cron keeps reporting it
  const rz = razorpay(); rz.subs.set(SID, rzSub('plan_syn_pro_m'))
  const r = await runCron()
  assert.deepEqual(r.body.planConflicts, { open: 1, detected: 0, resolved: 0, auditPending: 0 })
  assert.equal((await auditsOf(s, 'billing.plan_conflict')).length, 1)
})
