#!/usr/bin/env node
// TrustSeal Billing — Release 1: plan-conflict observability (parity with Phase 1).
// An EARNED record (paid tier + period on its stored subscription, not held) that Razorpay reports on a
// plan id which is not evidence of its stored tier keeps its tier (planRule, unchanged) and the conflict
// is now RECORDED (Subscription.planConflict, the same shape Phase 1 writes), AUDITED once per transition
// (deterministic ids shared with Phase 1, create-if-absent), REPORTED by every run while open, and
// RESOLVED only by valid plan evidence for the same subscription.
// Real modules with paid billing PAUSED as in production; a fake store; fake plan ids; synthetic ids;
// no network. Run: node --experimental-strip-types scripts/test-trustseal-billing-plan-conflict.mjs
import { applyTransition, reconcileSubscription, parseRazorpayEvent, pendingSubscription, earnedPaidPeriod, planConflictFor, openPlanConflict, planConflictReport } from '../lib/billing/webhook.ts'
import { reconcileAccount, reconcileDue } from '../lib/billing/reconcile.ts'
import { applyAndUpsert, ensurePlanConflictAudit } from '../lib/billing/writer.ts'
import { deriveEntitlement, paidAccessUntil, planConflictAuditId, AUDIT_LOG, SUBSCRIPTIONS, PAUSED_UNVERIFIED } from '../lib/billing/model.ts'
import { PAID_BILLING_PAUSED } from '../lib/billing/pause.ts'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

globalThis.fetch = async () => { throw new Error('network disabled in test') }

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const bare = (r) => { if (!r) return r; const { planConflict, lastEventId, lastEventAt, updatedAt, ...rest } = r; return rest }
const sameBut = (a, b) => same(bare(a), bare(b))

function fakeStore() {
  const m = new Map(); const k = (c, id) => `${c}/${id}`; let writes = 0; let failCreate = false
  return {
    name: 'fake', writes: () => writes, failCreate: (v) => { failCreate = v },
    _set: (c, id, d) => m.set(k(c, id), clone(d)), _get: (c, id) => clone(m.get(k(c, id))), _del: (c, id) => m.delete(k(c, id)),
    _all: (c) => [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), ...clone(data) })),
    async get(c, id) { const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { writes++; m.set(k(c, id), clone(d)); return id },
    async create(c, id, d) { if (failCreate) throw new Error('store unavailable'); if (m.has(k(c, id))) return false; writes++; m.set(k(c, id), clone(d)); return true },
    async update(c, id, p) { writes++; m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...clone(p) }) },
    async delete(c, id) { m.delete(k(c, id)) },
    async query(c, opts = {}) {
      let rows = [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: clone(data) }))
      // ADDED 2026-12-23 (PR #138 N2/N5): the fake query honours the comparison operator and orderBy (the sweeps'
      // keyset cursor: id > cursor, ordered by id) like Firestore; equality filters behave exactly as before
      const __v = (r, f) => r.data[f]
      const __ok = (a, op, b) => op === '>' ? a != null && a > b : op === '>=' ? a != null && a >= b : op === '<' ? a != null && a < b : op === '<=' ? a != null && a <= b : op === '!=' ? a !== b : a === b
      for (const f of opts.where || []) rows = rows.filter((r) => __ok(__v(r, f.field), f.op, f.value))
      if (opts.orderBy && opts.orderBy.field === 'id') rows = rows.filter((r) => r.data.id != null).sort((a, b) => (a.data.id < b.data.id ? -1 : a.data.id > b.data.id ? 1 : 0) * (opts.orderBy.dir === 'desc' ? -1 : 1))
      return opts.limit ? rows.slice(0, opts.limit) : rows
    },
    async increment() { return 0 },
  }
}

