// eval/store-robustness.test.mjs   (billing-safety, CodeRabbit review of 8cd2e60: M8 M9 M10 M11 O2 O3 M7)
//
// The REAL store modules (via eval/hooks.mjs): FirestoreStore with fetch MOCKED (synthetic
// project/token — no network), MemoryStore in-process, and MemoryStore in FILE mode in child
// processes (STORE_FILE is read at module load). Synthetic data only. Node ≥ 22.15.
//
// Run: node --test --import ./eval/hooks.mjs eval/store-robustness.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

delete process.env.STORE_FILE
process.env.FIREBASE_PROJECT_ID = 'synthetic-project'
process.env.FIREBASE_API_KEY = 'synthetic-api-key'
process.env.FIREBASE_ACCESS_TOKEN = 'synthetic-access-token'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const imp = (p) => import(pathToFileURL(B + p).href)
const { classifyStoreFailure, RetryableStoreError, pickMasked } = await imp('lib/store/conditional-commit.ts')
const { FirestoreStore, buildCommitWrites } = await imp('lib/store/firestore-adapter.ts')
const { MemoryStore } = await imp('lib/store/memory-store.ts')

const brokenBody = (status) => new Response(new ReadableStream({ start(c) { c.error(new TypeError('terminated')) } }), { status })

test('M11: an unrecognised status on 429/5xx falls back to retryable; explicit terminal statuses stay fatal', () => {
  const j = (status) => JSON.stringify({ error: { status } })
  assert.equal(classifyStoreFailure(503, j('UNKNOWN')), 'retryable')
  assert.equal(classifyStoreFailure(500, j('CANCELLED')), 'retryable')
  assert.equal(classifyStoreFailure(503, 'Service Unavailable'), 'retryable')
  assert.equal(classifyStoreFailure(503, j('PERMISSION_DENIED')), 'fatal')
  assert.equal(classifyStoreFailure(401, j('UNAUTHENTICATED')), 'fatal')
  assert.equal(classifyStoreFailure(400, j('INVALID_ARGUMENT')), 'fatal')
  assert.equal(classifyStoreFailure(400, j('UNKNOWN')), 'fatal')
  assert.equal(classifyStoreFailure(409, j('ABORTED')), 'conflict')
  assert.equal(classifyStoreFailure(503, j('UNAVAILABLE')), 'retryable')
})

test('M10: a body interrupted after the headers is retryable; complete-but-invalid JSON is not', async () => {
  const fsx = new FirestoreStore()
  const real = globalThis.fetch
  try {
    for (const status of [200, 503]) {
      globalThis.fetch = async () => brokenBody(status)
      await assert.rejects(fsx.getVersioned('c', 'd'), (e) => e instanceof RetryableStoreError, `getVersioned ${status}`)
    }
    globalThis.fetch = async () => brokenBody(503)
    await assert.rejects(fsx.commitAtomic([{ collection: 'c', id: 'd', data: { a: 1 }, precondition: { exists: false } }]), (e) => e instanceof RetryableStoreError)
    globalThis.fetch = async () => new Response('{"fields": {', { status: 200 })
    await assert.rejects(fsx.getVersioned('c', 'd'), (e) => !(e instanceof RetryableStoreError))
  } finally {
    globalThis.fetch = real
  }
})

test('M9: a mask field absent from the data is rejected by BOTH backends before anything is written', async () => {
  assert.throws(() => pickMasked({ a: 3 }, ['a', 'b']), /not present/)
  assert.throws(() => buildCommitWrites([{ collection: 'c', id: 'd', data: { a: 3 }, mask: ['a', 'b'], precondition: { version: 'v' } }]), /not present/)
  const ms = new MemoryStore(); await ms.set('c', 'd', { a: 1, b: 2 })
  const v = (await ms.getVersioned('c', 'd')).version
  await assert.rejects(ms.commitAtomic([{ collection: 'c', id: 'd', data: { a: 3 }, mask: ['a', 'b'], precondition: { version: v } }]), /not present/)
  const after = await ms.getVersioned('c', 'd')
  assert.deepEqual([after.data.a, after.data.b, after.version], [1, 2, v])
  // a valid mask (every field present) still merges
  assert.equal(await ms.commitAtomic([{ collection: 'c', id: 'd', data: { a: 3 }, mask: ['a'], precondition: { version: v } }]), true)
  assert.deepEqual([(await ms.get('c', 'd')).data.a, (await ms.get('c', 'd')).data.b], [3, 2])
})

test('M8: a preparation error on write 2 publishes NOTHING (write 1, versions unchanged)', async () => {
  const ms = new MemoryStore()
  await assert.rejects(ms.commitAtomic([
    { collection: 'c', id: 'w1', data: { x: 1 }, precondition: { exists: false } },
    { collection: 'c', id: 'w2', data: { y: 1 }, mask: ['bad-field'], precondition: { exists: false } },
  ]))
  assert.equal(await ms.get('c', 'w1'), null)
  assert.equal(await ms.getVersioned('c', 'w1'), null)
})

