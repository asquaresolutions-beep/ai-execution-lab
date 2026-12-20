// TrustSeal Billing — SAFETY B1 tests: bounded, three-state operation-id lookup.
// Runs the REAL findSubscriptionByOperation (lib/billing/razorpay.ts) against a mocked
// global fetch that emulates the documented GET /v1/subscriptions list (plan_id, from,
// to, count ≤ 100, skip; response { entity: 'collection', count, items }), and plugs it
// into the REAL reconcile + reactivation services on the concurrency-capable fake store.
// Synthetic identifiers and synthetic keys only. No network, no Firestore, no Razorpay.
// Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-b1-lookup.mjs
import fs from 'node:fs'
import { makeFakeStore, yieldTicks } from './lib/billing-test-store.mjs'
import { findSubscriptionByOperation, OPERATION_LOOKUP_PAGE_SIZE, OPERATION_LOOKUP_MAX_PAGES, RAZORPAY_TIMEOUT_MS } from '../lib/billing/razorpay.ts'
import {
  parseRazorpayEvent, hasFreshReplacementIntent,
  REPLACEMENT_LOOKUP_BEFORE_MS, REPLACEMENT_LOOKUP_AFTER_MS, REPLACEMENT_CREATE_ABANDON_MS, REPLACEMENT_CREATE_GRACE_MS, REPLACEMENT_TTL_MS,
} from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, createPendingSubscription, casMutateSubscription, beginReplacementIntent, SubscriptionConflictError } from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0 } from '../lib/billing/reconcile.ts'
import { runReactivation as runReactivation0 } from '../lib/billing/reactivation.ts'
import { SUBSCRIPTIONS } from '../lib/billing/model.ts'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })
const runReactivation = (s, u, p) => runReactivation0(s, u, { verifyFirstPayment: FP_VERIFIED, ...p })

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')

