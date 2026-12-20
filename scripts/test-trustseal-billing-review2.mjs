// TrustSeal Billing — regression tests for the CodeRabbit review of PR #134 @ 8cd2e60
// (findings X1, I1–I15, O1, M10–M16 …; see ops CODERABBIT_8cd2e60_FINDINGS_MATRIX). Each block
// reproduces the reported defect against the REAL modules and asserts the fixed behaviour.
// Synthetic ids only; fake store + synthetic Razorpay; no network, no Firestore, no Razorpay.
// Requires Node ≥ 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review2.mjs
import { makeFakeStore, yieldTicks, barrier } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, isReviewDecision, REPLACEMENT_TTL_MS } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, createPendingSubscription, casMutateSubscription, beginReplacementIntent, setCancelScheduled, markReviewReported } from '../lib/billing/writer.ts'
import fs from 'node:fs'
import { RetryableStoreError } from '../lib/store/conditional-commit.ts'
import { reconcileAccount as reconcileAccount0, reconcileDue as reconcileDue0 } from '../lib/billing/reconcile.ts'
import { runReactivation as runReactivation0 } from '../lib/billing/reactivation.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'
import { retireUnpaidCheckout } from '../lib/billing/retirement.ts'
import { createSubscription, checkoutExpireBy, CHECKOUT_AUTH_WINDOW_SEC } from '../lib/billing/razorpay.ts'
import { runCheckout as runCheckout0 } from '../lib/billing/checkout.ts'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })
const reconcileDue = (s, f, o = {}) => reconcileDue0(s, f, { verifyFirstPayment: FP_VERIFIED, ...o })
const runReactivation = (s, u, p) => runReactivation0(s, u, { verifyFirstPayment: FP_VERIFIED, ...p })
const runCheckout = (s, r, p) => runCheckout0(s, r, { verifyFirstPayment: FP_VERIFIED, ...p })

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
  // CodeRabbit R2-18: record the previous checkout's state AT THE MOMENT the new one is created
  let prevAtCreate = null
  const bizPorts = coPorts(s, rz, clock, { planId: BIZ, tier: 'business' })
  const bizCreate = bizPorts.createSubscription
  bizPorts.createSubscription = async (o) => { prevAtCreate = rz.subs.get(first.body.subscriptionId).status; return bizCreate(o) }
  const biz = await runCheckout(s, coReq(BIZ, 'business'), bizPorts)
  ok('I4: the previous checkout was ALREADY cancelled when the new one was created (retire before create)', prevAtCreate === 'cancelled')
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
  let replAtCreate = null
  const otherPorts = coPorts(s, rz, clock, { planId: BIZ, tier: 'business' })
  const otherCreate = otherPorts.createSubscription
  otherPorts.createSubscription = async (o) => { replAtCreate = rz.subs.get('sub_syn_new_1').status; return otherCreate(o) }
  const other = await runCheckout(s, coReq(BIZ, 'business'), otherPorts)
  ok('I3: the replacement was ALREADY cancelled when the new checkout was created (R2-18)', replAtCreate === 'cancelled')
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
  ok('I15: lost commit response for our own intent → 200 with the checkout, exactly ONE Razorpay create', lost === true && res.status === 200 && !!res.body.shortUrl && rz.calls.create === 1 && (await getSub(s)).replacementIntent?.razorpaySubscriptionId === res.body.subscriptionId)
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

