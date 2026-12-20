#!/usr/bin/env node
// TrustSeal paid-checkout pause (lib/billing/pause.ts) tests. OFFLINE, MOCKED ONLY.
// Loads the REAL subscribe / reactivate / upgrade / cancel route handlers with
// module hooks that replace auth, the Razorpay client, entitlement reads, the store
// and next/server with in-memory mocks; global fetch throws, so any network attempt
// fails the run. Also server-renders the real pricing view and billing section.
// No Razorpay key, plan id or secret is read: the env values below are dummies.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-pause.mjs
// (rendering needs react, react-dom and typescript from node_modules)
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const require = createRequire(path.join(ROOT, 'package.json'))
const ts = require('typescript')

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

// ── No network: any fetch fails the test ──────────────────────────
let netCalls = 0
globalThis.fetch = async () => { netCalls++; throw new Error('network disabled in test') }

// CHANGED 2026-12-20 (CodeRabbit PR #136 #15): never read or write a developer's STORE_FILE.
// MemoryStore reads STORE_FILE once at module load, so it is cleared before anything imports it.
delete process.env.STORE_FILE

// ── Dummy env (never real values) so that, un-paused, the routes would proceed ──
for (const k of Object.keys(process.env)) if (/^RAZORPAY_|^NEXT_PUBLIC_RAZORPAY/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_dummy_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_dummy_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_dummy_biz_m'

// ── Shared mock state ─────────────────────────────────────────────
const S = (globalThis.__T = { user: null, ent: null, sub: null, rzp: [], reads: 0, writes: [], authUser: null })
const reset = () => { S.rzp = []; S.reads = 0; S.writes = []; S.newStore?.() }

const MOCKS = {
  'next/server': `export const NextResponse = { json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} } } }`,
  '@/lib/trustseal/account': `export async function requireUser() { return globalThis.__T.user }`,
  '@/lib/billing/entitlement': `
    export async function getEntitlement() { globalThis.__T.reads++; return globalThis.__T.ent }
    export async function getSubscription() { globalThis.__T.reads++; return globalThis.__T.sub }`,
  '@/lib/billing/razorpay': `
    const T = () => globalThis.__T
    export async function createSubscription(a) { T().rzp.push(['createSubscription', a.planId]); return { id: 'sub_mock', shortUrl: 'https://example.invalid/checkout', customerId: null } }
    export async function updateSubscriptionPlan(id, plan) { T().rzp.push(['updateSubscriptionPlan', plan]); return true }
    export async function cancelSubscription(id, atEnd) { T().rzp.push(['cancelSubscription', id]); return true }
    export async function fetchSubscriptionSnapshot(id) { T().rzp.push(['fetchSubscriptionSnapshot', id]); return null }
    // CHANGED 2026-12-19 (integration with billing-safety, PR #134): the merged routes also import
    // findSubscriptionByOperation; it is recorded like every other Razorpay call, so the
    // "zero Razorpay calls" assertions cover it too.
    export async function findSubscriptionByOperation(q) { T().rzp.push(['findSubscriptionByOperation', q?.planId]); return { status: 'not_found' } }
    // CHANGED 2026-12-19 (first-payment evidence): the routes also import the read-only first-payment
    // verifier; it is recorded like every other Razorpay call, so the "zero Razorpay calls" assertions
    // cover it too (it answers 'unavailable': a paused route must never reach it anyway).
    export async function verifyFirstPaymentWithRazorpay(q) { T().rzp.push(['verifyFirstPaymentWithRazorpay', q?.subscriptionId]); return { status: 'unavailable', reason: 'mock' } }`,
  // CHANGED 2026-12-19 (integration with billing-safety, PR #134): the merged routes need the
  // full DocumentStore (create / getVersioned / commitAtomic). The mock is now a REAL in-memory
  // MemoryStore behind a recorder: every read and every write (including each write inside an
  // atomic commit) is still counted, so the zero-read / zero-write assertions are unchanged.
  '@/lib/store/adapter': `
    import { MemoryStore } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/store/memory-store.ts')).href)}
    const T = () => globalThis.__T
    T().newStore = () => { T().mem = new MemoryStore() }
    T().newStore()
    const store = {
      name: 'mock',
      async get(c, id) { T().reads++; return T().mem.get(c, id) },
      async getVersioned(c, id) { T().reads++; return T().mem.getVersioned(c, id) },
      async query(c, o) { T().reads++; return T().mem.query(c, o) },
      async set(c, id, d) { T().writes.push(['set', c, id]); return T().mem.set(c, id, d) },
      async create(c, id, d) { T().writes.push(['create', c, id]); return T().mem.create(c, id, d) },
      async update(c, id, p) { T().writes.push(['update', c, id]); return T().mem.update(c, id, p) },
      async delete(c, id) { T().writes.push(['delete', c, id]); return T().mem.delete(c, id) },
      async increment(c, id, f, by) { T().writes.push(['increment', c, id]); return T().mem.increment(c, id, f, by) },
      async commitAtomic(ws) { for (const w of ws) T().writes.push(['commit', w.collection, w.id]); return T().mem.commitAtomic(ws) },
    }
    export function getStore() { return store }`,
  '@/components/auth/auth-provider': `export function useAuth() { return { user: globalThis.__T.authUser } }`,
  'pause-off': `
    export const PAID_BILLING_PAUSED = false
    export const BILLING_PAUSED_ERROR = 'billing_temporarily_unavailable'
    export function billingPausedNotice() { return '' }`,
}

function resolveFile(base) {
  for (const c of [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return pathToFileURL(c).href
  }
  return null
}

registerHooks({
  resolve(spec, ctx, next) {
    // Control run only: modules imported with ?pause=off see the pause lifted.
    if (spec === '@/lib/billing/pause' && ctx.parentURL?.includes('pause=off')) return { url: 'mock:pause-off', shortCircuit: true }
    if (MOCKS[spec]) return { url: 'mock:' + spec, shortCircuit: true }
    if (spec.startsWith('@/')) { const u = resolveFile(path.join(ROOT, spec.slice(2))); if (u) return { url: u, shortCircuit: true } }
    if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.startsWith('file:')) {
      const u = resolveFile(path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), spec))
      if (u) return { url: u, shortCircuit: true }
    }
    // Modules served from memory (e.g. the previous landing.tsx) resolve packages from the repo root.
    if (ctx.parentURL?.startsWith('mock:')) return next(spec, { ...ctx, parentURL: pathToFileURL(path.join(ROOT, 'package.json')).href })
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.startsWith('mock:')) return { format: 'module', source: MOCKS[url.slice(5)], shortCircuit: true }
    if (url.startsWith('file:') && url.split('?')[0].endsWith('.tsx')) {
      const src = fs.readFileSync(fileURLToPath(url.split('?')[0]), 'utf8')
      const out = ts.transpileModule(src, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
      return { format: 'module', source: out, shortCircuit: true }
    }
    return next(url, ctx)
  },
})