const DAY = 86_400_000
const T = 1_750_000_000_000
const NOW = T + 2 * DAY
const S = (ms) => Math.round(ms / 1000)
const UID = 'user_syn_pc'
const SUB = 'sub_syn_PC'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_bus_m', RAZORPAY_PLAN_BUSINESS_YEARLY: 'plan_syn_bus_y' }
// CHANGED (renewal payment verification, 2026-12-22): an extension of an earned paid period is now
// committed only with verified provider evidence. VERIFIED is a stub provider that confirms exactly the
// claimed period (same subscription, configured plan, exact INR catalog price, captured payment linked to
// that period's invoice). Scenarios that expect a renewal to apply pass it; without it (or with no
// configured plan ids) the earned period is kept and a periodPending marker is recorded instead.
const VERIFIED = async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: q.invoiceId ?? 'inv_stub', paymentId: q.paymentId ?? 'pay_stub', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } })
const CFG = { env: ENV, verifyPeriodPayment: VERIFIED }
const tier = (sub, now = NOW) => deriveEntitlement(sub, now).plan

const paying = (plan, planId, over = {}) => ({
  ...pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: planId, plan }, T - 40 * DAY),
  status: 'active', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, lastEventId: 'evt_syn_0', lastEventAt: T - 10 * DAY, updatedAt: T - 10 * DAY, ...over,
})
const biz = (over = {}) => paying('business', 'plan_syn_bus_m', over)
const pro = (over = {}) => paying('pro', 'plan_syn_pro_m', over)
const evt = (event, eventId, { planId = 'plan_syn_bus_m', at = T + 21 * DAY, start = T + 20 * DAY, end = T + 50 * DAY, status = 'active', amount = 199900 } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: S(at),
  payload: {
    subscription: { entity: { id: SUB, plan_id: planId, status, current_start: start == null ? undefined : S(start), current_end: end == null ? undefined : S(end), cancel_at_cycle_end: false, notes: { uid: UID } } },
    ...(event === 'subscription.activated' || event === 'subscription.charged' ? { payment: { entity: { id: 'pay_' + eventId, amount, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: 'inv_' + eventId } } } : {}),
  },
}, eventId)
const snap = (over = {}) => ({ subscriptionId: SUB, status: 'active', uid: UID, planId: 'plan_syn_bus_m', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, cancelAtCycleEnd: false, ...over })
const renewed = (over = {}) => snap({ currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, ...over })
const store = (r) => { const s = fakeStore(); if (r) s._set(SUBSCRIPTIONS, UID, r); return s }
const rec = (s) => s._get(SUBSCRIPTIONS, UID)
const fetcher = (sn) => async () => clone(sn)
const audits = (s) => s._all(AUDIT_LOG).filter((a) => String(a.action).startsWith('billing.plan_conflict'))
const R = { mode: 'reduce_only' }

ok('pause: PAID_BILLING_PAUSED is true in this build', PAID_BILLING_PAUSED === true)

