#!/usr/bin/env node
// Emergency containment tests for lib/billing/pause.ts (production master ae87224 + gate).
// OFFLINE, MOCKED ONLY. Loads the REAL route handlers with module hooks that replace:
//   • next/server            → minimal NextResponse
//   • @/lib/trustseal/account → requireUser() returns globalThis.__T.user (no token check)
//   • @/lib/billing/razorpay  → records every call; no network
//   • @/lib/store/adapter     → a real in-memory MemoryStore behind a recorder that counts
//                               every read and every write
// Global fetch throws, so any network attempt fails the run. Env values are dummies.
// CHANGED 2026-12-21 (owner-approved, compatibility only): the mocks also cover the interfaces the
// first-payment release (PR #136) uses — Razorpay findSubscriptionByOperation and
// verifyFirstPaymentWithRazorpay (recorded like every other call, returning the real result
// types), and the store's getVersioned / commitAtomic / create, which DELEGATE to the real
// MemoryStore when it implements them (reads and every committed write are counted exactly like
// get / set). On a MemoryStore without them (master) they still throw, as before.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-emergency-pause.mjs
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }

let netCalls = 0
globalThis.fetch = async () => { netCalls++; throw new Error('network disabled in test') }

for (const k of Object.keys(process.env)) if (/^(RAZORPAY_|NEXT_PUBLIC_RAZORPAY|FIREBASE_|STORE_FILE|CRON_SECRET)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_dummy_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_dummy_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_dummy_biz_m'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_dummy_emergency_test'
process.env.CRON_SECRET = 'cron_dummy_emergency_test'

const S = (globalThis.__T = { user: null, rzp: [], reads: 0, writes: [], snapshot: null })
const MEM_URL = pathToFileURL(path.join(ROOT, 'lib/store/memory-store.ts')).href

const MOCKS = {
  'next/server': `export const NextResponse = { json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {}, async json() { return body } } } }`,
  '@/lib/trustseal/account': `export async function requireUser() { return globalThis.__T.user }`,
  '@/lib/billing/razorpay': `
    const T = () => globalThis.__T
    export async function createSubscription(a) { T().rzp.push(['createSubscription', a.planId]); return { id: 'sub_mock_new', status: 'created', shortUrl: 'https://example.invalid/checkout', planId: a.planId, customerId: null } }
    export async function scheduleSubscriptionPlanChange(id, plan) { T().rzp.push(['scheduleSubscriptionPlanChange', plan]); return true } // CHANGED 2026-12-22: /upgrade schedules the plan change for the next cycle (the immediate change is removed)
    export async function cancelSubscription(id, atEnd) { T().rzp.push(['cancelSubscription', id]); return true }
    export async function fetchSubscriptionSnapshot(id) { T().rzp.push(['fetchSubscriptionSnapshot', id]); return T().snapshot }
    // read-only lookups of the first-payment release; results use the real FindByOperationResult /
    // FirstPaymentCheck shapes (no subscription found; verification unavailable = fail-closed)
    export async function findSubscriptionByOperation(q) { T().rzp.push(['findSubscriptionByOperation', q.operationId]); return { status: 'not_found' } }
    export async function verifyFirstPaymentWithRazorpay(q) { T().rzp.push(['verifyFirstPaymentWithRazorpay', q.subscriptionId]); return { status: 'unavailable', reason: 'lookup_failed' } }
    // CHANGED (renewal payment verification, 2026-12-22): the webhook / cron routes now import the
    // read-only period verifier; the mock confirms exactly the claimed period (real PeriodCheck shape).
    export async function verifyPeriodPaymentWithRazorpay(q) { T().rzp.push(['verifyPeriodPaymentWithRazorpay', q.subscriptionId]); return { status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: q.invoiceId ?? 'inv_mock', paymentId: q.paymentId ?? 'pay_mock', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } } }
    // CHANGED (late refunds, 2026-12-22): the webhook / cron routes now also import the read-only refund
    // list lookup; recorded like every other call, it reports no refunds (real RefundListLookup shape).
    export async function fetchPaymentRefunds(id) { T().rzp.push(['fetchPaymentRefunds', id]); return [] }`,
  '@/lib/store/adapter': `
    import { MemoryStore } from ${JSON.stringify(MEM_URL)}
    const T = () => globalThis.__T
    T().newStore = () => { T().mem = new MemoryStore() }
    T().newStore()
    const rec = (op) => (c, id) => T().writes.push([op, c, id])
    const store = {
      name: 'mock',
      async get(c, id) { T().reads++; return T().mem.get(c, id) },
      async query(c, o) { T().reads++; return T().mem.query(c, o) },
      async set(c, id, d) { rec('set')(c, id); return T().mem.set(c, id, d) },
      async update(c, id, p) { rec('update')(c, id); return T().mem.update(c, id, p) },
      async delete(c, id) { rec('delete')(c, id); return T().mem.delete(c, id) },
      async increment(c, id, f, by) { rec('increment')(c, id); return T().mem.increment(c, id, f, by) },
    }
    const real = (k) => typeof T().mem[k] === 'function'
    const missing = (k) => async () => { throw new Error('unexpected store method ' + k) }
    store.create = async (c, id, d) => { if (!real('create')) return missing('create')(); rec('create')(c, id); return T().mem.create(c, id, d) }
    store.getVersioned = async (c, id) => { if (!real('getVersioned')) return missing('getVersioned')(); T().reads++; return T().mem.getVersioned(c, id) }
    store.commitAtomic = async (ws) => { if (!real('commitAtomic')) return missing('commitAtomic')(); for (const w of ws) rec('commit')(w.collection, w.id); return T().mem.commitAtomic(ws) }
    export function getStore() { return store }`,
  // CHANGED 2026-12-22 (UI/billing safety review): the in-place upgrade now has its own switch,
  // IN_PLACE_UPGRADE_ENABLED (false in lib/billing/pause.ts). The pause-lifted control turns it on as
  // well, so it still proves the pause gate alone is what blocks /upgrade. With the real switch the
  // upgrade stays at 503 upgrade_unavailable: test-trustseal-billing-ui-safety.mjs asserts that.
  'pause-off': `export const PAID_BILLING_PAUSED = false
    export const BILLING_PAUSED_ERROR = 'billing_temporarily_unavailable'
    export const IN_PLACE_UPGRADE_ENABLED = true
    export const UPGRADE_UNAVAILABLE_ERROR = 'upgrade_unavailable'`,
}
function resolveFile(base) {
  for (const c of [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return pathToFileURL(c).href
  return null
}
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === '@/lib/billing/pause' && ctx.parentURL?.includes('pause=off')) return { url: 'mock:pause-off', shortCircuit: true }
    if (MOCKS[spec]) return { url: 'mock:' + spec, shortCircuit: true }
    if (spec.startsWith('@/')) { const u = resolveFile(path.join(ROOT, spec.slice(2))); if (u) return { url: u, shortCircuit: true } }
    if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.startsWith('file:')) {
      const u = resolveFile(path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), spec)); if (u) return { url: u, shortCircuit: true }
    }
    if (ctx.parentURL?.startsWith('mock:')) return next(spec, { ...ctx, parentURL: pathToFileURL(path.join(ROOT, 'package.json')).href })
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.startsWith('mock:')) return { format: 'module', source: MOCKS[url.slice(5)], shortCircuit: true }
    return next(url, ctx)
  },
})

