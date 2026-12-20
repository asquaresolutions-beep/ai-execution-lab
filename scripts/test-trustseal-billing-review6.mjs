// TrustSeal Billing — regression tests for CodeRabbit review 6192828385 of PR #134 @ bf983b5
// (findings R5-3 and R5-4 at library level; the route-level R5-1 / R5-2 / R5-4 / R5-5 tests live in
// eval/billing-routes.test.mjs). Each block first REPRODUCED the reported defect on bf983b5
// (ops evidence/review6_on_bf983b5.txt) and now asserts the fixed behaviour. Real modules; fake
// store + synthetic Razorpay; synthetic ids only. Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-review6.mjs
import fs from 'node:fs'
import { makeFakeStore, yieldTicks } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent } from '../lib/billing/webhook.ts'
import * as W from '../lib/billing/writer.ts'
import { reconcileDue, RECONCILE_CALL_GRACE_MS, RECONCILE_ACCOUNT_BUDGET_MS } from '../lib/billing/reconcile.ts'
import * as M from '../lib/billing/model.ts'

const { processSubscriptionEvent, processDeferredEvents, createPendingSubscription } = W
const { SUBSCRIPTIONS, BILLING_EVENTS } = M

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const PLAN = 'plan_syn_pro_m'
const UNKNOWN_PLAN = 'plan_syn_unknown'
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const UID = 'user_syn_R6'
const SUB = 'sub_syn_R6'
const pendingOf = (result) => W.pendingReviewsOf(result)
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null

const evt = (event, eventId, { sub = 'sub_OLD', uid = UID, at = T, plan = PLAN, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: { uid }, ...over } } },
}, eventId)
const ingest = (s, e, extra = {}) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST, ...extra })

/** An active account on SUB, and `n` processed ledger rows of SUB whose `unmapped_plan` warning is still unstored. */
function accountWithPendingWarnings(n, { withPlan = true } = {}) {
  const s = makeFakeStore()
  s._set(SUBSCRIPTIONS, UID, { id: UID, accountId: UID, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: SUB, razorpayPlanId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: MS(T) })
  const ids = []
  for (let i = 1; i <= n; i++) {
    const id = `evt_syn_r6_${i}`
    ids.push(id)
    const normalized = { eventId: id, type: 'subscription.activated', subscriptionId: SUB, uid: UID, createdAt: T + i }
    if (withPlan) normalized.planId = UNKNOWN_PLAN
    s._set(BILLING_EVENTS, id, { id, type: 'subscription.activated', subscriptionId: SUB, accountId: UID, payloadDigest: 'd', receivedAt: MS(T), processed: true, status: 'processed', result: 'applied:active;review=unmapped_plan', attempts: 1, processedAt: MS(T), paymentId: null, invoiceId: null, amount: null, currency: null, currentStart: null, currentEnd: null, normalized })
  }
  return { s, ids }
}
const fetcher = async (id) => ({ subscriptionId: id, status: 'active', uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 1 })
/** A warning store whose every write takes `stepMs` on the run's clock; records when each write STARTED. */
function slowReporter(clock, stepMs, { refuseFirst = false } = {}) {
  const stored = new Map(); const started = []; const calls = new Map()
  const report = async (w) => {
    started.push(clock.t)
    const key = `review:${w.eventId}:${w.reason}`
    calls.set(key, (calls.get(key) ?? 0) + 1)
    clock.t += stepMs // the write is in flight for stepMs
    await yieldTicks(1)
    if (refuseFirst && started.length === 1) return false
    if (!stored.has(key)) stored.set(key, w)
    return true
  }
  return { report, stored, started, calls }
}
const BUDGET = 45_000
const HARD = BUDGET + RECONCILE_CALL_GRACE_MS // the run's hard deadline (clock starts at 0)
// CHANGED 2026-12-20 (CodeRabbit PR136 #10): one account's provider calls AND review writes are also
// bounded by RECONCILE_ACCOUNT_BUDGET_MS (15 s) from when it starts. An account stopped by that bound is
// UNFINISHED (queued first next run) but does NOT truncate the run; only the hard deadline does. The R5-3
// invariants are unchanged and asserted against the deadline that applies: no write STARTS at or after it,
// a write in flight is allowed to finish (and is marked), a deadline skip is never a store error, and the
// next run stores the remainder, each warning exactly once. Block (e) keeps the RUN deadline covered.
const ACCT = RECONCILE_ACCOUNT_BUDGET_MS // the single account here starts at 0 → its bound is 15 s
const run = (s, clock, rep, runId) => reconcileDue(s, fetcher, { now: MS(T + DAY), clock: () => clock.t, budgetMs: BUDGET, runId, resolvePlan: RESOLVE, report: rep.report })
const states = async (s, ids) => {
  const rows = await Promise.all(ids.map((id) => getLed(s, id)))
  return { reported: rows.filter((r) => /;review=unmapped_plan;reported$/.test(r.result)).length, pending: rows.filter((r) => /;review=unmapped_plan$/.test(r.result)).length }
}

