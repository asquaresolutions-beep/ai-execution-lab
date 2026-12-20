// TrustSeal Billing — regression tests for CodeRabbit review 6175735383 of PR #134 @ d13be62
// (findings R4-1 … R4-3; route-level R4-2 / R4-3 tests live in eval/billing-routes.test.mjs).
// Each block first REPRODUCED the reported defect on d13be62 (ops evidence/review5_on_d13be62.txt)
// and now asserts the fixed behaviour. Real modules; fake store + synthetic Razorpay; synthetic ids only.
// New exports are read through namespace imports so this file also RUNS (and fails per assertion)
// on the unfixed baseline. Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review5.mjs
import fs from 'node:fs'
import { makeFakeStore, yieldTicks, barrier } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, reconcileSubscription } from '../lib/billing/webhook.ts'
import * as W from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0, reconcileDue as reconcileDue0, reconcileReplacementIntent as reconcileReplacementIntent0 } from '../lib/billing/reconcile.ts'
import { runReactivation as runReactivation0 } from '../lib/billing/reactivation.ts'
import { runCheckout as runCheckout0 } from '../lib/billing/checkout.ts'
import * as M from '../lib/billing/model.ts'
import { RetryableStoreError } from '../lib/store/conditional-commit.ts'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })
const reconcileDue = (s, f, o = {}) => reconcileDue0(s, f, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileReplacementIntent = (s, f, u, n, p = {}, retry) => reconcileReplacementIntent0(s, f, u, n, { verifyFirstPayment: FP_VERIFIED, ...p }, retry)
const runReactivation = (s, u, p) => runReactivation0(s, u, { verifyFirstPayment: FP_VERIFIED, ...p })
const runCheckout = (s, r, p) => runCheckout0(s, r, { verifyFirstPayment: FP_VERIFIED, ...p })

const { createPendingSubscription, setCancelScheduled } = W
// CHANGED 2026-12-19 (first-payment evidence): the same fixture verifier for the namespace-imported entry points.
const processSubscriptionEvent = (s, e, d, o = {}) => W.processSubscriptionEvent(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const processDeferredEvents = (s, sid, o = {}) => W.processDeferredEvents(s, sid, { verifyFirstPayment: FP_VERIFIED, ...o })
const { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } = M

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const PLAN = 'plan_syn_pro_m'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: PLAN, RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_biz_m' }
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' }, plan_syn_pro_y: { tier: 'pro', interval: 'yearly' }, plan_syn_biz_m: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const UID = 'user_syn_R5'
const PAID_STATES = ['active', 'past_due', 'halted']
const AUDIT = 'audit_log' // lib/ai/audit.ts collection

const evt = (event, eventId, { sub = 'sub_OLD', uid = UID, at = T, plan = PLAN, op, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: op ? { uid, op } : { uid }, ...over } } },
}, eventId)
const ingest = (s, e, extra = {}) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST, ...extra })
const getSub = async (s, uid = UID) => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null
const entitled = (d, ms) => deriveEntitlement(d, ms).active
/** Not entitled at ANY point of the would-be period, its end, or the past_due grace after it. */
const neverEntitled = (d, fromSec = T) => [1, DAY, 15 * DAY, 29 * DAY, 30 * DAY + 1, 31 * DAY, 32 * DAY, 33 * DAY - 1, 45 * DAY, 59 * DAY].every((x) => !entitled(d, MS(fromSec + x)))
const snapshot = (status, over = {}) => async (id) => ({ subscriptionId: id, status, uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 0, ...over })
const pendingOf = (result) => (typeof W.pendingReviewsOf === 'function' ? W.pendingReviewsOf(result) : [])
const adoptAudits = async (s, uid = UID) => (await s.query(AUDIT)).filter((r) => r.data.subject === uid && r.data.meta?.replacement === 'adopted')