const route = (name, off = false) => import(pathToFileURL(path.join(ROOT, `app/api/trustseal/billing/${name}/route.ts`)).href + (off ? '?pause=off' : ''))
const post = (name, body) => new Request(`http://localhost/api/trustseal/billing/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

const pause = await import(pathToFileURL(path.join(ROOT, 'lib/billing/pause.ts')).href)
ok('pause: PAID_BILLING_PAUSED is true', pause.PAID_BILLING_PAUSED === true)
ok('pause: error code', pause.BILLING_PAUSED_ERROR === 'billing_temporarily_unavailable')

// State for which each route WOULD proceed to Razorpay if not paused.
const T0 = Date.now()
const PRO = { active: true, plan: 'pro' }
const FREE = { active: false, plan: 'free' }
// CHANGED 2026-12-19 (integration with billing-safety): the merged routes read the stored record,
// so the fixtures are complete Subscription records and are seeded into the store (not counted).
const CANCEL_SCHEDULED = { id: 'u1', accountId: 'u1', plan: 'pro', interval: 'monthly', status: 'active', cancelAtCycleEnd: true, razorpayCustomerId: null, razorpaySubscriptionId: 'sub_old', razorpayPlanId: 'plan_dummy_pro_m', currentStart: T0 - 86400000, currentEnd: T0 + 86400000, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: T0 }
const seed = (sub) => { if (sub) S.mem.set('ts_subscriptions', 'u1', sub) }
const ACTIVE_SUB = { ...CANCEL_SCHEDULED, cancelAtCycleEnd: false }
const CASES = [
  { name: 'subscribe', body: { interval: 'monthly', plan: 'pro' }, ent: FREE, sub: null, expectRzp: 'createSubscription' },
  { name: 'subscribe', body: { interval: 'monthly', plan: 'business' }, ent: FREE, sub: null, expectRzp: 'createSubscription', label: 'subscribe (business)' },
  { name: 'reactivate', body: {}, ent: PRO, sub: CANCEL_SCHEDULED, expectRzp: 'createSubscription' },
  { name: 'upgrade', body: {}, ent: PRO, sub: ACTIVE_SUB, expectRzp: 'updateSubscriptionPlan' },
]

for (const c of CASES) {
  const L = c.label ?? c.name
  const { POST } = await route(c.name)
  // 1. Unauthenticated: auth still runs first → 401, nothing touched.
  reset(); S.user = null; S.ent = c.ent; S.sub = c.sub
  let r = await POST(post(c.name, c.body))
  ok(`${L}: unauthenticated → 401`, r.status === 401)
  ok(`${L}: unauthenticated → no Razorpay call, no read, no write`, S.rzp.length === 0 && S.reads === 0 && S.writes.length === 0)
  // 2. Authenticated while paused → 503, nothing touched.
  reset(); S.user = { uid: 'u1' }
  r = await POST(post(c.name, c.body))
  ok(`${L}: paused → 503`, r.status === 503)
  ok(`${L}: paused → body {error:'billing_temporarily_unavailable'}`, JSON.stringify(r.body) === JSON.stringify({ error: 'billing_temporarily_unavailable' }))
  ok(`${L}: paused → zero Razorpay calls`, S.rzp.length === 0)
  ok(`${L}: paused → no subscription record written`, S.writes.length === 0)
  ok(`${L}: paused → refused before any store read`, S.reads === 0)
  // 3. Control: identical request with the pause lifted DOES reach the Razorpay mock,
  //    so the zero counts above are caused by the pause, not by the mocks.
  const off = await route(c.name, true)
  reset(); await seed(c.sub)
  r = await off.POST(post(c.name, c.body))
  ok(`${L}: control (un-paused) reaches Razorpay mock (${c.expectRzp})`, r.status === 200 && S.rzp.some(([f]) => f === c.expectRzp))
}
{ // subscribe control also writes the pending record (proves the write counter works)
  const off = await route('subscribe', true); reset(); S.user = { uid: 'u1' }; S.ent = FREE; S.sub = null
  await off.POST(post('subscribe', { interval: 'monthly', plan: 'pro' })) // CHANGED 2026-12-19: billing-safety requires an explicit tier
  // CHANGED 2026-12-19: billing-safety writes the pending record through an atomic commit.
  ok('subscribe: control (un-paused) writes the pending subscription', S.writes.some(([op, c]) => (op === 'set' || op === 'commit') && c === 'ts_subscriptions'))
}

// ── cancel is NOT gated (runtime, pause on) ───────────────────────
{
  const { POST } = await route('cancel')
  reset(); S.user = { uid: 'u1' }; S.ent = PRO; S.sub = ACTIVE_SUB; await seed(ACTIVE_SUB)
  const r = await POST(post('cancel'))
  ok('cancel: works while paused (200)', r.status === 200 && r.body?.ok === true)
  ok('cancel: still calls Razorpay cancel', S.rzp.length === 1 && S.rzp[0][0] === 'cancelSubscription')
  ok('cancel: still records cancel-scheduled', S.writes.some(([op]) => op === 'update' || op === 'set' || op === 'commit'))
}

// ── webhook + reconcile are NOT gated (real modules, in-memory store) ──
function memStore() {
  const m = new Map(); const k = (c, id) => `${c}/${id}`; const cl = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))
  return {
    name: 'mem',
    async get(c, id) { const v = m.get(k(c, id)); return v ? { id, data: cl(v) } : null },
    async set(c, id, d) { m.set(k(c, id), cl(d)); return id },
    async update(c, id, p) { m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...cl(p) }) },
    async delete(c, id) { m.delete(k(c, id)) }, async query() { return [] }, async increment() { return 0 },
  }
}
{
  const { parseRazorpayEvent } = await import(pathToFileURL(path.join(ROOT, 'lib/billing/webhook.ts')).href)
  const { createPendingSubscription, applyAndUpsert } = await import(pathToFileURL(path.join(ROOT, 'lib/billing/writer.ts')).href)
  const { reconcileAccount } = await import(pathToFileURL(path.join(ROOT, 'lib/billing/reconcile.ts')).href)
  const { SUBSCRIPTIONS } = await import(pathToFileURL(path.join(ROOT, 'lib/billing/model.ts')).href)
  const T = 1_750_000_000_000
  // CHANGED 2026-12-19: the merged writer needs the atomic store API → the real MemoryStore.
  const { MemoryStore } = await import(pathToFileURL(path.join(ROOT, 'lib/store/memory-store.ts')).href)
  const s = new MemoryStore()
  await createPendingSubscription(s, { uid: 'u9', interval: 'monthly', razorpaySubscriptionId: 'sub_9', razorpayPlanId: 'plan_dummy_pro_m', plan: 'pro' }, T)
  const evt = parseRazorpayEvent({ entity: 'event', event: 'subscription.activated', created_at: (T + 1000) / 1000,
    payload: { subscription: { entity: { id: 'sub_9', plan_id: 'plan_dummy_pro_m', status: 'active', current_start: T / 1000, current_end: T / 1000 + 30 * 86400, notes: { uid: 'u9' } } } } }, 'evt_9')
  // CHANGED 2026-12-19 (first-payment evidence): a FIRST activation is granted only on a provider-verified
  // first payment; this check ("the pause does not block activations") supplies that precondition with the
  // fixture verifier (eval/shims/first-payment-fixtures.mjs). The assertion is unchanged.
  const { providerConfirmsFirstPayment } = await import(pathToFileURL(path.join(ROOT, 'eval/shims/first-payment-fixtures.mjs')).href)
  const a = await applyAndUpsert(s, evt, undefined, undefined, providerConfirmsFirstPayment)
  ok('webhook: renewal/activation still applies while paused', a.applied && a.nextStatus === 'active')
  const rec = await reconcileAccount(s, async () => ({ subscriptionId: 'sub_9', status: 'halted', uid: 'u9', planId: 'plan_dummy_pro_m', currentStart: T, currentEnd: T + 30 * 86400000, cancelAtCycleEnd: false }), 'u9', T + 5000)
  ok('reconcile: still reconciles while paused', rec.to === 'halted' && (await s.get(SUBSCRIPTIONS, 'u9')).data.status === 'halted')
}

// ── Untouched files and scope (static) ────────────────────────────
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' })
// CHANGED 2026-12-20 (CodeRabbit PR #136 #16): these 15 checks compared each file with commit 490c671
// ("unchanged since"), which stopped being meaningful once later, reviewed billing work changed them
// (they were 10 by-design failures). They now assert the property that diff was a proxy for: the pause
// never reaches the unpaid paths (cancel, status, webhook, reconcile cron, billing library, verify,
// pricing data, messages). Same 15 files, same check count.
const PAUSE_OUT_OF_SCOPE = [
  'app/api/trustseal/billing/cancel/route.ts', 'app/api/trustseal/billing/status/route.ts',
  'app/api/trustseal/webhooks/razorpay/route.ts', 'app/api/cron/billing-reconcile/route.ts',
  'lib/billing/webhook.ts', 'lib/billing/reconcile.ts', 'lib/billing/writer.ts',
  'lib/billing/entitlement.ts', 'lib/billing/model.ts', 'lib/billing/enforce.ts', 'lib/billing/plans.ts', 'lib/billing/razorpay.ts',
  'app/api/trustseal/verify/route.ts', 'lib/trustseal/content/pricing-tiers.ts', 'lib/trustseal/messages',
]
const PAUSE_MARKERS = /billing\/pause|PAID_BILLING_PAUSED|BILLING_PAUSED_ERROR|BILLING_PAUSED_NOTICE|billingPausedNotice|billing_temporarily_unavailable/
for (const f of PAUSE_OUT_OF_SCOPE) {
  const files = git('ls-files', '--', f).trim().split('\n').filter(Boolean)
  const hits = files.filter((p) => PAUSE_MARKERS.test(read(p)))
  ok(`pause stays out of ${f} (${files.length} file(s); hits: ${hits.join(', ') || 'none'})`, files.length > 0 && hits.length === 0)
}
const importers = git('grep', '-l', "from '@/lib/billing/pause'", '--', 'app', 'components', 'lib').trim().split('\n').sort()
ok(`pause imported only by the 3 paid routes + 3 UI files + JSON-LD (got ${importers.join(', ')})`, JSON.stringify(importers) === JSON.stringify([
  'app/api/trustseal/billing/reactivate/route.ts', 'app/api/trustseal/billing/subscribe/route.ts', 'app/api/trustseal/billing/upgrade/route.ts',
  'components/trustseal/billing/billing-section.tsx', 'components/trustseal/home/landing.tsx', 'components/trustseal/home/pricing-view.tsx',
  'lib/trustseal/jsonld.ts', // hardening commit: Pro offer OutOfStock while paused
].sort()))
for (const n of ['subscribe', 'reactivate', 'upgrade']) {
  const src = read(`app/api/trustseal/billing/${n}/route.ts`)
  const iAuth = src.indexOf("{ error: 'unauthorized' }"), iGate = src.indexOf('if (PAID_BILLING_PAUSED)')
  const iFirst = Math.min(...['getEntitlement(', 'getSubscription(', 'createSubscription(', 'updateSubscriptionPlan(', 'createPendingSubscription(', 'getStore('].map((f) => { const i = src.indexOf(f, src.indexOf('export async function POST')); return i < 0 ? Infinity : i }))
  ok(`${n}: gate sits after auth and before any read, Razorpay call or write`, iAuth > 0 && iGate > iAuth && iGate < iFirst)
}
ok('pause: a code constant, not an env var', !/process\.env/.test(read('lib/billing/pause.ts')))
ok('pause: notice in en/hi/es/ar, all distinct and non-empty', ['en', 'hi', 'es', 'ar'].every((l) => pause.BILLING_PAUSED_NOTICE[l]?.length > 20) && new Set(Object.values(pause.BILLING_PAUSED_NOTICE)).size === 4)
ok('pause: English notice wording', pause.BILLING_PAUSED_NOTICE.en === 'Paid subscriptions are temporarily unavailable while billing verification is completed.')
const ui = read('components/trustseal/billing/billing-section.tsx') + read('components/trustseal/home/pricing-view.tsx')
ok('UI: no new email address (contact reuses PRICING_CONTACT)', !/[a-z0-9._-]+@[a-z0-9-]+\.[a-z]/i.test(ui))

// ── Billing section (static: every paid action gated, cancel not) ─
const bs = read('components/trustseal/billing/billing-section.tsx')
for (const h of ['subscribe', 'upgradeToBusiness', 'reactivate']) {
  ok(`billing-section: ${h} handler returns early while paused`, new RegExp(`const ${h} = useCallback\\(async [^\\n]*\\n\\s*if \\(PAID_BILLING_PAUSED \\|\\|`).test(bs))
}
const buttons = [...bs.matchAll(/<button type="button" disabled=\{([^}]*)\} onClick=\{\(\) => void (\w+)\(/g)].map((m) => ({ disabled: m[1], fn: m[2] }))
ok('billing-section: found all 6 buttons', buttons.length === 6)
ok('billing-section: all paid buttons disabled while paused', buttons.filter((b) => b.fn !== 'cancel').every((b) => b.disabled === 'busy || PAID_BILLING_PAUSED'))
ok('billing-section: cancel button not gated', buttons.filter((b) => b.fn === 'cancel').every((b) => b.disabled === 'busy'))
ok('billing-section: cancel handler not gated', /const cancel = useCallback\(async \(\) => \{\n\s*if \(!user\?\.idToken \|\| busy\) return/.test(bs))

// ── Rendering (real components, server-rendered) ──────────────────
const React = require('react')
const { t } = await import(pathToFileURL(path.join(ROOT, 'lib/trustseal/messages/index.ts')).href)
const { renderToStaticMarkup } = require('react-dom/server')
const { PricingView } = await import(pathToFileURL(path.join(ROOT, 'components/trustseal/home/pricing-view.tsx')).href)
for (const loc of ['en', 'hi', 'es', 'ar']) {
  const html = renderToStaticMarkup(React.createElement(PricingView, { locale: loc }))
  ok(`pricing ${loc}: pause notice shown`, html.includes(pause.BILLING_PAUSED_NOTICE[loc]) && html.includes('data-billing-paused'))
  ok(`pricing ${loc}: contact is PRICING_CONTACT`, html.includes('mailto:contact@asquaresolution.com'))
  ok(`pricing ${loc}: Go Pro is not a link (aria-disabled)`, (html.match(/data-paid-cta-disabled/g) || []).length === 1 && html.includes('aria-disabled="true"'))
  ok(`pricing ${loc}: only the Free plan links to the dashboard`, (html.match(new RegExp(`href="/${loc}/dashboard"`, 'g')) || []).length === 1)
  ok(`pricing ${loc}: prices still shown`, html.includes('₹499') && html.includes('1,999'))
}
{
  const { BillingSection } = await import(pathToFileURL(path.join(ROOT, 'components/trustseal/billing/billing-section.tsx')).href)
  S.authUser = { uid: 'u1', idToken: 'dummy' }
  for (const loc of ['en', 'hi', 'es', 'ar']) {
    const html = renderToStaticMarkup(React.createElement(BillingSection, { locale: loc }))
    const btns = html.match(/<button[^>]*>/g) || []
    ok(`billing-section ${loc} (free user): 3 paid buttons rendered, all disabled`, btns.length === 3 && btns.every((b) => /\sdisabled=""/.test(b)))
    ok(`billing-section ${loc}: pause notice + contact shown`, html.includes(pause.BILLING_PAUSED_NOTICE[loc]) && html.includes('mailto:contact@asquaresolution.com'))
  }
}

// ── Homepage pricing section (real landing.tsx vs. the version at 3458555) ──
{
  const prevSrc = git('show', '3458555:components/trustseal/home/landing.tsx')
  MOCKS['landing-prev'] = ts.transpileModule(prevSrc, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  const { TrustSealLanding } = await import(pathToFileURL(path.join(ROOT, 'components/trustseal/home/landing.tsx')).href)
  const { TrustSealLanding: PrevLanding } = await import('mock:landing-prev')
  // CHANGED 2026-12-20 (CodeRabbit PR #136 #16): "page outside the pricing section identical" compared
  // the current page with landing.tsx at 3458555, so every later, unrelated homepage change (f4ca5b5:
  // localisation, html lang, RTL arrows) failed it (4 by-design failures). It now compares the current
  // page with the SAME current page rendered with the pause lifted: the pause may change only the
  // pricing section. The Go Pro / prices / links checks against 3458555 are unchanged.
  MOCKS['pause-off-home'] = `
    export { BILLING_PAUSED_ERROR, BILLING_PAUSED_NOTICE, billingPausedNotice, billingErrorText, BILLING_PAUSED_NOTICE_IDS } from '${pathToFileURL(path.join(ROOT, 'lib/billing/pause.ts')).href}'
    export const PAID_BILLING_PAUSED = false`
  registerHooks({ resolve(spec, ctx, next) { return spec === '@/lib/billing/pause' && ctx.parentURL?.includes('home-unpaused') ? { url: 'mock:pause-off-home', shortCircuit: true } : next(spec, ctx) } })
  const { TrustSealLanding: UnpausedLanding } = await import(pathToFileURL(path.join(ROOT, 'components/trustseal/home/landing.tsx')).href + '?home-unpaused')
  const esc = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;')
  const hrefs = (h) => [...h.matchAll(/href="([^"]*)"/g)].map((m) => m[1])
  for (const loc of ['en', 'hi', 'es', 'ar']) {
    const html = renderToStaticMarkup(React.createElement(TrustSealLanding, { locale: loc }))
    const prev = renderToStaticMarkup(React.createElement(PrevLanding, { locale: loc }))
    const sec = (h) => { const i = h.indexOf(`>${t(loc, 'pricing.heading')}<`); return h.slice(i, h.indexOf('</section>', i)) }
    const now = sec(html), before = sec(prev), proCta = t(loc, 'pricing.proCta')
    ok(`homepage ${loc}: pricing section found`, now.length > 200 && before.length > 200)
    ok(`homepage ${loc}: before, Go Pro was a dashboard link`, before.includes(`href="/${loc}/dashboard"`) && new RegExp(`<a [^>]*>${proCta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</a>`).test(before))
    ok(`homepage ${loc}: Go Pro is no longer a link (aria-disabled span)`, !new RegExp(`<a [^>]*>${proCta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</a>`).test(now) && /<span aria-disabled="true" data-paid-cta-disabled="true"[^>]*>/.test(now) && now.includes(`>${proCta}</span>`))
    ok(`homepage ${loc}: pause notice shown in the Pro card`, now.includes(pause.BILLING_PAUSED_NOTICE[loc]))
    ok(`homepage ${loc}: Free CTA still links to the dashboard (exactly once in pricing)`, (now.match(new RegExp(`href="/${loc}/dashboard"`, 'g')) || []).length === 1 && now.includes(`>${t(loc, 'pricing.freeCta')}</a>`))
    ok(`homepage ${loc}: prices, plan text and GST note unchanged`, ['pricing.freePrice', 'pricing.proPriceMonthly', 'pricing.proPriceYearly', 'pricing.proF1', 'pricing.proF4', 'pricing.freeF1', 'pricing.gstNote'].every((k) => now.includes(esc(t(loc, k))) && before.includes(esc(t(loc, k)))))
    const hn = hrefs(html), hb = hrefs(prev)
    const removed = [...hb]; for (const h of hn) { const i = removed.indexOf(h); if (i >= 0) removed.splice(i, 1) }
    ok(`homepage ${loc}: every other link unchanged (only the Go Pro dashboard link removed; got ${JSON.stringify(removed)})`, hn.length === hb.length - 1 && JSON.stringify(removed) === JSON.stringify([`/${loc}/dashboard`]) && hn.every((h) => hb.includes(h)))
    ok(`homepage ${loc}: no new contact destination`, !/mailto:/.test(now) && (html.match(/mailto:/g) || []).length === (prev.match(/mailto:/g) || []).length)
    const unpaused = renderToStaticMarkup(React.createElement(UnpausedLanding, { locale: loc })), unpausedSec = sec(unpaused)
    ok(`homepage ${loc}: page outside the pricing section identical to the same page with the pause lifted`, unpausedSec.length > 200 && !unpausedSec.includes('data-paid-cta-disabled') && now.includes('data-paid-cta-disabled') && html.replace(now, '') === unpaused.replace(unpausedSec, ''))
  }
}

// ═════════════════════════════════════════════════════════════════
// Hardening (on top of 3fd8e33): JSON-LD availability, accessible
// disabled controls, friendly pause error. Same offline/mocked rules.
// ═════════════════════════════════════════════════════════════════
// The original suite is 135 checks: 134 above + the final 'no network call attempted'.
const ORIGINAL_CHECKS = pass + fail, ORIGINAL_FAILS = fail
console.log(`original suite (first 134 of 135): ${pass} passed, ${fail} failed`)
ok('original suite: 134 of its 135 checks ran before the hardening checks (the 135th is the final network check)', ORIGINAL_CHECKS === 134)
const LOCS = ['en', 'hi', 'es', 'ar']
const NID = pause.BILLING_PAUSED_NOTICE_IDS
const esc = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;')
const reEsc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ── Server-side 503 gate untouched by the hardening commit ───────
// CHANGED 2026-12-20 (CodeRabbit PR #136 #16): "route unchanged since 3fd8e33" failed by design once the
// reviewed billing-safety work changed these routes (3 failures). It now asserts the gate itself: the
// pause module's constant and error code are imported, the gate occurs exactly once, it returns 503 with
// that code and no-store, and nothing (rate limit, store, Razorpay) precedes it after the auth check.
const GATE = "if (PAID_BILLING_PAUSED) {\n    return NextResponse.json({ error: BILLING_PAUSED_ERROR }, { status: 503, headers: { 'cache-control': 'private, no-store' } })\n  }"
for (const n of ['subscribe', 'reactivate', 'upgrade']) {
  const src = read(`app/api/trustseal/billing/${n}/route.ts`)
  const body = src.slice(src.indexOf('export async function POST')), iGate = body.indexOf(GATE)
  const iAfter = Math.min(...['billingRateLimited(', 'getStore(', 'getEntitlement(', 'getSubscription(', 'createSubscription(', 'updateSubscriptionPlan(', 'findSubscriptionByOperation('].map((f) => { const i = body.indexOf(f); return i < 0 ? Infinity : i }))
  ok(`${n}: 503 pause gate intact (imported, exactly once, before rate limit / store / Razorpay)`,
    /import \{[^}]*\bPAID_BILLING_PAUSED\b[^}]*\} from '@\/lib\/billing\/pause'/.test(src) && /import \{[^}]*\bBILLING_PAUSED_ERROR\b[^}]*\} from '@\/lib\/billing\/pause'/.test(src) &&
    src.split('if (PAID_BILLING_PAUSED)').length === 2 && iGate > 0 && iGate < iAfter && body.indexOf("{ error: 'unauthorized' }") < iGate)
}
ok('pause constant/code/notices unchanged since 3fd8e33', /PAID_BILLING_PAUSED: boolean = true/.test(read('lib/billing/pause.ts')) && git('show', '3fd8e33:lib/billing/pause.ts').split('\n').every((line) => read('lib/billing/pause.ts').includes(line)))

// ── billingErrorText: pause code → localised notice, others unchanged ──
for (const loc of LOCS) ok(`billingErrorText ${loc}: pause code → localised notice`, pause.billingErrorText(loc, 'billing_temporarily_unavailable') === pause.BILLING_PAUSED_NOTICE[loc])
ok('billingErrorText: other codes passed through unchanged', pause.billingErrorText('hi', 'rate_limited') === 'rate_limited' && pause.billingErrorText('en', 'plan_not_configured') === 'plan_not_configured')
ok('billingErrorText: unknown locale falls back to English notice', pause.billingErrorText('xx', 'billing_temporarily_unavailable') === pause.BILLING_PAUSED_NOTICE.en)

// ── JSON-LD: Pro offer OutOfStock while paused; everything else identical ──
{
  const { buildTrustSealJsonLd } = await import(pathToFileURL(path.join(ROOT, 'lib/trustseal/jsonld.ts')).href)
  const prevSrc = git('show', '3fd8e33:lib/trustseal/jsonld.ts')
    .replace("from './locales'", `from '${pathToFileURL(path.join(ROOT, 'lib/trustseal/locales.ts')).href}'`)
    .replace("from './messages'", `from '${pathToFileURL(path.join(ROOT, 'lib/trustseal/messages/index.ts')).href}'`)
  MOCKS['jsonld-prev'] = ts.transpileModule(prevSrc, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  const { buildTrustSealJsonLd: prevBuild } = await import('mock:jsonld-prev')
  for (const loc of LOCS) {
    const now = JSON.parse(buildTrustSealJsonLd(loc)), before = JSON.parse(prevBuild(loc))
    const app = now['@graph'].find((n) => n['@type'] === 'SoftwareApplication')
    const prevApp = before['@graph'].find((n) => n['@type'] === 'SoftwareApplication')
    const pro = app.offers.find((o) => o.price === '499'), free = app.offers.find((o) => o.price === '0')
    const prevPro = prevApp.offers.find((o) => o.price === '499')
    ok(`jsonld ${loc}: Pro offer availability is https://schema.org/OutOfStock`, pro?.availability === 'https://schema.org/OutOfStock')
    ok(`jsonld ${loc}: Pro price, currency, name and url unchanged`, pro.price === '499' && pro.priceCurrency === 'INR' && pro.name === prevPro.name && pro.name === t(loc, 'pricing.proName') && pro.url === prevPro.url)
    ok(`jsonld ${loc}: Free offer still InStock`, free?.availability === 'https://schema.org/InStock' && prevApp.offers[0].availability === free.availability)
    const patched = JSON.parse(JSON.stringify(before))
    patched['@graph'].find((n) => n['@type'] === 'SoftwareApplication').offers.find((o) => o.price === '499').availability = 'https://schema.org/OutOfStock'
    ok(`jsonld ${loc}: the only change vs 3fd8e33 is the Pro availability`, JSON.stringify(now) === JSON.stringify(patched) && prevPro.availability === 'https://schema.org/InStock')
  }
}

// ── Accessible disabled CTAs on the pricing page and homepage ─────
for (const loc of LOCS) {
  const html = renderToStaticMarkup(React.createElement(PricingView, { locale: loc }))
  const span = (html.match(/<span aria-disabled="true" data-paid-cta-disabled="true"[^>]*>/) || [''])[0]
  ok(`pricing ${loc}: Go Pro exposes role=link + aria-disabled + description`, /role="link"/.test(span) && span.includes(`aria-describedby="${NID.pricing}"`) && !/href=|tabindex/.test(span))
  ok(`pricing ${loc}: described-by target is the pause notice`, new RegExp(`<p id="${NID.pricing}"[^>]*>${reEsc(pause.BILLING_PAUSED_NOTICE[loc])}`).test(html) && (html.match(new RegExp(`id="${NID.pricing}"`, 'g')) || []).length === 1)
  ok(`pricing ${loc}: Free CTA preserved (real link, not disabled, no description)`, new RegExp(`<a href="/${loc}/dashboard"[^>]*>${reEsc(t(loc, 'pricing.freeCta'))}</a>`).test(html) && !new RegExp(`<a href="/${loc}/dashboard"[^>]*(aria-disabled|aria-describedby)`).test(html))
}
{
  const { TrustSealLanding } = await import(pathToFileURL(path.join(ROOT, 'components/trustseal/home/landing.tsx')).href)
  for (const loc of LOCS) {
    const html = renderToStaticMarkup(React.createElement(TrustSealLanding, { locale: loc }))
    const span = (html.match(/<span aria-disabled="true" data-paid-cta-disabled="true"[^>]*>/) || [''])[0]
    ok(`homepage ${loc}: Go Pro exposes role=link + aria-disabled + description`, /role="link"/.test(span) && span.includes(`aria-describedby="${NID.home}"`) && !/href=|tabindex/.test(span))
    ok(`homepage ${loc}: described-by target is the pause notice (unique id)`, new RegExp(`<p id="${NID.home}"[^>]*>${reEsc(pause.BILLING_PAUSED_NOTICE[loc])}</p>`).test(html) && (html.match(new RegExp(`id="${NID.home}"`, 'g')) || []).length === 1)
  }
}

// ── Dashboard billing section: every state rendered, handlers invoked ──
// A thin `react` wrapper (only for this module, URL marker probe=1) seeds the
// status/error state that SSR cannot fetch and records the handlers so they can
// be called. `fetch` is a local stub: no network.
MOCKS['react-probe'] = `
  import R from 'react'
  const T = () => globalThis.__T
  export const useEffect = R.useEffect
  export function useCallback(fn, deps) { T().cbs.push(fn); return R.useCallback(fn, deps) }
  export function useState(init) {
    const i = T().stateIdx++, seed = T().seed || {}
    const [v, set] = R.useState(i in seed ? seed[i] : init)
    return [v, (x) => { T().sets.push([i, x]); set(x) }]
  }`
MOCKS['pause-off-ui'] = `
  export { BILLING_PAUSED_ERROR, BILLING_PAUSED_NOTICE, billingPausedNotice, billingErrorText, BILLING_PAUSED_NOTICE_IDS } from '${pathToFileURL(path.join(ROOT, 'lib/billing/pause.ts')).href}'
  export const PAID_BILLING_PAUSED = false`
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'react' && ctx.parentURL?.includes('probe=1')) return { url: 'mock:react-probe', shortCircuit: true }
    if (spec === '@/lib/billing/pause' && ctx.parentURL?.includes('ui-unpaused')) return { url: 'mock:pause-off-ui', shortCircuit: true }
    return next(spec, ctx)
  },
})
const bsURL = pathToFileURL(path.join(ROOT, 'components/trustseal/billing/billing-section.tsx')).href
const { BillingSection: ProbeBS } = await import(bsURL + '?probe=1')
const { BillingSection: ProbeBSOff } = await import(bsURL + '?probe=1&ui-unpaused')
S.authUser = { uid: 'u1', idToken: 'dummy' }
const END = Date.UTC(2027, 0, 15)
const ST = {
  free: null,
  pro: { plan: 'pro', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: false },
  proCancel: { plan: 'pro', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: true },
  business: { plan: 'business', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: false },
  businessCancel: { plan: 'business', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: true },
}
const renderBS = (Comp, loc, status, error = null) => {
  S.stateIdx = 0; S.cbs = []; S.sets = []; S.seed = { 0: status, 1: error }
  const html = renderToStaticMarkup(React.createElement(Comp, { locale: loc }))
  const [, subscribe, cancel, upgradeToBusiness, reactivate] = S.cbs // order of useCallback in the component
  return { html, btns: html.match(/<button[^>]*>[^<]*<\/button>/g) || [], h: { subscribe, cancel, upgradeToBusiness, reactivate } }
}
const isDisabled = (b) => /\sdisabled=""/.test(b)
const describes = (b) => b.includes(`aria-describedby="${NID.dashboard}"`)
const label = (loc, k) => `>${t(loc, k)}</button>`
for (const loc of LOCS) {
  const noticeRe = new RegExp(`<p id="${NID.dashboard}"[^>]*>${reEsc(pause.BILLING_PAUSED_NOTICE[loc])}`)
  { // free
    const { html, btns } = renderBS(ProbeBS, loc, ST.free)
    ok(`dashboard ${loc} free: 3 paid buttons, all natively disabled and described by the notice`, btns.length === 3 && btns.every((b) => isDisabled(b) && describes(b)))
    ok(`dashboard ${loc} free: notice carries the referenced id`, noticeRe.test(html))
  }
  { // active Pro → Pro→Business upgrade disabled; cancel untouched
    const { html, btns } = renderBS(ProbeBS, loc, ST.pro)
    const up = btns.find((b) => b.includes(label(loc, 'dash.upgradeBusiness'))), cx = btns.find((b) => b.includes(label(loc, 'dash.cancelSub')))
    ok(`dashboard ${loc} Pro: Upgrade to Business disabled + described`, btns.length === 2 && up && isDisabled(up) && describes(up) && noticeRe.test(html))
    ok(`dashboard ${loc} Pro: Cancel still enabled, not described as paused`, cx && !isDisabled(cx) && !/aria-describedby/.test(cx))
  }
  { // Pro with cancellation scheduled → Reactivate disabled
    const { html, btns } = renderBS(ProbeBS, loc, ST.proCancel)
    const re = btns.find((b) => b.includes(label(loc, 'dash.reactivate')))
    ok(`dashboard ${loc} Pro cancel-scheduled: Reactivate disabled + described`, re && isDisabled(re) && describes(re) && noticeRe.test(html) && !btns.some((b) => b.includes(label(loc, 'dash.cancelSub'))))
  }
  { // Business cancel-scheduled → Reactivate disabled; active Business → only Cancel, no notice
    const a = renderBS(ProbeBS, loc, ST.businessCancel)
    const re = a.btns.find((b) => b.includes(label(loc, 'dash.reactivate')))
    ok(`dashboard ${loc} Business cancel-scheduled: Reactivate disabled + described`, a.btns.length === 1 && re && isDisabled(re) && describes(re) && noticeRe.test(a.html))
    const b = renderBS(ProbeBS, loc, ST.business)
    ok(`dashboard ${loc} active Business: only Cancel, enabled, no notice, no dangling description`, b.btns.length === 1 && !isDisabled(b.btns[0]) && !/aria-describedby|data-billing-paused/.test(b.html))
  }
  { // error state renders the friendly text, never the raw code
    const { html } = renderBS(ProbeBS, loc, ST.free, pause.billingErrorText(loc, 'billing_temporarily_unavailable'))
    ok(`dashboard ${loc}: error line shows the localised notice, not the raw code`, html.includes(`${esc(t(loc, 'dash.billingError'))}: ${esc(pause.BILLING_PAUSED_NOTICE[loc])}`) && !html.includes('billing_temporarily_unavailable'))
  }
}
// Handlers while paused: no fetch, no state change.
{
  const realFetch = globalThis.fetch
  let calls = []
  globalThis.fetch = async (u, init) => { calls.push(String(u)); return { ok: false, status: 503, json: async () => ({ error: 'billing_temporarily_unavailable' }) } }
  for (const [st, name, args] of [['free', 'subscribe', ['monthly']], ['free', 'subscribe', ['monthly', 'business']], ['pro', 'upgradeToBusiness', []], ['proCancel', 'reactivate', []]]) {
    const { h } = renderBS(ProbeBS, 'en', ST[st]); calls = []; S.sets = []
    await h[name](...args)
    ok(`dashboard paused: ${name}(${args.join(',')}) returns early (no fetch, no state change)`, calls.length === 0 && S.sets.length === 0)
  }
  // Stale/older client whose UI gate is off, server still paused (503): friendly localised text.
  for (const loc of LOCS) {
    for (const [st, name, args, path_] of [['free', 'subscribe', ['monthly'], 'subscribe'], ['pro', 'upgradeToBusiness', [], 'upgrade'], ['proCancel', 'reactivate', [], 'reactivate']]) {
      const { h } = renderBS(ProbeBSOff, loc, ST[st]); calls = []; S.sets = []
      await h[name](...args)
      const errs = S.sets.filter(([i]) => i === 1).map(([, v]) => v)
      ok(`dashboard ${loc} 503 from ${path_}: shows localised notice, not the raw code`, calls.length === 1 && calls[0] === `/api/trustseal/billing/${path_}` && errs.length === 1 && errs[0] === pause.BILLING_PAUSED_NOTICE[loc])
    }
  }
  // Other errors keep their existing text.
  globalThis.fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: 'rate_limited' }) })
  { const { h } = renderBS(ProbeBSOff, 'en', ST.free); S.sets = []; await h.subscribe('monthly'); ok('dashboard: non-pause error text unchanged (rate_limited)', S.sets.some(([i, v]) => i === 1 && v === 'rate_limited')) }
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'plan_not_configured' }) })
  { const { h } = renderBS(ProbeBSOff, 'en', ST.free); S.sets = []; await h.subscribe('monthly', 'business'); ok('dashboard: Business not-configured still shows contact-sales text', S.sets.some(([i, v]) => i === 1 && v === t('en', 'dash.businessContact'))) }
  // Cancel is not gated and is not described as paused (runtime).
  globalThis.fetch = async (u) => { calls.push(String(u)); return { ok: true, status: 200, json: async () => ({ ok: true }) } }
  { const { h } = renderBS(ProbeBS, 'en', ST.pro); calls = []; await h.cancel(); ok('dashboard paused: cancel handler still calls /billing/cancel', calls[0] === '/api/trustseal/billing/cancel') }
  globalThis.fetch = realFetch
}
ok('billing-section: all three paid handlers route API errors through billingErrorText', (read('components/trustseal/billing/billing-section.tsx').match(/billingErrorText\(locale, (data|d)\.error\)/g) || []).length === 3)

ok('no network call attempted', netCalls === 0)
console.log(`original suite: ${ORIGINAL_CHECKS + 1 - ORIGINAL_FAILS - (netCalls === 0 ? 0 : 1)}/135 passed`)
console.log(`\nbilling-pause: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
