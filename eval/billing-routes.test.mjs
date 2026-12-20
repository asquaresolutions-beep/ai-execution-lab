// eval/billing-routes.test.mjs   (billing-safety, CodeRabbit review of 8cd2e60)
//
// Route-level tests of the REAL /billing/upgrade, /billing/cancel and /billing/subscribe
// handlers (via eval/hooks.mjs: "@/" alias), with:
//   • `next/server` → eval/shims/next-server-shim.mjs (see that file for why),
//   • `@/lib/trustseal/account` → eval/shims/trustseal-account-shim.mjs (uid from a header),
//   • the store = an in-process MemoryStore (STORE_FILE unset),
//   • fetch MOCKED as a synthetic Razorpay (no network; every call recorded).
// Synthetic ids/keys only. Requires Node ≥ 22.15 (module.registerHooks).
//
// Run: node --test --import ./eval/hooks.mjs eval/billing-routes.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now needs Razorpay to confirm the
// first payment (lib/billing/first-payment.ts → GET /v1/invoices?subscription_id, GET /v1/payments/:id).
// The fake Razorpay now also serves those two read endpoints (eval/shims/first-payment-fixtures.mjs); the
// tests whose replacement Razorpay reports PAID now also record that paid invoice + captured payment.
// No assertion changed.
import { providerEvidence } from './shims/first-payment-fixtures.mjs'

const SHIMS = {
  'next/server': new URL('./shims/next-server-shim.mjs', import.meta.url).href,
  '@/lib/trustseal/account': new URL('./shims/trustseal-account-shim.mjs', import.meta.url).href,
  // CHANGED 2026-12-19 (completion integration branch): lift the paid-checkout pause for this
  // suite only, so the billing-safety logic is reached (see the shim's header). The real
  // module's pause is asserted ON below; the pause behaviour is tested in test-trustseal-billing-pause.
  '@/lib/billing/pause': new URL('./shims/billing-pause-off-shim.mjs', import.meta.url).href,
}
registerHooks({ resolve(specifier, context, nextResolve) { return SHIMS[specifier] ? { url: SHIMS[specifier], shortCircuit: true } : nextResolve(specifier, context) } })

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^FIREBASE_/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_syn_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_syn_biz_m'
process.env.CRON_SECRET = 'synthetic-cron-secret'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_routes_only'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS } = await imp('lib/billing/model.ts')
const upgrade = await imp('app/api/trustseal/billing/upgrade/route.ts')
const cancel = await imp('app/api/trustseal/billing/cancel/route.ts')
const subscribe = await imp('app/api/trustseal/billing/subscribe/route.ts')
const cron = await imp('app/api/cron/billing-reconcile/route.ts')
const webhook = await imp('app/api/trustseal/webhooks/razorpay/route.ts')
const { BILLING_EVENTS } = await imp('lib/billing/model.ts')
const { createHmac } = await import('node:crypto')

// CHANGED 2026-12-19: the suite runs with the pause lifted (shim); the REAL module must still pause.
test('integration: the real lib/billing/pause module keeps paid checkout PAUSED', async () => {
  const real = await imp('lib/billing/pause.ts')
  assert.equal(real.PAID_BILLING_PAUSED, true)
  const shim = await import(SHIMS['@/lib/billing/pause'])
  assert.equal(shim.PAID_BILLING_PAUSED, false)
})

const UID = 'user_syn_route'
const DAY = 86400_000
const NOW = Date.now()

/** Synthetic Razorpay behind a mocked global fetch. */
function razorpay() {
  const subs = new Map(); let seq = 0
  const rz = { subs, calls: [], onPatch: null, onCancel: null, evidence: providerEvidence() }
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'
    rz.calls.push(`${method} ${u.pathname}`)
    const fx = rz.evidence.handle(url, method); if (fx) return fx // first-payment evidence reads
    const m = u.pathname.match(/^\/v1\/subscriptions(?:\/([^/]+))?(\/cancel)?$/)
    if (!m) return new Response('{}', { status: 404 })
    const [, id, isCancel] = m
    if (method === 'POST' && !id) {
      const body = JSON.parse(init.body); const sid = `sub_syn_route_${++seq}`
      subs.set(sid, { id: sid, plan_id: body.plan_id, status: 'created', paid_count: 0, notes: body.notes, short_url: `https://checkout.example.test/${sid}`, expire_by: body.expire_by })
      return Response.json(subs.get(sid))
    }
    const r = subs.get(id)
    if (!r) return new Response('{}', { status: 404 })
    if (method === 'GET') return Response.json(r)
    if (method === 'PATCH') { if (rz.onPatch) await rz.onPatch(id); r.plan_id = JSON.parse(init.body).plan_id; return Response.json(r) }
    if (method === 'POST' && isCancel) {
      if (rz.onCancel) await rz.onCancel(id)
      if (JSON.parse(init.body).cancel_at_cycle_end === 0 && r.status === 'created' && r.paid_count === 0) r.status = 'cancelled'
      return Response.json(r)
    }
    return new Response('{}', { status: 400 })
  }
  return rz
}

