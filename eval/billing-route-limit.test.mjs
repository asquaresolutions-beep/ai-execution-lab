// eval/billing-route-limit.test.mjs   (completion branch, 2026-12-19)
//
// Per-account rate limit on the billing MUTATION routes (lib/billing/route-limit.ts).
// Real route handlers, in-process MemoryStore, synthetic Razorpay behind a mocked fetch
// (every call recorded; no network). Synthetic ids/keys only.
//   • cancel (not paused): 10 calls per minute per account, the 11th → 429 + retry-after,
//     with NO Razorpay call and no record change; another account is unaffected.
//   • subscribe / upgrade / reactivate stay behind the REAL pause: 503 and no counter
//     written (the pause refuses before any store access).
//   • fail closed: a store failure in the limiter → the handler throws, no Razorpay call.
//   • static: the limiter sits after auth (and after the pause gate where there is one).
//
// Run: node --test --import ./eval/hooks.mjs eval/billing-route-limit.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const SHIMS = {
  'next/server': new URL('./shims/next-server-shim.mjs', import.meta.url).href,
  '@/lib/trustseal/account': new URL('./shims/trustseal-account-shim.mjs', import.meta.url).href,
}
registerHooks({ resolve(specifier, context, nextResolve) { return SHIMS[specifier] ? { url: SHIMS[specifier], shortCircuit: true } : nextResolve(specifier, context) } })

delete process.env.STORE_FILE
for (const k of Object.keys(process.env)) if (/^FIREBASE_/.test(k)) delete process.env[k]
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic'
process.env.RAZORPAY_KEY_SECRET = 'synthetic-secret'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'
process.env.RAZORPAY_PLAN_BUSINESS_MONTHLY = 'plan_syn_biz_m'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { SUBSCRIPTIONS } = await imp('lib/billing/model.ts')
const { BILLING_MUTATION_LIMIT } = await imp('lib/billing/route-limit.ts')
const routes = {
  cancel: await imp('app/api/trustseal/billing/cancel/route.ts'),
  subscribe: await imp('app/api/trustseal/billing/subscribe/route.ts'),
  upgrade: await imp('app/api/trustseal/billing/upgrade/route.ts'),
  reactivate: await imp('app/api/trustseal/billing/reactivate/route.ts'),
}

