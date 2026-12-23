#!/usr/bin/env node
// TrustSeal Billing — Release 1 (rollback floor for PR #136): this release HONOURS the hold fields
// the first-payment / PAY-1 release writes (paymentHold, firstPaymentPending) in entitlement
// derivation, subscription reconciliation and the webhook state machine, so a rollback below that
// release can never grant paid access it refused. Verified and legacy paid customers are unchanged.
// Real modules; fake store; synthetic ids only; no network.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-hold-compat.mjs
import { applyTransition, reconcileSubscription, parseRazorpayEvent, heldTransition } from '../lib/billing/webhook.ts'
import { reconcileAccount, reconcileDue } from '../lib/billing/reconcile.ts'
import { applyAndUpsert } from '../lib/billing/writer.ts'
import { deriveEntitlement, billingHoldFor, managedByFirstPaymentRelease, SUBSCRIPTIONS } from '../lib/billing/model.ts'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PAID_BILLING_PAUSED } from '../lib/billing/pause.ts'
// CHANGED 2026-12-21: four pre-existing-behaviour checks below now run with paid billing explicitly
// UNPAUSED (their expectations are unchanged) and each gains its PAUSED counterpart (first grant held).
const UNPAUSED = { paused: false }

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
const T = 1_750_000_000_000 // ms
const NOW = T + 2 * DAY
const note = (sub) => ({ subscriptionId: sub, eventId: 'evt_syn_hold', amount: 100, currency: 'INR', at: T })
const pendingNote = (sub) => ({ subscriptionId: sub, reason: 'invoice_missing', attempts: 1, firstAt: T, lastAt: T, lastCheckId: 'fpc_syn' })
const evidence = (sub) => ({ subscriptionId: sub, invoiceId: 'inv_syn', paymentId: 'pay_syn', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: T })
const base = (over = {}) => ({
  id: 'user_syn', accountId: 'user_syn', plan: 'pro', interval: 'monthly', status: 'created',
  razorpayCustomerId: null, razorpaySubscriptionId: 'sub_syn_H', razorpayPlanId: 'plan_syn_pro_m',
  currentStart: null, currentEnd: null, cancelAtCycleEnd: false, scheduledChange: null,
  lastEventId: 'evt_syn_prev', lastEventAt: T - DAY, updatedAt: T - DAY, ...over,
})
// what the PR #136 release leaves behind: never-paid records it HELD or kept PENDING
const heldOwn = (over = {}) => base({ paymentHold: note('sub_syn_H'), lastPaymentReview: note('sub_syn_H'), ...over })
const pendingOwn = (over = {}) => base({ firstPaymentPending: pendingNote('sub_syn_H'), ...over })
// a verified paid customer whose REPLACEMENT checkout (sub_syn_NEW) was held / is pending
const paidOld = (over = {}) => base({ status: 'active', razorpaySubscriptionId: 'sub_syn_OLD', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, firstPaymentVerified: evidence('sub_syn_OLD'), ...over })
const legacyPaid = (over = {}) => base({ status: 'active', razorpaySubscriptionId: 'sub_syn_L', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, ...over })
const isPaid = (sub, now = NOW) => deriveEntitlement(sub, now).plan !== 'free'

const S = (sec) => Math.round(sec / 1000)
const evt = (event, eventId, { sub = 'sub_syn_H', uid = 'user_syn', at = T + DAY, start = T + DAY, end = T + 31 * DAY, cae = false } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: S(at),
  payload: { subscription: { entity: { id: sub, plan_id: 'plan_syn_pro_m', status: 'active', current_start: S(start), current_end: S(end), cancel_at_cycle_end: cae, notes: { uid } } } },
}, eventId)
// CHANGED (renewal payment verification, 2026-12-22): an extension of an earned paid period is now
// committed only with verified provider evidence. VERIFIED is a stub provider that confirms exactly the
// claimed period (same subscription, configured plan, exact INR catalog price, captured payment linked to
// that period's invoice). Scenarios that expect a renewal to apply pass it; without it (or with no
// configured plan ids) the earned period is kept and a periodPending marker is recorded instead.
const VERIFIED = async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: q.invoiceId ?? 'inv_stub', paymentId: q.paymentId ?? 'pay_stub', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } })
const snap = (over = {}) => ({ subscriptionId: 'sub_syn_H', status: 'active', uid: 'user_syn', planId: 'plan_syn_pro_m', currentStart: T + DAY, currentEnd: T + 31 * DAY, cancelAtCycleEnd: false, ...over })