// ── synthetic environment (never real keys) ──
process.env.RAZORPAY_KEY_ID = 'synthetic_key_id_b1'
process.env.RAZORPAY_KEY_SECRET = 'synthetic_secret_not_a_real_key'
const realFetch = globalThis.fetch

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const MS = (sec) => sec * 1000
const MIN = 60 * 1000
const PLAN = 'plan_syn_pro_m'
const UID = 'user_syn_B1'
const OP = 'op_syn_b1_target'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: PLAN, RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_biz_m' }
const RESOLVE = (id) => ({ plan_syn_pro_m: { tier: 'pro', interval: 'monthly' }, plan_syn_pro_y: { tier: 'pro', interval: 'yearly' }, plan_syn_biz_m: { tier: 'business', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * Emulated Razorpay list endpoint. Applies plan_id / from / to (inclusive, seconds) /
 * count / skip. `order`: 'desc' (newest first), 'asc', or 'given' (array order).
 * `intercept(n, url)` may return a Response, throw (network error / timeout) or return null.
 */
function listServer(subs, { order = 'given', intercept = null } = {}) {
  const srv = { subs, order, intercept, calls: [] }
  srv.handler = async (url, init) => {
    const u = new URL(url)
    srv.calls.push({ url: u, init })
    if (srv.intercept) { const r = await srv.intercept(srv.calls.length, u); if (r) return r }
    const p = u.searchParams
    const from = Number(p.get('from') ?? 0), to = Number(p.get('to') ?? Infinity)
    const count = Math.min(100, Number(p.get('count') ?? 10)), skip = Number(p.get('skip') ?? 0)
    let rows = srv.subs.filter((s) => s.plan_id === p.get('plan_id') && s.created_at >= from && s.created_at <= to)
    if (srv.order === 'desc') rows = [...rows].sort((a, b) => b.created_at - a.created_at)
    if (srv.order === 'asc') rows = [...rows].sort((a, b) => a.created_at - b.created_at)
    const items = rows.slice(skip, skip + count)
    return json({ entity: 'collection', count: items.length, items })
  }
  return srv
}
const install = (srv) => { globalThis.fetch = (url, init) => srv.handler(url, init) }
const sub = (id, createdSec, notes, plan = PLAN) => ({ id, entity: 'subscription', plan_id: plan, status: 'created', created_at: createdSec, notes, short_url: `https://checkout.example.test/${id}` })
const noise = (n, startSec, step = 0) => Array.from({ length: n }, (_, i) => sub(`sub_syn_noise_${i}`, startSec + (step ? i * step : 0), { uid: `user_syn_other_${i}`, op: `op_syn_noise_${i}` }))
const target = (createdSec, over = {}) => sub('sub_syn_TARGET', createdSec, { uid: UID, op: OP, ...over })

const W0 = T + 3 * DAY // intent creation (seconds)
const Q = { planId: PLAN, uid: UID, operationId: OP, sinceMs: MS(W0) - REPLACEMENT_LOOKUP_BEFORE_MS, untilMs: MS(W0) + REPLACEMENT_LOOKUP_AFTER_MS }
const skips = (srv) => srv.calls.map((c) => Number(c.url.searchParams.get('skip')))

// ══ 1. match on the FIRST page; request shape = documented params only, bounded window ══
{
  const srv = listServer([...noise(30, W0 + 1), target(W0 + 2)]); install(srv)
  const r = await findSubscriptionByOperation(Q)
  const u = srv.calls[0]?.url
  ok('#1 match on the first page → found (id + checkout URL)', r.status === 'found' && r.subscriptionId === 'sub_syn_TARGET' && r.shortUrl === 'https://checkout.example.test/sub_syn_TARGET' && srv.calls.length === 1)
  ok('#1 only documented query params: plan_id, from, to, count, skip', u && [...u.searchParams.keys()].sort().join(',') === 'count,from,plan_id,skip,to' && u.pathname === '/v1/subscriptions')
  ok('#1 window bounded on BOTH sides: from = createdAt − 10 min, to = createdAt + 15 min (UNIX seconds)', u.searchParams.get('from') === String(W0 - 600) && u.searchParams.get('to') === String(W0 + 900))
  ok('#1 page size = documented maximum 100, first skip = 0', u.searchParams.get('count') === '100' && u.searchParams.get('skip') === '0' && OPERATION_LOOKUP_PAGE_SIZE === 100)
  ok('#1 authenticated (Basic) and time-limited (AbortSignal) request', /^Basic /.test(srv.calls[0].init.headers.Authorization) && srv.calls[0].init.signal instanceof AbortSignal)
}
{
  // non-integer ms bounds are widened OUTWARD to whole seconds (boundary inclusivity is undocumented)
  const srv = listServer([]); install(srv)
  await findSubscriptionByOperation({ ...Q, sinceMs: 1_000_500, untilMs: 2_000_500 })
  ok('#1 ms → seconds: from rounded down, to rounded up', srv.calls[0].url.searchParams.get('from') === '1000' && srv.calls[0].url.searchParams.get('to') === '2001')
}

// ══ 2. match on the LAST page the cap allows (page 5) ══
{
  const subs = noise(450, W0 + 1); subs.splice(440, 0, target(W0 + 1)) // index 440 → page 5 (skip 400)
  const srv = listServer(subs); install(srv)
  const r = await findSubscriptionByOperation(Q)
  ok('#2 match on page 5 → found after exactly 5 requests', r.status === 'found' && r.subscriptionId === 'sub_syn_TARGET' && srv.calls.length === OPERATION_LOOKUP_MAX_PAGES && OPERATION_LOOKUP_MAX_PAGES === 5)
  ok('#2 pages walked with skip 0,100,200,300,400', skips(srv).join(',') === '0,100,200,300,400')
}

// ══ 3. exhausted SHORT final page, no match → not_found ══
{
  const srv = listServer(noise(250, W0 + 1)); install(srv)
  const r = await findSubscriptionByOperation(Q)
  ok('#3 short final page (100,100,50) with no match → not_found', r.status === 'not_found' && srv.calls.length === 3 && skips(srv).join(',') === '0,100,200')
}

// ══ 4. EMPTY final page → not_found ══
{
  const srv = listServer(noise(200, W0 + 1)); install(srv)
  const r = await findSubscriptionByOperation(Q)
  ok('#4 exactly 200 results: pages 100,100 then an EMPTY page → not_found', r.status === 'not_found' && srv.calls.length === 3)
  const srv0 = listServer([]); install(srv0)
  const r0 = await findSubscriptionByOperation(Q)
  ok('#4 no results at all (empty first page) → not_found after one request', r0.status === 'not_found' && srv0.calls.length === 1)
}

// ══ 5. five FULL pages, no match → incomplete (never not_found) ══
{
  const srv = listServer(noise(500, W0 + 1)); install(srv)
  const r = await findSubscriptionByOperation(Q)
  ok('#5 exactly 5 full pages, no match → incomplete (exhaustion NOT established)', r.status === 'incomplete' && srv.calls.length === 5)
  const subs = noise(600, W0 + 1); subs.splice(550, 0, target(W0 + 1)) // target on page 6
  const srv6 = listServer(subs); install(srv6)
  const r6 = await findSubscriptionByOperation(Q)
  ok('#5 target beyond the cap (page 6) → incomplete, never a false not_found', r6.status === 'incomplete' && srv6.calls.length === 5)
}

// ══ 6. timeout / network failure → error ══
{
  const timeoutErr = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') }
  const srv = listServer(noise(50, W0 + 1), { intercept: timeoutErr }); install(srv)
  ok('#6 API timeout on the first page → error', (await findSubscriptionByOperation(Q)).status === 'error')
  const srv3 = listServer(noise(300, W0 + 1), { intercept: (n) => (n === 3 ? timeoutErr() : null) }); install(srv3)
  ok('#6 timeout on page 3 after two full pages → error (not not_found)', (await findSubscriptionByOperation(Q)).status === 'error' && srv3.calls.length === 3)
  const srvN = listServer([], { intercept: () => { throw new TypeError('fetch failed') } }); install(srvN)
  ok('#6 network failure → error', (await findSubscriptionByOperation(Q)).status === 'error')
  ok('#6 per-request timeout is wired (10 s) and shorter than the lookup window margin', RAZORPAY_TIMEOUT_MS === 10_000 && REPLACEMENT_LOOKUP_AFTER_MS > RAZORPAY_TIMEOUT_MS)
}

// ══ 7. HTTP errors (incl. auth failures, rate limit) → error ══
{
  for (const code of [400, 401, 403, 404, 429, 500, 502, 503]) {
    const srv = listServer(noise(10, W0 + 1), { intercept: () => json({ error: { code: 'SYNTHETIC' } }, code) }); install(srv)
    ok(`#7 HTTP ${code} → error`, (await findSubscriptionByOperation(Q)).status === 'error')
  }
  const srv2 = listServer(noise(300, W0 + 1), { intercept: (n) => (n === 2 ? json({}, 502) : null) }); install(srv2)
  ok('#7 HTTP error on page 2 after a full page → error', (await findSubscriptionByOperation(Q)).status === 'error')
  const saved = process.env.RAZORPAY_KEY_SECRET; delete process.env.RAZORPAY_KEY_SECRET
  const srvC = listServer([]); install(srvC)
  ok('#7 missing API credentials → error, no request sent', (await findSubscriptionByOperation(Q)).status === 'error' && srvC.calls.length === 0)
  process.env.RAZORPAY_KEY_SECRET = saved
}

// ══ 8. malformed responses → error (never read as "no results") ══
{
  const bad = [
    ['non-JSON body', () => new Response('<html>gateway</html>', { status: 200 })],
    ['empty object (no items)', () => json({})],
    ['items not an array', () => json({ entity: 'collection', count: 0, items: 'none' })],
    ['JSON array instead of a collection', () => json([])],
    ['wrong entity', () => json({ entity: 'subscription', count: 0, items: [] })],
    ['count contradicts items', () => json({ entity: 'collection', count: 5, items: [] })],
    ['more items than requested', () => json({ entity: 'collection', count: 101, items: noise(101, W0 + 1) })],
    ['null item', () => json({ entity: 'collection', count: 2, items: [null, noise(1, W0 + 1)[0]] })],
    ['matching item without an id', () => json({ entity: 'collection', count: 1, items: [{ ...target(W0 + 1), id: undefined }] })],
    // CodeRabbit 8cd2e60 I7: a malformed NON-matching item must not be skipped into not_found
    ['empty item object', () => json({ entity: 'collection', count: 1, items: [{}] })],
    ['item with a numeric id', () => json({ entity: 'collection', count: 1, items: [{ ...noise(1, W0 + 1)[0], id: 42 }] })],
    ['item with string notes', () => json({ entity: 'collection', count: 1, items: [{ ...noise(1, W0 + 1)[0], notes: 'garbage' }] })],
    ['item with non-empty array notes', () => json({ entity: 'collection', count: 1, items: [{ ...noise(1, W0 + 1)[0], notes: ['x'] }] })],
  ]
  for (const [label, resp] of bad) {
    const srv = listServer([], { intercept: resp }); install(srv)
    ok(`#8 malformed response (${label}) → error`, (await findSubscriptionByOperation(Q)).status === 'error')
  }
  const srv2 = listServer(noise(150, W0 + 1), { intercept: (n) => (n === 2 ? json({}) : null) }); install(srv2)
  ok('#8 malformed page 2 after a full page 1 → error (not not_found)', (await findSubscriptionByOperation(Q)).status === 'error')
  // Razorpay serialises empty notes as [] — such a (non-matching) item is valid
  const srvE = listServer([], { intercept: () => json({ entity: 'collection', count: 1, items: [{ ...noise(1, W0 + 1)[0], notes: [] }] }) }); install(srvE)
  ok('#8 a valid item with empty-array notes is NOT malformed → not_found', (await findSubscriptionByOperation(Q)).status === 'not_found')
  const srvQ = listServer([]); install(srvQ)
  const invalid = await Promise.all([
    findSubscriptionByOperation({ ...Q, uid: '' }), findSubscriptionByOperation({ ...Q, operationId: '' }), findSubscriptionByOperation({ ...Q, planId: '' }),
    findSubscriptionByOperation({ ...Q, untilMs: Q.sinceMs - 1 }), findSubscriptionByOperation({ ...Q, sinceMs: Number.NaN }),
  ])
  ok('#8 invalid query (missing uid/op/plan, inverted or NaN window) → error, no request sent', invalid.every((r) => r.status === 'error') && srvQ.calls.length === 0)
}

// ══ 9. matching operation id but WRONG account → never a valid match ══
{
  const srv = listServer([...noise(5, W0 + 1), target(W0 + 1, { uid: 'user_syn_OTHER' })]); install(srv)
  ok('#9 notes.op matches but notes.uid is another account → not_found', (await findSubscriptionByOperation(Q)).status === 'not_found')
  const srvU = listServer([target(W0 + 1, { uid: undefined })]); install(srvU)
  ok('#9 notes.op matches but notes.uid missing → not_found', (await findSubscriptionByOperation(Q)).status === 'not_found')
  const right = { ...target(W0 + 2), id: 'sub_syn_RIGHT' }
  const srv2 = listServer([{ ...target(W0 + 1, { uid: 'user_syn_OTHER' }), id: 'sub_syn_WRONG_ACCOUNT' }, right]); install(srv2)
  const r = await findSubscriptionByOperation(Q)
  ok('#9 the wrong-account item is skipped; only op AND uid match is returned', r.status === 'found' && r.subscriptionId === 'sub_syn_RIGHT')
  const srvO = listServer([sub('sub_syn_X', W0 + 1, { uid: UID, op: 'op_syn_different' })]); install(srvO)
  ok('#9 same account, different operation id → not_found', (await findSubscriptionByOperation(Q)).status === 'not_found')
}

// ══ lifecycle constants stay consistent with the bounded search ══
ok('constants: grace covers an in-flight create (> request timeout)', REPLACEMENT_CREATE_GRACE_MS > RAZORPAY_TIMEOUT_MS)
ok('constants: abandon window > lookup window end (window closed before any abandon)', REPLACEMENT_CREATE_ABANDON_MS > REPLACEMENT_LOOKUP_AFTER_MS)
ok('constants: lookup window starts before the intent (clock-skew margin)', REPLACEMENT_LOOKUP_BEFORE_MS > 0)

// ── account helpers (same lifecycle as the CR-2 suite) ──
const evt = (event, eventId, { sid = 'sub_OLD', at = T, ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sid, plan_id: PLAN, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: { uid: UID }, ...over } } },
}, eventId)
const ingest = (s, e) => processSubscriptionEvent(s, e, 'digest', { resolvePlan: RESOLVE, retry: FAST })
const getSub = async (s) => (await s.get(SUBSCRIPTIONS, UID))?.data ?? null
async function cancelScheduledAccount() {
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_OLD', razorpayPlanId: PLAN, plan: 'pro' }, MS(T))
  await ingest(s, evt('subscription.activated', 'o_act', { at: T + 1, current_end: T + 30 * DAY }))
  await ingest(s, evt('subscription.updated', 'o_upd', { at: T + 2 * DAY, cancel_at_cycle_end: 1, current_end: T + 30 * DAY }))
  return s
}
/** Account whose reactivation intent is 'creating' (create response lost) — operation id OP. */
async function creatingIntentAccount() {
  const s = await cancelScheduledAccount()
  const b = await beginReplacementIntent(s, UID, { operationId: OP, razorpayPlanId: PLAN, tier: 'pro', interval: 'monthly' }, MS(W0), FAST)
  if (!b.ok) throw new Error('setup: intent not begun')
  return s
}
// The OLD subscription has ended in Razorpay: a heal would move the account to cancelled.
const oldEndedFetcher = async (id) => (id === 'sub_OLD' ? { subscriptionId: 'sub_OLD', status: 'cancelled', uid: UID, planId: PLAN, currentStart: MS(T), currentEnd: MS(T + 30 * DAY), cancelAtCycleEnd: false, operationId: null, paidCount: 1 } : null)
// 600 other subscriptions on the same plan inside the window, newest first; the target is the OLDEST → page 7.
const crowdedWindow = () => listServer([target(W0), ...noise(600, W0 + 1)], { order: 'desc' })

