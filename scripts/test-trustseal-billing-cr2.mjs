// TrustSeal Billing — SAFETY CR-2 tests: explicit replacement identity + reconcile recovery.
// Runs the REAL reactivation service (lib/billing/reactivation.ts), writer, state machine
// and reconcile against the concurrency-capable fake store and a SYNTHETIC in-memory
// "Razorpay" (subscriptions with notes, paid_count, short_url; create can be made to time
// out after succeeding server-side). No network, no Firestore, no real Razorpay.
// Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-cr2.mjs
import fs from 'node:fs'
import { makeFakeStore, barrier, yieldTicks } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, classifyEvent, applyTransition, isReviewDecision, REPLACEMENT_TTL_MS, REPLACEMENT_CREATE_GRACE_MS, REPLACEMENT_CREATE_ABANDON_MS } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, createPendingSubscription, casMutateSubscription, beginReplacementIntent, attachReplacementSubscription, processDeferredEvents as processDeferredEvents0, SubscriptionConflictError } from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0 } from '../lib/billing/reconcile.ts'
import { runReactivation as runReactivation0 } from '../lib/billing/reactivation.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const processDeferredEvents = (s, id, o = {}) => processDeferredEvents0(s, id, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })
const runReactivation = (s, u, p) => runReactivation0(s, u, { verifyFirstPayment: FP_VERIFIED, ...p })

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_biz_m' }
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' }, plan_syn_pro_y: { tier: 'pro', interval: 'yearly' }, plan_syn_biz_m: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const UID = 'user_syn_R'

const evt = (event, eventId, { sub = 'sub_OLD', uid = UID, at = T, plan = 'plan_syn_pro_m', op, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: op ? { uid, op } : { uid }, ...over } } },
}, eventId)
const ingest = (s, e) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST })
const getSub = async (s, uid = UID) => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null
const ent = (d, sec) => deriveEntitlement(d, MS(sec))

/** Synthetic Razorpay: create (optionally "times out" after creating), fetch, list-by-operation, pay. */
function fakeRazorpay() {
  const subs = new Map()
  let seq = 0
  const rz = {
    subs, calls: { create: 0, fetch: 0, find: 0 }, timeoutNextCreate: false, fetchFails: false, findFails: false,
    async createSubscription({ planId, uid, totalCount, operationId }) {
      rz.calls.create++
      await yieldTicks(1)
      const id = `sub_syn_new_${++seq}`
      subs.set(id, { id, plan_id: planId, status: 'created', paid_count: 0, total_count: totalCount, notes: { uid, op: operationId }, short_url: `https://checkout.example.test/${id}`, current_start: null, current_end: null })
      if (rz.timeoutNextCreate) { rz.timeoutNextCreate = false; return null } // created in Razorpay, response lost
      return { id, shortUrl: subs.get(id).short_url }
    },
    async fetchSnapshot(id) {
      rz.calls.fetch++
      if (rz.fetchFails) throw new Error('synthetic timeout')
      const r = subs.get(id)
      return r ? { subscriptionId: id, status: r.status, uid: r.notes.uid, planId: r.plan_id, currentStart: r.current_start, currentEnd: r.current_end, cancelAtCycleEnd: false, operationId: r.notes.op ?? null, paidCount: r.paid_count } : null
    },
    async findByOperation({ planId, uid, operationId }) {
      rz.calls.find++
      if (rz.findFails) return { status: 'error' }
      for (const r of subs.values()) if (r.notes.op === operationId && r.notes.uid === uid && r.plan_id === planId) return { status: 'found', subscriptionId: r.id, shortUrl: r.short_url }
      return { status: 'not_found' }
    },
    pay(id, startSec) { const r = subs.get(id); r.status = 'active'; r.paid_count = 1; r.current_start = MS(startSec); r.current_end = MS(startSec + 30 * DAY) },
    set(id, patch) { Object.assign(subs.get(id), patch) },
    // cancel at Razorpay: only an unpaid 'created' subscription ends (synthetic)
    // records atCycleEnd; only an IMMEDIATE cancel (false) ends an unpaid checkout (CodeRabbit R2-23)
    async cancelSubscription(id, atCycleEnd) { rz.calls.cancel = (rz.calls.cancel ?? 0) + 1; (rz.cancelArgs ??= []).push(atCycleEnd); const r = subs.get(id); if (r && r.status === 'created' && r.paid_count === 0 && atCycleEnd === false) { r.status = 'cancelled'; return true } return false },
  }
  return rz
}
const ports = (rz, clock, extra = {}) => {
  let n = 0
  return { createSubscription: rz.createSubscription, fetchSnapshot: rz.fetchSnapshot, findByOperation: rz.findByOperation, newOperationId: () => `op_syn_${++n}`, now: () => clock.now, env: ENV, retry: FAST, ...extra }
}