// ── 1. detection rule (same as Phase 1; Business on Pro = pro_only on Release 1) ─────────────────
{
  ok('earned: an active Business record with a period', earnedPaidPeriod(biz(), SUB))
  ok('not earned: another subscription', !earnedPaidPeriod(biz(), 'sub_syn_other'))
  ok('not earned: created / never paid', !earnedPaidPeriod(biz({ status: 'created' }), SUB))
  ok('not earned: no period', !earnedPaidPeriod(biz({ currentEnd: null }), SUB))
  ok('not earned: free tier', !earnedPaidPeriod(biz({ plan: 'free' }), SUB))
  ok('not earned: a payment hold on it', !earnedPaidPeriod(biz({ paymentHold: { subscriptionId: SUB, eventId: 'e', amount: 1, currency: 'INR', at: T } }), SUB))
  ok('not earned: a first payment pending on it', !earnedPaidPeriod(biz({ firstPaymentPending: { subscriptionId: SUB, reason: PAUSED_UNVERIFIED, recordedAt: T } }), SUB))
  const f = (cur, id, env = ENV) => planConflictFor(cur, SUB, id, env)
  ok('rule: the stored plan id → no conflict (even unconfigured)', f(biz(), 'plan_syn_bus_m', {}) === null)
  ok('rule: a configured id of the stored tier → no conflict', f(biz(), 'plan_syn_bus_y') === null && f(pro(), 'plan_syn_pro_y') === null)
  ok('rule: Business on a configured Pro id → reduce_only (seen pro)', same(f(biz(), 'plan_syn_pro_m'), { mode: 'reduce_only', seenTier: 'pro' }))
  ok('rule: an unknown id → reduce_only (seen null), both tiers', same(f(biz(), 'plan_syn_x'), { mode: 'reduce_only', seenTier: null }) && same(f(pro(), 'plan_syn_x'), { mode: 'reduce_only', seenTier: null }))
  ok('rule: Pro on a configured Business id → pro_only (never raised on Release 1)', same(f(pro(), 'plan_syn_bus_m'), { mode: 'pro_only', seenTier: 'business' }))
  ok('rule: an id configured for BOTH tiers is not evidence → reduce_only', same(planConflictFor(biz(), SUB, 'plan_syn_dup', { ...ENV, RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_dup', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_dup' }), { mode: 'reduce_only', seenTier: null }))
  ok('rule: no plan id and no open conflict → no conflict', f(biz(), null) === null)
  const open = { subscriptionId: SUB, storedTier: 'business', storedPlanId: 'plan_syn_bus_m', seenPlanId: 'plan_syn_pro_m', seenTier: 'pro', mode: 'reduce_only', source: 'reconcile', detectedAt: T, resolvedAt: null, resolvedBy: null, resolvedPlanId: null }
  ok('rule: no plan id keeps an OPEN reduce_only conflict in force', same(f(biz({ planConflict: open }), null), { mode: 'reduce_only', seenTier: 'pro' }))
  ok('rule: … but not a resolved one, nor one of another subscription', f(biz({ planConflict: { ...open, resolvedAt: T + 1 } }), null) === null && f(biz({ planConflict: { ...open, subscriptionId: 'sub_x' } }), null) === null)
  ok('rule: no plan id does not carry a pro_only conflict (it applies as Pro anyway)', f(pro({ planConflict: { ...open, storedTier: 'pro', mode: 'pro_only', seenTier: 'business' } }), null) === null)
  ok('rule: a never-paid or held record is never a conflict (planRule + the first-grant hold decide)', f(biz({ status: 'created' }), 'plan_syn_x') === null && f(biz({ paymentHold: { subscriptionId: SUB, eventId: 'e', amount: 1, currency: 'INR', at: T } }), 'plan_syn_x') === null)
  ok('openPlanConflict', openPlanConflict(open) && !openPlanConflict({ ...open, resolvedAt: 1 }) && !openPlanConflict(null))
}

