// TrustSeal Billing — regression tests for CodeRabbit review 6429833365 of PR #136 @ 54d0e4b
// (Part 1 billing safety #6 #7 #8 #11 #12 + architecture "invoice selection"; Part 2 reconciliation
// safety #9 #10 + architecture "heal audit"). Each block REPRODUCES the reported defect on 54d0e4b
// (it fails there) and asserts the fixed behaviour. Real modules; fake store + synthetic Razorpay
// data; synthetic ids only; no network. Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-cr136.mjs
import { makeFakeStore, yieldTicks } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, applyTransition } from '../lib/billing/webhook.ts'
import { priceCheckedResolver } from '../lib/billing/plans.ts'
import * as FP from '../lib/billing/first-payment.ts'
import * as W from '../lib/billing/writer.ts'
import { reconcileDue, reconcileAccount } from '../lib/billing/reconcile.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'

delete process.env.STORE_FILE
globalThis.fetch = async () => { throw new Error('network disabled in test') }

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const safe = async (l, fn) => { try { await fn() } catch (e) { fail++; console.error(`✗ ${l}: threw ${String(e?.message ?? e).slice(0, 160)}`) } }

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const PRO_M = 'plan_syn_pro_m', BIZ_M = 'plan_syn_biz_m'
const RESOLVE = (id) => ({ [PRO_M]: { tier: 'pro', interval: 'monthly' }, [BIZ_M]: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const evt = (event, eventId, { sub = 'sub_syn_A', uid = 'user_syn_A', at = T, plan = PRO_M, payment = null, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: {
    subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: { uid }, ...over } },
    ...(payment ? { payment: { entity: payment } } : {}),
  },
}, eventId)
const activePro = (over = {}) => ({
  id: 'user_syn_A', accountId: 'user_syn_A', plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null,
  razorpaySubscriptionId: 'sub_syn_A', razorpayPlanId: PRO_M, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false,
  scheduledChange: null, lastEventId: 'evt_prev', lastEventAt: T, updatedAt: MS(T),
  firstPaymentVerified: { subscriptionId: 'sub_syn_A', invoiceId: 'inv_0', paymentId: 'pay_0', amount: 49900, currency: 'INR', planId: PRO_M, verifiedAt: MS(T) },
  ...over,
})

