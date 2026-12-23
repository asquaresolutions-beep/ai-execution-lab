#!/usr/bin/env node
// scripts/test-trustseal-billing-retry-recovery.mjs  (TrustSeal Release 1 Stage 1, 2026-12-22)
//
// Owner policy under test (Release 1 only):
//   A. Retry recovery: a renewal / upgrade claim gets PERIOD_MAX_ATTEMPTS (24) provider checks; after
//      that one automatic recheck every 7 days, plus an audited operator recheck. Every path runs the
//      same gate + the same verifier; attempts are never reset; a recheck is idempotent; nothing is
//      granted, extended or recorded as paid without verified evidence; a mismatch stays final.
//   B. Immutable plan-facts records: one create-only record per Razorpay plan id from a successful plan
//      read; never overwritten; a conflicting read opens a review (no verification on that plan id
//      until resolved); a record only prices a claim while the plan entity cannot be read and never
//      replaces the subscription / invoice / payment evidence; plans without a record stay conservative.
//   C1–C12 of the Stage 1 brief, in order. Synthetic ids only; no network (fetch is a local fake), no
//   secrets (synthetic key strings that are never sent anywhere).
//
// Run: node --experimental-strip-types scripts/test-trustseal-billing-retry-recovery.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

globalThis.fetch = async () => { throw new Error('network disabled in test') }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href)
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const PP = await imp('lib/billing/period-payment.ts')
const PF = await imp('lib/billing/plan-facts.ts')
const W = await imp('lib/billing/webhook.ts')
const WR = await imp('lib/billing/writer.ts')
const RC = await imp('lib/billing/reconcile.ts')
const RZ = await imp('lib/billing/razorpay.ts')
const M = await imp('lib/billing/model.ts')
const PAUSE = await imp('lib/billing/pause.ts')

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))

const DAY = 86_400_000
const HOUR = 3_600_000
const T = 1_750_000_000_000
const NOW = T + 21 * DAY // the day after the renewal date (the earned period ends at T + 20d)
const S = (ms) => Math.floor(ms / 1000)
const UID = 'user_syn_rr'
const SUB = 'sub_syn_rr'
// CHANGED (2026-12-22, final completion — plan facts keyed by Razorpay mode): records and review markers are
// now one per (mode, plan id), doc id "<mode>__<planId>" with a `mode` field, and the port's mode comes from
// the server key id PREFIX. This suite runs in synthetic TEST mode: SYN_TEST_KEY (a fake 'rzp_test_' prefix,
// never sent anywhere — fetch is faked) replaces the former prefix-less 'key_syn_local' (now an UNKNOWN mode,
// which records nothing), document ids go through PFID(), seeded records carry mode 'test', and the
// conflict audit id takes the mode. No assertion was removed or weakened; the mode separation itself is
// asserted in scripts/test-trustseal-billing-final-safety.mjs.
const SYN_TEST_KEY = 'rzp_test_synthetic_rr'
process.env.RAZORPAY_KEY_ID = SYN_TEST_KEY
const PFID = (planId) => PF.planFactsDocId('test', planId)
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_bus_m', RAZORPAY_PLAN_BUSINESS_YEARLY: 'plan_syn_bus_y' }
const PRICE = { plan_syn_pro_m: 49900, plan_syn_pro_y: 499000, plan_syn_bus_m: 199900, plan_syn_bus_y: 1999000 }
const LEG = 'plan_syn_pro_m_2023' // an older, unconfigured (grandfathered) plan id
const WEEK = PP.PERIOD_RECHECK_INTERVAL_MS
const MAX = PP.PERIOD_MAX_ATTEMPTS

// ── store: plain document store with an optional failure switch and a write log ──────────────────
function store(rec) {
  const m = new Map(), writes = []; const k = (c, id) => `${c}/${id}`
  const s = {
    name: 'fake', failGet: null, writes,
    _set: (c, id, d) => m.set(k(c, id), clone(d)), _get: (c, id) => clone(m.get(k(c, id))), _has: (c, id) => m.has(k(c, id)),
    _all: (c) => [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: clone(data) })),
    async get(c, id) { if (s.failGet && s.failGet(c)) throw new Error('store unavailable (synthetic)'); const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { writes.push(['set', c, id]); m.set(k(c, id), clone(d)); return id },
    async create(c, id, d) { writes.push(['create', c, id]); if (m.has(k(c, id))) return false; m.set(k(c, id), clone(d)); return true },
    async update(c, id, p) { writes.push(['update', c, id]); m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...clone(p) }) },
    async delete(c, id) { writes.push(['delete', c, id]); m.delete(k(c, id)) },
    async query(c, opts = {}) {
      let rows = s._all(c)
      for (const f of opts.where || []) rows = rows.filter((r) => r.data[f.field] === f.value)
      return opts.limit ? rows.slice(0, opts.limit) : rows
    },
    async increment() { return 0 },
  }
  if (rec) s._set(M.SUBSCRIPTIONS, rec.id, rec)
  return s
}
const recOf = (s, uid = UID) => s._get(M.SUBSCRIPTIONS, uid)

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
const paying = (plan, planId, over = {}) => ({
  id: UID, accountId: UID, plan, interval: 'monthly', status: 'active', razorpayCustomerId: null,
  razorpaySubscriptionId: SUB, razorpayPlanId: planId, currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY,
  cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_rr0', lastEventAt: T - 10 * DAY, updatedAt: T - 10 * DAY, ...over,
})
const pro = (over = {}) => paying('pro', 'plan_syn_pro_m', over)
const biz = (over = {}) => paying('business', 'plan_syn_bus_m', over)
const legacy = (over = {}) => paying('pro', LEG, over)
const intent = (over = {}) => ({ subscriptionId: SUB, accountId: UID, fromPlanId: 'plan_syn_pro_m', toTier: 'business', toInterval: 'monthly', toPlanId: 'plan_syn_bus_m', operationId: 'op_syn_up', createdAt: T, effectiveAt: T + 20 * DAY, ...over })
const snapOf = (over = {}) => ({ subscriptionId: SUB, status: 'active', uid: UID, planId: 'plan_syn_pro_m', currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, cancelAtCycleEnd: false, operationId: null, paidCount: 2, ...over })
const evt = (id, { planId = 'plan_syn_pro_m', at = T + 20 * DAY + HOUR, start = T + 20 * DAY, end = T + 50 * DAY } = {}) => W.parseRazorpayEvent({
  entity: 'event', event: 'subscription.charged', created_at: S(at),
  payload: {
    subscription: { entity: { id: SUB, plan_id: planId, status: 'active', paid_count: 2, current_start: S(start), current_end: S(end), cancel_at_cycle_end: false, notes: { uid: UID } } },
    payment: { entity: { id: 'pay_' + id, amount: PRICE[planId] ?? 49900, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: 'inv_' + id } },
  },
}, id)

