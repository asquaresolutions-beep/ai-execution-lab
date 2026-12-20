// TrustSeal Billing — regression tests for CodeRabbit review 6174053323 of PR #134 @ 117929c
// (findings R3-1 … R3-4; the route-level R3-5 / R3-6 tests live in eval/billing-routes.test.mjs).
// Each block first REPRODUCED the reported defect on 117929c (ops evidence/review4_on_117929c.txt)
// and now asserts the fixed behaviour. Real modules; fake store + synthetic Razorpay; synthetic ids only.
// Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review4.mjs
import { makeFakeStore, yieldTicks } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, createPendingSubscription, casMutateSubscription } from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0, reconcileDue as reconcileDue0, reconcileReplacementIntent as reconcileReplacementIntent0 } from '../lib/billing/reconcile.ts'
import { runReactivation as runReactivation0 } from '../lib/billing/reactivation.ts'
import { runCheckout as runCheckout0 } from '../lib/billing/checkout.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'
import { RetryableStoreError } from '../lib/store/conditional-commit.ts'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })
const reconcileDue = (s, f, o = {}) => reconcileDue0(s, f, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileReplacementIntent = (s, f, u, n, p = {}, retry) => reconcileReplacementIntent0(s, f, u, n, { verifyFirstPayment: FP_VERIFIED, ...p }, retry)
const runReactivation = (s, u, p) => runReactivation0(s, u, { verifyFirstPayment: FP_VERIFIED, ...p })
const runCheckout = (s, r, p) => runCheckout0(s, r, { verifyFirstPayment: FP_VERIFIED, ...p })

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const PLAN = 'plan_syn_pro_m'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: PLAN, RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_biz_m' }
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' }, plan_syn_pro_y: { tier: 'pro', interval: 'yearly' }, plan_syn_biz_m: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const UID = 'user_syn_R4'
const PAID_STATES = ['active', 'past_due', 'halted']

const evt = (event, eventId, { sub = 'sub_OLD', uid = UID, at = T, plan = PLAN, op, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: op ? { uid, op } : { uid }, ...over } } },
}, eventId)
const ingest = (s, e, extra = {}) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST, ...extra })
const getSub = async (s, uid = UID) => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null
const entitled = (d, ms) => deriveEntitlement(d, ms).active
/** Not entitled at ANY point of the would-be period, its end, or the past_due grace after it. */
const neverEntitled = (d, fromSec = T) => [1, DAY, 15 * DAY, 29 * DAY, 30 * DAY + 1, 31 * DAY, 32 * DAY, 33 * DAY - 1, 45 * DAY].every((x) => !entitled(d, MS(fromSec + x)))
const snapshot = (status, over = {}) => async (id) => ({ subscriptionId: id, status, uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 0, ...over })