// ═══════════ R5-3 · no warning write STARTS after the cron's hard deadline ═══════════
{
  // (a) 12.5 s per write: writes start at 0 and 12.5 s; the next would start at 25 s, after the account's 15 s bound
  const { s, ids } = accountWithPendingWarnings(8)
  const clock = { t: 0 }
  const rep = slowReporter(clock, 12_500)
  const res = await run(s, clock, rep, 'run_syn_r6a')
  const st = await states(s, ids)
  ok(`R5-3a: no warning write starts at or after the account's deadline (${ACCT} ms) or the hard deadline — started ${JSON.stringify(rep.started)}`, JSON.stringify(rep.started) === JSON.stringify([0, 12_500]) && rep.started.every((t) => t < ACCT && t < HARD))
  ok('R5-3a: the writes started before the deadline are stored and marked reported (2)', rep.stored.size === 2 && st.reported === 2)
  ok('R5-3a: the unprocessed warnings stay PENDING on their rows for the next run (6)', st.pending === 6)
  const cp = (await s.get('ts_billing_cron', 'reconcile'))?.data
  ok('R5-3a: the account is UNFINISHED and queued first for the next run; its own bound does not truncate the run', res.truncated === false && (cp?.retryIds ?? [])[0] === UID)
  ok('R5-3a: a deadline skip is not counted as a store error', res.errors === 0)
  // the next run (fast store) stores the rest, never re-reporting one already stored
  const clock2 = { t: 0 }
  const rep2 = slowReporter(clock2, 0)
  await run(s, clock2, rep2, 'run_syn_r6a_2')
  const st2 = await states(s, ids)
  const keys = [...rep.calls.keys(), ...rep2.calls.keys()]
  ok('R5-3a: the next run stores the 6 pending warnings; all 8 are now marked', rep2.stored.size === 6 && st2.reported === 8 && st2.pending === 0)
  ok('R5-3a: across both runs every warning was written exactly once (none re-reported)', keys.length === 8 && new Set(keys).size === 8)
}
{
  // (b) an already-running write is allowed to finish: 15 s per write → the write started at 0 ends at 15 s (the account's deadline)
  const { s, ids } = accountWithPendingWarnings(8)
  const clock = { t: 0 }
  const rep = slowReporter(clock, 15_000)
  await run(s, clock, rep, 'run_syn_r6b')
  const st = await states(s, ids)
  ok(`R5-3b: a write started at 0 s only — started ${JSON.stringify(rep.started)}`, JSON.stringify(rep.started) === JSON.stringify([0]))
  ok('R5-3b: the write in flight at the deadline completes and its warning IS marked reported', rep.stored.size === 1 && st.reported === 1 && st.pending === 7)
}
{
  // (c) a genuine store refusal before the deadline is still an error of the run (the deadline skips are not)
  const { s, ids } = accountWithPendingWarnings(8)
  const clock = { t: 0 }
  const rep = slowReporter(clock, 15_000, { refuseFirst: true })
  const res = await run(s, clock, rep, 'run_syn_r6c')
  const st = await states(s, ids)
  ok('R5-3c: one refused write before the deadline, the rest skipped: 0 marked, 8 pending', rep.started.length === 1 && st.reported === 0 && st.pending === 8)
  ok('R5-3c: the refused write is counted as ONE store error (the deadline skips are not); the account is queued', res.errors === 1 && res.truncated === false)
}
{
  // (e) NEW 2026-12-20 (CodeRabbit PR136 #10): the RUN's hard deadline still bounds every account. Four
  // accounts with 8 pending warnings each, 12.5 s per write: each account stops at its own 15 s bound, the
  // sweep moves on, and no write of any account starts at or after the hard deadline; the run is truncated.
  const s = makeFakeStore()
  const clock = { t: 0 }
  const rep = slowReporter(clock, 12_500)
  for (const n of [1, 2, 3, 4]) {
    const uid = `${UID}_${n}`, sub = `${SUB}_${n}`
    s._set(SUBSCRIPTIONS, uid, { id: uid, accountId: uid, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: sub, razorpayPlanId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: MS(T) })
    for (let i = 1; i <= 8; i++) {
      const id = `evt_syn_r6e_${n}_${i}`
      s._set(BILLING_EVENTS, id, { id, type: 'subscription.activated', subscriptionId: sub, accountId: uid, payloadDigest: 'd', receivedAt: MS(T), processed: true, status: 'processed', result: 'applied:active;review=unmapped_plan', normalized: { eventId: id, type: 'subscription.activated', subscriptionId: sub, uid, createdAt: T + i, planId: UNKNOWN_PLAN } })
    }
  }
  const res = await reconcileDue(s, async (id) => ({ ...(await fetcher(id)), subscriptionId: id, uid: `${UID}_${id.split('_').pop()}` }), { now: MS(T + DAY), clock: () => clock.t, budgetMs: BUDGET, runId: 'run_syn_r6e', resolvePlan: RESOLVE, report: rep.report })
  ok(`R5-3e: across accounts no write starts at or after the hard deadline (${HARD} ms) — started ${JSON.stringify(rep.started)}`, rep.started.length >= 4 && rep.started.every((t) => t < HARD))
  ok('R5-3e: more than one account got its warnings written (one slow account does not starve the others)', new Set([...rep.stored.values()].map((w) => w.accountId)).size >= 2)
  ok('R5-3e: the run is truncated by its hard deadline', res.truncated === true)
}
{
  // (d) static: the cron's reporter port is the deadline-guarded wrapper (never the raw reporter)
  const rec = read('lib/billing/reconcile.ts')
  ok('R5-3d (static): the reconcile ports no longer hand the raw reporter through', !/report: opts\.report,/.test(rec))
}