const req = (body) => new Request('http://local.test/x', { method: 'POST', headers: { 'x-test-uid': UID, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
const activePro = (over = {}) => ({ id: UID, accountId: UID, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: 'plan_syn_pro_m', currentStart: NOW - DAY, currentEnd: NOW + 29 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: NOW, ...over })
async function freshStore(record) { const s = new MemoryStore(); setStore(s); if (record) await s.set(SUBSCRIPTIONS, UID, record); return s }
const getSub = async (s) => (await s.get(SUBSCRIPTIONS, UID))?.data ?? null

test('upgrade (decision 5): unresolved reactivation → 409, NO Razorpay call, record untouched', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true, replacementIntent: { operationId: 'op_syn', state: 'creating', razorpaySubscriptionId: null, shortUrl: null, razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', replacesSubscriptionId: 'sub_syn_A', createdAt: NOW, updatedAt: NOW } }))
  const rz = razorpay(); const before = JSON.stringify(await getSub(s))
  const res = await upgrade.POST(req())
  assert.equal(res.status, 409); assert.equal((await res.json()).error, 'reactivation_pending')
  assert.equal(rz.calls.length, 0); assert.equal(JSON.stringify(await getSub(s)), before)
})

test('upgrade (decision 5): cancellation scheduled → 409, NO Razorpay call, record untouched', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  const rz = razorpay(); const before = JSON.stringify(await getSub(s))
  const res = await upgrade.POST(req())
  assert.equal(res.status, 409); assert.equal((await res.json()).error, 'cancel_scheduled')
  assert.equal(rz.calls.length, 0); assert.equal(JSON.stringify(await getSub(s)), before)
})

test('upgrade: normal path → PATCH once, record becomes Business monthly', async () => {
  const s = await freshStore(activePro())
  const rz = razorpay(); rz.subs.set('sub_syn_A', { id: 'sub_syn_A', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } })
  const res = await upgrade.POST(req())
  assert.equal(res.status, 200); assert.deepEqual(await res.json(), { ok: true, plan: 'business' })
  assert.deepEqual(rz.calls, ['PATCH /v1/subscriptions/sub_syn_A'])
  const d = await getSub(s); assert.equal(d.plan, 'business'); assert.equal(d.razorpayPlanId, 'plan_syn_biz_m')
})

test('upgrade (I5): record moves to another subscription during the PATCH → 409, never "business"', async () => {
  const s = await freshStore(activePro())
  const rz = razorpay(); rz.subs.set('sub_syn_A', { id: 'sub_syn_A', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } })
  rz.onPatch = async () => { await s.set(SUBSCRIPTIONS, UID, activePro({ razorpaySubscriptionId: 'sub_syn_B' })) }
  const res = await upgrade.POST(req())
  assert.equal(res.status, 409); assert.equal((await res.json()).error, 'upgrade_target_changed')
  const d = await getSub(s); assert.equal(d.razorpaySubscriptionId, 'sub_syn_B'); assert.equal(d.plan, 'pro')
})

test('cancel (M16): record moves to another subscription during the cancel → 409, the other one is NOT flagged', async () => {
  const s = await freshStore(activePro())
  const rz = razorpay(); rz.subs.set('sub_syn_A', { id: 'sub_syn_A', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } })
  rz.onCancel = async () => { await s.set(SUBSCRIPTIONS, UID, activePro({ razorpaySubscriptionId: 'sub_syn_B' })) }
  const res = await cancel.POST(req())
  assert.equal(res.status, 409); assert.equal((await res.json()).error, 'subscription_changed')
  const d = await getSub(s); assert.equal(d.razorpaySubscriptionId, 'sub_syn_B'); assert.equal(d.cancelAtCycleEnd, false)
})

test('cancel: normal path → flag set on the confirmed subscription', async () => {
  const s = await freshStore(activePro())
  const rz = razorpay(); rz.subs.set('sub_syn_A', { id: 'sub_syn_A', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } })
  const res = await cancel.POST(req())
  assert.equal(res.status, 200)
  assert.equal((await getSub(s)).cancelAtCycleEnd, true)
})

test('subscribe (I4): concurrent double submit → exactly one checkout URL; the loser is cancelled at Razorpay', async () => {
  const s = await freshStore(null)
  const rz = razorpay()
  const [a, b] = await Promise.all([subscribe.POST(req({ interval: 'monthly', plan: 'pro' })), subscribe.POST(req({ interval: 'monthly', plan: 'pro' }))])
  const bodies = [await a.json(), await b.json()]
  const ok = bodies.filter((x) => x.shortUrl)
  assert.equal(ok.length, 1, `exactly one URL returned: ${JSON.stringify(bodies)}`)
  const d = await getSub(s)
  assert.equal(d.razorpaySubscriptionId, ok[0].subscriptionId)
  for (const [id, r] of rz.subs) if (id !== d.razorpaySubscriptionId) assert.equal(r.status, 'cancelled')
  for (const r of rz.subs.values()) assert.ok(r.expire_by > Math.floor(NOW / 1000) + 47 * 3600, 'expire_by ≈ now + 48 h')
})

test('subscribe (I4): repeat for the same plan reuses the pending checkout (no second create)', async () => {
  const s = await freshStore(null)
  const rz = razorpay()
  const first = await (await subscribe.POST(req({ interval: 'monthly', plan: 'pro' }))).json()
  const again = await (await subscribe.POST(req({ interval: 'monthly', plan: 'pro' }))).json()
  assert.equal(again.subscriptionId, first.subscriptionId); assert.equal(again.reused, true)
  assert.equal(rz.calls.filter((c) => c === 'POST /v1/subscriptions').length, 1)
  assert.ok(await getSub(s))
})

test('cron (R2-8): many review warnings cost ONE bounded report write, not one per account', async () => {
  const s = await freshStore(null)
  const rz = razorpay()
  for (let i = 0; i < 5; i++) {
    const uid = `user_syn_cron${i}`, sid = `sub_syn_cron${i}`
    await s.set(SUBSCRIPTIONS, uid, activePro({ id: uid, accountId: uid, razorpaySubscriptionId: sid }))
    rz.subs.set(sid, { id: sid, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: 'user_syn_SOMEONE_ELSE' } }) // identity mismatch → review
  }
  const before = (await s.query('error_reports')).length
  const res = await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
  assert.equal(res.status, 200)
  const reports = (await s.query('error_reports')).slice(before).map((r) => r.data).filter((r) => r.scope === 'cron.billing_reconcile.review')
  assert.equal(reports.length, 1, `one coalesced report, got ${reports.length}`)
  assert.equal(reports[0].meta.warnings.length, 5)
  assert.ok(reports[0].meta.warnings.every((w) => w.skipped === 'identity_mismatch'))
})

