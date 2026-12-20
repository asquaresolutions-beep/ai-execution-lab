// TrustSeal Billing — regression tests for the CodeRabbit review of PR #134 @ 5ddb5cc
// (findings R2-1 … R2-23; see ops TRUSTSEAL_CR_8cd2e60_FIX_IMPLEMENTATION_REPORT §7). Each block
// first REPRODUCED the reported defect on 5ddb5cc (evidence/review3_on_5ddb5cc.txt) and now
// asserts the fixed behaviour. Real modules; fake store + synthetic Razorpay; synthetic ids only.
// Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review3.mjs
import fs from 'node:fs'
import { makeFakeStore, yieldTicks, barrier } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, isReviewDecision, REPLACEMENT_TTL_MS } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, createPendingSubscription, casMutateSubscription } from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0, reconcileDue as reconcileDue0 } from '../lib/billing/reconcile.ts'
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
const runReactivation = (s, u, p) => runReactivation0(s, u, { verifyFirstPayment: FP_VERIFIED, ...p })
const runCheckout = (s, r, p) => runCheckout0(s, r, { verifyFirstPayment: FP_VERIFIED, ...p })

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const MIN = 60_000
const PLAN = 'plan_syn_pro_m', BIZ = 'plan_syn_biz_m'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: PLAN, RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: BIZ }
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' }, plan_syn_pro_y: { tier: 'pro', interval: 'yearly' }, plan_syn_biz_m: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const UID = 'user_syn_R3'

const evt = (event, eventId, { sub = 'sub_OLD', uid = UID, at = T, plan = PLAN, op, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: op ? { uid, op } : { uid }, ...over } } },
}, eventId)
const ingest = (s, e, extra = {}) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST, ...extra })
const getSub = async (s, uid = UID) => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null
const entitled = (d, ms) => deriveEntitlement(d, ms).active

function fakeRazorpay() {
  const subs = new Map(); let seq = 0
  const rz = {
    subs, calls: { create: 0, fetch: 0, find: 0, cancel: 0 }, timeoutNextCreate: false, cancelFails: false, onFetch: null, cancelArgs: [],
    async createSubscription({ planId, uid, totalCount, operationId, expireBySec }) {
      rz.calls.create++; await yieldTicks(1)
      const id = `sub_syn_new_${++seq}`
      subs.set(id, { id, plan_id: planId, status: 'created', paid_count: 0, total_count: totalCount, notes: operationId ? { uid, op: operationId } : { uid }, short_url: `https://checkout.example.test/${id}`, current_start: null, current_end: null, expire_by: expireBySec ?? null })
      if (rz.timeoutNextCreate) { rz.timeoutNextCreate = false; return null }
      return { id, shortUrl: subs.get(id).short_url, planId, status: 'created', customerId: null }
    },
    async fetchSnapshot(id) {
      rz.calls.fetch++
      if (rz.onFetch) await rz.onFetch(id)
      const r = subs.get(id)
      return r ? { subscriptionId: id, status: r.status, uid: r.notes.uid ?? null, planId: r.plan_id, currentStart: r.current_start, currentEnd: r.current_end, cancelAtCycleEnd: false, operationId: r.notes.op ?? null, paidCount: r.paid_count, shortUrl: r.short_url } : null
    },
    async findByOperation({ planId, uid, operationId }) {
      rz.calls.find++
      for (const r of subs.values()) if (r.notes.op === operationId && r.notes.uid === uid && r.plan_id === planId) return { status: 'found', subscriptionId: r.id, shortUrl: r.short_url }
      return { status: 'not_found' }
    },
    async cancelSubscription(id, atCycleEnd) {
      rz.calls.cancel++; rz.cancelArgs.push(atCycleEnd)
      if (rz.cancelFails) return false
      const r = subs.get(id)
      if (r && r.status === 'created' && r.paid_count === 0 && atCycleEnd === false) { r.status = 'cancelled'; return true }
      return false
    },
    pay(id, startSec) { const r = subs.get(id); r.status = 'active'; r.paid_count = 1; r.current_start = MS(startSec); r.current_end = MS(startSec + 30 * DAY) },
    set(id, patch) { Object.assign(subs.get(id), patch) },
  }
  return rz
}
const ports = (rz, clock, extra = {}) => { let n = 0; return { createSubscription: rz.createSubscription, fetchSnapshot: rz.fetchSnapshot, findByOperation: rz.findByOperation, cancelSubscription: rz.cancelSubscription, newOperationId: () => `op_syn_${++n}`, now: () => clock.now, env: ENV, retry: FAST, ...extra } }
async function cancelScheduledAccount({ uid = UID, endSec = T + 30 * DAY, s = makeFakeStore() } = {}) {
  await createPendingSubscription(s, { uid, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `o_act_${uid}`, { uid, at: T + 1, current_end: endSec }))
  await ingest(s, evt('subscription.updated', `o_upd_${uid}`, { uid, at: T + 2 * DAY, cancel_at_cycle_end: 1, current_end: endSec }))
  return s
}
const oldSnap = (status, endSec, cancel = true) => async (id) => (id === 'sub_OLD' ? { subscriptionId: 'sub_OLD', status, uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(endSec), cancelAtCycleEnd: cancel, operationId: null, paidCount: 1 } : null)
const either = (rz, old) => async (id, o) => (id === 'sub_OLD' ? old(id) : rz.fetchSnapshot(id, o))
const coPorts = (s, rz, clock, { planId = PLAN, tier = 'pro', persist } = {}) => ({
  createSubscription: ({ expireBySec }) => rz.createSubscription({ planId, uid: UID, totalCount: 12, expireBySec }),
  persistPending: persist ?? (({ id, customerId, expectPrevious }) => createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: id, razorpayPlanId: planId, razorpayCustomerId: customerId, plan: tier }, clock.now, FAST, { expectPrevious })),
  fetchSnapshot: rz.fetchSnapshot, cancelSubscription: rz.cancelSubscription, findByOperation: rz.findByOperation, now: () => clock.now, retry: FAST,
})
const coReq = (planId = PLAN, tier = 'pro') => ({ uid: UID, planId, tier, interval: 'monthly' })
const activePro = (sub = 'sub_syn_A', over = {}) => async (s) => {
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: sub, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `act_${sub}`, { sub, at: T + 1, current_end: T + 30 * DAY, ...over }))
}

