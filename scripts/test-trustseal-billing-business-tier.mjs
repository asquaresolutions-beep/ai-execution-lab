#!/usr/bin/env node
// TrustSeal Billing — Release 1: Business-tier entitlement protection.
// The reconcile heal used to write plan='pro' on every heal, so a renewal / recovery / cancel healed
// from a Razorpay snapshot downgraded a Business record to Pro. The tier now stays the stored one;
// a Razorpay plan id only counts as evidence when it is the id already stored on the record or a
// configured plan id of the stored tier. Unknown or contradictory evidence never raises a tier and
// never extends paid access (only an access-reducing change applies). Same rule on the webhook path.
// Real modules (state machine, writer, reconcile service) with paid billing PAUSED as in production
// (no pause override); a realistic fake store; fake plan ids injected as configuration; synthetic ids
// only; no network. Run: node --experimental-strip-types scripts/test-trustseal-billing-business-tier.mjs
import { applyTransition, reconcileSubscription, parseRazorpayEvent, pendingSubscription, planRule } from '../lib/billing/webhook.ts'
import { reconcileAccount, reconcileDue } from '../lib/billing/reconcile.ts'
import { applyAndUpsert } from '../lib/billing/writer.ts'
import { deriveEntitlement, billingHoldFor, paidAccessUntil, GRACE_MS, PAUSED_UNVERIFIED, SUBSCRIPTIONS } from '../lib/billing/model.ts'
import { planEvidenceTier, planTierForRazorpayPlanId } from '../lib/billing/plans.ts'
import { PAID_BILLING_PAUSED } from '../lib/billing/pause.ts'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

globalThis.fetch = async () => { throw new Error('network disabled in test') }

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// The record without the plan-conflict marker (and the bookkeeping a marker-only write stamps).
const bare = (r) => { if (!r) return r; const { planConflict, lastEventId, lastEventAt, updatedAt, ...rest } = r; return rest }
const sameBut = (a, b) => same(bare(a), bare(b))

function fakeStore() {
  const m = new Map(); const k = (c, id) => `${c}/${id}`; let writes = 0
  return {
    name: 'fake', writes: () => writes, _set: (c, id, d) => m.set(k(c, id), clone(d)), _get: (c, id) => clone(m.get(k(c, id))),
    async get(c, id) { const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { writes++; m.set(k(c, id), clone(d)); return id },
    async update(c, id, p) { writes++; m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...clone(p) }) },
    async create(c, id, d) { if (m.has(k(c, id))) return false; writes++; m.set(k(c, id), clone(d)); return true },
    async delete(c, id) { m.delete(k(c, id)) },
    async query(c, opts = {}) {
      let rows = [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: clone(data) }))
      // ADDED 2026-12-23 (PR #138 N2/N5): the fake query honours the comparison operator and orderBy (the sweeps'
      // keyset cursor: id > cursor, ordered by id) like Firestore; equality filters behave exactly as before
      const __v = (r, f) => r.data[f]
      const __ok = (a, op, b) => op === '>' ? a != null && a > b : op === '>=' ? a != null && a >= b : op === '<' ? a != null && a < b : op === '<=' ? a != null && a <= b : op === '!=' ? a !== b : a === b
      for (const f of opts.where || []) rows = rows.filter((r) => __ok(__v(r, f.field), f.op, f.value))
      if (opts.orderBy && opts.orderBy.field === 'id') rows = rows.filter((r) => r.data.id != null).sort((a, b) => (a.data.id < b.data.id ? -1 : a.data.id > b.data.id ? 1 : 0) * (opts.orderBy.dir === 'desc' ? -1 : 1))
      else if (opts.orderBy) rows.sort((a, b) => ((a.data[opts.orderBy.field] ?? 0) - (b.data[opts.orderBy.field] ?? 0)) * (opts.orderBy.dir === 'desc' ? -1 : 1))
      return opts.limit ? rows.slice(0, opts.limit) : rows
    },
    async increment() { return 0 },
  }
}