ok('pause: PAID_BILLING_PAUSED stays true', PAID_BILLING_PAUSED === true)

// ═══════════ entitlement derivation ═══════════
{
  // records a pre-Release-1 rollback could already have written (held subscription, paid status + period)
  const heldActive = heldOwn({ status: 'active', currentStart: T, currentEnd: T + 30 * DAY })
  const pendingActive = pendingOwn({ status: 'active', currentStart: T, currentEnd: T + 30 * DAY })
  ok('entitlement: a HELD stored subscription grants nothing, even active with a period', !isPaid(heldActive) && deriveEntitlement(heldActive, NOW).status === 'active')
  ok('entitlement: a first-payment-PENDING stored subscription grants nothing, even active with a period', !isPaid(pendingActive))
  ok('entitlement: held past_due / cancelled / halted in-period grant nothing', ['past_due', 'cancelled', 'halted'].every((s) => !isPaid(heldOwn({ status: s, currentEnd: T + 30 * DAY })) && !isPaid(pendingOwn({ status: s, currentEnd: T + 30 * DAY }))))
  ok('entitlement: a hold naming ANOTHER subscription (held replacement) leaves the stored paid period', isPaid(paidOld({ paymentHold: note('sub_syn_NEW') })) && isPaid(paidOld({ firstPaymentPending: pendingNote('sub_syn_NEW') })))
  ok('entitlement: a verified paid customer is paid (in period and in grace)', isPaid(paidOld()) && isPaid(paidOld(), T + 20 * DAY + 1) && deriveEntitlement(paidOld(), NOW).plan === 'pro')
  ok('entitlement: a legacy paid customer WITHOUT verification fields is still paid', isPaid(legacyPaid()))
  ok('entitlement: cleared hold fields (null) do not hold', isPaid(paidOld({ paymentHold: null, firstPaymentPending: null })))
  ok('entitlement: a scheduled cancellation still rides out its paid period only', isPaid(paidOld({ status: 'cancelled', cancelAtCycleEnd: true })) && !isPaid(paidOld({ status: 'cancelled' }), T + 20 * DAY))
  ok('billingHoldFor: names the kind of hold, null otherwise', billingHoldFor(heldOwn(), 'sub_syn_H') === 'payment_hold' && billingHoldFor(pendingOwn(), 'sub_syn_H') === 'first_payment_pending'
    && billingHoldFor(heldOwn(), 'sub_syn_X') === null && billingHoldFor(null, 'sub_syn_H') === null && billingHoldFor(heldOwn(), null) === null)
}

