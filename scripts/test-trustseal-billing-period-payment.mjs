#!/usr/bin/env node
// scripts/test-trustseal-billing-period-payment.mjs  (2026-12-22, upgrade + renewal payment remediation)
//
// Owner policy under test (both TrustSeal releases, the SAME file on each branch):
//   • Business upgrades take effect only at the next billing-cycle boundary; the paid Pro period is kept.
//   • A Business plan id on a subscription / webhook is NOT evidence. A raise needs a recorded upgrade
//     intent, the same subscription, the account, a configured Business plan id, the exact INR catalog
//     price, a captured + unrefunded payment linked to that subscription's invoice for exactly the new
//     period, starting at the boundary. Never granted early from a snapshot.
//   • A renewal (extension of an earned period) needs the same provider evidence for its own period.
//     Without it the earned period is KEPT (never revoked), not extended, and an operator-visible
//     periodPending marker is recorded.
//
// Runs against whichever release this checkout is (Release 1: applyAndUpsert / reconcileAccount with
// BillingOpts; Phase 1: processSubscriptionEvent / reconcileAccount with ports), with equivalent
// scenarios and identical expectations. Synthetic ids only; no network (fetch is disabled), no secrets.
//
// Run: node --experimental-strip-types scripts/test-trustseal-billing-period-payment.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