const DAY = 86_400_000
const T = 1_750_000_000_000
const NOW = T + 2 * DAY
const S = (ms) => Math.round(ms / 1000)
const UID = 'user_syn_biz'
const SUB = 'sub_syn_B'
// Fake configuration (never real ids): the plan ids each tier is configured with.
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_bus_m', RAZORPAY_PLAN_BUSINESS_YEARLY: 'plan_syn_bus_y' }
// CHANGED (renewal payment verification, 2026-12-22): an extension of an earned paid period is now
// committed only with verified provider evidence. VERIFIED is a stub provider that confirms exactly the
// claimed period (same subscription, configured plan, exact INR catalog price, captured payment linked to
// that period's invoice). Scenarios that expect a renewal to apply pass it; without it (or with no
// configured plan ids) the earned period is kept and a periodPending marker is recorded instead.
const VERIFIED = async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: q.invoiceId ?? 'inv_stub', paymentId: q.paymentId ?? 'pay_stub', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } })
const CFG = { env: ENV, verifyPeriodPayment: VERIFIED } // paused stays PAID_BILLING_PAUSED (true): production mode
const UNCONFIGURED = { env: {} }    // no plan ids configured at all
const tier = (sub, now = NOW) => deriveEntitlement(sub, now).plan

// An already-paying (earned) record of tier `plan` on plan id `planId`.
const paying = (plan, planId, over = {}) => ({
  ...pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: planId, plan }, T - 40 * DAY),
  status: 'active', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, lastEventId: 'evt_syn_0', lastEventAt: T - 10 * DAY, updatedAt: T - 10 * DAY, ...over,
})
const biz = (over = {}) => paying('business', 'plan_syn_bus_m', over)
const pro = (over = {}) => paying('pro', 'plan_syn_pro_m', over)
const evt = (event, eventId, { planId = 'plan_syn_bus_m', at = T + 21 * DAY, start = T + 20 * DAY, end = T + 50 * DAY, cae = false, status = 'active' } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: S(at),
  payload: {
    subscription: { entity: { id: SUB, plan_id: planId, status, current_start: start == null ? undefined : S(start), current_end: end == null ? undefined : S(end), cancel_at_cycle_end: cae, notes: { uid: UID } } },
    ...(event === 'subscription.activated' || event === 'subscription.charged' ? { payment: { entity: { id: 'pay_' + eventId, amount: 199900, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: 'inv_' + eventId } } } : {}),
  },
}, eventId)
const snap = (over = {}) => ({ subscriptionId: SUB, status: 'active', uid: UID, planId: 'plan_syn_bus_m', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, cancelAtCycleEnd: false, ...over })
const renewed = (over = {}) => snap({ currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, ...over })
const store = (r) => { const s = fakeStore(); if (r) s._set(SUBSCRIPTIONS, UID, r); return s }
const rec = (s) => s._get(SUBSCRIPTIONS, UID)
const fetcher = (sn) => async () => clone(sn)

ok('pause: PAID_BILLING_PAUSED is true in this build (tests run in production mode)', PAID_BILLING_PAUSED === true)