function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = {
    subs, calls: { create: 0, fetch: 0, find: 0, cancel: 0 }, timeoutNextCreate: false,
    async createSubscription({ planId, uid, totalCount, operationId, expireBySec }) {
      rz.calls.create++; await yieldTicks(1)
      const id = `sub_syn_new_${++seq}`
      subs.set(id, { id, plan_id: planId, status: 'created', paid_count: 0, total_count: totalCount, notes: operationId ? { uid, op: operationId } : { uid }, short_url: `https://checkout.example.test/${id}`, current_start: null, current_end: null, expire_by: expireBySec ?? null })
      if (rz.timeoutNextCreate) { rz.timeoutNextCreate = false; return null }
      return { id, shortUrl: subs.get(id).short_url, planId, status: 'created', customerId: null }
    },
    async fetchSnapshot(id) {
      rz.calls.fetch++
      const r = subs.get(id)
      return r ? { subscriptionId: id, status: r.status, uid: r.notes.uid ?? null, planId: r.plan_id, currentStart: r.current_start, currentEnd: r.current_end, cancelAtCycleEnd: false, operationId: r.notes.op ?? null, paidCount: r.paid_count, shortUrl: r.short_url } : null
    },
    async findByOperation({ planId, uid, operationId }) {
      rz.calls.find++
      for (const r of subs.values()) if (r.notes.op === operationId && r.notes.uid === uid && r.plan_id === planId) return { status: 'found', subscriptionId: r.id, shortUrl: r.short_url }
      return { status: 'not_found' }
    },
    async cancelSubscription(id, atCycleEnd) {
      rz.calls.cancel++
      const r = subs.get(id)
      if (r && r.status === 'created' && r.paid_count === 0 && atCycleEnd === false) { r.status = 'cancelled'; return true }
      return false
    },
    pay(id, startSec) { const r = subs.get(id); r.status = 'active'; r.paid_count = 1; r.current_start = MS(startSec); r.current_end = MS(startSec + 30 * DAY) },
  }
  return rz
}
const ports = (rz, clock, extra = {}) => { let n = 0; return { createSubscription: rz.createSubscription, fetchSnapshot: rz.fetchSnapshot, findByOperation: rz.findByOperation, cancelSubscription: rz.cancelSubscription, newOperationId: () => `op_syn_${++n}`, now: () => clock.now, env: ENV, retry: FAST, ...extra } }
const oldSnap = (status, endSec) => async (id) => (id === 'sub_OLD' ? { subscriptionId: 'sub_OLD', status, uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(endSec), cancelAtCycleEnd: true, operationId: null, paidCount: 1 } : null)
const either = (rz, old) => async (id, o) => (id === 'sub_OLD' ? old(id) : rz.fetchSnapshot(id, o))
async function cancelScheduledAccount({ uid = UID, endSec = T + 30 * DAY, s = makeFakeStore() } = {}) {
  await createPendingSubscription(s, { uid, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `o_act_${uid}`, { uid, at: T + 1, current_end: endSec }))
  await ingest(s, evt('subscription.updated', `o_upd_${uid}`, { uid, at: T + 2 * DAY, cancel_at_cycle_end: 1, current_end: endSec }))
  return s
}
async function unpaidRecord(sub = 'sub_syn_U') {
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: sub, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  return s
}
async function activePro(sub = 'sub_syn_A') {
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: sub, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `act_${sub}`, { sub, at: T + 1, current_end: T + 30 * DAY, paid_count: 1 }))
  return s
}
/** Make the deferred-row query (BILLING_EVENTS) fail while `ctl.fail` is true. */
function failingEventQuery(s) {
  const ctl = { fail: true, hits: 0 }
  const orig = s.query
  s.query = async (c, q) => { if (c === BILLING_EVENTS && ctl.fail) { ctl.hits++; throw new RetryableStoreError('UNAVAILABLE (synthetic deferred-row query)') } return orig(c, q) }
  return ctl
}