// ── 2. reconcile: detect → report → audit → resolve ──────────────────────────────────────────────
{
  const before = biz()
  const s = store(before)
  const o1 = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  const d1 = rec(s)
  ok('reconcile detect: Business kept, period NOT extended, marker recorded (reduce_only, seen pro, source reconcile)',
    d1.plan === 'business' && d1.currentEnd === T + 20 * DAY && d1.razorpayPlanId === 'plan_syn_bus_m' && sameBut(d1, before)
    && d1.planConflict?.mode === 'reduce_only' && d1.planConflict?.seenTier === 'pro' && d1.planConflict?.seenPlanId === 'plan_syn_pro_m' && d1.planConflict?.source === 'reconcile' && d1.planConflict?.detectedAt === NOW && d1.planConflict?.resolvedAt === null)
  ok('reconcile detect: reported open + newly detected', o1.conflictReport?.state === 'open' && o1.conflictReport?.changedNow === true && o1.conflictReport?.storedTier === 'business' && o1.planConflict === true)
  const a1 = audits(s)
  ok('reconcile detect: ONE billing.plan_conflict audit entry with the shared deterministic id', a1.length === 1 && a1[0].id === planConflictAuditId(UID, SUB, NOW, 'detected') && a1[0].action === 'billing.plan_conflict' && a1[0].subject === UID && a1[0].meta.via === 'reconcile')
  const w = s.writes()
  const o2 = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW + DAY, CFG)
  ok('second run: no write, still reported open (not newly), no duplicate audit', s.writes() === w && o2.changed === false && o2.conflictReport?.state === 'open' && o2.conflictReport?.changedNow === false && audits(s).length === 1)
  const o3 = await reconcileAccount(s, fetcher(renewed({ planId: null })), UID, NOW + DAY, CFG)
  ok('no plan id: not resolved, still not extended', rec(s).currentEnd === T + 20 * DAY && openPlanConflict(rec(s).planConflict) && o3.conflictReport?.state === 'open')
  const o4 = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_other' })), UID, NOW + DAY, CFG)
  ok('another contradictory id: not resolved (a new open marker), not extended', rec(s).currentEnd === T + 20 * DAY && openPlanConflict(rec(s).planConflict) && rec(s).planConflict.seenPlanId === 'plan_syn_other' && o4.conflictReport?.changedNow === true && audits(s).length === 2)
  const o5 = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_bus_m' })), UID, NOW + 2 * DAY, CFG)
  const d5 = rec(s)
  ok('valid evidence (the stored Business id): resolved, the renewal applies, still Business', d5.plan === 'business' && d5.currentEnd === T + 50 * DAY && d5.planConflict?.resolvedAt === NOW + 2 * DAY && d5.planConflict?.resolvedBy === 'reconcile' && d5.planConflict?.resolvedPlanId === 'plan_syn_bus_m' && o5.conflictReport?.state === 'resolved' && o5.conflictReport?.changedNow === true)
  const res = audits(s).filter((a) => a.action === 'billing.plan_conflict_resolved')
  ok('resolution audited once (resolved entry of that conflict)', res.length === 1 && res[0].id === planConflictAuditId(UID, SUB, d5.planConflict.detectedAt, 'resolved') && res[0].ok === true)
  const o6 = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_bus_m' })), UID, NOW + 3 * DAY, CFG)
  ok('after resolution: no longer reported, no further audit', o6.conflictReport === undefined && audits(s).length === 3)
}
{
  const s = store(biz())
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW, CFG)
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_bus_y' })), UID, NOW + DAY, CFG)
  // CHANGED (renewal payment verification): the other Business id is the YEARLY plan of a monthly
  // record; it still resolves the tier conflict, but the interval change is not verifiable, so the plan id
  // and earned period are kept and the renewal is flagged (mismatch) instead of applied.
  ok('valid evidence (another configured Business id) resolves too; its other-interval renewal is flagged, period kept', rec(s).planConflict?.resolvedAt === NOW + DAY && rec(s).currentEnd === T + 20 * DAY && rec(s).razorpayPlanId === 'plan_syn_bus_m' && rec(s).plan === 'business' && rec(s).periodPending?.reason === 'interval_mismatch')
  const s2 = store(biz())
  await reconcileAccount(s2, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW, CFG)
  await reconcileAccount(s2, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW + DAY, CFG)
  ok('a Pro id never resolves a Business conflict (and never downgrades)', openPlanConflict(rec(s2).planConflict) && rec(s2).plan === 'business' && rec(s2).currentEnd === T + 20 * DAY)
}
{
  // pro_only: the Pro renewal applies, the tier is never raised, the conflict is visible until resolved.
  const s = store(pro())
  const o = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_bus_m' })), UID, NOW, CFG)
  // CHANGED (upgrade remediation, 2026-12-22): a Business id on a Pro record no longer extends the Pro period.
  ok('pro_only: never Business, Pro period NOT extended, Pro id kept, reported + audited', rec(s).plan === 'pro' && rec(s).currentEnd === T + 20 * DAY && rec(s).razorpayPlanId === 'plan_syn_pro_m' && tier(rec(s), T + 19 * DAY) === 'pro' && tier(rec(s), T + 40 * DAY) === 'free'
    && o.conflictReport?.mode === 'pro_only' && o.conflictReport?.state === 'open' && audits(s).length === 1 && audits(s)[0].meta.mode === 'pro_only')
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW + DAY, CFG)
  ok('pro_only: resolved by the stored Pro id', rec(s).planConflict?.resolvedAt === NOW + DAY && rec(s).plan === 'pro')
}
{
  // access-reducing changes still apply under a conflict; nothing revives or extends.
  const s = store(biz())
  await reconcileAccount(s, fetcher(snap({ status: 'cancelled', planId: 'plan_syn_x', currentEnd: T + 90 * DAY })), UID, NOW, CFG)
  ok('conflict + cancellation: the cancel applies, period kept, marker recorded', rec(s).status === 'cancelled' && rec(s).currentEnd === T + 20 * DAY && rec(s).plan === 'business' && openPlanConflict(rec(s).planConflict))
  const s2 = store(biz({ status: 'halted' }))
  const b2 = rec(s2)
  await reconcileAccount(s2, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  ok('conflict on a halted Business record: NOT revived, not extended (marker only)', sameBut(rec(s2), b2) && paidAccessUntil(rec(s2)) === paidAccessUntil(b2) && openPlanConflict(rec(s2).planConflict))
  const s3 = store(biz({ status: 'past_due' }))
  await reconcileAccount(s3, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  await reconcileAccount(s3, fetcher(renewed()), UID, NOW + DAY, CFG)
  ok('past_due Business: recovery on a Pro id blocked; recovery on the Business id resolves and applies', rec(s3).status === 'active' && rec(s3).currentEnd === T + 50 * DAY && rec(s3).plan === 'business' && rec(s3).planConflict?.resolvedAt === NOW + DAY)
}

{
  // A conflicted record that is no longer EARNED (a snapshot moved it to 'created') is never resolved by
  // an id that is not evidence of its stored tier — only valid evidence resolves a conflict.
  const s = store(biz())
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW, CFG)
  await reconcileAccount(s, fetcher(snap({ status: 'created', planId: 'plan_syn_x' })), UID, NOW + DAY, CFG)
  ok('conflict + created snapshot: status reduced, marker kept open', rec(s).status === 'created' && openPlanConflict(rec(s).planConflict))
  await reconcileAccount(s, fetcher(snap({ status: 'cancelled', planId: 'plan_syn_y' })), UID, NOW + 2 * DAY, CFG)
  ok('… a later event on a non-evidence id never resolves it (no resolution without valid plan evidence)', openPlanConflict(rec(s).planConflict) && !audits(s).some((x) => x.action === 'billing.plan_conflict_resolved'))
}

// ── 3. webhook: detect, audit, review flag, retries ──────────────────────────────────────────────
{
  const before = biz()
  const s = store(before)
  const r = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_w1', { planId: 'plan_syn_pro_m', amount: 49900 }), CFG)
  ok('webhook detect: marker-only write (conflictOnly), report open + new, Business kept, not extended',
    r.applied === true && r.conflictOnly === true && r.planConflict?.state === 'open' && r.planConflict?.changedNow === true && sameBut(rec(s), before) && rec(s).planConflict?.source === 'webhook' && rec(s).lastEventId === 'evt_syn_w1')
  const a = audits(s)
  ok('webhook detect: one audit entry carrying the event id', a.length === 1 && a[0].meta.eventId === 'evt_syn_w1' && a[0].meta.via === 'webhook')
  const r2 = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_w1', { planId: 'plan_syn_pro_m', amount: 49900 }), CFG)
  ok('webhook replay: no-op, no duplicate audit', r2.applied === false && audits(s).length === 1)
  const r3 = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_w2', { planId: 'plan_syn_pro_m', amount: 49900, at: T + 22 * DAY }), CFG)
  ok('webhook: a later charge on the same Pro id is a no-op (not newly reported, not extended)', r3.applied === false && !r3.planConflict && rec(s).currentEnd === T + 20 * DAY)
  const r4 = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_w3', { planId: 'plan_syn_bus_m', at: T + 23 * DAY }), CFG)
  ok('webhook: the Business id resolves it and the renewal applies (status transition, not conflictOnly)', r4.applied === true && !r4.conflictOnly && r4.planConflict?.state === 'resolved' && rec(s).currentEnd === T + 50 * DAY && rec(s).planConflict?.resolvedBy === 'webhook' && audits(s).length === 2)
}
{
  // audit write fails after the record write → the event is NOT processed (5xx); the retry backfills.
  const s = store(biz())
  s.failCreate(true)
  let threw = false
  try { await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_f1', { planId: 'plan_syn_x' }), CFG) } catch { threw = true }
  ok('audit failure on the webhook path: throws (the route answers 5xx, Razorpay retries); the marker is stored', threw && openPlanConflict(rec(s).planConflict) && audits(s).length === 0)
  s.failCreate(false)
  const r = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_f1', { planId: 'plan_syn_x' }), CFG)
  ok('… the retry backfills exactly one audit entry', r.applied === false && audits(s).length === 1 && audits(s)[0].id === planConflictAuditId(UID, SUB, rec(s).planConflict.detectedAt, 'detected'))
}
{
  // audit write fails on the reconcile path → the heal is kept, the outcome says so, the next run backfills.
  const s = store(biz())
  s.failCreate(true)
  const o = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW, CFG)
  ok('audit failure on reconcile: marker stored, outcome conflictAuditPending, no throw', o.conflictAuditPending === true && openPlanConflict(rec(s).planConflict) && audits(s).length === 0)
  s.failCreate(false)
  const o2 = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW + DAY, CFG)
  ok('… next run backfills once', !o2.conflictAuditPending && audits(s).length === 1)
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW + 2 * DAY, CFG)
  ok('… and never duplicates', audits(s).length === 1)
}

