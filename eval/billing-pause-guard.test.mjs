// eval/billing-pause-guard.test.mjs   (PROPOSED durable CI guard for the paid-checkout pause)
//
// Survives unrelated changes to master: it never compares against a commit, never counts changed
// files and needs no git history (works on a shallow CI checkout). It checks behaviour and the
// import graph of the CURRENT tree:
//
//  1. Discovery: every app/**/route.ts whose import closure contains a module that imports
//     createSubscription / updateSubscriptionPlan from lib/billing/razorpay (or the whole module)
//     is "paid-capable". Each paid-capable route must be in GATED below — a new route that can
//     create or upgrade a paid subscription fails this test until it is gated and listed.
//  2. No module other than lib/billing/razorpay.ts may talk to the Razorpay API directly.
//  3. The real lib/billing/pause.ts must have PAID_BILLING_PAUSED === true. Lifting the pause
//     therefore needs a reviewed edit of this file too (deliberate, visible in the PR diff).
//  4. Runtime, per gated route, through the REAL handler and the REAL store adapter:
//       - unauthenticated → 401 (so auth runs first) with zero store calls, zero fetches;
//       - authenticated → 503 {error:'billing_temporarily_unavailable'}, private/no-store,
//         ZERO store calls of any kind (reads, writes, rate-limit counters), ZERO fetches,
//         and the request body is never read.
//     Every store call and every fetch is recorded at the lowest level (a recording store set via
//     setStore, and global fetch), so a future edit that moves ANY side effect — a new helper, a
//     rate limiter, an entitlement read, a Razorpay call — above the gate fails the test.
//  5. Control: the same requests with the pause lifted (only for this import) DO reach the store
//     or fetch, proving the zero counts come from the gate and not from the harness.
//
// Offline: global fetch is replaced (no network), env values are synthetic, no secrets, no
// node_modules needed (next/server and the Firebase auth check are replaced by tiny shims).
// Run: node --experimental-strip-types --test eval/billing-pause-guard.test.mjs   (Node ≥ 22.15)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const GATED = [
  'app/api/trustseal/billing/subscribe/route.ts',
  'app/api/trustseal/billing/reactivate/route.ts',
  'app/api/trustseal/billing/upgrade/route.ts',
]
const RAZORPAY_MODULE = 'lib/billing/razorpay.ts'
const PAID_SIDE_EFFECTS = ['createSubscription', 'updateSubscriptionPlan']

// ── module hooks: @/ alias + extensionless imports; tiny shims for next/server and auth ──
const exts = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
const resolveFile = (base) => { for (const e of exts) { const c = base + e; if (fs.existsSync(c) && fs.statSync(c).isFile()) return c } return null }
const SHIM = {
  'next/server': 'export class NextResponse extends Response { static json(b, i) { return Response.json(b, i) } }',
  '@/lib/trustseal/account': 'export async function requireUser(req) { const u = req.headers.get("x-test-uid"); return u ? { uid: u, email: "" } : null }',
}
const PAUSE_REAL = pathToFileURL(path.join(ROOT, 'lib/billing/pause.ts')).href
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === '@/lib/billing/pause' && ctx.parentURL?.includes('pause=off')) return { url: 'shim:pause-off', shortCircuit: true }
    if (SHIM[spec]) return { url: 'shim:' + spec, shortCircuit: true }
    let base = null
    if (spec.startsWith('@/')) base = path.join(ROOT, spec.slice(2))
    else if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.startsWith('file:')) base = path.resolve(path.dirname(fileURLToPath(ctx.parentURL.split('?')[0])), spec)
    if (base) { const f = resolveFile(base); if (f) return { url: pathToFileURL(f).href, shortCircuit: true } }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url === 'shim:pause-off') return { format: 'module', source: `export * from ${JSON.stringify(PAUSE_REAL)}; export const PAID_BILLING_PAUSED = false`, shortCircuit: true }
    if (url.startsWith('shim:')) return { format: 'module', source: SHIM[url.slice(5)], shortCircuit: true }
    return next(url, ctx)
  },
})

// ── offline, synthetic environment ──
for (const k of Object.keys(process.env)) if (/^(RAZORPAY_|NEXT_PUBLIC_RAZORPAY|FIREBASE_|STORE_FILE|CRON_SECRET)/.test(k)) delete process.env[k]
Object.assign(process.env, {
  RAZORPAY_KEY_ID: 'rzp_test_synthetic_guard', RAZORPAY_KEY_SECRET: 'synthetic_guard',
  RAZORPAY_PLAN_PRO_MONTHLY: 'plan_guard_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_guard_pro_y',
  RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_guard_biz_m', RAZORPAY_PLAN_BUSINESS_YEARLY: 'plan_guard_biz_y',
})
const io = { store: [], fetch: [], bodyRead: 0 }
globalThis.fetch = async (url) => { io.fetch.push(String(url)); return new Response('{}', { status: 500 }) }

