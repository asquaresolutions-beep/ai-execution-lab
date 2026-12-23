#!/usr/bin/env node
// TrustSeal billing UI + billing-operation safety (2026-12-22 review). Same file on Release 1 and Phase 1.
// OFFLINE, MOCKED ONLY. Loads the REAL route handlers and the REAL dashboard BillingSection with
// module hooks that replace:
//   • next/server                    → minimal NextResponse
//   • @/lib/trustseal/account        → requireUser() returns globalThis.__T.user (no token check)
//   • @/lib/billing/razorpay         → records every call (with the plan id); no network
//   • @/lib/store/adapter            → a real in-memory MemoryStore behind a recorder that counts
//                                      every read and every write
//   • @/components/auth/auth-provider → useAuth() returns globalThis.__T.authUser
//   • react (dashboard probe only)   → real React; useState is seeded, useCallback handlers captured
// "Pause lifted" runs re-export the REAL lib/billing/pause.ts and override ONLY PAID_BILLING_PAUSED,
// so they exercise the real IN_PLACE_UPGRADE_ENABLED switch. Global fetch throws (network = failure).
// Every env value is a dummy; no real plan id, key or secret is read.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-ui-safety.mjs
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks, createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const require = createRequire(path.join(ROOT, 'package.json'))
const ts = require('typescript')
let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

let netCalls = 0
const NO_NET = async () => { netCalls++; throw new Error('network disabled in test') }
globalThis.fetch = NO_NET

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^(RAZORPAY_|NEXT_PUBLIC_RAZORPAY|FIREBASE_|STORE_FILE|CRON_SECRET)/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_dummy_pro_m'
process.env.RAZORPAY_PLAN_PRO_YEARLY = 'plan_dummy_pro_y'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_dummy_biz_m'
// RAZORPAY_PLAN_BUSINESS_YEARLY is deliberately unset (it is missing in every Vercel environment);
// one block below sets a dummy to prove the code refuses Business yearly even when configured.

const S = (globalThis.__T = { user: null, rzp: [], reads: 0, writes: [], snapshot: null, authUser: null, cbs: [], sets: [], stateIdx: 0, seed: {} })
const MEM_URL = pathToFileURL(path.join(ROOT, 'lib/store/memory-store.ts')).href
const PAUSE_URL = pathToFileURL(path.join(ROOT, 'lib/billing/pause.ts')).href
const REACT_URL = pathToFileURL(require.resolve('react')).href