test('R2-11: a review warning keyed by event id is written ONCE, however many deliveries report it', async () => {
  const s = await freshStore(null)
  const { reportError } = await imp('lib/observability/errors.ts')
  await Promise.all([1, 2, 3].map(() => reportError('webhook.razorpay.review', new Error('unmapped_plan (reported on redelivery)'), { severity: 'warning', dedupeKey: 'review:evt_syn_dup' })))
  const rows = (await s.query('error_reports')).filter((r) => r.data.scope === 'webhook.razorpay.review')
  assert.equal(rows.length, 1)
  const route = (await import('node:fs')).readFileSync(new URL('../app/api/trustseal/webhooks/razorpay/route.ts', import.meta.url), 'utf8')
  // R3-6 (tightened): both review paths key by event id AND reason through ONE helper
  assert.equal((route.match(/dedupeKey: reviewKey\(event\.eventId, /g) || []).length, 2, 'both review paths use the (event, reason) key')
  assert.match(route, /function reviewKey\(eventId: string, reason: string\): string \{\s*return `review:\$\{eventId\}:\$\{reason\}`/)
})

test('webhook (M14 / R2-21): a duplicate carrying an UNREPORTED review is reported once and marked, through the real route', async () => {
  const s = await freshStore(activePro({ plan: 'free', razorpayPlanId: 'plan_syn_unknown' }))
  razorpay()
  const eventId = 'evt_syn_m14_route'
  // the original delivery's commit landed (plan downgraded, warning recorded) but its response was lost
  await s.set(BILLING_EVENTS, eventId, { id: eventId, type: 'subscription.activated', subscriptionId: 'sub_syn_A', accountId: UID, payloadDigest: 'd', receivedAt: NOW, processed: true, status: 'processed', result: 'applied:active;review=unmapped_plan', attempts: 1, processedAt: NOW, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  const body = JSON.stringify({ entity: 'event', event: 'subscription.activated', created_at: Math.floor(NOW / 1000), payload: { subscription: { entity: { id: 'sub_syn_A', plan_id: 'plan_syn_unknown', status: 'active', notes: { uid: UID } } } } })
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body, 'utf8').digest('hex')
  const deliver = () => webhook.POST(new Request('http://local.test/api/trustseal/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId, 'content-type': 'application/json' }, body }))
  const [a, b] = await Promise.all([deliver(), deliver()]) // two concurrent redeliveries
  assert.deepEqual([await a.json(), await b.json()], [{ ok: true, duplicate: true }, { ok: true, duplicate: true }])
  const reviews = (await s.query('error_reports')).filter((r) => r.data.scope === 'webhook.razorpay.review')
  assert.equal(reviews.length, 1, 'reported exactly once')
  assert.equal(reviews[0].id, `review:${eventId}:unmapped_plan`) // R3-6: keyed by event AND reason
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unmapped_plan;reported$/)
  const again = await deliver()
  assert.deepEqual(await again.json(), { ok: true, duplicate: true })
  assert.equal((await s.query('error_reports')).filter((r) => r.data.scope === 'webhook.razorpay.review').length, 1, 'an ordinary duplicate does not repeat it')
})

// ── CodeRabbit review 6174053323 on 117929c: R3-5 (warning durability) / R3-6 (reason-specific dedupe) ──
/** Make the error_reports store fail while `ctl.fail` is true (the subscription store keeps working). */
function failingReports(s) {
  const ctl = { fail: true }
  const create = s.create.bind(s), set = s.set.bind(s)
  s.create = async (c, id, d) => { if (c === 'error_reports' && ctl.fail) throw new Error('UNAVAILABLE (synthetic error_reports)'); return create(c, id, d) }
  s.set = async (c, id, d) => { if (c === 'error_reports' && ctl.fail) throw new Error('UNAVAILABLE (synthetic error_reports)'); return set(c, id, d) }
  return ctl
}
function signedDelivery(eventId, payload) {
  const body = JSON.stringify(payload)
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body, 'utf8').digest('hex')
  return () => webhook.POST(new Request('http://local.test/api/trustseal/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId, 'content-type': 'application/json' }, body }))
}
const reviewRows = async (s, eventId) => (await s.query('error_reports')).filter((r) => r.data.scope === 'webhook.razorpay.review' && r.data.meta?.eventId === eventId)

test('webhook (R3-5): a review warning that could NOT be stored is never marked reported; Razorpay redelivers until it is', async () => {
  const s = await freshStore(activePro({ plan: 'free', razorpayPlanId: 'plan_syn_unknown' }))
  razorpay()
  const ctl = failingReports(s)
  const eventId = 'evt_syn_r35'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: Math.floor(NOW / 1000), payload: { subscription: { entity: { id: 'sub_syn_A', plan_id: 'plan_syn_unknown', status: 'active', notes: { uid: UID } } } } })
  const first = await deliver() // applied with ;review=unmapped_plan, but the warning cannot be stored
  assert.equal(first.status, 500, 'non-2xx: the warning is not durable yet, so Razorpay must redeliver')
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unmapped_plan$/, 'the pending review marker is KEPT')
  assert.equal((await reviewRows(s, eventId)).length, 0)
  const second = await deliver() // duplicate path, store still failing
  assert.equal(second.status, 500)
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unmapped_plan$/, 'still not marked')
  ctl.fail = false
  const res = await Promise.all([deliver(), deliver(), deliver()]) // concurrent redeliveries once the store recovers
  for (const r of res) assert.deepEqual(await r.json(), { ok: true, duplicate: true })
  assert.equal((await reviewRows(s, eventId)).length, 1, 'stored exactly once')
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unmapped_plan;reported$/, 'marked exactly once')
})

test('webhook (R3-5): a deferred event whose warning could not be stored is redelivered (non-2xx), then reported', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  razorpay()
  const ctl = failingReports(s)
  const eventId = 'evt_syn_r35_def'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: Math.floor(NOW / 1000), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } } } } })
  const first = await deliver()
  assert.equal(first.status, 500)
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.status, 'deferred', 'kept durably')
  ctl.fail = false
  const again = await deliver()
  assert.equal(again.status, 200)
  assert.equal((await reviewRows(s, eventId)).length, 1)
})