// ═══════════ subscription reconciliation (pure + service) ═══════════
{
  for (const [label, rec] of [['held', heldOwn()], ['pending', pendingOwn()]]) {
    const r = reconcileSubscription(rec, snap(), NOW)
    ok(`reconcile: an ACTIVE snapshot does not heal a ${label} subscription (no change)`, r.changed === false && same(r.next, rec))
    const pd = reconcileSubscription(rec, snap({ status: 'pending' }), NOW)
    ok(`reconcile: a past_due snapshot does not heal a ${label} subscription either`, pd.changed === false)
    const c = reconcileSubscription(rec, snap({ status: 'cancelled', currentEnd: T + 40 * DAY }), NOW)
    ok(`reconcile: a cancelled snapshot records the status only — no period, hold kept (${label})`, c.changed === true && c.next.status === 'cancelled' && c.next.currentEnd === null && c.next.currentStart === null
      && same(c.next.paymentHold, rec.paymentHold) && same(c.next.firstPaymentPending, rec.firstPaymentPending) && !isPaid(c.next))
  }
  // a held REPLACEMENT is never adopted by a snapshot of it
  const rp = paidOld({ paymentHold: note('sub_syn_NEW') })
  const ra = reconcileSubscription(rp, snap({ subscriptionId: 'sub_syn_NEW' }), NOW)
  ok('reconcile: a snapshot of a held replacement is not adopted (stored subscription and period kept)', ra.changed === false && ra.next.razorpaySubscriptionId === 'sub_syn_OLD' && ra.next.currentEnd === T + 20 * DAY)
  // verified / legacy paid customers heal exactly as before
  const vp = reconcileSubscription(paidOld({ paymentHold: note('sub_syn_NEW') }), snap({ subscriptionId: 'sub_syn_OLD', status: 'halted', currentEnd: T + 20 * DAY, currentStart: T - 10 * DAY }), NOW)
  ok('reconcile: a verified paid customer still heals (halted) and keeps its held-replacement note', vp.changed === true && vp.next.status === 'halted' && same(vp.next.paymentHold, note('sub_syn_NEW')) && same(vp.next.firstPaymentVerified, evidence('sub_syn_OLD')))
  const rn = reconcileSubscription(legacyPaid(), snap({ subscriptionId: 'sub_syn_L', currentEnd: T + 50 * DAY, currentStart: T + 20 * DAY }), NOW)
  ok('reconcile: a legacy paid customer renews its period as before', rn.changed === true && rn.next.status === 'active' && rn.next.currentEnd === T + 50 * DAY)
  const fresh = reconcileSubscription(base(), snap(), NOW, UNPAUSED)
  ok('reconcile: an UNHELD created record heals to active as before (pre-existing behaviour unchanged)', fresh.changed === true && fresh.next.status === 'active' && isPaid(fresh.next))
  const freshP = reconcileSubscription(base(), snap(), NOW)
  ok('reconcile (PAUSED): an unheld created record is NOT healed to paid — held paused_unverified', freshP.changed === true && freshP.next.status === 'created' && freshP.next.currentEnd == null && !isPaid(freshP.next) && freshP.next.firstPaymentPending?.reason === 'paused_unverified')

  // the service (store + fetcher)
  const s = fakeStore()
  s._set(SUBSCRIPTIONS, 'user_h', heldOwn({ id: 'user_h', accountId: 'user_h', razorpaySubscriptionId: 'sub_syn_h', paymentHold: note('sub_syn_h') }))
  s._set(SUBSCRIPTIONS, 'user_p', pendingOwn({ id: 'user_p', accountId: 'user_p', razorpaySubscriptionId: 'sub_syn_p', firstPaymentPending: pendingNote('sub_syn_p') }))
  s._set(SUBSCRIPTIONS, 'user_v', paidOld({ id: 'user_v', accountId: 'user_v', razorpaySubscriptionId: 'sub_syn_v', firstPaymentVerified: evidence('sub_syn_v') }))
  const before = { h: s._get(SUBSCRIPTIONS, 'user_h'), p: s._get(SUBSCRIPTIONS, 'user_p') }
  const fetcher = async (id) => snap({ subscriptionId: id, uid: id.replace('sub_syn_', 'user_'), currentStart: T + DAY, currentEnd: T + 31 * DAY })
  // CHANGED (renewal payment verification): + the Pro monthly plan id and the stub provider, so the
  // verified customer's extension is verified; the held / pending records are unaffected by both.
  const sweep = await reconcileDue(s, fetcher, { now: NOW, env: { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m' }, verifyPeriodPayment: VERIFIED })
  ok('reconcileDue: held and pending accounts are visited but NOT healed', sweep.outcomes.some((o) => o.uid === 'user_h' && !o.healed) && sweep.outcomes.some((o) => o.uid === 'user_p' && !o.healed))
  ok('reconcileDue: held and pending records are byte-for-byte unchanged and grant nothing', same(s._get(SUBSCRIPTIONS, 'user_h'), before.h) && same(s._get(SUBSCRIPTIONS, 'user_p'), before.p)
    && !isPaid(s._get(SUBSCRIPTIONS, 'user_h')) && !isPaid(s._get(SUBSCRIPTIONS, 'user_p')))
  ok('reconcileDue: the verified paid customer is reconciled to its snapshot period as before', s._get(SUBSCRIPTIONS, 'user_v').currentEnd === T + 31 * DAY && isPaid(s._get(SUBSCRIPTIONS, 'user_v')))
  const one = await reconcileAccount(s, fetcher, 'user_h', NOW)
  ok('reconcileAccount: a held account reports no heal', one.healed === false && one.changed === false)
}

// ═══════════ webhook state machine (activated / charged / others) ═══════════
{
  for (const [label, rec] of [['held', heldOwn()], ['pending', pendingOwn()]]) {
    for (const type of ['subscription.activated', 'subscription.charged', 'subscription.pending', 'subscription.updated']) {
      const next = applyTransition(rec, evt(type, `evt_syn_${label}_${type}`))
      ok(`webhook: ${type} does not grant a ${label} subscription (record unchanged)`, next === rec && !isPaid(next))
    }
    const c = applyTransition(rec, evt('subscription.cancelled', `evt_syn_${label}_c`, { end: T + 40 * DAY }))
    ok(`webhook: cancelled records the status only — no period, hold kept (${label})`, c.status === 'cancelled' && c.currentEnd === null && c.lastEventId === `evt_syn_${label}_c`
      && same(c.paymentHold, rec.paymentHold) && same(c.firstPaymentPending, rec.firstPaymentPending) && !isPaid(c))
    const h = applyTransition(rec, evt('subscription.halted', `evt_syn_${label}_h`))
    ok(`webhook: halted records the status only (${label})`, h.status === 'halted' && h.currentEnd === null && !isPaid(h))
  }
  // a held / pending REPLACEMENT is never adopted by its webhooks
  for (const [label, rec] of [['held', paidOld({ paymentHold: note('sub_syn_NEW') })], ['pending', paidOld({ firstPaymentPending: pendingNote('sub_syn_NEW') })]]) {
    for (const type of ['subscription.activated', 'subscription.charged', 'subscription.cancelled', 'subscription.updated']) {
      const next = applyTransition(rec, evt(type, `evt_syn_r_${label}_${type}`, { sub: 'sub_syn_NEW' }))
      ok(`webhook: ${type} of a ${label} replacement is not adopted (stored subscription + paid period kept)`, next === rec && next.razorpaySubscriptionId === 'sub_syn_OLD' && isPaid(next))
    }
  }
  // verified and legacy paid customers: unchanged behaviour
  const rec = paidOld({ paymentHold: note('sub_syn_NEW') })
  const ch = applyTransition(rec, evt('subscription.charged', 'evt_syn_v_ch', { sub: 'sub_syn_OLD', start: T + 20 * DAY, end: T + 50 * DAY, at: T + 20 * DAY }))
  ok('webhook: a verified paid customer\'s renewal (charged) extends its period as before', ch.status === 'active' && ch.currentEnd === T + 50 * DAY && isPaid(ch, T + 40 * DAY))
  ok('webhook: the renewal keeps the evidence and the held-replacement note', same(ch.firstPaymentVerified, evidence('sub_syn_OLD')) && same(ch.paymentHold, note('sub_syn_NEW')))
  const cn = applyTransition(paidOld(), evt('subscription.cancelled', 'evt_syn_v_c', { sub: 'sub_syn_OLD', end: T + 20 * DAY }))
  ok('webhook: a verified paid customer\'s cancellation keeps the paid period (ride-out) as before', cn.status === 'cancelled' && cn.cancelAtCycleEnd === true && isPaid(cn) && !isPaid(cn, T + 20 * DAY))
  const la = applyTransition(legacyPaid(), evt('subscription.charged', 'evt_syn_l', { sub: 'sub_syn_L', start: T + 20 * DAY, end: T + 50 * DAY, at: T + 20 * DAY }))
  ok('webhook: a legacy paid customer renews as before', la.status === 'active' && la.currentEnd === T + 50 * DAY)
  const act = applyTransition(base(), evt('subscription.activated', 'evt_syn_fresh'), UNPAUSED)
  ok('webhook: an UNHELD record is activated as before (pre-existing behaviour unchanged)', act.status === 'active' && isPaid(act))
  const actP = applyTransition(base(), evt('subscription.activated', 'evt_syn_fresh'))
  ok('webhook (PAUSED): an unheld record is NOT activated — held paused_unverified', actP.status === 'created' && actP.currentEnd == null && !isPaid(actP) && actP.firstPaymentPending?.reason === 'paused_unverified')
  const replay = applyTransition(heldOwn({ lastEventId: 'evt_syn_same' }), evt('subscription.cancelled', 'evt_syn_same'))
  ok('webhook: an idempotent replay is still a no-op for a held record', replay.status === 'created')
  ok('heldTransition: pure rules', heldTransition(heldOwn(), 'sub_syn_X', 'cancelled') === null && heldTransition(heldOwn(), 'sub_syn_H', 'active') === null
    && heldTransition(heldOwn(), 'sub_syn_H', 'past_due') === null && heldTransition(heldOwn(), 'sub_syn_H', null) === null && heldTransition(heldOwn(), 'sub_syn_H', 'created') === null
    && heldTransition(heldOwn(), 'sub_syn_H', 'expired')?.status === 'expired')

  // through the writer (what the webhook route calls)
  const s = fakeStore()
  s._set(SUBSCRIPTIONS, 'user_syn', heldOwn())
  const w0 = s.writes()
  const r1 = await applyAndUpsert(s, evt('subscription.charged', 'evt_syn_w1'))
  const r2 = await applyAndUpsert(s, evt('subscription.activated', 'evt_syn_w2'))
  ok('writer: charged / activated for a held subscription are not applied and write nothing', r1.applied === false && r2.applied === false && s.writes() === w0 && same(s._get(SUBSCRIPTIONS, 'user_syn'), heldOwn()))
  const s2 = fakeStore()
  s2._set(SUBSCRIPTIONS, 'user_syn', paidOld({ firstPaymentPending: pendingNote('sub_syn_NEW') }))
  const r3 = await applyAndUpsert(s2, evt('subscription.activated', 'evt_syn_w3', { sub: 'sub_syn_NEW' }))
  ok('writer: activation of a pending replacement is not adopted', r3.applied === false && s2._get(SUBSCRIPTIONS, 'user_syn').razorpaySubscriptionId === 'sub_syn_OLD')
}

// ═══════════ managed records: no adoption of another subscription (replacement / superseded) ═══════════
{
  const managed = [
    ['verified evidence', paidOld()],
    ['replacement intent', legacyPaid({ replacementIntent: { operationId: 'op_syn', razorpaySubscriptionId: 'sub_syn_NEW', state: 'awaiting_payment' } })],
    ['superseded list', legacyPaid({ supersededSubscriptions: [{ subscriptionId: 'sub_syn_RETIRED' }] })],
    ['ledger marker', legacyPaid({ lastLedgerEventId: 'evt_syn_ledger' })],
    ['review note', legacyPaid({ lastPaymentReview: note('sub_syn_X') })],
  ]
  for (const [label, rec] of managed) {
    ok(`managed: recognised (${label})`, managedByFirstPaymentRelease(rec) === true)
    for (const [type, sub] of [['subscription.activated', 'sub_syn_NEW'], ['subscription.charged', 'sub_syn_NEW'], ['subscription.charged', 'sub_syn_RETIRED'], ['subscription.cancelled', 'sub_syn_RETIRED'], ['subscription.updated', 'sub_syn_NEW']]) {
      const next = applyTransition(rec, evt(type, `evt_syn_m_${label}_${type}_${sub}`, { sub }))
      ok(`managed (${label}): ${type} of another subscription ${sub} is not adopted; stored subscription and paid period kept`, next === rec && next.razorpaySubscriptionId === rec.razorpaySubscriptionId && isPaid(next))
    }
  }
  const own = applyTransition(paidOld(), evt('subscription.charged', 'evt_syn_m_own', { sub: 'sub_syn_OLD', start: T + 20 * DAY, end: T + 50 * DAY, at: T + 20 * DAY }))
  ok('managed: a renewal of the STORED subscription still applies', own.currentEnd === T + 50 * DAY && own.status === 'active')
  ok('managed: plain legacy / pending records are not managed', !managedByFirstPaymentRelease(legacyPaid()) && !managedByFirstPaymentRelease(base()) && !managedByFirstPaymentRelease(null)
    && !managedByFirstPaymentRelease(legacyPaid({ paymentHold: null, firstPaymentVerified: null, supersededSubscriptions: [] })))
  const adopt = applyTransition(legacyPaid(), evt('subscription.activated', 'evt_syn_legacy_new', { sub: 'sub_syn_L2' }), UNPAUSED)
  // CHANGED (upgrade remediation, 2026-12-22): another subscription no longer replaces an earned one
  // whose paid period still grants access, even unpaused (the record is returned unchanged).
  ok('legacy (unmanaged): an event of another subscription does NOT replace a paid subscription still granting access', adopt.razorpaySubscriptionId === 'sub_syn_L' && adopt.currentEnd === T + 20 * DAY && isPaid(adopt))
  const lp = legacyPaid()
  const adoptP = applyTransition(lp, evt('subscription.activated', 'evt_syn_legacy_new', { sub: 'sub_syn_L2' }))
  ok('legacy (unmanaged, PAUSED): an event of another subscription is NOT adopted; the record is unchanged', adoptP === lp)
}

// ═══════════ event ordering and missing evidence ═══════════
{
  const held = heldOwn({ lastEventAt: T + 5 * DAY })
  ok('ordering: an OLDER event on a held record is ignored', applyTransition(held, evt('subscription.cancelled', 'evt_syn_old_h', { at: T + DAY })) === held)
  const paid = paidOld({ lastEventAt: T + 5 * DAY })
  ok('ordering: an OLDER pending event cannot downgrade a verified paid customer', applyTransition(paid, evt('subscription.pending', 'evt_syn_old_p', { sub: 'sub_syn_OLD', at: T + DAY })) === paid)
  const noEnd = parseRazorpayEvent({ entity: 'event', event: 'subscription.activated', created_at: S(T + DAY), payload: { subscription: { entity: { id: 'sub_syn_H', plan_id: 'plan_syn_pro_m', status: 'active', notes: { uid: 'user_syn' } } } } }, 'evt_syn_noend')
  const a = applyTransition(base(), noEnd, UNPAUSED)
  ok('evidence: an activation WITHOUT a period grants nothing (fail-closed)', a.status === 'active' && a.currentEnd == null && !isPaid(a))
  const aP = applyTransition(base(), noEnd)
  ok('evidence (PAUSED): an activation WITHOUT a period is held, grants nothing', aP.status === 'created' && aP.currentEnd == null && !isPaid(aP) && aP.firstPaymentPending?.reason === 'paused_unverified')
  const r = reconcileSubscription(base(), snap({ currentEnd: null, currentStart: null }), NOW)
  ok('evidence: a snapshot WITHOUT a period grants nothing', !isPaid(r.next))
  const u = reconcileSubscription(paidOld(), snap({ subscriptionId: 'sub_syn_OLD', status: 'weird_status' }), NOW)
  ok('evidence: an unknown provider status changes nothing', u.changed === false && isPaid(u.next))
  ok('evidence: no record → free', !isPaid(null) && !isPaid(undefined))
}

// ═══════════ static: the whole-record overwrite is reachable only behind the pause gate ═══════════
{
  const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (['node_modules', '.next', '.git'].includes(e.name) ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)])
  const src = ['app', 'lib', 'components', 'middleware.ts'].flatMap((p) => { const a = path.join(ROOT, p); return fs.existsSync(a) ? (fs.statSync(a).isDirectory() ? walk(a) : [a]) : [] })
    .filter((f) => /\.(ts|tsx|js|mjs)$/.test(f)).map((f) => [path.relative(ROOT, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')])
  const users = src.filter(([, t]) => /\bcreatePendingSubscription\b/.test(t)).map(([f]) => f).sort()
  ok(`overwrite: createPendingSubscription is referenced only by the writer and the subscribe route (got ${users.join(', ')})`, JSON.stringify(users) === JSON.stringify(['app/api/trustseal/billing/subscribe/route.ts', 'lib/billing/writer.ts']))
  const pend = src.filter(([, t]) => /\bpendingSubscription\s*\(/.test(t)).map(([f]) => f).sort()
  ok(`overwrite: pendingSubscription() is called only by the writer (and defined in webhook.ts) (got ${pend.join(', ')})`, JSON.stringify(pend) === JSON.stringify(['lib/billing/webhook.ts', 'lib/billing/writer.ts']))
  const route = src.find(([f]) => f === 'app/api/trustseal/billing/subscribe/route.ts')[1]
  const body = route.slice(route.indexOf('export async function POST'))
  const gate = body.indexOf('if (PAID_BILLING_PAUSED)')
  const first = Math.min(...['getStore(', 'getEntitlement(', 'createSubscription(', 'createPendingSubscription(', 'req.json('].map((k) => { const i = body.indexOf(k); return i < 0 ? Infinity : i }))
  ok('overwrite: in the subscribe route the pause gate precedes every store, Razorpay and body access', gate > 0 && gate < first && /\bPAID_BILLING_PAUSED\b/.test(route))
  const pause = fs.readFileSync(path.join(ROOT, 'lib/billing/pause.ts'), 'utf8')
  ok('overwrite: the pause is a code constant set to true (not an environment variable)', /export const PAID_BILLING_PAUSED: boolean = true\b/.test(pause) && !/process\.env/.test(pause))
}

console.log(`\nBilling Release 1 hold-compat tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