// ══ 10. reconcile with an INCOMPLETE lookup → intent retained, old subscription untouched ══
{
  const s = await creatingIntentAccount()
  const before = JSON.stringify(await getSub(s)); const w0 = s.writes()
  const srv = crowdedWindow(); install(srv)
  const results = []
  for (const at of [MS(W0) + 31 * MIN, MS(W0) + 2 * DAY * 1000, MS(W0) + REPLACEMENT_TTL_MS + 1000]) {
    results.push(await reconcileAccount(s, oldEndedFetcher, UID, at, RESOLVE, FAST, { finder: findSubscriptionByOperation }))
  }
  ok('#10 reconcile: incomplete lookup → replacement unknown (lookup_incomplete), skipped replacement_unknown', results.every((r) => r.replacement === 'unknown' && r.replacementReason === 'lookup_incomplete' && r.skipped === 'replacement_unknown' && r.healed === false))
  ok('#10 pending intent RETAINED past the 30-min abandon window and past the 7-day TTL', JSON.stringify(await getSub(s)) === before && (await getSub(s)).replacementIntent?.operationId === OP)
  ok('#10 previous subscription left untouched (not healed to cancelled) — zero writes', (await getSub(s)).status === 'active' && (await getSub(s)).razorpaySubscriptionId === 'sub_OLD' && s.writes() === w0)
  ok('#10 the lookup used the bounded window from the persisted intent', srv.calls.every((c) => c.url.searchParams.get('from') === String(W0 - 600) && c.url.searchParams.get('to') === String(W0 + 900)))
  ok('#10 cron reports replacement_unknown for review (never silent)', /o\.skipped === 'replacement_unknown'/.test(read('app/api/cron/billing-reconcile/route.ts')) && /reason: o\.replacementReason/.test(read('app/api/cron/billing-reconcile/route.ts')))
}
{
  // HTTP error, malformed finder results → the same inconclusive handling
  const s = await creatingIntentAccount(); const before = JSON.stringify(await getSub(s))
  const srv = listServer([], { intercept: () => json({}, 503) }); install(srv)
  const rE = await reconcileAccount(s, oldEndedFetcher, UID, MS(W0) + 31 * MIN, RESOLVE, FAST, { finder: findSubscriptionByOperation })
  ok('#10 lookup HTTP error → unknown (lookup_error), intent + old subscription untouched', rE.replacement === 'unknown' && rE.replacementReason === 'lookup_error' && JSON.stringify(await getSub(s)) === before)
  const weird = [async () => ({ status: 'found' }), async () => ({ status: 'found', subscriptionId: '' }), async () => ({ status: 'mystery' }), async () => undefined, async () => { throw new Error('boom') }]
  const outs = []
  for (const finder of weird) outs.push(await reconcileAccount(s, oldEndedFetcher, UID, MS(W0) + 31 * MIN, RESOLVE, FAST, { finder }))
  ok('#10 malformed / throwing finder results → unknown, intent kept, nothing written', outs.every((r) => r.replacement === 'unknown' && r.skipped === 'replacement_unknown') && JSON.stringify(await getSub(s)) === before)
}
{
  // contrast: a CONCLUSIVE not_found still resolves as designed (no regression)
  const s = await creatingIntentAccount()
  const srv = listServer(noise(3, W0 + 1)); install(srv)
  const early = await reconcileAccount(s, oldEndedFetcher, UID, MS(W0) + 20 * MIN, RESOLVE, FAST, { finder: findSubscriptionByOperation })
  ok('#10 contrast: conclusive not_found BEFORE the abandon window → in_flight, intent kept', early.replacement === 'in_flight' && (await getSub(s)).replacementIntent?.operationId === OP)
  const late = await reconcileAccount(s, oldEndedFetcher, UID, MS(W0) + 31 * MIN, RESOLVE, FAST, { finder: findSubscriptionByOperation })
  ok('#10 contrast: conclusive not_found AFTER the abandon window → abandoned (never_created), intent cleared', late.replacement === 'abandoned' && late.replacementReason === 'never_created' && (await getSub(s)).replacementIntent === null)
}