// ═══════════ R5-4 · a replayed review warning carries the event's normalized plan id ═══════════
function capture() {
  const seen = []
  const report = async (w) => { seen.push(w); await yieldTicks(1); return true }
  return { report, seen }
}
{
  // (a) a row processed earlier whose unmapped_plan warning is still pending → the warning names the plan
  const { s } = accountWithPendingWarnings(1)
  const rep = capture()
  await processDeferredEvents(s, SUB, { resolvePlan: RESOLVE, retry: FAST, report: rep.report })
  ok('R5-4a: setup — the pending warning was handed to the reporter', rep.seen.length === 1 && rep.seen[0].reason === 'unmapped_plan')
  ok(`R5-4a: the replayed warning carries planId = the normalized event plan id (${JSON.stringify(rep.seen[0]?.planId)})`, rep.seen[0]?.planId === UNKNOWN_PLAN)
}
{
  // (b) a DEFERRED row re-processed by the replay → its warning carries the plan id of the row's normalized event
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', 'r6_old_act', { at: T + 1, paid_count: 1 }))
  await ingest(s, evt('subscription.updated', 'r6_old_upd', { at: T + 2 * DAY, cancel_at_cycle_end: 1, paid_count: 1 }))
  const ev = evt('subscription.activated', 'evt_syn_r6_def', { sub: 'sub_syn_R6_X', at: T + 3 * DAY, paid_count: 1 })
  const first = await ingest(s, ev) // the stored subscription does not renew → unknown subscription, kept deferred
  const rep = capture()
  await processDeferredEvents(s, 'sub_syn_R6_X', { resolvePlan: RESOLVE, retry: FAST, report: rep.report })
  ok('R5-4b: setup — the event was deferred and its replay produced a warning', first.deferred === true && rep.seen.length >= 1)
  ok(`R5-4b: the deferred replay's warning carries planId (${JSON.stringify(rep.seen[0]?.planId)})`, rep.seen.length >= 1 && rep.seen.every((w) => w.planId === PLAN))
}
{
  // (c) an older row without a normalized plan id → planId is null (present, never undefined)
  const { s } = accountWithPendingWarnings(1, { withPlan: false })
  const rep = capture()
  await processDeferredEvents(s, SUB, { resolvePlan: RESOLVE, retry: FAST, report: rep.report })
  ok('R5-4c: no normalized plan id → planId null (the key is present)', rep.seen.length === 1 && 'planId' in rep.seen[0] && rep.seen[0].planId === null)
}
{
  // (d) static: the durable store writes the plan id into the warning's metadata (same record as the webhook's)
  const rw = read('lib/billing/review-warnings.ts')
  ok('R5-4d (static): storeReviewWarning includes planId in the warning metadata', /meta: \{[^}]*\bplanId: w\.planId\b[^}]*\}/.test(rw))
}

console.log(`\nBilling CodeRabbit review-6 regression tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