// A controllable PeriodVerifier built on the REAL decision (evaluatePeriodPayment). mode:
//   'down' = Razorpay unreachable (unavailable), 'paid' = the claimed period's invoice + payment exist.
function verifier(mode = 'down') {
  const calls = []
  const v = {
    mode, calls,
    verify: async (q, ctx) => {
      calls.push({ q: clone(q), ctx: !!ctx?.planFacts })
      if (v.mode === 'down') return { status: 'unavailable', reason: 'lookup_failed' }
      const plan = PRICE[q.razorpayPlanId] != null ? { id: q.razorpayPlanId, amount: PRICE[q.razorpayPlanId], currency: 'INR', period: 'monthly', intervalCount: 1 } : undefined
      const amt = plan?.amount ?? q.expectedAmountPaise
      const inv = { id: 'inv_syn_rr', status: 'paid', subscriptionId: q.subscriptionId, paymentId: 'pay_syn_rr', amountPaid: amt, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd }
      const pay = { id: 'pay_syn_rr', entity: 'payment', status: v.mode === 'refunded' ? 'refunded' : 'captured', captured: true, invoiceId: 'inv_syn_rr', amount: amt, currency: 'INR', amountRefunded: 0 }
      return PP.evaluatePeriodPayment(q, { subscriptionId: q.subscriptionId, uid: q.uid, planId: q.razorpayPlanId }, [inv], pay, T, plan)
    },
  }
  return v
}
const reconcile = (s, v, now, snap = snapOf()) => RC.reconcileAccount(s, async () => clone(snap), UID, now, { env: ENV, verifyPeriodPayment: v?.verify })
const recheck = (s, v, now, req = {}, snap = snapOf()) => RC.recheckPeriodPayment(s, async () => clone(snap), { uid: UID, operator: 'ops-AA', reason: 'customer reports the renewal was paid', operationId: 'op_syn_rechk_' + now, ...req }, { env: ENV, verifyPeriodPayment: v?.verify, now })
/** Exhaust a pro renewal claim: one reconcile per day from NOW until the budget is spent. Returns the last run time. */
async function exhaust(s, v) {
  let t = NOW
  for (let i = 0; i < MAX; i++) { await reconcile(s, v, t); t += DAY }
  return t - DAY
}
const extended = (d) => d.currentEnd !== T + 20 * DAY || d.lastPeriodVerified != null

ok('pause: PAID_BILLING_PAUSED stays true', PAUSE.PAID_BILLING_PAUSED === true)
ok('pause: in-place upgrade (/upgrade) stays switched off', PAUSE.IN_PLACE_UPGRADE_ENABLED === false)
ok('grace: the 3-day grace policy is unchanged', M.GRACE_MS === 3 * DAY)
ok('constants: initial budget 24 attempts, recheck every 7 days', MAX === 24 && WEEK === 7 * DAY)

// ══ C1. retry exhaustion and weekly recheck timing ═══════════════════════════════════════════════
{
  const v = verifier('down'), s = store(pro())
  const last = await exhaust(s, v)
  let p = recOf(s).periodPending
  ok('C1: 24 daily runs → 24 provider checks, budget spent, still pending (never a mismatch)', v.calls.length === MAX && p.attempts === MAX && p.state === 'pending')
  ok('C1: exhaustion is recorded: exhaustedAt = the 24th attempt, nextRecheckAt = last attempt + 7 days', p.exhaustedAt === last && p.lastAt === last && p.nextRecheckAt === last + WEEK)
  let o
  for (let d = 1; d <= 6; d++) o = await reconcile(s, v, last + d * DAY)
  ok('C1: days 1–6 after exhaustion → no provider call, outcome exhausted', v.calls.length === MAX && o.periodVerification?.outcome === 'exhausted' && recOf(s).periodPending.attempts === MAX)
  o = await reconcile(s, v, last + WEEK - 1)
  ok('C1: 1 ms before the recheck is due → still no call', v.calls.length === MAX && o.periodVerification?.outcome === 'exhausted')
  o = await reconcile(s, v, last + WEEK)
  p = recOf(s).periodPending
  ok('C1: at exactly 7 days → exactly one recheck (attempt 25), still unverified → exhausted, next recheck in 7 more days', v.calls.length === MAX + 1 && p.attempts === MAX + 1 && p.lastAt === last + WEEK && p.nextRecheckAt === last + 2 * WEEK && o.periodVerification?.outcome === 'exhausted')
  await reconcile(s, v, last + WEEK + HOUR)
  ok('C1: the next daily run after a recheck → no call (weekly, not daily)', v.calls.length === MAX + 1)
  v.mode = 'paid'
  o = await reconcile(s, v, last + 2 * WEEK)
  const d = recOf(s)
  ok('C1: the next weekly recheck finds the verified payment → period extended, marker cleared', o.periodVerification?.outcome === 'verified' && d.currentEnd === T + 50 * DAY && d.periodPending == null && d.lastPeriodVerified?.periodEnd === T + 50 * DAY)
  ok('C1: periodRecheckDue is pure and pending-only', PP.periodRecheckDue({ state: 'pending', attempts: MAX, lastAt: 0 }, WEEK) && !PP.periodRecheckDue({ state: 'mismatch', attempts: MAX, lastAt: 0 }, WEEK) && !PP.periodRecheckDue({ state: 'pending', attempts: MAX - 1, lastAt: 0 }, WEEK) && !PP.periodRecheckDue(null, WEEK))
  // the webhook path uses the same timing (a redelivered / new event for the same claim)
  const v2 = verifier('down'), s2 = store(pro())
  const last2 = await exhaust(s2, v2)
  await WR.applyAndUpsert(s2, evt('evt_syn_rr_w1', { at: last2 + DAY }), { env: ENV, verifyPeriodPayment: v2.verify, now: last2 + DAY })
  ok('C1: webhook before the recheck is due → no provider call', v2.calls.length === MAX)
  const r = await WR.applyAndUpsert(s2, evt('evt_syn_rr_w2', { at: last2 + WEEK }), { env: ENV, verifyPeriodPayment: v2.verify, now: last2 + WEEK })
  ok('C1: webhook once the recheck is due → one recheck, reported exhausted with the review detail', v2.calls.length === MAX + 1 && r.periodVerification?.outcome === 'exhausted' && r.periodVerification?.review?.nextRecheckAt === last2 + 2 * WEEK)
  // warning content (cron + webhook): the minimum fields of the brief
  const rv = r.periodVerification.review
  ok('C1: review detail = subscription, plan, affected period, paid-through, attempts, last attempt, next recheck, pending reason', rv.subscriptionId === SUB && rv.planId === 'plan_syn_pro_m' && rv.periodStart === T + 20 * DAY && rv.periodEnd === T + 50 * DAY && rv.paidThrough === T + 20 * DAY && rv.attempts === MAX + 1 && rv.lastAttemptAt === last2 + WEEK && rv.nextRecheckAt === last2 + 2 * WEEK && rv.pendingReason === 'lookup_failed')
  ok('C1: review detail carries no customer / payment data (no email, customer id, amount, invoice or payment id)', !/email|customer|amount|inv_|pay_|key|secret|token/i.test(JSON.stringify(rv)))
  const cron = read('app/api/cron/billing-reconcile/route.ts'), hook = read('app/api/trustseal/webhooks/razorpay/route.ts')
  ok('C1: the cron warning includes the review detail per account; the webhook warning includes it too', /\.\.\.\(pv\.review \?\? \{\}\)/.test(cron) && /periodVerification\.review \? \{ review: periodVerification\.review \}/.test(hook))
  // CHANGED (PR #138 F11): ok reflects incomplete work, plus aggregate labels of unfinished steps only
  ok('C1: the cron response stays aggregate counts only', /NextResponse\.json\(\{ ok: incomplete\.length === 0, scanned, healed, planConflicts, periodVerification, \.\.\.\(incomplete\.length \? \{ incomplete \} : \{\}\) \}, \{ status: failed \? 500 : 200 \}\)/.test(cron))
}