test('webhook (R3-6): a CHANGED review reason for the same event is reported, not suppressed by the older key', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true })) // the stored subscription does NOT renew
  razorpay()
  const eventId = 'evt_syn_r36'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: Math.floor(NOW / 1000), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } } } } })
  const first = await (await deliver()).json()
  assert.equal(first.decision, 'unexpected_subscription')
  await s.set(SUBSCRIPTIONS, UID, activePro({ cancelAtCycleEnd: false })) // cancel withdrawn: the same event is now a possible double charge
  const [a, b] = await Promise.all([deliver(), deliver()]) // concurrent redeliveries, same NEW reason
  assert.deepEqual([(await a.json()).decision, (await b.json()).decision], ['concurrent_subscription', 'concurrent_subscription'])
  const rows = await reviewRows(s, eventId)
  assert.deepEqual(rows.map((r) => r.data.meta.decision).sort(), ['concurrent_subscription', 'unexpected_subscription'], 'one record per reason')
  assert.deepEqual(rows.map((r) => r.id).sort(), [`review:${eventId}:concurrent_subscription`, `review:${eventId}:unexpected_subscription`])
})

test('webhook (R3-6): first delivery and a redelivery of the SAME reason share one record (stored, marking lost)', async () => {
  const s = await freshStore(activePro({ plan: 'free', razorpayPlanId: 'plan_syn_unknown' }))
  razorpay()
  const eventId = 'evt_syn_r36_same'
  // the first delivery stores its warning, but marking the ledger row reported fails once
  const commit = s.commitAtomic.bind(s); let failMark = true
  s.commitAtomic = async (ws) => { if (failMark && ws.some((w) => w.collection === BILLING_EVENTS && w.id === eventId && String(w.data?.result ?? '').endsWith(';reported'))) { failMark = false; throw new Error('UNAVAILABLE (synthetic mark)') } return commit(ws) }
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: Math.floor(NOW / 1000), payload: { subscription: { entity: { id: 'sub_syn_A', plan_id: 'plan_syn_unknown', status: 'active', notes: { uid: UID } } } } })
  assert.equal((await deliver()).status, 200, 'the warning IS stored: acknowledged')
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unmapped_plan$/, 'marking failed: still pending')
  assert.deepEqual(await (await deliver()).json(), { ok: true, duplicate: true })
  assert.equal((await reviewRows(s, eventId)).length, 1, 'the redelivery deduplicates with the first record (same key)')
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unmapped_plan;reported$/)
})

test('cron (R3-4 follow-up): a replay that could not run is still a named warning, with the heal kept', async () => {
  const s = await freshStore(null)
  const rz = razorpay()
  const uid = 'user_syn_cron_replay', sid = 'sub_syn_cron_replay'
  await s.set(SUBSCRIPTIONS, uid, activePro({ id: uid, accountId: uid, razorpaySubscriptionId: sid, currentEnd: NOW + 10 * DAY }))
  rz.subs.set(sid, { id: sid, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 2, notes: { uid }, current_start: Math.floor(NOW / 1000), current_end: Math.floor((NOW + 30 * DAY) / 1000) }) // drift → heal
  const query = s.query.bind(s)
  s.query = async (c, q) => { if (c === BILLING_EVENTS) throw new Error('UNAVAILABLE (synthetic deferred-row query)'); return query(c, q) }
  const before = (await s.query('error_reports')).length
  const res = await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
  s.query = query
  assert.equal(res.status, 200)
  const d = (await s.get(SUBSCRIPTIONS, uid)).data
  assert.equal(d.currentEnd, Math.floor((NOW + 30 * DAY) / 1000) * 1000, 'the heal is committed')
  const reports = (await s.query('error_reports')).slice(before).map((r) => r.data).filter((r) => r.scope === 'cron.billing_reconcile.review')
  assert.equal(reports.length, 1)
  const w = reports[0].meta.warnings.find((x) => x.uid === uid)
  assert.ok(w, 'the failed replay is a warning')
  assert.equal(w.what, 'deferred event replay failed (retried next run)')
  assert.match(String(w.error), /UNAVAILABLE/)
})

// ── CodeRabbit review 6175735383 on d13be62: R4-2 (adoption audit durability) / R4-3 (deferred warnings) ──
const sec = (ms) => Math.floor(ms / 1000)
const auditRows = async (s, uid) => (await s.query('audit_log')).filter((r) => r.data.subject === uid)