const reset = () => { S.rzp = []; S.reads = 0; S.writes = []; S.snapshot = null; S.newStore() }
const seed = async (doc) => { if (doc) await S.mem.set('ts_subscriptions', doc.id, doc) } // NOT counted
const route = (p, off = false) => import(pathToFileURL(path.join(ROOT, `app/api/${p}/route.ts`)).href + (off ? '?pause=off' : ''))
const post = (body) => new Request('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

const pause = await import(pathToFileURL(path.join(ROOT, 'lib/billing/pause.ts')).href)
ok('pause: PAID_BILLING_PAUSED is true', pause.PAID_BILLING_PAUSED === true)
ok('pause: error code', pause.BILLING_PAUSED_ERROR === 'billing_temporarily_unavailable')

const DAY = 86400_000, NOW = Date.now()
const sub = (over = {}) => ({ id: 'u1', accountId: 'u1', plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_live_existing', razorpayPlanId: 'plan_dummy_pro_m', currentStart: NOW - DAY, currentEnd: NOW + 29 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: NOW - DAY, ...over })

// ── 1. The three gated routes ────────────────────────────────────
const CASES = [
  { label: 'subscribe (pro)', p: 'trustseal/billing/subscribe', body: { interval: 'monthly', plan: 'pro' }, state: null, expect: 'createSubscription' },
  { label: 'subscribe (business)', p: 'trustseal/billing/subscribe', body: { interval: 'monthly', plan: 'business' }, state: null, expect: 'createSubscription' },
  { label: 'reactivate', p: 'trustseal/billing/reactivate', body: {}, state: sub({ cancelAtCycleEnd: true }), expect: 'createSubscription' },
  { label: 'upgrade', p: 'trustseal/billing/upgrade', body: {}, state: sub(), expect: 'scheduleSubscriptionPlanChange', status: 202 }, // CHANGED 2026-12-22: /upgrade schedules the plan change for the next cycle (the immediate change is removed) — answered 202 (scheduled)
]
for (const c of CASES) {
  const { POST } = await route(c.p)
  reset(); S.user = null; await seed(c.state)
  let r = await POST(post(c.body))
  ok(`${c.label}: unauthenticated → 401`, r.status === 401)
  ok(`${c.label}: unauthenticated → no Razorpay call, read or write`, S.rzp.length === 0 && S.reads === 0 && S.writes.length === 0)

  reset(); S.user = { uid: 'u1', email: '' }; await seed(c.state)
  r = await POST(post(c.body))
  ok(`${c.label}: authenticated while paused → 503`, r.status === 503)
  ok(`${c.label}: body is exactly {error:'billing_temporarily_unavailable'}`, JSON.stringify(r.body) === JSON.stringify({ error: 'billing_temporarily_unavailable' }))
  ok(`${c.label}: response is not cacheable`, r.headers?.['cache-control'] === 'private, no-store')
  ok(`${c.label}: zero Razorpay requests`, S.rzp.length === 0)
  ok(`${c.label}: zero store reads`, S.reads === 0)
  ok(`${c.label}: zero store writes`, S.writes.length === 0)
  const after = (await S.mem.get('ts_subscriptions', 'u1'))?.data ?? null
  ok(`${c.label}: stored subscription unchanged`, JSON.stringify(after) === JSON.stringify(c.state))

  // Control: the same request with the pause lifted DOES reach Razorpay and the store,
  // so the zero counts above come from the gate, not from the mocks.
  const off = await route(c.p, true)
  reset(); S.user = { uid: 'u1', email: '' }; await seed(c.state)
  r = await off.POST(post(c.body))
  ok(`${c.label}: control (pause lifted) reaches Razorpay (${c.expect})`, r.status === (c.status ?? 200) && S.rzp.some(([f]) => f === c.expect))
  ok(`${c.label}: control (pause lifted) reads the store`, S.reads > 0)
}
ok('no network attempt so far', netCalls === 0)

// ── 2. Preserved while paused ────────────────────────────────────
{ // cancel
  const { POST } = await route('trustseal/billing/cancel')
  reset(); S.user = { uid: 'u1', email: '' }; await seed(sub())
  const r = await POST(post())
  ok('cancel: still works while paused (200)', r.status === 200)
  ok('cancel: still asks Razorpay to cancel the existing subscription', S.rzp.length === 1 && S.rzp[0][0] === 'cancelSubscription' && S.rzp[0][1] === 'sub_live_existing')
  ok('cancel: still records cancel-at-cycle-end', (await S.mem.get('ts_subscriptions', 'u1')).data.cancelAtCycleEnd === true)
}
{ // status
  const { GET } = await route('trustseal/billing/status')
  reset(); S.user = { uid: 'u1', email: '' }; await seed(sub())
  const r = await GET(new Request('http://localhost/x'))
  ok('status: still works while paused', r.status === 200 && r.body.plan === 'pro' && r.body.active === true)
  ok('status: no Razorpay call, no write', S.rzp.length === 0 && S.writes.length === 0)
}
{ // webhook: an automatic renewal (subscription.charged) still extends access
  const { POST } = await route('trustseal/webhooks/razorpay')
  reset(); await seed(sub())
  const start = NOW + 29 * DAY, end = start + 30 * DAY
  const payload = { entity: 'event', event: 'subscription.charged', created_at: Math.floor(NOW / 1000), payload: {
    subscription: { entity: { id: 'sub_live_existing', plan_id: 'plan_dummy_pro_m', status: 'active', current_start: Math.floor(start / 1000), current_end: Math.floor(end / 1000), notes: { uid: 'u1' } } },
    payment: { entity: { id: 'pay_dummy_renewal', amount: 49900, currency: 'INR', status: 'captured' } } } }
  const body = JSON.stringify(payload)
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body, 'utf8').digest('hex')
  const mk = (s) => new Request('http://localhost/api/trustseal/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': s, 'x-razorpay-event-id': 'evt_dummy_renewal', 'content-type': 'application/json' }, body })
  const bad = await POST(mk('0'.repeat(64)))
  ok('webhook: invalid signature still refused (401)', bad.status === 401)
  const r = await POST(mk(sig))
  const rec = (await S.mem.get('ts_subscriptions', 'u1')).data
  ok('webhook: renewal still accepted while paused (200)', r.status === 200)
  ok('webhook: renewal still extends currentEnd', rec.currentEnd === Math.floor(end / 1000) * 1000 && rec.status === 'active' && rec.plan === 'pro')
  // CHANGED (renewal payment verification): the renewal is verified through the READ-ONLY period
  // verifier (allowed alongside the snapshot read); still no Razorpay mutation.
  ok('webhook: makes no Razorpay mutation', !S.rzp.some(([f]) => f !== 'fetchSubscriptionSnapshot' && f !== 'verifyPeriodPaymentWithRazorpay'))
  ok('webhook: the renewal extension was verified (read-only) before it applied', S.rzp.some(([f, id]) => f === 'verifyPeriodPaymentWithRazorpay' && id === 'sub_live_existing'))
}
{ // reconcile cron
  const { GET } = await route('cron/billing-reconcile')
  reset(); await seed(sub({ currentEnd: NOW - 2 * DAY }))
  const unauth = await GET(new Request('http://localhost/api/cron/billing-reconcile'))
  ok('reconcile: still requires the cron secret (401)', unauth.status === 401)
  S.snapshot = { subscriptionId: 'sub_live_existing', status: 'active', uid: 'u1', planId: 'plan_dummy_pro_m', currentStart: NOW - DAY, currentEnd: NOW + 29 * DAY, cancelAtCycleEnd: false }
  const r = await GET(new Request('http://localhost/api/cron/billing-reconcile', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }))
  ok('reconcile: still runs while paused (200)', r.status === 200 && r.body.ok === true)
  ok('reconcile: still reads Razorpay state for the existing subscription', S.rzp.some(([f, id]) => f === 'fetchSubscriptionSnapshot' && id === 'sub_live_existing'))
  ok('reconcile: makes no Razorpay mutation', !S.rzp.some(([f]) => f !== 'fetchSubscriptionSnapshot'))
}
ok('no network attempt at all', netCalls === 0)