// ══ C2. operator retry with audit identity and reason ════════════════════════════════════════════
{
  const v = verifier('down'), s = store(pro())
  const last = await exhaust(s, v)
  const at = last + DAY // before the weekly recheck: only the operator can trigger one
  const r = await recheck(s, v, at, { operationId: 'op_syn_rechk_c2a' })
  const p = recOf(s).periodPending
  ok('C2: operator recheck past the budget → one provider check, still unverified → exhausted', r.status === 'rechecked' && r.outcome === 'exhausted' && v.calls.length === MAX + 1 && p.attempts === MAX + 1 && p.operatorRechecks === 1)
  const a1 = s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_rechk_c2a', 'request')), a2 = s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_rechk_c2a', 'result'))
  ok('C2: request audit entry: operator identity, reason, operation id, subscription, plan, period, paid-through, attempts before', a1?.action === 'billing.period_recheck_requested' && a1.actor === 'operator:ops-AA' && a1.subject === UID && a1.meta.reason === 'customer reports the renewal was paid' && a1.meta.operationId === 'op_syn_rechk_c2a' && a1.meta.subscriptionId === SUB && a1.meta.planId === 'plan_syn_pro_m' && a1.meta.periodEnd === T + 50 * DAY && a1.meta.paidThrough === T + 20 * DAY && a1.meta.attemptsBefore === MAX && a1.meta.exhausted === true)
  ok('C2: result audit entry: same operator, outcome, attempts after, pending reason, next recheck', a2?.action === 'billing.period_recheck' && a2.actor === 'operator:ops-AA' && a2.ok === false && a2.meta.outcome === 'exhausted' && a2.meta.attemptsAfter === MAX + 1 && a2.meta.pendingReason === 'lookup_failed' && a2.meta.nextRecheckAt === at + WEEK)
  ok('C2: the operator recheck also moves the weekly schedule (nextRecheckAt = this check + 7 days)', p.nextRecheckAt === at + WEEK && p.lastAt === at)
  v.mode = 'paid'
  const r2 = await recheck(s, v, at + HOUR, { operationId: 'op_syn_rechk_c2b', operator: 'ops-BB' })
  ok('C2: operator recheck once the payment is verifiable → verified, extended, audited ok', r2.status === 'rechecked' && r2.outcome === 'verified' && recOf(s).currentEnd === T + 50 * DAY && s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_rechk_c2b', 'result'))?.ok === true && s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_rechk_c2b', 'request'))?.actor === 'operator:ops-BB')
  // refusals: nothing checked, nothing written
  const s3 = store(pro({ periodPending: clone(p) })), v3 = verifier('paid')
  const bad = [
    { operator: '' }, { operator: 'x'.repeat(65) }, { operator: 'ops<script>' }, { reason: 'no' }, { reason: 'x'.repeat(501) },
    { operationId: 'short' }, { operationId: 'op with space 123' }, { uid: '../etc' },
  ]
  let allRefused = true
  for (const b of bad) { const x = await recheck(s3, v3, at, { operationId: 'op_syn_rechk_bad', ...b }); allRefused &&= x.status === 'refused' && x.refusal === 'invalid_request' }
  ok('C2: missing / malformed operator, reason, operation id or uid → refused, no provider call, no write', allRefused && v3.calls.length === 0 && s3.writes.length === 0)
  const noV = await RC.recheckPeriodPayment(s3, async () => snapOf(), { uid: UID, operator: 'ops-AA', reason: 'retry please', operationId: 'op_syn_rechk_nov' }, { env: ENV, now: at })
  ok('C2: no verifier configured → refused (fail-closed), nothing written', noV.refusal === 'no_verifier' && s3.writes.length === 0)
  const s4 = store(pro())
  ok('C2: a record without a pending claim → refused not_pending', (await recheck(s4, v3, at, { operationId: 'op_syn_rechk_np' })).refusal === 'not_pending' && v3.calls.length === 0)
  const s5 = store(pro({ periodPending: { ...clone(p), state: 'mismatch', reason: 'payment_failed_or_refunded' } }))
  const mm = await recheck(s5, v3, at, { operationId: 'op_syn_rechk_mm' })
  ok('C2: a mismatch is final → refused mismatch_final, no provider call, marker unchanged', mm.refusal === 'mismatch_final' && v3.calls.length === 0 && recOf(s5).periodPending.state === 'mismatch')
  // CHANGED (2026-12-22, final completion): the marker copied from s now carries lastOperatorRecheckAt = at
  // (the new per-claim operator cooldown), which would refuse these two at the same instant with
  // 'cooldown' before reaching the path under test. They copy the marker WITHOUT that field; the cooldown
  // itself is asserted in scripts/test-trustseal-billing-final-safety.mjs.
  const pNoCooldown = (() => { const x = clone(p); delete x.lastOperatorRecheckAt; return x })()
  const s6 = store(pro({ periodPending: clone(pNoCooldown) }))
  const cc = await recheck(s6, v3, at, { operationId: 'op_syn_rechk_cc' }, snapOf({ currentStart: T + 50 * DAY, currentEnd: T + 80 * DAY }))
  ok('C2: the snapshot now claims a DIFFERENT period → refused claim_changed (the sweep handles it), no provider call, audited', cc.refusal === 'claim_changed' && v3.calls.length === 0 && recOf(s6).currentEnd === T + 20 * DAY && s6._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_rechk_cc', 'result'))?.meta.refusal === 'claim_changed')
  const s7 = store(pro({ periodPending: clone(pNoCooldown) }))
  const nf = await RC.recheckPeriodPayment(s7, async () => { throw new Error('timeout (synthetic)') }, { uid: UID, operator: 'ops-AA', reason: 'retry please', operationId: 'op_syn_rechk_fe' }, { env: ENV, verifyPeriodPayment: v3.verify, now: at })
  ok('C2: the snapshot cannot be read → refused fetch_error, record unchanged', nf.refusal === 'fetch_error' && v3.calls.length === 0 && JSON.stringify(recOf(s7)) === JSON.stringify(pro({ periodPending: clone(pNoCooldown) })))
  const route = read('app/api/admin/billing/period-recheck/route.ts')
  ok('C2: admin route: POST only, requireAdmin before anything else (401), production verifier + snapshot fetcher', /export async function POST/.test(route) && !/export async function (GET|PUT|PATCH|DELETE)/.test(route) && /const auth = requireAdmin\(req\)\s*\n\s*if \(!auth\.ok\) return NextResponse\.json\(\{ error: 'unauthorized' \}, \{ status: 401 \}\)/.test(route) && /recheckPeriodPayment\(getStore\(\), fetchSubscriptionSnapshot,/.test(route) && /verifyPeriodPayment: verifyPeriodPaymentWithRazorpay/.test(route))
}

// ══ C3. both retry mechanisms use the same verification path ════════════════════════════════════
{
  const v = verifier('down'), s = store(pro())
  const last = await exhaust(s, v)
  const dailyQ = v.calls[MAX - 1]
  await reconcile(s, v, last + WEEK) // automatic weekly recheck
  const weeklyQ = v.calls[MAX]
  await recheck(s, v, last + WEEK + DAY, { operationId: 'op_syn_rechk_c3' }) // operator recheck
  const opQ = v.calls[MAX + 1]
  ok('C3: daily retry, weekly recheck and operator recheck call the SAME verifier with the SAME query', v.calls.length === MAX + 2 && JSON.stringify(weeklyQ.q) === JSON.stringify(dailyQ.q) && JSON.stringify(opQ.q) === JSON.stringify(dailyQ.q))
  const vw = verifier('down')
  await WR.applyAndUpsert(store(pro()), evt('evt_syn_rr_c3w'), { env: ENV, verifyPeriodPayment: vw.verify, now: NOW })
  ok('C3: every path (webhook, daily, weekly, operator) hands the verifier the plan-facts port', dailyQ.ctx && weeklyQ.ctx && opQ.ctx && vw.calls[0]?.ctx === true && JSON.stringify({ ...vw.calls[0].q, invoiceId: null, paymentId: null }) === JSON.stringify({ ...dailyQ.q, invoiceId: null, paymentId: null }))
  const rc = read('lib/billing/reconcile.ts')
  const fn = rc.slice(rc.indexOf('export async function recheckPeriodPayment'))
  ok('C3: the operator path goes through reconcileSubscription → periodClaim → gatePeriodPayment (no separate verifier)', /reconcileSubscription\(local, snap, now, opts\)/.test(fn) && /gatePeriodPayment\(local, r\.next, \{ verify: opts\.verifyPeriodPayment,[^}]*force: true/.test(fn) && !/evaluatePeriodPayment|fetchPlanEntity|listSubscriptionInvoices/.test(fn))
  // the real client: the same Razorpay reads (GETs only) on the automatic and the operator path
  const realFetch = globalThis.fetch
  process.env.RAZORPAY_KEY_ID = SYN_TEST_KEY; process.env.RAZORPAY_KEY_SECRET = 'syn_local_only'
  try {
    const calls = fakeRazorpay({ plan: 'timeout', invoice: false })
    const s2 = store(pro())
    const rz = { verify: RZ.verifyPeriodPaymentWithRazorpay }
    for (let i = 0, t = NOW; i < MAX; i++, t += DAY) await reconcile(s2, rz, t)
    const lastAt = recOf(s2).periodPending.lastAt
    calls.length = 0
    await reconcile(s2, rz, lastAt + WEEK)
    const weekly = calls.slice(); calls.length = 0
    await recheck(s2, rz, lastAt + WEEK + DAY, { operationId: 'op_syn_rechk_c3rz' })
    const operator = calls.slice()
    ok('C3: real client: weekly and operator rechecks make the identical read-only Razorpay requests', weekly.length > 0 && JSON.stringify(weekly) === JSON.stringify(operator) && [...weekly, ...operator].every((c) => c.method === 'GET'))
  } finally { globalThis.fetch = realFetch; process.env.RAZORPAY_KEY_ID = SYN_TEST_KEY; delete process.env.RAZORPAY_KEY_SECRET }
}

// ══ C4. retry idempotency ═══════════════════════════════════════════════════════════════════════
{
  const v = verifier('down'), s = store(pro())
  const last = await exhaust(s, v)
  const at = last + DAY
  const r1 = await recheck(s, v, at, { operationId: 'op_syn_rechk_c4' })
  const after1 = recOf(s)
  const r2 = await recheck(s, v, at + HOUR, { operationId: 'op_syn_rechk_c4' })
  ok('C4: the same operation id twice → the second is a duplicate: no provider call, record unchanged, first outcome reported', r1.status === 'rechecked' && r2.status === 'duplicate' && r2.previous?.outcome === 'exhausted' && r2.previous?.at === at && v.calls.length === MAX + 1 && JSON.stringify(recOf(s)) === JSON.stringify(after1))
  const [c1, c2] = await Promise.all([recheck(s, v, at + 2 * HOUR, { operationId: 'op_syn_rechk_c4b' }), recheck(s, v, at + 2 * HOUR, { operationId: 'op_syn_rechk_c4b' })])
  ok('C4: two concurrent requests with the same operation id → exactly one recheck', [c1.status, c2.status].sort().join() === 'duplicate,rechecked' && v.calls.length === MAX + 2)
  const s2 = store(pro()), v2 = verifier('down')
  const last2 = await exhaust(s2, v2)
  await reconcile(s2, v2, last2 + WEEK); await reconcile(s2, v2, last2 + WEEK); await reconcile(s2, v2, last2 + WEEK + 1)
  ok('C4: repeated cron runs at the due instant → one weekly recheck', v2.calls.length === MAX + 1 && recOf(s2).periodPending.attempts === MAX + 1)
  const s3 = store(pro()), v3 = verifier('down')
  await WR.applyAndUpsert(s3, evt('evt_syn_rr_dup'), { env: ENV, verifyPeriodPayment: v3.verify, now: NOW })
  const memo = new Map()
  const cur = recOf(s3), next = W.reconcileSubscription(cur, snapOf(), NOW, { env: ENV }).next
  await PP.gatePeriodPayment(cur, next, { verify: v3.verify, now: NOW, env: ENV, memo, force: true })
  await PP.gatePeriodPayment(cur, next, { verify: v3.verify, now: NOW, env: ENV, memo, force: true })
  const sv = store(pro()), vv = verifier('down')
  const lv = await exhaust(sv, vv)
  vv.mode = 'paid'
  const f1 = await recheck(sv, vv, lv + DAY, { operationId: 'op_syn_rechk_c4v' })
  const f2 = await recheck(sv, vv, lv + DAY + HOUR, { operationId: 'op_syn_rechk_c4v' })
  ok('C4: the same operation id after a VERIFIED recheck → duplicate (first outcome verified), no further call', f1.outcome === 'verified' && f2.status === 'duplicate' && f2.previous?.outcome === 'verified' && vv.calls.length === MAX + 1)
  ok('C4: a forced check is still memoised within one run (one provider call per query)', v3.calls.length === 2)
}

// ══ C5. attempt history preserved ═══════════════════════════════════════════════════════════════
{
  const v = verifier('down'), s = store(pro())
  await WR.applyAndUpsert(s, evt('evt_syn_rr_h1', { at: NOW - HOUR }), { env: ENV, verifyPeriodPayment: v.verify, now: NOW - HOUR })
  const first = recOf(s).periodPending
  let t = NOW
  for (let i = 1; i < MAX; i++) { await reconcile(s, v, t); t += DAY }
  const ex = recOf(s).periodPending
  const seq = []
  await reconcile(s, v, ex.lastAt + WEEK); seq.push(recOf(s).periodPending)
  await recheck(s, v, ex.lastAt + WEEK + DAY, { operationId: 'op_syn_rechk_c5' }); seq.push(recOf(s).periodPending)
  await reconcile(s, v, ex.lastAt + 2 * WEEK + DAY); seq.push(recOf(s).periodPending)
  ok('C5: first attempt time, event id and exhaustion time never change across rechecks', [ex, ...seq].every((p) => p.firstAt === first.firstAt && p.eventId === 'evt_syn_rr_h1' && (p === ex || p.exhaustedAt === ex.exhaustedAt)))
  ok('C5: attempts only grow (24 → 25 weekly → 26 operator → 27 weekly); nothing resets them', ex.attempts === MAX && seq.map((p) => p.attempts).join() === [MAX + 1, MAX + 2, MAX + 3].join())
  ok('C5: the operator count is kept and only grows', seq[0].operatorRechecks == null && seq[1].operatorRechecks === 1 && seq[2].operatorRechecks === 1)
  ok('C5: claim identity kept (subscription, kind, plan id, period)', seq.every((p) => p.subscriptionId === SUB && p.kind === 'renewal' && p.planId === 'plan_syn_pro_m' && p.periodStart === T + 20 * DAY && p.periodEnd === T + 50 * DAY))
  ok('C5: an operator recheck before exhaustion does not mark exhaustion or skip the remaining budget', (() => { const x = PP.applyPeriodCheck(pro({ periodPending: { ...first, attempts: 3 } }), W.reconcileSubscription(pro(), snapOf(), NOW, { env: ENV }).next, PP.periodClaim(pro(), W.reconcileSubscription(pro(), snapOf(), NOW, { env: ENV }).next, { env: ENV }), { status: 'unavailable', reason: 'lookup_failed' }, { now: NOW, attempted: true, operator: true }); return x.outcome === 'pending' && x.next.periodPending.attempts === 4 && x.next.periodPending.exhaustedAt == null && x.next.periodPending.operatorRechecks === 1 })())
}

// ══ C6. no unauthorized entitlement grant or period extension ════════════════════════════════════
{
  const v = verifier('down'), s = store(pro())
  const last = await exhaust(s, v)
  for (let w = 1; w <= 4; w++) await reconcile(s, v, last + w * WEEK)
  for (let k = 0; k < 3; k++) await recheck(s, v, last + 4 * WEEK + (k + 1) * HOUR, { operationId: 'op_syn_rechk_c6_' + k })
  const d = recOf(s)
  ok('C6: 24 retries + 4 weekly + 3 operator rechecks, all unverified → paid period NOT extended, nothing recorded as paid', !extended(d) && d.status === 'active' && d.plan === 'pro' && d.periodPending.state === 'pending')
  ok('C6: access still ends with the earned period + the unchanged 3-day grace', M.deriveEntitlement(d, T + 20 * DAY + 3 * DAY - 1).plan === 'pro' && M.deriveEntitlement(d, T + 20 * DAY + 3 * DAY + 1).plan === 'free')
  // an upgrade claim: recheck never raises to Business without verified evidence
  const su = store(pro({ upgradeIntent: intent() })), vu = verifier('down')
  const up = snapOf({ planId: 'plan_syn_bus_m' })
  for (let i = 0, t = NOW; i < MAX; i++, t += DAY) await reconcile(su, vu, t, up)
  const r = await recheck(su, vu, NOW + MAX * DAY, { operationId: 'op_syn_rechk_c6up' }, up)
  ok('C6: an exhausted upgrade claim rechecked by an operator, unverified → stays Pro, not extended, intent kept', r.outcome === 'exhausted' && recOf(su).plan === 'pro' && !extended(recOf(su)) && recOf(su).upgradeIntent?.operationId === 'op_syn_up')
  // catalog-only "evidence" is never accepted on a recheck (B1 guard holds on the forced path)
  const sc = store(pro()), vc = verifier('down')
  for (let i = 0, t = NOW; i < MAX; i++, t += DAY) await reconcile(sc, vc, t)
  const catalog = { verify: async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: 'inv_x', paymentId: 'pay_x', amount: 49900, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: T, priceSource: 'catalog' } }) }
  const rcat = await recheck(sc, catalog, NOW + MAX * DAY, { operationId: 'op_syn_rechk_c6cat' })
  ok('C6: a recheck whose evidence is priced only by the catalog → not verified, not extended', rcat.outcome !== 'verified' && !extended(recOf(sc)))
  // a genuine mismatch found by a weekly recheck is final (no further checks)
  const sm = store(pro()), vm = verifier('down')
  const lm = await exhaust(sm, vm)
  vm.mode = 'refunded'
  await reconcile(sm, vm, lm + WEEK)
  const n = vm.calls.length
  await reconcile(sm, vm, lm + 2 * WEEK)
  ok('C6: a weekly recheck that finds a refunded payment → mismatch, final (no further rechecks), not extended', recOf(sm).periodPending.state === 'mismatch' && vm.calls.length === n && !extended(recOf(sm)))
  const s0 = store(pro()), v0 = verifier('refunded')
  await reconcile(s0, v0, NOW); await reconcile(s0, v0, NOW + DAY); await reconcile(s0, v0, NOW + WEEK + DAY)
  ok('C6: a mismatch found on attempt 1 → no further provider call on later daily / weekly runs', v0.calls.length === 1 && recOf(s0).periodPending.state === 'mismatch' && recOf(s0).periodPending.attempts === 1)
}