function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = {
    subs, calls: { create: 0, fetch: 0, find: 0, cancel: 0 },
    async createSubscription({ planId, uid, totalCount, operationId, expireBySec }) {
      rz.calls.create++; await yieldTicks(1)
      const id = `sub_syn_new_${++seq}`
      subs.set(id, { id, plan_id: planId, status: 'created', paid_count: 0, total_count: totalCount, notes: operationId ? { uid, op: operationId } : { uid }, short_url: `https://checkout.example.test/${id}`, current_start: null, current_end: null, expire_by: expireBySec ?? null })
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
/** A review-warning store like reportError(dedupeKey): one record per (event, reason); can be made to fail. */
function reporter() {
  const stored = new Map(); const ctl = { fail: false, calls: [] }
  const report = async (w) => {
    ctl.calls.push(`${w.eventId}:${w.reason}`); await yieldTicks(1)
    if (ctl.fail) return false
    const key = `review:${w.eventId}:${w.reason}`
    if (!stored.has(key)) stored.set(key, w)
    return true
  }
  return { report, stored, ctl }
}
const ports = (rz, clock, extra = {}) => { let n = 0; return { createSubscription: rz.createSubscription, fetchSnapshot: rz.fetchSnapshot, findByOperation: rz.findByOperation, cancelSubscription: rz.cancelSubscription, newOperationId: () => `op_syn_${++n}`, now: () => clock.now, env: ENV, retry: FAST, ...extra } }
const oldSnap = (status, endSec) => async (id) => (id === 'sub_OLD' ? { subscriptionId: 'sub_OLD', status, uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(endSec), cancelAtCycleEnd: true, operationId: null, paidCount: 1 } : null)
const either = (rz, old = oldSnap('active', T + 30 * DAY)) => async (id, o) => (id === 'sub_OLD' ? old(id) : rz.fetchSnapshot(id, o))
async function cancelScheduledAccount({ uid = UID, endSec = T + 30 * DAY, s = makeFakeStore() } = {}) {
  await createPendingSubscription(s, { uid, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `o_act_${uid}`, { uid, at: T + 1, current_end: endSec, paid_count: 1 }))
  await ingest(s, evt('subscription.updated', `o_upd_${uid}`, { uid, at: T + 2 * DAY, cancel_at_cycle_end: 1, current_end: endSec, paid_count: 1 }))
  return s
}
async function unpaidRecord(sub) {
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: sub, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  return s
}
async function activePro(sub) {
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: sub, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `act_${sub}`, { sub, at: T + 1, current_end: T + 30 * DAY, paid_count: 1 }))
  return s
}
/** A never-paid checkout that Razorpay reports cancelled (paid_count 0, a FUTURE period end). */
async function unpaidCancelledByWebhook(sub) {
  const s = await unpaidRecord(sub)
  await ingest(s, evt('subscription.cancelled', `${sub}_cxl`, { sub, at: T + DAY, status: 'cancelled', paid_count: 0 }))
  return s
}
async function unpaidCancelledByReconcile(sub) {
  const s = await unpaidRecord(sub)
  await reconcileAccount(s, snapshot('cancelled'), UID, MS(T + DAY), RESOLVE, FAST)
  return s
}
/** A legacy record that was PAID but holds no period data (pre-PR / provider omitted it). */
function legacyPaidRecord(sub, over = {}) {
  const s = makeFakeStore()
  s._set(SUBSCRIPTIONS, UID, { id: UID, accountId: UID, plan: 'pro', interval: 'monthly', status: 'cancelled', razorpayCustomerId: null, razorpaySubscriptionId: sub, razorpayPlanId: PLAN, currentStart: null, currentEnd: null, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: MS(T), ...over })
  return s
}

