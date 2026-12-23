#!/usr/bin/env node
// TrustSeal Billing — Release 1: paid billing PAUSED (lib/billing/pause.ts) never grants a FIRST paid
// entitlement on a record the first-payment release does not manage. The record stays unpaid, keeps
// the subscription identity, and carries a durable firstPaymentPending note (reason
// paused_unverified) with the refused grant's references, through the webhook, reconcile and store
// paths. Another subscription is never adopted. Already-paying customers keep renewals, past_due
// recovery, cancellation ride-out and halt exactly as before.
// Real modules (state machine, writer, reconcile service); a realistic fake store; synthetic ids
// only; no network. Run: node --experimental-strip-types scripts/test-trustseal-billing-paused-grant.mjs
import { applyTransition, reconcileSubscription, parseRazorpayEvent, pendingSubscription } from '../lib/billing/webhook.ts'
import { reconcileAccount, reconcileDue } from '../lib/billing/reconcile.ts'
import { applyAndUpsert, persistEventOnce, markProcessed, setCancelScheduled } from '../lib/billing/writer.ts'
import { deriveEntitlement, billingHoldFor, managedByFirstPaymentRelease, earnedPaidAccess, grantCapable, PAUSED_UNVERIFIED, SUBSCRIPTIONS, BILLING_EVENTS } from '../lib/billing/model.ts'
import { PAID_BILLING_PAUSED } from '../lib/billing/pause.ts'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