// ═══════════ R3-1 · a never-paid subscription is never entitled through later zero-payment events ═══════════
// (a) activated(paid_count 0) → pending(paid_count 0): the reported path
{
  const s = await unpaidRecord()
  await ingest(s, evt('subscription.activated', 'r31a_act0', { sub: 'sub_syn_U', at: T + 1, paid_count: 0 }))
  const d1 = await getSub(s)
  ok('R3-1a: activated(paid_count 0) → the unpaid record holds NO paid period', d1.status === 'created' && d1.currentStart == null && d1.currentEnd == null && neverEntitled(d1))
  await ingest(s, evt('subscription.pending', 'r31a_pen0', { sub: 'sub_syn_U', at: T + 2, paid_count: 0, status: 'pending' }))
  const d2 = await getSub(s)
  ok('R3-1a: a later pending(paid_count 0) grants NO past_due / grace access', !PAID_STATES.includes(d2.status) && neverEntitled(d2))
}
// (b) halted(paid_count 0)
{
  const s = await unpaidRecord()
  await ingest(s, evt('subscription.activated', 'r31b_act0', { sub: 'sub_syn_U', at: T + 1, paid_count: 0 }))
  await ingest(s, evt('subscription.halted', 'r31b_halt0', { sub: 'sub_syn_U', at: T + 3, paid_count: 0, status: 'halted' }))
  const d = await getSub(s)
  ok('R3-1b: halted(paid_count 0) on a never-paid record → no halted "rest of period" access', !PAID_STATES.includes(d.status) && neverEntitled(d))
}
// (c) cancelled(paid_count 0) carrying a FUTURE current_end
{
  const s = await unpaidRecord()
  await ingest(s, evt('subscription.activated', 'r31c_act0', { sub: 'sub_syn_U', at: T + 1, paid_count: 0 }))
  await ingest(s, evt('subscription.cancelled', 'r31c_can0', { sub: 'sub_syn_U', at: T + 4, paid_count: 0, status: 'cancelled' }))
  const d = await getSub(s)
  ok('R3-1c: cancelled(paid_count 0) with a future current_end → cancelled, NO access until that end', d.status === 'cancelled' && d.cancelAtCycleEnd === false && neverEntitled(d))
}
// (d) a failure event WITHOUT any payment evidence (no paid_count) on a never-paid record
{
  const s = await unpaidRecord()
  await ingest(s, evt('subscription.pending', 'r31d_pen', { sub: 'sub_syn_U', at: T + 2, status: 'pending' }))
  await ingest(s, evt('subscription.halted', 'r31d_halt', { sub: 'sub_syn_U', at: T + 3, status: 'halted' }))
  const d = await getSub(s)
  ok('R3-1d: pending / halted without payment evidence never move a never-paid record into a paid state', !PAID_STATES.includes(d.status) && neverEntitled(d))
}
// (e) repeated zero-payment events, then a genuine confirmed charge
{
  const s = await unpaidRecord()
  const steps = [['subscription.activated', 'act'], ['subscription.pending', 'pen1', 'pending'], ['subscription.pending', 'pen2', 'pending'], ['subscription.halted', 'halt', 'halted'], ['subscription.updated', 'upd', 'halted'], ['subscription.activated', 'act2']]
  let i = 0, allUnpaid = true
  for (const [type, id, status] of steps) {
    await ingest(s, evt(type, `r31e_${id}`, { sub: 'sub_syn_U', at: T + (++i), paid_count: 0, ...(status ? { status } : {}) }))
    const d = await getSub(s)
    if (PAID_STATES.includes(d.status) || !neverEntitled(d)) allUnpaid = false
  }
  ok('R3-1e: six zero-payment events in a row never grant any access', allUnpaid)
  await ingest(s, evt('subscription.charged', 'r31e_chg', { sub: 'sub_syn_U', at: T + 10, paid_count: 1, current_start: T + 10, current_end: T + 10 + 30 * DAY }))
  const d = await getSub(s)
  ok('R3-1e: the genuine confirmed charge then grants Pro for ITS period', d.status === 'active' && d.currentEnd === MS(T + 10 + 30 * DAY) && entitled(d, MS(T + DAY)) && d.plan === 'pro')
  const conf = snapshot('pending', { paidCount: 1, currentStart: MS(T + 10), currentEnd: MS(T + 10 + 30 * DAY) })
  await ingest(s, evt('subscription.pending', 'r31e_pen_after', { sub: 'sub_syn_U', at: T + 10 + 30 * DAY + 60, paid_count: 1, status: 'pending' }), { confirm: conf })
  const d2 = await getSub(s)
  ok('R3-1e: once paid, a failed renewal keeps the past_due grace (existing entitlement preserved)', d2.status === 'past_due' && entitled(d2, MS(T + 10 + 30 * DAY + DAY)))
}
// (f) previously PAID records keep their behaviour (legacy payloads without paid_count included)
{
  const s = await activePro()
  await ingest(s, evt('subscription.pending', 'r31f_pen', { sub: 'sub_syn_A', at: T + 30 * DAY + 60, status: 'pending' }), { confirm: snapshot('pending', { paidCount: 1 }) })
  const d = await getSub(s)
  ok('R3-1f: previously paid + pending (no paid_count) → past_due with grace, as before', d.status === 'past_due' && entitled(d, MS(T + 31 * DAY)))
  const s2 = await activePro()
  await ingest(s2, evt('subscription.halted', 'r31f_halt', { sub: 'sub_syn_A', at: T + 5 * DAY, status: 'halted' }), { confirm: snapshot('halted', { paidCount: 1 }) })
  const d2 = await getSub(s2)
  ok('R3-1f: previously paid + halted → halted, access until the paid period ends, as before', d2.status === 'halted' && entitled(d2, MS(T + 6 * DAY)) && !entitled(d2, MS(T + 31 * DAY)))
  const s3 = await activePro()
  await ingest(s3, evt('subscription.cancelled', 'r31f_can', { sub: 'sub_syn_A', at: T + 5 * DAY, status: 'cancelled', current_end: T + 30 * DAY }))
  const d3 = await getSub(s3)
  ok('R3-1f: previously paid + cancelled at cycle end → keeps access until the paid period ends, as before', d3.status === 'cancelled' && entitled(d3, MS(T + 6 * DAY)))
}
// (g) the reconcile path
{
  const s = await unpaidRecord('sub_syn_R')
  await reconcileAccount(s, snapshot('pending'), UID, MS(T + DAY), RESOLVE, FAST)
  const d1 = await getSub(s)
  ok('R3-1g: reconcile, pending snapshot with paid_count 0 → no paid state and no paid period', !PAID_STATES.includes(d1.status) && d1.currentEnd == null && neverEntitled(d1))
  await reconcileAccount(s, snapshot('halted'), UID, MS(T + 2 * DAY), RESOLVE, FAST)
  const d2 = await getSub(s)
  ok('R3-1g: reconcile, halted snapshot with paid_count 0 → no access', !PAID_STATES.includes(d2.status) && neverEntitled(d2))
  await reconcileAccount(s, snapshot('cancelled', { currentEnd: MS(T + 30 * DAY) }), UID, MS(T + 3 * DAY), RESOLVE, FAST)
  const d3 = await getSub(s)
  ok('R3-1g: reconcile, cancelled snapshot with paid_count 0 and a FUTURE period end → no access', d3.status === 'cancelled' && neverEntitled(d3))
  const s2 = await unpaidRecord('sub_syn_R2')
  await reconcileAccount(s2, snapshot('pending', { paidCount: 1 }), UID, MS(T + DAY), RESOLVE, FAST)
  const d4 = await getSub(s2)
  ok('R3-1g: reconcile WITH payment evidence (paid_count 1) still heals a lost activation → past_due with grace', d4.status === 'past_due' && entitled(d4, MS(T + DAY)))
  // legacy snapshots WITHOUT paid_count: only 'active' counts as payment evidence
  const s3 = await unpaidRecord('sub_syn_R3')
  await reconcileAccount(s3, snapshot('pending', { paidCount: undefined }), UID, MS(T + DAY), RESOLVE, FAST)
  const d5 = await getSub(s3)
  ok('R3-1g: reconcile, pending snapshot WITHOUT paid_count on a never-paid record → no paid state, no access', !PAID_STATES.includes(d5.status) && neverEntitled(d5))
  const s4 = await unpaidRecord('sub_syn_R4')
  await reconcileAccount(s4, snapshot('active', { paidCount: undefined }), UID, MS(T + DAY), RESOLVE, FAST)
  const d6 = await getSub(s4)
  ok('R3-1g: reconcile, ACTIVE snapshot without paid_count (legacy) still heals a lost activation', d6.status === 'active' && entitled(d6, MS(T + DAY)))
}
// (h) the deferred-replay path: zero-payment events received before the checkout was stored
{
  const s = await activePro('sub_syn_OLDP')
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, status: 'expired' }, result: null }), FAST) // the old paid subscription ended
  const a = await ingest(s, evt('subscription.activated', 'r31h_act0', { sub: 'sub_syn_N', at: T + 40 * DAY, paid_count: 0 }))
  const p = await ingest(s, evt('subscription.pending', 'r31h_pen0', { sub: 'sub_syn_N', at: T + 40 * DAY + 5, paid_count: 0, status: 'pending' }))
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_N', razorpayPlanId: PLAN, plan: 'pro' }, MS(T + 40 * DAY), FAST, { expectPrevious: 'sub_syn_OLDP' })
  await reconcileAccount(s, snapshot('pending', { currentStart: MS(T + 40 * DAY), currentEnd: MS(T + 70 * DAY) }), UID, MS(T + 40 * DAY + 60), RESOLVE, FAST)
  const d = await getSub(s)
  ok('R3-1h: setup — both zero-payment events were deferred, then replayed onto the stored checkout', a.deferred === true && p.deferred === true && (await getLed(s, 'r31h_act0')).processed === true && (await getLed(s, 'r31h_pen0')).processed === true)
  ok('R3-1h: the deferred replay of activated(0) + pending(0) grants NO access', !PAID_STATES.includes(d.status) && neverEntitled(d, T + 40 * DAY))
}