const MOCKS = {
  'next/server': `export const NextResponse = { json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {}, async json() { return body } } } }`,
  '@/lib/trustseal/account': `export async function requireUser() { return globalThis.__T.user }`,
  '@/components/auth/auth-provider': `export function useAuth() { return { user: globalThis.__T.authUser } }`,
  '@/lib/billing/razorpay': `
    const T = () => globalThis.__T
    export async function createSubscription(a) { T().rzp.push(['createSubscription', a.planId]); return { id: 'sub_mock_new', status: 'created', shortUrl: 'https://example.invalid/checkout', planId: a.planId, customerId: null } }
    export async function scheduleSubscriptionPlanChange(id, plan) { T().rzp.push(['scheduleSubscriptionPlanChange', plan]); return true } // CHANGED 2026-12-22: /upgrade schedules the plan change for the next cycle (the immediate change is removed)
    export async function cancelSubscription(id, atEnd) { T().rzp.push(['cancelSubscription', id]); return true }
    export async function fetchSubscriptionSnapshot(id) { T().rzp.push(['fetchSubscriptionSnapshot', id]); return T().snapshot }
    export async function findSubscriptionByOperation(q) { T().rzp.push(['findSubscriptionByOperation', q?.operationId]); return { status: 'not_found' } }
    export async function verifyFirstPaymentWithRazorpay(q) { T().rzp.push(['verifyFirstPaymentWithRazorpay', q?.subscriptionId]); return { status: 'unavailable', reason: 'lookup_failed' } }`,
  '@/lib/store/adapter': `
    import { MemoryStore } from ${JSON.stringify(MEM_URL)}
    const T = () => globalThis.__T
    T().newStore = () => { T().mem = new MemoryStore() }
    T().newStore()
    const rec = (op) => (c, id) => T().writes.push([op, c, id])
    const real = (k) => typeof T().mem[k] === 'function'
    const missing = (k) => { throw new Error('unexpected store method ' + k) }
    const store = {
      name: 'mock',
      async get(c, id) { T().reads++; return T().mem.get(c, id) },
      async query(c, o) { T().reads++; return T().mem.query(c, o) },
      async set(c, id, d) { rec('set')(c, id); return T().mem.set(c, id, d) },
      async update(c, id, p) { rec('update')(c, id); return T().mem.update(c, id, p) },
      async delete(c, id) { rec('delete')(c, id); return T().mem.delete(c, id) },
      async increment(c, id, f, by) { rec('increment')(c, id); return T().mem.increment(c, id, f, by) },
      async create(c, id, d) { if (!real('create')) missing('create'); rec('create')(c, id); return T().mem.create(c, id, d) },
      async getVersioned(c, id) { if (!real('getVersioned')) missing('getVersioned'); T().reads++; return T().mem.getVersioned(c, id) },
      async commitAtomic(ws) { if (!real('commitAtomic')) missing('commitAtomic'); for (const w of ws) rec('commit')(w.collection, w.id); return T().mem.commitAtomic(ws) },
    }
    export function getStore() { return store }`,
  // Pause lifted, EVERYTHING else (incl. IN_PLACE_UPGRADE_ENABLED) from the real module.
  'pause-lifted': `
    export * from ${JSON.stringify(PAUSE_URL)}
    export const PAID_BILLING_PAUSED = false`,
  'react-probe': `
    import R from ${JSON.stringify(REACT_URL)}
    export default R
    export const useEffect = R.useEffect, useMemo = R.useMemo, useRef = R.useRef, Fragment = R.Fragment
    const T = () => globalThis.__T
    export function useCallback(fn, deps) { T().cbs.push(fn); return R.useCallback(fn, deps) }
    export function useState(init) {
      const i = T().stateIdx++, seed = T().seed || {}
      const [v, set] = R.useState(i in seed ? seed[i] : init)
      return [v, (x) => { T().sets.push([i, x]); set(x) }]
    }`,
}
function resolveFile(base) {
  for (const c of [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return pathToFileURL(c).href
  return null
}
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === '@/lib/billing/pause' && ctx.parentURL?.includes('lift=1')) return { url: 'mock:pause-lifted', shortCircuit: true }
    if (spec === 'react' && ctx.parentURL?.includes('probe=1')) return { url: 'mock:react-probe', shortCircuit: true }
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
    if (url.startsWith('file:') && url.split('?')[0].endsWith('.tsx')) {
      const src = fs.readFileSync(fileURLToPath(url.split('?')[0]), 'utf8')
      const out = ts.transpileModule(src, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
      return { format: 'module', source: out, shortCircuit: true }
    }
    return next(url, ctx)
  },
})