globalThis.fetch = async () => { throw new Error('network disabled in test') }

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function fakeStore() {
  const m = new Map(); const k = (c, id) => `${c}/${id}`; let writes = 0
  return {
    name: 'fake', writes: () => writes, _set: (c, id, d) => m.set(k(c, id), clone(d)), _get: (c, id) => clone(m.get(k(c, id))),
    async get(c, id) { const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { writes++; m.set(k(c, id), clone(d)); return id },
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
const UID = 'user_syn'
const isPaid = (sub, now = NOW) => deriveEntitlement(sub, now).plan !== 'free'
// CHANGED (renewal payment verification, 2026-12-22): an extension of an earned paid period is now
// committed only with verified provider evidence. VERIFIED is a stub provider that confirms exactly the
// claimed period (same subscription, configured plan, exact INR catalog price, captured payment linked to
// that period's invoice). Scenarios that expect a renewal to apply pass it; without it (or with no
// configured plan ids) the earned period is kept and a periodPending marker is recorded instead.
const VERIFIED = async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: q.invoiceId ?? 'inv_stub', paymentId: q.paymentId ?? 'pay_stub', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } })
// PAY: the configured Pro monthly plan id + the stub provider (paused stays PAID_BILLING_PAUSED).
const PAY = { env: { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m' }, verifyPeriodPayment: VERIFIED }
const created = (over = {}) => ({ ...pendingSubscription(UID, { interval: 'monthly', razorpaySubscriptionId: 'sub_syn_N', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, T - DAY), lastEventAt: S(T - DAY) * 1000, ...over })
const legacyPaid = (over = {}) => ({ ...created(), status: 'active', razorpaySubscriptionId: 'sub_syn_L', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, lastEventId: 'evt_syn_l0', lastEventAt: T - 10 * DAY, ...over })
const evt = (event, eventId, { sub = 'sub_syn_N', uid = UID, at = T + DAY, start = T + DAY, end = T + 31 * DAY, cae = false, pay = true } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: S(at),
  payload: {
    subscription: { entity: { id: sub, plan_id: 'plan_syn_pro_m', status: 'active', current_start: start == null ? undefined : S(start), current_end: end == null ? undefined : S(end), cancel_at_cycle_end: cae, notes: uid ? { uid } : {} } },
    ...(pay && (event === 'subscription.activated' || event === 'subscription.charged') ? { payment: { entity: { id: 'pay_' + eventId, amount: 49900, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: 'inv_' + eventId } } } : {}),
  },
}, eventId)
const snap = (over = {}) => ({ subscriptionId: 'sub_syn_N', status: 'active', uid: UID, planId: 'plan_syn_pro_m', currentStart: T + DAY, currentEnd: T + 31 * DAY, cancelAtCycleEnd: false, ...over })
const store = (rec) => { const s = fakeStore(); if (rec) s._set(SUBSCRIPTIONS, rec.id ?? UID, rec); return s }
const rec = (s) => s._get(SUBSCRIPTIONS, UID)
const heldPaused = (r, sub = 'sub_syn_N') => !!r && r.firstPaymentPending?.subscriptionId === sub && r.firstPaymentPending.reason === PAUSED_UNVERIFIED && billingHoldFor(r, sub) === 'first_payment_pending'

ok('pause: PAID_BILLING_PAUSED is true in this build', PAID_BILLING_PAUSED === true)
ok('reason constant is paused_unverified', PAUSED_UNVERIFIED === 'paused_unverified')

// ── 1. never-paid record: webhook first grant is held (service path, fake store) ─────────────
{
  for (const type of ['subscription.activated', 'subscription.charged']) {
    const s = store(created())
    const e = evt(type, 'evt_syn_first_' + type.split('.')[1])
    const r = await applyAndUpsert(s, e)
    const d = rec(s)
    ok(`webhook ${type}: never-paid record NOT granted (status ${d.status}, end ${d.currentEnd})`, !isPaid(d) && !isPaid(d, T + 5 * DAY) && d.status === 'created' && d.currentEnd == null && d.currentStart == null)
    ok(`webhook ${type}: paused_unverified hold for the same subscription`, heldPaused(d) && d.razorpaySubscriptionId === 'sub_syn_N' && r.applied === true && r.nextStatus === 'created')
    const ev = d.pausedGrantEvidence
    ok(`webhook ${type}: evidence records identity and references`, ev && ev.source === 'webhook' && ev.accountId === UID && ev.subscriptionId === 'sub_syn_N' && ev.eventId === e.eventId && ev.eventType === type
      && ev.paymentId === e.paymentId && ev.invoiceId === e.invoiceId && ev.amount === 49900 && ev.currency === 'INR' && ev.planId === 'plan_syn_pro_m' && ev.currentEnd === T + 31 * DAY && ev.at === e.createdAt)
    ok(`webhook ${type}: the record is now managed (foreign events blocked by the managed guard)`, managedByFirstPaymentRelease(d))
  }
  // replay / later events / out-of-order
  const s = store(created())
  await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_a1'))
  const first = rec(s); const w = s.writes()
  const replay = await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_a1'))
  ok('replay of the same event: no write, record unchanged', replay.applied === false && s.writes() === w && same(rec(s), first))
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_a2', { at: T + 2 * DAY, end: T + 32 * DAY }))
  ok('a later charge of the held subscription: still unpaid, first evidence kept', !isPaid(rec(s)) && rec(s).currentEnd == null && same(rec(s).pausedGrantEvidence, first.pausedGrantEvidence) && same(rec(s).firstPaymentPending, first.firstPaymentPending))
  await applyAndUpsert(s, evt('subscription.pending', 'evt_syn_a3', { at: T + 3 * DAY }))
  ok('a pending event never moves the held record into past_due', rec(s).status === 'created' && !isPaid(rec(s)))
  const before = rec(s)
  await applyAndUpsert(s, evt('subscription.cancelled', 'evt_syn_old', { at: T }))
  ok('an OLDER event on the held record is ignored', same(rec(s), before))
  await applyAndUpsert(s, evt('subscription.cancelled', 'evt_syn_a4', { at: T + 4 * DAY, end: T + 31 * DAY }))
  ok('a later cancellation records the status only; no period, hold kept', rec(s).status === 'cancelled' && rec(s).currentEnd == null && heldPaused(rec(s)) && !isPaid(rec(s)))
}

// ── 2. no record yet (event carries notes.uid) ──────────────────────────────────────────────
{
  const s = store(null)
  await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_nr'))
  const d = rec(s)
  ok('no record + activation: a held skeleton, never paid', d && d.accountId === UID && heldPaused(d) && !isPaid(d) && d.currentEnd == null)
  const n = await applyAndUpsert(fakeStore(), evt('subscription.activated', 'evt_syn_nouid', { uid: null }))
  ok('no record + no notes.uid: nothing written', n.applied === false)
}

// ── 3. never-paid record: cancellation / completion carrying a period is held too ────────────
{
  const c = applyTransition(created(), evt('subscription.cancelled', 'evt_syn_c', { end: T + 31 * DAY }))
  ok('cancelled with a period on a never-paid record: cancelled, no period, held, unpaid', c.status === 'cancelled' && c.currentEnd == null && heldPaused(c) && !isPaid(c))
  const h = applyTransition(created(), evt('subscription.halted', 'evt_syn_h'))
  ok('halted on a never-paid record: not a paid state, held, unpaid', h.status === 'created' && !isPaid(h) && heldPaused(h))
  const au = applyTransition(created(), evt('subscription.authenticated', 'evt_syn_au', { end: null, start: null }))
  ok('authenticated (no period) on a never-paid record: unchanged semantics, not a grant', au.status === 'created' && !au.firstPaymentPending && !isPaid(au))
}

// ── 4. reconcile: a snapshot is not proof of payment ────────────────────────────────────────
{
  const s = store(created())
  const o = await reconcileAccount(s, async (id) => snap({ subscriptionId: id }), UID, NOW)
  const d = rec(s)
  ok(`reconcile: never-paid + ACTIVE snapshot → held, unpaid (from ${o.from} to ${o.to})`, o.changed === true && !isPaid(d) && d.status === 'created' && d.currentEnd == null && heldPaused(d))
  ok('reconcile: evidence records the snapshot (no payment references)', d.pausedGrantEvidence?.source === 'reconcile' && d.pausedGrantEvidence.razorpayStatus === 'active' && d.pausedGrantEvidence.paymentId === null && d.pausedGrantEvidence.currentEnd === T + 31 * DAY && d.pausedGrantEvidence.at === NOW)
  const w = s.writes()
  const again = await reconcileAccount(s, async (id) => snap({ subscriptionId: id }), UID, NOW + DAY)
  ok('reconcile again: no change, no write (idempotent)', again.changed === false && s.writes() === w)
  const s2 = store(created())
  const sweep = await reconcileDue(s2, async (id) => snap({ subscriptionId: id }), { now: NOW })
  ok('reconcileDue sweep: the created record is held, never paid', sweep.scanned === 1 && heldPaused(rec(s2)) && !isPaid(rec(s2)))
  const s3 = store(rec(s))
  await reconcileAccount(s3, async (id) => snap({ subscriptionId: id, status: 'cancelled' }), UID, NOW + 2 * DAY)
  ok('reconcile: a held record follows a cancelled snapshot by status only', rec(s3).status === 'cancelled' && rec(s3).currentEnd == null && heldPaused(rec(s3)))
  const r0 = reconcileSubscription(created(), snap({ subscriptionId: 'sub_syn_OTHER' }), NOW)
  ok('reconcile: a snapshot of ANOTHER subscription is never adopted', r0.changed === false && r0.next.razorpaySubscriptionId === 'sub_syn_N')
}

// ── 5. store operations keep the hold ───────────────────────────────────────────────────────
{
  const s = store(created())
  await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_st'))
  const held = rec(s)
  await setCancelScheduled(s, UID, true)
  ok('setCancelScheduled (partial update) keeps the hold and the evidence', heldPaused(rec(s)) && same(rec(s).pausedGrantEvidence, held.pausedGrantEvidence) && !isPaid(rec(s)))
  const e = evt('subscription.charged', 'evt_syn_led', { at: T + 3 * DAY })
  await persistEventOnce(s, e, 'digest')
  const r = await applyAndUpsert(s, e)
  await markProcessed(s, e.eventId, r.applied ? `applied:${r.nextStatus}` : 'noop')
  ok('the ledger row keeps the refused charge\'s payment references', s._get(BILLING_EVENTS, e.eventId)?.paymentId === e.paymentId && s._get(BILLING_EVENTS, e.eventId)?.amount === 49900 && s._get(BILLING_EVENTS, e.eventId)?.processed === true)
  ok('JSON round trip (store serialisation) keeps the hold', heldPaused(JSON.parse(JSON.stringify(rec(s)))))
}

// ── 6. foreign subscriptions are never adopted while paused ─────────────────────────────────
{
  const types = ['subscription.activated', 'subscription.charged', 'subscription.pending', 'subscription.halted', 'subscription.cancelled', 'subscription.completed', 'subscription.updated', 'subscription.authenticated']
  for (const type of types) {
    const lp = legacyPaid()
    const s = store(lp)
    const r = await applyAndUpsert(s, evt(type, 'evt_syn_f_' + type.split('.')[1], { sub: 'sub_syn_A', at: T + 5 * DAY }))
    ok(`legacy paid customer: ${type} of ANOTHER subscription → not adopted, record unchanged, still paid`, r.applied === false && same(rec(s), lp) && isPaid(rec(s)))
  }
  const cr = created()
  const s = store(cr)
  await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_f_new', { sub: 'sub_syn_A' }))
  ok('never-paid record: activation of ANOTHER subscription → not adopted, unchanged, unpaid', same(rec(s), cr) && !isPaid(rec(s)))
}

// ── 7. already-paying customers: renewals, recovery, cancellation, halt unchanged ───────────
{
  const s = store(legacyPaid())
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_r1', { sub: 'sub_syn_L', at: T + 20 * DAY, start: T + 20 * DAY, end: T + 50 * DAY }), PAY) // CHANGED: + PAY (verified renewal)
  ok('legacy paid: renewal extends the period', rec(s).status === 'active' && rec(s).currentEnd === T + 50 * DAY && isPaid(rec(s), T + 40 * DAY) && !rec(s).firstPaymentPending && !rec(s).pausedGrantEvidence)
  await applyAndUpsert(s, evt('subscription.pending', 'evt_syn_r2', { sub: 'sub_syn_L', at: T + 50 * DAY }), PAY)
  ok('legacy paid: a failed renewal → past_due, paid through the grace window', rec(s).status === 'past_due' && isPaid(rec(s), T + 50 * DAY + 1))
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_r3', { sub: 'sub_syn_L', at: T + 52 * DAY, start: T + 50 * DAY, end: T + 80 * DAY }), PAY)
  ok('legacy paid: past_due recovery charge → active, extended', rec(s).status === 'active' && rec(s).currentEnd === T + 80 * DAY && isPaid(rec(s), T + 70 * DAY))
  await applyAndUpsert(s, evt('subscription.updated', 'evt_syn_r4', { sub: 'sub_syn_L', at: T + 53 * DAY, end: T + 80 * DAY, cae: true }), PAY)
  ok('legacy paid: scheduled cancellation (updated) sets the flag, stays paid', rec(s).cancelAtCycleEnd === true && rec(s).status === 'active' && isPaid(rec(s), T + 70 * DAY))
  await applyAndUpsert(s, evt('subscription.cancelled', 'evt_syn_r5', { sub: 'sub_syn_L', at: T + 54 * DAY, end: T + 80 * DAY }), PAY)
  ok('legacy paid: cancellation rides out the paid period, then free', rec(s).status === 'cancelled' && isPaid(rec(s), T + 79 * DAY) && !isPaid(rec(s), T + 80 * DAY))
  const h = store(legacyPaid())
  await applyAndUpsert(h, evt('subscription.halted', 'evt_syn_h1', { sub: 'sub_syn_L', at: T + 5 * DAY }))
  ok('legacy paid: halt keeps access only until the period end', rec(h).status === 'halted' && isPaid(rec(h), T + 19 * DAY) && !isPaid(rec(h), T + 20 * DAY))
  await applyAndUpsert(h, evt('subscription.charged', 'evt_syn_h2', { sub: 'sub_syn_L', at: T + 6 * DAY, start: T + 6 * DAY, end: T + 36 * DAY }), PAY) // CHANGED: + PAY
  ok('legacy paid: recovery from halt → active, extended (not a first grant)', rec(h).status === 'active' && rec(h).currentEnd === T + 36 * DAY && isPaid(rec(h), T + 30 * DAY))
  // reconcile on an already-paying customer
  const rs = store(legacyPaid())
  const w = rs.writes()
  const nd = await reconcileAccount(rs, async (id) => snap({ subscriptionId: id, currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY }), UID, NOW)
  ok('legacy paid: reconcile with no drift → no write', nd.changed === false && rs.writes() === w)
  await reconcileAccount(rs, async (id) => snap({ subscriptionId: id, currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }), UID, T + 21 * DAY, PAY) // CHANGED: + PAY
  ok('legacy paid: reconcile heals a missed renewal', rec(rs).currentEnd === T + 50 * DAY && rec(rs).status === 'active' && !rec(rs).firstPaymentPending)
  await reconcileAccount(rs, async (id) => snap({ subscriptionId: id, status: 'halted', currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }), UID, T + 22 * DAY)
  ok('legacy paid: reconcile follows a halt (paid until end)', rec(rs).status === 'halted' && isPaid(rec(rs), T + 49 * DAY) && !isPaid(rec(rs), T + 50 * DAY))
  // expired legacy record of the same subscription is not a never-paid record
  ok('earnedPaidAccess: a legacy paid record of the same subscription', earnedPaidAccess(legacyPaid(), 'sub_syn_L') && !earnedPaidAccess(legacyPaid(), 'sub_syn_A') && !earnedPaidAccess(created(), 'sub_syn_N') && !earnedPaidAccess(null, 'sub_syn_N'))
  ok('earnedPaidAccess: a held / free-tier / period-less record has not earned access', !earnedPaidAccess(legacyPaid({ firstPaymentPending: { subscriptionId: 'sub_syn_L', reason: 'x', attempts: 0, firstAt: T, lastAt: T } }), 'sub_syn_L')
    && !earnedPaidAccess(legacyPaid({ plan: 'free' }), 'sub_syn_L') && !earnedPaidAccess(legacyPaid({ currentEnd: null }), 'sub_syn_L'))
  const stale = created({ currentStart: T - 40 * DAY, currentEnd: T - 10 * DAY })
  ok('earnedPaidAccess: a created record carrying a (stale) period has NOT earned access', !earnedPaidAccess(stale, 'sub_syn_N'))
  const ss = store(stale)
  await applyAndUpsert(ss, evt('subscription.charged', 'evt_syn_stale'))
  ok('a created record with a stale period + charge → held, unpaid (a period is not earned access)', heldPaused(rec(ss)) && !isPaid(rec(ss)) && rec(ss).currentEnd == null)
  const vNoPeriod = created({ razorpaySubscriptionId: 'sub_syn_V', firstPaymentVerified: { subscriptionId: 'sub_syn_V', invoiceId: 'inv_v', paymentId: 'pay_v', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: T } })
  ok('earnedPaidAccess: a VERIFIED first payment of the subscription is earned even before any period', earnedPaidAccess(vNoPeriod, 'sub_syn_V'))
  const vs = store(vNoPeriod)
  await applyAndUpsert(vs, evt('subscription.activated', 'evt_syn_vnp', { sub: 'sub_syn_V' }))
  ok('verified first payment + activation → granted (verified by the first-payment release, never re-held)', rec(vs).status === 'active' && rec(vs).currentEnd === T + 31 * DAY && isPaid(rec(vs)) && !rec(vs).firstPaymentPending)
  ok('grantCapable: paid states or a period on a paid tier only', grantCapable(legacyPaid()) && grantCapable(created({ status: 'cancelled', currentEnd: T })) && !grantCapable(created()) && !grantCapable(legacyPaid({ plan: 'free' })))
}

// ── 8. verified (first-payment release) customers unchanged ─────────────────────────────────
{
  const v = legacyPaid({ razorpaySubscriptionId: 'sub_syn_V', firstPaymentVerified: { subscriptionId: 'sub_syn_V', invoiceId: 'inv_v', paymentId: 'pay_v', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: T - 10 * DAY } })
  const s = store(v)
  await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_v1', { sub: 'sub_syn_V', at: T + 20 * DAY, start: T + 20 * DAY, end: T + 50 * DAY }), PAY) // CHANGED: + PAY
  ok('verified customer: renewal applies (not a first grant)', rec(s).currentEnd === T + 50 * DAY && isPaid(rec(s), T + 40 * DAY) && !rec(s).firstPaymentPending)
  const intent = legacyPaid({ replacementIntent: { operationId: 'op_syn', state: 'awaiting_payment', razorpaySubscriptionId: 'sub_syn_R' } })
  const t = applyTransition(intent, evt('subscription.activated', 'evt_syn_ri', { sub: 'sub_syn_R' }))
  ok('replacement intent: the replacement is not adopted here (verified by the first-payment release)', t === intent && isPaid(t))
}

// ── 9. unpaused control: the pure state machine is unchanged with billing active ────────────
{
  const a = applyTransition(created(), evt('subscription.activated', 'evt_syn_u1'), { paused: false })
  ok('unpaused: a first activation is applied as before (status active, period, Pro)', a.status === 'active' && a.currentEnd === T + 31 * DAY && isPaid(a) && !a.firstPaymentPending && !a.pausedGrantEvidence)
  const f = applyTransition(legacyPaid(), evt('subscription.activated', 'evt_syn_u2', { sub: 'sub_syn_A' }), { paused: false })
  // CHANGED (upgrade remediation, 2026-12-22): even unpaused, another subscription never replaces an
  // earned subscription whose paid period still grants access (the record is kept unchanged).
  ok('unpaused: another subscription does NOT replace a paid subscription that still grants access', f.razorpaySubscriptionId === 'sub_syn_L' && f.currentStart === T - 10 * DAY && f.currentEnd === T + 20 * DAY && f.status === 'active')
  // CHANGED (upgrade remediation, 2026-12-22): the reconcile path holds the same rule unpaused — a
  // snapshot of another subscription never replaces an earned, still-granting record.
  const rf = reconcileSubscription(legacyPaid(), snap(), NOW, { paused: false })
  ok('unpaused: reconcile does NOT adopt another subscription over a paid, still-granting record', !rf.changed && rf.next.razorpaySubscriptionId === 'sub_syn_L' && rf.next.currentEnd === T + 20 * DAY)
  const managed = [
    ['verified', legacyPaid({ firstPaymentVerified: { subscriptionId: 'sub_syn_L', invoiceId: 'i', paymentId: 'p', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: T } })],
    ['intent', legacyPaid({ replacementIntent: { operationId: 'op', state: 'awaiting_payment', razorpaySubscriptionId: 'sub_syn_A' } })],
    ['paused hold', applyTransition(created(), evt('subscription.activated', 'evt_syn_mh'))],
  ]
  for (const [label, m] of managed) {
    const x = applyTransition(m, evt('subscription.activated', 'evt_syn_um_' + label.replace(' ', '_'), { sub: 'sub_syn_A', at: T + 9 * DAY }), { paused: false })
    ok(`unpaused: a MANAGED record (${label}) still never adopts another subscription`, x === m)
  }
  const r = reconcileSubscription(created(), snap(), NOW, { paused: false })
  ok('unpaused: reconcile heals created → active as before', r.changed && r.next.status === 'active' && isPaid(r.next))
}

// ── 10. handover contract: the exact record the first-payment release receives ──────────────
{
  const H = 1_750_000_000_000
  const c = pendingSubscription('user_syn_hand', { interval: 'monthly', razorpaySubscriptionId: 'sub_syn_hand', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, H)
  const e = parseRazorpayEvent({ entity: 'event', event: 'subscription.activated', created_at: S(H + DAY), payload: {
    subscription: { entity: { id: 'sub_syn_hand', plan_id: 'plan_syn_pro_m', status: 'active', current_start: S(H + DAY), current_end: S(H + 31 * DAY), notes: { uid: 'user_syn_hand' } } },
    payment: { entity: { id: 'pay_syn_hand', amount: 49900, currency: 'INR', status: 'captured' } },
    invoice: { entity: { id: 'inv_syn_hand' } } } }, 'evt_syn_hand')
  // Frozen copy of this record is the input of the first-payment release's handover test
  // (scripts/test-trustseal-billing-paused-handover.mjs on that branch). Keep the two identical.
  const HANDOVER = {"id":"user_syn_hand","accountId":"user_syn_hand","plan":"pro","interval":"monthly","status":"created","razorpayCustomerId":null,"razorpaySubscriptionId":"sub_syn_hand","razorpayPlanId":"plan_syn_pro_m","currentStart":null,"currentEnd":null,"cancelAtCycleEnd":false,"scheduledChange":null,"lastEventId":"evt_syn_hand","lastEventAt":1750086400000,"updatedAt":1750086400000,"firstPaymentPending":{"subscriptionId":"sub_syn_hand","reason":"paused_unverified","attempts":0,"firstAt":1750086400000,"lastAt":1750086400000,"lastCheckId":null},"pausedGrantEvidence":{"source":"webhook","accountId":"user_syn_hand","subscriptionId":"sub_syn_hand","eventId":"evt_syn_hand","eventType":"subscription.activated","razorpayStatus":"active","planId":"plan_syn_pro_m","paymentId":"pay_syn_hand","invoiceId":"inv_syn_hand","amount":49900,"currency":"INR","currentStart":1750086400000,"currentEnd":1752678400000,"at":1750086400000}}
  ok('handover: the paused record matches the frozen contract exactly', same(applyTransition(c, e), HANDOVER))
}

// ── 11. static: production callers keep the default (the pause constant), no override ──────
{
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
  const wh = read('app/api/trustseal/webhooks/razorpay/route.ts'), cron = read('app/api/cron/billing-reconcile/route.ts')
  // CHANGED (renewal payment verification): the production callers now pass the read-only period
  // verifier and still no pause override.
  ok('webhook route calls applyAndUpsert(store, event, { verifyPeriodPayment }) with no pause override', /applyAndUpsert\(store, event, \{ verifyPeriodPayment: verifyPeriodPaymentWithRazorpay \}\)/.test(wh) && !/paused/.test(wh))
  // CHANGED (PR #138 F3): the call gains the shared cron deadline; still no pause override
  ok('cron route calls reconcileDue without a pause override', /reconcileDue\(getStore\(\), fetchSubscriptionSnapshot, \{ limit: 200, verifyPeriodPayment: verifyPeriodPaymentWithRazorpay, deadlineAt: startedAt \+ CRON_ACCOUNTS_BUDGET_MS \}\)/.test(cron) && !/paused/.test(cron))
  const webhook = read('lib/billing/webhook.ts')
  ok('the state machine defaults to the pause constant on both paths', (webhook.match(/opts\.paused \?\? PAID_BILLING_PAUSED/g) || []).length === 2)
  const pause = read('lib/billing/pause.ts')
  ok('pause.ts: the code constant is true and not environment-controlled', /export const PAID_BILLING_PAUSED: boolean = true/.test(pause) && !/process\.env/.test(pause))
}

console.log(`\nTrustSeal billing Release 1 paused first-grant tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