// ── a local fake Razorpay (no network): subscription, plan, invoices, payment ─────────────────────
function fakeRazorpay({ subPlan = 'plan_syn_pro_m', plan = 'ok', planAmount, planPeriod = 'monthly', invoice = true, paid, refunded = 0 } = {}) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url)); calls.push({ method: init.method ?? 'GET', path: u.pathname })
    const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
    if (u.hostname !== 'api.razorpay.com') throw new Error('unexpected host')
    if (u.pathname === '/v1/subscriptions/' + SUB) return J({ id: SUB, entity: 'subscription', status: 'active', plan_id: subPlan, notes: { uid: UID }, current_start: S(T + 20 * DAY), current_end: S(T + 50 * DAY) })
    if (u.pathname.startsWith('/v1/plans/')) {
      const id = decodeURIComponent(u.pathname.slice(10))
      if (plan === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      if (plan === '500') return J({ error: { code: 'SERVER_ERROR' } }, 500)
      if (plan === '404') return J({ error: { code: 'BAD_REQUEST_ERROR' } }, 404)
      return J({ id, entity: 'plan', period: planPeriod, interval: 1, item: { amount: planAmount ?? PRICE[id] ?? 39900, currency: 'INR' } })
    }
    if (u.pathname === '/v1/invoices') {
      const amt = paid ?? PRICE[subPlan] ?? 39900
      const items = invoice ? [{ id: 'inv_syn_rz', entity: 'invoice', status: 'paid', subscription_id: SUB, payment_id: 'pay_syn_rz', amount_paid: amt, currency: 'INR', billing_start: S(T + 20 * DAY), billing_end: S(T + 50 * DAY) }] : []
      return J({ entity: 'collection', count: items.length, items })
    }
    if (u.pathname === '/v1/payments/pay_syn_rz') return J({ id: 'pay_syn_rz', entity: 'payment', status: refunded ? 'refunded' : 'captured', captured: true, invoice_id: 'inv_syn_rz', amount: paid ?? PRICE[subPlan] ?? 39900, currency: 'INR', amount_refunded: refunded })
    return J({}, 404)
  }
  return calls
}
const facts = (id, o = {}) => ({ id, amount: PRICE[id] ?? 39900, currency: 'INR', period: 'monthly', intervalCount: 1, ...o })
const prov = { endpoint: 'GET /v1/plans/:id', via: 'period_verification', subscriptionId: SUB, kind: 'renewal' }
async function withRazorpay(o, fn) {
  const realFetch = globalThis.fetch
  process.env.RAZORPAY_KEY_ID = SYN_TEST_KEY; process.env.RAZORPAY_KEY_SECRET = 'syn_local_only' // synthetic, never sent anywhere
  try { const calls = fakeRazorpay(o); return await fn(calls) } finally { globalThis.fetch = realFetch; process.env.RAZORPAY_KEY_ID = SYN_TEST_KEY; delete process.env.RAZORPAY_KEY_SECRET }
}
const RZV = { verify: RZ.verifyPeriodPaymentWithRazorpay }

