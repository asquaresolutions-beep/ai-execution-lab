// TrustSeal Billing — regression tests for the CodeRabbit review of PR #134 @ 8cd2e60
// (findings X1, I1–I15, O1, M10–M16 …; see ops CODERABBIT_8cd2e60_FINDINGS_MATRIX). Each block
// reproduces the reported defect against the REAL modules and asserts the fixed behaviour.
// Synthetic ids only; fake store + synthetic Razorpay; no network, no Firestore, no Razorpay.
// Requires Node ≥ 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review2.mjs
import { makeFakeStore, yieldTicks, barrier } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, isReviewDecision, REPLACEMENT_TTL_MS } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent, createPendingSubscription, casMutateSubscription, beginReplacementIntent, setCancelScheduled } from '../lib/billing/writer.ts'
import { RetryableStoreError } from '../lib/store/conditional-commit.ts'
import { reconcileAccount } from '../lib/billing/reconcile.ts'
import { runReactivation } from '../lib/billing/reactivation.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'
import { retireUnpaidCheckout } from '../lib/billing/retirement.ts'
import { createSubscription, checkoutExpireBy, CHECKOUT_AUTH_WINDOW_SEC } from '../lib/billing/razorpay.ts'
import { runCheckout } from '../lib/billing/checkout.ts'

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }

export const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const MIN = 60_000
const PLAN = 'plan_syn_pro_m', BIZ = 'plan_syn_biz_m'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: PLAN, RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: BIZ }
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' }, plan_syn_pro_y: { tier: 'pro', interval: 'yearly' }, plan_syn_biz_m: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const UID = 'user_syn_R2'

const evt = (event, eventId, { sub = 'sub_OLD', uid = UID, at = T, plan = PLAN, op, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: op ? { uid, op } : { uid }, ...over } } },
}, eventId)
const ingest = (s, e, extra = {}) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST, ...extra })
const getSub = async (s, uid = UID) => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null
const entitled = (d, ms) => deriveEntitlement(d, ms).active

/** Synthetic Razorpay: create / fetch / find / cancel, with knobs for failures and races. */
function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = {
    subs, calls: { create: 0, fetch: 0, find: 0, cancel: 0 }, timeoutNextCreate: false, fetchFails: false, cancelFails: false, onCancel: null,
    async createSubscription({ planId, uid, totalCount, operationId, expireBySec }) {
      rz.calls.create++; await yieldTicks(1)
      const id = `sub_syn_new_${++seq}`
      subs.set(id, { id, plan_id: planId, status: 'created', paid_count: 0, total_count: totalCount, notes: operationId ? { uid, op: operationId } : { uid }, short_url: `https://checkout.example.test/${id}`, current_start: null, current_end: null, expire_by: expireBySec ?? null })
      if (rz.timeoutNextCreate) { rz.timeoutNextCreate = false; return null }
      return { id, shortUrl: subs.get(id).short_url, planId, status: 'created', customerId: null }
    },
    async fetchSnapshot(id) {
      rz.calls.fetch++
      if (rz.fetchFails) throw new Error('synthetic fetch failure')
      const r = subs.get(id)
      return r ? { subscriptionId: id, status: r.status, uid: r.notes.uid ?? null, planId: r.plan_id, currentStart: r.current_start, currentEnd: r.current_end, cancelAtCycleEnd: false, operationId: r.notes.op ?? null, paidCount: r.paid_count, shortUrl: r.short_url } : null
    },
    async findByOperation({ planId, uid, operationId }) {
      rz.calls.find++
      for (const r of subs.values()) if (r.notes.op === operationId && r.notes.uid === uid && r.plan_id === planId) return { status: 'found', subscriptionId: r.id, shortUrl: r.short_url }
      return { status: 'not_found' }
    },
    async cancelSubscription(id) {
      rz.calls.cancel++
      if (rz.onCancel) await rz.onCancel(id)
      if (rz.cancelFails) return false
      const r = subs.get(id)
      if (!r) return false
      if (r.status === 'created' && r.paid_count === 0) { r.status = 'cancelled'; return true }
      return false
    },
    pay(id, startSec) { const r = subs.get(id); r.status = 'active'; r.paid_count = 1; r.current_start = MS(startSec); r.current_end = MS(startSec + 30 * DAY) },
    set(id, patch) { Object.assign(subs.get(id), patch) },
  }
  return rz
}
const ports = (rz, clock, extra = {}) => { let n = 0; return { createSubscription: rz.createSubscription, fetchSnapshot: rz.fetchSnapshot, findByOperation: rz.findByOperation, cancelSubscription: rz.cancelSubscription, newOperationId: () => `op_syn_${++n}`, now: () => clock.now, env: ENV, retry: FAST, ...extra } }