test('cron (R4-2): an adoption followed by a failed read stays adopted, is audited ONCE, and is never reported as a failed account', async () => {
  const uid = 'user_syn_r42', oldSid = 'sub_syn_r42_old', newSid = 'sub_syn_r42_new'
  const s = await freshStore(null)
  const rz = razorpay()
  await s.set(SUBSCRIPTIONS, uid, activePro({ id: uid, accountId: uid, razorpaySubscriptionId: oldSid, cancelAtCycleEnd: true, replacementIntent: { operationId: 'op_syn_r42', state: 'awaiting_payment', razorpaySubscriptionId: newSid, shortUrl: null, razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', replacesSubscriptionId: oldSid, createdAt: NOW - 3600_000, updatedAt: NOW - 3600_000 } }))
  rz.subs.set(newSid, { id: newSid, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid, op: 'op_syn_r42' }, current_start: sec(NOW - 60_000), current_end: sec(NOW + 30 * DAY) })
  rz.evidence.pay(newSid, 49900, { at: NOW - 60_000 }) // CHANGED 2026-12-19: Razorpay's paid invoice + captured payment
  // the FIRST subscription read after the adoption commit fails (store blip)
  const commit = s.commitAtomic.bind(s), readV = s.getVersioned.bind(s); let armed = false, hits = 0
  s.commitAtomic = async (ws) => { const r = await commit(ws); if (r && ws.some((w) => w.collection === SUBSCRIPTIONS && w.data?.razorpaySubscriptionId === newSid)) armed = true; return r }
  s.getVersioned = async (c, id) => { if (armed && c === SUBSCRIPTIONS) { armed = false; hits++; throw new Error('UNAVAILABLE (synthetic post-adoption read)') } return readV(c, id) }
  const before = (await s.query('error_reports')).length
  const res = await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
  assert.equal(res.status, 200)
  assert.equal(hits, 1, 'setup: the post-adoption read failed once')
  assert.equal((await s.get(SUBSCRIPTIONS, uid)).data.razorpaySubscriptionId, newSid, 'the adoption is committed')
  const audits = await auditRows(s, uid)
  assert.equal(audits.length, 1, 'exactly one audit record for the adoption (no second generic reconcile audit)')
  assert.equal(audits[0].id, `billing-adopt:${uid}:${newSid}`)
  assert.equal(audits[0].data.meta.replacement, 'adopted')
  const reports = (await s.query('error_reports')).slice(before).map((r) => r.data).filter((r) => r.scope === 'cron.billing_reconcile.review')
  const w = reports.flatMap((r) => r.meta.warnings).find((x) => x.uid === uid)
  assert.ok(w, 'the unfinished replay is named')
  assert.notEqual(w.what, 'account reconcile failed (isolated; retried next run)', 'the adoption is never reported as a failed account')
  assert.equal(w.replacement, 'adopted')
  // a second run (store healthy) adds no audit record
  const res2 = await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
  assert.equal(res2.status, 200)
  assert.equal((await auditRows(s, uid)).length, 1, 'duplicate runs never duplicate the audit')
})

test('webhook + cron (R4-3): a deferred event whose warning was lost is reported by the cron replay BEFORE the redelivery, once', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true })) // stored sub_syn_A does not renew
  const rz = razorpay()
  const ctl = failingReports(s)
  const eventId = 'evt_syn_r43_cron'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: sec(NOW), current_end: sec(NOW + 30 * DAY), notes: { uid: UID } } } } })
  const first = await deliver()
  assert.equal(first.status, 500, 'deferred, its warning could not be stored')
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.status, 'deferred')
  // before Razorpay redelivers, the account moves to sub_syn_X and the cron replays its kept row
  await s.set(SUBSCRIPTIONS, UID, activePro({ razorpaySubscriptionId: 'sub_syn_X', currentEnd: NOW + 29 * DAY }))
  rz.subs.set('sub_syn_X', { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID }, current_start: sec(NOW), current_end: sec(NOW + 30 * DAY) })
  ctl.fail = false
  const res = await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
  assert.equal(res.status, 200)
  const led = (await s.get(BILLING_EVENTS, eventId)).data
  assert.equal(led.processed, true, 'the cron replayed the row')
  assert.match(led.result, /review=unexpected_subscription;reported/, 'the carried warning was stored and marked')
  assert.deepEqual((await reviewRows(s, eventId)).map((r) => r.id), [`review:${eventId}:unexpected_subscription`], 'stored once, under the shared key')
  const again = await deliver() // Razorpay's redelivery of the earlier 500
  assert.deepEqual(await again.json(), { ok: true, duplicate: true })
  assert.equal((await reviewRows(s, eventId)).length, 1, 'no second record')
})

test('webhook (R4-3): a CHANGED reason after a lost warning — the redelivery stores BOTH reasons', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  razorpay()
  const ctl = failingReports(s)
  const eventId = 'evt_syn_r43_changed'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } } } } })
  assert.equal((await deliver()).status, 500, 'unexpected_subscription, warning lost')
  ctl.fail = false
  await s.set(SUBSCRIPTIONS, UID, activePro({ cancelAtCycleEnd: false })) // cancel withdrawn → now a possible double charge
  const again = await deliver()
  assert.equal(again.status, 200)
  assert.equal((await again.json()).decision, 'concurrent_subscription')
  assert.deepEqual((await reviewRows(s, eventId)).map((r) => r.id).sort(), [`review:${eventId}:concurrent_subscription`, `review:${eventId}:unexpected_subscription`], 'the older, never-stored reason is not lost')
  const led = (await s.get(BILLING_EVENTS, eventId)).data
  assert.equal(led.status, 'deferred', 'the payment event itself is still kept (not discarded)')
  assert.equal((led.result.match(/;reported/g) || []).length, 2, 'each reason marked reported once')
})

// ── added after the review-5 mutation check: survivors closed at route level ──
const activatedX = { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID } } } } }
/** Make ONE error_reports key fail while `ctl.fail` is true. */
function failingReportKey(s, key) {
  const ctl = { fail: true }
  const create = s.create.bind(s)
  s.create = async (c, id, d) => { if (c === 'error_reports' && id === key && ctl.fail) throw new Error('UNAVAILABLE (synthetic error_reports key)'); return create(c, id, d) }
  return ctl
}

test('webhook (R4-3): a duplicate carrying TWO unstored reasons stores and marks BOTH', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  razorpay()
  const eventId = 'evt_syn_r43_dup2'
  // the row was processed (e.g. by a replay without a reporter) with two reasons still unstored
  await s.set(BILLING_EVENTS, eventId, { id: eventId, type: 'subscription.activated', subscriptionId: 'sub_syn_X', accountId: UID, payloadDigest: 'd', receivedAt: NOW, processed: true, status: 'processed', result: 'noop:replacement_pending;review=unexpected_subscription;review=concurrent_subscription', attempts: 3, processedAt: NOW, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  const res = await signedDelivery(eventId, activatedX)()
  assert.deepEqual(await res.json(), { ok: true, duplicate: true })
  assert.deepEqual((await reviewRows(s, eventId)).map((r) => r.id).sort(), [`review:${eventId}:concurrent_subscription`, `review:${eventId}:unexpected_subscription`], 'every pending reason is stored')
  assert.equal(((await s.get(BILLING_EVENTS, eventId)).data.result.match(/;reported/g) || []).length, 2, 'each marked once')
})

test('webhook (R4-3): when only ONE of two reasons can be stored, only THAT reason is marked', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  razorpay()
  const eventId = 'evt_syn_r43_partial'
  const all = failingReports(s)
  const deliver = signedDelivery(eventId, activatedX)
  assert.equal((await deliver()).status, 500, 'setup: unexpected_subscription, warning lost')
  all.fail = false
  const one = failingReportKey(s, `review:${eventId}:concurrent_subscription`)
  await s.set(SUBSCRIPTIONS, UID, activePro({ cancelAtCycleEnd: false })) // → concurrent_subscription
  const again = await deliver()
  assert.equal(again.status, 500, 'one warning is still not durable: redeliver')
  assert.deepEqual((await reviewRows(s, eventId)).map((r) => r.id), [`review:${eventId}:unexpected_subscription`])
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'deferred:concurrent_subscription;review=unexpected_subscription;reported', 'the stored reason is marked, the unstored one stays pending')
  one.fail = false
  assert.equal((await deliver()).status, 200)
  assert.equal((await reviewRows(s, eventId)).length, 2)
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'deferred:concurrent_subscription;reported;review=unexpected_subscription;reported')
})