// ── 0. plan-id evidence ───────────────────────────────────────────────────────────────────────
ok('evidence: configured Business ids → business', planEvidenceTier('plan_syn_bus_m', ENV) === 'business' && planEvidenceTier('plan_syn_bus_y', ENV) === 'business')
ok('evidence: configured Pro ids → pro', planEvidenceTier('plan_syn_pro_m', ENV) === 'pro' && planEvidenceTier('plan_syn_pro_y', ENV) === 'pro')
ok('evidence: unknown / missing id → none (NOT read as Pro)', planEvidenceTier('plan_syn_other', ENV) === null && planEvidenceTier(null, ENV) === null && planEvidenceTier('', ENV) === null && planEvidenceTier('plan_syn_bus_m', {}) === null)
ok('evidence: an id configured for BOTH tiers is contradictory → none', planEvidenceTier('plan_syn_x', { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_x', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_x' }) === null)
ok('evidence: an unset env var never matches (undefined ids)', planEvidenceTier('undefined', ENV) === null)
ok('legacy planTierForRazorpayPlanId unchanged (unknown → pro)', planTierForRazorpayPlanId('plan_syn_bus_m', ENV) === 'business' && planTierForRazorpayPlanId('plan_syn_other', ENV) === 'pro' && planTierForRazorpayPlanId(null, ENV) === 'pro')
ok('planRule: same id as stored → trust stored tier (even with no ids configured)', same(planRule(biz(), 'plan_syn_bus_m', 'pro', {}), { mode: 'trust', tier: 'business' }))
ok('planRule: stored Business, Pro id → reduceOnly', planRule(biz(), 'plan_syn_pro_m', 'pro', ENV).mode === 'reduceOnly')
ok('planRule: stored Business, unknown id → reduceOnly', planRule(biz(), 'plan_syn_other', 'pro', ENV).mode === 'reduceOnly')
ok('planRule: stored Pro, Business id → proOnly (never raised)', planRule(pro(), 'plan_syn_bus_m', 'pro', ENV).mode === 'proOnly')
ok('planRule: stored Pro, other configured Pro id → trust pro', same(planRule(pro(), 'plan_syn_pro_y', 'pro', ENV), { mode: 'trust', tier: 'pro' }))
ok('planRule: stored Pro, unknown id differing from the stored one → reduceOnly', planRule(pro(), 'plan_syn_other', 'pro', ENV).mode === 'reduceOnly')
ok('planRule: no plan id in the evidence → trust stored tier', same(planRule(biz(), null, 'pro', ENV), { mode: 'trust', tier: 'business' }))
ok('paidAccessUntil: active = end+grace, cancelled = end, created/no period = never', paidAccessUntil(biz()) === T + 20 * DAY + GRACE_MS && paidAccessUntil(biz({ status: 'cancelled' })) === T + 20 * DAY && paidAccessUntil(biz({ status: 'created' })) === -Infinity && paidAccessUntil(biz({ currentEnd: null })) === -Infinity)

// ── 1. existing Business customer, no drift ─────────────────────────────────────────────────────
for (const [label, o] of [['configured', CFG], ['no ids configured', UNCONFIGURED]]) {
  const s = store(biz())
  const out = await reconcileAccount(s, fetcher(snap()), UID, NOW, o)
  ok(`no drift (${label}): no write, still Business`, out.changed === false && s.writes() === 0 && rec(s).plan === 'business' && tier(rec(s)) === 'business' && !out.planConflict)
}