// ══ 11. /reactivate with an INCOMPLETE lookup → retryable 503, no second Razorpay creation ══
/** Synthetic Razorpay for the reactivation service; creates land in the list server. */
function rzFor(srv, clock) {
  const rz = {
    creates: 0, loseNextResponse: false,
    async createSubscription({ planId, uid, operationId }) {
      rz.creates++
      const id = `sub_syn_created_${rz.creates}`
      srv.subs.push(sub(id, Math.floor(clock.now / 1000), { uid, op: operationId }, planId))
      if (rz.loseNextResponse) { rz.loseNextResponse = false; return null } // created server-side, response lost
      return { id, shortUrl: `https://checkout.example.test/${id}` }
    },
    async fetchSnapshot(id) {
      const r = srv.subs.find((x) => x.id === id)
      return r ? { subscriptionId: id, status: r.status, uid: r.notes.uid, planId: r.plan_id, currentStart: null, currentEnd: null, cancelAtCycleEnd: false, operationId: r.notes.op ?? null, paidCount: 0 } : null
    },
  }
  return rz
}
const reactPorts = (rz, clock) => {
  let n = 0
  return { createSubscription: rz.createSubscription, fetchSnapshot: rz.fetchSnapshot, findByOperation: findSubscriptionByOperation, newOperationId: () => `op_syn_react_${++n}`, now: () => clock.now, env: ENV, retry: FAST }
}
{
  const s = await cancelScheduledAccount()
  const clock = { now: MS(W0) }
  const srv = listServer([], { order: 'desc' }); install(srv)
  const rz = rzFor(srv, clock); const p = reactPorts(rz, clock)
  rz.loseNextResponse = true
  const first = await runReactivation(s, UID, p)
  ok('#11 setup: lost create response → 502 retryable, intent "creating", ONE subscription exists in Razorpay', first.status === 502 && (await getSub(s)).replacementIntent?.state === 'creating' && rz.creates === 1)
  // 600 other subscriptions on the plan inside the window, all newer → the created one is beyond the cap
  srv.subs.push(...noise(600, W0 + 1))
  const before = JSON.stringify(await getSub(s)); const w0 = s.writes()
  const outs = []
  for (const at of [MS(W0) + 3 * MIN, MS(W0) + 31 * MIN, MS(W0) + REPLACEMENT_TTL_MS + 1000]) { clock.now = at; outs.push(await runReactivation(s, UID, p)) }
  ok('#11 incomplete lookup → 503 replacement_status_unknown, retryable (grace passed, abandon window passed, TTL passed)', outs.every((r) => r.status === 503 && r.body.error === 'replacement_status_unknown' && r.body.retryable === true))
  ok('#11 NO second Razorpay subscription created', rz.creates === 1 && srv.subs.filter((x) => x.notes.uid === UID).length === 1)
  ok('#11 intent retained unchanged, nothing written', JSON.stringify(await getSub(s)) === before && s.writes() === w0)

  // /subscribe cannot create a second subscription either while the creating intent is unresolved
  ok('#11 a "creating" intent stays blocking past the TTL; a known-id intent still expires by TTL', hasFreshReplacementIntent(await getSub(s), MS(W0) + REPLACEMENT_TTL_MS + 1000) === true
    && hasFreshReplacementIntent({ replacementIntent: { razorpaySubscriptionId: 'sub_syn_known', createdAt: MS(W0) } }, MS(W0) + REPLACEMENT_TTL_MS + 1000) === false
    && hasFreshReplacementIntent({ replacementIntent: { razorpaySubscriptionId: 'sub_syn_known', createdAt: MS(W0) } }, MS(W0) + 1000) === true
    && hasFreshReplacementIntent({ replacementIntent: null }, MS(W0)) === false)
  // make the account non-entitled (old period over) so only the intent can block a new checkout
  await casMutateSubscription(s, UID, (c) => ({ next: { ...c, status: 'cancelled', cancelAtCycleEnd: false, currentEnd: MS(W0) - 1 }, result: null }))
  let code = null
  try { await createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_new_checkout', razorpayPlanId: PLAN, plan: 'pro' }, MS(W0) + REPLACEMENT_TTL_MS + 2000, FAST) } catch (e) { code = e instanceof SubscriptionConflictError ? e.code : 'other' }
  ok('#11 /subscribe refused (reactivation_pending) 7+ days later while the lookup is inconclusive', code === 'reactivation_pending' && (await getSub(s)).replacementIntent?.operationId !== undefined)
}

// ══ 12. repeated retries are idempotent; a later conclusive lookup resumes the SAME subscription ══
{
  const s = await cancelScheduledAccount()
  const clock = { now: MS(W0) }
  const srv = listServer([], { order: 'desc' }); install(srv)
  const rz = rzFor(srv, clock); const p = reactPorts(rz, clock)
  rz.loseNextResponse = true
  await runReactivation(s, UID, p)
  srv.subs.push(...noise(600, W0 + 1))
  const lostId = 'sub_syn_created_1'
  const before = JSON.stringify(await getSub(s)); const w0 = s.writes()
  clock.now = MS(W0) + 40 * MIN
  const r1 = await Promise.all([runReactivation(s, UID, p), runReactivation(s, UID, p), runReactivation(s, UID, p)])
  const r2 = []
  for (let i = 0; i < 3; i++) r2.push(await reconcileAccount(s, oldEndedFetcher, UID, clock.now + i * DAY * 1000, RESOLVE, FAST, { finder: findSubscriptionByOperation }))
  ok('#12 repeated + concurrent retries while inconclusive: all 503, zero creates, zero writes', r1.every((r) => r.status === 503) && r2.every((r) => r.replacement === 'unknown') && rz.creates === 1 && s.writes() === w0 && JSON.stringify(await getSub(s)) === before)
  // the lookup becomes conclusive (e.g. the listing now reaches the created subscription)
  srv.order = 'asc'
  const found = await runReactivation(s, UID, p)
  const d = await getSub(s)
  ok('#12 conclusive lookup → the SAME lost-created subscription is attached and returned (no new create)', found.status === 200 && found.body.pending === true && found.body.subscriptionId === lostId && found.body.shortUrl === `https://checkout.example.test/${lostId}` && rz.creates === 1 && d.replacementIntent?.razorpaySubscriptionId === lostId && d.replacementIntent.state === 'awaiting_payment')
  const w1 = s.writes()
  const again = await Promise.all([runReactivation(s, UID, p), runReactivation(s, UID, p)])
  ok('#12 further retries return the same checkout, no create, no write', again.every((r) => r.status === 200 && r.body.subscriptionId === lostId && r.body.shortUrl === `https://checkout.example.test/${lostId}`) && rz.creates === 1 && s.writes() === w1)
}

// ══ static: the only not_found is the exhausted-page branch; the cap returns incomplete;
//    reconcile clears a creating intent only on a conclusive not_found ══
{
  const rzp = read('lib/billing/razorpay.ts')
  const fn = rzp.slice(rzp.indexOf('export async function findSubscriptionByOperation'), rzp.indexOf('function wellFormedPage'))
  ok("static: findSubscriptionByOperation returns 'not_found' only on a short page", (fn.match(/status: 'not_found'/g) || []).length === 1 && /if \(items\.length < OPERATION_LOOKUP_PAGE_SIZE\) return \{ status: 'not_found' \}/.test(fn))
  ok("static: reaching the page cap returns 'incomplete'", /\n  return \{ status: 'incomplete' \}/.test(fn))
  const rec = read('lib/billing/reconcile.ts')
  const nf = rec.indexOf("found?.status === 'not_found'"), clr = rec.indexOf('clearUnattachedIntent(store'), inc = rec.indexOf("'lookup_incomplete'")
  ok('static: reconcile clears a creating intent only inside the conclusive not_found branch', nf > 0 && clr > nf && inc > clr && (rec.match(/clearUnattachedIntent\(store/g) || []).length === 1 && !/clearReplacementIntent\(store/.test(rec))
  ok('static: reactivation maps an unknown replacement to a retryable 503', /case 'unknown':[\s\S]{0,700}status: 503, body: \{ error: 'replacement_status_unknown', retryable: true \}/.test(read('lib/billing/reactivation.ts')))
}

globalThis.fetch = realFetch
// ══ CodeRabbit 8cd2e60 N2: fetch receives EXACTLY the signal AbortSignal.timeout returned, for 10 s ══
{
  const origTimeout = AbortSignal.timeout; const made = []
  AbortSignal.timeout = (ms) => { const sig = origTimeout.call(AbortSignal, ms); made.push({ ms, sig }); return sig }
  const srv = listServer([target(W0 + 1)]); install(srv)
  try { await findSubscriptionByOperation(Q) } finally { AbortSignal.timeout = origTimeout; globalThis.fetch = realFetch }
  ok('N2: the lookup passes the timeout factory\'s own signal (10 s) to fetch — not a substitute', made.length === 1 && made[0].ms === 10_000 && srv.calls[0].init.signal === made[0].sig)
}

console.log(`\nBilling SAFETY B1 (bounded operation lookup) tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