// ═══════════ R4-1 · a never-paid subscription stays unpaid after it is cancelled ═══════════
{
  // setup: both paths leave the never-paid checkout cancelled with NO period and no access
  const a = await getSub(await unpaidCancelledByWebhook('sub_syn_C0'))
  const b = await getSub(await unpaidCancelledByReconcile('sub_syn_C1'))
  ok('R4-1: setup — an unpaid cancellation (webhook / reconcile) leaves cancelled, no period, no access', a.status === 'cancelled' && a.currentEnd == null && neverEntitled(a) && b.status === 'cancelled' && b.currentEnd == null && neverEntitled(b))
}
{
  // (a) never-paid cancelled → pending (paid_count 0), then a zero-payment update with a period
  const s = await unpaidCancelledByWebhook('sub_syn_Ca')
  await ingest(s, evt('subscription.pending', 'ca_pen', { sub: 'sub_syn_Ca', at: T + 2 * DAY, status: 'pending', paid_count: 0 }))
  const d1 = await getSub(s)
  ok('R4-1a: cancelled (never paid) → pending(0): no paid state, no period, no access', !PAID_STATES.includes(d1.status) && d1.currentEnd == null && neverEntitled(d1))
  await ingest(s, evt('subscription.updated', 'ca_upd', { sub: 'sub_syn_Ca', at: T + 3 * DAY, status: 'pending', paid_count: 0 }))
  const d2 = await getSub(s)
  ok('R4-1a: … then updated(0) with a future period end: still no period, no past_due grace', !PAID_STATES.includes(d2.status) && d2.currentEnd == null && neverEntitled(d2))
}
{
  // (b) never-paid cancelled → halted (paid_count 0), then an update with a period
  const s = await unpaidCancelledByWebhook('sub_syn_Cb')
  await ingest(s, evt('subscription.halted', 'cb_hal', { sub: 'sub_syn_Cb', at: T + 2 * DAY, status: 'halted', paid_count: 0 }))
  const d1 = await getSub(s)
  ok('R4-1b: cancelled (never paid) → halted(0): no paid state, no access', !PAID_STATES.includes(d1.status) && neverEntitled(d1))
  await ingest(s, evt('subscription.updated', 'cb_upd', { sub: 'sub_syn_Cb', at: T + 3 * DAY, status: 'halted', paid_count: 0 }))
  const d2 = await getSub(s)
  ok('R4-1b: … then updated(0) with a future period end: no "rest of period" access', d2.currentEnd == null && neverEntitled(d2))
}
{
  // (c) never-paid cancelled → completed (paid_count 0), then an update with a period
  const s = await unpaidCancelledByWebhook('sub_syn_Cc')
  await ingest(s, evt('subscription.completed', 'cc_cmp', { sub: 'sub_syn_Cc', at: T + 2 * DAY, status: 'completed', paid_count: 0 }))
  await ingest(s, evt('subscription.updated', 'cc_upd', { sub: 'sub_syn_Cc', at: T + 3 * DAY, status: 'completed', paid_count: 0 }))
  const d = await getSub(s)
  ok('R4-1c: cancelled (never paid) → completed(0) → updated(0): ended, no period, no access', d.status === 'expired' && d.currentEnd == null && neverEntitled(d))
}
{
  // (d) the reproduced webhook path: cancelled(0) then updated(0) with a future end
  const s = await unpaidCancelledByWebhook('sub_syn_Cd')
  await ingest(s, evt('subscription.updated', 'cd_upd', { sub: 'sub_syn_Cd', at: T + DAY + 60, status: 'cancelled', paid_count: 0 }))
  const d = await getSub(s)
  ok('R4-1d: cancelled(0) → updated(0) (the reproduced path) grants NO access', d.currentEnd == null && neverEntitled(d))
  // repeated zero-payment events never accumulate into access
  for (const [i, ty, st] of [[1, 'subscription.pending', 'pending'], [2, 'subscription.halted', 'halted'], [3, 'subscription.updated', 'active'], [4, 'subscription.cancelled', 'cancelled'], [5, 'subscription.updated', 'cancelled']]) {
    await ingest(s, evt(ty, `cd_rep_${i}`, { sub: 'sub_syn_Cd', at: T + (5 + i) * DAY, status: st, paid_count: 0 }))
  }
  const r = await getSub(s)
  ok('R4-1d: five more zero-payment events: still no paid state, no period, no access', !PAID_STATES.includes(r.status) && r.currentEnd == null && neverEntitled(r, T + 5 * DAY))
}
{
  // (e) the reproduced reconcile path: the SAME cancelled(0) snapshot reconciled again and again
  const s = await unpaidCancelledByReconcile('sub_syn_Ce')
  await reconcileAccount(s, snapshot('cancelled'), UID, MS(T + 2 * DAY), RESOLVE, FAST)
  const d2 = await getSub(s)
  await reconcileAccount(s, snapshot('cancelled'), UID, MS(T + 3 * DAY), RESOLVE, FAST)
  const d3 = await getSub(s)
  ok('R4-1e: a second and third reconcile of cancelled(0) grant NO access', d2.currentEnd == null && neverEntitled(d2) && d3.currentEnd == null && neverEntitled(d3))
  // (f) pending / halted snapshots (paid_count 0) on the cancelled never-paid record
  await reconcileAccount(s, snapshot('pending'), UID, MS(T + 4 * DAY), RESOLVE, FAST)
  const d4 = await getSub(s)
  await reconcileAccount(s, snapshot('halted'), UID, MS(T + 5 * DAY), RESOLVE, FAST)
  const d5 = await getSub(s)
  ok('R4-1f: reconcile pending(0) / halted(0) after the unpaid cancellation: no paid state, no access', !PAID_STATES.includes(d4.status) && neverEntitled(d4) && !PAID_STATES.includes(d5.status) && neverEntitled(d5))
}
{
  // (g) the deferred-replay path: a kept zero-payment event of the cancelled never-paid subscription
  const s = await unpaidCancelledByWebhook('sub_syn_Cg')
  const ev = evt('subscription.updated', 'cg_def', { sub: 'sub_syn_Cg', at: T + 2 * DAY, status: 'cancelled', paid_count: 0 })
  s._set(BILLING_EVENTS, ev.eventId, { id: ev.eventId, type: ev.type, subscriptionId: 'sub_syn_Cg', accountId: UID, payloadDigest: 'd', receivedAt: MS(T + 2 * DAY), processed: false, status: 'deferred', result: 'deferred:unexpected_subscription;reported', normalized: { ...ev }, attempts: 1, processedAt: null, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  await processDeferredEvents(s, 'sub_syn_Cg', { resolvePlan: RESOLVE, retry: FAST })
  const d = await getSub(s)
  ok('R4-1g: the deferred replay of a zero-payment update grants NO access', (await getLed(s, 'cg_def')).processed === true && d.currentEnd == null && neverEntitled(d))
}
{
  // (h) a GENUINE payment after the unpaid cancellation is honoured (webhook and reconcile)
  const s = await unpaidCancelledByWebhook('sub_syn_Ch')
  await ingest(s, evt('subscription.charged', 'ch_chg', { sub: 'sub_syn_Ch', at: T + 3 * DAY, current_end: T + 33 * DAY, paid_count: 1 }))
  const d = await getSub(s)
  ok('R4-1h: a confirmed charge (paid_count 1) after the unpaid cancellation grants the paid period', entitled(d, MS(T + 4 * DAY)) && entitled(d, MS(T + 32 * DAY)) && deriveEntitlement(d, MS(T + 4 * DAY)).plan === 'pro')
  const s2 = await unpaidCancelledByReconcile('sub_syn_Ch2')
  await reconcileAccount(s2, snapshot('active', { paidCount: 1, currentStart: MS(T + 3 * DAY), currentEnd: MS(T + 33 * DAY) }), UID, MS(T + 3 * DAY + 60), RESOLVE, FAST)
  const d2 = await getSub(s2)
  ok('R4-1h: reconcile — an active snapshot with paid_count 1 after the unpaid cancellation grants access', d2.status === 'active' && entitled(d2, MS(T + 4 * DAY)))
}
{
  // (i) a PREVIOUSLY PAID subscription cancelled with a valid remaining period keeps exactly that period
  const s = await activePro('sub_syn_Pi')
  await ingest(s, evt('subscription.cancelled', 'pi_cxl', { sub: 'sub_syn_Pi', at: T + 5 * DAY, status: 'cancelled', current_end: T + 30 * DAY, paid_count: 1 }))
  const d1 = await getSub(s)
  ok('R4-1i: previously paid + cancelled → access until the paid period end, not after', d1.status === 'cancelled' && entitled(d1, MS(T + 10 * DAY)) && entitled(d1, MS(T + 30 * DAY - 1)) && !entitled(d1, MS(T + 30 * DAY + 1)))
  // a later event carrying paid_count 0 (stale / zero evidence) never removes NOR extends that period
  await ingest(s, evt('subscription.updated', 'pi_upd0', { sub: 'sub_syn_Pi', at: T + 6 * DAY, status: 'cancelled', current_end: T + 60 * DAY, paid_count: 0 }))
  const d2 = await getSub(s)
  ok('R4-1i: a zero-payment update keeps the paid period unchanged (not removed, not extended)', d2.currentEnd === MS(T + 30 * DAY) && entitled(d2, MS(T + 10 * DAY)) && !entitled(d2, MS(T + 40 * DAY)))
  await reconcileAccount(s, snapshot('cancelled', { paidCount: 1, currentEnd: MS(T + 30 * DAY) }), UID, MS(T + 7 * DAY), RESOLVE, FAST)
  const d3 = await getSub(s)
  ok('R4-1i: reconcile (cancelled, paid_count 1) keeps the remaining paid period', entitled(d3, MS(T + 10 * DAY)) && !entitled(d3, MS(T + 31 * DAY)))
}
{
  // (j) PREVIOUSLY PAID legacy records with missing period data are NOT treated as never paid
  const s1 = legacyPaidRecord('sub_syn_L1')
  ok('R4-1j: setup — the legacy paid record (cancelled, no period) has no access today', !entitled(await getSub(s1), MS(T + DAY)))
  await ingest(s1, evt('subscription.updated', 'l1_upd', { sub: 'sub_syn_L1', at: T + 2 * DAY, status: 'cancelled', current_end: T + 30 * DAY, paid_count: 4 }))
  ok('R4-1j: legacy paid + update with paid_count 4 → the remaining paid period is granted', entitled(await getSub(s1), MS(T + 10 * DAY)))
  const s2 = legacyPaidRecord('sub_syn_L2')
  await ingest(s2, evt('subscription.updated', 'l2_upd', { sub: 'sub_syn_L2', at: T + 2 * DAY, status: 'cancelled', current_end: T + 30 * DAY }))
  ok('R4-1j: legacy paid + update WITHOUT paid_count (legacy payload) → behaviour unchanged (period granted)', entitled(await getSub(s2), MS(T + 10 * DAY)))
  const s3 = legacyPaidRecord('sub_syn_L3', { status: 'active' })
  await ingest(s3, evt('subscription.charged', 'l3_chg', { sub: 'sub_syn_L3', at: T + 2 * DAY, current_end: T + 32 * DAY, paid_count: 2 }))
  ok('R4-1j: legacy paid active record without a period + a renewal charge (paid_count 2) → access', entitled(await getSub(s3), MS(T + 10 * DAY)))
  const s4 = legacyPaidRecord('sub_syn_L4')
  await reconcileAccount(s4, snapshot('cancelled', { paidCount: 3, currentEnd: MS(T + 30 * DAY) }), UID, MS(T + 2 * DAY), RESOLVE, FAST)
  ok('R4-1j: legacy paid + reconcile (cancelled, paid_count 3) → the remaining period is granted', entitled(await getSub(s4), MS(T + 10 * DAY)))
}
{
  // static: the cleared period is NOT used as the never-paid signal (owner: no inference from cleared fields)
  const wh = read('lib/billing/webhook.ts')
  const body = wh.split('export function neverPaidRecord')[1]?.split('\n}')[0] ?? ''
  ok('R4-1 (static): neverPaidRecord does not infer "never paid" from cleared period fields', body.length > 0 && !/currentEnd|currentStart/.test(body))
}
// ── added after the review-5 mutation check (evidence/review5_mutation_check_output.txt): survivors closed ──
{
  // (k) the R4-1 rule keeps the STORED cancel flag as well: zero-payment evidence never invents a scheduled cancel
  const s = await unpaidCancelledByWebhook('sub_syn_Ck')
  await ingest(s, evt('subscription.updated', 'ck_upd', { sub: 'sub_syn_Ck', at: T + 2 * DAY, status: 'cancelled', paid_count: 0, cancel_at_cycle_end: 1 }))
  const d = await getSub(s)
  ok('R4-1k: a zero-payment update keeps the stored cancel flag (no scheduled cancel invented), no period', d.cancelAtCycleEnd === false && d.currentEnd == null && neverEntitled(d))
  const s2 = await unpaidCancelledByReconcile('sub_syn_Ck2')
  await reconcileAccount(s2, snapshot('cancelled', { cancelAtCycleEnd: true }), UID, MS(T + 2 * DAY), RESOLVE, FAST)
  const d2 = await getSub(s2)
  ok('R4-1k: reconcile (paid_count 0, cancel flag set) keeps the stored cancel flag', d2.cancelAtCycleEnd === false && d2.currentEnd == null && neverEntitled(d2))
}
{
  // (l) R2-5 / R3-1 still hold with NO stored record (where the R4-1 rule cannot apply): the earlier rule is
  // tested on its own, not only through the newer defence-in-depth layer
  const s = makeFakeStore()
  await ingest(s, evt('subscription.activated', 'l_act0', { sub: 'sub_syn_N0', at: T + DAY, paid_count: 0 }))
  const d = await getSub(s)
  ok('R2-5b (no stored record): activated with paid_count 0 → no paid state, no period, no access', !!d && !PAID_STATES.includes(d.status) && d.currentEnd == null && neverEntitled(d, T + DAY))
  await ingest(s, evt('subscription.charged', 'l_chg1', { sub: 'sub_syn_N0', at: T + DAY + 60, paid_count: 1, current_end: T + 31 * DAY }))
  ok('R2-5b (no stored record): the confirmed charge then grants', entitled(await getSub(s), MS(T + 2 * DAY)))
  const r = reconcileSubscription(null, { subscriptionId: 'sub_syn_N1', status: 'active', uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 0 }, MS(T + DAY), RESOLVE)
  ok('R2-5c (no local record): an active snapshot with paid_count 0 builds no paid state, no period', !!r.next && !PAID_STATES.includes(r.next.status) && r.next.currentEnd == null && neverEntitled(r.next))
}

// ═══════════ R4-2 · a committed adoption stays successful and is audited exactly once ═══════════
async function paidReplacement(tag, { deferredRow = true } = {}) {
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock)) // intent attached to sub_syn_new_1
  let rowId = null
  if (deferredRow) {
    const ev = evt('subscription.updated', `r42_def_${tag}`, { sub: 'sub_syn_new_1', at: T + 3 * DAY + 900, paid_count: 1 })
    rowId = ev.eventId
    s._set(BILLING_EVENTS, ev.eventId, { id: ev.eventId, type: ev.type, subscriptionId: 'sub_syn_new_1', accountId: UID, payloadDigest: 'd', receivedAt: MS(T + 3 * DAY), processed: false, status: 'deferred', result: 'deferred:unexpected_subscription;reported', normalized: { ...ev }, attempts: 1, processedAt: null, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  }
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  return { s, rz, clock, rowId }
}
/** Fail the FIRST subscription read after the adoption commit (the post-adoption lookup). */
function failReadAfterAdoption(s, newSub = 'sub_syn_new_1') {
  const ctl = { armed: false, hits: 0, enabled: true }
  const commit = s.commitAtomic, readV = s.getVersioned
  s.commitAtomic = async (ws) => {
    const r = await commit(ws)
    if (r && ctl.enabled && ws.some((w) => w.collection === SUBSCRIPTIONS && w.data?.razorpaySubscriptionId === newSub && w.data?.replacementIntent === null)) ctl.armed = true
    return r
  }
  s.getVersioned = async (c, id) => { if (ctl.armed && c === SUBSCRIPTIONS) { ctl.armed = false; ctl.hits++; throw new RetryableStoreError('UNAVAILABLE (synthetic post-adoption read)') } return readV(c, id) }
  return ctl
}
{
  // (a) successful adoption followed by a read failure — reconcileAccount
  const { s, rz } = await paidReplacement('a')
  const f = failReadAfterAdoption(s)
  let out = null, threw = null
  try { out = await reconcileAccount(s, either(rz), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }) } catch (e) { threw = e }
  ok('R4-2a: setup — the adoption committed and the next read failed', f.hits === 1 && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
  ok('R4-2a: the adoption stays SUCCESSFUL (no throw; adopted + healed; the read failure is a replay error)', !threw && out?.replacement === 'adopted' && out?.healed === true && typeof out?.deferredReplay?.error === 'string')
  const audits = await adoptAudits(s)
  ok('R4-2a: exactly ONE adoption audit record, written WITH the adoption (deterministic id)', audits.length === 1 && audits[0].id === `billing-adopt:${UID}:sub_syn_new_1` && audits[0].data.action === 'billing.reconcile' && audits[0].data.meta?.subscriptionId === 'sub_syn_new_1')
}
{
  // (b) the same failure inside the cron sweep: the account is NOT reported as failed, but queued for retry
  const { s, rz, rowId } = await paidReplacement('b')
  failReadAfterAdoption(s)
  const res = await reconcileDue(s, either(rz), { now: MS(T + 4 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r42b' })
  const o = res.outcomes.find((x) => x.uid === UID)
  const cp = (await s.get('ts_billing_cron', 'reconcile'))?.data
  ok('R4-2b: cron — the adoption is reported as adopted (never as a failed account)', o?.replacement === 'adopted' && o?.healed === true && o?.skipped !== 'error')
  ok('R4-2b: cron — the unfinished replay queues the account for a priority retry', (cp?.retryIds ?? []).includes(UID) && (await getLed(s, rowId)).status === 'deferred')
  await reconcileDue(s, either(rz), { now: MS(T + 5 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r42b_2' })
  ok('R4-2b: the retry run replays the kept row; still exactly one adoption audit', (await getLed(s, rowId)).processed === true && (await adoptAudits(s)).length === 1)
}
{
  // (c) audit retry: the audit write cannot be stored → the adoption is NOT committed without it; the next run commits both
  const { s, rz } = await paidReplacement('c', { deferredRow: false })
  const ctl = { fail: true }
  s.hooks.failCommit = (ws) => (ctl.fail && ws.some((w) => w.collection === AUDIT) ? new RetryableStoreError('UNAVAILABLE (synthetic audit write)') : null)
  let threw = null
  try { await reconcileAccount(s, either(rz), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }) } catch (e) { threw = e }
  const d1 = await getSub(s)
  const a1 = await adoptAudits(s)
  ok('R4-2c: an adoption is never committed without its audit record (all-or-nothing)', (d1.razorpaySubscriptionId === 'sub_syn_new_1') === (a1.length === 1) && a1.length <= 1)
  ok('R4-2c: setup — the audit write was refused, so the adoption is still pending (retried, not lost)', d1.razorpaySubscriptionId === 'sub_OLD' && d1.replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1' && !!threw)
  ctl.fail = false
  const out = await reconcileAccount(s, either(rz), UID, MS(T + 5 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  ok('R4-2c: the retry run adopts AND audits it, once', out.replacement === 'adopted' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1' && (await adoptAudits(s)).length === 1)
}
{
  // (d) duplicate retry: a lost commit response, re-runs, the replacement's own webhook — never a second audit
  const { s, rz } = await paidReplacement('d', { deferredRow: false })
  const commit = s.commitAtomic; let lose = true
  s.commitAtomic = async (ws) => { const r = await commit(ws); if (r && lose && ws.some((w) => w.collection === AUDIT)) { lose = false; throw new RetryableStoreError('commit response lost (synthetic)') } return r }
  let out = null, threw = null
  try { out = await reconcileAccount(s, either(rz), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }) } catch (e) { threw = e }
  ok('R4-2d: a lost commit response is retried and recognised as already adopted (not an error)', !threw && ['adopted', 'adopted_elsewhere'].includes(out?.replacement) && out?.skipped !== 'error')
  await reconcileAccount(s, either(rz), UID, MS(T + 5 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  await reconcileReplacementIntent(s, rz.fetchSnapshot, UID, MS(T + 5 * DAY), { finder: rz.findByOperation, cancel: rz.cancelSubscription }, FAST)
  await ingest(s, evt('subscription.activated', 'r42d_act', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 10, paid_count: 1, current_end: T + 33 * DAY }))
  await reconcileDue(s, either(rz), { now: MS(T + 6 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r42d' })
  const audits = await adoptAudits(s)
  ok('R4-2d: after the retries, re-runs and the replacement webhook: exactly ONE adoption audit record', audits.length === 1)
}
{
  // (e) concurrent adopters (two reconcile runs + the replacement webhook racing) → one adoption, one audit
  const { s, rz } = await paidReplacement('e', { deferredRow: false })
  const all = barrier(2)
  let gate = 2
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && gate > 0) { gate--; await all() } }
  const outs = await Promise.all([
    reconcileAccount(s, either(rz), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }),
    reconcileReplacementIntent(s, rz.fetchSnapshot, UID, MS(T + 4 * DAY), { finder: rz.findByOperation, cancel: rz.cancelSubscription }, FAST),
  ])
  s.hooks.afterRead = null
  await ingest(s, evt('subscription.activated', 'r42e_act', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 10, paid_count: 1, current_end: T + 33 * DAY }))
  ok('R4-2e: racing adopters → exactly one "adopted", the other recognises it', outs.filter((o) => (o.replacement ?? o.outcome) === 'adopted').length === 1 && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
  ok('R4-2e: racing adopters → exactly ONE adoption audit record', (await adoptAudits(s)).length === 1)
}
{
  // (f) the webhook (event) adoption path is audited atomically too, once, and a later cron adds none
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  const opNote = rz.subs.get('sub_syn_new_1').notes.op
  const ev = evt('subscription.activated', 'r42f_act', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 10, paid_count: 1, current_end: T + 33 * DAY, op: opNote })
  const r1 = await ingest(s, ev)
  const r2 = await ingest(s, ev) // redelivery
  await reconcileDue(s, either(rz), { now: MS(T + 4 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r42f' })
  ok('R4-2f: setup — the replacement was adopted by its own webhook', r1.decision === 'adopt_replacement' && r2.duplicate === true && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
  ok('R4-2f: the event adoption carries exactly ONE adoption audit record (redelivery + cron add none)', (await adoptAudits(s)).length === 1)
  const route = read('app/api/trustseal/webhooks/razorpay/route.ts')
  ok('R4-2f (static): the webhook route does not write a second audit for an adoption', /decision !== 'adopt_replacement'/.test(route))
  const cron = read('app/api/cron/billing-reconcile/route.ts')
  ok('R4-2f (static): the cron does not write a second audit for an adoption', /o\.replacement !== 'adopted'/.test(cron))
}
{
  // (g) an entry that ALREADY exists under the adoption's id (e.g. restored from a backup) never blocks the adoption
  const { s, rz } = await paidReplacement('g', { deferredRow: false })
  s._set(AUDIT, `billing-adopt:${UID}:sub_syn_new_1`, { ts: MS(T), action: 'billing.reconcile', actor: 'system', subject: UID, ok: true, meta: { replacement: 'adopted', subscriptionId: 'sub_syn_new_1' } })
  let out = null, threw = null
  try { out = await reconcileAccount(s, either(rz), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription }) } catch (e) { threw = e }
  ok('R4-2g: a pre-existing entry under the adoption id never blocks the adoption, and is not duplicated', !threw && out?.replacement === 'adopted' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1' && (await adoptAudits(s)).length === 1)
}

// ═══════════ R4-3 · deferred-event warnings survive any replay; reported durably, exactly once ═══════════
/** The replacement's event arrives BEFORE it is attached → kept 'deferred' (unexpected_subscription). */
async function earlyEventAccount(tag, over = {}) {
  const s = await cancelScheduledAccount(over.endSec ? { endSec: over.endSec } : {}); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  const ev = evt(over.type ?? 'subscription.updated', `r43_${tag}`, { sub: 'sub_syn_new_1', at: T + 3 * DAY + 1, paid_count: 0, status: 'created', ...(over.fields ?? {}) })
  const first = await ingest(s, ev)
  return { s, rz, clock, ev, first }
}
{
  // (a) the deferred row keeps its reason durably (format unchanged) and the result names it as pending
  const { s, ev, first } = await earlyEventAccount('a')
  const led = await getLed(s, ev.eventId)
  ok('R4-3a: setup — the early event is deferred with its reason (row format unchanged)', first.deferred === true && first.decision === 'unexpected_subscription' && led.status === 'deferred' && led.result === 'deferred:unexpected_subscription')
  ok('R4-3a: the reason is a PENDING review until a warning for it is stored', JSON.stringify(first.pendingReviews) === '["unexpected_subscription"]' && JSON.stringify(pendingOf(led.result)) === '["unexpected_subscription"]')
}
{
  // (b) /reactivate (checkout of the replacement) processes the deferred row BEFORE the webhook redelivery
  const { s, rz, clock, ev } = await earlyEventAccount('b')
  const rep = reporter()
  const r = await runReactivation(s, UID, ports(rz, clock, { report: rep.report }))
  const led = await getLed(s, ev.eventId)
  ok('R4-3b: setup — the replacement is attached and the deferred row replayed (processed)', r.status === 200 && led.processed === true)
  ok('R4-3b: the replay reports the carried warning (stored once) and marks it reported', rep.stored.size === 1 && rep.stored.has(`review:${ev.eventId}:unexpected_subscription`) && pendingOf(led.result).length === 0 && /review=unexpected_subscription;reported/.test(led.result))
  const again = await ingest(s, ev) // Razorpay's redelivery after the earlier non-2xx
  ok('R4-3b: the later redelivery is a plain duplicate (nothing left to report, no second record)', again.duplicate === true && again.pendingReview === undefined && rep.stored.size === 1)
}
{
  // (b2) /subscribe (checkout) adopts a paid replacement and replays its deferred row. The old
  // subscription's paid period (+ grace) is over by then, so checkout reaches the open intent.
  const { s, rz, clock, ev } = await earlyEventAccount('b2', { endSec: T + 3 * DAY + 3600 })
  await runReactivation(s, UID, ports(rz, clock)) // attached; NO reporter on this request: the warning stays pending
  const mid = await getLed(s, ev.eventId)
  ok('R4-3b2: setup — replayed without a reporter: processed, warning still PENDING (carried, not dropped)', mid.processed === true && JSON.stringify(pendingOf(mid.result)) === '["unexpected_subscription"]')
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  const rep = reporter()
  const coPorts = { createSubscription: async () => null, persistPending: async () => null, fetchSnapshot: rz.fetchSnapshot, cancelSubscription: rz.cancelSubscription, findByOperation: rz.findByOperation, now: () => MS(T + 7 * DAY), retry: FAST, report: rep.report }
  const co = await runCheckout(s, { uid: UID, planId: PLAN, tier: 'pro', interval: 'monthly' }, coPorts)
  ok('R4-3b2: the checkout adopts the paid replacement (409 already_subscribed) and reports the pending warning', co.status === 409 && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1' && rep.stored.size === 1 && pendingOf((await getLed(s, ev.eventId)).result).length === 0)
}
{
  // (c) the cron processes the deferred event before the redelivery; (d) warning-store failure, then retry
  const { s, rz, ev } = await earlyEventAccount('c')
  await runReactivation(s, UID, ports(rz, { now: MS(T + 3 * DAY) })) // no reporter: pending carried
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  const rep = reporter(); rep.ctl.fail = true
  const cron = (now, runId) => reconcileDue(s, either(rz), { now, resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId, report: rep.report })
  const res1 = await cron(MS(T + 4 * DAY), 'run_r43c_1')
  const o1 = res1.outcomes.find((x) => x.uid === UID)
  const cp1 = (await s.get('ts_billing_cron', 'reconcile'))?.data
  ok('R4-3c: setup — the cron adopted the replacement while the warning store was failing', o1?.replacement === 'adopted' && rep.ctl.calls.length >= 1 && rep.stored.size === 0)
  ok('R4-3d: a warning that could not be stored stays PENDING on the row (never marked reported)', JSON.stringify(pendingOf((await getLed(s, ev.eventId)).result)) === '["unexpected_subscription"]')
  ok('R4-3d: the unstored warning makes the account a retry (named in the outcome, queued)', (o1?.deferredReplay?.reviewsUnreported ?? 0) >= 1 && (cp1?.retryIds ?? []).includes(UID) && res1.errors >= 1)
  const redeliv = await ingest(s, ev)
  ok('R4-3d: meanwhile a webhook redelivery still surfaces the pending reason (route reports it)', redeliv.duplicate === true && redeliv.pendingReview === 'unexpected_subscription')
  rep.ctl.fail = false
  await cron(MS(T + 5 * DAY), 'run_r43c_2')
  const led = await getLed(s, ev.eventId)
  ok('R4-3c: the next cron run stores the warning and marks it reported', rep.stored.size === 1 && pendingOf(led.result).length === 0 && /review=unexpected_subscription;reported/.test(led.result))
  const calls = rep.ctl.calls.length
  await cron(MS(T + 6 * DAY), 'run_r43c_3')
  const dup = await ingest(s, ev)
  ok('R4-3e: later runs and a duplicate delivery report nothing again (one record, no new attempts)', rep.ctl.calls.length === calls && dup.duplicate === true && dup.pendingReview === undefined && rep.stored.size === 1)
}
{
  // (e) concurrent reporting of the same pending warning (cron replay + two redeliveries) → ONE record, marked once
  const { s, rz, ev } = await earlyEventAccount('e')
  await runReactivation(s, UID, ports(rz, { now: MS(T + 3 * DAY) }))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5)
  const rep = reporter()
  const [, d1, d2] = await Promise.all([
    reconcileDue(s, either(rz), { now: MS(T + 4 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r43e', report: rep.report }),
    ingest(s, ev), ingest(s, ev),
  ])
  // what the route does with each delivery's result: store every pending reason, then mark it
  for (const d of [d1, d2]) {
    const reasons = d.pendingReviews ?? (d.pendingReview ? [d.pendingReview] : [])
    for (const reason of reasons) if (await rep.report({ eventId: ev.eventId, reason, type: ev.type, subscriptionId: ev.subscriptionId, accountId: UID, via: 'webhook' })) await W.markReviewReported(s, ev.eventId, FAST, reason)
  }
  const res = (await getLed(s, ev.eventId)).result
  ok('R4-3e: concurrent reporters → one stored record, reported exactly once on the row', rep.stored.size === 1 && (res.match(/;reported/g) || []).length === 1 && pendingOf(res).length === 0)
}
{
  // (f) a CHANGED review reason while the first warning is still unstored: both are kept, each reported once
  const s = await cancelScheduledAccount()
  const ev = evt('subscription.activated', 'r43_f', { sub: 'sub_syn_X', at: T + 3 * DAY, paid_count: 1 })
  const a = await ingest(s, ev) // unexpected_subscription (the stored one does not renew); its warning is NOT stored
  await setCancelScheduled(s, UID, 'sub_OLD', false, FAST) // cancel withdrawn → the same event is now a possible double charge
  const b = await ingest(s, ev) // redelivery: still deferred, new reason
  const led = await getLed(s, 'r43_f')
  ok('R4-3f: setup — the reason changed from unexpected_subscription to concurrent_subscription', a.decision === 'unexpected_subscription' && b.decision === 'concurrent_subscription' && b.deferred === true)
  ok('R4-3f: BOTH reasons are pending on the row (the older one is not overwritten)', JSON.stringify([...pendingOf(led.result)].sort()) === '["concurrent_subscription","unexpected_subscription"]' && JSON.stringify([...(b.pendingReviews ?? [])].sort()) === '["concurrent_subscription","unexpected_subscription"]')
  await W.markReviewReported(s, 'r43_f', FAST, 'concurrent_subscription')
  const l2 = await getLed(s, 'r43_f')
  ok('R4-3f: marking one reason reported leaves the other pending (per-reason marking)', JSON.stringify(pendingOf(l2.result)) === '["unexpected_subscription"]')
  await W.markReviewReported(s, 'r43_f', FAST, 'unexpected_subscription')
  ok('R4-3f: … and then nothing is pending', pendingOf((await getLed(s, 'r43_f')).result).length === 0)
}
{
  // (f3) marking NAMES its reason: marking the second pending reason leaves the first one pending
  const s = await cancelScheduledAccount()
  const ev = evt('subscription.activated', 'r43_f3', { sub: 'sub_syn_X', at: T + 3 * DAY, paid_count: 1 })
  await ingest(s, ev)
  await setCancelScheduled(s, UID, 'sub_OLD', false, FAST)
  await ingest(s, ev)
  const order = pendingOf((await getLed(s, 'r43_f3')).result)
  await W.markReviewReported(s, 'r43_f3', FAST, order[1])
  ok('R4-3f3: marking the second pending reason by name leaves the first one pending', order.length === 2 && JSON.stringify(pendingOf((await getLed(s, 'r43_f3')).result)) === JSON.stringify([order[0]]))
}
{
  // (f2) a replay whose own decision is a NEW review reason reports both the carried and the new one
  const { s, rz, clock, ev } = await earlyEventAccount('f2', { fields: { plan_id: 'plan_syn_pro_y' } }) // a plan the replacement will NOT have
  const rep = reporter()
  await runReactivation(s, UID, ports(rz, clock, { report: rep.report }))
  const led = await getLed(s, ev.eventId)
  ok('R4-3f2: replay of a mismatching event: carried + replay-time reasons both stored, none pending', led.processed === true && rep.stored.has(`review:${ev.eventId}:unexpected_subscription`) && rep.stored.size >= 2 && pendingOf(led.result).length === 0)
}
{
  // (g) no lost payment evidence: a deferred CHARGE replayed by the cron while the warning store fails
  const { s, rz, ev } = await earlyEventAccount('g', { type: 'subscription.charged', fields: { status: 'active', paid_count: 1, current_start: T + 3 * DAY + 1, current_end: T + 33 * DAY } })
  await runReactivation(s, UID, ports(rz, { now: MS(T + 3 * DAY) }))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 1)
  const rep = reporter(); rep.ctl.fail = true
  await reconcileDue(s, either(rz), { now: MS(T + 4 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r43g', report: rep.report })
  const led = await getLed(s, ev.eventId)
  const d = await getSub(s)
  ok('R4-3g: the charge is never discarded: row kept with its payload (paid_count 1), processed', led && led.processed === true && led.normalized?.paidCount === 1 && led.normalized?.type === 'subscription.charged')
  ok('R4-3g: the payment is reflected: adopted replacement entitled through the paid period', d.razorpaySubscriptionId === 'sub_syn_new_1' && entitled(d, MS(T + 10 * DAY)) && entitled(d, MS(T + 32 * DAY)))
  ok('R4-3g: and its warning is still pending (store failed) — not lost', JSON.stringify(pendingOf(led.result)) === '["unexpected_subscription"]')
}
{
  // static + wiring: one key format, and every production replay entry point is given the durable reporter
  ok('R4-3 (static): the lib key equals the route key format review:<eventId>:<reason>', typeof W.reviewWarningKey === 'function' && W.reviewWarningKey('evt_syn', 'unmapped_plan') === 'review:evt_syn:unmapped_plan')
  const cron = read('app/api/cron/billing-reconcile/route.ts')
  const rea = read('app/api/trustseal/billing/reactivate/route.ts')
  const sub = read('app/api/trustseal/billing/subscribe/route.ts')
  ok('R4-3 (wiring): cron, /reactivate and /subscribe pass the durable review reporter', [cron, rea, sub].every((src) => /report: storeReviewWarning/.test(src)))
  const rec = read('lib/billing/reconcile.ts'); const reac = read('lib/billing/reactivation.ts'); const co = read('lib/billing/checkout.ts')
  ok('R4-3 (wiring): every replay call site forwards the reporter', (rec.match(/report: ports\.report/g) || []).length >= 2 && /report: ports\.report/.test(reac) && /report: ports\.report/.test(co))
}

console.log(`\nBilling CodeRabbit review-5 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