const reset = () => { S.rzp = []; S.reads = 0; S.writes = []; S.snapshot = null; S.newStore() }
const seed = async (doc) => { if (doc) await S.mem.set('ts_subscriptions', doc.id, doc) } // NOT counted
const route = (name, lift = false) => import(pathToFileURL(path.join(ROOT, `app/api/trustseal/billing/${name}/route.ts`)).href + (lift ? '?lift=1' : ''))
const post = (body) => new Request('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
const untouched = () => S.rzp.length === 0 && S.reads === 0 && S.writes.length === 0
const DAY = 86400_000, NOW = Date.now()
const sub = (over = {}) => ({ id: 'u1', accountId: 'u1', plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: 'sub_old_dummy', razorpayPlanId: 'plan_dummy_pro_m', currentStart: NOW - DAY, currentEnd: NOW + 29 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: NOW - DAY, ...over })

const pause = await import(PAUSE_URL)
const plans = await import(pathToFileURL(path.join(ROOT, 'lib/billing/plans.ts')).href)

// ── 0. Switches ──────────────────────────────────────────────────
ok('pause: PAID_BILLING_PAUSED is true', pause.PAID_BILLING_PAUSED === true)
ok('pause: IN_PLACE_UPGRADE_ENABLED is false', pause.IN_PLACE_UPGRADE_ENABLED === false)
ok('pause: upgrade error code', pause.UPGRADE_UNAVAILABLE_ERROR === 'upgrade_unavailable')
ok('pause: module reads no environment variable', !/process\.env/.test(read('lib/billing/pause.ts')))
ok('plans: Business yearly is the only unsold plan', JSON.stringify(plans.UNSOLD_PLAN_ENV_VARS) === JSON.stringify(['RAZORPAY_PLAN_BUSINESS_YEARLY']))
ok('plans: Business yearly catalog entry kept (pricing / existing records)', plans.planOption('yearly', 'business')?.envVar === 'RAZORPAY_PLAN_BUSINESS_YEARLY')
ok('plans: Business yearly not sellable', plans.isPlanOptionSellable(plans.planOption('yearly', 'business')) === false)
for (const [i, t] of [['monthly', 'pro'], ['yearly', 'pro'], ['monthly', 'business']]) ok(`plans: ${t} ${i} sellable`, plans.isPlanOptionSellable(plans.planOption(i, t)) === true)

// ── 1. Paused: subscribe / upgrade / reactivate are server-blocked before any side effect ──
const PAUSED_CASES = [
  { label: 'subscribe pro monthly', name: 'subscribe', body: { interval: 'monthly', plan: 'pro' }, state: null },
  { label: 'subscribe pro yearly', name: 'subscribe', body: { interval: 'yearly', plan: 'pro' }, state: null },
  { label: 'subscribe business monthly', name: 'subscribe', body: { interval: 'monthly', plan: 'business' }, state: null },
  { label: 'subscribe business yearly', name: 'subscribe', body: { interval: 'yearly', plan: 'business' }, state: null },
  { label: 'upgrade', name: 'upgrade', body: {}, state: sub() },
  { label: 'reactivate pro', name: 'reactivate', body: {}, state: sub({ cancelAtCycleEnd: true }) },
  { label: 'reactivate business', name: 'reactivate', body: {}, state: sub({ plan: 'business', razorpayPlanId: 'plan_dummy_biz_m', cancelAtCycleEnd: true }) },
]
for (const c of PAUSED_CASES) {
  const { POST } = await route(c.name)
  reset(); S.user = { uid: 'u1', email: '' }; await seed(c.state)
  const r = await POST(post(c.body))
  ok(`paused ${c.label}: 503 billing_temporarily_unavailable, not cacheable`, r.status === 503 && JSON.stringify(r.body) === JSON.stringify({ error: 'billing_temporarily_unavailable' }) && r.headers?.['cache-control'] === 'private, no-store')
  ok(`paused ${c.label}: zero Razorpay calls, store reads and writes`, untouched())
  ok(`paused ${c.label}: stored subscription unchanged`, JSON.stringify((await S.mem.get('ts_subscriptions', 'u1'))?.data ?? null) === JSON.stringify(c.state))
}

// ── 2. Pause lifted, REAL upgrade switch: the in-place upgrade stays unavailable ──
{
  const { POST } = await route('upgrade', true)
  for (const st of [sub(), sub({ interval: 'yearly', razorpayPlanId: 'plan_dummy_pro_y' })]) {
    reset(); S.user = { uid: 'u1', email: '' }; await seed(st)
    const r = await POST(post({}))
    ok(`lifted upgrade (${st.interval}): 503 upgrade_unavailable`, r.status === 503 && JSON.stringify(r.body) === JSON.stringify({ error: 'upgrade_unavailable' }) && r.headers?.['cache-control'] === 'private, no-store')
    ok(`lifted upgrade (${st.interval}): zero Razorpay calls, reads and writes`, untouched())
    ok(`lifted upgrade (${st.interval}): stored plan stays pro`, (await S.mem.get('ts_subscriptions', 'u1')).data.plan === 'pro')
  }
  reset(); S.user = null
  ok('lifted upgrade: unauthenticated still 401 first', (await POST(post({}))).status === 401 && untouched())
}
for (const n of ['upgrade']) {
  const body = read(`app/api/trustseal/billing/${n}/route.ts`); const b = body.slice(body.indexOf('export async function POST'))
  const gate = b.indexOf('if (PAID_BILLING_PAUSED)'), sw = b.indexOf('if (!IN_PLACE_UPGRADE_ENABLED)')
  const first = Math.min(...['billingRateLimited(', 'getStore(', 'getEntitlement(', 'getSubscription(', 'scheduleSubscriptionPlanChange(', 'planCycleEndUpgrade(', 'req.json(', 'process.env'].map((k) => { const i = b.indexOf(k); return i < 0 ? Infinity : i }))
  ok('upgrade route: switch gate follows the pause gate and precedes every rate-limit, store, Razorpay, body or env access', gate > 0 && sw > gate && sw < first)
}

// ── 3. Pause lifted: reactivation is tier-aware ──────────────────
{
  const { POST } = await route('reactivate', true)
  const run = async (st) => { reset(); S.user = { uid: 'u1', email: '' }; await seed(st); return POST(post({})) }
  const creates = () => S.rzp.filter(([f]) => f === 'createSubscription').map(([, p]) => p)
  let r = await run(sub({ cancelAtCycleEnd: true }))
  ok('reactivate Pro monthly → Pro monthly plan only', r.status === 200 && JSON.stringify(creates()) === JSON.stringify(['plan_dummy_pro_m']))
  r = await run(sub({ interval: 'yearly', razorpayPlanId: 'plan_dummy_pro_y', cancelAtCycleEnd: true }))
  ok('reactivate Pro yearly → Pro yearly plan only', r.status === 200 && JSON.stringify(creates()) === JSON.stringify(['plan_dummy_pro_y']))
  r = await run(sub({ plan: 'business', razorpayPlanId: 'plan_dummy_biz_m', cancelAtCycleEnd: true }))
  ok('reactivate Business monthly → Business monthly plan only (never Pro pricing)', r.status === 200 && JSON.stringify(creates()) === JSON.stringify(['plan_dummy_biz_m']))
  // Business plan id not configured → fail closed, no Pro fallback, no Razorpay call.
  delete process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY
  r = await run(sub({ plan: 'business', razorpayPlanId: 'plan_dummy_biz_m', cancelAtCycleEnd: true }))
  ok('reactivate Business, Business plan id unset → 503 plan_not_configured, no Razorpay call', r.status === 503 && r.body?.error === 'plan_not_configured' && creates().length === 0)
  process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_dummy_biz_m'
  // Business yearly → unavailable even if a plan id were configured.
  for (const cfg of [false, true]) {
    if (cfg) process.env.RAZORPAY_PLAN_BUSINESS_YEARLY = 'plan_dummy_biz_y'
    r = await run(sub({ plan: 'business', interval: 'yearly', razorpayPlanId: 'plan_dummy_biz_y', cancelAtCycleEnd: true }))
    ok(`reactivate Business yearly (plan id ${cfg ? 'set' : 'unset'}) → 409 plan_unavailable, no Razorpay call, record unchanged`, r.status === 409 && r.body?.error === 'plan_unavailable' && S.rzp.length === 0 && (await S.mem.get('ts_subscriptions', 'u1')).data.cancelAtCycleEnd === true)
    delete process.env.RAZORPAY_PLAN_BUSINESS_YEARLY
  }
  // Unknown / missing tier or interval → fail closed.
  for (const [label, over, status, error] of [
    ['unknown tier', { plan: 'enterprise' }, 409, 'not_eligible'],
    ['free tier', { plan: 'free' }, 409, 'not_eligible'],
    ['missing interval', { interval: null }, 400, 'invalid_plan'],
    ['unknown interval', { interval: 'weekly' }, 400, 'invalid_plan'],
  ]) {
    r = await run(sub({ cancelAtCycleEnd: true, ...over }))
    ok(`reactivate ${label} → ${status} ${error}, no Razorpay call`, r.status === status && r.body?.error === error && creates().length === 0)
  }
  r = await run(sub())
  ok('reactivate when not cancel-scheduled → refused, no Razorpay call', r.status === 409 && creates().length === 0)
}
if (typeof plans.reactivationOption === 'function') { // Release 1: the route delegates to this helper
  const ro = plans.reactivationOption
  ok('reactivationOption: pro monthly', ro({ plan: 'pro', interval: 'monthly' }).opt?.envVar === 'RAZORPAY_PLAN_PRO_MONTHLY')
  ok('reactivationOption: business monthly', ro({ plan: 'business', interval: 'monthly' }).opt?.envVar === 'RAZORPAY_PLAN_BUSINESS_MONTHLY')
  ok('reactivationOption: business yearly refused', ro({ plan: 'business', interval: 'yearly' }).error === 'plan_unavailable')
  ok('reactivationOption: null / undefined tier refused', ro({ plan: null, interval: 'monthly' }).error === 'not_eligible' && ro({ interval: 'monthly' }).error === 'not_eligible')
  ok('reactivate route: no Pro-default planOption(sub.interval) left', !/planOption\(sub\.interval\)/.test(read('app/api/trustseal/billing/reactivate/route.ts')))
} else { // Phase 1: tier-aware reserve() in lib/billing/reactivation.ts
  const src = read('lib/billing/reactivation.ts')
  ok('reactivation.reserve: tier from the record, sellable check before the plan id lookup', /planOption\(sub\.interval, tier\)/.test(src) && src.indexOf('isPlanOptionSellable(opt)') > 0 && src.indexOf('isPlanOptionSellable(opt)') < src.indexOf("error: 'plan_not_configured'"))
}

// ── 4. Pause lifted: Business yearly cannot be bought; other subscribe paths proceed ──
{
  const { POST } = await route('subscribe', true)
  for (const cfg of [false, true]) {
    if (cfg) process.env.RAZORPAY_PLAN_BUSINESS_YEARLY = 'plan_dummy_biz_y'
    reset(); S.user = { uid: 'u1', email: '' }
    const r = await POST(post({ interval: 'yearly', plan: 'business' }))
    // (Phase 1's per-user rate limiter runs first and counts the request in _rate_limits; that is the
    // only write allowed — no subscription, entitlement or checkout-intent record.)
    ok(`subscribe Business yearly (plan id ${cfg ? 'set' : 'unset'}) → 409 plan_unavailable, zero Razorpay calls, no billing-record write`, r.status === 409 && r.body?.error === 'plan_unavailable' && S.rzp.length === 0 && S.writes.every(([, c]) => c === '_rate_limits'))
    delete process.env.RAZORPAY_PLAN_BUSINESS_YEARLY
  }
  for (const [interval, plan, id] of [['monthly', 'pro', 'plan_dummy_pro_m'], ['yearly', 'pro', 'plan_dummy_pro_y'], ['monthly', 'business', 'plan_dummy_biz_m']]) {
    reset(); S.user = { uid: 'u1', email: '' }
    const r = await POST(post({ interval, plan }))
    ok(`control: subscribe ${plan} ${interval} (pause lifted) reaches Razorpay with its own plan id`, r.status === 200 && JSON.stringify(S.rzp.filter(([f]) => f === 'createSubscription').map(([, p]) => p)) === JSON.stringify([id]))
  }
  reset(); S.user = { uid: 'u1', email: '' }
  const bad = await POST(post({ interval: 'weekly', plan: 'pro' }))
  ok('subscribe unknown interval → 400 invalid_plan, no Razorpay call', bad.status === 400 && bad.body?.error === 'invalid_plan' && S.rzp.length === 0)
}
ok('no network attempt (routes)', netCalls === 0)

// ── 5. Dashboard (real BillingSection, server-rendered, all locales) ──
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { t } = await import(pathToFileURL(path.join(ROOT, 'lib/trustseal/messages/index.ts')).href)
const { PRICING_CONTACT } = await import(pathToFileURL(path.join(ROOT, 'lib/trustseal/content/pricing-tiers.ts')).href)
const LOCS = ['en', 'hi', 'es', 'ar']
const NID = pause.BILLING_PAUSED_NOTICE_IDS.dashboard
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const esc = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;')
const bsURL = pathToFileURL(path.join(ROOT, 'components/trustseal/billing/billing-section.tsx')).href
const { BillingSection: BS } = await import(bsURL + '?probe=1')
const { BillingSection: BSLift } = await import(bsURL + '?probe=1&lift=1')
S.authUser = { uid: 'u1', idToken: 'dummy' }
const END = Date.UTC(2027, 0, 15)
const ST = {
  free: null,
  pro: { plan: 'pro', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: false },
  proCancel: { plan: 'pro', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: true },
  business: { plan: 'business', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: false },
  businessCancel: { plan: 'business', status: 'active', active: true, inGrace: false, currentEnd: END, interval: 'monthly', cancelAtCycleEnd: true },
}
const render = (Comp, loc, status) => {
  S.stateIdx = 0; S.cbs = []; S.sets = []; S.seed = { 0: status }
  const html = renderToStaticMarkup(React.createElement(Comp, { locale: loc }))
  const [, subscribe, cancel, upgradeToBusiness, reactivate] = S.cbs // useCallback order in the component
  return { html, btns: html.match(/<button[^>]*>[^<]*<\/button>/g) || [], h: { subscribe, cancel, upgradeToBusiness, reactivate } }
}
const dis = (b) => /\sdisabled=""/.test(b)
const described = (b) => b.includes(`aria-describedby="${NID}"`)
const lbl = (loc, k) => `>${esc(t(loc, k))}</button>`
const noCheckout = (html) => !/razorpay|checkout|rzp_|plan_dummy|short_url|shortUrl/i.test(html) && !/<a [^>]*href="(?!mailto:)/.test(html)
for (const loc of LOCS) {
  const notice = new RegExp(`<p id="${NID}" data-billing-paused="true" role="status"[^>]*>${reEsc(esc(pause.BILLING_PAUSED_NOTICE[loc]))} <a href="mailto:${reEsc(PRICING_CONTACT)}"`)
  {
    const { html, btns } = render(BS, loc, ST.free)
    ok(`dashboard ${loc} free: Pro monthly, Pro yearly and Business buttons all disabled + described by the notice`, btns.length === 3 && btns.every((b) => dis(b) && described(b)) && [lbl(loc, 'dash.upgradeMonthly'), lbl(loc, 'dash.upgradeYearly'), lbl(loc, 'dash.upgradeBusiness')].every((l) => btns.some((b) => b.includes(l))))
    ok(`dashboard ${loc} free: localised pause notice + contact, exactly once`, notice.test(html) && html.split(`id="${NID}"`).length === 2)
    ok(`dashboard ${loc} free: no checkout link or Razorpay reference`, noCheckout(html))
  }
  {
    const { html, btns } = render(BS, loc, ST.pro)
    const up = btns.find((b) => b.includes(lbl(loc, 'dash.upgradeBusiness'))), cx = btns.find((b) => b.includes(lbl(loc, 'dash.cancelSub')))
    ok(`dashboard ${loc} Pro: Upgrade disabled + described, notice shown`, up && dis(up) && described(up) && notice.test(html))
    ok(`dashboard ${loc} Pro: Cancel enabled and not described as paused`, cx && !dis(cx) && !/aria-describedby/.test(cx))
    ok(`dashboard ${loc} Pro: no checkout link`, noCheckout(html))
  }
  for (const k of ['proCancel', 'businessCancel']) {
    const { html, btns } = render(BS, loc, ST[k])
    const re = btns.find((b) => b.includes(lbl(loc, 'dash.reactivate')))
    ok(`dashboard ${loc} ${k}: Reactivate disabled + described, notice shown`, re && dis(re) && described(re) && notice.test(html) && noCheckout(html))
  }
  {
    const { html, btns } = render(BS, loc, ST.business)
    ok(`dashboard ${loc} active Business: only Cancel, enabled, no notice`, btns.length === 1 && !dis(btns[0]) && !/aria-describedby|data-billing-paused/.test(html))
  }
  { // pause lifted, real upgrade switch: Upgrade still disabled, contact note shown; subscribe enabled (control)
    const p = render(BSLift, loc, ST.pro)
    const up = p.btns.find((b) => b.includes(lbl(loc, 'dash.upgradeBusiness')))
    ok(`dashboard ${loc} pause lifted: Upgrade still disabled (in-place upgrade off), contact note shown, no pause notice`, up && dis(up) && !described(up) && p.html.includes(`<p data-upgrade-unavailable="true"`) && p.html.includes(esc(t(loc, 'dash.businessContact'))) && !p.html.includes('data-billing-paused'))
    const f = render(BSLift, loc, ST.free)
    ok(`dashboard ${loc} pause lifted (control): subscribe buttons enabled, no notice`, f.btns.length === 3 && f.btns.every((b) => !dis(b) && !described(b)) && !f.html.includes('data-billing-paused'))
  }
}
{ // handlers: paused → no request; lifted → upgrade still no request
  let calls = []
  globalThis.fetch = async (u) => { calls.push(String(u)); return { ok: false, status: 503, json: async () => ({ error: 'billing_temporarily_unavailable' }) } }
  for (const [st, name, args] of [['free', 'subscribe', ['monthly']], ['free', 'subscribe', ['yearly']], ['free', 'subscribe', ['monthly', 'business']], ['pro', 'upgradeToBusiness', []], ['proCancel', 'reactivate', []], ['businessCancel', 'reactivate', []]]) {
    const { h } = render(BS, 'en', ST[st]); calls = []; S.sets = []
    await h[name](...args)
    ok(`dashboard paused: ${name}(${args.join(',')}) sends no request, changes no state`, calls.length === 0 && S.sets.length === 0)
  }
  { const { h } = render(BSLift, 'en', ST.pro); calls = []; S.sets = []; await h.upgradeToBusiness(); ok('dashboard pause lifted: upgradeToBusiness still sends no request', calls.length === 0 && S.sets.length === 0) }
  { const { h } = render(BSLift, 'en', ST.free); calls = []; await h.subscribe('monthly'); ok('dashboard pause lifted (control): subscribe sends exactly one /subscribe request', calls.length === 1 && calls[0] === '/api/trustseal/billing/subscribe') }
  globalThis.fetch = async (u) => { calls.push(String(u)); return { ok: true, status: 200, json: async () => ({ ok: true }) } }
  { const { h } = render(BS, 'en', ST.pro); calls = []; await h.cancel(); ok('dashboard paused: cancel still calls /billing/cancel', calls[0] === '/api/trustseal/billing/cancel') }
  globalThis.fetch = NO_NET
}
{ // static: every paid button gated; cancel not
  const bs = read('components/trustseal/billing/billing-section.tsx')
  const buttons = [...bs.matchAll(/<button type="button" disabled=\{([^}]*)\} onClick=\{\(\) => void (\w+)\(/g)].map((m) => ({ disabled: m[1], fn: m[2] }))
  ok('billing-section: 6 buttons', buttons.length === 6)
  ok('billing-section: subscribe x3 + reactivate disabled by busy || PAID_BILLING_PAUSED', buttons.filter((b) => b.fn === 'subscribe' || b.fn === 'reactivate').length === 4 && buttons.filter((b) => b.fn === 'subscribe' || b.fn === 'reactivate').every((b) => b.disabled === 'busy || PAID_BILLING_PAUSED'))
  ok('billing-section: upgrade disabled by busy || upgradeOff (paused OR in-place upgrade off)', buttons.filter((b) => b.fn === 'upgradeToBusiness').every((b) => b.disabled === 'busy || upgradeOff') && /const upgradeOff = PAID_BILLING_PAUSED \|\| !IN_PLACE_UPGRADE_ENABLED\b/.test(bs))
  ok('billing-section: cancel only busy-gated', buttons.filter((b) => b.fn === 'cancel').every((b) => b.disabled === 'busy'))
  ok('billing-section: upgrade handler returns early while paused or switched off', /const upgradeToBusiness = useCallback\(async \(\) => \{\n\s*if \(PAID_BILLING_PAUSED \|\| !IN_PLACE_UPGRADE_ENABLED \|\|/.test(bs))
  ok('billing-section: never offers Business yearly', !/subscribe\('yearly', 'business'\)/.test(bs))
}

ok('no network call attempted', netCalls === 0)
console.log(`\nbilling UI + operation safety: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