// ══ C7. plan-facts record: create-only ══════════════════════════════════════════════════════════
{
  const s = store(), port = PF.storePlanFacts(s)
  ok('C7: first complete read → created', await port.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov }) === 'created')
  const first = s._get(M.PLAN_FACTS, PFID('plan_syn_pro_m'))
  ok('C7: record = plan id, amount, currency, period, interval, retrieval time, source + provenance', first.planId === 'plan_syn_pro_m' && first.amount === 49900 && first.currency === 'INR' && first.period === 'monthly' && first.intervalCount === 1 && first.retrievedAt === T && first.source === 'razorpay_plan_api' && first.provenance.via === 'period_verification' && first.provenance.subscriptionId === SUB)
  ok('C7: the same facts read again → unchanged; the record (incl. its first retrieval time) is not rewritten', await port.record(facts('plan_syn_pro_m'), { retrievedAt: T + DAY, provenance: prov }) === 'unchanged' && JSON.stringify(s._get(M.PLAN_FACTS, PFID('plan_syn_pro_m'))) === JSON.stringify(first))
  ok('C7: the port never uses set / update / delete on a record (create-only)', s.writes.every(([op, c]) => op === 'create' || c !== M.PLAN_FACTS))
  ok('C7: incomplete facts (amount / currency / period / interval missing or invalid) → invalid, nothing stored', (await Promise.all([
    port.record(facts('plan_syn_a', { amount: null }), { retrievedAt: T, provenance: prov }), port.record(facts('plan_syn_b', { amount: 0 }), { retrievedAt: T, provenance: prov }),
    port.record(facts('plan_syn_c', { currency: null }), { retrievedAt: T, provenance: prov }), port.record(facts('plan_syn_d', { period: null }), { retrievedAt: T, provenance: prov }),
    port.record(facts('plan_syn_e', { intervalCount: 0 }), { retrievedAt: T, provenance: prov }), port.record(facts('plan/../x'), { retrievedAt: T, provenance: prov }),
  ])).every((x) => x === 'invalid') && s._all(M.PLAN_FACTS).length === 1)
  const [a, b] = await Promise.all([port.record(facts('plan_syn_pro_y', { period: 'yearly' }), { retrievedAt: T, provenance: prov }), port.record(facts('plan_syn_pro_y', { period: 'yearly' }), { retrievedAt: T + 1, provenance: prov })])
  ok('C7: concurrent first reads → exactly one created, the other unchanged', [a, b].sort().join() === 'created,unchanged')
  // the production verifier records a successful live read; a failed read records nothing
  await withRazorpay({}, async () => {
    const s2 = store(pro())
    await reconcile(s2, RZV, NOW)
    const r = s2._get(M.PLAN_FACTS, PFID('plan_syn_pro_m'))
    ok('C7: real client: a successful plan read during verification creates the record (provenance: period_verification, this subscription)', r?.amount === 49900 && r.provenance.via === 'period_verification' && r.provenance.subscriptionId === SUB && r.provenance.kind === 'renewal' && recOf(s2).lastPeriodVerified?.priceSource === 'plan')
  })
  await withRazorpay({}, async () => {
    const s4 = store(pro())
    await WR.applyAndUpsert(s4, evt('evt_syn_rr_c7w'), { env: ENV, verifyPeriodPayment: RZ.verifyPeriodPaymentWithRazorpay, now: NOW })
    ok('C7: real client, webhook path: a successful plan read creates the record too (same port as reconcile)', s4._get(M.PLAN_FACTS, PFID('plan_syn_pro_m'))?.provenance.via === 'period_verification' && s4._get(M.PLAN_FACTS, PFID('plan_syn_pro_m'))?.amount === 49900) // (the webhook's own invoice reference is not in this fake listing: the claim itself stays pending)
  })
  await withRazorpay({ plan: 'timeout' }, async () => {
    const s3 = store(pro())
    await WR.applyAndUpsert(s3, evt('evt_syn_rr_c7'), { env: ENV, verifyPeriodPayment: RZ.verifyPeriodPaymentWithRazorpay, now: NOW })
    ok('C7: a failed plan read (webhook amounts present) → no record is created from webhook or snapshot data', s3._all(M.PLAN_FACTS).length === 0 && recOf(s3).periodPending?.state === 'pending')
  })
}

