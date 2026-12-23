// TrustSeal Release 1 (2026-12-22) — the Firestore backend's opt-in conditional commit, REQUEST SHAPE
// and failure classification only. A synthetic project / key and a fake fetch: no network, no
// credentials, no Firestore. This does NOT prove real Firestore semantics (precondition enforcement,
// atomicity, the exact error status of a failed precondition): that needs the Firestore emulator,
// which is not available here — an outstanding release gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

for (const k of Object.keys(process.env)) if (/^(FIREBASE_|GOOGLE_|VERTEX_|GCP_)/.test(k)) delete process.env[k]
process.env.FIREBASE_PROJECT_ID = 'syn-project-atomic'
process.env.FIREBASE_API_KEY = 'syn-api-key-atomic' // synthetic; fetch is faked

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { FirestoreStore, buildCommitWrites } = await imp('lib/store/firestore-adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')
const CC = await imp('lib/store/conditional-commit.ts')
const AT = await imp('lib/billing/atomic.ts')

const DOCS = 'https://firestore.googleapis.com/v1/projects/syn-project-atomic/databases/(default)/documents'
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
function fake(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null }); return handler(String(url), init, calls.length) }
  return calls
}

test('capability: only the Firestore backend declares conditional commits; MemoryStore is unchanged', () => {
  assert.equal(CC.hasNativeAtomic(new FirestoreStore()), true)
  assert.equal(CC.hasNativeAtomic(new MemoryStore()), false)
  assert.equal(typeof new MemoryStore().getVersioned, 'undefined')
})

test('getVersioned: GET of the named document; the version is Firestore updateTime verbatim', async () => {
  const calls = fake(() => J({ name: `projects/syn-project-atomic/databases/(default)/documents/ts_subscriptions/u1`, fields: { plan: { stringValue: 'pro' }, currentEnd: { integerValue: '1750' } }, updateTime: '2026-12-22T10:00:00.123456Z' }))
  const v = await new FirestoreStore().getVersioned('ts_subscriptions', 'u1')
  assert.equal(calls[0].method, 'GET')
  assert.ok(calls[0].url.startsWith(`${DOCS}/ts_subscriptions/u1?key=`))
  assert.deepEqual(v.data, { plan: 'pro', currentEnd: 1750 })
  assert.equal(v.version, '2026-12-22T10:00:00.123456Z')
})

test('getVersioned: 404 → null; 503 / network → retryable; no updateTime → error (never a guessed version)', async () => {
  fake(() => J({ error: { status: 'NOT_FOUND' } }, 404))
  assert.equal(await new FirestoreStore().getVersioned('c', 'x'), null)
  fake(() => J({ error: { status: 'UNAVAILABLE' } }, 503))
  await assert.rejects(new FirestoreStore().getVersioned('c', 'x'), (e) => e instanceof CC.RetryableStoreError)
  fake(() => { throw new TypeError('fetch failed') })
  await assert.rejects(new FirestoreStore().getVersioned('c', 'x'), (e) => e instanceof CC.RetryableStoreError)
  fake(() => J({ fields: {} }))
  await assert.rejects(new FirestoreStore().getVersioned('c', 'x'), /no updateTime/)
})

