// eval/billing-atomic-writes.test.mjs   (billing-safety CR-3)
//
// Integration tests against the REAL modules (via eval/hooks.mjs: "@/" alias + next/server):
//   1. FirestoreStore.getVersioned / commitAtomic — request shape (documents:commit, per-write
//      currentDocument precondition, updateMask, verbatim updateTime) and error mapping, with
//      fetch MOCKED (synthetic project/token; no network, no Firestore, no emulator).
//   2. MemoryStore — versions + all-or-nothing commits.
//   3. The REAL Razorpay webhook route — signature, atomic processing, concurrent deliveries.
// Synthetic ids/secrets only.
//
// Requires Node >= 22.15 (module.registerHooks, used by eval/hooks.mjs and below).
// Run: node --test --import ./eval/hooks.mjs eval/billing-atomic-writes.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// `next/server` → minimal shim (see eval/shims/next-server-shim.mjs for why). Registered
// after eval/hooks.mjs, so it runs first and only intercepts this one specifier.
const SHIM = new URL('./shims/next-server-shim.mjs', import.meta.url).href
// CHANGED 2026-12-19 (first-payment evidence): a FIRST paid grant now needs Razorpay to confirm the
// first payment (lib/billing/first-payment.ts → GET /v1/invoices?subscription_id, GET /v1/payments/:id).
// This suite runs the real route with NO Razorpay (no keys: confirmation skipped, as before), so the real
// verifier would refuse every first grant. `@/lib/billing/razorpay` → the real module with only the verifier
// replaced by the explicit fixture "Razorpay confirms the first payment" (eval/shims/razorpay-first-payment-confirmed-shim.mjs).
// No assertion changed.
const RZP_SHIM = new URL('./shims/razorpay-first-payment-confirmed-shim.mjs', import.meta.url).href
registerHooks({ resolve(specifier, context, nextResolve) { return specifier === 'next/server' ? { url: SHIM, shortCircuit: true } : specifier === '@/lib/billing/razorpay' ? { url: RZP_SHIM, shortCircuit: true } : nextResolve(specifier, context) } })

// CodeRabbit 8cd2e60 M1: never read or write a developer's STORE_FILE from this suite.
delete process.env.STORE_FILE
process.env.FIREBASE_PROJECT_ID = 'synthetic-project'
process.env.FIREBASE_API_KEY = 'synthetic-api-key'
process.env.FIREBASE_ACCESS_TOKEN = 'synthetic-access-token'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_synthetic_cr3_only'
process.env.RAZORPAY_PLAN_PRO_MONTHLY = 'plan_syn_pro_m'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)

const realFetch = globalThis.fetch
let fetchImpl = (...a) => { throw new Error('NETWORK ATTEMPTED: ' + String(a[0]).slice(0, 80)) }
globalThis.fetch = (...a) => fetchImpl(...a)
process.on('exit', () => { globalThis.fetch = realFetch })

const { setStore } = await imp('lib/store/adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const { FirestoreStore } = await imp('lib/store/firestore-adapter.ts')
const { RetryableStoreError } = await imp('lib/store/conditional-commit.ts')
const { SUBSCRIPTIONS, BILLING_EVENTS } = await imp('lib/billing/model.ts')
const { createPendingSubscription } = await imp('lib/billing/writer.ts')
const { POST } = await imp('app/api/trustseal/webhooks/razorpay/route.ts')

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const fsErr = (http, status) => json(http, { error: { code: http, status, message: 'synthetic' } })

// ── 1. FirestoreStore (fetch mocked) ──────────────────────────────
test('getVersioned returns the document with its updateTime VERBATIM as version', async () => {
  const calls = []
  fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return json(200, { name: 'x', updateTime: '2026-12-02T09:00:00.123456Z', fields: { status: { stringValue: 'active' }, n: { integerValue: '7' } } }) }
  const v = await new FirestoreStore().getVersioned('ts_subscriptions', 'u1')
  assert.equal(v.version, '2026-12-02T09:00:00.123456Z')
  assert.deepEqual(v.data, { status: 'active', n: 7 })
  assert.match(calls[0].url, /\/projects\/synthetic-project\/databases\/\(default\)\/documents\/ts_subscriptions\/u1$/)
  assert.equal(calls[0].init.headers.authorization, 'Bearer synthetic-access-token')
  assert.ok(!calls[0].url.includes('synthetic-access-token'), 'token never in the URL')
})