// ── 2. Business renewal (webhook + reconcile) ───────────────────────────────────────────────────
for (const [label, o] of [['configured', CFG], ['no ids configured', UNCONFIGURED]]) {
  const s = store(biz())
  const r = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_ren_' + label.length), o)
  const d = rec(s)
  // CHANGED (renewal payment verification): with no plan ids configured there is no catalog identity to
  // verify the renewal against, so the earned period is kept (not revoked) and the renewal is pending.
  if (o === CFG) ok(`webhook renewal (${label}): Business kept, period extended (verified)`, r.applied && d.plan === 'business' && d.currentEnd === T + 50 * DAY && tier(d, T + 40 * DAY) === 'business' && d.lastPeriodVerified?.periodEnd === T + 50 * DAY && r.periodVerification?.outcome === 'verified')
  // CHANGED 2026-12-22 (grandfathered renewals): with no ids configured, a renewal on the plan id the record
  // already holds is a CONTRACT claim (priced by Razorpay's plan entity), not plan_not_configured. Without a
  // verifier it stays unverified: tier and earned period kept, NOT extended, flagged (pending, not mismatch).
  else ok(`webhook renewal (${label}): Business kept, earned period kept, NOT extended, renewal flagged`, d.plan === 'business' && d.currentEnd === T + 20 * DAY && tier(d, T + 19 * DAY) === 'business' && d.periodPending?.kind === 'renewal' && d.periodPending?.state === 'pending' && d.periodPending?.reason === 'no_verifier' && r.periodVerification?.outcome === 'pending')
}
// ── 5. Business reconciliation repair (a missed renewal healed from the snapshot) ──────────────────
for (const [label, o] of [['configured', CFG], ['no ids configured', UNCONFIGURED]]) {
  const s = store(biz())
  const out = await reconcileAccount(s, fetcher(renewed()), UID, NOW, o)
  const d = rec(s)
  // CHANGED (renewal payment verification): unconfigured → kept + flagged (see above).
  if (o === CFG) ok(`reconcile repair (${label}): healed and STILL Business (was downgraded to Pro)`, out.healed && d.plan === 'business' && d.currentEnd === T + 50 * DAY && tier(d, T + 40 * DAY) === 'business' && !out.planConflict)
  // CHANGED 2026-12-22 (grandfathered renewals): with no ids configured, a renewal on the plan id the record
  // already holds is a CONTRACT claim (priced by Razorpay's plan entity), not plan_not_configured. Without a
  // verifier it stays unverified: tier and earned period kept, NOT extended, flagged (pending, not mismatch).
  else ok(`reconcile repair (${label}): not healed, STILL Business, earned period kept, flagged`, !out.healed && d.plan === 'business' && d.currentEnd === T + 20 * DAY && d.periodPending?.state === 'pending' && d.periodPending?.reason === 'no_verifier' && out.periodVerification?.outcome === 'pending')
}
{
  const s = store(biz())
  const sweep = await reconcileDue(s, fetcher(renewed()), { now: NOW, limit: 50, env: ENV, verifyPeriodPayment: VERIFIED }) // CHANGED: + verifier
  ok('reconcileDue sweep repair: Business kept', sweep.healed === 1 && rec(s).plan === 'business' && rec(s).currentEnd === T + 50 * DAY)
  const pure = reconcileSubscription(biz(), renewed(), NOW, CFG)
  ok('pure reconcile: the heal never writes plan pro onto a Business record', pure.changed && pure.next.plan === 'business')
}

// ── 3. Business past_due and recovery ───────────────────────────────────────────────────────────
{
  const s = store(biz())
  await applyAndUpsert(s, evt('subscription.pending', 'evt_syn_pd', { at: T + 20 * DAY + 1000, status: 'pending', start: null, end: null }), CFG)
  const pd = rec(s)
  ok('webhook past_due: Business kept, in grace after the period end', pd.status === 'past_due' && pd.plan === 'business' && tier(pd, T + 21 * DAY) === 'business' && deriveEntitlement(pd, T + 21 * DAY).inGrace === true)
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_rec', { at: T + 21 * DAY }), CFG)
  const rc = rec(s)
  ok('webhook recovery: active Business with the new period', rc.status === 'active' && rc.plan === 'business' && rc.currentEnd === T + 50 * DAY && tier(rc, T + 40 * DAY) === 'business')
}
{
  const s = store(biz())
  await reconcileAccount(s, fetcher(snap({ status: 'pending' })), UID, NOW, CFG)
  ok('reconcile past_due: Business kept', rec(s).status === 'past_due' && rec(s).plan === 'business')
  await reconcileAccount(s, fetcher(renewed()), UID, NOW + DAY, CFG)
  ok('reconcile recovery: active Business with the new period', rec(s).status === 'active' && rec(s).plan === 'business' && rec(s).currentEnd === T + 50 * DAY)
}

