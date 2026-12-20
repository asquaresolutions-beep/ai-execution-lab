// TrustSeal Billing — SAFETY PHASE 1 tests (stale-subscription events + plan identity).
// Runtime coverage of the REAL pure state machine (webhook.ts), the REAL writer
// (writer.ts) and the REAL reconcile service (reconcile.ts) against a fake in-memory
// store, plus static asserts for the Next/'@/'-bound routes (repo convention;
// `next build` is the integration proof). No network, no Razorpay, no Firestore.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-safety.mjs
import fs from 'node:fs'
import { createHmac } from 'node:crypto'
import { verifyRazorpaySignature, parseRazorpayEvent, applyTransition, classifyEvent, reconcileSubscription, resolvePlanIdentity, pendingSubscription, isPaidTier, InvalidPlanTierError } from '../lib/billing/webhook.ts'
import { persistEventOnce, applyAndUpsert as applyAndUpsert0, markProcessed, processSubscriptionEvent as processSubscriptionEvent0, processDeferredEvents as processDeferredEvents0, createPendingSubscription, beginReplacementIntent, attachReplacementSubscription } from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0, reconcileDue as reconcileDue0 } from '../lib/billing/reconcile.ts'
import { planIdentityForRazorpayPlanId, planTierForRazorpayPlanId, planOption, PLAN_OPTIONS } from '../lib/billing/plans.ts'
import { deriveEntitlement, SUBSCRIPTIONS, BILLING_EVENTS } from '../lib/billing/model.ts'

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))

// billing-safety CR-3: every billing writer now requires conditional atomic commits
// (getVersioned/commitAtomic). The shared fake enforces that contract (per-document
// versions, all-or-nothing commits) with the same Map semantics as the old inline fake.
import { makeFakeStore } from "./lib/billing-test-store.mjs"
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const applyAndUpsert = (s, e, r, retry, v = FP_VERIFIED) => applyAndUpsert0(s, e, r, retry, v)
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const processDeferredEvents = (s, id, o = {}) => processDeferredEvents0(s, id, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })
const reconcileDue = (s, f, o = {}) => reconcileDue0(s, f, { verifyFirstPayment: FP_VERIFIED, ...o })
const fakeStore = () => makeFakeStore()

// ── configured plans (what the RAZORPAY_PLAN_* env vars hold) ─────
const ENV = {
  RAZORPAY_PLAN_PRO_MONTHLY: 'plan_pro_m',
  RAZORPAY_PLAN_PRO_YEARLY: 'plan_pro_y',
  RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_biz_m',
  // RAZORPAY_PLAN_BUSINESS_YEARLY intentionally unset (as in production)
}
const RESOLVE = (id) => planIdentityForRazorpayPlanId(id, ENV)
// Synthetic stand-ins for the retired live ₹149 "Basic" / ₹299 "Pro" plans (any id
// that is not in the configured RAZORPAY_PLAN_* env vars) — must never map to a tier.
const LEGACY_BASIC = 'plan_legacy_basic_149'
const LEGACY_PRO_299 = 'plan_legacy_pro_299'

// ── Razorpay-shaped event builder (times in SECONDS) ──────────────
const T = 1_750_000_000
const DAY = 86400
const evt = (event, eventId, { sub = 'sub_OLD', plan = 'plan_pro_m', uid = 'user_R', at = T, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: { uid }, ...over } } },
}, eventId)
const ent = (doc, atSec) => deriveEntitlement(doc, atSec * 1000)
const getDoc = async (s, uid = 'user_R') => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null

// CodeRabbit 8cd2e60 N1: runs the PRODUCTION webhook writer (processSubscriptionEvent — durable
// receipt + fresh decision + ONE atomic commit of the transition and the ledger row; events of
// unknown subscriptions are kept 'deferred', unprocessed), not the legacy three-step helpers.
const FAST_RETRY = { sleep: () => new Promise((r) => setImmediate(r)), random: () => 0.5 }
async function ingest(store, event, resolvePlan = RESOLVE) {
  const r = await processSubscriptionEvent(store, event, 'digest', { resolvePlan, retry: FAST_RETRY })
  return r.duplicate ? { duplicate: true } : r
}

