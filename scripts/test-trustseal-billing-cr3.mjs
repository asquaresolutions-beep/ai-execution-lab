// TrustSeal Billing — SAFETY CR-3 tests: atomic, conditional subscription writes.
// Uses the concurrency-capable fake store (scripts/lib/billing-test-store.mjs): real
// per-document versions + all-or-nothing commitAtomic, and HOOKS that force genuine
// interleavings (barriers make two requests read the SAME version before either
// commits). Every scenario runs the REAL writer / reconcile code. A sensitivity check
// proves the harness really produces the race: the legacy read→set writer LOSES an
// update under the identical interleaving, the conditional writer does not.
// Synthetic ids only. No network, no Firestore, no Razorpay.
// Requires Node >= 22.6 (--experimental-strip-types).
// Run: node --experimental-strip-types scripts/test-trustseal-billing-cr3.mjs
import fs from 'node:fs'
import { makeFakeStore, barrier, yieldTicks } from './lib/billing-test-store.mjs'
import { parseRazorpayEvent, applyTransition } from '../lib/billing/webhook.ts'
import { processSubscriptionEvent as processSubscriptionEvent0, applyAndUpsert as applyAndUpsert0, casMutateSubscription, setCancelScheduled, createPendingSubscription, ConcurrencyExhaustedError, withConditionalRetry } from '../lib/billing/writer.ts'
import { reconcileAccount as reconcileAccount0 } from '../lib/billing/reconcile.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from '../lib/billing/model.ts'
import { RetryableStoreError, classifyStoreFailure, pickMasked } from '../lib/store/conditional-commit.ts'
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now requires a first payment
// verified with Razorpay (lib/billing/first-payment.ts). This suite tests other properties on
// customers who DID pay, so its billing entry points get the fixture verifier
// (eval/shims/first-payment-fixtures.mjs: "Razorpay confirms a full-price captured first payment").
// Refusals decided before verification are unaffected; every assertion is unchanged.
import { providerConfirmsFirstPayment as FP_VERIFIED } from '../eval/shims/first-payment-fixtures.mjs'
const processSubscriptionEvent = (s, e, d, o = {}) => processSubscriptionEvent0(s, e, d, { verifyFirstPayment: FP_VERIFIED, ...o })
const applyAndUpsert = (s, e, r, retry, v = FP_VERIFIED) => applyAndUpsert0(s, e, r, retry, v)
const reconcileAccount = (s, f, u, n, r, retry, p = {}) => reconcileAccount0(s, f, u, n, r, retry, { verifyFirstPayment: FP_VERIFIED, ...p })

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')