// ── 4. Business cancellation ride-out ───────────────────────────────────────────────────────────
{
  const s = store(biz())
  await applyAndUpsert(s, evt('subscription.cancelled', 'evt_syn_can', { at: T + 3 * DAY, status: 'cancelled', start: T - 10 * DAY, end: T + 20 * DAY }), CFG)
  const d = rec(s)
  ok('webhook cancel at cycle end: Business until the period end, then Free', d.status === 'cancelled' && d.cancelAtCycleEnd === true && d.plan === 'business' && tier(d, T + 19 * DAY) === 'business' && tier(d, T + 20 * DAY) === 'free')
}
{
  const s = store(biz())
  await reconcileAccount(s, fetcher(snap({ status: 'cancelled' })), UID, NOW, CFG)
  const d = rec(s)
  ok('reconcile cancel: Business rides out the period (no downgrade on the heal)', d.status === 'cancelled' && d.cancelAtCycleEnd === true && d.plan === 'business' && tier(d, T + 19 * DAY) === 'business' && tier(d, T + 20 * DAY) === 'free')
  const s2 = store(biz())
  await reconcileAccount(s2, fetcher(snap({ status: 'halted' })), UID, NOW, CFG)
  ok('reconcile halt: Business kept for the paid remainder only', rec(s2).status === 'halted' && rec(s2).plan === 'business' && tier(rec(s2), T + 19 * DAY) === 'business' && tier(rec(s2), T + 21 * DAY) === 'free')
}

// ── 6. Pro customer renewal ─────────────────────────────────────────────────────────────────────
for (const [label, o] of [['configured', CFG], ['no ids configured', UNCONFIGURED]]) {
  const s = store(pro())
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_pren' + label.length, { planId: 'plan_syn_pro_m' }), o)
  const s2 = store(pro())
  const out = await reconcileAccount(s2, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, o)
  if (o === CFG) {
    ok(`Pro webhook renewal (${label}): Pro, period extended`, rec(s).plan === 'pro' && rec(s).currentEnd === T + 50 * DAY && tier(rec(s), T + 40 * DAY) === 'pro')
    ok(`Pro reconcile renewal (${label}): Pro, period extended`, out.healed && rec(s2).plan === 'pro' && rec(s2).currentEnd === T + 50 * DAY && !out.planConflict)
  } else {
    // CHANGED (renewal payment verification): unconfigured → earned Pro period kept, not extended, flagged.
    ok(`Pro webhook renewal (${label}): Pro, earned period kept, NOT extended, flagged`, rec(s).plan === 'pro' && rec(s).currentEnd === T + 20 * DAY && tier(rec(s), T + 19 * DAY) === 'pro' && rec(s).periodPending?.kind === 'renewal')
    ok(`Pro reconcile renewal (${label}): Pro, earned period kept, NOT extended, flagged`, !out.healed && rec(s2).plan === 'pro' && rec(s2).currentEnd === T + 20 * DAY && !out.planConflict && rec(s2).periodPending?.kind === 'renewal')
  }
}
{
  const s = store(pro())
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_pro_y' })), UID, NOW, CFG)
  // CHANGED (renewal payment verification): the other Pro id is the YEARLY plan while the record is
  // monthly; an interval change is not verifiable from the event, so the earned period, plan id and
  // tier are kept and the claim is flagged (mismatch) instead of renewing on the other id.
  ok('Pro moved to the other configured Pro id (other interval): still Pro, plan id + earned period kept, flagged', rec(s).plan === 'pro' && rec(s).razorpayPlanId === 'plan_syn_pro_m' && rec(s).currentEnd === T + 20 * DAY && rec(s).periodPending?.state === 'mismatch' && rec(s).periodPending?.reason === 'interval_mismatch')
  const legacyNoId = pro({ razorpayPlanId: null })
  const s2 = store(legacyNoId)
  await reconcileAccount(s2, fetcher(renewed({ planId: 'plan_syn_unlisted' })), UID, NOW, UNCONFIGURED)
  // CHANGED (plan-conflict parity with Phase 1): an EARNED Pro record with no stored plan id has a verified
  // period; an unknown id is not evidence of its tier, so it is now a reduce_only conflict like on Phase 1
  // (tier and period kept, not extended, reported) instead of a renewal. A never-paid record is unchanged:
  // it never receives a grant from it (paired check below).
  ok('legacy EARNED Pro record with no stored plan id, unknown id: tier and period kept, NOT extended, conflict recorded', rec(s2).plan === 'pro' && rec(s2).currentEnd === T + 20 * DAY && rec(s2).planConflict?.mode === 'reduce_only' && rec(s2).planConflict?.seenTier === null)
  const s3 = store(pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: null, plan: 'pro' }, T))
  await reconcileAccount(s3, fetcher(renewed({ planId: 'plan_syn_unlisted' })), UID, NOW, UNCONFIGURED)
  ok('… paired: a NEVER-paid Pro record on that unknown id gets no paid access and no conflict marker', tier(rec(s3), T + 40 * DAY) === 'free' && !rec(s3).planConflict)
}