test('cron (R4-3): a replayed warning the store REFUSES stays pending (never marked), and the next run stores it once', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  const rz = razorpay()
  const ctl = failingReports(s)
  const eventId = 'evt_syn_r43_cron_fail'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: sec(NOW), current_end: sec(NOW + 30 * DAY), notes: { uid: UID } } } } })
  assert.equal((await deliver()).status, 500, 'setup: deferred, warning lost')
  await s.set(SUBSCRIPTIONS, UID, activePro({ razorpaySubscriptionId: 'sub_syn_X', currentEnd: NOW + 29 * DAY }))
  rz.subs.set('sub_syn_X', { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID }, current_start: sec(NOW), current_end: sec(NOW + 30 * DAY) })
  const cronRun = () => cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
  assert.equal((await cronRun()).status, 200) // the store still refuses error_reports
  const led = (await s.get(BILLING_EVENTS, eventId)).data
  assert.equal(led.processed, true, 'the cron replayed the row')
  assert.match(led.result, /;review=unexpected_subscription$/, 'NOT marked: the warning was not stored')
  assert.equal((await reviewRows(s, eventId)).length, 0)
  ctl.fail = false
  assert.equal((await cronRun()).status, 200)
  assert.match((await s.get(BILLING_EVENTS, eventId)).data.result, /;review=unexpected_subscription;reported$/)
  assert.equal((await reviewRows(s, eventId)).length, 1, 'stored once')
  assert.deepEqual(await (await deliver()).json(), { ok: true, duplicate: true })
  assert.equal((await reviewRows(s, eventId)).length, 1, 'the redelivery adds nothing')
})

test('webhook (R4-3): CONCURRENT duplicates never mark a reason neither of them stored', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  razorpay()
  const eventId = 'evt_syn_r43_dup_conc'
  await s.set(BILLING_EVENTS, eventId, { id: eventId, type: 'subscription.activated', subscriptionId: 'sub_syn_X', accountId: UID, payloadDigest: 'd', receivedAt: NOW, processed: true, status: 'processed', result: 'noop:replacement_pending;review=unexpected_subscription;review=concurrent_subscription', attempts: 3, processedAt: NOW, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  const one = failingReportKey(s, `review:${eventId}:concurrent_subscription`)
  const deliver = signedDelivery(eventId, activatedX)
  const res = await Promise.all([deliver(), deliver()])
  assert.deepEqual(res.map((r) => r.status), [500, 500], 'the second reason is not durable yet: redeliver')
  assert.deepEqual((await reviewRows(s, eventId)).map((r) => r.id), [`review:${eventId}:unexpected_subscription`])
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'noop:replacement_pending;review=unexpected_subscription;reported;review=concurrent_subscription', 'only the stored reason is marked')
  one.fail = false
  assert.deepEqual(await (await deliver()).json(), { ok: true, duplicate: true })
  assert.equal(((await s.get(BILLING_EVENTS, eventId)).data.result.match(/;reported/g) || []).length, 2)
})

// ── CodeRabbit review 6192828385 on bf983b5: R5-1 / R5-2 (warning processing), R5-4 (plan id), R5-5 (atomic adoption) ──
/** Record every error_reports write ATTEMPT (id), in order, below any failure wrapper installed later. */
function reportAttempts(s) {
  const ids = []
  const create = s.create.bind(s)
  s.create = async (c, id, d) => { if (c === 'error_reports') ids.push(id); return create(c, id, d) }
  return ids
}

test('webhook (R5-1): a duplicate whose FIRST pending reason cannot be stored still stores and marks the second, then answers retryable', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  razorpay()
  const eventId = 'evt_syn_r51'
  await s.set(BILLING_EVENTS, eventId, { id: eventId, type: 'subscription.activated', subscriptionId: 'sub_syn_X', accountId: UID, payloadDigest: 'd', receivedAt: NOW, processed: true, status: 'processed', result: 'noop:replacement_pending;review=unexpected_subscription;review=concurrent_subscription', attempts: 3, processedAt: NOW, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  const one = failingReportKey(s, `review:${eventId}:unexpected_subscription`) // the FIRST reason's write fails
  const attempts = reportAttempts(s)
  const deliver = signedDelivery(eventId, activatedX)
  const res = await deliver()
  assert.equal(res.status, 500)
  assert.deepEqual(await res.json(), { error: 'review_not_recorded', retryable: true }, 'retryable: one reason is not durable yet')
  assert.deepEqual(attempts, [`review:${eventId}:unexpected_subscription`, `review:${eventId}:concurrent_subscription`], 'EVERY pending reason was attempted, in order')
  assert.deepEqual((await reviewRows(s, eventId)).map((r) => r.id), [`review:${eventId}:concurrent_subscription`], 'the second reason is stored despite the first failing')
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'noop:replacement_pending;review=unexpected_subscription;review=concurrent_subscription;reported', 'only the stored reason is marked')
  one.fail = false
  assert.deepEqual(await (await deliver()).json(), { ok: true, duplicate: true })
  assert.deepEqual(attempts, [`review:${eventId}:unexpected_subscription`, `review:${eventId}:concurrent_subscription`, `review:${eventId}:unexpected_subscription`], 'the redelivery retries ONLY the unstored reason (the stored one is never re-reported)')
  assert.equal((await reviewRows(s, eventId)).length, 2)
  assert.equal(((await s.get(BILLING_EVENTS, eventId)).data.result.match(/;reported/g) || []).length, 2)
})