// ═══════════ R3-2 · a failed ownership read after the pending write never cancels the checkout ═══════════
const coReq = () => ({ uid: UID, planId: PLAN, tier: 'pro', interval: 'monthly' })
const coPorts = (s, rz, clock, persist) => ({
  createSubscription: ({ expireBySec }) => rz.createSubscription({ planId: PLAN, uid: UID, totalCount: 12, expireBySec }),
  persistPending: persist ?? (({ id, customerId, expectPrevious }) => createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: id, razorpayPlanId: PLAN, razorpayCustomerId: customerId, plan: 'pro' }, clock.now, FAST, { expectPrevious })),
  fetchSnapshot: rz.fetchSnapshot, cancelSubscription: rz.cancelSubscription, findByOperation: rz.findByOperation, now: () => clock.now, retry: FAST,
})
function failNextRead(s) {
  const ctl = { armed: false }
  const orig = s.getVersioned
  s.getVersioned = async (c, id) => { if (ctl.armed && c === SUBSCRIPTIONS) { ctl.armed = false; throw new RetryableStoreError('UNAVAILABLE (synthetic ownership read)') } return orig(c, id) }
  return ctl
}
{
  // (a) the write LANDED (response lost) and the ownership read fails → it is (maybe) published: never cancel
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const read = failNextRead(s)
  const persist = async ({ id, customerId }) => {
    await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: id, razorpayPlanId: PLAN, razorpayCustomerId: customerId, plan: 'pro' }, clock.now, FAST)
    read.armed = true
    throw new RetryableStoreError('commit response lost (synthetic)')
  }
  let r = null, threw = null
  try { r = await runCheckout(s, coReq(), coPorts(s, rz, clock, persist)) } catch (e) { threw = e }
  ok('R3-2a: ownership unknown → NO remote cancellation; the stored checkout stays open', rz.calls.cancel === 0 && rz.subs.get('sub_syn_new_1').status === 'created' && (await getSub(s))?.razorpaySubscriptionId === 'sub_syn_new_1')
  ok('R3-2a: the request gets a RETRYABLE error (503), no checkout URL, and a review note', !threw && r?.status === 503 && r.body.retryable === true && !r.body.shortUrl && typeof r.review === 'string')
  const again = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('R3-2a: the safe retry REUSES the preserved checkout (no second create)', again.status === 200 && again.body.subscriptionId === 'sub_syn_new_1' && again.body.reused === true && rz.calls.create === 1)
}
{
  // (b) the write did NOT land and the ownership read fails → still never cancelled blind
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const read = failNextRead(s)
  const persist = async () => { read.armed = true; throw new RetryableStoreError('UNAVAILABLE (synthetic write)') }
  let r = null, threw = null
  try { r = await runCheckout(s, coReq(), coPorts(s, rz, clock, persist)) } catch (e) { threw = e }
  ok('R3-2b: write failed + ownership unknown → no cancellation, retryable 503', rz.calls.cancel === 0 && !threw && r?.status === 503 && r.body.retryable === true)
  ok('R3-2b: the unreferenced checkout is unpaid and carries its 48 h expire_by (it lapses on its own)', rz.subs.get('sub_syn_new_1').status === 'created' && rz.subs.get('sub_syn_new_1').expire_by >= T + 47 * 3600)
}
{
  // (c) unchanged: a CONFIRMED loser (the read succeeds and shows another checkout) is still retired
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const { SubscriptionConflictError } = await import('../lib/billing/writer.ts')
  const persist = async () => {
    await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_other', razorpayPlanId: PLAN, plan: 'pro' }, clock.now, FAST)
    throw new SubscriptionConflictError('checkout_in_progress')
  }
  const r = await runCheckout(s, coReq(), coPorts(s, rz, clock, persist))
  ok('R3-2c: a confirmed loser is still cancelled at Razorpay and answered 409', r.status === 409 && rz.subs.get('sub_syn_new_1').status === 'cancelled')
}