// ── 4. held / never-paid records: no grant, no marker ────────────────────────────────────────────
{
  for (const planId of ['plan_syn_bus_m', 'plan_syn_pro_m', 'plan_syn_x']) {
    for (const plan of ['business', 'pro']) {
      const pend = pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: plan === 'business' ? 'plan_syn_bus_m' : 'plan_syn_pro_m', plan }, T)
      const s = store(pend)
      await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_h_' + plan + planId, { planId, amount: plan === 'business' ? 199900 : 49900 }), CFG)
      await reconcileAccount(s, fetcher(renewed({ planId })), UID, NOW, CFG)
      ok(`held first payment (${plan}, ${planId}): neither Pro nor Business, held for verification, no conflict marker`, tier(rec(s), T + 40 * DAY) === 'free' && rec(s).firstPaymentPending?.reason === PAUSED_UNVERIFIED && !rec(s).planConflict && audits(s).length === 0)
    }
  }
  const held = biz({ paymentHold: { subscriptionId: SUB, eventId: 'evt_h', amount: 1, currency: 'INR', at: T } })
  const s = store(held)
  await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_x' })), UID, NOW, CFG)
  ok('payment-held record: unchanged, no marker (the hold path decides)', same(rec(s), held))
}

// ── 5. Phase 1 compatibility (same marker, same audit ids) ───────────────────────────────────────
{
  // A marker written by Phase 1 (reduce_only, its own shape) is enforced, reported and resolved here.
  const p1 = { subscriptionId: SUB, storedTier: 'business', storedPlanId: 'plan_syn_bus_m', seenPlanId: 'plan_syn_pro_m', seenTier: 'pro', mode: 'reduce_only', source: 'webhook', detectedAt: T, resolvedAt: null, resolvedBy: null, resolvedPlanId: null }
  const s = store(biz({ planConflict: p1 }))
  s._set(AUDIT_LOG, planConflictAuditId(UID, SUB, T, 'detected'), { ts: T, action: 'billing.plan_conflict', actor: 'system', subject: UID, ok: false, meta: { via: 'webhook' } })
  const o = await reconcileAccount(s, fetcher(renewed({ planId: 'plan_syn_pro_m' })), UID, NOW, CFG)
  ok('Phase 1 marker: kept (same detectedAt), reported open (not new), not extended, its audit entry not duplicated', rec(s).planConflict.detectedAt === T && o.conflictReport?.state === 'open' && o.conflictReport?.changedNow === false && rec(s).currentEnd === T + 20 * DAY && audits(s).length === 1)
  const o2 = await reconcileAccount(s, fetcher(renewed({ planId: null })), UID, NOW, CFG)
  ok('Phase 1 marker + no plan id: kept in force', o2.changed === false && rec(s).currentEnd === T + 20 * DAY)
  await reconcileAccount(s, fetcher(renewed()), UID, NOW + DAY, CFG)
  ok('Phase 1 marker: resolved here by the stored id; resolved entry written once', rec(s).planConflict?.resolvedAt === NOW + DAY && audits(s).filter((a) => a.action === 'billing.plan_conflict_resolved').length === 1)
  // A resolved (history) marker is not reported and changes nothing.
  const s2 = store(biz({ planConflict: { ...p1, resolvedAt: T + 1, resolvedBy: 'webhook', resolvedPlanId: 'plan_syn_bus_m' } }))
  const o3 = await reconcileAccount(s2, fetcher(snap()), UID, NOW, CFG)
  ok('a resolved marker is history only: not reported, no write', o3.conflictReport === undefined && o3.changed === false)
}