test('webhook (R5-2): a reason ALREADY stored and marked is never reported again — an error_reports outage cannot make the redelivery a 500', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true })) // the stored subscription does not renew → unexpected_subscription
  razorpay()
  const eventId = 'evt_syn_r52'
  const deliver = signedDelivery(eventId, activatedX)
  const first = await deliver()
  assert.equal(first.status, 200)
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'deferred:unexpected_subscription;reported', 'setup: deferred, its warning stored and marked')
  const attempts = reportAttempts(s)
  const healthy = await deliver() // the deferred row is re-processed: same reason, already reported
  assert.equal(healthy.status, 200)
  assert.deepEqual(attempts, [], 'no write is attempted for a reason that is already reported')
  const ctl = failingReports(s)
  const again = await deliver() // the same redelivery while error_reports is unavailable
  assert.equal(again.status, 200, 'nothing is pending: the outage is irrelevant')
  assert.deepEqual(await again.json(), { ok: true, deferred: true, decision: 'unexpected_subscription' })
  assert.deepEqual(attempts, [])
  ctl.fail = false
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'deferred:unexpected_subscription;reported', 'the ledger marker is unchanged')
  assert.equal((await reviewRows(s, eventId)).length, 1, 'one record')
})

test('webhook (R5-2): the delivery\'s OWN new reason is stored and worded as its own; a carried one is worded as carried', async () => {
  const s = await freshStore(activePro({ plan: 'free', razorpayPlanId: 'plan_syn_unknown' }))
  razorpay()
  const eventId = 'evt_syn_r52_own'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: 'sub_syn_A', plan_id: 'plan_syn_unknown', status: 'active', paid_count: 1, notes: { uid: UID } } } } })
  assert.equal((await deliver()).status, 200)
  const own = await reviewRows(s, eventId)
  assert.deepEqual(own.map((r) => [r.id, r.data.message]), [[`review:${eventId}:unmapped_plan`, 'unmapped Razorpay plan id']], 'the new reason (pending in the committed row) is stored, worded as this delivery\'s own')
  assert.equal((await s.get(BILLING_EVENTS, eventId)).data.result, 'applied:active;review=unmapped_plan;reported')
  // a reason carried from an earlier delivery whose warning was lost is worded as carried
  const s2 = await freshStore(activePro({ cancelAtCycleEnd: true }))
  const ctl = failingReports(s2)
  const eventId2 = 'evt_syn_r52_carried'
  const deliver2 = signedDelivery(eventId2, activatedX)
  assert.equal((await deliver2()).status, 500, 'setup: unexpected_subscription, warning lost')
  ctl.fail = false
  await s2.set(SUBSCRIPTIONS, UID, activePro({ cancelAtCycleEnd: false })) // → concurrent_subscription now
  assert.equal((await deliver2()).status, 200)
  const msgs = Object.fromEntries((await reviewRows(s2, eventId2)).map((r) => [r.data.meta.review, r.data.message]))
  assert.deepEqual(msgs, { concurrent_subscription: 'subscription event refused: concurrent_subscription', unexpected_subscription: 'unexpected_subscription (carried from an earlier delivery)' })
})

test('cron (R5-4): a warning stored by the cron replay carries the event plan id in its metadata', async () => {
  const s = await freshStore(activePro({ cancelAtCycleEnd: true }))
  const rz = razorpay()
  const ctl = failingReports(s)
  const eventId = 'evt_syn_r54'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: sec(NOW), current_end: sec(NOW + 30 * DAY), notes: { uid: UID } } } } })
  assert.equal((await deliver()).status, 500, 'setup: deferred, warning lost')
  await s.set(SUBSCRIPTIONS, UID, activePro({ razorpaySubscriptionId: 'sub_syn_X', currentEnd: NOW + 29 * DAY }))
  rz.subs.set('sub_syn_X', { id: 'sub_syn_X', plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid: UID }, current_start: sec(NOW), current_end: sec(NOW + 30 * DAY) })
  ctl.fail = false
  assert.equal((await cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))).status, 200)
  const rows = await reviewRows(s, eventId)
  assert.equal(rows.length, 1, 'setup: stored by the replay')
  assert.equal(rows[0].data.meta.via, 'replay')
  assert.equal(rows[0].data.meta.planId, 'plan_syn_pro_m', 'the replayed warning names the plan, like the webhook path')
})