// ── 7. unknown plan id ──────────────────────────────────────────────────────────────────────────
for (const [who, mk, ent] of [['Business', biz, 'business'], ['Pro', pro, 'pro']]) {
  const before = mk()
  const s = store(before)
  const out = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_unknown' })), UID, NOW, CFG)
  // CHANGED (observability): the conflict is now PERSISTED on the first run (one marker write, nothing
  // else changes), so the earlier "no write" became "only the marker is written".
  ok(`unknown id (${who}, reconcile renewal): only the conflict marker is written; tier and period kept, conflict reported`, out.changed === true && sameBut(rec(s), before) && rec(s).updatedAt === NOW && rec(s).planConflict?.mode === 'reduce_only' && out.planConflict === true && out.conflictReport?.state === 'open' && tier(rec(s)) === ent)
  const s2 = store(before)
  const r = await applyAndUpsert(s2, evt('subscription.charged', 'evt_syn_unk_' + who, { planId: 'plan_syn_unknown' }), CFG)
  // CHANGED (observability): applied=true for the marker-only write (conflictOnly: no status audit).
  ok(`unknown id (${who}, webhook charge): marker only, no extension, tier kept`, r.applied === true && r.conflictOnly === true && r.planConflict?.state === 'open' && sameBut(rec(s2), before) && tier(rec(s2), T + 40 * DAY) === 'free')
}
{
  const s = store(biz())
  await reconcileAccount(s, fetcher(snap({ status: 'cancelled', planId: 'plan_syn_unknown', currentEnd: T + 90 * DAY })), UID, NOW, CFG)
  const d = rec(s)
  ok('unknown id + cancellation: the cancel IS recorded (reduces access), tier, plan id and period kept', d.status === 'cancelled' && d.plan === 'business' && d.razorpayPlanId === 'plan_syn_bus_m' && d.currentEnd === T + 20 * DAY && d.cancelAtCycleEnd === true)
}