/** Paid Pro sub_OLD, cancel scheduled at cycle end. */
async function cancelScheduledAccount({ uid = UID, endSec = T + 30 * DAY, s = makeFakeStore() } = {}) {
  await createPendingSubscription(s, { uid, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `o_act_${uid}`, { uid, at: T + 1, current_end: endSec }))
  await ingest(s, evt('subscription.updated', `o_upd_${uid}`, { uid, at: T + 2 * DAY, cancel_at_cycle_end: 1, current_end: endSec }))
  return s
}
const oldSnap = (status, endSec, cancel = true) => async (id) => (id === 'sub_OLD' ? { subscriptionId: 'sub_OLD', status, uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(endSec), cancelAtCycleEnd: cancel, operationId: null, paidCount: 1 } : null)
const either = (rz, old) => async (id) => (id === 'sub_OLD' ? old(id) : rz.fetchSnapshot(id))

// ═══════════════════════ C1 · never silently discard a paid subscription ═══════════════════════
// X1: a PAYMENT of a superseded subscription is deferred + flagged, never adopted, never silent
{
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, razorpaySubscriptionId: 'sub_syn_B', supersededSubscriptions: [{ razorpaySubscriptionId: 'sub_syn_A', kind: 'unpaid_checkout', at: MS(T) }] }, result: null }), FAST)
  const pay = await ingest(s, evt('subscription.charged', 'x1_pay', { sub: 'sub_syn_A', at: T + 60 }))
  const led = await getLed(s, 'x1_pay')
  ok('X1: paid event of a superseded subscription → superseded_payment (review + deferred)', pay.decision === 'superseded_payment' && isReviewDecision(pay.decision) && pay.deferred === true)
  ok('X1: kept durably as deferred/unprocessed; record untouched (never adopted)', led.status === 'deferred' && led.processed === false && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_B')
  const again = await ingest(s, evt('subscription.charged', 'x1_pay', { sub: 'sub_syn_A', at: T + 60 }))
  ok('X1: a redelivery stays deferred + flagged (not acknowledged as a duplicate)', again.decision === 'superseded_payment' && again.deferred === true && again.duplicate === false)
  const nonPay = await ingest(s, evt('subscription.updated', 'x1_upd', { sub: 'sub_syn_A', at: T + 70 }))
  ok('X1: non-payment events of a superseded subscription stay silent no-ops', nonPay.decision === 'stale_subscription' && !nonPay.deferred && (await getLed(s, 'x1_upd')).processed === true)
}