// ══ C8. conflicting plan facts ══════════════════════════════════════════════════════════════════
{
  const s = store(pro()), port = PF.storePlanFacts(s)
  await port.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  const w = await port.record(facts('plan_syn_pro_m', { amount: 59900 }), { retrievedAt: T + DAY, provenance: prov })
  const rv = s._get(M.PLAN_FACTS_REVIEW, PFID('plan_syn_pro_m'))
  ok('C8: a different read of the same plan id → conflict; the stored record is NOT overwritten', w === 'conflict' && s._get(M.PLAN_FACTS, PFID('plan_syn_pro_m')).amount === 49900)
  ok('C8: a review marker holds both facts (recorded vs seen) and when', rv?.reason === 'facts_differ' && rv.recorded.amount === 49900 && rv.seen.amount === 59900 && rv.detectedAt === T + DAY)
  const au = s._get(M.AUDIT_LOG, PF.planFactsConflictAuditId('plan_syn_pro_m', facts('plan_syn_pro_m', { amount: 59900 }), 'test'))
  ok('C8: a deterministic audit entry is written (billing.plan_facts_conflict, no customer data)', au?.action === 'billing.plan_facts_conflict' && au.subject === 'plan_syn_pro_m' && !/email|customer/i.test(JSON.stringify(au)))
  await port.record(facts('plan_syn_pro_m', { amount: 69900 }), { retrievedAt: T + 2 * DAY, provenance: prov })
  ok('C8: a later different read never replaces the first review marker', s._get(M.PLAN_FACTS_REVIEW, PFID('plan_syn_pro_m')).seen.amount === 59900)
  const sr = store(), prr = PF.storePlanFacts(sr)
  await prr.record(facts('plan_syn_pro_y', { period: 'yearly' }), { retrievedAt: T, provenance: prov })
  await Promise.all([prr.record(facts('plan_syn_pro_y', { period: 'yearly', amount: 1 }), { retrievedAt: T + 1, provenance: prov }), prr.record(facts('plan_syn_pro_y', { period: 'yearly', amount: 2 }), { retrievedAt: T + 2, provenance: prov })])
  ok('C8: two concurrent conflicting reads → one review marker (the first; never replaced), an audit entry for each variant, record intact', sr._get(M.PLAN_FACTS_REVIEW, PFID('plan_syn_pro_y'))?.seen.amount === 1 && sr._all(M.AUDIT_LOG).length === 2 && sr._get(M.PLAN_FACTS, PFID('plan_syn_pro_y')).amount === PRICE.plan_syn_pro_y)
  ok('C8: while the review is open, read → conflict and even the original facts read → conflict', (await port.read('plan_syn_pro_m')).status === 'conflict' && await port.record(facts('plan_syn_pro_m'), { retrievedAt: T + 3 * DAY, provenance: prov }) === 'conflict')
  await withRazorpay({ planAmount: 59900, paid: 59900 }, async () => {
    await reconcile(s, RZV, NOW)
    const d = recOf(s)
    ok('C8: verification on a plan id under review → pending plan_facts_conflict: not extended, not a mismatch', !extended(d) && d.periodPending?.state === 'pending' && d.periodPending?.reason === 'plan_facts_conflict')
  })
  await withRazorpay({ plan: 'timeout' }, async () => {
    const s2 = store(pro()); s2._set(M.PLAN_FACTS_REVIEW, PFID('plan_syn_pro_m'), rv); s2._set(M.PLAN_FACTS, PFID('plan_syn_pro_m'), s._get(M.PLAN_FACTS, PFID('plan_syn_pro_m')))
    await reconcile(s2, RZV, NOW)
    ok('C8: plan entity down + record under review → the record is not used: pending plan_facts_conflict', !extended(recOf(s2)) && recOf(s2).periodPending?.reason === 'plan_facts_conflict')
  })
  const s3 = store(); s3._set(M.PLAN_FACTS, PFID('plan_syn_bad'), { planId: 'plan_syn_bad', mode: 'test', amount: 'x', source: 'razorpay_plan_api', retrievedAt: T })
  const p3 = PF.storePlanFacts(s3)
  ok('C8: a malformed stored record is never used → conflict (record_malformed); a later read opens a review', (await p3.read('plan_syn_bad')).status === 'conflict' && await p3.record(facts('plan_syn_bad'), { retrievedAt: T, provenance: prov }) === 'conflict' && s3._get(M.PLAN_FACTS_REVIEW, PFID('plan_syn_bad'))?.reason === 'record_malformed')
}