test('getVersioned: 404 → null; 503 → RetryableStoreError; 403 → non-retryable Error', async () => {
  const st = new FirestoreStore()
  fetchImpl = async () => new Response('', { status: 404 }); assert.equal(await st.getVersioned('c', 'x'), null)
  fetchImpl = async () => fsErr(503, 'UNAVAILABLE'); await assert.rejects(st.getVersioned('c', 'x'), RetryableStoreError)
  fetchImpl = async () => fsErr(403, 'PERMISSION_DENIED')
  await assert.rejects(st.getVersioned('c', 'x'), (e) => !(e instanceof RetryableStoreError))
})

test('commitAtomic sends ONE documents:commit with per-write preconditions and masks', async () => {
  let captured
  fetchImpl = async (url, init) => { captured = { url: String(url), init }; return json(200, { writeResults: [{}, {}], commitTime: '2026-12-02T09:00:01Z' }) }
  const ok = await new FirestoreStore().commitAtomic([
    { collection: 'ts_subscriptions', id: 'u1', data: { status: 'active', plan: 'pro' }, precondition: { version: '2026-12-02T09:00:00.123456Z' } },
    { collection: 'ts_billing_events', id: 'evt_1', data: { processed: true, result: 'applied:active', ignored: 1 }, mask: ['processed', 'result'], precondition: { version: '2026-12-02T08:59:59.000001Z' } },
    { collection: 'ts_billing_events', id: 'evt_2', data: { processed: false }, precondition: { exists: false } },
  ])
  assert.equal(ok, true)
  assert.match(captured.url, /\/projects\/synthetic-project\/databases\/\(default\)\/documents:commit$/)
  assert.equal(captured.init.method, 'POST')
  const body = JSON.parse(captured.init.body)
  assert.equal(body.writes.length, 3, 'all writes in ONE commit (atomic)')
  assert.equal(body.writes[0].update.name, 'projects/synthetic-project/databases/(default)/documents/ts_subscriptions/u1')
  assert.deepEqual(body.writes[0].currentDocument, { updateTime: '2026-12-02T09:00:00.123456Z' })
  assert.equal(body.writes[0].updateMask, undefined, 'full-document write has no mask')
  assert.equal(body.writes[0].update.fields.id.stringValue, 'u1')
  assert.deepEqual(body.writes[1].updateMask, { fieldPaths: ['processed', 'result'] })
  assert.deepEqual(Object.keys(body.writes[1].update.fields).sort(), ['processed', 'result'], 'only masked fields are sent')
  assert.deepEqual(body.writes[2].currentDocument, { exists: false })
})

test('commitAtomic error mapping: precondition/contention → false; transient → retryable; others → fatal', async () => {
  const st = new FirestoreStore()
  const w = [{ collection: 'c', id: 'x', data: {}, precondition: { version: 'v' } }]
  for (const [http, status] of [[400, 'FAILED_PRECONDITION'], [409, 'ABORTED'], [409, 'ALREADY_EXISTS'], [404, 'NOT_FOUND']]) {
    fetchImpl = async () => fsErr(http, status); assert.equal(await st.commitAtomic(w), false, status)
  }
  for (const [http, status] of [[503, 'UNAVAILABLE'], [504, 'DEADLINE_EXCEEDED'], [500, 'INTERNAL'], [429, 'RESOURCE_EXHAUSTED']]) {
    fetchImpl = async () => fsErr(http, status); await assert.rejects(st.commitAtomic(w), RetryableStoreError, status)
  }
  fetchImpl = async () => fsErr(403, 'PERMISSION_DENIED'); await assert.rejects(st.commitAtomic(w), (e) => !(e instanceof RetryableStoreError))
  fetchImpl = async () => fsErr(400, 'INVALID_ARGUMENT'); await assert.rejects(st.commitAtomic(w), (e) => !(e instanceof RetryableStoreError))
  fetchImpl = async () => { throw new TypeError('fetch failed') }; await assert.rejects(st.commitAtomic(w), RetryableStoreError)
})