const { setStore } = await import(pathToFileURL(path.join(ROOT, 'lib/store/adapter.ts')).href)
const { MemoryStore } = await import(pathToFileURL(path.join(ROOT, 'lib/store/memory-store.ts')).href)
const recording = (inner) => new Proxy(inner, {
  get(t, k, r) {
    const v = Reflect.get(t, k, r)
    if (typeof v !== 'function' || k === 'constructor') return v
    return (...a) => { io.store.push(String(k)); return v.apply(t, a) }
  },
})
const reset = () => { io.store = []; io.fetch = []; io.bodyRead = 0; setStore(recording(new MemoryStore())) }

function request(uid, body = { interval: 'monthly', plan: 'pro' }) {
  const bytes = new TextEncoder().encode(JSON.stringify(body))
  const stream = new ReadableStream({ pull(c) { io.bodyRead++; c.enqueue(bytes); c.close() } }, { highWaterMark: 0 })
  const headers = { 'content-type': 'application/json', ...(uid ? { 'x-test-uid': uid } : {}) }
  return new Request('http://guard.test/x', { method: 'POST', headers, body: stream, duplex: 'half' })
}

// ── 1 + 2: static discovery over the current tree ──
// CHANGED 2026-12-20 (CodeRabbit PR #136 #4): discovery is built per root (the real tree, and the
// synthetic fixture trees of the "discovery fixtures" test below). The paid-side-effect check, which
// used to see only `import { … } from '…/razorpay'`, now also treats as paid-capable a module that
//   • re-exports a paid side effect: `export { createSubscription } from …`, `export * from …`,
//     `export * as R from …` (a barrel: its importers reach the call through it), and
//   • dynamically imports the Razorpay module with a literal specifier: `import('…/razorpay')`
//     (the destructured names are not visible statically, so the whole module is assumed).
// The previous rule is unchanged (a strict superset): no route that failed before can pass now.
function makeDiscovery(root) {
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) => {
    const rel = path.posix.join(dir, d.name)
    if (d.isDirectory()) return d.name === 'node_modules' || d.name.startsWith('.') ? [] : walk(rel)
    return /\.(ts|tsx|mjs|js)$/.test(d.name) ? [rel] : []
  })
  const IMPORT_RE = /(?:^|[;\n])\s*(?:import|export)\s+(type\s+)?(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g
  const target = (rel, spec) => {
    let base = null
    if (spec.startsWith('@/')) base = path.join(root, spec.slice(2))
    else if (spec.startsWith('.')) base = path.resolve(path.dirname(path.join(root, rel)), spec)
    const f = base && resolveFile(base)
    return f ? path.relative(root, f).split(path.sep).join('/') : null
  }
  function importsOf(rel) {
    const out = []
    for (const m of read(rel).matchAll(IMPORT_RE)) {
      if (m[1]) continue // `import type` is erased at runtime
      const t = target(rel, m[2] ?? m[3])
      if (t) out.push(t)
    }
    return out
  }
  const namesPaid = (clause) => PAID_SIDE_EFFECTS.some((n) => new RegExp(`\\b${n}\\b`).test(clause))
  function callsPaidSideEffect(rel) {
    if (rel === RAZORPAY_MODULE) return false
    const src = read(rel)
    // static import (unchanged rule)
    for (const m of src.matchAll(/import\s+(?!type\b)([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
      if (target(rel, m[2]) !== RAZORPAY_MODULE) continue
      if (/\*\s+as\s+/.test(m[1])) return true // whole module: assume it can create
      if (namesPaid(m[1])) return true
    }
    // re-export (barrel): export { … } from / export * from / export * as X from
    for (const m of src.matchAll(/export\s+(?!type\b)(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s+['"]([^'"]+)['"]/g)) {
      if (target(rel, m[2]) !== RAZORPAY_MODULE) continue
      if (m[1].startsWith('*') || namesPaid(m[1])) return true
    }
    // literal dynamic import of the Razorpay module
    for (const m of src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) if (target(rel, m[1]) === RAZORPAY_MODULE) return true
    return false
  }
  function closure(rel, seen = new Set()) {
    if (seen.has(rel)) return seen
    seen.add(rel)
    for (const d of importsOf(rel)) closure(d, seen)
    return seen
  }
  const routes = () => walk('app').filter((f) => /\/route\.(ts|tsx)$/.test(f))
  const paidCapable = () => routes().filter((r) => [...closure(r)].some(callsPaidSideEffect)).sort()
  return { read, walk, routes, paidCapable }
}
const D = makeDiscovery(ROOT)
const read = D.read, walk = D.walk

test('discovery: every route that can create or upgrade a paid subscription is gated and listed', () => {
  assert.ok(D.routes().length > 0)
  const paidCapable = D.paidCapable()
  const unlisted = paidCapable.filter((r) => !GATED.includes(r))
  assert.deepEqual(unlisted, [], `route(s) can reach ${PAID_SIDE_EFFECTS.join('/')} but are not gated by the pause: ${unlisted.join(', ')}`)
  for (const g of GATED) assert.ok(fs.existsSync(path.join(ROOT, g)), `gated route missing: ${g}`)
  for (const g of GATED) assert.ok(paidCapable.includes(g), `${g} no longer reaches a paid side effect — update GATED deliberately`)
})

// CHANGED 2026-12-20 (CodeRabbit PR #136 #4): each indirect form must make an UNLISTED route
// paid-capable (so the discovery test above would reject it); controls prove it is not "everything".
test('discovery fixtures: re-exports and literal dynamic imports of a paid side effect are discovered', (t) => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pause-guard-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const put = (rel, src) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), src) }
  put(RAZORPAY_MODULE, 'export async function createSubscription() {}\nexport async function updateSubscriptionPlan() {}\nexport async function fetchSubscriptionSnapshot() {}\n')
  const cases = {
    named_reexport: ["export { createSubscription } from '@/lib/billing/razorpay'", "import { createSubscription } from '@/lib/fx/barrel'\nexport async function POST() { return createSubscription() }"],
    renamed_reexport: ["export { updateSubscriptionPlan as upd } from '../billing/razorpay'", "import { upd } from '@/lib/fx/barrel'\nexport async function POST() { return upd() }"],
    star_reexport: ["export * from '@/lib/billing/razorpay'", "import { createSubscription } from '@/lib/fx/barrel'\nexport async function POST() { return createSubscription() }"],
    star_as_reexport: ["export * as R from '@/lib/billing/razorpay'", "import { R } from '@/lib/fx/barrel'\nexport async function POST() { return R.createSubscription() }"],
    dynamic_in_helper: ["export async function go() { const { createSubscription } = await import('@/lib/billing/razorpay'); return createSubscription() }", "import { go } from '@/lib/fx/barrel'\nexport async function POST() { return go() }"],
    dynamic_in_route: ['export const x = 1', "export async function POST() { const m = await import('../../../lib/billing/razorpay'); return m.createSubscription() }"],
    dynamic_import_of_barrel: ["export { createSubscription } from '@/lib/billing/razorpay'", "export async function POST() { const { createSubscription } = await import('@/lib/fx/barrel'); return createSubscription() }"],
    control_read_only_reexport: ["export { fetchSubscriptionSnapshot } from '@/lib/billing/razorpay'", "import { fetchSubscriptionSnapshot } from '@/lib/fx/barrel'\nexport async function POST() { return fetchSubscriptionSnapshot() }"],
    control_type_only_reexport: ["export type { createSubscription } from '@/lib/billing/razorpay'", "export async function POST() { return null }"],
  }
  for (const [name, [barrel, route]] of Object.entries(cases)) {
    fs.rmSync(path.join(tmp, 'app'), { recursive: true, force: true })
    put('lib/fx/barrel.ts', barrel)
    put(`app/api/${name}/route.ts`, route)
    const found = makeDiscovery(tmp).paidCapable()
    const want = name.startsWith('control_') ? [] : [`app/api/${name}/route.ts`]
    assert.deepEqual(found, want, `${name}: expected ${want.length ? 'paid-capable (unlisted → rejected)' : 'not paid-capable'}`)
    assert.ok(found.every((r) => !GATED.includes(r)))
  }
})