// ═══════════ R3-3 · /reactivate: a failed replay after a successful attach keeps the success ═══════════
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  // an event of the (future) replacement arrived before it was attached → kept as deferred
  const dr = await ingest(s, evt('subscription.updated', 'r33_def', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 1 }))
  const q = failingEventQuery(s)
  let r = null, threw = null
  try { r = await runReactivation(s, UID, ports(rz, clock)) } catch (e) { threw = e }
  q.fail = false
  ok('R3-3: setup — the early event was deferred and the replay query failed', dr.deferred === true && q.hits >= 1)
  ok('R3-3: the replacement is attached and ITS checkout link returned although the replay failed', !threw && r?.status === 200 && r.body.shortUrl === 'https://checkout.example.test/sub_syn_new_1' && (await getSub(s)).replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1')
  ok('R3-3: the deferred row stays durable (deferred, unprocessed) and the failure is surfaced for review', (await getLed(s, 'r33_def')).status === 'deferred' && (await getLed(s, 'r33_def')).processed === false && typeof r?.review === 'string' && /replay/i.test(r.review))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  await reconcileAccount(s, either(rz, oldSnap('active', T + 30 * DAY)), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  ok('R3-3: the next reconcile adopts the paid replacement and replays the kept row', (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1' && (await getLed(s, 'r33_def')).processed === true)
}

// ═══════════ R3-4 · a replay failure after a reconcile adoption never turns the adoption into an error ═══════════
async function paidReplacementWithDeferredRow(tag) {
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock)) // intent attached to sub_syn_new_1
  const ev = evt('subscription.updated', `r34_def_${tag}`, { sub: 'sub_syn_new_1', at: T + 3 * DAY + 900 })
  s._set(BILLING_EVENTS, ev.eventId, { id: ev.eventId, type: ev.type, subscriptionId: 'sub_syn_new_1', accountId: UID, payloadDigest: 'd', receivedAt: MS(T + 3 * DAY), processed: false, status: 'deferred', result: 'deferred:unexpected_subscription', normalized: { ...ev }, attempts: 1, processedAt: null, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  return { s, rz, clock, rowId: ev.eventId }
}
{
  // (a) reconcileReplacementIntent (used by /subscribe and /reactivate)
  const { s, rz, rowId } = await paidReplacementWithDeferredRow('a')
  const q = failingEventQuery(s)
  let r = null, threw = null
  try { r = await reconcileReplacementIntent(s, rz.fetchSnapshot, UID, MS(T + 4 * DAY), { finder: rz.findByOperation, cancel: rz.cancelSubscription }, FAST) } catch (e) { threw = e }
  q.fail = false
  ok('R3-4a: adoption stays SUCCESSFUL although the replay failed', !threw && r?.outcome === 'adopted' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1' && q.hits >= 1)
  ok('R3-4a: the deferred row is kept (deferred, unprocessed) and the replay failure is reported in the result', (await getLed(s, rowId)).processed === false && (await getLed(s, rowId)).status === 'deferred' && typeof r?.replayError === 'string')
  await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 5 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  ok('R3-4a: the next reconcile replays the kept row', (await getLed(s, rowId)).processed === true)
}
{
  // (b) the public path: a second /reactivate resumes the paid replacement
  const { s, rz, clock, rowId } = await paidReplacementWithDeferredRow('b')
  const q = failingEventQuery(s)
  let r = null, threw = null
  try { r = await runReactivation(s, UID, ports(rz, { now: clock.now + DAY })) } catch (e) { threw = e }
  q.fail = false
  ok('R3-4b: /reactivate answers "reactivated" (200) although the post-adoption replay failed', !threw && r?.status === 200 && r.body.reactivated === true && (await getLed(s, rowId)).status === 'deferred')
}
{
  // (c) reconcileAccount: the heal / adoption result survives a replay failure, which queues the account for retry
  const { s, rz, rowId } = await paidReplacementWithDeferredRow('c')
  const q = failingEventQuery(s)
  let out = null, threw = null
  try { out = await reconcileAccount(s, either(rz, oldSnap('active', T + 30 * DAY)), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }) } catch (e) { threw = e }
  ok('R3-4c: reconcileAccount returns its adoption and reports the replay failure (no throw)', !threw && out?.replacement === 'adopted' && typeof out?.deferredReplay?.error === 'string')
  const res = await reconcileDue(s, either(rz, oldSnap('active', T + 30 * DAY)), { now: MS(T + 4 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r34c' })
  q.fail = false
  const cp = (await s.get('ts_billing_cron', 'reconcile'))?.data
  ok('R3-4c: in the cron the account is queued for a priority retry (row still deferred)', (cp?.retryIds ?? []).includes(UID) && (await getLed(s, rowId)).status === 'deferred' && res.errors >= 1)
  await reconcileDue(s, either(rz, oldSnap('active', T + 30 * DAY)), { now: MS(T + 5 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r34c_2' })
  ok('R3-4c: the retry run replays the row once the store recovers', (await getLed(s, rowId)).processed === true)
}

console.log(`\nBilling CodeRabbit review-4 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