// ── 2. MemoryStore ────────────────────────────────────────────────
test('MemoryStore: every mutation bumps the version; commits are all-or-nothing', async () => {
  const m = new MemoryStore()
  await m.set('c', 'a', { x: 1 })
  const v1 = await m.getVersioned('c', 'a')
  await m.update('c', 'a', { y: 2 })
  const v2 = await m.getVersioned('c', 'a')
  assert.notEqual(v1.version, v2.version, 'update bumps the version')
  // second write's precondition fails → the first write must NOT be applied
  const ok = await m.commitAtomic([
    { collection: 'c', id: 'b', data: { z: 1 }, precondition: { exists: false } },
    { collection: 'c', id: 'a', data: { x: 9 }, precondition: { version: v1.version } }, // stale
  ])
  assert.equal(ok, false)
  assert.equal(await m.get('c', 'b'), null, 'no partial commit')
  assert.equal((await m.get('c', 'a')).data.x, 1)
  assert.equal(await m.commitAtomic([{ collection: 'c', id: 'a', data: { y: 3 }, mask: ['y'], precondition: { version: v2.version } }]), true)
  assert.deepEqual({ ...(await m.get('c', 'a')).data }, { x: 1, y: 3, id: 'a' }, 'masked write merges')
})

// ── 3. The REAL webhook route ─────────────────────────────────────
const T = 1_790_000_000
const sign = (raw) => createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(raw, 'utf8').digest('hex')
const payload = (event, at, over = {}) => ({ entity: 'event', event, created_at: at, payload: { subscription: { entity: { id: 'sub_syn_1', plan_id: 'plan_syn_pro_m', status: 'active', current_start: at, current_end: at + 30 * 86400, notes: { uid: 'user_syn_1' }, ...over } } } })
const req = (body, eventId, { badSig = false } = {}) => {
  const raw = JSON.stringify(body)
  return new Request('https://trustseal.example.test/api/trustseal/webhooks/razorpay', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-razorpay-signature': badSig ? sign(raw + 'x') : sign(raw), 'x-razorpay-event-id': eventId } })
}
async function seeded() {
  const s = new MemoryStore(); setStore(s)
  await createPendingSubscription(s, { uid: 'user_syn_1', interval: 'monthly', razorpaySubscriptionId: 'sub_syn_1', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, T * 1000)
  return s
}

test('route: a signed event is applied and its ledger row committed with it; replay is a duplicate', async () => {
  const s = await seeded()
  const res = await POST(req(payload('subscription.activated', T + 1), 'evt_syn_a'))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, applied: true, status: 'active' })
  const led = (await s.get(BILLING_EVENTS, 'evt_syn_a')).data
  assert.equal(led.processed, true); assert.equal(led.result, 'applied:active'); assert.equal(led.status, 'processed')
  assert.equal((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data.status, 'active')
  const again = await POST(req(payload('subscription.activated', T + 1), 'evt_syn_a'))
  assert.deepEqual(await again.json(), { ok: true, duplicate: true })
})

test('route: an invalid signature is rejected with 401 and NOTHING is written', async () => {
  const s = await seeded()
  const before = JSON.stringify((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data)
  const res = await POST(req(payload('subscription.activated', T + 1), 'evt_syn_bad', { badSig: true }))
  assert.equal(res.status, 401)
  assert.equal(await s.get(BILLING_EVENTS, 'evt_syn_bad'), null)
  assert.equal(JSON.stringify((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data), before)
})

test('route: the SAME event delivered twice concurrently is applied exactly once', async () => {
  const s = await seeded()
  const [r1, r2] = await Promise.all([POST(req(payload('subscription.activated', T + 1), 'evt_syn_dup')), POST(req(payload('subscription.activated', T + 1), 'evt_syn_dup'))])
  const bodies = [await r1.json(), await r2.json()]
  assert.equal(r1.status, 200); assert.equal(r2.status, 200)
  assert.equal(bodies.filter((b) => b.applied === true).length, 1, JSON.stringify(bodies))
  assert.equal((await s.get(BILLING_EVENTS, 'evt_syn_dup')).data.attempts, 1)
})

test('route: activated + charged delivered concurrently → both committed, newest period kept', async () => {
  const s = await seeded()
  const [a, c] = await Promise.all([POST(req(payload('subscription.activated', T + 1), 'evt_syn_act')), POST(req(payload('subscription.charged', T + 2, { current_end: T + 2 + 31 * 86400 }), 'evt_syn_chg'))])
  assert.equal(a.status, 200); assert.equal(c.status, 200)
  const d = (await s.get(SUBSCRIPTIONS, 'user_syn_1')).data
  assert.equal(d.status, 'active'); assert.equal(d.currentEnd, (T + 2 + 31 * 86400) * 1000); assert.equal(d.lastEventAt, (T + 2) * 1000)
  assert.equal((await s.get(BILLING_EVENTS, 'evt_syn_act')).data.processed, true)
  assert.equal((await s.get(BILLING_EVENTS, 'evt_syn_chg')).data.processed, true)
})

test('route: permanent write contention → 500 (Razorpay retries), ledger left UNPROCESSED, then applied on redelivery', async () => {
  const s = await seeded()
  const realCommit = s.commitAtomic.bind(s)
  s.commitAtomic = async (ws) => (ws.some((w) => w.collection === SUBSCRIPTIONS) ? false : realCommit(ws)) // every subscription commit conflicts
  const res = await POST(req(payload('subscription.activated', T + 1), 'evt_syn_busy'))
  assert.equal(res.status, 500)
  const led = (await s.get(BILLING_EVENTS, 'evt_syn_busy')).data
  assert.equal(led.processed, false, 'not acknowledged as processed')
  assert.equal((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data.status, 'created', 'nothing applied')
  s.commitAtomic = realCommit
  const retry = await POST(req(payload('subscription.activated', T + 1), 'evt_syn_busy'))
  assert.deepEqual(await retry.json(), { ok: true, applied: true, status: 'active' })
})

// ── CR-2 through the real route ───────────────────────────────────
const { beginReplacementIntent, attachReplacementSubscription } = await imp('lib/billing/writer.ts')

test('route (CR-2): an UNKNOWN subscription event is acknowledged as deferred — stored, not applied', async () => {
  const s = await seeded()
  await POST(req(payload('subscription.activated', T + 1), 'evt_syn_own'))
  // lastLedgerEventId is the CR-3 version-guard stamp (written even for no-op/deferred
  // decisions so they are validated against the latest record) — not billing state.
  const billing = (d) => JSON.stringify({ ...d, lastLedgerEventId: undefined })
  const before = billing((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data)
  const res = await POST(req(payload('subscription.charged', T + 5, { id: 'sub_syn_STRANGER' }), 'evt_syn_stranger'))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, deferred: true, decision: 'concurrent_subscription' })
  const led = (await s.get(BILLING_EVENTS, 'evt_syn_stranger')).data
  assert.equal(led.status, 'deferred'); assert.equal(led.processed, false); assert.equal(led.normalized.subscriptionId, 'sub_syn_STRANGER')
  assert.equal(billing((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data), before, 'no change to the account')
})

test('route (CR-2): the EXPECTED replacement is adopted; the old subscription is then stale', async () => {
  const s = await seeded()
  await POST(req(payload('subscription.activated', T + 1), 'evt_syn_o1'))
  await POST(req(payload('subscription.updated', T + 2, { cancel_at_cycle_end: 1 }), 'evt_syn_o2'))
  const begun = await beginReplacementIntent(s, 'user_syn_1', { operationId: 'op_syn_route', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly' }, (T + 3) * 1000)
  assert.equal(begun.ok, true)
  assert.equal(await attachReplacementSubscription(s, 'user_syn_1', 'op_syn_route', { razorpaySubscriptionId: 'sub_syn_2', shortUrl: null }, (T + 3) * 1000), 'attached')
  const adopt = await POST(req(payload('subscription.activated', T + 10, { id: 'sub_syn_2', notes: { uid: 'user_syn_1', op: 'op_syn_route' } }), 'evt_syn_n1'))
  assert.deepEqual(await adopt.json(), { ok: true, applied: true, status: 'active' })
  assert.equal((await s.get(SUBSCRIPTIONS, 'user_syn_1')).data.razorpaySubscriptionId, 'sub_syn_2')
  const stale = await POST(req(payload('subscription.cancelled', T + 30 * 86400, { current_end: T + 30 * 86400 }), 'evt_syn_o3'))
  assert.deepEqual(await stale.json(), { ok: true, applied: false, status: 'active' })
  assert.equal((await s.get(BILLING_EVENTS, 'evt_syn_o3')).data.result, 'noop:stale_subscription')
})