test('commitAtomic: ONE documents:commit with a currentDocument precondition per write (updateTime / exists:false)', async () => {
  const calls = fake(() => J({ writeResults: [{}, {}], commitTime: '2026-12-22T10:00:01Z' }))
  const ok = await new FirestoreStore().commitAtomic([
    { collection: 'ts_subscriptions', id: 'u1', data: { plan: 'pro', currentEnd: 1750 }, precondition: { version: '2026-12-22T10:00:00.123456Z' } },
    { collection: 'ts_billing_operator_ops', id: 'op_x', data: { state: 'completed' }, precondition: { exists: false } },
  ])
  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'POST')
  assert.ok(calls[0].url.startsWith(`${DOCS}:commit?key=`))
  const [w1, w2] = calls[0].body.writes
  assert.equal(w1.update.name, 'projects/syn-project-atomic/databases/(default)/documents/ts_subscriptions/u1')
  assert.deepEqual(w1.currentDocument, { updateTime: '2026-12-22T10:00:00.123456Z' })
  assert.deepEqual(w1.update.fields.id, { stringValue: 'u1' })
  assert.deepEqual(w1.update.fields.currentEnd, { integerValue: '1750' })
  assert.equal('updateMask' in w1, false) // whole-document replace (the decision covers the whole record)
  assert.deepEqual(w2.currentDocument, { exists: false })
  assert.deepEqual(buildCommitWrites([{ collection: 'c', id: 'd', data: {}, precondition: { exists: false } }])[0].currentDocument, { exists: false })
})

test('commitAtomic: failed precondition / contention → false (nothing written); transient → retryable; terminal → error', async () => {
  for (const [status, body] of [[400, { error: { status: 'FAILED_PRECONDITION' } }], [409, { error: { status: 'ABORTED' } }], [409, { error: { status: 'ALREADY_EXISTS' } }], [404, { error: { status: 'NOT_FOUND' } }]]) {
    fake(() => J(body, status))
    assert.equal(await new FirestoreStore().commitAtomic([{ collection: 'c', id: 'd', data: {}, precondition: { version: 'v' } }]), false, `${status} ${body.error.status}`)
  }
  for (const [status, body] of [[503, { error: { status: 'UNAVAILABLE' } }], [504, {}], [429, { error: { status: 'RESOURCE_EXHAUSTED' } }]]) {
    fake(() => J(body, status))
    await assert.rejects(new FirestoreStore().commitAtomic([{ collection: 'c', id: 'd', data: {}, precondition: { version: 'v' } }]), (e) => e instanceof CC.RetryableStoreError)
  }
  fake(() => J({ error: { status: 'PERMISSION_DENIED', message: 'secret-looking detail' } }, 403))
  await assert.rejects(new FirestoreStore().commitAtomic([{ collection: 'c', id: 'd', data: {}, precondition: { version: 'v' } }]), (e) => !(e instanceof CC.RetryableStoreError) && /403/.test(e.message) && !/secret-looking/.test(e.message))
})

test('commitWithRetry over the Firestore backend: a failed precondition re-reads (new updateTime) and recomputes', async () => {
  let version = 1, n = 0
  const calls = fake((url, init) => {
    if ((init.method ?? 'GET') === 'GET') return J({ fields: { n: { integerValue: String(version) } }, updateTime: `t${version}` })
    n++
    if (n === 1) { version = 2; return J({ error: { status: 'FAILED_PRECONDITION' } }, 400) } // a racing writer moved it
    return J({ writeResults: [{}] })
  })
  const seen = []
  const r = await AT.commitWithRetry(new FirestoreStore(), [{ collection: 'c', id: 'd' }], ([d]) => { seen.push(d.n); return { writes: [{ collection: 'c', id: 'd', data: { n: d.n + 1 } }], result: d.n } }, { label: 'eval' })
  assert.equal(r.committed, true); assert.equal(r.native, true); assert.equal(r.attempts, 2)
  assert.deepEqual(seen, [1, 2])
  const commits = calls.filter((c) => c.method === 'POST')
  assert.deepEqual(commits.map((c) => c.body.writes[0].currentDocument.updateTime), ['t1', 't2'])
})

test('classifyStoreFailure table (documented as unvalidated against real Firestore)', () => {
  assert.equal(CC.classifyStoreFailure(400, JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } })), 'conflict')
  assert.equal(CC.classifyStoreFailure(500, JSON.stringify({ error: { status: 'INTERNAL' } })), 'retryable')
  assert.equal(CC.classifyStoreFailure(502, 'not json'), 'retryable')
  assert.equal(CC.classifyStoreFailure(401, JSON.stringify({ error: { status: 'UNAUTHENTICATED' } })), 'fatal')
})