// ═══════════ R2-1 · a downgrade is applied only when Razorpay corroborates the TARGET status ═══════════
{
  const run = async (snapStatus, type) => {
    const s = makeFakeStore(); const rz = fakeRazorpay(); await activePro()(s)
    rz.subs.set('sub_syn_A', { id: 'sub_syn_A', plan_id: PLAN, status: snapStatus, paid_count: 1, notes: { uid: UID }, short_url: null, current_start: MS(T + 1), current_end: MS(T + 30 * DAY) })
    const r = await ingest(s, evt(type, `r21_${snapStatus}_${type}`, { sub: 'sub_syn_A', at: T + 5 * DAY }), { confirm: rz.fetchSnapshot })
    return { r, d: await getSub(s) }
  }
  const c = await run('cancelled', 'subscription.pending')
  ok('R2-1: delayed pending while Razorpay says CANCELLED → not written as past_due (stale_vs_provider)', c.r.decision === 'stale_vs_provider' && c.d.status !== 'past_due')
  const h = await run('halted', 'subscription.pending')
  ok('R2-1: pending event while Razorpay says HALTED → not applied as past_due', h.r.decision === 'stale_vs_provider' && h.d.status !== 'past_due')
  const p = await run('pending', 'subscription.pending')
  ok('R2-1: genuine pending (Razorpay pending) is still applied', p.r.decision === 'apply' && p.d.status === 'past_due')
  const hh = await run('halted', 'subscription.halted')
  ok('R2-1: genuine halt (Razorpay halted) is still applied', hh.r.decision === 'apply' && hh.d.status === 'halted')
}

// ═══════════ R2-2 · payment evidence from a superseded UNPAID checkout is flagged, even without a charge event ═══════════
{
  const s = makeFakeStore(); await activePro('sub_syn_B')(s)
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, supersededSubscriptions: [{ razorpaySubscriptionId: 'sub_syn_U', kind: 'unpaid_checkout', at: MS(T) }, { razorpaySubscriptionId: 'sub_syn_P', kind: 'replaced', at: MS(T) }] }, result: null }), FAST)
  const paidEnd = await ingest(s, evt('subscription.cancelled', 'r22_paid_end', { sub: 'sub_syn_U', at: T + 9, paid_count: 1 }))
  ok('R2-2: superseded unpaid checkout ENDS with paid_count 1 → superseded_payment (deferred + review)', paidEnd.decision === 'superseded_payment' && paidEnd.deferred === true && isReviewDecision(paidEnd.decision) && (await getLed(s, 'r22_paid_end')).processed === false)
  const unpaidEnd = await ingest(s, evt('subscription.cancelled', 'r22_unpaid_end', { sub: 'sub_syn_U', at: T + 10, paid_count: 0 }))
  ok('R2-2: a confirmed UNPAID end of it stays a silent no-op', unpaidEnd.decision === 'stale_subscription' && !unpaidEnd.deferred)
  const replacedEnd = await ingest(s, evt('subscription.cancelled', 'r22_replaced_end', { sub: 'sub_syn_P', at: T + 11, paid_count: 1 }))
  ok('R2-2: the END of a previously PAID (replaced) subscription is expected → no false review', replacedEnd.decision === 'stale_subscription' && !replacedEnd.deferred)
  ok('R2-2: the account never switched (never adopted)', (await getSub(s)).razorpaySubscriptionId === 'sub_syn_B')
}