// ══ C9. plan association changes ════════════════════════════════════════════════════════════════
{
  const seed = (s) => s._set(M.PLAN_FACTS, PFID('plan_syn_pro_m'), { planId: 'plan_syn_pro_m', mode: 'test', amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1, retrievedAt: T, source: 'razorpay_plan_api', provenance: prov })
  await withRazorpay({ plan: 'timeout', subPlan: 'plan_syn_pro_y' }, async () => {
    const s = store(pro()); seed(s)
    await reconcile(s, RZV, NOW)
    ok('C9: Razorpay now associates the subscription with ANOTHER plan → mismatch (plan), the stored facts of the old plan never verify it', recOf(s).periodPending?.state === 'mismatch' && recOf(s).periodPending?.reason === 'plan' && !extended(recOf(s)))
  })
  await withRazorpay({ plan: 'timeout', subPlan: 'plan_syn_pro_m_2022' }, async () => {
    const s = store(paying('pro', 'plan_syn_pro_m_2022')); seed(s)
    await reconcile(s, RZV, NOW, snapOf({ planId: 'plan_syn_pro_m_2022' }))
    ok('C9: a record exists only for a DIFFERENT plan id → not used for this claim: pending (contract price unavailable)', recOf(s).periodPending?.reason === 'contract_price_unavailable' && !extended(recOf(s)))
  })
  await withRazorpay({ plan: 'timeout', invoice: false }, async () => {
    const s = store(pro()); seed(s)
    await reconcile(s, RZV, NOW)
    ok('C9: plan facts alone never establish entitlement: no invoice for the period → pending, not extended', recOf(s).periodPending?.reason === 'invoice_missing_for_period' && !extended(recOf(s)))
  })
  await withRazorpay({ plan: 'timeout', refunded: 49900 }, async () => {
    const s = store(pro()); seed(s)
    await reconcile(s, RZV, NOW)
    ok('C9: plan facts + a refunded payment → mismatch, not extended', recOf(s).periodPending?.state === 'mismatch' && !extended(recOf(s)))
  })
  ok('C9: resolvePlanFacts: a live read of a different plan id is never recorded under the claimed id', await (async () => { const s = store(); const r = await PF.resolvePlanFacts(facts('plan_syn_other'), 'plan_syn_pro_m', PF.storePlanFacts(s), { now: T, subscriptionId: SUB, kind: 'renewal' }); return r.source === 'live' && s._all(M.PLAN_FACTS).length === 0 })())
}

// ══ C10. unknown historical plan ids ════════════════════════════════════════════════════════════
{
  await withRazorpay({ plan: 'timeout', subPlan: LEG }, async () => {
    const s = store(legacy())
    await reconcile(s, RZV, NOW, snapOf({ planId: LEG }))
    ok('C10: an older plan id with no record and the plan entity down → pending (contract_price_unavailable), never the catalog', recOf(s).periodPending?.reason === 'contract_price_unavailable' && !extended(recOf(s)))
  })
  await withRazorpay({ plan: '404', subPlan: LEG }, async () => {
    const s = store(legacy()); s._set(M.PLAN_FACTS, PFID(LEG), { planId: LEG, mode: 'test', amount: 39900, currency: 'INR', period: 'monthly', intervalCount: 1, retrievedAt: T, source: 'razorpay_plan_api', provenance: prov })
    await reconcile(s, RZV, NOW, snapOf({ planId: LEG }))
    ok('C10: Razorpay says the plan does not exist (404) → the record is NOT substituted: pending', recOf(s).periodPending?.state === 'pending' && !extended(recOf(s)))
  })
  // inventory + backfill (fakes only)
  const s = store()
  s._set(M.SUBSCRIPTIONS, 'u1', { ...pro(), id: 'u1' }); s._set(M.SUBSCRIPTIONS, 'u2', { ...legacy(), id: 'u2' }); s._set(M.SUBSCRIPTIONS, 'u3', { ...legacy(), id: 'u3', status: 'past_due' })
  s._set(M.SUBSCRIPTIONS, 'u4', { ...pro(), id: 'u4', status: 'expired', razorpayPlanId: 'plan_syn_gone' }); s._set(M.SUBSCRIPTIONS, 'u5', { ...pro(), id: 'u5', razorpayPlanId: null }); s._set(M.SUBSCRIPTIONS, 'u6', { ...pro(), id: 'u6', razorpayPlanId: 'bad/id' })
  const port = PF.storePlanFacts(s)
  await port.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  const inv = await PF.inventoryPlanFacts(s, port, { configuredPlanIds: Object.values(ENV) })
  const row = (id) => inv.plans.find((p) => p.planId === id)
  ok('C10: inventory lists every plan id of renewable subscriptions + every configured plan id, with coverage', row(LEG)?.subscriptions === 2 && row(LEG)?.coverage === 'missing' && !row(LEG)?.configured && row('plan_syn_pro_m')?.coverage === 'recorded' && row('plan_syn_bus_y')?.configured && row('plan_syn_bus_y')?.subscriptions === 0 && !row('plan_syn_gone'))
  ok('C10: inventory reports subscriptions without / with an invalid plan id, and is not complete', inv.withoutPlanId === 1 && inv.invalidPlanIds === 1 && inv.complete === false)
  ok('C10: inventory output carries counts and plan ids only (no account ids)', !/u[1-6]\b|user_syn/.test(JSON.stringify(inv)))
  const fetched = []
  const res = await PF.backfillPlanFacts(inv, port, async (id) => { fetched.push(id); return id === 'plan_syn_bus_y' ? 'not_found' : id === 'plan_syn_bus_m' ? 'error' : facts(id, id.endsWith('_y') ? { period: 'yearly' } : {}) }, () => T + DAY)
  const by = Object.fromEntries(res.map((r) => [r.planId, r.result]))
  ok('C10: backfill reads only uncovered plan ids, records successful reads create-only, reports not_found / lookup_failed', !fetched.includes('plan_syn_pro_m') && by['plan_syn_pro_m'] === 'skipped_recorded' && by[LEG] === 'created' && by['plan_syn_bus_y'] === 'not_found' && by['plan_syn_bus_m'] === 'lookup_failed' && s._get(M.PLAN_FACTS, PFID(LEG))?.provenance.via === 'backfill')
  const inv2 = await PF.inventoryPlanFacts(s, port, { configuredPlanIds: Object.values(ENV) })
  ok('C10: after the backfill the remaining gaps are still reported (not complete until every plan id is covered)', inv2.complete === false && inv2.plans.filter((p) => p.coverage !== 'recorded').map((p) => p.planId).sort().join() === 'plan_syn_bus_m,plan_syn_bus_y')
  await withRazorpay({ plan: 'timeout', subPlan: LEG }, async () => {
    const s2 = store(legacy()); s2._set(M.PLAN_FACTS, PFID(LEG), s._get(M.PLAN_FACTS, PFID(LEG)))
    await reconcile(s2, RZV, NOW, snapOf({ planId: LEG }))
    ok('C10: once backfilled, the older plan renews during a plan-entity outage (priced by its record)', recOf(s2).currentEnd === T + 50 * DAY && recOf(s2).lastPeriodVerified?.priceSource === 'plan_record' && recOf(s2).lastPeriodVerified?.amount === 39900)
  })
  const sc = store(); const pc = PF.storePlanFacts(sc)
  await pc.record(facts(LEG), { retrievedAt: T, provenance: prov }); await pc.record(facts(LEG, { amount: 1 }), { retrievedAt: T, provenance: prov })
  const bc = await PF.backfillPlanFacts(await PF.inventoryPlanFacts(sc, pc, { configuredPlanIds: [LEG] }), pc, async () => { throw new Error('must not be called') })
  ok('C10: backfill skips a plan id under review (no read, no write)', bc.length === 1 && bc[0].result === 'skipped_conflict')
}