// I11: halted is not an end — a halted replacement stays correlated; its recovery is adopted
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  const h = await ingest(s, evt('subscription.halted', 'i11_halt', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 100, op, paid_count: 0 }))
  ok('I11: halted (unpaid) expected replacement → replacement_pending, intent KEPT', h.decision === 'replacement_pending' && (await getSub(s)).replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1')
  const rec = await ingest(s, evt('subscription.charged', 'i11_recover', { sub: 'sub_syn_new_1', at: T + 4 * DAY, op, current_end: T + 34 * DAY, paid_count: 1 }))
  const d = await getSub(s)
  ok('I11: the recovery charge is ADOPTED (not refused as stale)', rec.decision === 'adopt_replacement' && d.razorpaySubscriptionId === 'sub_syn_new_1' && entitled(d, MS(T + 31 * DAY)))
}
{
  // paid then cancelled before our adoption (activation webhook lost) → adopted, never abandoned
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay()
  await runReactivation(s, UID, ports(rz, { now: MS(T + 3 * DAY) }))
  const op = (await getSub(s)).replacementIntent.operationId
  const c = await ingest(s, evt('subscription.cancelled', 'i11_paid_cancel', { sub: 'sub_syn_new_1', at: T + 5 * DAY, op, paid_count: 1, current_end: T + 33 * DAY }))
  const d = await getSub(s)
  ok('I11: an END event reporting paid_count ≥ 1 adopts (entitled for the paid period)', c.decision === 'adopt_replacement' && d.razorpaySubscriptionId === 'sub_syn_new_1' && entitled(d, MS(T + 32 * DAY)))
  const s2 = await cancelScheduledAccount(); const rz2 = fakeRazorpay()
  await runReactivation(s2, UID, ports(rz2, { now: MS(T + 3 * DAY) }))
  const op2 = (await getSub(s2)).replacementIntent.operationId
  const u = await ingest(s2, evt('subscription.cancelled', 'i11_unknown', { sub: 'sub_syn_new_1', at: T + 5 * DAY, op: op2 }))
  ok('I11: an END with unknown paid_count → replacement_pending (reconcile decides from the snapshot)', u.decision === 'replacement_pending' && (await getSub(s2)).replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1')
  // reconcile path: halted + unpaid snapshot waits; halted + paid adopts
  rz2.set('sub_syn_new_1', { status: 'halted' })
  const r1 = await reconcileAccount(s2, either(rz2, oldSnap('active', T + 30 * DAY)), UID, MS(T + 6 * DAY), RESOLVE, FAST, { finder: rz2.findByOperation })
  ok('I11: reconcile on a halted + unpaid snapshot → waiting (halted_unpaid), intent kept', r1.replacement === 'waiting' && r1.replacementReason === 'halted_unpaid' && (await getSub(s2)).replacementIntent !== null)
  rz2.set('sub_syn_new_1', { status: 'halted', paid_count: 1, current_start: MS(T + 4 * DAY), current_end: MS(T + 34 * DAY) })
  const r2 = await reconcileAccount(s2, either(rz2, oldSnap('active', T + 30 * DAY)), UID, MS(T + 7 * DAY), RESOLVE, FAST, { finder: rz2.findByOperation })
  ok('I11: reconcile on a halted + PAID snapshot → adopted', r2.replacement === 'adopted' && (await getSub(s2)).razorpaySubscriptionId === 'sub_syn_new_1')
}

// ═══════════ C2 · retire unpaid checkouts only after provider verification (I8, I2, M13) ═══════════
{
  // retireUnpaidCheckout: every branch
  const rz = fakeRazorpay()
  const mk = (patch) => { const id = `sub_syn_ret_${rz.subs.size + 1}`; rz.subs.set(id, { id, plan_id: PLAN, status: 'created', paid_count: 0, notes: { uid: UID }, short_url: null, current_start: null, current_end: null, ...patch }); return id }
  const P = { fetchSnapshot: rz.fetchSnapshot, cancelSubscription: (id, cae) => { rz.lastCae = cae; return rz.cancelSubscription(id) } }
  const a = mk({}); const ra = await retireUnpaidCheckout(a, P, UID)
  ok('I8 retire: created + unpaid → cancelled at Razorpay with cancel_at_cycle_end=false, re-read → retired', ra.status === 'retired' && ra.cancelledNow === true && rz.lastCae === false && rz.subs.get(a).status === 'cancelled')
  const c0 = rz.calls.cancel
  const b = mk({ status: 'authenticated' }); const rb = await retireUnpaidCheckout(b, P, UID)
  ok('I8 retire: authenticated (customer mid-authorisation) → unresolved, NOT cancelled', rb.status === 'unresolved' && rb.reason === 'authenticated' && rz.calls.cancel === c0)
  const c = mk({ status: 'active', paid_count: 1 }); const rc = await retireUnpaidCheckout(c, P, UID)
  ok('I8 retire: paid → "paid" (never retired, never cancelled)', rc.status === 'paid' && rz.calls.cancel === c0 && rz.subs.get(c).status === 'active')
  const d = mk({ status: 'cancelled' }); const rd = await retireUnpaidCheckout(d, P, UID)
  ok('I8 retire: already ended + unpaid → retired without a cancel call', rd.status === 'retired' && rd.cancelledNow === false && rz.calls.cancel === c0)
  const e = mk({ status: 'cancelled', paid_count: undefined }); const re = await retireUnpaidCheckout(e, P, UID)
  ok('I8 retire: ended with paid_count unknown → unresolved (potentially paid)', re.status === 'unresolved' && re.reason === 'paid_count_unknown')
  const f = mk({}); rz.cancelFails = true; const rf = await retireUnpaidCheckout(f, P, UID); rz.cancelFails = false
  ok('I8 retire: cancel fails → unresolved (cancel_failed), still open', rf.status === 'unresolved' && rf.reason === 'cancel_failed' && rz.subs.get(f).status === 'created')
  const g = mk({}); rz.onCancel = async (id) => { rz.pay(id, T + 5) } // a payment races the cancellation
  const rg = await retireUnpaidCheckout(g, P, UID); rz.onCancel = null
  ok('I8 retire: payment races the cancel → "paid" (the payment is never discarded)', rg.status === 'paid' && rg.snapshot.paidCount === 1)
  const h = mk({}); const okNoEnd = { fetchSnapshot: rz.fetchSnapshot, cancelSubscription: async () => true } // claims success, nothing changes
  const rh = await retireUnpaidCheckout(h, okNoEnd, UID)
  ok('I8 retire: cancel "succeeds" but the re-read is not ended → unresolved (response alone never trusted)', rh.status === 'unresolved' && rh.reason === 'not_ended_after_cancel')
  rz.fetchFails = true; const ri = await retireUnpaidCheckout(mk({}), P, UID); rz.fetchFails = false
  ok('I8 retire: read fails → unresolved, nothing cancelled', ri.status === 'unresolved' && ri.reason === 'fetch_failed')
  const j = mk({ notes: { uid: 'user_syn_OTHER' } }); const rj = await retireUnpaidCheckout(j, P, UID)
  ok("I8 retire: another account's subscription → unresolved (identity), never cancelled", rj.status === 'unresolved' && rj.reason === 'identity_mismatch' && rz.subs.get(j).status === 'created')
}
{
  // expire_by: 48 h authorisation window on every create (real client, mocked fetch)
  process.env.RAZORPAY_KEY_ID = 'synthetic_key_id_r2'; process.env.RAZORPAY_KEY_SECRET = 'synthetic_secret_r2'
  const real = globalThis.fetch; const bodies = []
  globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: 'sub_syn_x', status: 'created', short_url: 'https://checkout.example.test/x' }), { status: 200 }) }
  const t0 = Date.now()
  await createSubscription({ planId: PLAN, uid: UID, totalCount: 12 })
  await createSubscription({ planId: PLAN, uid: UID, totalCount: 12, operationId: 'op_syn_e', expireBySec: checkoutExpireBy(MS(T)) })
  globalThis.fetch = real
  ok('I8 expire_by: default = now + 48 h (UNIX seconds)', CHECKOUT_AUTH_WINDOW_SEC === 172800 && Math.abs(bodies[0].expire_by - (Math.floor(t0 / 1000) + 172800)) <= 5)
  ok('I8 expire_by: explicit value is sent verbatim', bodies[1].expire_by === T + 172800)
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay()
  await runReactivation(s, UID, ports(rz, { now: MS(T + 3 * DAY) }))
  ok('I8 expire_by: /reactivate creates with expire_by = intent time + 48 h', rz.subs.get('sub_syn_new_1').expire_by === T + 3 * DAY + 172800)
}
{
  // reconcile TTL retirement: cancel failure keeps the intent (flagged); a racing payment is adopted
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const atTtl = MS(T + 3 * DAY) + REPLACEMENT_TTL_MS + MIN
  rz.cancelFails = true
  const r1 = await reconcileAccount(s, either(rz, oldSnap('cancelled', T + 30 * DAY, false)), UID, atTtl, RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  const d1 = await getSub(s)
  ok('I8 reconcile: TTL + cancel failure → retire_unresolved, intent kept, old subscription NOT healed', r1.replacement === 'retire_unresolved' && r1.skipped === 'replacement_unknown' && d1.replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1' && d1.status === 'active')
  rz.cancelFails = false
  rz.onCancel = async (id) => { rz.pay(id, T + 10 * DAY) }
  const r2 = await reconcileAccount(s, either(rz, oldSnap('cancelled', T + 30 * DAY, false)), UID, atTtl + MIN, RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  rz.onCancel = null
  const d2 = await getSub(s)
  ok('I8 reconcile: a payment racing the TTL cancellation is ADOPTED (never discarded)', r2.replacement === 'adopted' && d2.razorpaySubscriptionId === 'sub_syn_new_1' && entitled(d2, MS(T + 31 * DAY)))
  // /reactivate on an expired replacement whose retirement is unresolved → 503, no create
  const s3 = await cancelScheduledAccount(); const rz3 = fakeRazorpay(); const c3 = { now: MS(T + 3 * DAY) }
  await runReactivation(s3, UID, ports(rz3, c3))
  c3.now += REPLACEMENT_TTL_MS + MIN; rz3.cancelFails = true
  const res = await runReactivation(s3, UID, ports(rz3, c3))
  ok('I8 /reactivate: expired replacement not retirable yet → 503 retryable, no second create', res.status === 503 && res.body.retryable === true && rz3.calls.create === 1)
}
{
  // I2: replacement id known (correlated) but no stored link → the snapshot's short_url is returned
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  rz.timeoutNextCreate = true
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  await ingest(s, evt('subscription.authenticated', 'i2_auth', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 30, op }))
  clock.now += 3 * MIN
  const r = await runReactivation(s, UID, ports(rz, clock))
  ok('I2: waiting replacement with no stored link → its Razorpay short_url is returned', r.status === 200 && r.body.pending === true && r.body.shortUrl === 'https://checkout.example.test/sub_syn_new_1' && rz.calls.create === 1)
  rz.set('sub_syn_new_1', { short_url: null })
  const r2 = await runReactivation(s, UID, ports(rz, clock))
  ok('I2: no link anywhere → 409 checkout_unavailable (retryable), never ok:true with a null link', r2.status === 409 && r2.body.error === 'checkout_unavailable' && r2.body.retryable === true)
}
{
  // M13: the replacement is adopted between the reconcile check and the response
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  const origGet = s.get.bind(s); let n = 0
  s.get = async (c, id) => { if (c === SUBSCRIPTIONS && ++n === 2) await ingest(s, evt('subscription.activated', 'm13_act', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 60, op, current_end: T + 33 * DAY })); return origGet(c, id) }
  clock.now += MIN
  const r = await runReactivation(s, UID, ports(rz, clock))
  s.get = origGet
  ok('M13: adopted meanwhile → reactivated:true with the adopted id (not pending/null)', r.status === 200 && r.body.reactivated === true && r.body.subscriptionId === 'sub_syn_new_1')
}

// ═══════════ C3 · /subscribe: one winner, reuse, no unverified retirement (I3, I4, M12) ═══════════
const coPorts = (s, rz, clock, { planId = PLAN, tier = 'pro' } = {}) => ({
  createSubscription: ({ expireBySec }) => rz.createSubscription({ planId, uid: UID, totalCount: 12, expireBySec }),
  persistPending: ({ id, customerId, expectPrevious }) => createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: id, razorpayPlanId: planId, razorpayCustomerId: customerId, plan: tier }, clock.now, FAST, { expectPrevious }),
  fetchSnapshot: rz.fetchSnapshot, cancelSubscription: rz.cancelSubscription, findByOperation: rz.findByOperation, now: () => clock.now, retry: FAST,
})
const coReq = (planId = PLAN, tier = 'pro') => ({ uid: UID, planId, tier, interval: 'monthly' })
{
  // I4: two concurrent requests, both read the same (empty) record → exactly ONE checkout returned
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const b = barrier(2); let n = 2
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && n > 0) { n--; await b() } }
  const rs = await Promise.all([runCheckout(s, coReq(), coPorts(s, rz, clock)), runCheckout(s, coReq(), coPorts(s, rz, clock))])
  s.hooks.afterRead = null
  const win = rs.filter((r) => r.status === 200), lose = rs.filter((r) => r.status === 409)
  const d = await getSub(s)
  const loserId = [...rz.subs.keys()].find((id) => id !== d.razorpaySubscriptionId)
  ok('I4: concurrent double checkout → exactly one 200 with a URL, one 409 checkout_in_progress with NO url', win.length === 1 && lose.length === 1 && win[0].body.shortUrl && !lose[0].body.shortUrl && lose[0].body.error === 'checkout_in_progress')
  ok('I4: the record holds the winner; the loser was cancelled at Razorpay (verified unpaid)', d.razorpaySubscriptionId === win[0].body.subscriptionId && rz.subs.size === 2 && rz.subs.get(loserId).status === 'cancelled')
  // sequential: a second request for the same plan REUSES the pending checkout
  const again = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('I4: a repeated checkout for the same plan reuses the pending checkout (no new Razorpay subscription)', again.status === 200 && again.body.reused === true && again.body.subscriptionId === d.razorpaySubscriptionId && rz.calls.create === 2)
}
{
  // I4: a different plan → the previous unpaid checkout is cancelled at Razorpay FIRST, then replaced
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const first = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  const biz = await runCheckout(s, coReq(BIZ, 'business'), coPorts(s, rz, clock, { planId: BIZ, tier: 'business' }))
  const d = await getSub(s)
  ok('I4: plan switch → previous checkout cancelled at Razorpay, new one returned, old one superseded', biz.status === 200 && rz.subs.get(first.body.subscriptionId).status === 'cancelled' && d.razorpaySubscriptionId === biz.body.subscriptionId && d.plan === 'business' && d.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === first.body.subscriptionId && x.kind === 'unpaid_checkout'))
  // previous checkout mid-authorisation → never cancelled, nothing new created
  rz.set(biz.body.subscriptionId, { status: 'authenticated' })
  const c0 = rz.calls.create
  const blocked = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('I4: previous checkout authenticated (customer mid-payment) → 409 checkout_unresolved, not cancelled, nothing created', blocked.status === 409 && blocked.body.error === 'checkout_unresolved' && rz.subs.get(biz.body.subscriptionId).status === 'authenticated' && rz.calls.create === c0)
  // previous checkout PAID (webhook not in yet) → never replaced
  rz.set(biz.body.subscriptionId, { status: 'active', paid_count: 1 })
  const paid = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('I4: previous checkout already paid → 409 checkout_completed, nothing created or cancelled', paid.status === 409 && paid.body.error === 'checkout_completed' && rz.calls.create === c0)
}
{
  // I4: the loser's cancellation cannot be confirmed → retire_pending recorded, new checkouts blocked, cron-style retry clears it
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const b = barrier(2); let n = 2
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && n > 0) { n--; await b() } }
  rz.cancelFails = true
  const rs = await Promise.all([runCheckout(s, coReq(), coPorts(s, rz, clock)), runCheckout(s, coReq(), coPorts(s, rz, clock))])
  s.hooks.afterRead = null
  const lose = rs.find((r) => r.status === 409); const d = await getSub(s)
  const loserId = [...rz.subs.keys()].find((id) => id !== d.razorpaySubscriptionId)
  ok('I4: loser cancel failed → retire_pending recorded (flagged for review), loser URL never returned', !lose.body.shortUrl && typeof lose.review === 'string' && d.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === loserId && x.kind === 'retire_pending'))
  const c0 = rz.calls.create
  const blocked = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('I4: while a retirement is unresolved → 409 checkout_unresolved, nothing created', blocked.status === 409 && blocked.body.error === 'checkout_unresolved' && rz.calls.create === c0)
  const pay = await ingest(s, evt('subscription.activated', 'i4_loser_paid', { sub: loserId, at: T + 30 }))
  ok('I4: a payment of the unresolved losing checkout → superseded_payment (kept + flagged, never adopted)', pay.decision === 'superseded_payment' && pay.deferred === true && (await getSub(s)).razorpaySubscriptionId === d.razorpaySubscriptionId)
}
{
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const b = barrier(2); let n = 2
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && n > 0) { n--; await b() } }
  rz.cancelFails = true
  await Promise.all([runCheckout(s, coReq(), coPorts(s, rz, clock)), runCheckout(s, coReq(), coPorts(s, rz, clock))])
  s.hooks.afterRead = null
  rz.cancelFails = false // Razorpay reachable again
  const r = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  const d = await getSub(s)
  ok('I4: once Razorpay confirms the loser cancelled, retire_pending resolves and the pending checkout is reused', r.status === 200 && r.body.reused === true && !d.supersededSubscriptions.some((x) => x.kind === 'retire_pending') && d.supersededSubscriptions.some((x) => x.kind === 'unpaid_checkout'))
}
{
  // I4: a payment races the loser's cancellation → never discarded (flagged + retire_pending)
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const b = barrier(2); let n = 2
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && n > 0) { n--; await b() } }
  rz.onCancel = async (id) => { rz.pay(id, T + 20) }
  const rs = await Promise.all([runCheckout(s, coReq(), coPorts(s, rz, clock)), runCheckout(s, coReq(), coPorts(s, rz, clock))])
  s.hooks.afterRead = null; rz.onCancel = null
  const lose = rs.find((r) => r.status === 409)
  ok('I4: payment raced the loser cancellation → reported for review, kept as retire_pending (not discarded)', /was paid/.test(lose.review ?? '') && (await getSub(s)).supersededSubscriptions.some((x) => x.kind === 'retire_pending'))
}
{
  // M12: a store read failure is never mistaken for "no subscription"
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const gv = s.getVersioned; s.getVersioned = async () => { throw new Error('store unavailable (synthetic)') }
  const r = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  s.getVersioned = gv
  ok('M12: store read fails → 503 store_unavailable (retryable) BEFORE any Razorpay create', r.status === 503 && r.body.retryable === true && rz.calls.create === 0)
}
{
  // I3: replacement paid before its TTL, webhook lost, old period over → /subscribe after the TTL ADOPTS it
  const s = await cancelScheduledAccount({ endSec: T + 5 * DAY }); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  await ingest(s, evt('subscription.cancelled', 'i3_old_end', { at: T + 5 * DAY, current_end: T + 5 * DAY }))
  rz.pay('sub_syn_new_1', T + 10 * DAY - 3600)
  clock.now = MS(T + 3 * DAY) + REPLACEMENT_TTL_MS + MIN
  const c0 = rz.calls.create
  const r = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  const d = await getSub(s)
  ok('I3: past the TTL a PAID replacement is adopted (provider-checked), never retired; no new checkout', r.status === 409 && r.body.error === 'already_subscribed' && d.razorpaySubscriptionId === 'sub_syn_new_1' && entitled(d, MS(T + 11 * DAY)) && rz.calls.create === c0)
}
{
  // I3: unpaid replacement past its TTL → retired at Razorpay first; if that fails nothing is created
  const s = await cancelScheduledAccount({ endSec: T + 5 * DAY }); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  await ingest(s, evt('subscription.cancelled', 'i3b_old_end', { at: T + 5 * DAY, current_end: T + 5 * DAY }))
  clock.now = MS(T + 3 * DAY) + REPLACEMENT_TTL_MS + MIN
  rz.cancelFails = true
  const c0 = rz.calls.create
  const r1 = await runCheckout(s, coReq(BIZ, 'business'), coPorts(s, rz, clock, { planId: BIZ, tier: 'business' }))
  ok('I3: expired replacement not retirable at Razorpay → 409 reactivation_pending, intent kept, nothing created', r1.status === 409 && r1.body.error === 'reactivation_pending' && (await getSub(s)).replacementIntent !== null && rz.calls.create === c0)
  rz.cancelFails = false
  const r2 = await runCheckout(s, coReq(BIZ, 'business'), coPorts(s, rz, clock, { planId: BIZ, tier: 'business' }))
  const d = await getSub(s)
  ok('I3: once cancelled at Razorpay the replacement is retired and the new checkout proceeds', r2.status === 200 && rz.subs.get('sub_syn_new_1').status === 'cancelled' && d.replacementIntent == null && d.razorpaySubscriptionId === r2.body.subscriptionId && d.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === 'sub_syn_new_1' && x.kind === 'abandoned_replacement'))
}
{
  // I3: an open (within TTL) replacement — same plan → reused; another plan → retired at Razorpay first
  const s = await cancelScheduledAccount({ endSec: T + 5 * DAY }); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  await ingest(s, evt('subscription.cancelled', 'i3c_old_end', { at: T + 5 * DAY, current_end: T + 5 * DAY }))
  clock.now = MS(T + 6 * DAY)
  const same = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('I3: open replacement on the same plan → its checkout is reused (no second subscription)', same.status === 200 && same.body.reused === true && same.body.subscriptionId === 'sub_syn_new_1' && rz.calls.create === 1)
  const other = await runCheckout(s, coReq(BIZ, 'business'), coPorts(s, rz, clock, { planId: BIZ, tier: 'business' }))
  ok('I3: another plan → the unpaid replacement is cancelled at Razorpay, then the new checkout is created', other.status === 200 && rz.subs.get('sub_syn_new_1').status === 'cancelled' && (await getSub(s)).plan === 'business' && rz.calls.create === 2)
}

