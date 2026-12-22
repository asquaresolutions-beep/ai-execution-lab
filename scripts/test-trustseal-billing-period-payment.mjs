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
//   • (2026-12-22) A renewal on the record's own plan is priced by that plan's contract (Razorpay plan
//     entity; else an amount Razorpay verified before for it), so grandfathered prices renew; a new or
//     different plan only at the current catalog. Plan / interval / period changes without a new paid
//     period never apply to an earned record. Invoices are read in bounded count/skip pages.
//     /upgrade only records a cycle-end intent and schedules the change (it stays switched off).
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
// `plan`: Razorpay's plan entity facts. CHANGED 2026-12-22 (B1): undefined = Razorpay serves the plan
// entity of a synthetic configured plan id at its PRICE (as the real Razorpay always has the plan);
// `plan: null`, or a plan id with no PRICE (legacy ids), = not readable → only a recorded amount prices
// a contract. (Before: undefined = not readable → the catalog fallback, which B1 removes.)
const planEntityOf = (q) => PRICE[q.razorpayPlanId] == null ? undefined
  : { amount: PRICE[q.razorpayPlanId], currency: 'INR', period: /_y$/.test(q.razorpayPlanId) ? 'yearly' : 'monthly', intervalCount: 1 }
function provider({ invoice = {}, payment = {}, snapshot = {}, invoices, plan } = {}) {
  const calls = []
  const verify = async (q) => {
    calls.push(q)
    const facts = plan === undefined ? planEntityOf(q) : plan ?? undefined
    // the provider's invoice of the period is the one the webhook referenced (when it referenced one)
    const price = facts?.amount ?? q.expectedAmountPaise
    const inv = { id: q.invoiceId ?? 'inv_syn_p', status: 'paid', subscriptionId: q.subscriptionId, paymentId: q.paymentId ?? 'pay_syn_p', amountPaid: price, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd, ...invoice }
    const pay = payment === 'not_found' ? 'not_found' : { id: inv.paymentId, entity: 'payment', status: 'captured', captured: true, invoiceId: inv.id, amount: price, currency: 'INR', amountRefunded: 0, ...payment }
    const snap = { subscriptionId: q.subscriptionId, uid: q.uid, planId: q.razorpayPlanId, ...snapshot }
    const planFacts = facts ? { id: q.razorpayPlanId, ...facts } : undefined
    return PP.evaluatePeriodPayment(q, snap, invoices ?? [inv], pay, NOW, planFacts)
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
  // CHANGED 2026-12-22 (grandfathered renewals): an unconfigured plan id is refused when it is NOT the plan the
  // record holds (a new / different plan never takes the contract path); the record's own plan id is a contract claim.
  const g5 = await PP.gatePeriodPayment(cur, { ...next, razorpayPlanId: 'plan_syn_unknown' }, { now: NOW, env: ENV, verify: async () => { calls++; return { status: 'unavailable', reason: 'x' } } })
  ok('gate: an unconfigured plan id other than the stored one is refused (plan_not_configured), no provider call', calls === 0 && g5.reason === 'plan_not_configured')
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
  // CHANGED 2026-12-22 (B1): these invoice / payment rules now get Razorpay's plan entity (at the same
  // price), because the catalog price alone no longer prices any claim; every assertion is unchanged.
  const planOfQ = { id: 'plan_syn_pro_m', amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1 }
  const ev = (o = {}) => PP.evaluatePeriodPayment({ ...q, ...(o.q || {}) }, o.snap === undefined ? snap : o.snap, o.invoices === undefined ? [inv] : o.invoices, o.pay === undefined ? pay : o.pay, NOW, o.plan === undefined ? planOfQ : o.plan)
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

// ══ 15. renewal pricing: contracted (grandfathered) vs current catalog — never the catalog alone ═══════
// The contract is the subscription's OWN plan as Razorpay defines it (plan entity: amount, INR,
// interval); a verified earlier amount of the same subscription + plan is the fallback; a new or
// different plan id is priced only at the current catalog (and must be configured).
const LEG_M = 'plan_syn_pro_m_2024', LEG_Y = 'plan_syn_pro_y_2024'
const YEAR_END = T + 385 * DAY
const legacyM = (over = {}) => paying('pro', LEG_M, over)
const legacyY = (over = {}) => paying('pro', LEG_Y, { interval: 'yearly', currentStart: T - 345 * DAY, currentEnd: T + 20 * DAY, ...over })
const proY = (over = {}) => paying('pro', 'plan_syn_pro_y', { interval: 'yearly', currentStart: T - 345 * DAY, currentEnd: T + 20 * DAY, ...over })
const planFacts = (amount, o = {}) => ({ amount, currency: 'INR', period: 'monthly', intervalCount: 1, ...o })
const verifiedBefore = (planId, amount, o = {}) => ({ kind: 'renewal', subscriptionId: SUB, invoiceId: 'inv_syn_prev', paymentId: 'pay_syn_prev', amount, currency: 'INR', planId, tier: 'pro', interval: 'monthly', periodStart: T - 10 * DAY, periodEnd: T + 20 * DAY, verifiedAt: T - 10 * DAY, ...o })
const viaPath = (path, s, planId, amount, end, pv, id) => path === 'webhook'
  ? webhook(s, evt('subscription.charged', id, { planId, amount, end }), pv)
  : reconcile(s, snapOf({ planId, currentEnd: end }), pv)
for (const path of ['webhook', 'reconcile']) {
  for (const [label, make, planId, amount, end, pf] of [
    ['old-price Pro monthly', legacyM, LEG_M, 39900, T + 50 * DAY, planFacts(39900)],
    ['old-price Pro yearly', legacyY, LEG_Y, 399000, YEAR_END, planFacts(399000, { period: 'yearly' })],
  ]) {
    const pv = provider({ plan: pf })
    const s = newStore(make())
    await viaPath(path, s, planId, amount, end, pv, 'evt_syn_gf_' + label.length + path)
    const d = rec(s)
    ok(`grandfathered ${label} renewal (${path}): verified at the contracted price ${amount}, period extended, plan + tier kept`, d.plan === 'pro' && d.razorpayPlanId === planId && d.currentEnd === end && d.lastPeriodVerified?.amount === amount && d.lastPeriodVerified?.priceSource === 'plan' && d.periodPending == null && pv.calls.length === 1 && pv.calls[0].pricing === 'contract')
    const catPrice = PL.planOption(make().interval, 'pro').amountPaise
    const s2 = newStore(make())
    await viaPath(path, s2, planId, amount, end, provider({ plan: pf, invoice: { amountPaid: catPrice }, payment: { amount: catPrice } }), 'evt_syn_gfc_' + label.length + path)
    ok(`grandfathered ${label} (${path}): charged today's catalog price instead of the contract → mismatch (amount), earned period kept`, rec(s2).currentEnd === T + 20 * DAY && rec(s2).periodPending?.state === 'mismatch' && rec(s2).periodPending?.reason === 'amount')
    const s3 = newStore(make())
    await viaPath(path, s3, planId, amount, end, provider(), 'evt_syn_gfu_' + label.length + path)
    ok(`grandfathered ${label} (${path}): plan entity unreadable, no recorded amount → kept, pending (contract_price_unavailable), never the catalog`, rec(s3).currentEnd === T + 20 * DAY && rec(s3).periodPending?.state === 'pending' && rec(s3).periodPending?.reason === 'contract_price_unavailable')
  }
  {
    const s = newStore(legacyM({ lastPeriodVerified: verifiedBefore(LEG_M, 39900) }))
    await viaPath(path, s, LEG_M, 39900, T + 50 * DAY, provider(), 'evt_syn_gfr' + path)
    ok(`grandfathered renewal (${path}): plan entity unreadable → the recorded verified amount of the same plan is the contract`, rec(s).currentEnd === T + 50 * DAY && rec(s).lastPeriodVerified?.priceSource === 'recorded' && rec(s).lastPeriodVerified?.amount === 39900)
    const s2 = newStore(legacyM({ lastPeriodVerified: verifiedBefore('plan_syn_other_plan', 39900) }))
    await viaPath(path, s2, LEG_M, 39900, T + 50 * DAY, provider(), 'evt_syn_gfr2' + path)
    ok(`grandfathered renewal (${path}): a recorded amount of ANOTHER plan id is never used`, rec(s2).currentEnd === T + 20 * DAY && rec(s2).periodPending?.reason === 'contract_price_unavailable')
  }
  for (const [label, facts, reason] of [
    ['refunded payment', { plan: planFacts(39900), payment: { amountRefunded: 39900 } }, 'payment_refunded'],
    ['USD invoice', { plan: planFacts(39900), invoice: { currency: 'USD' } }, 'currency'],
    ['wrong amount', { plan: planFacts(39900), invoice: { amountPaid: 100 }, payment: { amount: 100 } }, 'amount'],
    ['plan entity in USD', { plan: planFacts(39900, { currency: 'USD' }) }, 'plan_currency'],
    ['plan entity of another interval', { plan: planFacts(399000, { period: 'yearly' }) }, 'plan_interval'],
    ['plan entity of another plan id', { plan: planFacts(39900, { id: 'plan_syn_elsewhere' }) }, 'plan_entity'],
  ]) {
    const s = newStore(legacyM())
    await viaPath(path, s, LEG_M, 39900, T + 50 * DAY, provider(facts), 'evt_syn_gfn' + label.length + path)
    ok(`grandfathered renewal (${path}), ${label}: mismatch (${reason}), earned period kept, never extended`, rec(s).currentEnd === T + 20 * DAY && rec(s).currentStart === T - 10 * DAY && rec(s).periodPending?.state === 'mismatch' && rec(s).periodPending?.reason === reason && tier(rec(s), T + 19 * DAY) === 'pro')
  }
  for (const [label, make, planId, end, pf, amount] of [
    ['current Pro monthly', pro, 'plan_syn_pro_m', T + 50 * DAY, planFacts(49900), 49900],
    ['current Pro yearly', proY, 'plan_syn_pro_y', YEAR_END, planFacts(499000, { period: 'yearly' }), 499000],
    ['Business monthly', biz, 'plan_syn_bus_m', T + 50 * DAY, planFacts(199900), 199900],
  ]) {
    {
      const s = newStore(make())
      await viaPath(path, s, planId, amount, end, provider({ plan: pf }), 'evt_syn_cur' + label.length + 'plan entity'.length + path)
      ok(`${label} renewal at the current price (${path}, plan entity): verified, extended, tier kept (plan)`, rec(s).currentEnd === end && rec(s).plan === make().plan && rec(s).lastPeriodVerified?.amount === amount && rec(s).lastPeriodVerified?.priceSource === 'plan' && rec(s).periodPending == null)
    }
    {
      // CHANGED 2026-12-22 (B1): was "plan entity unreadable → verified at the catalog price (priceSource
      // 'catalog')". The catalog price never verifies a contract renewal: kept, pending, retryable.
      const s = newStore(make())
      await viaPath(path, s, planId, amount, end, provider({ plan: null }), 'evt_syn_cur' + label.length + 'plan entity unreadable'.length + path)
      ok(`${label} renewal at the current price (${path}, plan entity unreadable): kept, pending contract_price_unavailable, never verified on the catalog`, rec(s).currentEnd === T + 20 * DAY && rec(s).plan === make().plan && rec(s).lastPeriodVerified == null && rec(s).periodPending?.state === 'pending' && rec(s).periodPending?.reason === 'contract_price_unavailable')
    }
  }
  {
    // old → new plan id on the same subscription (Razorpay moved it to the current plan): catalog price only
    const pv1 = provider({ plan: planFacts(49900) })
    const s = newStore(legacyM())
    await viaPath(path, s, 'plan_syn_pro_m', 49900, T + 50 * DAY, pv1, 'evt_syn_o2n' + path)
    ok(`old → new plan id (${path}): verified at the current catalog price, the new plan id recorded`, rec(s).currentEnd === T + 50 * DAY && rec(s).razorpayPlanId === 'plan_syn_pro_m' && pv1.calls[0]?.pricing === 'catalog')
    const s2 = newStore(legacyM())
    await viaPath(path, s2, 'plan_syn_pro_m', 39900, T + 50 * DAY, provider({ plan: planFacts(49900), invoice: { amountPaid: 39900 }, payment: { amount: 39900 } }), 'evt_syn_o2n2' + path)
    ok(`old → new plan id (${path}): the old price on the new plan → mismatch (amount), kept`, rec(s2).currentEnd === T + 20 * DAY && rec(s2).razorpayPlanId === LEG_M && rec(s2).periodPending?.reason === 'amount')
    const s3 = newStore(legacyM())
    await viaPath(path, s3, 'plan_syn_pro_m', 39900, T + 50 * DAY, provider({ plan: planFacts(39900), invoice: { amountPaid: 39900 }, payment: { amount: 39900 } }), 'evt_syn_o2n3' + path)
    ok(`old → new plan id (${path}): a configured plan whose Razorpay price is not the catalog → mismatch (plan_price_not_catalog)`, rec(s3).currentEnd === T + 20 * DAY && rec(s3).periodPending?.reason === 'plan_price_not_catalog')
    const pv4 = provider({ plan: planFacts(39900) })
    const s4 = newStore(pro())
    await viaPath(path, s4, LEG_M, 39900, T + 50 * DAY, pv4, 'evt_syn_n2o' + path)
    ok(`new → unconfigured plan id (${path}): never the grandfathered path — kept, flagged, no provider call`, rec(s4).currentEnd === T + 20 * DAY && rec(s4).razorpayPlanId === 'plan_syn_pro_m' && pv4.calls.length === 0 && (rec(s4).periodPending != null || rec(s4).planConflict != null))
  }
  for (const [label, make, planId, end] of [['monthly → yearly', pro, 'plan_syn_pro_y', YEAR_END], ['yearly → monthly', proY, 'plan_syn_pro_m', T + 50 * DAY]]) {
    const pv = VERIFIED()
    const s = newStore(make())
    await viaPath(path, s, planId, PRICE[planId], end, pv, 'evt_syn_iv' + label.length + path)
    ok(`interval change at renewal ${label} (${path}): pending review — interval, plan id and earned period kept, no provider call`, rec(s).interval === make().interval && rec(s).razorpayPlanId === make().razorpayPlanId && rec(s).currentEnd === T + 20 * DAY && rec(s).periodPending?.reason === 'interval_mismatch' && pv.calls.length === 0)
  }
}
{
  // failed webhook, then reconciliation, for a grandfathered contract
  const s = newStore(legacyM())
  await webhook(s, evt('subscription.charged', 'evt_syn_gf_fail', { planId: LEG_M, amount: 39900 }), UNAVAILABLE())
  const held = rec(s)
  await reconcile(s, snapOf({ planId: LEG_M }), provider({ plan: planFacts(39900) }))
  ok('grandfathered: failed webhook (evidence unavailable) then reconcile → kept first, then verified + extended by reconcile', held.currentEnd === T + 20 * DAY && held.periodPending?.state === 'pending' && rec(s).currentEnd === T + 50 * DAY && rec(s).periodPending == null && rec(s).lastPeriodVerified?.amount === 39900)
}
{
  // reactivation on a NEW subscription never inherits the old contract: the period gate does not price it at all
  ok('reactivation on another subscription: no renewal claim (first-grant / adoption rules apply, at the current catalog)', PP.periodClaim(legacyM(), { ...legacyM(), razorpaySubscriptionId: 'sub_syn_new', currentStart: T + 30 * DAY, currentEnd: T + 60 * DAY }, { env: ENV, identify: RES ?? undefined }) === null)
  const c = PP.periodClaim(legacyM(), { ...legacyM(), currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }, { env: ENV, identify: RES ?? undefined })
  ok('claim: a same-plan unconfigured renewal is a contract claim with no catalog price', c?.query?.pricing === 'contract' && c.query.catalogAmountPaise === null && c.query.expectedAmountPaise === null)
  const u = PP.periodClaim(proWithIntent(), { ...proWithIntent(), plan: 'business', razorpayPlanId: 'plan_syn_bus_m', currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }, { env: ENV, identify: RES ?? undefined })
  ok('claim: an upgrade is always priced at the exact Business catalog price', u?.query?.pricing === 'catalog' && u.query.expectedAmountPaise === 199900 && u.query.catalogAmountPaise === 199900)
  ok('price: an upgrade plan entity that is not the catalog price → mismatch', PP.expectedPeriodAmount(u.query, { id: 'plan_syn_bus_m', amount: 149900, currency: 'INR', period: 'monthly', intervalCount: 1 }).reason === 'plan_price_not_catalog')
  ok('price: plan entity interval 12 × monthly = yearly; unknown periods are not guessed', PP.planEntityInterval({ id: 'p', amount: 1, currency: 'INR', period: 'monthly', intervalCount: 12 }) === 'yearly' && PP.planEntityInterval({ id: 'p', amount: 1, currency: 'INR', period: 'weekly', intervalCount: 4 }) === null)
  ok('price: recorded evidence must be INR, a positive integer, same subscription and plan', PP.recordedAmountFor(legacyM({ lastPeriodVerified: verifiedBefore(LEG_M, 39900, { subscriptionId: 'sub_x' }) }), SUB, LEG_M) === null && PP.recordedAmountFor(legacyM({ lastPeriodVerified: verifiedBefore(LEG_M, 0) }), SUB, LEG_M) === null && PP.recordedAmountFor(legacyM({ lastPeriodVerified: verifiedBefore(LEG_M, 39900) }), SUB, LEG_M) === 39900)
}

// ══ 16. plan / interval / period changes WITHOUT a new paid period ═════════════════════════════════
{
  const upd = (id, o) => evt('subscription.updated', id, { at: T + 3 * DAY, start: T - 10 * DAY, end: T + 20 * DAY, ...o })
  for (const [label, run, check] of [
    ['updated, period fields missing', (s) => webhook(s, upd('evt_syn_c1', { start: null, end: null }), VERIFIED()), (d) => d.periodPending == null],
    ['cancelled, period fields missing', (s) => webhook(s, evt('subscription.cancelled', 'evt_syn_c2', { at: T + 3 * DAY, start: null, end: null, status: 'cancelled' }), VERIFIED()), (d) => d.status === 'cancelled'],
    ['updated with an EARLIER period end', (s) => webhook(s, upd('evt_syn_c3', { end: T + 5 * DAY }), VERIFIED()), (d) => d.periodPending?.kind === 'change' && d.periodPending?.reason === 'period_shortened'],
    ['cancelled with an EARLIER period end', (s) => webhook(s, evt('subscription.cancelled', 'evt_syn_c4', { at: T + 3 * DAY, start: T - 10 * DAY, end: T + 4 * DAY, status: 'cancelled' }), VERIFIED()), (d) => d.status === 'cancelled' && d.periodPending?.reason === 'period_shortened'],
    ['stale reconcile snapshot (older, shorter period)', (s) => reconcile(s, snapOf({ currentStart: T - 40 * DAY, currentEnd: T - 10 * DAY }), VERIFIED()), (d) => d.periodPending?.reason === 'period_shortened'],
    ['updated: monthly → yearly plan id, same period', (s) => webhook(s, upd('evt_syn_c5', { planId: 'plan_syn_pro_y' }), VERIFIED()), (d) => d.interval === 'monthly' && d.razorpayPlanId === 'plan_syn_pro_m' && d.periodPending?.reason === 'interval_change_unverified'],
    ['reconcile: yearly plan id, same period', (s) => reconcile(s, snapOf({ planId: 'plan_syn_pro_y', currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY }), VERIFIED()), (d) => d.interval === 'monthly' && d.razorpayPlanId === 'plan_syn_pro_m' && d.periodPending?.reason === 'interval_change_unverified'],
    ['scheduled cancellation (snapshot)', (s) => reconcile(s, snapOf({ currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, cancelAtCycleEnd: true }), VERIFIED()), (d) => d.cancelAtCycleEnd === true && d.periodPending == null],
  ]) {
    const s = newStore(pro({ lastPeriodVerified: verifiedBefore('plan_syn_pro_m', 49900) }))
    await run(s)
    const d = rec(s)
    ok(`${label}: the earned period is kept exactly (never shortened / overwritten), tier + plan kept`, d.currentStart === T - 10 * DAY && d.currentEnd === T + 20 * DAY && d.plan === 'pro' && tier(d, T + 19 * DAY) === 'pro' && d.lastPeriodVerified?.periodEnd === T + 20 * DAY && check(d))
  }
  const y = newStore(proY())
  await webhook(y, evt('subscription.updated', 'evt_syn_c6', { planId: 'plan_syn_pro_m', at: T + 3 * DAY, start: T - 345 * DAY, end: T + 20 * DAY }), VERIFIED())
  ok('updated: yearly → monthly plan id, same period → interval + plan id kept, change pending review', rec(y).interval === 'yearly' && rec(y).razorpayPlanId === 'plan_syn_pro_y' && rec(y).currentEnd === T + 20 * DAY && rec(y).periodPending?.reason === 'interval_change_unverified')
  const g = newStore(legacyM())
  await webhook(g, evt('subscription.updated', 'evt_syn_c7', { planId: 'plan_syn_pro_m', at: T + 3 * DAY, start: T - 10 * DAY, end: T + 20 * DAY }), VERIFIED())
  ok('updated: grandfathered → current plan id without a payment → plan id kept (no silent repricing), change pending', rec(g).razorpayPlanId === LEG_M && rec(g).periodPending?.reason === 'plan_change_unverified')
  await webhook(g, evt('subscription.charged', 'evt_syn_c8', { planId: LEG_M, amount: 39900 }), provider({ plan: planFacts(39900) }))
  ok('after a held change: the next verified renewal on the earned plan extends and clears the marker', rec(g).currentEnd === T + 50 * DAY && rec(g).periodPending == null)
  const gm = PP.settlePeriodPayment(pro(), { ...pro(), currentEnd: null }, { now: NOW, env: ENV })
  ok('a change that drops the period (no end) never erases it: period kept, change pending (period_missing)', PP.periodChangeHold(pro(), { ...pro(), currentEnd: null }, { env: ENV }) === 'period_missing' && gm.next.currentEnd === T + 20 * DAY && gm.next.periodPending?.reason === 'period_missing' && gm.outcome === 'pending')
  ok('unit: periodChangeHold ignores tier changes (plan-conflict rules) and other subscriptions', PP.periodChangeHold(pro(), { ...pro(), plan: 'business' }, { env: ENV }) === null && PP.periodChangeHold(pro(), { ...pro(), razorpaySubscriptionId: 'sub_x', currentEnd: T }, { env: ENV }) === null)
}

// ══ 17. Razorpay invoice pagination (the real read-only client, a local fake Razorpay: no network) ══
{
  const RZ = await imp('lib/billing/razorpay.ts')
  const realFetch = globalThis.fetch
  process.env.RAZORPAY_KEY_ID = 'key_syn_local'; process.env.RAZORPAY_KEY_SECRET = 'syn_local_only' // synthetic, never sent anywhere
  const inv = (id, start, end, o = {}) => ({ id, entity: 'invoice', status: 'paid', subscription_id: SUB, payment_id: 'pay_' + id.slice(4), amount_paid: 49900, currency: 'INR', billing_start: S(start), billing_end: S(end), ...o })
  const old = (n, tag = '') => Array.from({ length: n }, (_, k) => inv('inv_syn_old' + tag + k, T - 10 * DAY - (k + 1) * 30 * DAY, T - 10 * DAY - k * 30 * DAY))
  // CHANGED 2026-12-22 (B1): planAmount defaults to the synthetic PRICE of planId (the plan entity is
  // served, as by the real Razorpay); planAmount: null = the plan lookup 404s. (Before: default null,
  // which priced configured plans by the catalog fallback that B1 removes.)
  function fakeRazorpay({ pages, planId = 'plan_syn_pro_m', planAmount = PRICE[planId] ?? null, failPage = -1, throwPage = -1, planFail = false }) {
    const calls = [], served = new Map()
    globalThis.fetch = async (url) => {
      const u = new URL(String(url)); calls.push(u.pathname + u.search)
      const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
      if (u.hostname !== 'api.razorpay.com') throw new Error('unexpected host')
      if (u.pathname === '/v1/subscriptions/' + SUB) return J({ id: SUB, entity: 'subscription', status: 'active', plan_id: planId, notes: { uid: UID }, current_start: S(T + 20 * DAY), current_end: S(T + 50 * DAY), paid_count: 2 })
      if (u.pathname.startsWith('/v1/plans/') && planFail) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      if (u.pathname.startsWith('/v1/plans/')) return planAmount == null ? J({}, 404) : J({ id: decodeURIComponent(u.pathname.slice(10)), entity: 'plan', period: 'monthly', interval: 1, item: { amount: planAmount, currency: 'INR' } })
      if (u.pathname === '/v1/invoices') {
        const count = Number(u.searchParams.get('count')), skip = Number(u.searchParams.get('skip')), page = skip / count
        if (page === failPage) return J({ error: { code: 'SERVER_ERROR' } }, 500)
        if (page === throwPage) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        const items = pages(page, count); for (const it of items) served.set(it.payment_id, it)
        return J({ entity: 'collection', count: items.length, items })
      }
      if (u.pathname.startsWith('/v1/payments/')) {
        const id = decodeURIComponent(u.pathname.slice(13)), it = served.get(id)
        return it ? J({ id, entity: 'payment', status: 'captured', captured: true, invoice_id: it.id, amount: it.amount_paid, currency: it.currency, amount_refunded: 0 }) : J({}, 404)
      }
      return J({}, 404)
    }
    return calls
  }
  const listOf = (all) => (page, count) => all.slice(page * count, page * count + count)
  const target = (eid, o = {}) => inv('inv_' + eid, T + 20 * DAY, T + 50 * DAY, { payment_id: 'pay_' + eid, ...o })
  const run = async (eid, make = pro, o = {}) => {
    const s = newStore(make())
    await webhook(s, evt('subscription.charged', eid, { planId: o.planId ?? 'plan_syn_pro_m', amount: o.amount }), { verify: RZ.verifyPeriodPaymentWithRazorpay })
    return rec(s)
  }
  const invoiceCalls = (calls) => calls.filter((c) => c.startsWith('/v1/invoices'))
  try {
    let calls = fakeRazorpay({ pages: listOf([...old(119), target('evt_syn_pg1'), ...old(30, 'b')]) })
    let d = await run('evt_syn_pg1')
    ok('pagination: 150 invoices, the period invoice on page 2 → found, verified, extended', d.currentEnd === T + 50 * DAY && d.lastPeriodVerified?.invoiceId === 'inv_evt_syn_pg1')
    ok('pagination: documented count/skip pages (count=100, skip=0 then 100), then stops on the short page', JSON.stringify(invoiceCalls(calls).map((c) => new URL('https://x.test' + c).searchParams.get('skip'))) === '["0","100"]' && invoiceCalls(calls).every((c) => /count=100/.test(c) && /subscription_id=sub_syn_pp/.test(c)))
    calls = fakeRazorpay({ pages: listOf([target('evt_syn_pg2'), ...old(99)]) })
    d = await run('evt_syn_pg2')
    ok('pagination: exactly 100 invoices (a full page, then an empty one) → complete, verified', d.currentEnd === T + 50 * DAY && invoiceCalls(calls).length === 2)
    calls = fakeRazorpay({ pages: (page) => (page === 0 ? [target('evt_syn_pg3'), ...old(99)] : page === 1 ? [...old(99).slice(98), ...old(30, 'c')] : []) })
    d = await run('evt_syn_pg3')
    ok('pagination: an invoice repeated across pages (the listing moved) → incomplete, earned period kept, pending', d.currentEnd === T + 20 * DAY && d.periodPending?.state === 'pending' && d.periodPending?.reason === 'invoice_list_incomplete')
    calls = fakeRazorpay({ pages: listOf([...old(100), target('evt_syn_pg4')]), failPage: 1 })
    d = await run('evt_syn_pg4')
    ok('pagination: a missing page (provider error) → lookup failed, never a partial list; kept, pending', d.currentEnd === T + 20 * DAY && d.periodPending?.reason === 'invoice_lookup_failed')
    calls = fakeRazorpay({ pages: listOf([...old(100), target('evt_syn_pg5')]), throwPage: 1 })
    d = await run('evt_syn_pg5')
    ok('pagination: a page that times out → lookup failed; kept, pending', d.currentEnd === T + 20 * DAY && d.periodPending?.reason === 'invoice_lookup_failed')
    calls = fakeRazorpay({ pages: (page, count) => Array.from({ length: count }, (_, k) => inv('inv_syn_many' + page + '_' + k, T - 400 * DAY - (page * count + k) * DAY, T - 399 * DAY - (page * count + k) * DAY)) })
    d = await run('evt_syn_pg6')
    ok('pagination: more invoices than the cap → incomplete after a BOUNDED number of requests (no unlimited history)', d.currentEnd === T + 20 * DAY && d.periodPending?.reason === 'invoice_list_incomplete' && invoiceCalls(calls).length === PP.INVOICE_MAX_PAGES && calls.length <= PP.INVOICE_MAX_PAGES + 2)
    calls = fakeRazorpay({ pages: listOf([...old(60), inv('inv_syn_dupA', T + 20 * DAY, T + 50 * DAY), ...old(60, 'd'), inv('inv_syn_dupB', T + 20 * DAY, T + 50 * DAY)]) })
    const s7 = newStore(pro())
    await reconcile(s7, snapOf(), { verify: RZ.verifyPeriodPaymentWithRazorpay }) // no webhook invoice reference: the listing alone decides
    ok('pagination: two paid invoices for the same period on different pages → ambiguous, never picks one; kept', rec(s7).currentEnd === T + 20 * DAY && rec(s7).periodPending?.reason === 'invoice_period_ambiguous')
    calls = fakeRazorpay({ pages: listOf([...old(120), target('evt_syn_pg8', { amount_paid: 39900 })]), planId: LEG_M, planAmount: 39900 })
    d = await run('evt_syn_pg8', legacyM, { planId: LEG_M, amount: 39900 })
    ok('real client: grandfathered contract read from the Razorpay plan entity across invoice pages → verified at the contract price', d.currentEnd === T + 50 * DAY && d.lastPeriodVerified?.amount === 39900 && d.lastPeriodVerified?.priceSource === 'plan' && calls.includes('/v1/plans/' + LEG_M))
    const c1 = await PP.collectInvoicePages(async () => Array.from({ length: 3 }, (_, k) => ({ id: 'i' + k })), { pageSize: 2 })
    const c2 = await PP.collectInvoicePages(async () => [{ id: '' }], { pageSize: 2 })
    ok('collectInvoicePages: a page larger than requested / an item without an id → null (malformed)', c1 === null && c2 === null)
  } finally {
    globalThis.fetch = realFetch
    delete process.env.RAZORPAY_KEY_ID; delete process.env.RAZORPAY_KEY_SECRET
  }
}

// ══ 18. cycle-end upgrade flow (/upgrade stays OFF; this is the flow it runs once enabled) ══════════
{
  const UI = await imp('lib/billing/upgrade-intent.ts')
  const plan = (r, o = {}) => UI.planCycleEndUpgrade(r, { now: NOW, operationId: 'op_syn_cycle', env: ENV, ...o })
  const p0 = plan(pro())
  ok('upgrade plan: active earned Pro → intent for the SAME subscription + account, configured Business id, effective at the cycle end', p0.ok && !p0.reused && p0.intent.subscriptionId === SUB && p0.intent.accountId === UID && p0.intent.toPlanId === 'plan_syn_bus_m' && p0.intent.toInterval === 'monthly' && p0.intent.fromPlanId === 'plan_syn_pro_m' && p0.intent.effectiveAt === T + 20 * DAY)
  for (const [label, r, err] of [
    ['past_due', pro({ status: 'past_due' }), 'not_eligible'],
    ['Business already', biz(), 'not_eligible'],
    ['first payment still held', pro({ firstPaymentPending: { subscriptionId: SUB, reason: 'paused_unverified', attempts: 0, firstAt: T, lastAt: T } }), 'not_eligible'],
    ['paid period already over', pro({ currentEnd: T + DAY }), 'not_eligible'],
    ['cancellation scheduled', pro({ cancelAtCycleEnd: true }), 'cancel_scheduled'],
    ['reactivation pending', pro({ replacementIntent: { operationId: 'op_syn_r', state: 'awaiting_payment' } }), 'reactivation_pending'],
    ['open plan conflict', pro({ planConflict: { subscriptionId: SUB, mode: 'pro_only', resolvedAt: null } }), 'billing_review_pending'],
    ['period under review', pro({ periodPending: { kind: 'renewal', subscriptionId: SUB, state: 'pending', reason: 'x' } }), 'billing_review_pending'],
    ['yearly (Business yearly is not sold)', proY(), 'plan_unavailable'],
    ['another upgrade intent', pro({ upgradeIntent: intent({ toPlanId: 'plan_syn_bus_other' }) }), 'upgrade_pending'],
  ]) {
    const p = plan(r)
    ok(`upgrade plan refused: ${label} → ${err}, nothing recorded`, !p.ok && p.error === err)
  }
  const nc = plan(pro(), { env: { ...ENV, RAZORPAY_PLAN_BUSINESS_MONTHLY: undefined } })
  ok('upgrade plan: Business id not configured → 503 plan_not_configured', !nc.ok && nc.status === 503 && nc.error === 'plan_not_configured')
  const dup = plan(pro(), { env: { ...ENV, RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_pro_m' } })
  ok('upgrade plan: a Business id that is also configured for another option is never trusted → plan_not_configured', !dup.ok && dup.error === 'plan_not_configured')
  const again = plan(pro({ upgradeIntent: p0.intent }))
  ok('upgrade plan: the same intent again is reused (idempotent retry)', again.ok && again.reused && again.intent.operationId === 'op_syn_cycle')
  const w = UI.withUpgradeIntent(pro(), p0.intent, NOW)
  ok('withUpgradeIntent: records the intent only — tier, plan id and paid period unchanged', w.upgradeIntent === p0.intent && w.plan === 'pro' && w.razorpayPlanId === 'plan_syn_pro_m' && w.currentEnd === T + 20 * DAY && tier(w, T + 19 * DAY) === 'pro')
  ok('withUpgradeIntent: refused when the account moved to another subscription', UI.withUpgradeIntent(pro({ razorpaySubscriptionId: 'sub_syn_other' }), p0.intent, NOW) === null)
  ok('withoutUpgradeIntent: clears only the same operation', UI.withoutUpgradeIntent(w, 'op_other', NOW) === null && UI.withoutUpgradeIntent(w, 'op_syn_cycle', NOW).upgradeIntent === null)
  const s = newStore(w)
  await webhook(s, evt('subscription.updated', 'evt_syn_ce1', { planId: 'plan_syn_bus_m', at: T + 5 * DAY, start: T - 10 * DAY, end: T + 20 * DAY }), VERIFIED())
  ok('cycle-end flow: Razorpay reports the scheduled Business id mid-cycle → still Pro, Pro period unchanged', rec(s).plan === 'pro' && rec(s).currentEnd === T + 20 * DAY && tier(rec(s), T + 19 * DAY) === 'pro')
  await webhook(s, evt('subscription.charged', 'evt_syn_ce2', { planId: 'plan_syn_bus_m' }), provider({ plan: planFacts(199900) }))
  ok('cycle-end flow: the verified Business period at the boundary → Business from that period, intent consumed', rec(s).plan === 'business' && rec(s).currentStart === T + 20 * DAY && rec(s).currentEnd === T + 50 * DAY && rec(s).upgradeIntent == null && rec(s).lastPeriodVerified?.kind === 'upgrade' && rec(s).lastPeriodVerified?.amount === 199900)
  const s2 = newStore(w)
  await webhook(s2, evt('subscription.charged', 'evt_syn_ce3', { planId: 'plan_syn_bus_m' }), UNAVAILABLE())
  ok('cycle-end flow: Business id without verified payment → Pro kept with its paid period, pending', rec(s2).plan === 'pro' && rec(s2).currentEnd === T + 20 * DAY && rec(s2).periodPending?.kind === 'upgrade')
  const s3 = newStore(w)
  await webhook(s3, evt('subscription.charged', 'evt_syn_ce4', { planId: 'plan_syn_bus_m', amount: 49900 }), provider({ invoice: { amountPaid: 49900 }, payment: { amount: 49900 } }))
  ok('cycle-end flow: a Pro-priced charge on the Business id → stays Pro, mismatch (amount)', rec(s3).plan === 'pro' && rec(s3).periodPending?.reason === 'amount')
  for (const f of ['app/api/trustseal/billing/upgrade/route.ts', 'lib/billing/razorpay.ts', 'lib/billing/upgrade-intent.ts']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
    ok(`static ${f}: no direct Business assignment, no immediate plan change`, !/plan: 'business'/.test(src) && !/schedule_change_at: 'now'/.test(src) && !/updateSubscriptionPlan\(/.test(src))
  }
  const route = fs.readFileSync(path.join(ROOT, 'app/api/trustseal/billing/upgrade/route.ts'), 'utf8')
  ok('static /upgrade: switch gate first; intent recorded before the cycle-end schedule', route.indexOf('if (!IN_PLACE_UPGRADE_ENABLED)') > 0 && route.indexOf('if (!IN_PLACE_UPGRADE_ENABLED)') < route.indexOf('planCycleEndUpgrade(') && route.indexOf('withUpgradeIntent(') < route.indexOf('scheduleSubscriptionPlanChange(intent'))
  ok('/upgrade stays switched off; paid billing stays paused', PAUSE.IN_PLACE_UPGRADE_ENABLED === false && PAUSE.PAID_BILLING_PAUSED === true)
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
    const upOwn = fs.readFileSync(path.join(ROOT, 'lib/billing/upgrade-intent.ts')), upTheirs = path.join(other, 'lib/billing/upgrade-intent.ts')
    ok('parity: lib/billing/upgrade-intent.ts is byte-identical on both release worktrees', fs.existsSync(upTheirs) && Buffer.compare(upOwn, fs.readFileSync(upTheirs)) === 0)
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

// ══ 19. B1 (2026-12-22): a failed / unavailable plan lookup never becomes a permanent price conflict ══
// The record holds an OLD price on its own plan (Razorpay's plan entity: 39900; today's catalog for the
// plan id: 49900) and has NO earlier verified amount — the state of every existing customer.
{
  const OLD = 39900, CAT = PL.planOption('monthly', 'pro').amountPaise
  const paidOld = { invoice: { amountPaid: OLD }, payment: { amount: OLD } }
  const down = (o = {}) => provider({ plan: null, ...paidOld, ...o }) // plan lookup failed / timed out
  const up = (o = {}) => provider({ plan: planFacts(OLD), ...paidOld, ...o }) // plan entity readable
  const charged = (id) => evt('subscription.charged', id, { planId: 'plan_syn_pro_m', amount: OLD })
  const keptPending = (d, reason = 'contract_price_unavailable') => d.currentStart === T - 10 * DAY && d.currentEnd === T + 20 * DAY && d.plan === 'pro' && d.razorpayPlanId === 'plan_syn_pro_m'
    && d.periodPending?.kind === 'renewal' && d.periodPending?.state === 'pending' && d.periodPending?.reason === reason && d.lastPeriodVerified == null
  ok('b1 precondition: the old price differs from the catalog, and the record has no verified amount', OLD !== CAT && pro().lastPeriodVerified == null && pro().firstPaymentVerified == null)

  // 1. the first-ever renewal lookup fails, a later retry succeeds
  for (const path of ['webhook', 'reconcile']) {
    const s = newStore(pro())
    if (path === 'webhook') await webhook(s, charged('evt_syn_b1a'), down())
    else await reconcile(s, snapOf(), down())
    const held = rec(s)
    ok(`b1-1 (${path}): first renewal, plan lookup failed → kept, pending (contract_price_unavailable), never mismatch`, keptPending(held))
    await reconcile(s, snapOf(), up())
    const d = rec(s)
    ok(`b1-1 (${path}): the retry with the plan entity readable → verified at the contracted old price, extended, marker cleared`, d.currentEnd === T + 50 * DAY && d.lastPeriodVerified?.amount === OLD && d.lastPeriodVerified?.priceSource === 'plan' && d.periodPending == null && d.plan === 'pro')
  }

  // 2. repeated lookup failures stay retryable — never permanently mismatched
  {
    const s = newStore(pro())
    let calls = 0, everMismatch = false
    for (let i = 0; i < 5; i++) {
      const pv = down(); await reconcile(s, snapOf(), pv); calls += pv.calls.length
      if (rec(s).periodPending?.state === 'mismatch') everMismatch = true
    }
    ok('b1-2: five failed lookups → still pending, never mismatch; each retry re-asks the provider', !everMismatch && keptPending(rec(s)) && calls === 5 && rec(s).periodPending.attempts === 5)
    await reconcile(s, snapOf(), up())
    ok('b1-2: after repeated failures the claim is still verifiable (not sticky)', rec(s).currentEnd === T + 50 * DAY && rec(s).periodPending == null)
    // a recorded amount differing from the paid one while the plan is unreadable is only pending
    const r = newStore(pro({ lastPeriodVerified: verifiedBefore('plan_syn_pro_m', OLD, { priceSource: 'plan' }) }))
    await reconcile(r, snapOf(), down({ invoice: { amountPaid: 45000 }, payment: { amount: 45000 } }))
    ok('b1-2: plan unreadable, paid ≠ recorded amount → pending contract_price_unconfirmed (decided only against the plan entity)', rec(r).currentEnd === T + 20 * DAY && rec(r).periodPending?.state === 'pending' && rec(r).periodPending?.reason === 'contract_price_unconfirmed')
    // the retry budget: exhaustion stops provider calls but is never a mismatch (operator-visible pending)
    let cur = pro(), n = 0
    const failing = async () => { n++; return { status: 'unavailable', reason: 'contract_price_unavailable' } }
    const claimNext = () => ({ ...pro(), currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY })
    let g
    for (let i = 0; i < PP.PERIOD_MAX_ATTEMPTS + 3; i++) { g = await PP.gatePeriodPayment(cur, claimNext(), { now: NOW, env: ENV, identify: RES ?? undefined, verify: failing }); cur = g.next }
    ok('b1-2: past the retry budget → exhausted, state still pending (never mismatch), period kept, bounded provider calls', g.outcome === 'exhausted' && cur.periodPending?.state === 'pending' && cur.currentEnd === T + 20 * DAY && n === PP.PERIOD_MAX_ATTEMPTS)
  }

  // 3. a catalog fallback never becomes a verified (stored) amount
  {
    const s = newStore(pro())
    await webhook(s, evt('subscription.charged', 'evt_syn_b1c', { planId: 'plan_syn_pro_m', amount: CAT }), provider({ plan: null }))
    ok('b1-3: plan unreadable, charged at today\'s catalog price → NOT verified on the catalog: kept, pending, nothing recorded', keptPending(rec(s)))
    const cq = PP.periodClaim(pro(), { ...pro(), currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }, { env: ENV, identify: RES ?? undefined }).query
    ok('b1-3: expectedPeriodAmount: contract with the plan lookup failed / not found / absent → unavailable even with a catalog hint', cq.pricing === 'contract' && cq.expectedAmountPaise === CAT
      && ['error', 'not_found', null, undefined].every((pl) => PP.expectedPeriodAmount(cq, pl).reason === 'contract_price_unavailable'))
    ok('b1-3: a recorded amount prices a contract only as the claim\'s own expected amount (never alongside another)', PP.expectedPeriodAmount({ ...cq, recordedAmountPaise: OLD, expectedAmountPaise: CAT }, 'error').reason === 'contract_price_unavailable'
      && PP.expectedPeriodAmount({ ...cq, recordedAmountPaise: OLD, expectedAmountPaise: OLD }, 'error').source === 'recorded')
    const catEvidence = verifiedBefore('plan_syn_pro_m', CAT, { priceSource: 'catalog' })
    ok('b1-3: recordedAmountFor ignores evidence priced by the catalog; plan / recorded evidence counts', PP.recordedAmountFor(pro({ lastPeriodVerified: catEvidence }), SUB, 'plan_syn_pro_m') === null
      && PP.recordedAmountFor(pro({ lastPeriodVerified: { ...catEvidence, priceSource: 'plan' } }), SUB, 'plan_syn_pro_m') === CAT
      && PP.recordedAmountFor(pro({ lastPeriodVerified: { ...catEvidence, priceSource: 'recorded' } }), SUB, 'plan_syn_pro_m') === CAT)
    const s2 = newStore(pro({ lastPeriodVerified: catEvidence }))
    await reconcile(s2, snapOf(), provider({ plan: null }))
    ok('b1-3: a stored catalog-priced amount is never the contract fallback → pending, not verified as "recorded"', rec(s2).currentEnd === T + 20 * DAY && rec(s2).periodPending?.reason === 'contract_price_unavailable' && rec(s2).lastPeriodVerified?.priceSource === 'catalog')
    const stub = { calls: [], verify: async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: 'inv_syn_stub', paymentId: 'pay_syn_stub', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: NOW, priceSource: 'catalog' } }) }
    const s3 = newStore(pro())
    await reconcile(s3, snapOf(), stub)
    ok('b1-3: a verifier result priced by the catalog is not accepted or recorded → pending (never mismatch)', rec(s3).currentEnd === T + 20 * DAY && rec(s3).lastPeriodVerified == null && rec(s3).periodPending?.state === 'pending' && rec(s3).periodPending?.reason === 'contract_price_unavailable')
  }

  // 4. an existing verified period is never shortened; 5. no unverified extension or grant
  {
    const s = newStore(pro())
    await webhook(s, charged('evt_syn_b1d'), down())
    ok('b1-4: lookup failure keeps the paid-through period (start + end) and Pro access to its end', keptPending(rec(s)) && tier(rec(s), T + 20 * DAY - HOUR) === 'pro')
    ok('b1-5: … and grants nothing beyond it (no Pro inside the claimed, unverified period)', tier(rec(s), T + 45 * DAY) !== 'pro')
    const pd = newStore(pro({ status: 'past_due' }))
    await reconcile(pd, snapOf(), down())
    ok('b1-5: a past_due record is not raised to active on a failed lookup', rec(pd).status === 'past_due' && rec(pd).currentEnd === T + 20 * DAY)
    const fresh = newStore(created())
    await reconcile(fresh, snapOf({ currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY }), down())
    ok('b1-5: no first paid grant from a failed price lookup (no Pro access inside the claimed period)', tier(rec(fresh), T + 30 * DAY) !== 'pro')
  }

  // 6. a genuinely verified discrepancy is still a conflict
  {
    const s = newStore(pro())
    await reconcile(s, snapOf(), provider({ plan: planFacts(OLD), invoice: { amountPaid: CAT }, payment: { amount: CAT } }))
    ok('b1-6: plan entity read (39900), charged 49900 → mismatch (amount), kept', rec(s).currentEnd === T + 20 * DAY && rec(s).periodPending?.state === 'mismatch' && rec(s).periodPending?.reason === 'amount')
    const r = newStore(pro())
    await reconcile(r, snapOf(), down({ payment: { amount: OLD, amountRefunded: OLD } }))
    const pending = rec(r).periodPending?.state
    await reconcile(r, snapOf(), up({ payment: { amount: OLD, amountRefunded: OLD } }))
    ok('b1-6: refunded payment: pending while the plan is unreadable, a mismatch once it is read — never extended', pending === 'pending' && rec(r).periodPending?.state === 'mismatch' && rec(r).periodPending?.reason === 'payment_refunded' && rec(r).currentEnd === T + 20 * DAY)
    const c = newStore(pro())
    await reconcile(c, snapOf(), up({ invoice: { currency: 'USD' } }))
    ok('b1-6: wrong currency with the plan entity read → mismatch (currency)', rec(c).periodPending?.state === 'mismatch' && rec(c).periodPending?.reason === 'currency')
  }

  // 7. retries stay idempotent under repeated events
  {
    const s = newStore(pro())
    const e = charged('evt_syn_b1g')
    for (let i = 0; i < 3; i++) await webhook(s, e, down())
    const afterDup = rec(s)
    ok('b1-7: the same failing event delivered 3× → one pending marker, period kept', keptPending(afterDup))
    await reconcile(s, snapOf(), up())
    const verified = rec(s)
    const pv = up()
    await webhook(s, e, pv)
    await reconcile(s, snapOf(), up())
    ok('b1-7: verified once; redelivery / a second reconcile change nothing (no re-extension, same evidence)', verified.currentEnd === T + 50 * DAY && rec(s).currentEnd === T + 50 * DAY && rec(s).lastPeriodVerified?.invoiceId === verified.lastPeriodVerified?.invoiceId && rec(s).lastPeriodVerified?.verifiedAt === verified.lastPeriodVerified?.verifiedAt && rec(s).periodPending == null)
  }

  // 8. Pro and Business tier protections stay intact
  {
    const b = newStore(biz())
    await reconcile(b, snapOf({ planId: 'plan_syn_bus_m' }), provider({ plan: null }))
    ok('b1-8: Business renewal with the plan lookup failed → Business kept, period kept, pending', rec(b).plan === 'business' && rec(b).currentEnd === T + 20 * DAY && rec(b).periodPending?.state === 'pending' && rec(b).periodPending?.reason === 'contract_price_unavailable')
    const u = newStore(proWithIntent())
    await webhook(u, evt('subscription.charged', 'evt_syn_b1h', { planId: 'plan_syn_bus_m', amount: 199900 }), provider({ plan: null }))
    ok('b1-8: upgrade with an intent but the Business plan entity unreadable → stays Pro, pending (the catalog alone never raises)', rec(u).plan === 'pro' && rec(u).currentEnd === T + 20 * DAY && rec(u).periodPending?.kind === 'upgrade' && rec(u).periodPending?.state === 'pending' && rec(u).periodPending?.reason === 'plan_price_unavailable')
    const n = newStore(pro())
    const pvn = provider({ plan: null })
    await webhook(n, evt('subscription.charged', 'evt_syn_b1i', { planId: 'plan_syn_bus_m', amount: 199900 }), pvn)
    ok('b1-8: Business plan id without an intent → stays Pro, no provider call', rec(n).plan === 'pro' && rec(n).currentEnd === T + 20 * DAY && pvn.calls.length === 0)
    ok('b1-8: billing stays paused and /upgrade stays off', PAUSE.PAID_BILLING_PAUSED === true && PAUSE.IN_PLACE_UPGRADE_ENABLED === false)
  }
}

console.log(`\nTrustSeal billing period-payment (${RELEASE}) tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