test('discovery: only lib/billing/razorpay.ts talks to the Razorpay API', () => {
  const offenders = [...walk('app'), ...walk('lib'), ...walk('components')]
    .filter((f) => f !== RAZORPAY_MODULE && /api\.razorpay\.com/.test(read(f)))
  assert.deepEqual(offenders, [])
})

test('the real pause switch is ON (lifting it requires a reviewed edit of this test as well)', async () => {
  const pause = await import(PAUSE_REAL)
  assert.equal(pause.PAID_BILLING_PAUSED, true)
  assert.equal(pause.BILLING_PAUSED_ERROR, 'billing_temporarily_unavailable')
})

for (const rel of GATED) {
  const url = pathToFileURL(path.join(ROOT, rel)).href
  test(`${rel}: 401 before the gate, then 503 with zero store calls, zero fetches, body unread`, async () => {
    const { POST } = await import(url)
    reset()
    let r = await POST(request(null))
    assert.equal(r.status, 401)
    assert.deepEqual([io.store, io.fetch], [[], []])

    reset()
    r = await POST(request('u_guard'))
    assert.equal(r.status, 503)
    assert.deepEqual(await r.json(), { error: 'billing_temporarily_unavailable' })
    assert.equal(r.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(io.store, [], `store called before the pause gate: ${io.store.join(', ')}`)
    assert.deepEqual(io.fetch, [], `network called before the pause gate: ${io.fetch.join(', ')}`)
    assert.equal(io.bodyRead, 0, 'request body read before the pause gate')
  })
  test(`${rel}: control — with the pause lifted the same request reaches the store or the network`, async () => {
    const { POST } = await import(url + '?pause=off')
    reset()
    const r = await POST(request('u_guard'))
    const j = await r.clone().json().catch(() => ({}))
    assert.notEqual(j.error, 'billing_temporarily_unavailable')
    assert.ok(io.store.length + io.fetch.length > 0, 'harness saw no side effect: instrumentation broken')
  })
}