globalThis.fetch = async () => { throw new Error('network disabled in test') }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href)
const PP = await imp('lib/billing/period-payment.ts')
const W = await imp('lib/billing/webhook.ts')
const WR = await imp('lib/billing/writer.ts')
const RC = await imp('lib/billing/reconcile.ts')
const M = await imp('lib/billing/model.ts')
const PL = await imp('lib/billing/plans.ts')
const PAUSE = await imp('lib/billing/pause.ts')
const PHASE1 = typeof WR.processSubscriptionEvent === 'function'
const RELEASE = PHASE1 ? 'Phase 1' : 'Release 1'

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ [${RELEASE}] ${l}`) } }
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))

const DAY = 86_400_000
const HOUR = 3_600_000
const T = 1_750_000_000_000
const NOW = T + 2 * DAY
const S = (ms) => Math.floor(ms / 1000)
const UID = 'user_syn_pp'
const SUB = 'sub_syn_pp'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_bus_m', RAZORPAY_PLAN_BUSINESS_YEARLY: 'plan_syn_bus_y' }
const PRICE = { plan_syn_pro_m: 49900, plan_syn_pro_y: 499000, plan_syn_bus_m: 199900, plan_syn_bus_y: 1999000 }
const tier = (r, at = NOW) => M.deriveEntitlement(r, at).plan

// ── stores (Release 1: plain document store; Phase 1: the atomic fake store of its test lib) ─────────
function plainStore() {
  const m = new Map(); const k = (c, id) => `${c}/${id}`
  return {
    name: 'fake', _set: (c, id, d) => m.set(k(c, id), clone(d)), _get: (c, id) => clone(m.get(k(c, id))),
    async get(c, id) { const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { m.set(k(c, id), clone(d)); return id },
    async create(c, id, d) { if (m.has(k(c, id))) return false; m.set(k(c, id), clone(d)); return true },
    async update(c, id, p) { m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...clone(p) }) },
    async delete(c, id) { m.delete(k(c, id)) },
    async query(c, opts = {}) {
      let rows = [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: clone(data) }))
      for (const f of opts.where || []) rows = rows.filter((r) => r.data[f.field] === f.value)
      return opts.limit ? rows.slice(0, opts.limit) : rows
    },
    async increment() { return 0 },
  }
}
const TL = PHASE1 ? await imp('scripts/lib/billing-test-store.mjs') : null
const newStore = (r) => {
  const s = PHASE1 ? TL.makeFakeStore() : plainStore()
  if (r) s._set(M.SUBSCRIPTIONS, UID, clone(r))
  return s
}
const rec = (s) => (PHASE1 ? clone(s._dump().get(`${M.SUBSCRIPTIONS}/${UID}`)) : s._get(M.SUBSCRIPTIONS, UID))

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────
const paying = (plan, planId, over = {}) => ({
  id: UID, accountId: UID, plan, interval: 'monthly', status: 'active', razorpayCustomerId: null,
  razorpaySubscriptionId: SUB, razorpayPlanId: planId, currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY,
  cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_pp0', lastEventAt: T - 10 * DAY, updatedAt: T - 10 * DAY, ...over,
})
const pro = (over = {}) => paying('pro', 'plan_syn_pro_m', over)
const biz = (over = {}) => paying('business', 'plan_syn_bus_m', over)
const intent = (over = {}) => ({ subscriptionId: SUB, accountId: UID, fromPlanId: 'plan_syn_pro_m', toTier: 'business', toInterval: 'monthly', toPlanId: 'plan_syn_bus_m', operationId: 'op_syn_up', createdAt: T, effectiveAt: T + 20 * DAY, ...over })
const proWithIntent = (over = {}) => pro({ upgradeIntent: intent(), ...over })
const created = () => ({ ...pro(), status: 'created', currentStart: null, currentEnd: null, lastEventId: null, lastEventAt: null })

const evt = (type, id, { planId = 'plan_syn_pro_m', sub = SUB, at = T + 20 * DAY + HOUR, start = T + 20 * DAY, end = T + 50 * DAY, amount, status = 'active' } = {}) => W.parseRazorpayEvent({
  entity: 'event', event: type, created_at: S(at),
  payload: {
    subscription: { entity: { id: sub, plan_id: planId, status, paid_count: 2, current_start: start == null ? undefined : S(start), current_end: end == null ? undefined : S(end), cancel_at_cycle_end: false, notes: { uid: UID } } },
    ...(type === 'subscription.charged' || type === 'subscription.activated'
      ? { payment: { entity: { id: 'pay_' + id, amount: amount ?? PRICE[planId] ?? 49900, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: 'inv_' + id } } } : {}),
  },
}, id)
const snapOf = (over = {}) => ({ subscriptionId: SUB, status: 'active', uid: UID, planId: 'plan_syn_pro_m', currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, cancelAtCycleEnd: false, operationId: null, paidCount: 2, ...over })
const snapFromEvent = (e) => snapOf({ subscriptionId: e.subscriptionId, planId: e.planId, currentStart: e.currentStart, currentEnd: e.currentEnd })

// Provider facts → the REAL decision (evaluatePeriodPayment), so each scenario states what Razorpay has.
// `invoice` / `payment` describe the invoice of the claimed period and its payment.
function provider({ invoice = {}, payment = {}, snapshot = {}, invoices } = {}) {
  const calls = []
  const verify = async (q) => {
    calls.push(q)
    // the provider's invoice of the period is the one the webhook referenced (when it referenced one)
    const inv = { id: q.invoiceId ?? 'inv_syn_p', status: 'paid', subscriptionId: q.subscriptionId, paymentId: q.paymentId ?? 'pay_syn_p', amountPaid: q.expectedAmountPaise, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd, ...invoice }
    const pay = payment === 'not_found' ? 'not_found' : { id: inv.paymentId, entity: 'payment', status: 'captured', captured: true, invoiceId: inv.id, amount: q.expectedAmountPaise, currency: 'INR', amountRefunded: 0, ...payment }
    const snap = { subscriptionId: q.subscriptionId, uid: q.uid, planId: q.razorpayPlanId, ...snapshot }
    return PP.evaluatePeriodPayment(q, snap, invoices ?? [inv], pay, NOW)
  }
  return { verify, calls }
}
const VERIFIED = () => provider()
const UNAVAILABLE = () => { const calls = []; return { calls, verify: async (q) => { calls.push(q); return { status: 'unavailable', reason: 'invoice_missing_for_period' } } } }
const THROWS = () => { const calls = []; return { calls, verify: async (q) => { calls.push(q); throw new Error('timeout (synthetic)') } } }
const FP_UNAVAILABLE = async () => ({ status: 'unavailable', reason: 'invoice_missing' })
const FAST = { sleep: async () => {}, random: () => 0.5 }
const RES = PHASE1 ? (id) => PL.planIdentityForRazorpayPlanId(id, ENV) : null

// ── release adapters: the production entry points, the same scenario on either release ───────────
let seq = 0
async function webhook(s, e, pv) {
  if (PHASE1) {
    const resolvePlan = PL.priceCheckedResolver ? PL.priceCheckedResolver(e, RES) : RES
    return WR.processSubscriptionEvent(s, e, 'digest_' + (++seq), { resolvePlan, confirm: async () => snapFromEvent(e), verifyFirstPayment: FP_UNAVAILABLE, verifyPeriodPayment: pv?.verify, now: () => e.createdAt, retry: FAST })
  }
  return WR.applyAndUpsert(s, e, { env: ENV, verifyPeriodPayment: pv?.verify, now: e.createdAt })
}
async function reconcile(s, snap, pv, now = NOW) {
  const fetcher = async () => clone(snap)
  if (PHASE1) return RC.reconcileAccount(s, fetcher, UID, now, RES, FAST, { verifyFirstPayment: FP_UNAVAILABLE, verifyPeriodPayment: pv?.verify })
  return RC.reconcileAccount(s, fetcher, UID, now, { env: ENV, verifyPeriodPayment: pv?.verify })
}

ok('pause: PAID_BILLING_PAUSED stays true', PAUSE.PAID_BILLING_PAUSED === true)

// ══ 1. valid upgrade at the next cycle boundary ═══════════════════════════════════════════════════
{
  const pv = VERIFIED()
  const s = newStore(proWithIntent())
  await webhook(s, evt('subscription.charged', 'evt_syn_up1', { planId: 'plan_syn_bus_m' }), pv)
  const d = rec(s)
  ok('upgrade: intent + boundary + verified Business payment → Business from the new period', d.plan === 'business' && d.razorpayPlanId === 'plan_syn_bus_m' && d.interval === 'monthly' && d.currentStart === T + 20 * DAY && d.currentEnd === T + 50 * DAY)
  ok('upgrade: verified with the Business catalog price for exactly that period', pv.calls.length === 1 && pv.calls[0].kind === 'upgrade' && pv.calls[0].tier === 'business' && pv.calls[0].expectedAmountPaise === 199900 && pv.calls[0].periodStart === T + 20 * DAY && pv.calls[0].periodEnd === T + 50 * DAY)
  ok('upgrade: evidence stored, intent consumed, no pending marker', d.lastPeriodVerified?.kind === 'upgrade' && d.lastPeriodVerified?.amount === 199900 && d.upgradeIntent == null && d.periodPending == null)
  ok('upgrade: the paid Pro period before the boundary was Pro (never early Business)', tier(proWithIntent(), T + 19 * DAY) === 'pro' && tier(d, T + 30 * DAY) === 'business')
}
{
  const pv = VERIFIED()
  const s = newStore(proWithIntent())
  await reconcile(s, snapOf({ planId: 'plan_syn_bus_m' }), pv)
  ok('upgrade via reconcile (missed webhook): the same verification applies → Business at the boundary', rec(s).plan === 'business' && rec(s).currentEnd === T + 50 * DAY && pv.calls.length === 1 && pv.calls[0].kind === 'upgrade')
}
{
  // intent recorded, but the Business id shows up MID-cycle (before the boundary): never early
  const pv = VERIFIED()
  const s = newStore(proWithIntent())
  await webhook(s, evt('subscription.updated', 'evt_syn_up_early', { planId: 'plan_syn_bus_m', at: T + 5 * DAY, start: T - 10 * DAY, end: T + 20 * DAY }), pv)
  const d = rec(s)
  ok('upgrade before the cycle boundary: stays Pro, Pro id + paid period unchanged, pro_only conflict, no provider call', d.plan === 'pro' && d.razorpayPlanId === 'plan_syn_pro_m' && d.currentEnd === T + 20 * DAY && d.planConflict?.mode === 'pro_only' && pv.calls.length === 0)
}
{
  // intent + boundary, provider evidence not available yet: Pro kept to its end, pending (never revoked)
  const pv = UNAVAILABLE()
  const s = newStore(proWithIntent())
  await webhook(s, evt('subscription.charged', 'evt_syn_up_na', { planId: 'plan_syn_bus_m' }), pv)
  const d = rec(s)
  ok('upgrade, evidence unavailable: Pro + paid Pro period kept, not Business, pending marker', d.plan === 'pro' && d.currentEnd === T + 20 * DAY && tier(d, T + 19 * DAY) === 'pro' && d.periodPending?.kind === 'upgrade' && d.periodPending?.state === 'pending' && pv.calls.length === 1)
}

// ══ 2. Business plan id WITHOUT an upgrade intent ═════════════════════════════════════════════════
for (const [label, run] of [
  ['webhook charge', (s, pv) => webhook(s, evt('subscription.charged', 'evt_syn_noint', { planId: 'plan_syn_bus_m' }), pv)],
  ['webhook updated', (s, pv) => webhook(s, evt('subscription.updated', 'evt_syn_noint_u', { planId: 'plan_syn_bus_m', at: T + 3 * DAY, start: T - 10 * DAY, end: T + 20 * DAY }), pv)],
  ['reconcile snapshot', (s, pv) => reconcile(s, snapOf({ planId: 'plan_syn_bus_m' }), pv)],
]) {
  const pv = VERIFIED()
  const s = newStore(pro())
  await run(s, pv)
  const d = rec(s)
  ok(`Business id, no intent (${label}): stays Pro, Pro id kept, period NOT extended, pro_only conflict, no provider call`, d.plan === 'pro' && d.razorpayPlanId === 'plan_syn_pro_m' && d.currentEnd === T + 20 * DAY && d.planConflict?.mode === 'pro_only' && d.planConflict?.seenTier === 'business' && pv.calls.length === 0 && tier(d, T + 40 * DAY) === 'free')
}

// ══ 3. Pro-priced payment on a Business id (intent + boundary) ═══════════════════════════════════
{
  const pv = provider({ invoice: { amountPaid: 49900 }, payment: { amount: 49900 } })
  const s = newStore(proWithIntent())
  await webhook(s, evt('subscription.charged', 'evt_syn_pro_price', { planId: 'plan_syn_bus_m', amount: 49900 }), pv)
  const d = rec(s)
  ok('Pro-priced payment with a Business id: stays Pro, period kept, mismatch (amount) recorded', d.plan === 'pro' && d.currentEnd === T + 20 * DAY && d.periodPending?.state === 'mismatch' && d.periodPending?.reason === 'amount')
}

// ══ 4. wrong amount / wrong currency / refunded / not captured / foreign invoice (renewal + upgrade) ═
const negative = [
  ['wrong invoice amount (₹1)', { invoice: { amountPaid: 100 } }, 'mismatch', 'amount'],
  ['wrong payment amount', { payment: { amount: 100 } }, 'mismatch', 'amount'],
  ['wrong currency (USD invoice)', { invoice: { currency: 'USD' } }, 'mismatch', 'currency'],
  ['wrong currency (USD payment)', { payment: { currency: 'USD' } }, 'mismatch', 'currency'],
  ['refunded payment (status)', { payment: { status: 'refunded' } }, 'mismatch', 'payment_failed_or_refunded'],
  ['partially refunded payment', { payment: { amountRefunded: 100 } }, 'mismatch', 'payment_refunded'],
  ['refund state unknown', { payment: { amountRefunded: null } }, 'pending', 'payment_refund_state_unknown'],
  ['payment only authorized', { payment: { status: 'authorized', captured: false } }, 'pending', 'payment_not_captured'],
  ['payment of another invoice', { payment: { invoiceId: 'inv_syn_other' } }, 'mismatch', 'payment_invoice_link'],
  ['invoice not paid yet', { invoice: { status: 'issued' } }, 'pending', 'invoice_not_paid'],
  // the webhook referenced this invoice, and it is for another period: a contradiction
  ['referenced invoice for another period', { invoice: { billingStart: T - 10 * DAY, billingEnd: T + 20 * DAY } }, 'mismatch', 'invoice_period'],
  ['payment not found', { payment: 'not_found' }, 'pending', 'payment_not_found'],
  ['snapshot of another account', { snapshot: { uid: 'user_syn_other' } }, 'mismatch', 'account'],
  ['snapshot on another plan', { snapshot: { planId: 'plan_syn_pro_y' } }, 'mismatch', 'plan'],
]
for (const [label, facts, state, reason] of negative) {
  for (const [kind, mk, planId] of [['renewal', biz, 'plan_syn_bus_m'], ['upgrade', proWithIntent, 'plan_syn_bus_m']]) {
    const pv = provider(facts)
    const before = mk()
    const s = newStore(before)
    await webhook(s, evt('subscription.charged', `evt_syn_neg_${kind}_${label.replace(/\W+/g, '_')}`, { planId }), pv)
    const d = rec(s)
    ok(`${kind}, ${label}: earned tier + period kept (not extended, not revoked), ${state} '${reason}'`, d.plan === before.plan && d.currentEnd === T + 20 * DAY && tier(d, T + 19 * DAY) === before.plan && d.periodPending?.state === state && d.periodPending?.reason === reason && d.periodPending?.kind === kind)
  }
}
{
  // a contradiction is sticky for its claim: the same claim is not re-asked; a NEW period is
  const pv = provider({ invoice: { amountPaid: 100 } })
  const s = newStore(biz())
  await webhook(s, evt('subscription.charged', 'evt_syn_sticky1', { planId: 'plan_syn_bus_m' }), pv)
  await reconcile(s, snapOf({ planId: 'plan_syn_bus_m' }), pv)
  ok('mismatch is sticky: the same claim is not verified again (one provider call), still kept', pv.calls.length === 1 && rec(s).periodPending?.state === 'mismatch' && rec(s).currentEnd === T + 20 * DAY)
}

// ══ 5. different subscription id ═════════════════════════════════════════════════════════════════
for (const type of ['subscription.activated', 'subscription.charged', 'subscription.updated']) {
  const pv = VERIFIED()
  const before = biz()
  const s = newStore(before)
  await webhook(s, evt(type, 'evt_syn_foreign_' + type.split('.')[1], { sub: 'sub_syn_other', planId: 'plan_syn_bus_m' }), pv)
  const d = rec(s)
  ok(`another subscription (${type}): never replaces the verified subscription; tier, id and period kept`, d.razorpaySubscriptionId === SUB && d.plan === 'business' && d.currentEnd === T + 20 * DAY && tier(d, T + 19 * DAY) === 'business' && pv.calls.length === 0)
}

// ══ 6. duplicate and out-of-order events ═════════════════════════════════════════════════════════
{
  const pv = VERIFIED()
  const s = newStore(biz())
  const e = evt('subscription.charged', 'evt_syn_dup', { planId: 'plan_syn_bus_m' })
  await webhook(s, e, pv)
  const after1 = rec(s)
  await webhook(s, e, pv)
  ok('duplicate delivery: applied once, verified once, record unchanged by the replay', after1.currentEnd === T + 50 * DAY && pv.calls.length === 1 && JSON.stringify(rec(s).lastPeriodVerified) === JSON.stringify(after1.lastPeriodVerified) && rec(s).currentEnd === T + 50 * DAY)
  await webhook(s, evt('subscription.charged', 'evt_syn_old', { planId: 'plan_syn_bus_m', at: T - 5 * DAY, start: T - 10 * DAY, end: T + 20 * DAY }), pv)
  ok('out-of-order older event: ignored, the newer verified period is kept', rec(s).currentEnd === T + 50 * DAY && rec(s).plan === 'business' && pv.calls.length === 1)
  await webhook(s, evt('subscription.charged', 'evt_syn_next', { planId: 'plan_syn_bus_m', at: T + 50 * DAY + HOUR, start: T + 50 * DAY, end: T + 80 * DAY }), pv)
  ok('the next renewal after it is verified for its own period and applied', rec(s).currentEnd === T + 80 * DAY && pv.calls.length === 2 && pv.calls[1].periodStart === T + 50 * DAY)
}

// ══ 7. failed webhook verification, then reconcile ═══════════════════════════════════════════════
{
  const s = newStore(pro())
  const bad = THROWS()
  await webhook(s, evt('subscription.charged', 'evt_syn_fail'), bad)
  const d1 = rec(s)
  ok('webhook verification throws: earned Pro period kept, pending (lookup_failed), never revoked', d1.currentEnd === T + 20 * DAY && d1.plan === 'pro' && tier(d1, T + 19 * DAY) === 'pro' && d1.periodPending?.state === 'pending' && d1.periodPending?.reason === 'lookup_failed' && d1.periodPending?.attempts === 1)
  const pv = VERIFIED()
  const o = await reconcile(s, snapOf(), pv)
  const d2 = rec(s)
  ok('then reconcile with verified evidence: healed, period extended, marker cleared', o.healed === true && d2.currentEnd === T + 50 * DAY && d2.periodPending == null && d2.lastPeriodVerified?.periodEnd === T + 50 * DAY && pv.calls.length === 1)
}
{
  // reconcile without any verifier (fail-closed): never an extension from a snapshot alone
  const s = newStore(pro())
  const o = await reconcile(s, snapOf(), undefined)
  ok('reconcile with NO verifier: snapshot alone never extends (not healed, earned period kept, flagged)', o.healed === false && rec(s).currentEnd === T + 20 * DAY && rec(s).periodPending?.reason === 'no_verifier')
}

// ══ 8. Business renewal and Pro renewal ══════════════════════════════════════════════════════════
for (const [label, mk, planId, price] of [['Business', biz, 'plan_syn_bus_m', 199900], ['Pro', pro, 'plan_syn_pro_m', 49900]]) {
  const pv = VERIFIED()
  const s = newStore(mk())
  await webhook(s, evt('subscription.charged', 'evt_syn_ren_' + label, { planId }), pv)
  ok(`${label} renewal (webhook), verified: tier kept, period extended, catalog price ${price}`, rec(s).plan === mk().plan && rec(s).currentEnd === T + 50 * DAY && tier(rec(s), T + 40 * DAY) === mk().plan && pv.calls[0]?.expectedAmountPaise === price && pv.calls[0]?.kind === 'renewal')
  const pv2 = VERIFIED()
  const s2 = newStore(mk())
  const o = await reconcile(s2, snapOf({ planId }), pv2)
  ok(`${label} renewal (reconcile), verified: healed, period extended`, o.healed === true && rec(s2).currentEnd === T + 50 * DAY && rec(s2).plan === mk().plan && pv2.calls.length === 1)
  const pv3 = UNAVAILABLE()
  const s3 = newStore(mk())
  await webhook(s3, evt('subscription.charged', 'evt_syn_ren_na_' + label, { planId }), pv3)
  ok(`${label} renewal, evidence unavailable: earned period kept to its end (paid until then, free after), pending`, rec(s3).currentEnd === T + 20 * DAY && tier(rec(s3), T + 19 * DAY) === mk().plan && tier(rec(s3), T + 40 * DAY) === 'free' && rec(s3).periodPending?.state === 'pending')
}

// ══ 9. unknown plan id ═══════════════════════════════════════════════════════════════════════════
for (const [label, mk] of [['Business', biz], ['Pro', pro]]) {
  const pv = VERIFIED()
  const s = newStore(mk())
  await webhook(s, evt('subscription.charged', 'evt_syn_unk_' + label, { planId: 'plan_syn_unknown', amount: 49900 }), pv)
  ok(`unknown plan id (${label}): tier, id and period kept, no extension, reduce_only conflict, no provider call`, rec(s).plan === mk().plan && rec(s).razorpayPlanId === mk().razorpayPlanId && rec(s).currentEnd === T + 20 * DAY && rec(s).planConflict?.mode === 'reduce_only' && pv.calls.length === 0)
}

// ══ 10. held first payment ═══════════════════════════════════════════════════════════════════════
{
  const pv = VERIFIED()
  const s = newStore(created())
  await webhook(s, evt('subscription.activated', 'evt_syn_first', { at: T + DAY, start: T + DAY, end: T + 31 * DAY }), pv)
  const d = rec(s)
  ok('held first payment: a never-paid record is not granted (no paid tier, no period), period verifier not consulted', tier(d, T + 2 * DAY) === 'free' && d.currentEnd == null && pv.calls.length === 0)
}

// ══ 11. gate unit checks ═════════════════════════════════════════════════════════════════════════
{
  const cur = biz(), next = { ...biz(), currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }
  const g0 = await PP.gatePeriodPayment(cur, next, { now: NOW, env: ENV })
  ok('gate: no verifier → pending (no_verifier), earned period kept', g0.outcome === 'pending' && g0.reason === 'no_verifier' && g0.next.currentEnd === T + 20 * DAY)
  const g1 = await PP.gatePeriodPayment(cur, next, { now: NOW, env: ENV, verify: async () => 'junk' })
  ok('gate: malformed provider result → pending (lookup_failed)', g1.outcome === 'pending' && g1.reason === 'lookup_failed')
  let calls = 0
  const exhausted = { ...cur, periodPending: { kind: 'renewal', subscriptionId: SUB, state: 'pending', reason: 'x', tier: 'business', interval: 'monthly', planId: 'plan_syn_bus_m', periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, eventId: null, invoiceId: null, paymentId: null, attempts: PP.PERIOD_MAX_ATTEMPTS, firstAt: T, lastAt: T } }
  const g2 = await PP.gatePeriodPayment(exhausted, { ...next, periodPending: exhausted.periodPending }, { now: NOW, env: ENV, verify: async () => { calls++; return { status: 'unavailable', reason: 'x' } } })
  ok('gate: retry budget exhausted → no provider call, outcome exhausted, period kept', calls === 0 && g2.outcome === 'exhausted' && g2.next.currentEnd === T + 20 * DAY)
  const g3 = await PP.gatePeriodPayment(cur, { ...next, currentEnd: T + 90 * DAY }, { now: NOW, env: ENV, verify: async () => { calls++; return { status: 'unavailable', reason: 'x' } } })
  ok('gate: an over-long period is refused before any provider call (period_too_long)', calls === 0 && g3.outcome === 'mismatch' && g3.reason === 'period_too_long')
  const g4 = await PP.gatePeriodPayment(cur, { ...next, currentStart: T - 10 * DAY }, { now: NOW, env: ENV, verify: async () => { calls++; return { status: 'unavailable', reason: 'x' } } })
  ok('gate: a period starting with the paid one (backdated / replayed) is refused (period_overlaps_paid_period)', calls === 0 && g4.reason === 'period_overlaps_paid_period')
  const g5 = await PP.gatePeriodPayment(cur, next, { now: NOW, env: {}, verify: async () => { calls++; return { status: 'unavailable', reason: 'x' } } })
  ok('gate: an unconfigured plan id is refused (plan_not_configured), no provider call', calls === 0 && g5.reason === 'plan_not_configured')
  const g6 = await PP.gatePeriodPayment(cur, { ...next, status: 'cancelled' }, { now: NOW, env: ENV })
  ok('gate: a lower status still applies while the extension is kept back', g6.next.status === 'cancelled' && g6.next.currentEnd === T + 20 * DAY)
  const pd = biz({ status: 'past_due' })
  const g7 = await PP.gatePeriodPayment(pd, { ...next, status: 'active' }, { now: NOW, env: ENV })
  ok('gate: an unverified recovery keeps past_due (status never raised without evidence)', g7.next.status === 'past_due')
  const wrong = await PP.gatePeriodPayment(cur, next, { now: NOW, env: ENV, verify: async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: 'i', paymentId: 'p', amount: 1, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } }) })
  ok('gate: "verified" evidence that does not match the claim is a mismatch', wrong.outcome === 'mismatch' && wrong.reason === 'evidence_does_not_match_claim' && wrong.next.currentEnd === T + 20 * DAY)
  ok('gate: no claim (status-only change) → not_needed', (await PP.gatePeriodPayment(cur, { ...cur, cancelAtCycleEnd: true }, { now: NOW, env: ENV })).outcome === 'not_needed')
}

// ══ 12. evaluatePeriodPayment unit checks ════════════════════════════════════════════════════════
{
  const q = { kind: 'renewal', subscriptionId: SUB, uid: UID, razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', expectedAmountPaise: 49900, periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, invoiceId: null, paymentId: null }
  const inv = { id: 'inv_1', status: 'paid', subscriptionId: SUB, paymentId: 'pay_1', amountPaid: 49900, currency: 'INR', billingStart: T + 20 * DAY, billingEnd: T + 50 * DAY }
  const pay = { id: 'pay_1', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_1', amount: 49900, currency: 'INR', amountRefunded: 0 }
  const snap = { subscriptionId: SUB, uid: UID, planId: 'plan_syn_pro_m' }
  const ev = (o = {}) => PP.evaluatePeriodPayment({ ...q, ...(o.q || {}) }, o.snap === undefined ? snap : o.snap, o.invoices === undefined ? [inv] : o.invoices, o.pay === undefined ? pay : o.pay, NOW)
  const good = ev()
  ok('evaluate: complete evidence → verified with the invoice, payment, price and period', good.status === 'verified' && good.evidence.invoiceId === 'inv_1' && good.evidence.paymentId === 'pay_1' && good.evidence.amount === 49900 && good.evidence.periodEnd === T + 50 * DAY)
  ok('evaluate: subscription unreadable → unavailable', ev({ snap: null }).status === 'unavailable')
  ok('evaluate: account unconfirmed → unavailable (never assumed)', ev({ snap: { ...snap, uid: null } }).reason === 'account_unconfirmed')
  ok('evaluate: invoice lookup failed / incomplete → unavailable', ev({ invoices: null }).reason === 'invoice_lookup_failed' && ev({ invoices: 'incomplete' }).reason === 'invoice_list_incomplete')
  ok('evaluate: an invoice of another subscription in the list → mismatch', ev({ invoices: [inv, { ...inv, id: 'inv_x', subscriptionId: 'sub_x' }] }).reason === 'invoice_subscription')
  ok('evaluate: two paid invoices for the same period → unavailable (ambiguous)', ev({ invoices: [inv, { ...inv, id: 'inv_2', paymentId: 'pay_2' }] }).reason === 'invoice_period_ambiguous')
  ok('evaluate: invoice without a billing period → unavailable', ev({ invoices: [{ ...inv, billingStart: null, billingEnd: null }] }).reason === 'invoice_period_missing')
  ok('evaluate: a referenced invoice must be the period\'s invoice', ev({ q: { invoiceId: 'inv_1' }, invoices: [{ ...inv, billingStart: T - 10 * DAY, billingEnd: T + 20 * DAY }] }).reason === 'invoice_period')
  ok('evaluate: a referenced payment must belong to the subscription', ev({ q: { paymentId: 'pay_other' } }).reason === 'payment_not_linked_to_subscription')
  ok('evaluate: cancelled invoice → mismatch (invoice_void)', ev({ invoices: [{ ...inv, status: 'cancelled' }] }).reason === 'invoice_void')
  ok('evaluate: payment lookup error → unavailable', ev({ pay: 'error' }).reason === 'payment_lookup_failed')
  ok('evaluate: failed payment → mismatch', ev({ pay: { ...pay, status: 'failed' } }).reason === 'payment_failed_or_refunded')
  ok('evaluate: within tolerance of the period boundaries still matches', ev({ invoices: [{ ...inv, billingStart: inv.billingStart + 60_000, billingEnd: inv.billingEnd - 60_000 }] }).status === 'verified')
}

// ══ 13. configured identity, intent and boundary rules ══════════════════════════════════════════
{
  ok('identity: exact configured ids only', JSON.stringify(PP.configuredPlanIdentity('plan_syn_bus_y', ENV)) === JSON.stringify({ tier: 'business', interval: 'yearly' }) && PP.configuredPlanIdentity('plan_syn_x', ENV) === null && PP.configuredPlanIdentity('plan_syn_pro_m', {}) === null)
  ok('identity: an id configured for two options is never guessed', PP.configuredPlanIdentity('plan_dup', { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_dup', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_dup' }) === null)
  ok('intent: must match subscription, account, Business tier and plan id', PP.upgradeIntentFor(proWithIntent(), SUB, 'plan_syn_bus_m') !== null
    && PP.upgradeIntentFor(proWithIntent(), 'sub_x', 'plan_syn_bus_m') === null && PP.upgradeIntentFor(proWithIntent(), SUB, 'plan_syn_bus_y') === null
    && PP.upgradeIntentFor(pro({ upgradeIntent: intent({ accountId: 'user_x' }) }), SUB, 'plan_syn_bus_m') === null && PP.upgradeIntentFor(pro(), SUB, 'plan_syn_bus_m') === null)
  const c = proWithIntent()
  ok('boundary: at (or within tolerance of) the stored period end and the intent\'s effective time', PP.atUpgradeBoundary(c, c.upgradeIntent, T + 20 * DAY) && PP.atUpgradeBoundary(c, c.upgradeIntent, T + 20 * DAY - 60_000) && !PP.atUpgradeBoundary(c, c.upgradeIntent, T + 19 * DAY) && !PP.atUpgradeBoundary(c, c.upgradeIntent, null))
  ok('boundary: a later effective time moves the boundary', !PP.atUpgradeBoundary(c, intent({ effectiveAt: T + 25 * DAY }), T + 20 * DAY))
  ok('catalog: the expected prices come from the verified catalog (PLAN_OPTIONS)', PL.planOption('monthly', 'business')?.amountPaise === 199900 && PL.planOption('monthly', 'pro')?.amountPaise === 49900 && PL.planOption('yearly', 'business')?.amountPaise === 1999000)
}

// ══ 13b. each claim rule on its own (direct periodClaim / evaluatePeriodPayment checks, so no rule is
// covered only by another layer — webhook plan-conflict rules, the pause, or a later check) ══════════
{
  const nxt = (base, o = {}) => ({ ...base, currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, ...o })
  const why = (cur, n) => { const c = PP.periodClaim(cur, n, { env: ENV, identify: RES ?? undefined }); return c ? (c.invalid ?? 'valid') : 'no_claim' }
  ok('claim: Business plan id on Pro without a recorded intent → upgrade_without_intent', why(pro(), nxt(pro(), { plan: 'business', razorpayPlanId: 'plan_syn_bus_m' })) === 'upgrade_without_intent')
  ok('claim: upgrade with an intent but before the cycle boundary → upgrade_before_cycle_boundary', why(proWithIntent(), nxt(proWithIntent(), { plan: 'business', razorpayPlanId: 'plan_syn_bus_m', currentStart: T + 10 * DAY, currentEnd: T + 40 * DAY })) === 'upgrade_before_cycle_boundary')
  ok('claim: upgrade with an intent at the boundary → valid claim', why(proWithIntent(), nxt(proWithIntent(), { plan: 'business', razorpayPlanId: 'plan_syn_bus_m' })) === 'valid')
  ok('claim: a tier change that is not a raise (Business → Pro) → tier_change_without_evidence', why(biz(), nxt(biz(), { plan: 'pro', razorpayPlanId: 'plan_syn_pro_m' })) === 'tier_change_without_evidence')
  ok('claim: a Pro renewal carrying a Business plan id → plan_tier_mismatch', why(pro(), nxt(pro(), { razorpayPlanId: 'plan_syn_bus_m' })) === 'plan_tier_mismatch')
  ok('claim: a renewal on another interval\'s plan id (no interval on the event) → interval_mismatch', why(pro(), nxt(pro(), { razorpayPlanId: 'plan_syn_pro_y', interval: null })) === 'interval_mismatch')
  ok('claim: a period starting at the stored start → period_overlaps_paid_period', why(pro(), nxt(pro(), { currentStart: T - 10 * DAY })) === 'period_overlaps_paid_period')
  ok('claim: a same-tier same-interval next-cycle renewal → valid claim', why(pro(), nxt(pro())) === 'valid')
  const q = { kind: 'renewal', subscriptionId: SUB, uid: UID, razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', expectedAmountPaise: 49900, periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, invoiceId: null, paymentId: null }
  const inv = { id: 'inv_1', status: 'paid', subscriptionId: SUB, paymentId: 'pay_1', amountPaid: 49900, currency: 'INR', billingStart: T + 20 * DAY, billingEnd: T + 50 * DAY }
  const pay = { id: 'pay_1', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_1', amount: 49900, currency: 'INR', amountRefunded: 0 }
  ok('evaluate: a snapshot of another subscription → mismatch subscription_id', PP.evaluatePeriodPayment(q, { subscriptionId: 'sub_syn_other', uid: UID, planId: 'plan_syn_pro_m' }, [inv], pay, NOW).reason === 'subscription_id')
  if (PHASE1) {
    // Phase 1 also exports applyAndUpsert (no production route calls it): it must apply the same gate.
    const e = evt('subscription.charged', 'evt_syn_aau')
    const s1 = newStore(pro()); await WR.applyAndUpsert(s1, e, RES, FAST, FP_UNAVAILABLE, UNAVAILABLE().verify)
    const r1 = rec(s1)
    ok('applyAndUpsert (Phase 1): an unverified renewal keeps the earned period and records it pending', r1.currentEnd === T + 20 * DAY && r1.periodPending?.kind === 'renewal')
    const s2 = newStore(pro()); await WR.applyAndUpsert(s2, e, RES, FAST, FP_UNAVAILABLE, VERIFIED().verify)
    ok('applyAndUpsert (Phase 1): a verified renewal extends the period', rec(s2).currentEnd === T + 50 * DAY && rec(s2).lastPeriodVerified?.kind === 'renewal')
  }
}

// ══ 14. parity between the releases ═════════════════════════════════════════════════════════════
{
  if (PHASE1) ok('parity: Phase 1 webhook boundary tolerance equals the shared PERIOD_TOLERANCE_MS', W.UPGRADE_BOUNDARY_TOLERANCE_MS === PP.PERIOD_TOLERANCE_MS)
  // The two release worktrees sit side by side; when the sibling checkout is present its shared module
  // must be byte-identical. (Skipped, and reported as skipped, when it is not present.)
  const SIBLINGS = ['../../trustseal-release1-2026-12-20/repo', '../../trustseal-completion-2026-12-19/repo'].map((p) => path.resolve(ROOT, p))
  const own = fs.readFileSync(path.join(ROOT, 'lib/billing/period-payment.ts'))
  const other = SIBLINGS.find((p) => path.resolve(p) !== path.resolve(ROOT) && fs.existsSync(path.join(p, 'lib/billing/period-payment.ts')))
  if (other) {
    const theirs = fs.readFileSync(path.join(other, 'lib/billing/period-payment.ts'))
    ok('parity: lib/billing/period-payment.ts is byte-identical on both release worktrees', createHash('sha256').update(own).digest('hex') === createHash('sha256').update(theirs).digest('hex'))
    const ownTest = fs.readFileSync(fileURLToPath(import.meta.url))
    const theirTest = path.join(other, 'scripts/test-trustseal-billing-period-payment.mjs')
    ok('parity: this suite is byte-identical on both release worktrees', fs.existsSync(theirTest) && Buffer.compare(ownTest, fs.readFileSync(theirTest)) === 0)
  } else {
    console.log('SKIPPED: sibling release worktree not present (byte-identity of period-payment.ts not checked)')
  }
  const route = fs.readFileSync(path.join(ROOT, 'app/api/trustseal/webhooks/razorpay/route.ts'), 'utf8')
  const cron = fs.readFileSync(path.join(ROOT, 'app/api/cron/billing-reconcile/route.ts'), 'utf8')
  ok('static: the webhook route passes the read-only period verifier', /verifyPeriodPayment: verifyPeriodPaymentWithRazorpay/.test(route))
  ok('static: the reconcile cron passes the read-only period verifier and reports aggregate counts', /verifyPeriodPayment: verifyPeriodPaymentWithRazorpay/.test(cron) && /periodVerification/.test(cron))
  const rzp = fs.readFileSync(path.join(ROOT, 'lib/billing/razorpay.ts'), 'utf8')
  const fn = rzp.slice(rzp.indexOf('export async function verifyPeriodPaymentWithRazorpay'))
  ok('static: the provider verifier only READS (no POST / PATCH / DELETE)', fn.length > 0 && !/method:\s*'(POST|PATCH|PUT|DELETE)'/.test(fn.split('\nexport ')[0]))
  const up = fs.readFileSync(path.join(ROOT, 'app/api/trustseal/billing/upgrade/route.ts'), 'utf8')
  ok('static: /upgrade stays disabled behind IN_PLACE_UPGRADE_ENABLED = false', /IN_PLACE_UPGRADE_ENABLED/.test(up) && /export const IN_PLACE_UPGRADE_ENABLED(?::\s*boolean)?\s*=\s*false/.test(fs.readFileSync(path.join(ROOT, 'lib/billing/pause.ts'), 'utf8')))
}

console.log(`\nTrustSeal billing period-payment (${RELEASE}) tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
