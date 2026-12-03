// TrustSeal Billing — regression tests for the CodeRabbit review of PR #134 @ 8cd2e60
// (findings X1, I1–I15, O1, M10–M16 …; see ops CODERABBIT_8cd2e60_FINDINGS_MATRIX). Each block
// reproduces the reported defect against the REAL modules and asserts the fixed behaviour.
// Synthetic ids only; fake store + synthetic Razorpay; no network, no Firestore, no Razorpay.
// Requires Node ≥ 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review2.mjs
import { makeFakeStore, yieldTicks } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, isReviewDecision, REPLACEMENT_TTL_MS } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent, createPendingSubscription, casMutateSubscription, beginReplacementIntent } from '../lib/billing/writer.ts'
import { reconcileAccount } from '../lib/billing/reconcile.ts'
import { runReactivation } from '../lib/billing/reactivation.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'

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
    async createSubscription({ planId, uid, totalCount, operationId, expireBy }) {
      rz.calls.create++; await yieldTicks(1)
      const id = `sub_syn_new_${++seq}`
      subs.set(id, { id, plan_id: planId, status: 'created', paid_count: 0, total_count: totalCount, notes: operationId ? { uid, op: operationId } : { uid }, short_url: `https://checkout.example.test/${id}`, current_start: null, current_end: null, expire_by: expireBy ?? null })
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

console.log(`\nBilling CodeRabbit review-2 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