// ═══════════ C6 · cron: checkpoint, lease, 45 s budget, isolation, retry, replay (I1, X2, O1, I14) ═══════════
const CPC = 'ts_billing_cron', CPID = 'reconcile'
const getCp = async (s) => (await s.get(CPC, CPID))?.data ?? null
const activeSnap = (uidOf) => async (id) => ({ subscriptionId: id, status: 'active', uid: uidOf(id), planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 1 })
async function seedAccounts(s, n, prefix = 'user_syn_s') {
  const ids = []
  for (let i = 0; i < n; i++) {
    const uid = `${prefix}${String(i).padStart(2, '0')}`
    await createPendingSubscription(s, { uid, interval: 'monthly', razorpaySubscriptionId: `sub_${uid}`, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
    await ingest(s, evt('subscription.activated', `act_${uid}`, { uid, sub: `sub_${uid}`, at: T + 1, current_end: T + 30 * DAY }))
    ids.push(uid)
  }
  return ids
}
const uidOfSub = (id) => id.replace(/^sub_/, '')
{
  // X2: one account's store error is isolated; the others are processed; the failure is retried first next run
  const s = makeFakeStore(); const ids = await seedAccounts(s, 4)
  let failOnce = true
  s.hooks.failCommit = (ws) => (failOnce && ws.some((w) => w.collection === SUBSCRIPTIONS && w.id === ids[1]) ? new Error('PERMISSION_DENIED (synthetic)') : null)
  const drift = async (id) => ({ ...(await activeSnap(uidOfSub)(id)), currentEnd: MS(T + 60 * DAY) }) // every account drifts → a write per account
  const r1 = await reconcileDue(s, drift, { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_x2_1' })
  ok('X2: one failing account does not abort the sweep (all 4 visited, 3 healed, 1 error)', r1.scanned === 4 && r1.healed === 3 && r1.errors === 1 && r1.outcomes.find((o) => o.uid === ids[1]).skipped === 'error')
  ok('X2: the failed account is kept in the checkpoint retry list; lease released', (await getCp(s)).retryIds.join() === ids[1] && (await getCp(s)).leaseOwner === null)
  failOnce = false; s.hooks.failCommit = null
  const order = []; const tracked = async (id) => { order.push(uidOfSub(id)); return drift(id) }
  const r2 = await reconcileDue(s, tracked, { now: MS(T + 2 * DAY), resolvePlan: RESOLVE, runId: 'run_x2_2' })
  ok('X2: next run retries the failed account FIRST, heals it, and clears the retry list', order[0] === ids[1] && r2.outcomes.find((o) => o.uid === ids[1]).healed === true && (await getCp(s)).retryIds.length === 0)
}
{
  // I1: a 45 s budget truncates; the cursor resumes; across runs every account is visited (wrapping)
  const s = makeFakeStore(); const ids = await seedAccounts(s, 7)
  let t = 0; const clock = () => t
  const slow = async (id) => { t += 10_000; return activeSnap(uidOfSub)(id) } // each account costs 10 s
  const visited = []
  const tracked = async (id) => { visited.push(uidOfSub(id)); return slow(id) }
  const r1 = await reconcileDue(s, tracked, { now: MS(T + DAY), resolvePlan: RESOLVE, clock, runId: 'run_i1_1' })
  ok('I1: budget reached → truncated, no account started after 45 s', r1.truncated === true && r1.scanned === 5 && t === 50_000)
  ok('I1: the cursor is persisted at the last processed account', (await getCp(s)).cursor === ids[4])
  t = 100_000
  const r2 = await reconcileDue(s, tracked, { now: MS(T + 2 * DAY), resolvePlan: RESOLVE, clock, runId: 'run_i1_2' })
  ok('I1: the next run continues AFTER the cursor and wraps to the start', visited.slice(5, 7).join() === `${ids[5]},${ids[6]}` && visited[7] === ids[0] && r2.truncated === true)
  ok('I1: over two runs every account was visited (none permanently skipped)', ids.every((u) => visited.includes(u)))
  // a full cycle within budget resets the cursor
  const s2 = makeFakeStore(); await seedAccounts(s2, 3, 'user_syn_f')
  const r3 = await reconcileDue(s2, activeSnap(uidOfSub), { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_i1_3' })
  ok('I1: a full cycle inside the budget → completedCycle, cursor reset', r3.completedCycle === true && r3.truncated === false && (await getCp(s2)).cursor === null && r3.scanned === 3)
  // the run deadline is passed to the lookup
  const s3 = await cancelScheduledAccount({ uid: 'user_syn_dl' })
  await beginReplacementIntent(s3, 'user_syn_dl', { operationId: 'op_syn_dl', razorpayPlanId: PLAN, tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  let seenDeadline = null
  await reconcileDue(s3, async () => null, { now: MS(T + 3 * DAY) + 31 * MIN, resolvePlan: RESOLVE, clock: () => 1_000, finder: async (q) => { seenDeadline = q.deadlineAt; return { status: 'incomplete' } }, runId: 'run_i1_4' })
  // R2-6 tightened the shared call deadline to budget + 5 s (time left for checkpoint + report)
  // CHANGED 2026-12-20 (CodeRabbit PR136 #10): each account's calls are additionally bounded by the
  // per-account budget (15 s), so the deadline passed is the EARLIER of that bound and the run deadline.
  ok('I1: Razorpay lookups are bounded by the run deadline (budget + 5 s, under maxDuration 60 s) and the per-account bound (15 s)', seenDeadline === 1_000 + 15_000 && seenDeadline <= 1_000 + 45_000 + 5_000)
}
{
  // decision 3: concurrent runs cannot corrupt the cursor — one lease holder at a time
  const s = makeFakeStore(); await seedAccounts(s, 3, 'user_syn_l')
  s._set(CPC, CPID, { id: CPID, cursor: null, retryIds: [], leaseOwner: 'run_other', leaseUntil: Date.now() + 60_000, lastRunAt: null, lastRun: null, updatedAt: 0 })
  const v0 = s.version(CPC, CPID)
  const locked = await reconcileDue(s, activeSnap(uidOfSub), { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_l_1' })
  ok('lease: a live lease held by another run → locked, nothing processed, checkpoint untouched', locked.locked === true && locked.scanned === 0 && s.version(CPC, CPID) === v0)
  s._set(CPC, CPID, { ...(await getCp(s)), leaseUntil: Date.now() - 1 }) // the other run died: lease expired
  const taken = await reconcileDue(s, activeSnap(uidOfSub), { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_l_2' })
  ok('lease: an expired lease is taken over', !taken.locked && taken.scanned === 3)
  const s2 = makeFakeStore(); await seedAccounts(s2, 3, 'user_syn_c')
  const both = await Promise.all([reconcileDue(s2, activeSnap(uidOfSub), { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_c_1' }), reconcileDue(s2, activeSnap(uidOfSub), { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_c_2' })])
  ok('lease: two concurrent runs → exactly one processes, the other is locked', both.filter((r) => r.locked).length === 1 && both.filter((r) => !r.locked && r.scanned === 3).length === 1)
  // a run whose checkpoint is taken over mid-run stops and never overwrites it
  const s3 = makeFakeStore(); await seedAccounts(s3, 12, 'user_syn_m')
  let n = 0
  const hijack = async (id) => { if (++n === 3) s3._set(CPC, CPID, { ...(await getCp(s3)), leaseOwner: 'run_thief', cursor: 'user_syn_m99' }); return activeSnap(uidOfSub)(id) }
  const r = await reconcileDue(s3, hijack, { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_m_1', checkpointEvery: 5 })
  ok('lease: lost lease mid-run → the run stops and does NOT overwrite the new owner’s cursor', (await getCp(s3)).leaseOwner === 'run_thief' && (await getCp(s3)).cursor === 'user_syn_m99' && r.scanned < 12)
}
{
  // O1: an EXPIRED record that still holds an intent is swept (and its paid replacement adopted)
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  await ingest(s, evt('subscription.completed', 'o1_done', { at: T + 30 * DAY, current_end: T + 30 * DAY }))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 100)
  await seedAccounts(s, 1, 'user_syn_plainexp')
  await casMutateSubscription(s, 'user_syn_plainexp00', (c) => ({ next: { ...c, status: 'expired' }, result: null }), FAST)
  ok('O1: precondition — the account IS expired (with its intent) before the sweep (R2-20)', (await getSub(s)).status === 'expired' && !!(await getSub(s)).replacementIntent)
  const sweep = await reconcileDue(s, either(rz, oldSnap('completed', T + 30 * DAY, false)), { now: MS(T + 31 * DAY), finder: rz.findByOperation, cancel: rz.cancelSubscription, resolvePlan: RESOLVE, runId: 'run_o1' })
  const d = await getSub(s)
  ok('O1: expired + open intent → swept, paid replacement ADOPTED, entitled', sweep.outcomes.some((o) => o.uid === UID && o.replacement === 'adopted') && d.razorpaySubscriptionId === 'sub_syn_new_1' && entitled(d, MS(T + 31 * DAY)))
  ok('O1: a plain expired record (no intent) is still skipped', !sweep.outcomes.some((o) => o.uid === 'user_syn_plainexp00'))
}
{
  // I14: deferred rows of the current subscription are replayed EVERY run; a failing row is isolated and retried
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  rz.timeoutNextCreate = true
  await runReactivation(s, UID, ports(rz, clock))
  const e1 = await ingest(s, evt('subscription.updated', 'i14_d1', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 400, cancel_at_cycle_end: 1 }))
  const e2 = await ingest(s, evt('subscription.updated', 'i14_d2', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 500 }))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  let failed = 0
  s.hooks.failCommit = (ws) => (ws.some((w) => w.collection === BILLING_EVENTS && w.id === 'i14_d1') && failed++ === 0 ? new Error('PERMISSION_DENIED (synthetic)') : null)
  let threw = null, r1 = null
  try { r1 = await reconcileAccount(s, either(rz, oldSnap('active', T + 30 * DAY)), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }) } catch (e) { threw = e }
  s.hooks.failCommit = null
  ok('I14: a failing replay row no longer throws out of reconcile (adoption kept)', e1.deferred && e2.deferred && threw === null && r1.replacement === 'adopted' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
  ok('I14: the failing row stays deferred, the other row is replayed', (await getLed(s, 'i14_d1')).status === 'deferred' && (await getLed(s, 'i14_d2')).processed === true)
  const r2 = await reconcileAccount(s, either(rz, oldSnap('active', T + 30 * DAY)), UID, MS(T + 5 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  ok('I14: the NEXT reconcile run (no intent left) replays the remaining deferred row', (await getLed(s, 'i14_d1')).processed === true && (r2.deferredReplay?.reprocessed ?? 0) === 1)
}
{
  // I4 + cron: an unresolved retirement is retried by reconcile until Razorpay confirms it
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const first = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  rz.subs.set('sub_syn_orphan', { id: 'sub_syn_orphan', plan_id: PLAN, status: 'created', paid_count: 0, notes: { uid: UID }, short_url: 'x', current_start: null, current_end: null })
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, supersededSubscriptions: [{ razorpaySubscriptionId: 'sub_syn_orphan', kind: 'retire_pending', at: MS(T) }] }, result: null }), FAST)
  rz.cancelFails = true
  const r1 = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + DAY), RESOLVE, FAST, { cancel: rz.cancelSubscription })
  rz.cancelFails = false
  const r2 = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 2 * DAY), RESOLVE, FAST, { cancel: rz.cancelSubscription })
  const d = await getSub(s)
  ok('I4/cron: retire_pending retried each run — unresolved while cancel fails, resolved once Razorpay confirms', first.status === 200 && r1.retirePending?.pending === 1 && r2.retirePending?.resolved === 1 && r2.retirePending?.pending === 0 && d.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === 'sub_syn_orphan' && x.kind === 'unpaid_checkout') && rz.subs.get('sub_syn_orphan').status === 'cancelled')
}

// ═══════════ C7 · test fake keeps the production commit contract (A2, A1) ═══════════
{
  const s = makeFakeStore(); s._set('c', 'w1', { x: 0 }); const v = s.version('c', 'w1'); const w0 = s.writes()
  let threw = false
  try { await s.commitAtomic([{ collection: 'c', id: 'w1', data: { x: 1 }, precondition: { version: v } }, { collection: 'c', id: 'w2', data: { y: 1 }, mask: ['z'], precondition: { exists: false } }]) } catch { threw = true }
  ok('A2: fake commit with a bad second write throws and changes NOTHING (doc, version, write count)', threw && (await s.get('c', 'w1')).data.x === 0 && s.version('c', 'w1') === v && s.writes() === w0 && (await s.get('c', 'w2')) === null)
  let inc = false
  try { await s.increment('c', 'w1', 'x', 1) } catch { inc = true }
  ok('A1: the fake refuses increment loudly instead of pretending it worked', inc)
}

// ═══════════ C8 · review warnings survive an uncertain commit (M14) ═══════════
{
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  const orig = s.commitAtomic; let n = 0
  s.commitAtomic = async (ws) => { const okc = await orig(ws); if (okc && ws.some((w) => w.collection === BILLING_EVENTS && w.data.processed === true) && n++ === 0) throw new RetryableStoreError('commit response lost (synthetic)'); return okc }
  const r = await processSubscriptionEvent(s, evt('subscription.activated', 'm14_unmapped', { sub: 'sub_syn_A', at: T + 1, plan: 'plan_syn_UNKNOWN' }), 'd', { resolvePlan: RESOLVE, retry: FAST })
  s.commitAtomic = orig
  ok('M14: lost commit response on an unmapped-plan downgrade → the retry still surfaces the warning (pendingReview)', r.duplicate === true && r.pendingReview === 'unmapped_plan' && (await getSub(s)).plan === 'free')
  const again = await processSubscriptionEvent(s, evt('subscription.activated', 'm14_unmapped', { sub: 'sub_syn_A', at: T + 1, plan: 'plan_syn_UNKNOWN' }), 'd', { resolvePlan: RESOLVE, retry: FAST })
  ok('M14: until it is marked reported, every redelivery keeps surfacing it', again.pendingReview === 'unmapped_plan')
  await markReviewReported(s, 'm14_unmapped', FAST)
  const after = await processSubscriptionEvent(s, evt('subscription.activated', 'm14_unmapped', { sub: 'sub_syn_A', at: T + 1, plan: 'plan_syn_UNKNOWN' }), 'd', { resolvePlan: RESOLVE, retry: FAST })
  ok('M14: once reported, an ordinary duplicate does NOT repeat the warning', after.duplicate === true && after.pendingReview === undefined && /;review=unmapped_plan;reported$/.test((await getLed(s, 'm14_unmapped')).result))
  const s2 = makeFakeStore()
  await createPendingSubscription(s2, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_P', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  const plain = await processSubscriptionEvent(s2, evt('subscription.activated', 'm14_plain', { sub: 'sub_syn_P', at: T + 2 }), 'd', { resolvePlan: RESOLVE, retry: FAST })
  const plainDup = await processSubscriptionEvent(s2, evt('subscription.activated', 'm14_plain', { sub: 'sub_syn_P', at: T + 2 }), 'd', { resolvePlan: RESOLVE, retry: FAST })
  ok('M14: a duplicate of an event that needed no review carries no warning', plainDup.duplicate === true && plainDup.pendingReview === undefined && plain.duplicate === false)
  const route = fs.readFileSync(new URL('../app/api/trustseal/webhooks/razorpay/route.ts', import.meta.url), 'utf8')
  ok('M14: the webhook route reports a pending review on a duplicate and marks it reported', route.indexOf('if (duplicate && pendingReview)') > 0 && route.indexOf('if (duplicate && pendingReview)') < route.indexOf("if (duplicate) return NextResponse.json({ ok: true, duplicate: true })") && /markReviewReported\(store, event\.eventId, undefined, reason\)/.test(route))
}

console.log(`\nBilling CodeRabbit review-2 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