/** Account with a paid Pro subscription (sub_OLD) scheduled to cancel at cycle end. */
async function cancelScheduledAccount(tier = 'pro', plan = 'plan_syn_pro_m') {
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: plan, plan: tier }, MS(T))
  await ingest(s, evt('subscription.activated', 'o_act', { at: T + 1, plan, current_end: T + 30 * DAY }))
  await ingest(s, evt('subscription.updated', 'o_upd', { at: T + 2 * DAY, plan, cancel_at_cycle_end: 1, current_end: T + 30 * DAY }))
  return s
}

// ══ 1. reactivation creates + persists the expected replacement identity ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  const res = await runReactivation(s, UID, ports(rz, clock))
  const d = await getSub(s); const i = d.replacementIntent
  ok('#1 reactivate → 200 with the new subscription checkout', res.status === 200 && res.body.subscriptionId === 'sub_syn_new_1' && res.body.shortUrl === 'https://checkout.example.test/sub_syn_new_1')
  ok('#1 intent persisted: id, plan, tier, interval, previous sub, operation, timestamps', i && i.razorpaySubscriptionId === 'sub_syn_new_1' && i.razorpayPlanId === 'plan_syn_pro_m' && i.tier === 'pro' && i.interval === 'monthly' && i.replacesSubscriptionId === 'sub_OLD' && i.state === 'awaiting_payment' && typeof i.operationId === 'string' && i.createdAt === MS(T + 3 * DAY) && i.updatedAt === MS(T + 3 * DAY))
  ok('#1 Razorpay subscription carries notes.op = intent operation id and notes.uid', rz.subs.get('sub_syn_new_1').notes.op === i.operationId && rz.subs.get('sub_syn_new_1').notes.uid === UID)
  ok('#1 current entitlement untouched (old paid period continues)', d.razorpaySubscriptionId === 'sub_OLD' && ent(d, T + 4 * DAY).active === true)
}

// ══ 2 + 3. OLD subscription activation / charge after the replacement intent ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const opBefore = (await getSub(s)).replacementIntent.operationId
  const lateAct = await ingest(s, evt('subscription.activated', 'o_late_act', { at: T + 1 - 5, current_end: T + 30 * DAY })) // older delivery of the old activation
  ok('#2 old activation (older) after intent → out_of_order, nothing changes', lateAct.applied === false && lateAct.decision === 'out_of_order')
  const oldCharge = await ingest(s, evt('subscription.charged', 'o_charge', { at: T + 3 * DAY + 10, current_end: T + 30 * DAY, cancel_at_cycle_end: 1 }))
  const d = await getSub(s)
  ok('#3 old subscription charge applies to the OLD subscription only', oldCharge.decision === 'apply' && d.razorpaySubscriptionId === 'sub_OLD')
  ok('#2/#3 the replacement intent is untouched by old-subscription events', d.replacementIntent?.operationId === opBefore && d.replacementIntent.razorpaySubscriptionId === 'sub_syn_new_1')
  rz.pay('sub_syn_new_1', T + 3 * DAY + 100)
  const adopt = await ingest(s, evt('subscription.activated', 'n_act', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 100, op: opBefore, current_end: T + 33 * DAY }))
  ok('#2/#3 the expected replacement is still adopted afterwards', adopt.decision === 'adopt_replacement' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
}