// ── 6. reports and audit entries carry no customer / payment / secret data ──────────────────────
{
  const s = store(biz({ razorpayCustomerId: 'cust_syn_secretish' }))
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_pii', { planId: 'plan_syn_x', amount: 49900 }), CFG)
  const a = audits(s)[0]
  ok('audit meta: exactly the plan-conflict keys', same(Object.keys(a.meta).sort(), ['detectedAt', 'eventId', 'mode', 'resolvedAt', 'resolvedBy', 'resolvedPlanId', 'seenPlanId', 'seenTier', 'source', 'storedPlanId', 'storedTier', 'subscriptionId', 'via'].sort()))
  const txt = JSON.stringify(a)
  ok('audit entry: no email, customer id, payment id, invoice or amount', !/@|cust_|pay_|inv_|amount|email|199900|49900/.test(txt))
  const rep = planConflictReport(null, rec(s))
  ok('report: exactly state/changedNow/mode/storedTier/seenTier/detectedAt/resolvedAt', same(Object.keys(rep).sort(), ['changedNow', 'detectedAt', 'mode', 'resolvedAt', 'seenTier', 'state', 'storedTier']))
  ok('marker survives a JSON round trip (Firestore-safe values only)', same(JSON.parse(JSON.stringify(rec(s).planConflict)), rec(s).planConflict))
  const created = await ensurePlanConflictAudit(s, { uid: UID, after: rec(s), at: NOW, via: 'reconcile' })
  ok('ensurePlanConflictAudit is create-if-absent (0 created on a repeat)', created === 0 && audits(s).length === 1)
}