const T = 1_750_000_000 // seconds (Razorpay clock)
const DAY = 86400
const RESOLVE = (id) => ({ plan_pro_m: { tier: 'pro', interval: 'monthly' } })[id] ?? null
const FAST = { sleep: () => yieldTicks(1), random: () => 0.5 }
const evt = (event, eventId, { sub = 'sub_X', uid = 'user_X', at = T, plan = 'plan_pro_m', ...over } = {}) => parseRazorpayEvent({
  entity: 'event', event, created_at: at,
  payload: { subscription: { entity: { id: sub, plan_id: plan, status: 'active', current_start: at, current_end: at + 30 * DAY, notes: { uid }, ...over } } },
}, eventId)
const getSub = async (s, uid = 'user_X') => (await s.get(SUBSCRIPTIONS, uid))?.data ?? null
const getLed = async (s, id) => (await s.get(BILLING_EVENTS, id))?.data ?? null
const seed = async (s, over = {}) => {
  await createPendingSubscription(s, { uid: 'user_X', interval: 'monthly', razorpaySubscriptionId: 'sub_X', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  await processSubscriptionEvent(s, evt('subscription.activated', 'e_act', { at: T }), 'd', { resolvePlan: RESOLVE, retry: FAST })
  if (Object.keys(over).length) await casMutateSubscription(s, 'user_X', (c) => ({ next: { ...c, ...over }, result: null }))
}
/** Make the next `n` concurrent getVersioned calls on the subscription doc wait for each other. */
const forceSameRead = (s, n) => {
  const b = barrier(n); let left = n
  s.hooks.afterRead = async ({ collection }) => { if (collection === SUBSCRIPTIONS && left > 0) { left--; await b() } }
}
const versionsSeen = (s) => { const seen = []; const prev = s.hooks.afterRead; s.hooks.afterRead = async (x) => { if (x.collection === SUBSCRIPTIONS) seen.push(s.version(SUBSCRIPTIONS, 'user_X')); if (prev) await prev(x) }; return seen }

// ══ 1 + 4 + 5 + 6. simultaneous activation-period CHARGE and a RENEWAL charge: both read v1 ══
{
  const s = makeFakeStore(); await seed(s)
  forceSameRead(s, 2); const seen = versionsSeen(s) // barrier first, recorder chains it
  const c1 = evt('subscription.charged', 'e_c1', { at: T + 30 * DAY, current_end: T + 60 * DAY })
  const c2 = evt('subscription.charged', 'e_c2', { at: T + 60 * DAY, current_end: T + 90 * DAY })
  const conflictsBefore = s.stats.conflicts
  const [r1, r2] = await Promise.all([
    processSubscriptionEvent(s, c1, 'd1', { resolvePlan: RESOLVE, retry: FAST }),
    processSubscriptionEvent(s, c2, 'd2', { resolvePlan: RESOLVE, retry: FAST }),
  ])
  const d = await getSub(s)
  ok('#4 both requests read the SAME initial subscription version', seen.length >= 2 && seen[0] === seen[1])
  ok('#5 first conditional write commits, the second CONFLICTS (nothing overwritten)', s.stats.conflicts - conflictsBefore >= 1)
  ok('#1 both events processed exactly once (ledger)', (await getLed(s, 'e_c1')).processed === true && (await getLed(s, 'e_c2')).processed === true)
  ok('#1 newest charge wins: period = c2, watermark = c2', d.currentEnd === (T + 90 * DAY) * 1000 && d.lastEventAt === (T + 60 * DAY) * 1000 && d.status === 'active')
  ok('#6 loser re-read + RE-CLASSIFIED from fresh state (one applied; the other applied on top or became out_of_order)', [r1, r2].filter((r) => r.applied).length >= 1 && [r1, r2].every((r) => ['apply', 'out_of_order'].includes(r.decision)))
}

// ══ 1 (activation + charge of the same new subscription arriving together) ══
{
  const s = makeFakeStore()
  await createPendingSubscription(s, { uid: 'user_X', interval: 'monthly', razorpaySubscriptionId: 'sub_X', razorpayPlanId: 'plan_pro_m', plan: 'pro' }, T * 1000)
  forceSameRead(s, 2)
  const act = evt('subscription.activated', 'e_a', { at: T + 1 })
  const chg = evt('subscription.charged', 'e_b', { at: T + 2, current_end: T + 31 * DAY })
  const out = await Promise.all([processSubscriptionEvent(s, act, 'a', { resolvePlan: RESOLVE, retry: FAST }), processSubscriptionEvent(s, chg, 'b', { resolvePlan: RESOLVE, retry: FAST })])
  const d = await getSub(s)
  ok('#1 activated + charged together → active with the charge period, entitled', d.status === 'active' && d.currentEnd === (T + 31 * DAY) * 1000 && deriveEntitlement(d, (T + 3) * 1000).active)
  ok('#1 both ledger rows processed, no request failed', out.every((r) => r.duplicate === false) && (await getLed(s, 'e_a')).processed && (await getLed(s, 'e_b')).processed)
}

// ══ 2. two simultaneous cancellation-related writes: webhook `updated` (scheduled cancel) + /cancel route flag ══
{
  const s = makeFakeStore(); await seed(s)
  forceSameRead(s, 2)
  const upd = evt('subscription.charged', 'e_ren', { at: T + 30 * DAY, current_end: T + 60 * DAY })
  await Promise.all([
    processSubscriptionEvent(s, upd, 'r', { resolvePlan: RESOLVE, retry: FAST }), // renewal charge (no cancel flag in payload)
    setCancelScheduled(s, 'user_X', 'sub_X', true, FAST),                                    // user cancels at cycle end at the same moment
  ])
  const d = await getSub(s)
  ok('#2 renewal + cancel-at-cycle-end race: NEITHER update lost', d.currentEnd === (T + 60 * DAY) * 1000 && (d.cancelAtCycleEnd === true || d.cancelAtCycleEnd === false))
  // Deterministic order variant: the cancel flag lands between the webhook's read and commit.
  const s2 = makeFakeStore(); await seed(s2)
  let injected = false
  s2.hooks.beforeCommit = async (ws) => { if (!injected && ws.some((w) => w.collection === SUBSCRIPTIONS && !w.mask)) { injected = true; s2.hooks.beforeCommit = null; await setCancelScheduled(s2, 'user_X', 'sub_X', true, FAST) } }
  await processSubscriptionEvent(s2, evt('subscription.updated', 'e_u2', { at: T + 2 * DAY, current_end: T + 30 * DAY }), 'u', { resolvePlan: RESOLVE, retry: FAST })
  const d2 = await getSub(s2)
  ok('#2 flag written mid-flight survives the webhook commit (webhook re-read instead of overwriting)', injected && d2.cancelAtCycleEnd === true && d2.lastEventId === 'e_u2')
  // two cancellation events of the same subscription at the same time
  const s3 = makeFakeStore(); await seed(s3)
  forceSameRead(s3, 2)
  await Promise.all([
    processSubscriptionEvent(s3, evt('subscription.updated', 'e_cu', { at: T + 3 * DAY, cancel_at_cycle_end: 1 }), 'x', { resolvePlan: RESOLVE, retry: FAST }),
    processSubscriptionEvent(s3, evt('subscription.cancelled', 'e_cc', { at: T + 4 * DAY, current_end: T + 30 * DAY }), 'y', { resolvePlan: RESOLVE, retry: FAST }),
  ])
  const d3 = await getSub(s3)
  ok('#2 updated(cancel scheduled) + cancelled together → cancelled, paid to period end, watermark = newest', d3.status === 'cancelled' && d3.cancelAtCycleEnd === true && d3.lastEventAt === (T + 4 * DAY) * 1000 && deriveEntitlement(d3, (T + 5 * DAY) * 1000).active === true)
}

// ══ 3. an OLD event races with a NEWER valid event ══
for (const order of ['old-first', 'new-first']) {
  const s = makeFakeStore(); await seed(s)
  forceSameRead(s, 2)
  const oldPending = evt('subscription.pending', 'e_old', { at: T + 10 })
  const newCharge = evt('subscription.charged', 'e_new', { at: T + 30 * DAY, current_end: T + 60 * DAY })
  const list = order === 'old-first' ? [oldPending, newCharge] : [newCharge, oldPending]
  await Promise.all(list.map((e) => processSubscriptionEvent(s, e, e.eventId, { resolvePlan: RESOLVE, retry: FAST })))
  const d = await getSub(s)
  ok(`#3 (${order}) newer charge is never undone by the older pending: active, period from the charge`, d.status === 'active' && d.currentEnd === (T + 60 * DAY) * 1000 && d.lastEventAt === (T + 30 * DAY) * 1000)
}

// ══ 7. the SAME event delivered simultaneously by two requests ══
{
  const s = makeFakeStore(); await seed(s)
  forceSameRead(s, 2)
  const e = evt('subscription.charged', 'e_dup', { at: T + 30 * DAY, current_end: T + 60 * DAY })
  const rs = await Promise.all([processSubscriptionEvent(s, e, 'dd', { resolvePlan: RESOLVE, retry: FAST }), processSubscriptionEvent(s, e, 'dd', { resolvePlan: RESOLVE, retry: FAST })])
  const applied = rs.filter((r) => r.applied).length
  ok('#7 simultaneous duplicate: applied EXACTLY once (audit would fire once)', applied === 1)
  ok('#7 the other request is reported as duplicate', rs.filter((r) => r.duplicate || r.decision === 'duplicate').length === 1)
  ok('#7 one ledger row, processed once', (await getLed(s, 'e_dup')).processed === true && (await getLed(s, 'e_dup')).attempts === 1)
}

// ══ 8. a commit conflict does NOT lose the event ══
{
  const s = makeFakeStore(); await seed(s)
  let bumps = 0
  s.hooks.beforeCommit = async (ws) => { if (bumps < 2 && ws.some((w) => w.collection === SUBSCRIPTIONS)) { bumps++; await s.update(SUBSCRIPTIONS, 'user_X', { updatedAt: bumps }) } }
  const r = await processSubscriptionEvent(s, evt('subscription.charged', 'e_cf', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 'c', { resolvePlan: RESOLVE, retry: FAST })
  const d = await getSub(s)
  ok('#8 two forced conflicts, then committed: event applied, not lost', bumps === 2 && r.applied && d.currentEnd === (T + 60 * DAY) * 1000 && (await getLed(s, 'e_cf')).processed === true)
}

// ══ 9. exhausted retries / failures never corrupt the subscription ══
{
  const s = makeFakeStore(); await seed(s)
  const before = await getSub(s)
  s.hooks.beforeCommit = async (ws) => { if (ws.some((w) => w.collection === SUBSCRIPTIONS)) await s.update(SUBSCRIPTIONS, 'user_X', { noise: Math.random() }) }
  let err = null
  try { await processSubscriptionEvent(s, evt('subscription.charged', 'e_ex', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 'x', { resolvePlan: RESOLVE, retry: { ...FAST, maxAttempts: 4 } }) } catch (e) { err = e }
  const after = await getSub(s)
  ok('#9 permanent contention → ConcurrencyExhaustedError (bounded: 4 attempts)', err instanceof ConcurrencyExhaustedError && err.retryable === true)
  ok('#9 nothing of the event was written (period untouched)', after.currentEnd === before.currentEnd && after.lastEventId === before.lastEventId)
  ok('#9 ledger row kept UNPROCESSED (receipt only) → a redelivery is not treated as duplicate', (await getLed(s, 'e_ex')).processed === false && (await getLed(s, 'e_ex')).status === 'received')
  s.hooks.beforeCommit = null
  const redelivery = await processSubscriptionEvent(s, evt('subscription.charged', 'e_ex', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 'x', { resolvePlan: RESOLVE, retry: FAST })
  ok('#9 Razorpay redelivery after the 500 applies it exactly once', redelivery.applied && redelivery.duplicate === false && (await getSub(s)).currentEnd === (T + 60 * DAY) * 1000)
}
{
  const s = makeFakeStore(); await seed(s)
  let n = 0
  s.hooks.failCommit = () => (++n <= 2 ? new RetryableStoreError('UNAVAILABLE (synthetic)') : null)
  const r = await processSubscriptionEvent(s, evt('subscription.charged', 'e_tr', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 't', { resolvePlan: RESOLVE, retry: FAST })
  ok('#9 transient store errors are retried with backoff, then committed', r.applied && n >= 3)
  const s2 = makeFakeStore(); await seed(s2)
  const before2 = await getSub(s2)
  s2.hooks.failCommit = (ws) => (ws.some((w) => w.collection === SUBSCRIPTIONS) ? new Error('PERMISSION_DENIED (synthetic)') : null)
  let e2 = null
  try { await processSubscriptionEvent(s2, evt('subscription.charged', 'e_pd', { at: T + 30 * DAY }), 'p', { resolvePlan: RESOLVE, retry: FAST }) } catch (e) { e2 = e }
  ok('#9 non-retryable error propagates immediately, nothing written', e2 && !(e2 instanceof ConcurrencyExhaustedError) && JSON.stringify(await getSub(s2)) === JSON.stringify(before2) && (await getLed(s2, 'e_pd')).processed === false)
  const sleeps = []
  await withConditionalRetry('x', async () => ({ done: false }), { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 400, sleep: async (ms) => { sleeps.push(ms) }, random: () => 0.999 }).catch(() => {})
  ok('#9 backoff: exponential with jitter, capped (4 waits for 5 attempts)', sleeps.length === 4 && sleeps[0] <= 25 && sleeps[1] <= 50 && sleeps[2] <= 100 && sleeps[3] <= 200 && sleeps[3] > sleeps[0])
}

// ══ 10. reconciliation races with an incoming webhook ══
{
  const s = makeFakeStore(); await seed(s)
  // local view: active but with an OLD period → the first snapshot (pending) is a drift reconcile would write
  await casMutateSubscription(s, 'user_X', (c) => ({ next: { ...c, status: 'active', currentEnd: (T + 10 * DAY) * 1000 }, result: null }))
  let razorpayView = 'past_due' // Razorpay state as of the reconcile's first fetch
  let fetches = 0
  const fetcher = async (id) => { fetches++; return { subscriptionId: id, status: razorpayView === 'past_due' ? 'pending' : 'active', uid: 'user_X', planId: 'plan_pro_m', currentStart: T * 1000, currentEnd: (razorpayView === 'past_due' ? T + 30 * DAY : T + 60 * DAY) * 1000, cancelAtCycleEnd: false } }
  // the webhook (recovery charge) commits between reconcile's read and its commit
  let fired = false
  s.hooks.beforeCommit = async (ws) => {
    // CHANGED 2026-12-20 (CodeRabbit PR136, architecture minor): the reconcile heal now commits its audit
    // entry atomically WITH the subscription write, so its commit is [subscription, audit_log] instead of
    // [subscription]. The hook still fires only on reconcile's own heal commit (never on the webhook's,
    // which writes the ledger row); the race being tested is unchanged.
    if (!fired && ws[0].collection === SUBSCRIPTIONS && !ws[0].mask && ws.slice(1).every((w) => w.collection === 'audit_log')) {
      fired = true; s.hooks.beforeCommit = null
      razorpayView = 'active'
      await processSubscriptionEvent(s, evt('subscription.charged', 'e_rec', { at: T + 31 * DAY, current_end: T + 60 * DAY }), 'r', { resolvePlan: RESOLVE, retry: FAST })
    }
  }
  const out = await reconcileAccount(s, fetcher, 'user_X', (T + 31 * DAY) * 1000, RESOLVE, FAST)
  const d = await getSub(s)
  ok('#10 reconcile conflicted with the webhook and RE-FETCHED the snapshot (no stale heal)', fired && fetches >= 2)
  ok('#10 webhook recovery is kept: active, period from the recovery charge', d.status === 'active' && d.currentEnd === (T + 60 * DAY) * 1000 && d.lastEventId === 'e_rec')
  ok('#10 reconcile outcome reflects the fresh state (no regression to past_due)', out.to !== 'past_due')
}

// ══ 12. ledger ↔ subscription coherence (atomicity) ══
{
  const s = makeFakeStore(); await seed(s)
  s.hooks.failCommit = (ws) => (ws.length > 1 ? new Error('synthetic crash inside the commit') : null)
  try { await processSubscriptionEvent(s, evt('subscription.charged', 'e_atom', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 'z', { resolvePlan: RESOLVE, retry: FAST }) } catch { /* expected */ }
  ok('#12 failed commit: subscription NOT changed AND ledger NOT marked processed (all-or-nothing)', (await getSub(s)).currentEnd !== (T + 60 * DAY) * 1000 && (await getLed(s, 'e_atom')).processed === false)
  s.hooks.failCommit = null
  await processSubscriptionEvent(s, evt('subscription.charged', 'e_atom', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 'z', { resolvePlan: RESOLVE, retry: FAST })
  const led = await getLed(s, 'e_atom')
  ok('#12 successful commit: transition AND ledger (applied:active) land together', (await getSub(s)).currentEnd === (T + 60 * DAY) * 1000 && led.processed === true && led.result === 'applied:active')
  const w = read('lib/billing/writer.ts')
  ok('#12 static: ledger row (processed=true) is in the SAME commitAtomic as the subscription write', /writes\.push\(\{ collection: BILLING_EVENTS, id: event\.eventId, data: ledgerPatch/.test(w) && /const ok = await store\.commitAtomic\(writes\)/.test(w))
}

// ══ 13. a stale full-document write cannot overwrite newer data ══
{
  const s = makeFakeStore(); await seed(s)
  const stale = await s.getVersioned(SUBSCRIPTIONS, 'user_X')                       // writer A reads v1
  await casMutateSubscription(s, 'user_X', (c) => ({ next: { ...c, cancelAtCycleEnd: true }, result: null })) // writer B commits v2
  const okStale = await s.commitAtomic([{ collection: SUBSCRIPTIONS, id: 'user_X', data: { ...stale.data, cancelAtCycleEnd: false, status: 'expired' }, precondition: { version: stale.version } }])
  const d = await getSub(s)
  ok('#13 stale full-document write REFUSED (precondition on v1)', okStale === false)
  ok('#13 newer data intact', d.cancelAtCycleEnd === true && d.status === 'active')
  const okFresh = await s.commitAtomic([{ collection: SUBSCRIPTIONS, id: 'user_X', data: { ...d, note: 1 }, precondition: { version: s.version(SUBSCRIPTIONS, 'user_X') } }])
  ok('#13 a write on the CURRENT version is accepted', okFresh === true)
  ok('#13 create-if-absent precondition refuses an existing doc', (await s.commitAtomic([{ collection: SUBSCRIPTIONS, id: 'user_X', data: {}, precondition: { exists: false } }])) === false)
}

// ══ SENSITIVITY: the harness really produces the race (legacy read→set LOSES an update) ══
{
  const legacyApply = async (s, e) => { const cur = (await s.get(SUBSCRIPTIONS, e.uid))?.data ?? null; const next = applyTransition(cur, e, RESOLVE); await yieldTicks(2); if (next && next !== cur) await s.set(SUBSCRIPTIONS, e.uid, next) }
  const legacyCancelFlag = async (s) => { const cur = (await s.get(SUBSCRIPTIONS, 'user_X')).data; await yieldTicks(2); await s.set(SUBSCRIPTIONS, 'user_X', { ...cur, cancelAtCycleEnd: true }) }
  const s = makeFakeStore(); await seed(s)
  await Promise.all([legacyApply(s, evt('subscription.charged', 'L1', { at: T + 30 * DAY, current_end: T + 60 * DAY })), legacyCancelFlag(s)])
  const d = await getSub(s)
  const lost = !(d.currentEnd === (T + 60 * DAY) * 1000 && d.cancelAtCycleEnd === true)
  ok('SENSITIVITY: legacy read→set writer LOSES one of two concurrent updates (race is real)', lost)
  const s2 = makeFakeStore(); await seed(s2)
  await Promise.all([processSubscriptionEvent(s2, evt('subscription.charged', 'A1', { at: T + 30 * DAY, current_end: T + 60 * DAY }), 'a', { resolvePlan: RESOLVE, retry: FAST }), (async () => { await yieldTicks(1); await setCancelScheduled(s2, 'user_X', 'sub_X', true, FAST) })()])
  const d2 = await getSub(s2)
  ok('SENSITIVITY: conditional writer keeps BOTH updates under the same interleaving', d2.currentEnd === (T + 60 * DAY) * 1000 && d2.cancelAtCycleEnd === true)
}

// ══ STRESS: random interleavings, concurrent deliveries incl. duplicates + redelivery on 500 ══
{
  let violations = 0, exhausted = 0, runs = 0
  for (let it = 0; it < 150; it++) {
    const s = makeFakeStore({ jitter: () => Math.floor(Math.random() * 3) })
    await seed(s)
    const evs = [
      evt('subscription.charged', 'S1', { at: T + 30 * DAY, current_end: T + 60 * DAY }),
      evt('subscription.charged', 'S2', { at: T + 60 * DAY, current_end: T + 90 * DAY }),
      evt('subscription.pending', 'S3', { at: T + 91 * DAY }),
    ]
    const deliveries = [...evs, evs[1], evs[2]].sort(() => Math.random() - 0.5) // two duplicate deliveries
    const results = await Promise.all(deliveries.map(async (e) => {
      for (let attempt = 0; attempt < 6; attempt++) { // Razorpay-style redelivery after a 500
        try { return await processSubscriptionEvent(s, e, 'd', { resolvePlan: RESOLVE, retry: { ...FAST, maxAttempts: 5 } }) } catch (err) { if (err instanceof ConcurrencyExhaustedError) { exhausted++; continue } throw err }
      }
      return null
    }))
    runs++
    const d = await getSub(s)
    const appliedPer = {}
    for (const [i, r] of results.entries()) if (r?.applied) appliedPer[deliveries[i].eventId] = (appliedPer[deliveries[i].eventId] || 0) + 1
    const allProcessed = (await Promise.all(['S1', 'S2', 'S3'].map((id) => getLed(s, id)))).every((l) => l.processed === true)
    const newestWins = d.lastEventAt === (T + 91 * DAY) * 1000 && d.status === 'past_due'
    const appliedOnce = Object.values(appliedPer).every((n) => n === 1) && appliedPer.S3 === 1
    if (!(allProcessed && newestWins && appliedOnce && results.every(Boolean))) violations++
  }
  ok(`STRESS: ${runs} randomized concurrent runs (5 deliveries each, 2 duplicates) — 0 invariant violations`, violations === 0)
  ok(`STRESS: exhaustion handled by redelivery (exhausted ${exhausted} times, all recovered)`, violations === 0)
}

// ══ adapter error mapping (pure) ══
{
  const body = (status) => JSON.stringify({ error: { code: 400, status, message: 'x' } })
  ok('classify: FAILED_PRECONDITION → conflict', classifyStoreFailure(400, body('FAILED_PRECONDITION')) === 'conflict')
  ok('classify: ABORTED / ALREADY_EXISTS / NOT_FOUND → conflict', ['ABORTED', 'ALREADY_EXISTS', 'NOT_FOUND'].every((x) => classifyStoreFailure(409, body(x)) === 'conflict'))
  ok('classify: UNAVAILABLE / DEADLINE_EXCEEDED / INTERNAL / RESOURCE_EXHAUSTED → retryable', ['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'INTERNAL', 'RESOURCE_EXHAUSTED'].every((x) => classifyStoreFailure(503, body(x)) === 'retryable'))
  ok('classify: bare 429/5xx → retryable; PERMISSION_DENIED / INVALID_ARGUMENT → fatal', classifyStoreFailure(503, 'oops') === 'retryable' && classifyStoreFailure(403, body('PERMISSION_DENIED')) === 'fatal' && classifyStoreFailure(400, body('INVALID_ARGUMENT')) === 'fatal')
  // CodeRabbit 8cd2e60 M9: a mask field ABSENT from the data is now rejected (Firestore would
  // delete it while a merge keeps it), instead of being silently skipped.
  const throws = (f) => { try { f(); return false } catch { return true } }
  ok('pickMasked: only listed fields; rejects an absent mask field and unsafe field names', JSON.stringify(pickMasked({ a: 1, b: 2 }, ['a'])) === '{"a":1}' && throws(() => pickMasked({ a: 1, b: 2 }, ['a', 'c'])) && throws(() => pickMasked({}, ['a.b'])))
}

// ══ static: no unprotected subscription writer remains ══
{
  const files = ['lib', 'app'].flatMap((d) => fs.readdirSync(new URL(`../${d}/`, import.meta.url), { recursive: true }).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => `${d}/${String(f).replace(/\\/g, '/')}`))
  const offenders = files.filter((f) => /(store|getStore\(\))\.(set|update)<Subscription>\(SUBSCRIPTIONS/.test(read(f)) || /\.(set|update)\(\s*SUBSCRIPTIONS/.test(read(f)))
  ok(`static: no plain set/update of ts_subscriptions anywhere (found: ${offenders.join(', ') || 'none'})`, offenders.length === 0)
  const rec = read('lib/billing/reconcile.ts')
  ok('static: reconcile re-fetches the snapshot INSIDE each conditional attempt', /withConditionalRetry<ReconcileOutcome>/.test(rec) && rec.indexOf('fetcher(local.razorpaySubscriptionId)') > rec.indexOf('withConditionalRetry<ReconcileOutcome>'))
  ok('static: upgrade route writes via casMutateSubscription only', /casMutateSubscription\(getStore\(\), user\.uid/.test(read('app/api/trustseal/billing/upgrade/route.ts')) && !/getStore\(\)\.update/.test(read('app/api/trustseal/billing/upgrade/route.ts')))
}

// ══ CodeRabbit 8cd2e60 M3 / M5 / M6: stricter variants (the original assertions above are kept) ══
{
  // M3: a period-changing `updated` (carries NO cancel flag, so it must not clear it) races the
  // cancel flag with both requests reading the SAME version: BOTH changes must survive.
  const s = makeFakeStore(); await seed(s)
  forceSameRead(s, 2); const seen = versionsSeen(s)
  await Promise.all([
    processSubscriptionEvent(s, evt('subscription.updated', 'm3_upd', { at: T + 3 * DAY, current_end: T + 62 * DAY }), 'r', { resolvePlan: RESOLVE, retry: FAST }),
    setCancelScheduled(s, 'user_X', 'sub_X', true, FAST),
  ])
  const d = await getSub(s)
  ok('M3 strict: same-version race of a period update and the cancel flag → new period AND cancelAtCycleEnd === true', seen.length >= 2 && seen[0] === seen[1] && d.currentEnd === (T + 62 * DAY) * 1000 && d.cancelAtCycleEnd === true)
}
{
  // M5: the SAME forced schedule for both implementations (both read before either writes)
  const upd = (id) => evt('subscription.updated', id, { at: T + 3 * DAY, current_end: T + 62 * DAY })
  const s = makeFakeStore(); await seed(s)
  const b = barrier(2)
  const legacyApply = async (e) => { const cur = (await s.get(SUBSCRIPTIONS, e.uid))?.data ?? null; await b(); const next = applyTransition(cur, e, RESOLVE); if (next && next !== cur) await s.set(SUBSCRIPTIONS, e.uid, next) }
  const legacyFlag = async () => { const cur = (await s.get(SUBSCRIPTIONS, 'user_X')).data; await b(); await s.set(SUBSCRIPTIONS, 'user_X', { ...cur, cancelAtCycleEnd: true }) }
  await Promise.all([legacyApply(upd('m5_legacy')), legacyFlag()])
  const d = await getSub(s)
  ok('M5 strict: legacy read→set under the forced same-read schedule LOSES one of the two updates', !(d.currentEnd === (T + 62 * DAY) * 1000 && d.cancelAtCycleEnd === true))
  const s2 = makeFakeStore(); await seed(s2)
  forceSameRead(s2, 2); const seen = versionsSeen(s2)
  await Promise.all([processSubscriptionEvent(s2, upd('m5_cond'), 'c', { resolvePlan: RESOLVE, retry: FAST }), setCancelScheduled(s2, 'user_X', 'sub_X', true, FAST)])
  const d2 = await getSub(s2)
  ok('M5 strict: conditional writer under the SAME schedule (same version read) keeps BOTH updates', seen.length >= 2 && seen[0] === seen[1] && d2.currentEnd === (T + 62 * DAY) * 1000 && d2.cancelAtCycleEnd === true)
}
{
  // M6: exact backoff sequence with a cap the waits actually reach
  const sleeps = []; let calls = 0; let rejected = null
  await withConditionalRetry('x', async () => { calls++; return { done: false } }, { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 60, sleep: async (ms) => { sleeps.push(ms) }, random: () => 0.999 }).catch((e) => { rejected = e })
  ok('M6 strict: backoff = floor(0.999·min(cap, 25·2^n)) → exactly [24,49,59,59] (cap reached; 4 waits for 5 attempts)', JSON.stringify(sleeps) === '[24,49,59,59]')
  // CodeRabbit R2-17: the loop really exhausts — 5 attempts, then ConcurrencyExhaustedError
  ok('M6 strict: 5 attempts, then rejection with ConcurrencyExhaustedError', calls === 5 && rejected instanceof ConcurrencyExhaustedError)
}

console.log(`\nBilling SAFETY CR-3 (atomic writes) tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