const DAY = 86400_000
const NOW = Date.now()
const sub = (uid, over = {}) => ({ id: uid, accountId: uid, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: `sub_syn_${uid}`, razorpayPlanId: 'plan_syn_pro_m', currentStart: NOW - DAY, currentEnd: NOW + 29 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: NOW, ...over })
const req = (uid, body) => new Request('http://local.test/x', { method: 'POST', headers: { ...(uid ? { 'x-test-uid': uid } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

function razorpay() {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); calls.push(`${init.method ?? 'GET'} ${u.pathname}`)
    const m = u.pathname.match(/^\/v1\/subscriptions\/([^/]+)(\/cancel)?$/)
    if (m) return Response.json({ id: m[1], status: 'active', plan_id: 'plan_syn_pro_m', paid_count: 1 })
    return new Response('{}', { status: 404 })
  }
  return calls
}
const limiterDocs = async (s) => (await s.query('_rate_limits')).length

// CHANGED 2026-12-20 (CodeRabbit PR #136 #5): the limiter counts in fixed 60 s windows keyed on
// Date.now(); a run whose loop crossed a minute boundary started a fresh bucket and the 429 assertion
// failed spuriously. The clock is frozen in the middle of a window for this test and always restored.
test(`cancel: ${BILLING_MUTATION_LIMIT} calls per minute per account, then 429 with retry-after and no Razorpay call`, async (t) => {
  const realNow = Date.now
  const FROZEN = Math.floor(NOW / 60_000) * 60_000 + 30_000
  Date.now = () => FROZEN
  t.after(() => { Date.now = realNow })
  const s = new MemoryStore(); setStore(s)
  await s.set(SUBSCRIPTIONS, 'u_a', sub('u_a'))
  await s.set(SUBSCRIPTIONS, 'u_b', sub('u_b'))
  const calls = razorpay()
  for (let i = 0; i < BILLING_MUTATION_LIMIT; i++) {
    const r = await routes.cancel.POST(req('u_a'))
    assert.ok(r.status < 500 && r.status !== 429, `call ${i + 1} must be served (got ${r.status})`)
    if (i === 0) assert.equal(r.status, 200, 'first cancel must succeed')
  }
  const before = JSON.stringify((await s.get(SUBSCRIPTIONS, 'u_a')).data)
  const n = calls.length
  const r = await routes.cancel.POST(req('u_a'))
  assert.equal(r.status, 429)
  assert.equal((await r.json()).error, 'rate_limited')
  assert.equal(Number(r.headers.get('retry-after')), 30, 'retry-after = the rest of the frozen window')
  assert.equal(calls.length, n, 'the limited call reaches Razorpay')
  assert.equal(JSON.stringify((await s.get(SUBSCRIPTIONS, 'u_a')).data), before, 'the limited call changed the record')
  // A different account has its own budget.
  const other = await routes.cancel.POST(req('u_b'))
  assert.equal(other.status, 200)
})

test('cancel: unauthenticated → 401 and no limiter counter written', async () => {
  const s = new MemoryStore(); setStore(s); razorpay()
  const r = await routes.cancel.POST(req(null))
  assert.equal(r.status, 401)
  assert.equal(await limiterDocs(s), 0)
})

for (const name of ['subscribe', 'upgrade', 'reactivate']) {
  test(`${name}: still refused by the REAL pause (503) before the limiter, no counter written, no Razorpay call`, async () => {
    const s = new MemoryStore(); setStore(s)
    await s.set(SUBSCRIPTIONS, 'u_p', sub('u_p', { cancelAtCycleEnd: name === 'reactivate' }))
    const calls = razorpay()
    for (let i = 0; i < BILLING_MUTATION_LIMIT + 2; i++) {
      const r = await routes[name].POST(req('u_p', { interval: 'monthly', plan: 'pro' }))
      assert.equal(r.status, 503)
    }
    assert.equal(await limiterDocs(s), 0)
    assert.equal(calls.length, 0)
  })
}

test('fail closed: a store failure inside the limiter → the handler throws and Razorpay is never called', async () => {
  const s = new MemoryStore()
  await s.set(SUBSCRIPTIONS, 'u_f', sub('u_f'))
  s.increment = async () => { throw new Error('synthetic store outage') }
  setStore(s)
  const calls = razorpay()
  await assert.rejects(() => routes.cancel.POST(req('u_f')), /synthetic store outage/)
  assert.equal(calls.length, 0)
})

test('static: every billing mutation route calls the limiter after auth, and after the pause gate where there is one', () => {
  for (const name of ['subscribe', 'upgrade', 'reactivate', 'cancel']) {
    const src = fs.readFileSync(`${B}app/api/trustseal/billing/${name}/route.ts`, 'utf8')
    const auth = src.indexOf("status: 401")
    const lim = src.indexOf(`billingRateLimited(user.uid, '${name}')`)
    assert.ok(auth > 0 && lim > auth, `${name}: limiter must follow the 401 check`)
    if (name !== 'cancel') {
      const gate = src.indexOf('if (PAID_BILLING_PAUSED)')
      assert.ok(gate > 0 && lim > gate, `${name}: limiter must follow the pause gate`)
    }
    const firstStore = Math.min(...['getStore()', 'getEntitlement(', 'getSubscription('].map((k) => { const i = src.indexOf(k, src.indexOf('export async function POST')); return i < 0 ? Infinity : i }))
    assert.ok(lim < firstStore, `${name}: limiter must run before any other store access`)
  }
})