test('O2: callers never hold live references (reads and writes are copies)', async () => {
  const ms = new MemoryStore()
  const input = { a: { b: 1 } }
  await ms.set('c', 'd', input)
  input.a.b = 99 // mutate the caller's object after the write
  const v1 = (await ms.getVersioned('c', 'd')).version
  const g = await ms.get('c', 'd'); g.data.a.b = 2 // mutate a read result
  const q = await ms.query('c'); q[0].data.a.b = 3
  const v2 = await ms.getVersioned('c', 'd')
  assert.equal(v2.data.a.b, 1)
  assert.equal(v2.version, v1)
})

test('memory mode: two commits on the same version → exactly one wins (no interleaving)', async () => {
  const ms = new MemoryStore(); await ms.set('c', 'd', { n: 0 })
  const v = (await ms.getVersioned('c', 'd')).version
  const rs = await Promise.all([1, 2, 3].map((n) => ms.commitAtomic([{ collection: 'c', id: 'd', data: { n }, precondition: { version: v } }])))
  assert.equal(rs.filter(Boolean).length, 1)
})

const FIXTURE = path.join(B, 'eval/fixtures/memory-store-file-mode.mjs')
const runFileMode = (scenario, storeFile) => JSON.parse(execFileSync(process.execPath, ['--import', './eval/hooks.mjs', FIXTURE], {
  cwd: B, encoding: 'utf8', env: { ...process.env, STORE_FILE: storeFile, SCENARIO: scenario, EVAL_STORE_FILE_OPT_IN: '1' }, // CHANGED 2026-12-20: opt in (eval/hooks.mjs clears STORE_FILE otherwise)
}).trim().split('\n').pop())

test('O3: concurrent cold loads never drop a committed write (file mode, 20 runs)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-store-o3-'))
  try {
    for (let i = 0; i < 20; i++) {
      const file = path.join(dir, `s${i}.json`)
      fs.writeFileSync(file, JSON.stringify({ c: { seed: { id: 'seed', v: 0 } } }))
      const r = runFileMode('cold-load-race', file)
      assert.deepEqual(r, { committed: true, visible: true, seedLoaded: true }, `run ${i}`)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('O3 (deterministic): the store file is loaded exactly ONCE for all callers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-store-o3b-'))
  try {
    const file = path.join(dir, 's.json')
    fs.writeFileSync(file, JSON.stringify({ c: { seed: { id: 'seed', v: 0 } } }))
    assert.deepEqual(runFileMode('single-load', file), { fileReads: 1, visible: true })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('M7: a commit whose file write fails is NOT visible (never acknowledged as a duplicate later)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-store-m7-'))
  try {
    const notADir = path.join(dir, 'afile'); fs.writeFileSync(notADir, 'x')
    const r = runFileMode('persist-failure', path.join(notADir, 'store.json'))
    assert.deepEqual(r, { rejected: true, visible: false, version: null })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('PR136 #13: a commit whose file write FAILS AFTER IT BEGAN leaves the previous snapshot intact (and no temp file)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-store-pr136-13-'))
  try {
    const file = path.join(dir, 'store.json')
    fs.writeFileSync(file, JSON.stringify({ c: { seed: { id: 'seed', v: 0 } } }))
    const r = runFileMode('partial-write-failure', file)
    assert.deepEqual(r, { rejected: true, visible: false, snapshotIntact: true, reloadedSeed: 0 })
    assert.deepEqual(fs.readdirSync(dir), ['store.json'], 'no temporary file is left behind after the failure')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('PR136 #13: a successful file commit replaces the snapshot atomically (complete JSON, no temp file left)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-store-pr136-13b-'))
  try {
    const file = path.join(dir, 'store.json')
    fs.writeFileSync(file, JSON.stringify({ c: { seed: { id: 'seed', v: 0 } } }))
    assert.deepEqual(runFileMode('cold-load-race', file), { committed: true, visible: true, seedLoaded: true })
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(parsed.c.w.v, 1); assert.equal(parsed.c.seed.v, 0)
    assert.deepEqual(fs.readdirSync(dir), ['store.json'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('R2-14: a document-id `in` filter is sent as an ARRAY of references (one per id)', async () => {
  const fsx = new FirestoreStore()
  const real = globalThis.fetch
  let body = null
  globalThis.fetch = async (url, init) => { body = JSON.parse(init.body); return new Response('[]', { status: 200 }) }
  try { await fsx.query('c', { where: [{ field: '__name__', op: 'in', value: ['a', 'b'] }] }) } finally { globalThis.fetch = real }
  const v = body.structuredQuery.where.compositeFilter.filters[0].fieldFilter.value
  assert.ok(Array.isArray(v.arrayValue?.values) && v.arrayValue.values.length === 2, JSON.stringify(v))
  assert.ok(v.arrayValue.values.every((x, i) => x.referenceValue.endsWith(`/documents/c/${['a', 'b'][i]}`)))
  const ms = new MemoryStore(); await ms.set('c', 'a', { n: 1 }); await ms.set('c', 'b', { n: 2 }); await ms.set('c', 'z', { n: 3 })
  assert.deepEqual((await ms.query('c', { where: [{ field: '__name__', op: 'in', value: ['a', 'b'] }] })).map((r) => r.id).sort(), ['a', 'b'])
})