// ═══════════ R2-4 · replayed (deferred) plan changes get the same provider check as live events ═══════════
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  rz.timeoutNextCreate = true
  await runReactivation(s, UID, ports(rz, clock)) // intent 'creating', sub_syn_new_1 at Razorpay on PLAN
  const def = await ingest(s, evt('subscription.updated', 'r24_def', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 500, plan: BIZ })) // no notes.op → deferred
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5) // Razorpay: paid, on PLAN (Pro)
  const r = await reconcileAccount(s, either(rz, oldSnap('active', T + 30 * DAY)), UID, MS(T + 4 * DAY), RESOLVE, FAST, { finder: rz.findByOperation, cancel: rz.cancelSubscription })
  const d = await getSub(s)
  ok('R2-4: setup — deferred, then the replacement is adopted on Pro', def.deferred === true && r.replacement === 'adopted' && d.razorpaySubscriptionId === 'sub_syn_new_1')
  ok('R2-4: the replayed Business plan change is checked against Razorpay (Pro) → NOT applied', d.plan === 'pro' && d.razorpayPlanId === PLAN && (await getLed(s, 'r24_def')).result?.startsWith('noop:stale_vs_provider'))
}

// ═══════════ R2-5 · no paid entitlement without payment evidence (explicit paid_count 0) ═══════════
{
  // (a) replacement activation with paid_count 0 is NOT adopted; the later charge is
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  const act0 = await ingest(s, evt('subscription.activated', 'r25_act0', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 10, op, paid_count: 0 }))
  ok('R2-5a: replacement activated with paid_count 0 → kept correlated, NOT adopted', act0.decision !== 'adopt_replacement' && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD' && (await getSub(s)).replacementIntent?.razorpaySubscriptionId === 'sub_syn_new_1')
  const chg = await ingest(s, evt('subscription.charged', 'r25_chg', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 20, op, paid_count: 1, current_end: T + 33 * DAY }))
  ok('R2-5a: the confirmed charge then adopts it', chg.decision === 'adopt_replacement' && (await getSub(s)).razorpaySubscriptionId === 'sub_syn_new_1')
  // (b) first subscription: activated with paid_count 0 grants nothing; the charge does
  const s2 = makeFakeStore()
  await createPendingSubscription(s2, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s2, evt('subscription.activated', 'r25_first_act0', { sub: 'sub_syn_A', at: T + 1, paid_count: 0 }))
  const d2 = await getSub(s2)
  ok('R2-5b: first subscription activated with paid_count 0 → NO paid entitlement', d2.status !== 'active' && !entitled(d2, MS(T + DAY)))
  await ingest(s2, evt('subscription.charged', 'r25_first_chg', { sub: 'sub_syn_A', at: T + 2, paid_count: 1 }))
  ok('R2-5b: entitlement starts with the confirmed charge', (await getSub(s2)).status === 'active' && entitled(await getSub(s2), MS(T + DAY)))
  // (c) reconcile never heals an unpaid record to active from a paid_count-0 snapshot
  const s3 = makeFakeStore()
  await createPendingSubscription(s3, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_C', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  const snap0 = async (id) => ({ subscriptionId: id, status: 'active', uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 0 })
  await reconcileAccount(s3, snap0, UID, MS(T + DAY), RESOLVE, FAST)
  ok('R2-5c: reconcile with an active snapshot but paid_count 0 → no paid entitlement', !entitled(await getSub(s3), MS(T + DAY)))
  // (d) legacy payloads without paid_count keep working
  const s4 = makeFakeStore()
  await createPendingSubscription(s4, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_D', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s4, evt('subscription.activated', 'r25_legacy', { sub: 'sub_syn_D', at: T + 1 }))
  ok('R2-5d: activation without paid_count (legacy payload) still activates', (await getSub(s4)).status === 'active')
}

// ═══════════ R2-3 · an unresolved loser retirement is recorded even when no subscription record exists yet ═══════════
{
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  rz.cancelFails = true
  const failingPersist = async () => { throw new Error('store write failed before the first write (synthetic)') }
  let threw = false
  try { await runCheckout(s, coReq(), coPorts(s, rz, clock, { persist: failingPersist })) } catch { threw = true }
  const d = await getSub(s)
  ok('R2-3: failed pending write + unconfirmed cancel → retire_pending recorded on a minimal record (no paid tier)', threw && (d?.supersededSubscriptions ?? []).some((x) => x.razorpaySubscriptionId === 'sub_syn_new_1' && x.kind === 'retire_pending') && !entitled(d, MS(T)))
  rz.cancelFails = true
  const c0 = rz.calls.create
  const next = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  ok('R2-3: the next checkout is BLOCKED (409 checkout_unresolved), nothing created', next.status === 409 && next.body.error === 'checkout_unresolved' && rz.calls.create === c0)
}

// ═══════════ R2-10 · a winner whose commit landed (response lost) never cancels its own published checkout ═══════════
{
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const orig = s.commitAtomic; let lost = false
  s.commitAtomic = async (ws) => { const okc = await orig(ws); if (!lost && okc && ws.some((w) => w.collection === SUBSCRIPTIONS && w.data.status === 'created')) { lost = true; throw new RetryableStoreError('commit response lost (synthetic)') } return okc }
  const r = await runCheckout(s, coReq(), coPorts(s, rz, clock))
  s.commitAtomic = orig
  const d = await getSub(s)
  ok('R2-10: commit landed, response lost → 200 with ITS checkout; the Razorpay subscription is NOT cancelled', lost === true && r.status === 200 && !!r.body.shortUrl && d.razorpaySubscriptionId === r.body.subscriptionId && rz.subs.get(r.body.subscriptionId).status === 'created' && rz.calls.cancel === 0)
}

// ── sweep helpers ──
const CPC = 'ts_billing_cron', CPID = 'reconcile'
const getCp = async (s) => (await s.get(CPC, CPID))?.data ?? null
async function seedActive(s, uid, sub) {
  await createPendingSubscription(s, { uid, interval: 'monthly', razorpaySubscriptionId: sub, razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', `act_${uid}`, { uid, sub, at: T + 1, current_end: T + 30 * DAY }))
}

// ═══════════ R2-6 · one shared run deadline: no Razorpay call starts after it; unfinished work is retried first ═══════════
{
  const s = makeFakeStore(); const rz = fakeRazorpay()
  await seedActive(s, 'user_syn_a_plain', 'sub_plain')
  rz.subs.set('sub_plain', { id: 'sub_plain', plan_id: PLAN, status: 'active', paid_count: 1, notes: { uid: 'user_syn_a_plain' }, short_url: null, current_start: MS(T + 1), current_end: MS(T + 30 * DAY) })
  const s2 = await cancelScheduledAccount({ uid: 'user_syn_b_retire', s })
  const clock = { now: MS(T + 3 * DAY) }
  const rzPorts = ports(rz, clock); rzPorts.createSubscription = rz.createSubscription
  // a replacement for user_syn_b_retire, unpaid, past its TTL → reconcile must retire it (2+ Razorpay calls)
  const { beginReplacementIntent, attachReplacementSubscription } = await import('../lib/billing/writer.ts')
  await beginReplacementIntent(s2, 'user_syn_b_retire', { operationId: 'op_syn_r26', razorpayPlanId: PLAN, tier: 'pro', interval: 'monthly' }, MS(T + 3 * DAY), FAST)
  rz.subs.set('sub_syn_r26', { id: 'sub_syn_r26', plan_id: PLAN, status: 'created', paid_count: 0, notes: { uid: 'user_syn_b_retire', op: 'op_syn_r26' }, short_url: 'x', current_start: null, current_end: null })
  await attachReplacementSubscription(s2, 'user_syn_b_retire', 'op_syn_r26', { razorpaySubscriptionId: 'sub_syn_r26', shortUrl: 'x' }, MS(T + 3 * DAY), FAST)
  let t = 0; const callsAt = []
  const slowFetch = async (id, o) => { callsAt.push(t); t += id === 'sub_plain' ? 44_000 : 8_000; return id === 'sub_OLD' ? oldSnap('active', T + 30 * DAY)(id) : rz.fetchSnapshot(id) }
  const slowCancel = async (id, cae) => { callsAt.push(t); t += 1_000; return rz.cancelSubscription(id, cae) }
  const res = await reconcileDue(s, slowFetch, { now: MS(T + 3 * DAY) + REPLACEMENT_TTL_MS + MIN, resolvePlan: RESOLVE, clock: () => t, cancel: slowCancel, finder: rz.findByOperation, runId: 'run_r26' })
  ok('R2-6: no Razorpay call STARTS at/after the hard deadline (budget 45 s + 5 s)', callsAt.every((x) => x < 50_000))
  ok('R2-6: the run is truncated and the unfinished account is queued FIRST for the next run', res.truncated === true && (await getCp(s)).retryIds[0] === 'user_syn_b_retire')
  ok('R2-6: nothing was retired on a half-finished attempt (checkout still open, intent kept)', rz.subs.get('sub_syn_r26').status === 'created' && (await getSub(s, 'user_syn_b_retire')).replacementIntent?.razorpaySubscriptionId === 'sub_syn_r26')
}

// ═══════════ R2-7 · slow failing retries cannot starve the cursor ═══════════
{
  const s = makeFakeStore()
  const fails = ['user_syn_f1', 'user_syn_f2', 'user_syn_f3'], scan = ['user_syn_s1', 'user_syn_s2']
  for (const u of [...fails, ...scan]) await seedActive(s, u, `sub_${u}`)
  s._set(CPC, CPID, { id: CPID, cursor: null, retryIds: fails, leaseOwner: null, leaseUntil: 0, lastRunAt: null, lastRun: null, updatedAt: 0 })
  s.hooks.failCommit = (ws) => (ws.some((w) => w.collection === SUBSCRIPTIONS && fails.includes(w.id)) ? new Error('PERMISSION_DENIED (synthetic)') : null)
  let t = 0; const visited = []
  const fetcher = async (id) => { const u = id.replace(/^sub_/, ''); visited.push(u); t += fails.includes(u) ? 20_000 : 1_000; return { subscriptionId: id, status: 'active', uid: u, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 60 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 1 } }
  const res = await reconcileDue(s, fetcher, { now: MS(T + DAY), resolvePlan: RESOLVE, clock: () => t, runId: 'run_r27' })
  s.hooks.failCommit = null
  ok('R2-7: retries leave budget for the cursor scan (a cursor account is processed this run)', scan.some((u) => visited.includes(u)) && !res.locked)
  const cp7 = await getCp(s)
  ok('R2-7: every failing retry stays queued (retried-and-failed or not reached) — none dropped', fails.every((u) => cp7.retryIds.includes(u)))
}

// ═══════════ R2-9 · a failed deferred replay keeps the account eligible (even expired, intent cleared) ═══════════
{
  const s = await cancelScheduledAccount(); const rz = fakeRazorpay(); const clock = { now: MS(T + 3 * DAY) }
  await runReactivation(s, UID, ports(rz, clock))
  const op = (await getSub(s)).replacementIntent.operationId
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, status: 'expired' }, result: null }), FAST)
  rz.pay('sub_syn_new_1', T + 3 * DAY + 5); rz.set('sub_syn_new_1', { status: 'completed' }) // paid, then completed
  const ev = evt('subscription.updated', 'r29_def', { sub: 'sub_syn_new_1', at: T + 3 * DAY + 600 })
  s._set(BILLING_EVENTS, 'r29_def', { id: 'r29_def', type: ev.type, subscriptionId: 'sub_syn_new_1', accountId: UID, payloadDigest: 'd', receivedAt: MS(T + 3 * DAY), processed: false, status: 'deferred', result: 'deferred:unexpected_subscription', normalized: { ...ev }, attempts: 1, processedAt: null, paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null })
  let n = 0
  s.hooks.failCommit = (ws) => (ws.some((w) => w.collection === BILLING_EVENTS && w.id === 'r29_def') && n++ === 0 ? new Error('PERMISSION_DENIED (synthetic)') : null)
  const both = either(rz, oldSnap('completed', T + 30 * DAY, false))
  const r1 = await reconcileDue(s, both, { now: MS(T + 4 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r29_1' })
  s.hooks.failCommit = null
  const d = await getSub(s)
  ok('R2-9: setup — adopted (paid, completed → expired), intent cleared, replay failed', r1.outcomes.some((o) => o.uid === UID && o.replacement === 'adopted') && d.status === 'expired' && !d.replacementIntent && (await getLed(s, 'r29_def')).status === 'deferred')
  await reconcileDue(s, both, { now: MS(T + 5 * DAY), resolvePlan: RESOLVE, finder: rz.findByOperation, cancel: rz.cancelSubscription, runId: 'run_r29_2' })
  ok('R2-9: the next run retries the expired account and replays the row', (await getLed(s, 'r29_def')).processed === true)
}

// ═══════════ R2-13 · failures beyond the retry cap are reported, not promised a priority retry ═══════════
{
  const s = makeFakeStore(); const ids = []
  for (let i = 0; i < 53; i++) { const u = `user_syn_cap${String(i).padStart(2, '0')}`; ids.push(u); await seedActive(s, u, `sub_${u}`) }
  s.hooks.failCommit = (ws) => (ws.some((w) => w.collection === SUBSCRIPTIONS) ? new Error('PERMISSION_DENIED (synthetic)') : null)
  const drift = async (id) => ({ subscriptionId: id, status: 'active', uid: id.replace(/^sub_/, ''), planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 60 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 1 })
  const res = await reconcileDue(s, drift, { now: MS(T + DAY), resolvePlan: RESOLVE, runId: 'run_r213', limit: 100 })
  s.hooks.failCommit = null
  ok('R2-13: 53 failures → 50 queued for priority retry, 3 reported as awaiting the cyclic scan', res.errors === 53 && (await getCp(s)).retryIds.length === 50 && Array.isArray(res.retryOverflow) && res.retryOverflow.length === 3)
}

// ═══════════ R2-12 · the webhook route does not claim "nothing was committed" on a 500 ═══════════
{
  const route = read('app/api/trustseal/webhooks/razorpay/route.ts')
  ok('R2-12: the 500 comment describes the durable ledger state (no "nothing was committed" claim)', !/the event row remains\s+\/\/\s*processed=false \(nothing was committed\)/.test(route) && !/nothing was committed/.test(route))
}

// ═══════════ R2-15 · the test fake rejects an invalid mask NAME like production ═══════════
{
  const s = makeFakeStore(); s._set('c', 'w1', { x: 0, 'a.b': 1 }); const v = s.version('c', 'w1'); const w0 = s.writes()
  let threw = false
  try { await s.commitAtomic([{ collection: 'c', id: 'w1', data: { 'a.b': 2 }, mask: ['a.b'], precondition: { version: v } }]) } catch { threw = true }
  ok('R2-15: fake rejects a present-but-invalid mask field name before any change', threw && s.version('c', 'w1') === v && s.writes() === w0 && (await s.get('c', 'w1')).data['a.b'] === 1)
}

// ═══════════ R2-10 · each own-write guard on its own (defence in depth, both tested) ═══════════
{
  // writer guard: a retried pending write that finds THIS checkout already stored is success
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_own', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  const before = JSON.stringify(await getSub(s))
  let err = null
  try { await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_own', razorpayPlanId: PLAN, plan: 'pro' }, MS(T) + 5, FAST, { expectPrevious: null }) } catch (e) { err = e }
  ok('R2-10 (writer guard): re-running the SAME pending write is success, record unchanged', err === null && JSON.stringify(await getSub(s)) === before)
}
{
  // checkout guard: if the write reports a conflict but the record already holds THIS checkout, it is published
  const s = makeFakeStore(); const rz = fakeRazorpay(); const clock = { now: MS(T) }
  const { SubscriptionConflictError } = await import('../lib/billing/writer.ts')
  const persist = async ({ id, customerId }) => {
    await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: id, razorpayPlanId: PLAN, razorpayCustomerId: customerId, plan: 'pro' }, clock.now, FAST)
    throw new SubscriptionConflictError('checkout_in_progress') // e.g. a retried write that misread its own record
  }
  const r = await runCheckout(s, coReq(), coPorts(s, rz, clock, { persist }))
  ok('R2-10 (checkout guard): conflict reported but THIS checkout is stored → 200 with it, never cancelled', r.status === 200 && r.body.subscriptionId === 'sub_syn_new_1' && rz.subs.get('sub_syn_new_1').status === 'created' && rz.calls.cancel === 0)
}

console.log(`\nBilling CodeRabbit review-3 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