// ══ 1 + 4. OLD cancelled event after a NEW active subscription (Pro reactivation) ══
{
  const s = fakeStore()
  await createPendingSubscription(s, { uid: 'user_R', interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  await ingest(s, evt('subscription.activated', 'o1', { at: T + 1, current_end: T + 30 * DAY }))
  await ingest(s, evt('subscription.updated', 'o2', { at: T + 2 * DAY, cancel_at_cycle_end: 1, current_end: T + 30 * DAY }))
  let d = await getDoc(s)
  ok('reactivation(pro): old sub active + cancel-scheduled', d.status === 'active' && d.cancelAtCycleEnd === true && d.razorpaySubscriptionId === 'sub_OLD')

  // reactivation: a NEW subscription on the same Pro plan. CR-2: /billing/reactivate now
  // records it as the EXPLICIT expected replacement first (intent → Razorpay create →
  // attach id); only that subscription may ever be adopted. Its `authenticated` must not
  // touch the still-paid old period (customer stays Pro while paying).
  await beginReplacementIntent(s, 'user_R', { operationId: 'op_R', razorpayPlanId: 'plan_pro_m', tier: 'pro', interval: 'monthly' }, (T + 3 * DAY) * 1000)
  await attachReplacementSubscription(s, 'user_R', 'op_R', { razorpaySubscriptionId: 'sub_NEW', shortUrl: 'https://checkout.example.test/sub_NEW' }, (T + 3 * DAY) * 1000)
  const auth = await ingest(s, evt('subscription.authenticated', 'n0', { sub: 'sub_NEW', at: T + 3 * DAY }))
  d = await getDoc(s)
  ok('reactivation(pro): new sub authenticated → not applied (replacement_pending)', auth.applied === false && auth.decision === 'replacement_pending')
  ok('reactivation(pro): customer still entitled Pro during re-checkout', ent(d, T + 3 * DAY).active === true && d.razorpaySubscriptionId === 'sub_OLD')

  const act = await ingest(s, evt('subscription.activated', 'n1', { sub: 'sub_NEW', at: T + 3 * DAY + 60, current_end: T + 3 * DAY + 30 * DAY }))
  d = await getDoc(s)
  ok('reactivation(pro): new sub activation ADOPTED', act.applied === true && act.decision === 'adopt_replacement' && d.razorpaySubscriptionId === 'sub_NEW')
  ok('reactivation(pro): tier preserved = pro, interval monthly', d.plan === 'pro' && d.interval === 'monthly')
  ok('reactivation(pro): adopted period + scheduled-cancel cleared', d.currentEnd === (T + 33 * DAY) * 1000 && d.cancelAtCycleEnd === false)

  // 1. the OLD subscription's delayed `cancelled` at its cycle end (NEWER timestamp)
  const late = await ingest(s, evt('subscription.cancelled', 'o3', { at: T + 30 * DAY, current_end: T + 30 * DAY }))
  d = await getDoc(s)
  ok('STALE: old sub cancelled (newer timestamp) → refused, not applied', late.applied === false && late.decision === 'stale_subscription')
  ok('STALE: newer active subscription untouched', d.status === 'active' && d.razorpaySubscriptionId === 'sub_NEW' && d.currentEnd === (T + 33 * DAY) * 1000)
  ok('STALE: customer still Pro after the old period ended', ent(d, T + 31 * DAY).active === true && ent(d, T + 31 * DAY).plan === 'pro')
  ok('STALE: event row records why (noop:stale_subscription)', (await s.get(BILLING_EVENTS, 'o3')).data.result === 'noop:stale_subscription')
  const done = await ingest(s, evt('subscription.completed', 'o4', { at: T + 30 * DAY + 5 }))
  ok('STALE: old sub completed → refused too', done.applied === false && done.decision === 'stale_subscription' && (await getDoc(s)).status === 'active')
  const oldHalt = await ingest(s, evt('subscription.halted', 'o5', { at: T + 31 * DAY }))
  ok('STALE: old sub halted → refused', oldHalt.applied === false && (await getDoc(s)).status === 'active')

  // reconcile afterwards follows the NEW subscription (identity matches) → no drift
  const seen = []
  const out = await reconcileAccount(s, async (id) => { seen.push(id); return { subscriptionId: id, status: 'active', uid: 'user_R', planId: 'plan_pro_m', currentStart: (T + 3 * DAY + 60) * 1000, currentEnd: (T + 33 * DAY) * 1000, cancelAtCycleEnd: false } }, 'user_R', (T + 31 * DAY) * 1000, RESOLVE)
  ok('reactivation(pro): reconcile fetches the NEW sub and finds no drift', seen[0] === 'sub_NEW' && out.healed === false && out.changed === false)
}

// ══ 5. Reactivation of BUSINESS — tier stays Business ══
{
  const s = fakeStore()
  await createPendingSubscription(s, { uid: 'user_B', interval: 'monthly', razorpaySubscriptionId: 'sub_BOLD', razorpayPlanId: 'plan_biz_m', plan: 'business' }, T * 1000)
  const E = (type, id, o) => evt(type, id, { uid: 'user_B', plan: 'plan_biz_m', ...o })
  await ingest(s, E('subscription.activated', 'b1', { sub: 'sub_BOLD', at: T + 1 }))
  await ingest(s, E('subscription.updated', 'b2', { sub: 'sub_BOLD', at: T + DAY, cancel_at_cycle_end: true }))
  // CR-2: the expected replacement is recorded explicitly (as /billing/reactivate does).
  await beginReplacementIntent(s, 'user_B', { operationId: 'op_B', razorpayPlanId: 'plan_biz_m', tier: 'business', interval: 'monthly' }, (T + 2 * DAY) * 1000)
  await attachReplacementSubscription(s, 'user_B', 'op_B', { razorpaySubscriptionId: 'sub_BNEW', shortUrl: null }, (T + 2 * DAY) * 1000)
  const a = await ingest(s, E('subscription.activated', 'b3', { sub: 'sub_BNEW', at: T + 2 * DAY, current_end: T + 32 * DAY }))
  let d = await getDoc(s, 'user_B')
  ok('reactivation(business): adopted, plan stays business', a.decision === 'adopt_replacement' && d.plan === 'business' && d.razorpaySubscriptionId === 'sub_BNEW')
  ok('reactivation(business): entitlement Business', ent(d, T + 3 * DAY).plan === 'business' && ent(d, T + 3 * DAY).active === true)
  await ingest(s, E('subscription.cancelled', 'b4', { sub: 'sub_BOLD', at: T + 30 * DAY, current_end: T + 30 * DAY }))
  d = await getDoc(s, 'user_B')
  ok('reactivation(business): old Business sub cancel refused; still Business', d.status === 'active' && d.plan === 'business' && ent(d, T + 31 * DAY).plan === 'business')
  // route contract: reactivate re-buys the STORED tier (never a guessed Pro)
  ok('reactivation(business): plan option resolves to Business Monthly env var', planOption('monthly', 'business')?.envVar === 'RAZORPAY_PLAN_BUSINESS_MONTHLY')
  ok('reactivation(business): Business Yearly unconfigured → no plan id (route returns plan_not_configured)', !ENV[planOption('yearly', 'business').envVar])
}
{
  // CR-2: the reactivation logic moved from the route into lib/billing/reactivation.ts
  // (runReactivation, runtime-tested in test-trustseal-billing-cr2.mjs); the route keeps auth + config.
  const r = read('lib/billing/reactivation.ts')
  const route = read('app/api/trustseal/billing/reactivate/route.ts')
  ok('reactivate route: tier taken from the stored subscription (pro|business)', /const tier = sub\.plan === 'pro' \|\| sub\.plan === 'business' \? sub\.plan : null/.test(r))
  ok('reactivate route: planOption gets the stored tier (no Pro default)', /planOption\(sub\.interval, tier\)/.test(r) && !/planOption\(sub\.interval\)\s*:/.test(r))
  ok('reactivate route: non-paid / unmapped record refused (409 not_eligible)', /if \(!tier\) return \{ status: 409, body: \{ error: 'not_eligible'/.test(r) && /runReactivation\(getStore\(\), user\.uid/.test(route))
  ok('reactivate route: still requires cancel-scheduled + configured key', /not_cancel_scheduled/.test(r) && /isRazorpayConfigured/.test(route))
}

// ══ 2. DUPLICATE cancellation event ══
{
  const s = fakeStore()
  await createPendingSubscription(s, { uid: 'user_D', interval: 'monthly', razorpaySubscriptionId: 'sub_D', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  const E = (type, id, o) => evt(type, id, { uid: 'user_D', sub: 'sub_D', ...o })
  await ingest(s, E('subscription.activated', 'd1', { at: T + 1 }))
  const c1 = await ingest(s, E('subscription.cancelled', 'dC', { at: T + 5 * DAY, current_end: T + 30 * DAY }))
  const after1 = await getDoc(s, 'user_D'); const w1 = s.writes()
  const c2 = await ingest(s, E('subscription.cancelled', 'dC', { at: T + 5 * DAY, current_end: T + 999 * DAY }))
  ok('duplicate cancel: first applied', c1.applied === true && c1.nextStatus === 'cancelled')
  ok('duplicate cancel: redelivery of the same event id → duplicate no-op', c2.duplicate === true)
  ok('duplicate cancel: no extra writes, state identical', s.writes() === w1 && JSON.stringify(await getDoc(s, 'user_D')) === JSON.stringify(after1))
  // pure layer: same id re-applied (e.g. half-processed retry) is also a no-op
  const pure = applyTransition(after1, E('subscription.cancelled', 'dC', { at: T + 5 * DAY }), RESOLVE)
  ok('duplicate cancel: pure applyTransition same id → unchanged (decision duplicate)', pure === after1 && classifyEvent(after1, E('subscription.cancelled', 'dC', { at: T + 5 * DAY })) === 'duplicate')
}

// ══ 3. LEGITIMATE cancellation of the CURRENT active subscription ══
{
  const cur = applyTransition(null, evt('subscription.activated', 'c1', { uid: 'user_C', sub: 'sub_C', at: T, current_end: T + 30 * DAY }), RESOLVE)
  const cycleEnd = applyTransition(cur, evt('subscription.cancelled', 'c2', { uid: 'user_C', sub: 'sub_C', at: T + 2 * DAY, current_end: T + 30 * DAY }), RESOLVE)
  ok('current cancel (cycle end): applied → cancelled + cancelAtCycleEnd', cycleEnd !== cur && cycleEnd.status === 'cancelled' && cycleEnd.cancelAtCycleEnd === true)
  ok('current cancel (cycle end): Pro until period end, then Free', ent(cycleEnd, T + 3 * DAY).active === true && ent(cycleEnd, T + 31 * DAY).active === false)
  const immediate = applyTransition(cur, evt('subscription.cancelled', 'c3', { uid: 'user_C', sub: 'sub_C', at: T + 2 * DAY, current_end: T + 2 * DAY - 1 }), RESOLVE)
  ok('current cancel (immediate): applied → Free now', immediate.status === 'cancelled' && ent(immediate, T + 2 * DAY + 1).active === false)
  ok('current cancel: classified as apply (identity matches)', classifyEvent(cur, evt('subscription.cancelled', 'c4', { uid: 'user_C', sub: 'sub_C', at: T + 2 * DAY })) === 'apply')
  const completed = applyTransition(cur, evt('subscription.completed', 'c5', { uid: 'user_C', sub: 'sub_C', at: T + 3 * DAY }), RESOLVE)
  ok('current completed → expired (Free)', completed.status === 'expired' && ent(completed, T + 3 * DAY).active === false)
}

// ══ 9. OUT-OF-ORDER deliveries ══
{
  const cur = applyTransition(null, evt('subscription.activated', 'x1', { uid: 'user_X', sub: 'sub_X', at: T + 10 }), RESOLVE)
  const charged = applyTransition(cur, evt('subscription.charged', 'x2', { uid: 'user_X', sub: 'sub_X', at: T + 30 * DAY, current_end: T + 60 * DAY }), RESOLVE)
  const latePending = applyTransition(charged, evt('subscription.pending', 'x3', { uid: 'user_X', sub: 'sub_X', at: T + 5 * DAY }), RESOLVE)
  ok('out-of-order: older same-sub pending ignored (stays active)', latePending === charged && charged.status === 'active')
  ok('out-of-order: classified out_of_order', classifyEvent(charged, evt('subscription.pending', 'x3', { uid: 'user_X', sub: 'sub_X', at: T + 5 * DAY })) === 'out_of_order')
  const lateActivated = applyTransition(charged, evt('subscription.activated', 'x4', { uid: 'user_X', sub: 'sub_X', at: T + 1, current_end: T + 30 * DAY }), RESOLVE)
  ok('out-of-order: older activation cannot rewind the period', lateActivated === charged && charged.currentEnd === (T + 60 * DAY) * 1000)
  const newerPending = applyTransition(charged, evt('subscription.pending', 'x5', { uid: 'user_X', sub: 'sub_X', at: T + 61 * DAY }), RESOLVE)
  ok('out-of-order: newer same-sub event still applies', newerPending.status === 'past_due')
  // identity is checked BEFORE time: a different subscription's NEWER cancel is refused
  const foreignNewer = applyTransition(charged, evt('subscription.cancelled', 'x6', { uid: 'user_X', sub: 'sub_OTHER', at: T + 90 * DAY }), RESOLVE)
  // CR-2: an UNKNOWN subscription (not stored, not the expected replacement, not superseded)
  // is classified 'unexpected_subscription' — refused and kept durably, never adopted.
  ok('identity before timestamp: newer cancel of a DIFFERENT sub refused', foreignNewer === charged && classifyEvent(charged, evt('subscription.cancelled', 'x6', { uid: 'user_X', sub: 'sub_OTHER', at: T + 90 * DAY })) === 'unexpected_subscription')
  // an OLDER activation of a different subscription is not adopted
  const cancelSched = { ...charged, cancelAtCycleEnd: true }
  ok('out-of-order: older activation of another sub not adopted', classifyEvent(cancelSched, evt('subscription.activated', 'x7', { uid: 'user_X', sub: 'sub_OTHER', at: T + 2 })) === 'unexpected_subscription' && applyTransition(cancelSched, evt('subscription.activated', 'x7', { uid: 'user_X', sub: 'sub_OTHER', at: T + 2 }), RESOLVE) === cancelSched)
}

// ══ concurrent subscription (stored one still renewing) → refused, never auto-switched ══
{
  const s = fakeStore()
  await createPendingSubscription(s, { uid: 'user_K', interval: 'monthly', razorpaySubscriptionId: 'sub_A', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  await ingest(s, evt('subscription.activated', 'k1', { uid: 'user_K', sub: 'sub_A', at: T + 1 }))
  const r = await ingest(s, evt('subscription.activated', 'k2', { uid: 'user_K', sub: 'sub_B', at: T + 2 }))
  const d = await getDoc(s, 'user_K')
  ok('concurrent: second sub activation while first renews → refused', r.applied === false && r.decision === 'concurrent_subscription' && d.razorpaySubscriptionId === 'sub_A')
  // N1: with the production writer the refused event is kept DURABLY for review (deferred,
  // unprocessed) — the row still records why.
  const row = (await s.get(BILLING_EVENTS, 'k2')).data
  ok('concurrent: event row records deferred:concurrent_subscription (kept unprocessed, never lost)', row.result === 'deferred:concurrent_subscription' && row.processed === false && row.status === 'deferred')
}

// ══ N1 (CodeRabbit 8cd2e60): an UNKNOWN event stays unprocessed, then applies once correlated ══
{
  const s = fakeStore()
  await createPendingSubscription(s, { uid: 'user_N', interval: 'monthly', razorpaySubscriptionId: 'sub_N_old', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  await ingest(s, evt('subscription.activated', 'n1_old', { uid: 'user_N', sub: 'sub_N_old', at: T + 1 }))
  await ingest(s, evt('subscription.updated', 'n1_cancel', { uid: 'user_N', sub: 'sub_N_old', at: T + 2, cancel_at_cycle_end: 1 }))
  await beginReplacementIntent(s, 'user_N', { operationId: 'op_N', razorpayPlanId: 'plan_pro_m', tier: 'pro', interval: 'monthly' }, (T + 3) * 1000)
  const unk = await ingest(s, evt('subscription.activated', 'n1_unknown', { uid: 'user_N', sub: 'sub_N_new', at: T + 10 })) // no notes.op → cannot be correlated yet
  ok('N1: unknown subscription event stays UNPROCESSED (deferred), nothing applied', unk.deferred === true && (await s.get(BILLING_EVENTS, 'n1_unknown')).data.processed === false && (await getDoc(s, 'user_N')).razorpaySubscriptionId === 'sub_N_old')
  await attachReplacementSubscription(s, 'user_N', 'op_N', { razorpaySubscriptionId: 'sub_N_new', shortUrl: null }, (T + 11) * 1000)
  const re = await processDeferredEvents(s, 'sub_N_new', { resolvePlan: RESOLVE, retry: FAST_RETRY })
  ok('N1: once correlated, the deferred event is applied (replacement adopted, row processed)', re.applied === 1 && (await getDoc(s, 'user_N')).razorpaySubscriptionId === 'sub_N_new' && (await s.get(BILLING_EVENTS, 'n1_unknown')).data.processed === true)
}

// ══ 8. UNKNOWN Razorpay plan id — fail safe, never grants a tier ══
{
  ok('unknown plan: legacy live ₹149 Basic id has no identity', planIdentityForRazorpayPlanId(LEGACY_BASIC, ENV) === null && planTierForRazorpayPlanId(LEGACY_BASIC, ENV) === null)
  ok('unknown plan: legacy live ₹299 Pro id has no identity', planIdentityForRazorpayPlanId(LEGACY_PRO_299, ENV) === null)
  ok('unknown plan: null / empty → null', planIdentityForRazorpayPlanId(null, ENV) === null && planIdentityForRazorpayPlanId('', ENV) === null)
  ok('unknown plan: id configured nowhere (empty env) → null', planIdentityForRazorpayPlanId('plan_pro_m', {}) === null)
  ok('known plans: exact env match → tier + interval', JSON.stringify(RESOLVE('plan_pro_y')) === JSON.stringify({ tier: 'pro', interval: 'yearly' }) && JSON.stringify(RESOLVE('plan_biz_m')) === JSON.stringify({ tier: 'business', interval: 'monthly' }))

  // webhook, no prior record, unknown plan → applied as 'free', flagged, NOT entitled
  const s = fakeStore()
  const r = await ingest(s, evt('subscription.activated', 'u1', { uid: 'user_U', sub: 'sub_U', plan: LEGACY_BASIC, at: T }))
  const d = await getDoc(s, 'user_U')
  ok('unknown plan (webhook, new record): applied but plan free + unmappedPlan flag', r.applied === true && r.unmappedPlan === true && d.plan === 'free')
  ok('unknown plan (webhook, new record): NO entitlement granted', ent(d, T + 1).active === false)

  // same-subscription plan change to an unknown id → free (never keeps/grants a paid tier)
  const pro = applyTransition(null, evt('subscription.activated', 'u2', { uid: 'user_V', sub: 'sub_V', at: T }), RESOLVE)
  const moved = applyTransition(pro, evt('subscription.updated', 'u3', { uid: 'user_V', sub: 'sub_V', plan: 'plan_mystery', at: T + 1 }), RESOLVE)
  ok('unknown plan (plan change): Pro → unknown plan id → free, not entitled', pro.plan === 'pro' && moved.plan === 'free' && ent(moved, T + 2).active === false)

  // CR-2: there is no heuristic adoption any more. The EXPECTED replacement activating on a
  // plan id other than the one it was created with (here an unknown one) is a mismatch:
  // never adopted, so the unknown plan can never grant a paid tier.
  const sched = { ...pro, cancelAtCycleEnd: true, replacementIntent: { operationId: 'op_V', state: 'awaiting_payment', razorpaySubscriptionId: 'sub_V2', shortUrl: null, razorpayPlanId: 'plan_pro_m', tier: 'pro', interval: 'monthly', replacesSubscriptionId: 'sub_V', createdAt: T * 1000, updatedAt: T * 1000 } }
  const adopted = applyTransition(sched, evt('subscription.activated', 'u4', { uid: 'user_V', sub: 'sub_V2', plan: 'plan_mystery', at: T + 2 }), RESOLVE)
  ok('unknown plan (adoption): replacement on an unexpected/unknown plan → NOT adopted, no paid tier from it', adopted === sched && classifyEvent(sched, evt('subscription.activated', 'u4', { uid: 'user_V', sub: 'sub_V2', plan: 'plan_mystery', at: T + 2 })) === 'replacement_mismatch' && adopted.razorpaySubscriptionId === 'sub_V')

  // reconcile: snapshot moved to an unknown plan id → free + flagged
  const rec = reconcileSubscription(pro, { subscriptionId: 'sub_V', status: 'active', uid: 'user_V', planId: 'plan_mystery', currentStart: T * 1000, currentEnd: (T + 30 * DAY) * 1000, cancelAtCycleEnd: false }, T * 1000, RESOLVE)
  ok('unknown plan (reconcile): plan free + unmappedPlan', rec.changed && rec.next.plan === 'free' && rec.unmappedPlan === true)

  // a later-configured plan re-resolves a stored 'free' record (no permanent lock-out)
  const healed = applyTransition(d, evt('subscription.charged', 'u5', { uid: 'user_U', sub: 'sub_U', plan: LEGACY_BASIC, at: T + 30 * DAY }), (id) => (id === LEGACY_BASIC ? { tier: 'pro', interval: 'monthly' } : null))
  ok('unknown plan: stored free re-resolves once the plan id is configured', healed.plan === 'pro')

  // the pure module with NO resolver knows no plans → never grants a tier
  ok('no resolver: brand-new record → free', applyTransition(null, evt('subscription.activated', 'u6', { uid: 'user_W', sub: 'sub_W' }))?.plan === 'free')
}

// ══ 6. RECONCILIATION — Business stays Business ══
{
  const biz = { id: 'user_Z', accountId: 'user_Z', plan: 'business', interval: 'monthly', status: 'past_due', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_Z', razorpayPlanId: 'plan_biz_m', currentStart: T * 1000, currentEnd: (T + 30 * DAY) * 1000, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'z0', lastEventAt: T * 1000, updatedAt: T * 1000 }
  const snapZ = (o = {}) => ({ subscriptionId: 'sub_Z', status: 'active', uid: 'user_Z', planId: 'plan_biz_m', currentStart: T * 1000, currentEnd: (T + 60 * DAY) * 1000, cancelAtCycleEnd: false, ...o })
  const r = reconcileSubscription(biz, snapZ(), T * 1000, RESOLVE)
  ok('reconcile(business): heals past_due → active', r.changed && r.next.status === 'active')
  ok('reconcile(business): plan STAYS business (no Pro relabel)', r.next.plan === 'business' && r.next.interval === 'monthly')
  ok('reconcile(business): no-drift snapshot → no write', reconcileSubscription({ ...biz, status: 'active', currentEnd: (T + 60 * DAY) * 1000 }, snapZ(), T * 1000, RESOLVE).changed === false)
  ok('reconcile(business): legacy record without razorpayPlanId keeps business', reconcileSubscription({ ...biz, razorpayPlanId: null }, snapZ(), T * 1000, RESOLVE).next.plan === 'business')
  ok('reconcile(business): even with NO resolver, stored Business is kept (same plan id)', reconcileSubscription(biz, snapZ(), T * 1000).next.plan === 'business')

  const s = fakeStore(); s._dump().set(`${SUBSCRIPTIONS}/user_Z`, clone(biz))
  const out = await reconcileAccount(s, async (id) => snapZ({ subscriptionId: id }), 'user_Z', T * 1000, RESOLVE)
  ok('reconcile(business) service: healed + persisted as business', out.healed && (await getDoc(s, 'user_Z')).plan === 'business' && ent(await getDoc(s, 'user_Z'), T + 1).plan === 'business')

  // sweep through the real reconcileDue, Business + Pro side by side
  const s2 = fakeStore()
  s2._dump().set(`${SUBSCRIPTIONS}/user_Z`, clone(biz))
  s2._dump().set(`${SUBSCRIPTIONS}/user_P`, clone({ ...biz, id: 'user_P', accountId: 'user_P', plan: 'pro', razorpaySubscriptionId: 'sub_P', razorpayPlanId: 'plan_pro_m' }))
  const owner = { sub_Z: ['user_Z', 'plan_biz_m'], sub_P: ['user_P', 'plan_pro_m'] }
  const sweep = await reconcileDue(s2, async (id) => snapZ({ subscriptionId: id, uid: owner[id][0], planId: owner[id][1] }), { now: T * 1000, resolvePlan: RESOLVE })
  ok('reconcile sweep: both healed, tiers preserved', sweep.healed === 2 && (await getDoc(s2, 'user_Z')).plan === 'business' && (await getDoc(s2, 'user_P')).plan === 'pro')
}

// ══ 7. RECONCILIATION — Pro stays Pro; plan changes only via configured ids ══
{
  const proDoc = { id: 'user_P', accountId: 'user_P', plan: 'pro', interval: 'yearly', status: 'created', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_P', razorpayPlanId: 'plan_pro_y', currentStart: null, currentEnd: null, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: T * 1000 }
  const snapP = (o = {}) => ({ subscriptionId: 'sub_P', status: 'active', uid: 'user_P', planId: 'plan_pro_y', currentStart: T * 1000, currentEnd: (T + 365 * DAY) * 1000, cancelAtCycleEnd: false, ...o })
  const r = reconcileSubscription(proDoc, snapP(), T * 1000, RESOLVE)
  ok('reconcile(pro): missed activation healed, plan pro/yearly', r.changed && r.next.status === 'active' && r.next.plan === 'pro' && r.next.interval === 'yearly')
  const up = reconcileSubscription({ ...proDoc, status: 'active', currentStart: T * 1000, currentEnd: (T + 365 * DAY) * 1000 }, snapP({ planId: 'plan_biz_m' }), T * 1000, RESOLVE)
  ok('reconcile(pro): plan moved to the CONFIGURED Business id → business/monthly', up.changed && up.next.plan === 'business' && up.next.interval === 'monthly')
  // identity guard: a snapshot of another subscription / another account is never applied
  const s = fakeStore(); s._dump().set(`${SUBSCRIPTIONS}/user_P`, clone(proDoc))
  const wrongSub = await reconcileAccount(s, async () => snapP({ subscriptionId: 'sub_SOMEONE_ELSE' }), 'user_P', T * 1000, RESOLVE)
  ok('reconcile identity: snapshot of a different subscription → skipped identity_mismatch', wrongSub.skipped === 'identity_mismatch' && wrongSub.healed === false)
  const wrongUid = await reconcileAccount(s, async (id) => snapP({ subscriptionId: id, uid: 'attacker' }), 'user_P', T * 1000, RESOLVE)
  ok('reconcile identity: snapshot carrying another notes.uid → skipped', wrongUid.skipped === 'identity_mismatch')
  ok('reconcile identity: record untouched after refusals', (await getDoc(s, 'user_P')).status === 'created' && s.writes() === 0)
}

// ══ writer default resolver reads the env (production path) ══
{
  const saved = { ...process.env }
  Object.assign(process.env, ENV)
  try {
    const s = fakeStore()
    const r = await applyAndUpsert(s, evt('subscription.activated', 'e1', { uid: 'user_E', sub: 'sub_E', plan: 'plan_biz_m' }))
    ok('writer default (env): configured Business id → business', r.applied && (await getDoc(s, 'user_E')).plan === 'business')
    const r2 = await applyAndUpsert(s, evt('subscription.activated', 'e2', { uid: 'user_F', sub: 'sub_F', plan: LEGACY_BASIC }))
    ok('writer default (env): legacy Basic id → free + flagged', r2.unmappedPlan === true && (await getDoc(s, 'user_F')).plan === 'free')
  } finally {
    for (const k of Object.keys(ENV)) if (!(k in saved)) delete process.env[k]
  }
}

// ══ resolvePlanIdentity rules (pure) ══
{
  const base = { plan: 'business', interval: 'monthly', razorpaySubscriptionId: 'sub_1', razorpayPlanId: 'plan_biz_m' }
  ok('identity: same sub + same plan → keep stored tier', resolvePlanIdentity(base, 'sub_1', 'plan_biz_m', () => null).plan === 'business')
  ok('identity: same sub + event without plan id → keep', resolvePlanIdentity(base, 'sub_1', null, () => null).plan === 'business')
  ok('identity: different sub + same plan id (reactivation) → keep', resolvePlanIdentity(base, 'sub_2', 'plan_biz_m', () => null).plan === 'business')
  ok('identity: different sub + different unknown plan → free/unmapped', resolvePlanIdentity(base, 'sub_2', 'plan_x', () => null).unmapped === true)
}

// ══ pending subscription tier: REQUIRED + validated (no runtime Pro fallback) ══
{
  const base = { interval: 'monthly', razorpaySubscriptionId: 'sub_P1', razorpayPlanId: 'plan_pro_m' }
  const throwsTier = (opts) => { try { pendingSubscription('user_T', opts, T * 1000); return false } catch (e) { return e instanceof InvalidPlanTierError && e.code === 'invalid_plan_tier' } }
  ok('pending tier: MISSING plan → InvalidPlanTierError (never defaults to pro)', throwsTier({ ...base }))
  ok('pending tier: undefined / null → error', throwsTier({ ...base, plan: undefined }) && throwsTier({ ...base, plan: null }))
  ok("pending tier: 'free' → error (free is not a sellable subscription tier)", throwsTier({ ...base, plan: 'free' }))
  ok("pending tier: invalid strings ('basic', 'PRO', '', ' pro') → error", ['basic', 'PRO', '', ' pro'].every((p) => throwsTier({ ...base, plan: p })))
  ok('pending tier: non-string values (1, {}, true, []) → error', [1, {}, true, []].every((p) => throwsTier({ ...base, plan: p })))
  const vp = pendingSubscription('user_T', { ...base, plan: 'pro' }, T * 1000)
  const vb = pendingSubscription('user_T', { ...base, plan: 'business' }, T * 1000)
  ok('pending tier: valid pro → plan pro, status created', vp.plan === 'pro' && vp.status === 'created')
  ok('pending tier: valid business → plan business, status created', vb.plan === 'business' && vb.status === 'created')
  ok('pending tier: a valid pending record is still NOT entitled', ent(vp, T + 1).active === false && ent(vb, T + 1).active === false)
  ok('isPaidTier: only pro | business', isPaidTier('pro') && isPaidTier('business') && !isPaidTier('free') && !isPaidTier('basic') && !isPaidTier(undefined) && !isPaidTier(null))

  // writer: invalid tier rejects BEFORE anything is written
  const s = fakeStore()
  let rejected = false
  try { await createPendingSubscription(s, { uid: 'user_T', ...base }, T * 1000) } catch (e) { rejected = e instanceof InvalidPlanTierError }
  ok('createPendingSubscription: missing plan rejects', rejected)
  ok('createPendingSubscription: NO store write on an invalid tier', s.writes() === 0 && (await getDoc(s, 'user_T')) === null)
  let rejected2 = false
  try { await createPendingSubscription(s, { uid: 'user_T', ...base, plan: 'basic' }, T * 1000) } catch (e) { rejected2 = e instanceof InvalidPlanTierError }
  ok("createPendingSubscription: 'basic' rejects, still no write", rejected2 && s.writes() === 0)
  await createPendingSubscription(s, { uid: 'user_T', ...base, plan: 'business' }, T * 1000)
  ok('createPendingSubscription: valid business persisted as business', (await getDoc(s, 'user_T')).plan === 'business' && s.writes() === 1)
}
{
  // /subscribe validates the requested tier explicitly, BEFORE any Razorpay side effect
  const sub = read('app/api/trustseal/billing/subscribe/route.ts')
  const iGuard = sub.indexOf("if (!isPaidTier(plan)) return NextResponse.json({ error: 'invalid_plan' }, { status: 400 })")
  ok('subscribe: explicit tier guard (missing/invalid → 400 invalid_plan)', iGuard > 0)
  ok('subscribe: guard runs before planOption, createSubscription and the pending write', iGuard < sub.indexOf('planOption(interval, plan)') && iGuard < sub.indexOf('createSubscription(') && iGuard < sub.indexOf('createPendingSubscription('))
  ok('subscribe: no silent Pro default for the requested plan', !/let plan: 'pro' \| 'business' = 'pro'/.test(sub) && /let plan: 'pro' \| 'business' \| null = null/.test(sub))
  ok('subscribe: passes the validated catalog tier to the pending record', /plan: opt\.tier/.test(sub))
  // every REAL production call site of the pending builders (lib/ app/ components/)
  const files = ['lib', 'app', 'components'].flatMap((d) => fs.readdirSync(new URL(`../${d}/`, import.meta.url), { recursive: true }).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => `${d}/${String(f).replace(/\\/g, '/')}`))
  const callers = files.filter((f) => /\b(createPendingSubscription|pendingSubscription)\(/.test(read(f).replace(/export (async )?function (createPendingSubscription|pendingSubscription)\(/g, '')) && !/\bconst sub = pendingSubscription\(opts\.uid, opts, now\)/.test(read(f)))
  ok(`call sites: only the /subscribe route builds pending records (found: ${callers.join(', ') || 'none'})`, callers.length === 1 && callers[0] === 'app/api/trustseal/billing/subscribe/route.ts')
  const ui = read('components/trustseal/billing/billing-section.tsx')
  ok('call sites: the only client of /subscribe always sends the plan explicitly', /JSON\.stringify\(\{ interval, plan \}\)/.test(ui))
}

// ══ CR-1 (CodeRabbit): paid tier preserved ONLY for a missing incoming plan id or the unchanged stored id ══
{
  const paid = (o = {}) => ({ id: 'user_L', accountId: 'user_L', plan: 'business', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_L', razorpayPlanId: 'plan_biz_m', currentStart: T * 1000, currentEnd: (T + 30 * DAY) * 1000, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'l0', lastEventAt: T * 1000, updatedAt: T * 1000, ...o })
  const legacy = (o = {}) => paid({ razorpayPlanId: null, ...o }) // pre-PR record without a stored plan id
  const ev = (type, id, plan, at, o = {}) => evt(type, id, { uid: 'user_L', sub: 'sub_L', plan, at, ...o })
  const snapL = (planId, o = {}) => ({ subscriptionId: 'sub_L', status: 'active', uid: 'user_L', planId, currentStart: T * 1000, currentEnd: (T + 60 * DAY) * 1000, cancelAtCycleEnd: false, ...o })

  // 1. existing paid record + MISSING incoming plan id → preserve the existing tier
  ok('CR-1 #1: paid + missing incoming plan id → tier preserved (pure)', JSON.stringify(resolvePlanIdentity(paid(), 'sub_L', null, RESOLVE)) === JSON.stringify({ plan: 'business', interval: 'monthly', unmapped: false }))
  ok('CR-1 #1: legacy paid (no stored id) + missing plan id → preserved', resolvePlanIdentity(legacy(), 'sub_L', null, RESOLVE).plan === 'business')
  ok('CR-1 #1: webhook event without plan_id keeps the tier', applyTransition(paid(), ev('subscription.charged', 'L1', null, T + DAY), RESOLVE).plan === 'business')
  ok('CR-1 #1: reconcile snapshot without plan id keeps the tier', reconcileSubscription(paid({ status: 'past_due' }), snapL(null), T * 1000, RESOLVE).next.plan === 'business')

  // 2. existing paid record + UNKNOWN incoming plan id → fail safe to Free, flagged
  const u1 = resolvePlanIdentity(legacy(), 'sub_L', 'plan_unconfigured', RESOLVE)
  ok('CR-1 #2: LEGACY paid (no stored id) + unknown plan id → free + unmapped (the CR-1 case)', u1.plan === 'free' && u1.unmapped === true)
  const u2 = resolvePlanIdentity(paid(), 'sub_L', 'plan_unconfigured', RESOLVE)
  ok('CR-1 #2: paid (stored id) + different unknown plan id → free + unmapped', u2.plan === 'free' && u2.unmapped === true)
  const legacyAfter = applyTransition(legacy(), ev('subscription.charged', 'L2', 'plan_unconfigured', T + DAY), RESOLVE)
  ok('CR-1 #2: webhook → plan free, NOT entitled', legacyAfter.plan === 'free' && ent(legacyAfter, T + 2 * DAY).active === false)
  ok('CR-1 #2: reconcile → plan free + unmappedPlan flag', (() => { const r = reconcileSubscription(legacy(), snapL('plan_unconfigured'), T * 1000, RESOLVE); return r.next.plan === 'free' && r.unmappedPlan === true })())
  {
    const s = fakeStore(); s._dump().set(`${SUBSCRIPTIONS}/user_L`, clone(legacy()))
    const r = await applyAndUpsert(s, ev('subscription.charged', 'L3', 'plan_unconfigured', T + DAY), RESOLVE)
    ok('CR-1 #2: writer applies free AND flags unmappedPlan (route reports it for review)', r.applied === true && r.unmappedPlan === true && (await getDoc(s, 'user_L')).plan === 'free')
  }
  // the leak path CodeRabbit described is closed: the unknown id is stored, but a later
  // event with the SAME unknown id does not regain the paid tier
  const again = applyTransition(legacyAfter, ev('subscription.charged', 'L4', 'plan_unconfigured', T + 31 * DAY), RESOLVE)
  ok('CR-1 #2: later event with the same unknown id stays free (no samePlan leak)', legacyAfter.razorpayPlanId === 'plan_unconfigured' && again.plan === 'free' && ent(again, T + 32 * DAY).active === false)
  // CR-2: the route's review condition is now isReviewDecision(decision) || unmappedPlan.
  ok('CR-1 #2: route reports unmapped plans for review', /\(decision && isReviewDecision\(decision\)\) \|\| unmappedPlan/.test(read('app/api/trustseal/webhooks/razorpay/route.ts')))

  // 3. existing paid record + CONFIGURED UNCHANGED plan id → preserve the existing tier
  ok('CR-1 #3: paid + configured unchanged plan id → tier preserved', JSON.stringify(resolvePlanIdentity(paid(), 'sub_L', 'plan_biz_m', RESOLVE)) === JSON.stringify({ plan: 'business', interval: 'monthly', unmapped: false }))
  ok('CR-1 #3: webhook renewal on the unchanged plan keeps Business', applyTransition(paid(), ev('subscription.charged', 'L5', 'plan_biz_m', T + 30 * DAY, { current_end: T + 60 * DAY }), RESOLVE).plan === 'business')
  ok('CR-1 #3: reconcile on the unchanged plan keeps Business (no heal)', reconcileSubscription(paid({ currentEnd: (T + 60 * DAY) * 1000 }), snapL('plan_biz_m'), T * 1000, RESOLVE).changed === false)

  // 4. existing paid record + CONFIGURED DIFFERENT plan id → resolve the configured tier
  const toPro = resolvePlanIdentity(paid(), 'sub_L', 'plan_pro_y', RESOLVE)
  ok('CR-1 #4: Business record + configured Pro Yearly id → pro/yearly', toPro.plan === 'pro' && toPro.interval === 'yearly' && toPro.unmapped === false)
  const toBiz = resolvePlanIdentity(paid({ plan: 'pro', interval: 'yearly', razorpayPlanId: 'plan_pro_y' }), 'sub_L', 'plan_biz_m', RESOLVE)
  ok('CR-1 #4: Pro record + configured Business id → business/monthly', toBiz.plan === 'business' && toBiz.interval === 'monthly')
  ok('CR-1 #4: legacy (no stored id) + configured id → resolved from config', resolvePlanIdentity(legacy({ plan: 'pro', interval: null }), 'sub_L', 'plan_biz_m', RESOLVE).plan === 'business')
  ok('CR-1 #4: webhook plan change via configured id → business persisted', applyTransition(paid({ plan: 'pro', interval: 'monthly', razorpayPlanId: 'plan_pro_m' }), ev('subscription.updated', 'L6', 'plan_biz_m', T + DAY), RESOLVE).plan === 'business')
  ok('CR-1 #4: reconcile plan change via configured id → healed to the configured tier', (() => { const r = reconcileSubscription(paid({ plan: 'pro', interval: 'monthly', razorpayPlanId: 'plan_pro_m' }), snapL('plan_biz_m'), T * 1000, RESOLVE); return r.changed && r.next.plan === 'business' && r.next.interval === 'monthly' })())

  // design decision (documented): the UNCHANGED stored id keeps its tier even if that id is
  // no longer in the env (grandfathered subscribers after a plan/price change). Safe because a
  // paid tier is only ever stored with an id that was configured when stored.
  ok('CR-1 design: grandfathered paid + unchanged id no longer configured → preserved', resolvePlanIdentity(paid({ razorpayPlanId: 'plan_old_price' }), 'sub_L', 'plan_old_price', RESOLVE).plan === 'business')
}

// ══ "Basic" can never be (re)created ══
ok('no Basic tier exists in the plan catalog', PLAN_OPTIONS.every((p) => p.tier === 'pro' || p.tier === 'business'))
ok('no catalog price matches the legacy ₹149 / ₹299 plans', PLAN_OPTIONS.every((p) => p.amountPaise !== 14900 && p.amountPaise !== 29900))
ok('planOption refuses an unknown tier', planOption('monthly', 'basic') === null)

// ══ 10. INVALID webhook signature ══
{
  const SEC = 'whsec_phase1'
  const raw = JSON.stringify({ event: 'subscription.cancelled', payload: { subscription: { entity: { id: 'sub_OLD', notes: { uid: 'user_R' } } } } })
  const good = createHmac('sha256', SEC).update(raw, 'utf8').digest('hex')
  ok('signature: valid HMAC accepted', verifyRazorpaySignature(raw, good, SEC) === true)
  ok('signature: tampered body rejected', verifyRazorpaySignature(raw.replace('sub_OLD', 'sub_NEW'), good, SEC) === false)
  ok('signature: wrong secret (e.g. TEST-mode secret against LIVE) rejected', verifyRazorpaySignature(raw, createHmac('sha256', 'whsec_other_mode').update(raw).digest('hex'), SEC) === false)
  ok('signature: empty / garbage / length-mismatch rejected', !verifyRazorpaySignature(raw, '', SEC) && !verifyRazorpaySignature(raw, 'zz', SEC) && !verifyRazorpaySignature(raw, good + '0', SEC) && !verifyRazorpaySignature(raw, good, ''))
  const route = read('app/api/trustseal/webhooks/razorpay/route.ts')
  const iVerify = route.indexOf('verifyRazorpaySignature(rawBody, signature, secret)')
  // CR-3: persist + apply now happen inside processSubscriptionEvent (one atomic commit).
  ok('route: signature verified BEFORE parse / persist / apply', iVerify > 0 && iVerify < route.indexOf('JSON.parse(rawBody)') && route.indexOf('processSubscriptionEvent(store') > iVerify)
  ok('route: invalid signature → 401 (mandatory, unchanged)', /if \(!verifyRazorpaySignature\(rawBody, signature, secret\)\) \{\s*return NextResponse\.json\(\{ error: 'invalid_signature' \}, \{ status: 401 \}\)/.test(route))
  ok('route: missing secret → 503 (never unsigned processing)', /if \(!secret\) return NextResponse\.json\(\{ error: 'webhook_not_configured' \}, \{ status: 503 \}\)/.test(route))
  ok('route: idempotency key still required (400 without event id)', /missing_event_id/.test(route))
  // CR-3: the decision is recorded by the writer in the SAME atomic commit as the transition.
  ok('route: refused events recorded with their decision', /noop:\$\{d\.decision\}/.test(read('lib/billing/writer.ts')) && /processSubscriptionEvent\(store, event, digest[,)]/.test(route))
  // CR-2: review covers concurrent + unexpected subscriptions and replacement mismatches.
  ok('route: concurrent subscription / unmapped plan reported for review', /\(decision && isReviewDecision\(decision\)\) \|\| unmappedPlan/.test(route) && /reportError\('webhook\.razorpay\.review'/.test(route) && /return d === 'concurrent_subscription' \|\| d === 'unexpected_subscription' \|\| d === 'replacement_mismatch'/.test(read('lib/billing/webhook.ts')))
}

// ══ static: wiring of the safety layer ══
{
  const writer = read('lib/billing/writer.ts')
  ok('writer: production resolver = env-backed configured plan ids', /resolvePlan: PlanResolver = envPlanResolver/.test(writer) && /applyTransition\(current, event, resolvePlan\)/.test(writer))
  const rec = read('lib/billing/reconcile.ts')
  ok('reconcile service: passes the resolver + reports identity_mismatch', /reconcileSubscription\(local, snap, now, resolvePlan\)/.test(rec) && /skipped: 'identity_mismatch'/.test(rec))
  const wh = read('lib/billing/webhook.ts')
  ok('webhook.ts: no hardcoded Pro tier in state machine / reconcile', !/next\.plan = 'pro'/.test(wh) && !/plan \?\? 'pro'\s*$/m.test(wh.split('export function applyTransition')[1] ?? ''))
  ok('webhook.ts: skeleton starts with NO paid tier', /id: uid, accountId: uid, plan: 'free', interval: null, status: 'created'/.test(wh))
  const cron = read('app/api/cron/billing-reconcile/route.ts')
  ok('cron: identity mismatch / unmapped plan reported (never silent)', /o\.skipped === 'identity_mismatch' \|\| o\.unmappedPlan/.test(cron) && /reportError\('cron\.billing_reconcile\.review'/.test(cron))
  const up = read('app/api/trustseal/billing/upgrade/route.ts')
  ok('upgrade: Business monthly persisted with interval monthly', /plan: 'business', interval: 'monthly', razorpayPlanId: businessPlanId/.test(up))
  const sub = read('app/api/trustseal/billing/subscribe/route.ts')
  ok('subscribe: always passes the explicit tier to the pending record', /plan: opt\.tier/.test(sub))
}

console.log(`\nBilling SAFETY phase-1 tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