// ── 3. Scope of the ORIGINAL PR #137 change (static, historical) ──
// CHANGED 2026-12-21 (owner-approved): the scope check is pinned to PR #137's own, immutable commit
// range ae87224..5b7f12f (5b7f12f = the PR #137 merge; ae87224 = its first parent, the production
// base). It no longer compares the WORKING TREE with ae87224, which rejected every later, separately
// reviewed billing change (e.g. the billing hold-compat Release 1). The pause's security contract
// itself is enforced by the behavioural assertions above and the gate-order assertions below,
// which run against the CURRENT code. Requires both commits in the clone (no shallow clone): a
// missing commit makes git throw and the run fail — it is never skipped.
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' })
const PR137_BASE = 'ae87224a49d5976fd6752ddec364731c6d04eae6'
const PR137_HEAD = '5b7f12f27e34ad33b6b7e02a14f89cef1c2145f6'
const ALLOWED = ['app/api/trustseal/billing/reactivate/route.ts', 'app/api/trustseal/billing/subscribe/route.ts', 'app/api/trustseal/billing/upgrade/route.ts', 'lib/billing/pause.ts', 'scripts/test-trustseal-billing-emergency-pause.mjs']
ok('scope: the PR #137 range is the merge and its first parent (provenance)', git('rev-parse', `${PR137_HEAD}^1`).trim() === PR137_BASE)
const pr137 = git('diff', '--name-only', PR137_BASE, PR137_HEAD, '--').trim().split('\n').filter(Boolean).sort()
ok(`scope: PR #137 (${PR137_BASE.slice(0, 7)}..${PR137_HEAD.slice(0, 7)}) changed EXACTLY the pause module, the three routes and this test (got ${pr137.join(', ')})`, JSON.stringify(pr137) === JSON.stringify([...ALLOWED].sort()))
for (const f of ['app/api/trustseal/billing/cancel/route.ts', 'app/api/trustseal/billing/status/route.ts', 'app/api/trustseal/webhooks/razorpay/route.ts', 'app/api/cron/billing-reconcile/route.ts', 'lib/billing']) {
  const d = git('diff', '--name-only', PR137_BASE, PR137_HEAD, '--', f).trim().split('\n').filter((x) => x && x !== 'lib/billing/pause.ts')
  ok(`scope: PR #137 left ${f} unchanged`, d.length === 0)
}
for (const name of ['subscribe', 'reactivate', 'upgrade']) {
  const src = fs.readFileSync(path.join(ROOT, `app/api/trustseal/billing/${name}/route.ts`), 'utf8')
  const body = src.slice(src.indexOf('export async function POST'))
  const auth = body.indexOf("status: 401")
  const gate = body.indexOf('if (PAID_BILLING_PAUSED)')
  const firstSide = Math.min(...['getStore(', 'getEntitlement(', 'getSubscription(', 'createSubscription(', 'scheduleSubscriptionPlanChange(', 'planCycleEndUpgrade(', 'createPendingSubscription(', 'req.json('].map((k) => { const i = body.indexOf(k); return i < 0 ? Infinity : i }))
  ok(`${name}: gate follows the 401 check`, auth > 0 && gate > auth)
  ok(`${name}: gate precedes every store, Razorpay and body access`, gate > 0 && gate < firstSide)
}

console.log(`emergency pause: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