// ══ 4 + 5 + 6. only the expected replacement is adopted; old cancel after adoption; unknown id refused ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  const other = await ingest(s, evt('subscription.activated', 'y_act', { sub: 'sub_syn_UNKNOWN', at: T + 3 * DAY + 50 }))
  ok('#5/#6 an UNKNOWN subscription activation is refused (never adopted)', other.applied === false && other.decision === 'unexpected_subscription' && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD')
  ok('#6 it is kept DURABLY (ledger deferred, not processed) and flagged for review', other.deferred === true && (await getLed(s, 'y_act')).status === 'deferred' && (await getLed(s, 'y_act')).processed === false && isReviewDecision(other.decision))
  const x = await ingest(s, evt('subscription.activated', 'x_act', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 60, op, current_end: T + 33 * DAY }))
  const d = await getSub(s)
  ok('#5 the EXPECTED replacement is adopted (tier/interval from the intent, intent cleared)', x.decision === 'adopt_replacement' && d.razorpaySubscriptionId === 'sub_syn_new_1' && d.plan === 'pro' && d.interval === 'monthly' && d.replacementIntent === null && d.cancelAtCycleEnd === false)
  ok('#5 the old subscription is superseded as "replaced"', d.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === 'sub_OLD' && x.kind === 'replaced'))
  const oldCancel = await ingest(s, evt('subscription.cancelled', 'o_cancel', { at: T + 30 * DAY, current_end: T + 30 * DAY }))
  const d2 = await getSub(s)
  ok('#4 old cancellation after the successful replacement → stale_subscription, refused', oldCancel.applied === false && oldCancel.decision === 'stale_subscription')
  ok('#4 customer stays entitled on the replacement after the old period ends', d2.status === 'active' && ent(d2, T + 31 * DAY).active === true)
}