// ── 7. pure reconcile result + sweep ─────────────────────────────────────────────────────────────
{
  const r = reconcileSubscription(biz(), renewed({ planId: 'plan_syn_pro_m' }), NOW, CFG)
  ok('reconcileSubscription: changed (marker only), report open', r.changed === true && r.conflictReport?.state === 'open' && r.next.currentEnd === T + 20 * DAY)
  const t = applyTransition(biz(), evt('subscription.updated', 'evt_syn_u', { planId: 'plan_syn_x', start: T - 10 * DAY, end: T + 20 * DAY }), CFG)
  ok('applyTransition: an updated event on an unknown id records the marker, nothing else', sameBut(t, biz()) && openPlanConflict(t.planConflict))
  const s = store(biz())
  const sweep = await reconcileDue(s, fetcher(renewed({ planId: 'plan_syn_x' })), { now: NOW, env: ENV })
  ok('reconcileDue: outcome carries the report', sweep.outcomes.length === 1 && sweep.outcomes[0].conflictReport?.state === 'open')
}

// ── 8. static wiring ────────────────────────────────────────────────────────────────────────────
{
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
  const wh = read('lib/billing/webhook.ts')
  ok('static: both paths record conflicts (markPlanConflict ×2 call sites)', (wh.match(/= markPlanConflict\(/g) || []).length === 2)
  const cron = read('app/api/cron/billing-reconcile/route.ts')
  ok('static: cron is gated by isAuthorizedCron before any work', cron.indexOf('if (!isAuthorizedCron(req))') > -1 && cron.indexOf('if (!isAuthorizedCron(req))') < cron.indexOf('reconcileDue('))
  // CHANGED (PR #138 F11): ok reflects incomplete work, plus aggregate labels of unfinished steps only
  ok('static: cron response carries counts only (no account list)', /NextResponse\.json\(\{ ok: incomplete\.length === 0, scanned, healed, planConflicts, periodVerification, \.\.\.\(incomplete\.length \? \{ incomplete \} : \{\}\) \}, \{ status: failed \? 500 : 200 \}\)/.test(cron)) // CHANGED: + periodVerification counts (aggregate only)
  const wr = read('app/api/trustseal/webhooks/razorpay/route.ts')
  ok('static: webhook public response unchanged (no conflict detail)', /return NextResponse\.json\(\{ ok: true, applied, status: nextStatus \}\)/.test(wr))
}

console.log(`\nTrustSeal billing Release 1 plan-conflict tests: ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