// ── 8. contradictory subscription vs account plan evidence ───────────────────────────────────────
{
  const before = biz()
  const s = store(before)
  const out = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  // CHANGED (observability): the conflict marker is written (only it); see section 12.
  ok('stored Business, snapshot on a Pro id: NOT silently downgraded, NOT extended, conflict recorded + reported', sameBut(rec(s), before) && rec(s).planConflict?.seenTier === 'pro' && out.planConflict === true && tier(rec(s)) === 'business')
  const s2 = store(before)
  const r = await applyAndUpsert(s2, evt('subscription.charged', 'evt_syn_con', { planId: 'plan_syn_pro_m' }), CFG)
  ok('stored Business, webhook charge on a Pro id: marker only, tier kept, no extension', r.conflictOnly === true && sameBut(rec(s2), before))
  const s3 = store(before)
  await applyAndUpsert(s3, evt('subscription.halted', 'evt_syn_conh', { planId: 'plan_syn_pro_m', status: 'halted', at: T + 3 * DAY, start: null, end: null }), CFG)
  ok('stored Business, halt on a Pro id: the halt IS recorded, tier kept, no extension', rec(s3).status === 'halted' && rec(s3).plan === 'business' && rec(s3).currentEnd === T + 20 * DAY && rec(s3).razorpayPlanId === 'plan_syn_bus_m')
  const pdBefore = biz({ status: 'past_due' })
  const s4 = store(pdBefore)
  await reconcileAccount(s4, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  for (const [st, snapSt] of [['cancelled', 'active'], ['halted', 'pending'], ['halted', 'active']]) {
    const b = biz({ status: st, cancelAtCycleEnd: st === 'cancelled' })
    const sx = store(b)
    const o = await reconcileAccount(sx, fetcher(snap({ status: snapSt, planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
    // CHANGED (observability): unchanged except the recorded conflict marker.
    ok(`stored Business ${st}, ${snapSt} snapshot on a Pro id: NOT revived (no grace added), unchanged but for the marker, conflict reported`, sameBut(rec(sx), b) && rec(sx).planConflict?.resolvedAt === null && o.planConflict === true && tier(rec(sx), T + 21 * DAY) === 'free')
  }
  ok('stored Business past_due, active snapshot on a Pro id: never extended past the stored period', rec(s4).currentEnd === T + 20 * DAY && rec(s4).plan === 'business' && paidAccessUntil(rec(s4)) <= paidAccessUntil(pdBefore))
}
{
  // Stored Pro, Razorpay on a configured Business id (e.g. /upgrade's local write failed): never raised.
  const s = store(pro())
  const out = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_bus_m' })), UID, NOW, CFG)
  const d = rec(s)
  // CHANGED (upgrade remediation, 2026-12-22): a Business plan id on a Pro record no longer extends the
  // Pro period either (pro_only now keeps the period like reduce_only): only the conflict is recorded.
  ok('stored Pro, snapshot on a Business id: stays Pro (never raised), period NOT extended, Pro id kept, conflict reported', d.plan === 'pro' && tier(d, T + 19 * DAY) === 'pro' && d.currentEnd === T + 20 * DAY && d.razorpayPlanId === 'plan_syn_pro_m' && out.planConflict === true && !d.periodPending)
  const again = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_bus_m' })), UID, NOW + DAY, CFG)
  ok('… the conflict stays visible on the next run (no write, still reported)', again.changed === false && again.planConflict === true && again.conflictReport?.state === 'open' && again.conflictReport?.changedNow === false && rec(s).plan === 'pro')
  ok('… recorded as a pro_only conflict (Release 1 never raises; Phase 1 reads the same marker)', rec(s).planConflict?.mode === 'pro_only' && rec(s).planConflict?.seenTier === 'business' && rec(s).planConflict?.storedTier === 'pro')
  const s2 = store(pro())
  await applyAndUpsert(s2, evt('subscription.charged', 'evt_syn_pb', { planId: 'plan_syn_bus_m' }), CFG)
  // CHANGED (upgrade remediation): never Business, and no longer a Pro extension either.
  ok('stored Pro, webhook charge on a Business id: never Business, Pro period NOT extended', rec(s2).plan === 'pro' && rec(s2).currentEnd === T + 20 * DAY && tier(rec(s2), T + 19 * DAY) === 'pro' && tier(rec(s2), T + 40 * DAY) === 'free')
}
{
  // The upgrade route's flow: local write sets Business + the Business id, then Razorpay events follow.
  const upgraded = { ...pro(), plan: 'business', razorpayPlanId: 'plan_syn_bus_m', updatedAt: T }
  const s = store(upgraded)
  await applyAndUpsert(s, evt('subscription.updated', 'evt_syn_up', { at: T + DAY, start: T - 10 * DAY, end: T + 20 * DAY }), CFG)
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_up2'), CFG)
  ok('upgrade flow: Business after the upgrade write, kept through updated + renewal', rec(s).plan === 'business' && rec(s).currentEnd === T + 50 * DAY && tier(rec(s), T + 40 * DAY) === 'business')
}

// ── 9. a held first payment cannot receive Business or Pro ──────────────────────────────────────
for (const [plan, planId] of [['business', 'plan_syn_bus_m'], ['pro', 'plan_syn_pro_m']]) {
  for (const evPlan of [planId, 'plan_syn_bus_m', 'plan_syn_unknown']) {
    const s = store(pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: planId, plan }, T - DAY))
    await applyAndUpsert(s, evt('subscription.activated', `evt_syn_h_${plan}_${evPlan}`, { planId: evPlan, at: T + DAY, start: T + DAY, end: T + 31 * DAY }), CFG)
    const d = rec(s)
    ok(`held first payment (${plan}, event plan ${evPlan}): no paid tier`, tier(d, T + 2 * DAY) === 'free' && tier(d, T + 10 * DAY) === 'free' && d.currentEnd == null && (d.firstPaymentPending == null || d.firstPaymentPending.reason === PAUSED_UNVERIFIED))
    const s2 = store(pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: planId, plan }, T - DAY))
    await reconcileAccount(s2, fetcher(snap({ planId: evPlan, currentStart: T + DAY, currentEnd: T + 31 * DAY })), UID, T + 2 * DAY, CFG)
    ok(`held first payment via reconcile (${plan}, snapshot plan ${evPlan}): no paid tier`, tier(rec(s2), T + 2 * DAY) === 'free' && tier(rec(s2), T + 10 * DAY) === 'free' && rec(s2).currentEnd == null)
  }
}
{
  const heldRec = { ...biz(), firstPaymentPending: { subscriptionId: SUB, reason: 'invoice_missing', attempts: 1, firstAt: T, lastAt: T, lastCheckId: null } }
  ok('a stored Business record awaiting first-payment verification grants nothing', tier(heldRec) === 'free' && billingHoldFor(heldRec, SUB) === 'first_payment_pending' && paidAccessUntil(heldRec) === -Infinity)
  const s = store(heldRec)
  await reconcileAccount(s, fetcher(renewed()), UID, NOW, CFG)
  ok('… and a renewal snapshot does not grant it either', tier(rec(s), T + 40 * DAY) === 'free')
}

// ── 10. an existing verified paid customer is not downgraded ──────────────────────────────────────
{
  const verified = biz({ firstPaymentVerified: { subscriptionId: SUB, paymentId: 'pay_syn_v', invoiceId: 'inv_syn_v', amount: 199900, currency: 'INR', verifiedAt: T - 9 * DAY } })
  const s = store(verified)
  await reconcileAccount(s, fetcher(renewed()), UID, NOW, CFG)
  ok('verified Business: reconcile renewal keeps Business and the verification', rec(s).plan === 'business' && rec(s).currentEnd === T + 50 * DAY && rec(s).firstPaymentVerified?.subscriptionId === SUB)
  const s2 = store(verified)
  await applyAndUpsert(s2, evt('subscription.charged', 'evt_syn_v2'), CFG)
  ok('verified Business: webhook renewal keeps Business', rec(s2).plan === 'business' && tier(rec(s2), T + 40 * DAY) === 'business')
  const s3 = store(verified)
  await reconcileAccount(s3, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  // CHANGED (observability): unchanged except the recorded conflict marker.
  ok('verified Business, contradictory snapshot: current period and Business access unchanged', sameBut(rec(s3), verified) && rec(s3).firstPaymentVerified?.subscriptionId === SUB && tier(rec(s3), T + 19 * DAY) === 'business')
  const s4 = store(verified)
  await reconcileAccount(s4, fetcher(snap()), UID, NOW, UNCONFIGURED)
  ok('verified Business, no drift, nothing configured: untouched', s4.writes() === 0 && same(rec(s4), verified))
}

// ── 11. static: production passes no plan-configuration override; the pro overwrite is gone ─────
{
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
  const wh = read('lib/billing/webhook.ts')
  const recon = wh.slice(wh.indexOf('export function reconcileSubscription('))
  ok("static: reconcileSubscription no longer assigns plan 'pro'", !/next\.plan\s*=\s*'pro'/.test(recon.slice(0, recon.indexOf('\n}\n'))))
  // CHANGED: planRule is now applied through effectiveRule (an earned record's conflict imposes its rule).
  ok('static: both paths apply planRule (through effectiveRule)', (wh.match(/const rule = effectiveRule\(conflict, \(\) => planRule\(/g) || []).length === 2)
  for (const r of ['app/api/cron/billing-reconcile/route.ts', 'app/api/trustseal/webhooks/razorpay/route.ts']) {
    ok(`static: ${r} passes no env / pause override`, !/\benv\s*:/.test(read(r)) && !/paused\s*:/.test(read(r)))
  }
}

console.log(`\nTrustSeal billing Business-tier protection tests: ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