// ══ 7. wrong ACCOUNT identity  ·  8. wrong PLAN identity ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  const wrongOp = await ingest(s, evt('subscription.activated', 'w_op', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 10, op: 'op_forged' }))
  ok('#7 expected id but a different notes.op → replacement_mismatch, never adopted', wrongOp.decision === 'replacement_mismatch' && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD')
  const mine = JSON.stringify(await getSub(s))
  await ingest(s, evt('subscription.activated', 'w_uid', { sub: 'sub_syn_new_1', uid: 'user_syn_OTHER', at: T + 3 * DAY + 11, op }))
  ok('#7 an event whose notes.uid names ANOTHER account never touches this account (record + intent unchanged)', JSON.stringify(await getSub(s)) === mine)
  const wrongPlan = await ingest(s, evt('subscription.activated', 'w_plan', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 12, op, plan: 'plan_syn_pro_y' }))
  const d = await getSub(s)
  ok('#8 expected replacement on a DIFFERENT plan id → replacement_mismatch, no paid entitlement from it', wrongPlan.decision === 'replacement_mismatch' && d.razorpaySubscriptionId === 'sub_OLD' && d.replacementIntent?.operationId === op)
  // reconcile identity checks on the snapshot
  rz.pay('sub_syn_new_1', T + 3 * DAY + 20)
  rz.set('sub_syn_new_1', { notes: { uid: 'user_syn_OTHER', op } })
  const r1 = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  ok('#7 reconcile: snapshot carrying another account → mismatch, not adopted, intent kept', r1.replacement === 'mismatch' && r1.replacementReason === 'account' && (await getSub(s)).replacementIntent?.operationId === op && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD')
  rz.set('sub_syn_new_1', { notes: { uid: UID, op }, plan_id: 'plan_syn_biz_m' })
  const r2 = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  ok('#8 reconcile: snapshot on a different plan → mismatch, not adopted', r2.replacement === 'mismatch' && r2.replacementReason === 'plan' && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD')
}

// ══ 9. activation arrives BEFORE the replacement id is stored locally (correlated by notes.op) ══
{
  const s = await cancelScheduledAccount()
  const begun = await beginReplacementIntent(s, UID, { operationId: 'op_syn_early', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  ok('#9 setup: intent is "creating" with no id yet', begun.ok && (await getSub(s)).replacementIntent.razorpaySubscriptionId === null)
  const early = await ingest(s, evt('subscription.activated', 'e_early', { sub: 'sub_syn_EARLY', at: T + 3 * DAY + 5, op: 'op_syn_early', current_end: T + 33 * DAY }))
  const d = await getSub(s)
  ok('#9 activation matched by notes.op → adopted although the id was not stored yet', early.decision === 'adopt_replacement' && d.razorpaySubscriptionId === 'sub_syn_EARLY' && d.replacementIntent === null)
  const late = await attachReplacementSubscription(s, UID, 'op_syn_early', { razorpaySubscriptionId: 'sub_syn_EARLY', shortUrl: 'x' }, MS(T + 3 * DAY), FAST)
  ok('#9 the late attach recognises the replacement as already adopted (no double write)', late === 'adopted')
  const s2 = await cancelScheduledAccount()
  await beginReplacementIntent(s2, UID, { operationId: 'op_syn_auth', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  const corr = await ingest(s2, evt('subscription.authenticated', 'e_auth', { sub: 'sub_syn_AUTH', at: T + 3 * DAY + 5, op: 'op_syn_auth' }))
  ok('#9 an early authenticated (op match) records the id without changing entitlement', corr.decision === 'correlate_replacement' && (await getSub(s2)).replacementIntent.razorpaySubscriptionId === 'sub_syn_AUTH' && (await getSub(s2)).razorpaySubscriptionId === 'sub_OLD')
}

// ══ 10. an event received before correlation is processed LATER (durable, not discarded) ══
{
  const s = await cancelScheduledAccount()
  await beginReplacementIntent(s, UID, { operationId: 'op_syn_d', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  // notes without op (cannot be correlated yet)
  const first = await ingest(s, evt('subscription.activated', 'e_d', { sub: 'sub_syn_D', at: T + 3 * DAY + 5, current_end: T + 33 * DAY }))
  ok('#10 uncorrelatable event → deferred durably (acknowledged, not applied, not discarded)', first.deferred === true && (await getLed(s, 'e_d')).status === 'deferred' && (await getLed(s, 'e_d')).normalized?.subscriptionId === 'sub_syn_D')
  await attachReplacementSubscription(s, UID, 'op_syn_d', { razorpaySubscriptionId: 'sub_syn_D', shortUrl: null }, MS(T + 3 * DAY), FAST)
  const re = await processDeferredEvents(s, 'sub_syn_D', { resolvePlan: RESOLVE, retry: FAST })
  const d = await getSub(s)
  ok('#10 once correlated, the deferred event is re-processed and adopts', re.reprocessed === 1 && re.applied === 1 && d.razorpaySubscriptionId === 'sub_syn_D' && (await getLed(s, 'e_d')).processed === true)
  const again = await processDeferredEvents(s, 'sub_syn_D', { resolvePlan: RESOLVE, retry: FAST })
  ok('#10 re-processing is idempotent (nothing left deferred)', again.reprocessed === 0)
}

// ══ 11 + 12 + 14. first activation webhook LOST → reconcile adopts; repeated runs are idempotent ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 100) // paid, but no webhook ever arrives
  const r = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  const d = await getSub(s)
  ok('#11/#12 reconcile discovers the paid replacement and ADOPTS it', r.replacement === 'adopted' && r.healed === true && d.razorpaySubscriptionId === 'sub_syn_new_1' && d.status === 'active' && d.replacementIntent === null)
  ok('#11 never Free: entitled on the replacement after the old period ends', ent(d, T + 31 * DAY).active === true && ent(d, T + 31 * DAY).plan === 'pro')
  ok('#11 adoption watermark = replacement period start (older events stay out of order)', d.lastEventAt === MS(T + 3 * DAY + 100) && d.lastEventId === null)
  const lateAuth = await ingest(s, evt('subscription.authenticated', 'n_auth_late', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 200 }))
  ok('#11 a late authenticated of the adopted subscription never moves it back to created', (await getSub(s)).status === 'active' && lateAuth.decision === 'apply')
  const w0 = s.writes()
  const again1 = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 5 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  const again2 = await reconcileAccount(s, rz.fetchSnapshot, UID, MS(T + 6 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  const d2 = await getSub(s)
  ok('#14 repeated reconcile runs: no second adoption, no writes', again1.replacement === undefined && again2.replacement === undefined && s.writes() === w0)
  ok('#14 the old subscription is superseded exactly once', d2.supersededSubscriptions.filter((x) => x.razorpaySubscriptionId === 'sub_OLD').length === 1)
}

// ══ 13. Razorpay fetch fails temporarily → no downgrade, intent kept, adopted later ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  rz.pay('sub_syn_new_1', T + 3 * DAY + 100)
  const before = await getSub(s)
  rz.fetchFails = true
  const oldEndedFetcher = async (id) => { if (id === 'sub_OLD') return { subscriptionId: 'sub_OLD', status: 'cancelled', uid: UID, planId: 'plan_syn_pro_m', currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false }; return rz.fetchSnapshot(id) }
  const r = await reconcileAccount(s, oldEndedFetcher, UID, MS(T + 31 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  const d = await getSub(s)
  ok('#13 replacement fetch failed → skipped replacement_unknown', r.skipped === 'replacement_unknown' && r.replacement === 'unknown')
  ok('#13 the OLD subscription is NOT healed to cancelled meanwhile (no downgrade on a failed fetch)', d.status === before.status && d.razorpaySubscriptionId === 'sub_OLD')
  ok('#13 the intent is kept for the next run', d.replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1')
  rz.fetchFails = false
  const r2 = await reconcileAccount(s, oldEndedFetcher, UID, MS(T + 31 * DAY), RESOLVE, FAST, { finder: rz.findByOperation })
  ok('#13 next run (fetch OK) adopts the paid replacement', r2.replacement === 'adopted' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
}

// ══ 15. repeated / concurrent Reactivate never creates duplicate subscriptions ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  const p = ports(rz, clock)
  const a = await runReactivation(s, UID, p)
  clock.now += 60_000
  const b = await runReactivation(s, UID, p)
  ok('#15 a repeated Reactivate returns the SAME pending subscription (no second create)', rz.calls.create === 1 && b.status === 200 && b.body.pending === true && b.body.subscriptionId === a.body.subscriptionId && b.body.shortUrl === a.body.shortUrl)
  const s2 = await cancelScheduledAccount(); const rz2 = fakeRazorpay(); const p2 = ports(rz2, { now: MS(T + 3 * DAY) })
  const rs = await Promise.all([runReactivation(s2, UID, p2), runReactivation(s2, UID, p2), runReactivation(s2, UID, p2)])
  ok('#15 three concurrent Reactivate clicks → exactly ONE Razorpay subscription', rz2.calls.create === 1 && rs.filter((r) => r.status === 200 && r.body.shortUrl).length === 1 && rs.filter((r) => r.status === 409).length === 2)
}

// ══ 16. create times out AFTER Razorpay created the subscription ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  const p = ports(rz, clock)
  rz.timeoutNextCreate = true
  const first = await runReactivation(s, UID, p)
  ok('#16 lost create response → 502 retryable; intent stays "creating"', first.status === 502 && first.body.retryable === true && (await getSub(s)).replacementIntent.state === 'creating' && rz.subs.size === 1)
  clock.now += 30_000
  const soon = await runReactivation(s, UID, p)
  ok('#16 retry inside the create grace window → 409 in progress, nothing created', soon.status === 409 && soon.body.error === 'reactivation_in_progress' && rz.calls.create === 1)
  clock.now += REPLACEMENT_CREATE_GRACE_MS
  const later = await runReactivation(s, UID, p)
  ok('#16 retry after the grace window FINDS the created subscription by notes.op (no duplicate)', later.status === 200 && later.body.subscriptionId === 'sub_syn_new_1' && later.body.shortUrl === 'https://checkout.example.test/sub_syn_new_1' && rz.calls.create === 1 && rz.calls.find >= 1)
  // never created at all: after the abandon window the intent is cleared and ONE new create happens
  const s3 = await cancelScheduledAccount(); const rz3 = fakeRazorpay(); const c3 = { now: MS(T + 3 * DAY) }
  await beginReplacementIntent(s3, UID, { operationId: 'op_syn_lost', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, c3.now, FAST)
  c3.now += REPLACEMENT_CREATE_ABANDON_MS + 1000
  const fresh = await runReactivation(s3, UID, ports(rz3, c3))
  ok('#16 never-created intent past the abandon window → cleared, then exactly one new subscription', fresh.status === 200 && rz3.calls.create === 1 && (await getSub(s3)).replacementIntent.operationId !== 'op_syn_lost')
  rz3.findFails = true
  const s4 = await cancelScheduledAccount(); const c4 = { now: MS(T + 3 * DAY) }
  await beginReplacementIntent(s4, UID, { operationId: 'op_syn_unk', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, c4.now, FAST)
  c4.now += REPLACEMENT_CREATE_GRACE_MS + 1000
  const unk = await runReactivation(s4, UID, ports(rz3, c4))
  ok('#16 lookup failing → 503 retryable, NO blind second create', unk.status === 503 && rz3.calls.create === 1)
}

// ══ 17. concurrent subscription flagged without granting incorrect entitlement ══
{
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', 'o_act', { at: T + 1, current_end: T + 30 * DAY }))
  const before = await getSub(s)
  const r = await ingest(s, evt('subscription.charged', 'c_dbl', { sub: 'sub_syn_SECOND', at: T + 2 * DAY, plan: 'plan_syn_biz_m', current_end: T + 60 * DAY }))
  const d = await getSub(s)
  ok('#17 a second subscription charging while the first renews → concurrent_subscription (flagged)', r.decision === 'concurrent_subscription' && isReviewDecision(r.decision) && r.deferred === true)
  const same = (x) => JSON.stringify(ent(d, x)) === JSON.stringify(ent(before, x))
  ok('#17 no entitlement change: same subscription, tier, period; entitlement identical at every instant', d.razorpaySubscriptionId === 'sub_OLD' && d.plan === 'pro' && d.currentEnd === before.currentEnd && [T + DAY, T + 31 * DAY, T + 35 * DAY, T + 60 * DAY].every(same))
}

// ══ CodeRabbit CR-2 path: delayed activation of an EARLIER subscription after a new /subscribe ══
{
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_A', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, MS(T)) // abandoned checkout A
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_B', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, MS(T + 60)) // new checkout B
  const d0 = await getSub(s)
  ok('CR-2/subscribe: the earlier checkout is recorded as superseded (unpaid_checkout)', d0.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === 'sub_A' && x.kind === 'unpaid_checkout'))
  const lateA = await ingest(s, evt('subscription.activated', 'a_late', { sub: 'sub_A', at: T + 120, current_end: T + 30 * DAY }))
  // CodeRabbit 8cd2e60 X1: a PAYMENT of a superseded subscription is never adopted AND never
  // silently discarded — it is kept durably (deferred) and flagged for review.
  ok('CR-2/subscribe: delayed activation of the earlier subscription → superseded_payment, never adopted', lateA.decision === 'superseded_payment' && (await getSub(s)).razorpaySubscriptionId === 'sub_B' && (await getSub(s)).status === 'created')
  ok('CR-2/subscribe: that paid event is kept (deferred, unprocessed) and flagged for review', lateA.deferred === true && isReviewDecision(lateA.decision) && (await getLed(s, 'a_late')).status === 'deferred' && (await getLed(s, 'a_late')).processed === false)
  const b = await ingest(s, evt('subscription.activated', 'b_act', { sub: 'sub_B', at: T + 130, current_end: T + 30 * DAY }))
  ok('CR-2/subscribe: the genuine new subscription then activates normally', b.decision === 'apply' && (await getSub(s)).status === 'active' && (await getSub(s)).razorpaySubscriptionId === 'sub_B')
}

// ══ /subscribe is refused while a reactivation is pending (no double purchase) ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  // make the account non-entitled so only the intent can block
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, status: 'cancelled', currentEnd: MS(T + 3 * DAY) - 1 }, result: null }))
  let code = null
  try { await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_dup', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, MS(T + 3 * DAY) + 1000) } catch (e) { code = e instanceof SubscriptionConflictError ? e.code : 'other' }
  ok('subscribe: second checkout refused while a fresh reactivation intent exists', code === 'reactivation_pending')
  // CodeRabbit 8cd2e60 I3/I4: the decision logic moved to lib/billing/checkout.ts (runCheckout);
  // the route delegates to it and binds the Razorpay create to the signed-in account.
  {
    const route = read('app/api/trustseal/billing/subscribe/route.ts'), co = read('lib/billing/checkout.ts')
    const iIntent = co.indexOf('if (cur?.replacementIntent) {'), iRefuse = co.indexOf("retryable(409, 'reactivation_pending')"), iCreate = co.indexOf('ports.createSubscription(')
    ok('subscribe: an open reactivation is resolved (and refused) BEFORE anything is created in Razorpay', iIntent > 0 && iRefuse > iIntent && iCreate > iRefuse)
    ok('subscribe route: Razorpay create only through runCheckout (bound to the signed-in uid)', route.indexOf('runCheckout(') > 0 && route.indexOf('runCheckout(') < route.indexOf('createSubscription({ planId, uid: user.uid'))
  }
}

// ══ replacement ends unpaid · TTL abandonment ══
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  // CodeRabbit 8cd2e60 I11: abandonment requires a Razorpay-confirmed END with paid_count 0 in
  // the payload (Razorpay webhook payloads carry paid_count).
  const ab = await ingest(s, evt('subscription.cancelled', 'x_cancel', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 50, op, paid_count: 0 }))
  const d = await getSub(s)
  ok('abandoned replacement (cancelled before payment) → intent cleared, id superseded', ab.decision === 'replacement_abandoned' && d.replacementIntent === null && d.supersededSubscriptions.some((x) => x.razorpaySubscriptionId === 'sub_syn_new_1' && x.kind === 'abandoned_replacement'))
  const lateAct = await ingest(s, evt('subscription.activated', 'x_late', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 60, op }))
  ok('an abandoned replacement can never be adopted later (its payment is kept + flagged, X1)', lateAct.decision === 'superseded_payment' && lateAct.deferred === true && isReviewDecision(lateAct.decision) && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD')
  const s2 = await cancelScheduledAccount(); const rz2 = fakeRazorpay(); const c2 = { now: MS(T + 3 * DAY) }
  await runReactivation(s2, UID, ports(rz2, c2))
  // CodeRabbit 8cd2e60 I8 (owner decision 3 Dec): an OPEN replacement past its TTL is retired at
  // Razorpay first (verified unpaid, cancelled, re-read) — never just forgotten locally.
  const r0 = await reconcileAccount(s2, rz2.fetchSnapshot, UID, MS(T + 3 * DAY) + REPLACEMENT_TTL_MS + 1000, RESOLVE, FAST, { finder: rz2.findByOperation })
  ok('reconcile: past TTL WITHOUT a cancel port → retire_unresolved, intent kept, still payable checkout never forgotten', r0.replacement === 'retire_unresolved' && (await getSub(s2)).replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1')
  const r = await reconcileAccount(s2, rz2.fetchSnapshot, UID, MS(T + 3 * DAY) + REPLACEMENT_TTL_MS + 1000, RESOLVE, FAST, { finder: rz2.findByOperation, cancel: rz2.cancelSubscription })
  ok('reconcile: the retirement requested an IMMEDIATE cancel (cancel_at_cycle_end = false)', Array.isArray(rz2.cancelArgs) && rz2.cancelArgs.length > 0 && rz2.cancelArgs.every((a) => a === false))
  ok('reconcile: unpaid replacement past its TTL → cancelled at Razorpay, then abandoned (documented terminal outcome)', r.replacement === 'abandoned' && (await getSub(s2)).replacementIntent === null && rz2.subs.get('sub_syn_new_1').status === 'cancelled')
}

// ══ CR-3 #11: replacement-intent persistence races a webhook for the old subscription ══
{
  const s = await cancelScheduledAccount()
  const b = barrier(2); let n = 2
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && n > 0) { n--; await b() } }
  const [begun] = await Promise.all([
    beginReplacementIntent(s, UID, { operationId: 'op_syn_race', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST),
    ingest(s, evt('subscription.updated', 'o_race', { at: T + 3 * DAY, cancel_at_cycle_end: 1, current_end: T + 31 * DAY })),
  ])
  const d = await getSub(s)
  ok('CR-3 #11: intent write and concurrent webhook both preserved (no lost update)', begun.ok && d.replacementIntent?.operationId === 'op_syn_race' && d.lastEventId === 'o_race' && d.currentEnd === MS(T + 31 * DAY))
}

// ══ static: no cross-clock comparison in classification; no heuristic adoption left ══
{
  const wh = read('lib/billing/webhook.ts')
  const cls = wh.slice(wh.indexOf('export function classifyEvent'), wh.indexOf('export function adoptReplacement'))
  ok('static: classifyEvent never compares event time with the intent (server) timestamps', !/intent\.(createdAt|updatedAt)/.test(cls) && !/Date\.now/.test(cls))
  ok("static: the heuristic 'adopt' decision no longer exists", !/'adopt'\s*[|:]/.test(wh) && /'adopt_replacement'/.test(wh))
  // B1: the lookup URL now also carries the documented `to` bound; page size is a named constant (100).
  ok('static: Razorpay create stamps notes.op; lookup reads only documented list params', /op: opts\.operationId/.test(read('lib/billing/razorpay.ts')) && /plan_id=\$\{encodeURIComponent\(q\.planId\)\}&from=\$\{from\}&to=\$\{to\}&count=\$\{OPERATION_LOOKUP_PAGE_SIZE\}&skip=/.test(read('lib/billing/razorpay.ts')) && /export const OPERATION_LOOKUP_PAGE_SIZE = 100\b/.test(read('lib/billing/razorpay.ts')))
}

console.log(`\nBilling SAFETY CR-2 (explicit replacement) tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