/** A replacement checkout of `uid` that Razorpay reports PAID (adoptable by the cron). */
async function adoptableAccount(tag) {
  const uid = `user_syn_r55${tag}`, oldSid = `sub_syn_r55${tag}_old`, newSid = `sub_syn_r55${tag}_new`
  const s = await freshStore(null)
  const rz = razorpay()
  await s.set(SUBSCRIPTIONS, uid, activePro({ id: uid, accountId: uid, razorpaySubscriptionId: oldSid, cancelAtCycleEnd: true, replacementIntent: { operationId: `op_syn_r55${tag}`, state: 'awaiting_payment', razorpaySubscriptionId: newSid, shortUrl: null, razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', replacesSubscriptionId: oldSid, createdAt: NOW - 3600_000, updatedAt: NOW - 3600_000 } }))
  rz.subs.set(newSid, { id: newSid, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, notes: { uid, op: `op_syn_r55${tag}` }, current_start: sec(NOW - 60_000), current_end: sec(NOW + 30 * DAY) })
  rz.evidence.pay(newSid, 49900, { at: NOW - 60_000 }) // CHANGED 2026-12-19: Razorpay's paid invoice + captured payment
  return { s, rz, uid, oldSid, newSid, auditId: `billing-adopt:${uid}:${newSid}` }
}
const cronRun = () => cron.GET(new Request('http://local.test/api/cron/billing-reconcile', { headers: { authorization: 'Bearer synthetic-cron-secret' } }))
/** Record the writes of every commitAtomic batch (collection, id, subscription id written). */
function batchLog(s) {
  const batches = []
  const commit = s.commitAtomic.bind(s)
  s.commitAtomic = async (ws) => { batches.push(ws.map((w) => ({ c: w.collection, id: w.id, sid: w.data?.razorpaySubscriptionId }))); return commit(ws) }
  return batches
}

test('cron (R5-5): the adoption and its audit entry are written in the SAME commitAtomic batch', async () => {
  const { s, uid, newSid, auditId } = await adoptableAccount('a')
  const batches = batchLog(s)
  assert.equal((await cronRun()).status, 200)
  assert.equal((await s.get(SUBSCRIPTIONS, uid)).data.razorpaySubscriptionId, newSid, 'setup: adopted')
  const withAudit = batches.filter((b) => b.some((w) => w.c === 'audit_log' && w.id === auditId))
  assert.equal(withAudit.length, 1, 'the adoption audit entry is written by exactly one batch')
  assert.ok(withAudit[0].some((w) => w.c === SUBSCRIPTIONS && w.id === uid && w.sid === newSid), 'that batch IS the adoption (the subscription write to the new id)')
  const firstAdoption = batches.findIndex((b) => b.some((w) => w.c === SUBSCRIPTIONS && w.id === uid && w.sid === newSid))
  assert.equal(batches[firstAdoption], withAudit[0], 'no earlier batch adopted without the audit')
  assert.equal((await auditRows(s, uid)).length, 1)
})

test('cron (R5-5): a REJECTED adoption batch persists neither the adoption nor its audit; the next run commits both, once', async () => {
  const { s, uid, oldSid, newSid, auditId } = await adoptableAccount('b')
  const ctl = { reject: true }; let rejected = 0
  const commit = s.commitAtomic.bind(s)
  s.commitAtomic = async (ws) => {
    if (ctl.reject && ws.some((w) => w.collection === SUBSCRIPTIONS && w.data?.razorpaySubscriptionId === newSid)) { rejected++; throw new Error('ABORTED (synthetic rejected batch)') }
    return commit(ws)
  }
  assert.equal((await cronRun()).status, 200, 'the failing account is isolated')
  assert.ok(rejected >= 1, 'setup: the adoption batch was rejected')
  const d = (await s.get(SUBSCRIPTIONS, uid)).data
  assert.equal(d.razorpaySubscriptionId, oldSid, 'the adoption is NOT persisted')
  assert.equal(d.replacementIntent?.razorpaySubscriptionId, newSid, 'the intent is kept for the retry')
  assert.equal((await auditRows(s, uid)).length, 0, 'the audit entry is NOT persisted either')
  assert.equal(await s.get('audit_log', auditId), null)
  ctl.reject = false
  assert.equal((await cronRun()).status, 200)
  assert.equal((await s.get(SUBSCRIPTIONS, uid)).data.razorpaySubscriptionId, newSid, 'the retry adopts')
  const audits = await auditRows(s, uid)
  assert.deepEqual(audits.map((r) => r.id), [auditId], 'and audits it exactly once')
})

test('webhook (R5-5): an adoption by its own webhook writes the subscription, ledger row and audit in ONE batch; a rejected batch persists none', async () => {
  const { s, uid, oldSid, newSid, auditId } = await adoptableAccount('w')
  const eventId = 'evt_syn_r55w'
  const deliver = signedDelivery(eventId, { entity: 'event', event: 'subscription.activated', created_at: sec(NOW), payload: { subscription: { entity: { id: newSid, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: sec(NOW - 60_000), current_end: sec(NOW + 30 * DAY), notes: { uid, op: 'op_syn_r55w' } } } } })
  const ctl = { reject: true }
  const batches = []
  const commit = s.commitAtomic.bind(s)
  s.commitAtomic = async (ws) => {
    batches.push(ws.map((w) => ({ c: w.collection, id: w.id, sid: w.data?.razorpaySubscriptionId })))
    if (ctl.reject && ws.some((w) => w.collection === SUBSCRIPTIONS && w.data?.razorpaySubscriptionId === newSid)) throw new Error('ABORTED (synthetic rejected batch)')
    return commit(ws)
  }
  const first = await deliver()
  assert.equal(first.status, 500, 'rejected: Razorpay must redeliver')
  assert.equal((await s.get(SUBSCRIPTIONS, uid)).data.razorpaySubscriptionId, oldSid, 'not adopted')
  assert.equal(await s.get('audit_log', auditId), null, 'not audited')
  assert.notEqual((await s.get(BILLING_EVENTS, eventId))?.data?.processed, true, 'the ledger row is not processed (redelivery re-processes it)')
  ctl.reject = false
  const again = await deliver()
  assert.equal(again.status, 200)
  assert.equal((await s.get(SUBSCRIPTIONS, uid)).data.razorpaySubscriptionId, newSid, 'adopted by the redelivery')
  const adoption = batches.filter((b) => b.some((w) => w.c === SUBSCRIPTIONS && w.id === uid && w.sid === newSid))
  const committed = adoption[adoption.length - 1]
  assert.ok(committed.some((w) => w.c === 'audit_log' && w.id === auditId) && committed.some((w) => w.c === BILLING_EVENTS && w.id === eventId), 'subscription + ledger row + audit in one batch')
  assert.equal(batches.filter((b) => b.some((w) => w.c === 'audit_log')).length, adoption.length, 'the audit is never written outside an adoption batch')
  assert.deepEqual((await auditRows(s, uid)).map((r) => r.id), [auditId], 'audited exactly once')
})