// ═══════════ C4 · identity checks in conditional writes (I13, I15, M16, I9) ═══════════
{
  // I13: the plan changes to Business between /reactivate's read and the reservation
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  let fired = false
  s.hooks.afterRead = async ({ collection }) => { if (!fired && collection === SUBSCRIPTIONS) { fired = true; s.hooks.afterRead = null; await casMutateSubscription(s, UID, (c) => ({ next: { ...c, plan: 'business', interval: 'monthly', razorpayPlanId: BIZ }, result: null }), FAST) } }
  const res = await runReactivation(s, UID, ports(rz, clock))
  const d = await getSub(s)
  const created = rz.subs.get(res.body.subscriptionId)
  ok('I13: plan changed before the reservation → intent + Razorpay replacement on the CURRENT (Business) plan, never stale Pro', res.status === 200 && d.replacementIntent?.tier === 'business' && d.replacementIntent?.razorpayPlanId === BIZ && created?.plan_id === BIZ && rz.calls.create === 1)
  const r2 = await beginReplacementIntent(await cancelScheduledAccount(), UID, { operationId: 'op_syn_i13', razorpayPlanId: BIZ, tier: 'business', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  ok('I13: a reservation whose tier differs from the record is refused (plan_changed), nothing stored', r2.ok === false && r2.reason === 'plan_changed')
}
{
  // I15: the intent commit landed but its response was lost → the retry is OUR intent → create proceeds once
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  const orig = s.commitAtomic; let lost = false
  s.commitAtomic = async (ws) => { const okc = await orig(ws); if (!lost && okc && ws.some((w) => w.collection === SUBSCRIPTIONS && w.data.replacementIntent)) { lost = true; throw new RetryableStoreError('commit response lost (synthetic)') } return okc }
  const res = await runReactivation(s, UID, ports(rz, clock))
  s.commitAtomic = orig
  ok('I15: lost commit response for our own intent → 200 with the checkout, exactly ONE Razorpay create', res.status === 200 && !!res.body.shortUrl && rz.calls.create === 1 && (await getSub(s)).replacementIntent?.razorpaySubscriptionId === res.body.subscriptionId)
  const other = await beginReplacementIntent(s, UID, { operationId: 'op_syn_other', razorpayPlanId: PLAN, tier: 'pro', interval: 'monthly' }, clock.now, FAST)
  ok('I15: a DIFFERENT operation still gets intent_exists', other.ok === false && other.reason === 'intent_exists')
}
{
  // M16 (writer level): the cancel flag is bound to the confirmed subscription
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', 'm16_act', { sub: 'sub_syn_A', at: T + 1, current_end: T + 30 * DAY }))
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, razorpaySubscriptionId: 'sub_syn_B' }, result: null }), FAST)
  const r = await setCancelScheduled(s, UID, 'sub_syn_A', true, FAST)
  const rz = fakeRazorpay()
  const react = await runReactivation(s, UID, ports(rz, { now: MS(T + 2 * DAY) }))
  ok('M16: cancel confirmed for A while the record is on B → B untouched; /reactivate creates nothing', r === 'subscription_changed' && (await getSub(s)).cancelAtCycleEnd === false && react.status === 409 && react.body.error === 'not_cancel_scheduled' && rz.calls.create === 0)
  const r2 = await setCancelScheduled(s, UID, 'sub_syn_B', true, FAST)
  ok('M16: the matching subscription is flagged', r2 === 'written' && (await getSub(s)).cancelAtCycleEnd === true)
}
{
  // I9: a webhook attaches the replacement while a (conclusive) not_found lookup is in flight
  const s = await cancelScheduledAccount()
  await beginReplacementIntent(s, UID, { operationId: 'op_syn_race', razorpayPlanId: PLAN, tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  const finder = async () => { await ingest(s, evt('subscription.authenticated', 'i9_corr', { sub: 'sub_syn_LATE', at: T + 3 * DAY + 100, op: 'op_syn_race' })); return { status: 'not_found' } }
  const late = { sub_syn_LATE: { subscriptionId: 'sub_syn_LATE', status: 'created', uid: UID, planId: PLAN, currentStart: null, currentEnd: null, cancelAtCycleEnd: false, operationId: 'op_syn_race', paidCount: 0, shortUrl: 'https://checkout.example.test/late' } }
  const fetcher = async (id) => (id === 'sub_OLD' ? oldSnap('active', T + 30 * DAY)(id) : late[id] ?? null)
  const r = await reconcileAccount(s, fetcher, UID, MS(T + 3 * DAY) + 31 * MIN, RESOLVE, FAST, { finder })
  const d = await getSub(s)
  ok('I9: an intent attached during the lookup is NOT cleared as never_created; reconcile continues on that subscription', r.replacement === 'waiting' && d.replacementIntent?.razorpaySubscriptionId === 'sub_syn_LATE' && !(d.supersededSubscriptions ?? []).some((x) => x.razorpaySubscriptionId === 'sub_syn_LATE'))
  const act = await ingest(s, evt('subscription.activated', 'i9_act', { sub: 'sub_syn_LATE', at: T + 3 * DAY + 200, op: 'op_syn_race', current_end: T + 33 * DAY }))
  ok('I9: its activation is then ADOPTED (not refused as stale)', act.decision === 'adopt_replacement' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_LATE')
}

// ═══════════ C5 · provider-confirmed plan changes and downgrades (I6, I12) ═══════════
{
  // I6: a delayed Pro event (older than the upgrade, newer than lastEventAt) must not undo Business
  const s = makeFakeStore(); const rz = fakeRazorpay()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', 'i6_act', { sub: 'sub_syn_A', at: T + 100, current_end: T + 30 * DAY }))
  rz.subs.set('sub_syn_A', { id: 'sub_syn_A', plan_id: BIZ, status: 'active', paid_count: 1, notes: { uid: UID }, short_url: null, current_start: MS(T + 100), current_end: MS(T + 30 * DAY) })
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, plan: 'business', interval: 'monthly', razorpayPlanId: BIZ }, result: null }), FAST) // /upgrade local write
  const late = await ingest(s, evt('subscription.updated', 'i6_late_pro', { sub: 'sub_syn_A', at: T + 110, plan: PLAN }), { confirm: rz.fetchSnapshot })
  const d = await getSub(s)
  ok('I6: delayed Pro event contradicted by Razorpay (plan is Business) → stale_vs_provider, plan stays Business', late.decision === 'stale_vs_provider' && late.applied === false && d.plan === 'business' && d.razorpayPlanId === BIZ)
  ok('I6: the stale event is recorded (processed, noop:stale_vs_provider) — acknowledged, not lost', (await getLed(s, 'i6_late_pro')).processed === true && (await getLed(s, 'i6_late_pro')).result === 'noop:stale_vs_provider')
  rz.set('sub_syn_A', { plan_id: PLAN }) // a GENUINE later change back to Pro at Razorpay
  const real = await ingest(s, evt('subscription.updated', 'i6_real_pro', { sub: 'sub_syn_A', at: T + 200, plan: PLAN }), { confirm: rz.fetchSnapshot })
  ok('I6: a genuine plan change confirmed by Razorpay IS applied', real.decision === 'apply' && real.applied === true && (await getSub(s)).plan === 'pro')
  // Razorpay unreachable → nothing written, receipt unprocessed → Razorpay redelivers
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, plan: 'business', razorpayPlanId: BIZ }, result: null }), FAST)
  const before = JSON.stringify(await getSub(s))
  rz.fetchFails = true
  let err = null
  try { await ingest(s, evt('subscription.updated', 'i6_unconfirmed', { sub: 'sub_syn_A', at: T + 300, plan: PLAN }), { confirm: rz.fetchSnapshot }) } catch (e) { err = e }
  rz.fetchFails = false
  ok('I6: plan change that cannot be confirmed → ProviderConfirmationError, nothing written, receipt unprocessed', err?.name === 'ProviderConfirmationError' && JSON.stringify(await getSub(s)) === before && (await getLed(s, 'i6_unconfirmed')).processed === false)
}
{
  // I12: after a snapshot adoption, a delayed pending (recovered at Razorpay) must not regress status
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  rz.pay('sub_syn_new_1', T + 3 * DAY + 100)
  const r = await reconcileAccount(s, either(rz, oldSnap('active', T + 30 * DAY)), UID, MS(T + 5 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  const late = await ingest(s, evt('subscription.pending', 'i12_late_pending', { sub: 'sub_syn_new_1', at: T + 4 * DAY, op }), { confirm: rz.fetchSnapshot })
  ok('I12: delayed pending after snapshot adoption, Razorpay says active → stale_vs_provider, status stays active', r.replacement === 'adopted' && late.decision === 'stale_vs_provider' && (await getSub(s)).status === 'active')
  rz.set('sub_syn_new_1', { status: 'pending' }) // a GENUINE failed charge
  const real = await ingest(s, evt('subscription.pending', 'i12_real_pending', { sub: 'sub_syn_new_1', at: T + 33 * DAY, op }), { confirm: rz.fetchSnapshot })
  ok('I12: a genuine downgrade confirmed by Razorpay IS applied (past_due)', real.decision === 'apply' && (await getSub(s)).status === 'past_due')
}

console.log(`\nBilling CodeRabbit review-2 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