// ══ C11. plan entity unavailable during an outage ═══════════════════════════════════════════════
{
  const seed = (s, o = {}) => s._set(M.PLAN_FACTS, PFID('plan_syn_pro_m'), { planId: 'plan_syn_pro_m', mode: 'test', amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1, retrievedAt: T, source: 'razorpay_plan_api', provenance: prov, ...o })
  for (const mode of ['timeout', '500']) {
    await withRazorpay({ plan: mode }, async () => {
      const s = store(pro()); seed(s)
      await reconcile(s, RZV, NOW)
      const e = recOf(s).lastPeriodVerified
      ok(`C11: plan entity ${mode} + a record → verified on the record, with the full invoice + payment evidence`, recOf(s).currentEnd === T + 50 * DAY && e?.priceSource === 'plan_record' && e.invoiceId === 'inv_syn_rz' && e.paymentId === 'pay_syn_rz' && e.subscriptionId === SUB && e.planId === 'plan_syn_pro_m')
    })
  }
  await withRazorpay({ plan: 'timeout' }, async () => {
    const s = store(pro()); seed(s); s.failGet = (c) => c === M.PLAN_FACTS || c === M.PLAN_FACTS_REVIEW
    await reconcile(s, RZV, NOW)
    // CHANGED 2026-12-23 (PR #138 N3): the plan-facts review marker is unreadable here too, so the claim is now
    // held fail-closed as plan_facts_conflict (was contract_price_unavailable); still pending, never extended
    ok('C11: plan entity down AND the record store failing → contained: pending (plan_facts_conflict: review state unreadable, fail closed), not extended', recOf(s).periodPending?.state === 'pending' && recOf(s).periodPending?.reason === 'plan_facts_conflict' && !extended(recOf(s)))
  })
  await withRazorpay({ plan: 'timeout', paid: 49900 }, async () => {
    const s = store(pro()); seed(s, { amount: 39900 })
    await reconcile(s, RZV, NOW)
    ok('C11: the invoice disagrees with the record → pending (contract_price_unconfirmed), never a final mismatch', recOf(s).periodPending?.state === 'pending' && recOf(s).periodPending?.reason === 'contract_price_unconfirmed')
  })
  await withRazorpay({ plan: 'timeout' }, async () => {
    const s = store(pro()); seed(s, { period: 'yearly' })
    await reconcile(s, RZV, NOW)
    ok('C11: the record\'s interval disagrees with the claim → pending (plan_record_plan_interval), not a mismatch', recOf(s).periodPending?.state === 'pending' && recOf(s).periodPending?.reason === 'plan_record_plan_interval')
  })
  await withRazorpay({ plan: 'timeout', subPlan: 'plan_syn_bus_m', paid: 99900 }, async () => {
    const s = store(pro({ upgradeIntent: intent() })); s._set(M.PLAN_FACTS, PFID('plan_syn_bus_m'), { planId: 'plan_syn_bus_m', mode: 'test', amount: 99900, currency: 'INR', period: 'monthly', intervalCount: 1, retrievedAt: T, source: 'razorpay_plan_api', provenance: prov })
    await reconcile(s, RZV, NOW, snapOf({ planId: 'plan_syn_bus_m' }))
    ok('C11: an upgrade whose record price differs from the catalog → pending, never raised to Business', recOf(s).plan === 'pro' && recOf(s).periodPending?.state === 'pending' && !extended(recOf(s)))
  })
  ok('C11: unit: plan_record pricing → evidence priceSource plan_record; amount differences pending', (() => {
    const q = { kind: 'renewal', subscriptionId: SUB, uid: UID, razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', pricing: 'contract', catalogAmountPaise: 49900, recordedAmountPaise: null, expectedAmountPaise: 49900, periodStart: T, periodEnd: T + 30 * DAY }
    const a = PP.expectedPeriodAmount(q, facts('plan_syn_pro_m'), 'record'), b = PP.expectedPeriodAmount(q, facts('plan_syn_pro_m', { currency: 'USD' }), 'record'), c = PP.expectedPeriodAmount(q, facts('plan_syn_pro_m', { currency: 'USD' }), 'live')
    return a.source === 'plan_record' && a.amount === 49900 && b.status === 'unavailable' && b.reason === 'plan_record_plan_currency' && c.status === 'mismatch'
  })())
}

// ══ C12. existing Business-tier and billing-hold protections ═════════════════════════════════════
{
  const v = verifier('down'), s = store(biz())
  const bs = snapOf({ planId: 'plan_syn_bus_m' })
  for (let i = 0, t = NOW; i < MAX; i++, t += DAY) await reconcile(s, v, t, bs)
  const r = await recheck(s, v, NOW + MAX * DAY, { operationId: 'op_syn_rechk_c12' }, bs)
  ok('C12: a Business renewal, exhausted + operator recheck unverified → stays Business on its earned period (never downgraded, never extended)', r.outcome === 'exhausted' && recOf(s).plan === 'business' && recOf(s).razorpayPlanId === 'plan_syn_bus_m' && !extended(recOf(s)))
  v.mode = 'paid'
  await recheck(s, v, NOW + MAX * DAY + HOUR, { operationId: 'op_syn_rechk_c12b' }, bs)
  ok('C12: … and verified later → Business extended', recOf(s).plan === 'business' && recOf(s).currentEnd === T + 50 * DAY)
  // a stored Business record with an open plan conflict (Pro plan id seen): no raise, conflict kept
  const conflict = { subscriptionId: SUB, storedTier: 'business', storedPlanId: 'plan_syn_bus_m', seenPlanId: 'plan_syn_pro_m', seenTier: 'pro', mode: 'reduce_only', source: 'reconcile', detectedAt: T, resolvedAt: null, resolvedBy: null, resolvedPlanId: null }
  const sc = store(biz({ planConflict: conflict, periodPending: { kind: 'renewal', subscriptionId: SUB, state: 'pending', reason: 'lookup_failed', tier: 'business', interval: 'monthly', planId: 'plan_syn_bus_m', periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, eventId: null, invoiceId: null, paymentId: null, attempts: MAX, firstAt: T, lastAt: T } }))
  const vc = verifier('paid')
  await recheck(sc, vc, NOW, { operationId: 'op_syn_rechk_c12c' }, snapOf({ planId: 'plan_syn_pro_m' }))
  ok('C12: an operator recheck on a plan-conflict record never changes the tier or resolves the conflict', recOf(sc).plan === 'business' && recOf(sc).planConflict?.resolvedAt == null && !extended(recOf(sc)))
  // the paused first-grant hold: a never-paid 'created' record is not a recheck target and gains nothing
  const sp = store({ ...pro(), status: 'created', currentStart: null, currentEnd: null, lastEventId: null, lastEventAt: null })
  const rp = await recheck(sp, verifier('paid'), NOW, { operationId: 'op_syn_rechk_c12d' })
  ok('C12: billing hold: a never-paid record → refused (not_pending), still not entitled', rp.status === 'refused' && M.deriveEntitlement(recOf(sp), NOW).plan === 'free')
  const pg = read('app/api/trustseal/webhooks/razorpay/route.ts'), cr = read('app/api/cron/billing-reconcile/route.ts')
  ok('C12: production wiring unchanged: webhook applyAndUpsert + cron reconcileDue with the production verifier', /applyAndUpsert\(store, event, \{ verifyPeriodPayment: verifyPeriodPaymentWithRazorpay \}\)/.test(pg) && /reconcileDue\(getStore\(\), fetchSubscriptionSnapshot, \{ limit: 200, verifyPeriodPayment: verifyPeriodPaymentWithRazorpay, deadlineAt: startedAt \+ CRON_ACCOUNTS_BUDGET_MS \}\)/.test(cr)) // CHANGED (PR #138 F3): + the shared cron deadline
  const rzsrc = read('lib/billing/razorpay.ts'), vfn = rzsrc.slice(rzsrc.indexOf('export async function verifyPeriodPaymentWithRazorpay'))
  const pfsrc = read('lib/billing/plan-facts.ts')
  ok('C12: the verifier and the plan-facts module make no write request to Razorpay (GET only) and import no network client', !/method:\s*'(POST|PATCH|PUT|DELETE)'/.test(vfn) && !/fetch\(|method:/.test(pfsrc))
  const stage1 = pfsrc + read('app/api/admin/billing/period-recheck/route.ts') + read('lib/billing/reconcile.ts')
  ok('C12: refunds are not handled in Stage 1 (no refund event, refund API or refund state code added)', !/refund\.(created|processed|failed)|\/refunds|amountRefunded|amount_refunded|refundedAt/.test(stage1))
}

console.log(`TrustSeal billing Release 1 Stage 1 retry-recovery + plan-facts tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