// ── Part 1 fixtures (pure first-payment evaluation) ──
const Q = { subscriptionId: 'sub_t', uid: 'u_t', razorpayPlanId: PRO_M, tier: 'pro', interval: 'monthly', expectedAmountPaise: 49900, paymentId: null, invoiceId: null }
const SNAP = { subscriptionId: 'sub_t', status: 'active', uid: 'u_t', planId: PRO_M, currentStart: 1, currentEnd: 2, cancelAtCycleEnd: false, paidCount: 1 }
const INV = { id: 'inv_1', status: 'paid', subscriptionId: 'sub_t', paymentId: 'pay_1', amountPaid: 49900, currency: 'INR', createdAt: 10, paidAt: 11 }
const PAY = { id: 'pay_1', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_1', amount: 49900, currency: 'INR', amountRefunded: 0 }

// ═══ #6 · an unknown refund state is not "unrefunded" ═══
await safe('#6', () => {
  for (const [label, v] of [['null', null], ['undefined', undefined], ['NaN', NaN], ['negative', -1], ['string', '0']]) {
    const r = FP.evaluateFirstPayment(Q, SNAP, [INV], { ...PAY, amountRefunded: v }, 1_000)
    ok(`#6: amountRefunded ${label} → unavailable payment_refund_state_unknown (got ${r.status}/${r.reason})`, r.status === 'unavailable' && r.reason === 'payment_refund_state_unknown')
  }
  ok('#6: amountRefunded 0 (known, nothing refunded) is still verified', FP.evaluateFirstPayment(Q, SNAP, [INV], PAY, 1_000).status === 'verified')
  ok('#6: amountRefunded > 0 is still a mismatch', FP.evaluateFirstPayment(Q, SNAP, [INV], { ...PAY, amountRefunded: 100 }, 1_000).status === 'mismatch')
})

// ═══ architecture (major) · webhook and reconcile select the SAME first charge ═══
await safe('arch-invoice', () => {
  // The subscription's earliest paid invoice was off-price; a later invoice paid the exact price.
  // The webhook carries a payment reference to the LATER payment; reconcile has no reference.
  const early = { ...INV, id: 'inv_early', paymentId: 'pay_early', amountPaid: 100, createdAt: 10, paidAt: 11 }
  const late = { ...INV, id: 'inv_late', paymentId: 'pay_late', amountPaid: 49900, createdAt: 20, paidAt: 21 }
  const payments = { pay_early: { ...PAY, id: 'pay_early', invoiceId: 'inv_early', amount: 100 }, pay_late: { ...PAY, id: 'pay_late', invoiceId: 'inv_late' } }
  // what the production verifier does: fetch the payment the selection names, then evaluate
  const verify = (q) => { const pid = FP.selectFirstPaymentId(q, [early, late]); return FP.evaluateFirstPayment(q, SNAP, [early, late], pid ? payments[pid] : 'not_found', 1_000) }
  const viaWebhook = verify({ ...Q, paymentId: 'pay_late', invoiceId: 'inv_late' })
  const viaReconcile = verify(Q)
  ok(`arch: reconcile path judges the EARLIEST paid charge → mismatch (got ${viaReconcile.status}/${viaReconcile.reason})`, viaReconcile.status === 'mismatch')
  ok(`arch: webhook path with a later exact-price reference reaches the same verdict (got ${viaWebhook.status}/${viaWebhook.reason})`, viaWebhook.status === viaReconcile.status && viaWebhook.reason === viaReconcile.reason)
  ok('arch: a later exact-price reference no longer verifies an off-price first charge', viaWebhook.status !== 'verified')
  ok('arch: a single exact-price invoice is still verified on both paths', FP.evaluateFirstPayment({ ...Q, paymentId: 'pay_1', invoiceId: 'inv_1' }, SNAP, [INV], PAY, 1_000).status === 'verified'
    && FP.evaluateFirstPayment(Q, SNAP, [INV], PAY, 1_000).status === 'verified')
})

await safe('arch-invoice-renewal-ref', () => {
  // The first charge WAS exact; the webhook (a later subscription.charged) refers to the renewal payment.
  // The verifier must still fetch and judge the FIRST charge, so a paying customer is verified, not held.
  const first = { ...INV, id: 'inv_first', paymentId: 'pay_first', createdAt: 10, paidAt: 11 }
  const renewal = { ...INV, id: 'inv_renew', paymentId: 'pay_renew', createdAt: 30, paidAt: 31 }
  const payments = { pay_first: { ...PAY, id: 'pay_first', invoiceId: 'inv_first' }, pay_renew: { ...PAY, id: 'pay_renew', invoiceId: 'inv_renew' } }
  const q = { ...Q, paymentId: 'pay_renew', invoiceId: 'inv_renew' }
  const pid = FP.selectFirstPaymentId(q, [first, renewal])
  ok(`arch: the payment fetched is the first charge, not the webhook reference (got ${pid})`, pid === 'pay_first')
  const r = FP.evaluateFirstPayment(q, SNAP, [first, renewal], pid ? payments[pid] : 'not_found', 1_000)
  ok(`arch: a later renewal reference still verifies an exact first charge (got ${r.status}/${r.reason})`, r.status === 'verified' && r.evidence?.paymentId === 'pay_first')
})

// ═══ #7 · a stored period of a FREE record does not exempt a paid grant from verification ═══
await safe('#7', async () => {
  const s = makeFakeStore()
  let calls = 0
  const unavailable = async () => { calls++; return { status: 'unavailable', reason: 'invoice_missing' } }
  // 1. activation while the plan id was not configured → stored as plan 'free' WITH a period
  await W.processSubscriptionEvent(s, evt('subscription.activated', 'e7_1', { paid_count: 1 }), 'd', { resolvePlan: () => null, retry: FAST, verifyFirstPayment: unavailable })
  const stored = (await s.get(SUBSCRIPTIONS, 'user_syn_A')).data
  ok(`#7 setup: unmapped activation stored plan 'free' with a period (plan ${stored.plan}, currentEnd ${stored.currentEnd})`, stored.plan === 'free' && typeof stored.currentEnd === 'number')
  // 2. the plan id is now configured; a renewal resolves to Pro. Razorpay cannot confirm a first payment.
  await W.processSubscriptionEvent(s, evt('subscription.charged', 'e7_2', { at: T + DAY, paid_count: 1 }), 'd', { resolvePlan: RESOLVE, retry: FAST, verifyFirstPayment: unavailable })
  const after = (await s.get(SUBSCRIPTIONS, 'user_syn_A')).data
  const ent = deriveEntitlement(after, MS(T + 2 * DAY))
  ok(`#7: the first paid grant was verified with the provider (${calls} call(s))`, calls >= 1)
  ok(`#7: unverified → NO paid entitlement (got ${ent.plan}/${ent.active})`, ent.active === false && ent.plan === 'free')
  ok('#7: pure — a free record of the same subscription with a period is a FIRST paid grant', FP.isFirstPaidGrant({ ...activePro(), plan: 'free', firstPaymentVerified: undefined }, activePro({ firstPaymentVerified: undefined })) === true)
  ok('#7: pure — a paid record that held a period is still not a first grant (no regression)', FP.isFirstPaidGrant(activePro({ firstPaymentVerified: undefined }), activePro({ firstPaymentVerified: undefined, currentEnd: MS(T + 60 * DAY) })) === false)
})

// ═══ #8 · the verification attempt is counted on a conflict retry that reuses the memo ═══
await safe('#8', async () => {
  let calls = 0
  const verify = async () => { calls++; return { status: 'unavailable', reason: 'invoice_missing' } }
  const next = activePro({ firstPaymentVerified: undefined, lastEventId: 'e8', lastEventAt: T + 1 })
  const memo = new Map()
  const a = await FP.gateFirstPayment(null, next, { verify, now: MS(T), eventId: 'e8', memo })
  // the commit of attempt 1 lost a race: attempt 2 re-decides from a FRESH record (still without the check)
  const b = await FP.gateFirstPayment(null, next, { verify, now: MS(T), eventId: 'e8', memo })
  ok(`#8: one provider request for both attempts (got ${calls})`, calls === 1)
  ok(`#8: attempt 1 counts the check (attempts ${a.next.firstPaymentPending?.attempts})`, a.next.firstPaymentPending?.attempts === 1)
  ok(`#8: the retry that commits ALSO counts it (attempts ${b.next.firstPaymentPending?.attempts})`, b.next.firstPaymentPending?.attempts === 1 && b.outcome === a.outcome)
})

// ═══ #11 · adopting the replacement from subscription.updated uses Razorpay's status ═══
await safe('#11', () => {
  const intent = { operationId: 'op_syn', state: 'awaiting_payment', razorpaySubscriptionId: 'sub_syn_B', shortUrl: null, razorpayPlanId: PRO_M, tier: 'pro', interval: 'monthly', replacesSubscriptionId: 'sub_syn_A', createdAt: MS(T), updatedAt: MS(T) }
  const sched = activePro({ cancelAtCycleEnd: true, replacementIntent: intent })
  const upd = (status, extra = {}) => applyTransition(sched, evt('subscription.updated', `e11_${status}`, { sub: 'sub_syn_B', at: T + 2 * DAY, status, paid_count: 1, ...extra }), RESOLVE)
  const halted = upd('halted')
  ok(`#11: updated + Razorpay 'halted' → adopted as halted, not active (got ${halted?.razorpaySubscriptionId}/${halted?.status})`, halted?.razorpaySubscriptionId === 'sub_syn_B' && halted.status === 'halted')
  const cancelled = upd('cancelled')
  ok(`#11: updated + 'cancelled' with a future end → cancelled at cycle end (got ${cancelled?.status}/${cancelled?.cancelAtCycleEnd})`, cancelled?.razorpaySubscriptionId === 'sub_syn_B' && cancelled.status === 'cancelled' && cancelled.cancelAtCycleEnd === true)
  ok('#11: updated + unknown status → not adopted (record unchanged)', upd('mystery_state') === sched)
  ok('#11: updated + active → adopted active (unchanged behaviour)', upd('active')?.status === 'active')
})

// ═══ #12 · a contradictory renewal naming another plan keeps the earned tier and period ═══
await safe('#12', () => {
  const cur = activePro()
  const ev = evt('subscription.charged', 'e12', { plan: BIZ_M, at: T + 30 * DAY, current_start: T + 30 * DAY, current_end: T + 60 * DAY, paid_count: 2,
    payment: { id: 'pay_syn_12', amount: 9_999_999, currency: 'INR', status: 'captured' } })
  ok('#12 setup: the event carries a contradictory amount', ev.amount === 9_999_999)
  const next = applyTransition(cur, ev, priceCheckedResolver(ev, RESOLVE))
  const ent = deriveEntitlement(next, MS(T + 10 * DAY))
  ok(`#12: earned tier kept (got plan ${next?.plan}, plan id ${next?.razorpayPlanId})`, next?.plan === 'pro' && next.razorpayPlanId === PRO_M && next.interval === 'monthly')
  ok(`#12: earned period kept, not extended (currentEnd ${next?.currentEnd})`, next?.currentEnd === cur.currentEnd)
  ok(`#12: still entitled to Pro inside the earned period (got ${ent.plan}/${ent.active})`, ent.plan === 'pro' && ent.active === true)
  ok('#12: the contradiction is recorded for review', !!next?.lastPaymentReview)
  const fine = evt('subscription.charged', 'e12ok', { at: T + 30 * DAY, current_start: T + 30 * DAY, current_end: T + 60 * DAY, paid_count: 2, payment: { id: 'pay_syn_12b', amount: 49900, currency: 'INR', status: 'captured' } })
  ok('#12: a matching renewal still extends the period (no regression)', applyTransition(cur, fine, priceCheckedResolver(fine, RESOLVE))?.currentEnd === MS(T + 60 * DAY))
})

// ═══ Part 2 · reconcile ═══
const snapOf = (sub, uid, over = {}) => ({ subscriptionId: sub, status: 'active', uid, planId: PRO_M, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 1, ...over })

// #9 / architecture · ledger work of an account the status scan skips (expired) is still processed
await safe('#9', async () => {
  const s = makeFakeStore()
  s._set(SUBSCRIPTIONS, 'user_syn_X', activePro({ id: 'user_syn_X', accountId: 'user_syn_X', razorpaySubscriptionId: 'sub_syn_X', status: 'expired', currentEnd: MS(T - DAY) }))
  for (let i = 1; i <= 2; i++) {
    const id = `evt_syn_x_${i}`
    s._set(BILLING_EVENTS, id, { id, type: 'subscription.activated', subscriptionId: 'sub_syn_X', accountId: 'user_syn_X', payloadDigest: 'd', receivedAt: MS(T), processed: true, status: 'processed', result: 'applied:active;review=unmapped_plan', attempts: 1, processedAt: MS(T), paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null, normalized: { eventId: id, type: 'subscription.activated', subscriptionId: 'sub_syn_X', uid: 'user_syn_X', createdAt: T + i, planId: 'plan_syn_unknown' } })
  }
  const reported = []
  const C = { t: 0 }
  const res = await reconcileDue(s, async (id) => snapOf(id, 'user_syn_X', { status: 'expired' }), { now: MS(T), clock: () => C.t, resolvePlan: RESOLVE, report: async (w) => { reported.push(w.eventId); return true } })
  ok(`#9: the expired account was visited for its ledger work (scanned ${res.scanned})`, res.outcomes.some((o) => o.uid === 'user_syn_X'))
  ok(`#9: its pending review warnings were stored (${JSON.stringify(reported)})`, reported.length === 2)
  ok('#9: no ledger work left on the account', !(await W.ledgerWorkPending(s, 'sub_syn_X')))
  const quiet = makeFakeStore()
  quiet._set(SUBSCRIPTIONS, 'user_syn_Q', activePro({ id: 'user_syn_Q', accountId: 'user_syn_Q', razorpaySubscriptionId: 'sub_syn_Q', status: 'expired', currentEnd: MS(T - DAY) }))
  let fetched = 0
  const r2 = await reconcileDue(quiet, async (id) => { fetched++; return snapOf(id, 'user_syn_Q') }, { now: MS(T), clock: () => 0, resolvePlan: RESOLVE })
  ok('#9: an expired account WITHOUT ledger work is still skipped (no provider call)', fetched === 0 && r2.scanned === 0)
})

// #10 · the retry share bounds the retry accounts' actual provider work
await safe('#10', async () => {
  const s = makeFakeStore()
  s._set(SUBSCRIPTIONS, 'user_syn_slow', activePro({ id: 'user_syn_slow', accountId: 'user_syn_slow', razorpaySubscriptionId: 'sub_syn_slow' }))
  s._set(SUBSCRIPTIONS, 'user_syn_zz', activePro({ id: 'user_syn_zz', accountId: 'user_syn_zz', razorpaySubscriptionId: 'sub_syn_zz' }))
  s._set('ts_billing_cron', 'reconcile', { id: 'reconcile', cursor: null, retryIds: ['user_syn_slow'], leaseOwner: null, leaseUntil: 0, updatedAt: 0 })
  const C = { t: 0 }
  const deadlines = {}
  const fetcher = async (id, o = {}) => {
    deadlines[id] = o.deadlineAt
    if (id === 'sub_syn_slow') C.t += 20_000
    return snapOf(id, id === 'sub_syn_slow' ? 'user_syn_slow' : 'user_syn_zz')
  }
  const res = await reconcileDue(s, fetcher, { now: MS(T), clock: () => C.t, resolvePlan: RESOLVE, budgetMs: 45_000 })
  const retryBudget = Math.floor(45_000 * 0.4)
  ok(`#10: the retry account's provider call is bounded by the retry share (deadlineAt ${deadlines.sub_syn_slow} ≤ ${retryBudget})`, typeof deadlines.sub_syn_slow === 'number' && deadlines.sub_syn_slow <= retryBudget)
  ok(`#10: the cursor phase still runs after a slow retry account (scanned ${res.scanned}, truncated ${res.truncated})`, res.outcomes.some((o) => o.uid === 'user_syn_zz') && res.truncated === false)
  ok(`#10: a cursor account's calls are bounded per account too (deadlineAt ${deadlines.sub_syn_zz} ≤ ${20_000 + 15_000})`, deadlines.sub_syn_zz <= 20_000 + 15_000)
})

// architecture (minor) · an ordinary heal commits its audit record atomically with the heal
await safe('arch-heal-audit', async () => {
  const s = makeFakeStore()
  s._set(SUBSCRIPTIONS, 'user_syn_A', activePro())
  const o = await reconcileAccount(s, async (id) => snapOf(id, 'user_syn_A', { status: 'halted' }), 'user_syn_A', MS(T + DAY), RESOLVE)
  const audits = [...s._dump().keys()].filter((k) => k.startsWith('audit_log/'))
  ok(`#arch-heal: the heal happened (${o.from} → ${o.to})`, o.healed === true && o.to === 'halted')
  ok(`#arch-heal: its audit record exists before any route/report step (${JSON.stringify(audits)})`, audits.length === 1 && o.audited === true)
  const doc = audits.length ? (await s.get('audit_log', audits[0].slice('audit_log/'.length)))?.data : null
  ok('#arch-heal: audit record content (billing.reconcile, system, subject = account)', doc?.action === 'billing.reconcile' && doc.actor === 'system' && doc.subject === 'user_syn_A')
  const again = await reconcileAccount(s, async (id) => snapOf(id, 'user_syn_A', { status: 'halted' }), 'user_syn_A', MS(T + DAY), RESOLVE)
  ok('#arch-heal: nothing to heal → no second audit record', again.healed === false && [...s._dump().keys()].filter((k) => k.startsWith('audit_log/')).length === 1)
})

console.log(`\nBilling CR136 remediation tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
