// TrustSeal billing (PR #138 F2): STORAGE-LEVEL validation of the conditional commits against the LOCAL
// Firestore emulator. It runs only when the owner starts an emulator and sets, for this process only:
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:<port>  FIREBASE_PROJECT_ID=demo-<name>  FIREBASE_API_KEY=<any non-empty>
// (a `demo-` project id exists only in the emulator; lib/store/firestore-adapter.ts firestoreEmulatorHost
// refuses any other id, any non-localhost host, and NODE_ENV=production). Without them every test is
// SKIPPED — reported as skipped, never as passed. No Production project, credential or customer data.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href)
const FA = await imp('lib/store/firestore-adapter.ts')
const host = FA.firestoreEmulatorHost(process.env)
const skip = host ? false : 'Firestore emulator not configured (FIRESTORE_EMULATOR_HOST on localhost + FIREBASE_PROJECT_ID=demo-*): storage-level validation NOT run'

const run = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const C = `ts_emulator_check_${run}` // a fresh collection per run (emulator only)

test('guard: the emulator hook is refused for production, remote hosts and non-demo projects', () => {
  assert.equal(FA.firestoreEmulatorHost({ NODE_ENV: 'production', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_PROJECT_ID: 'demo-x' }), null)
  assert.equal(FA.firestoreEmulatorHost({ FIRESTORE_EMULATOR_HOST: 'firestore.example.com:443', FIREBASE_PROJECT_ID: 'demo-x' }), null)
  assert.equal(FA.firestoreEmulatorHost({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_PROJECT_ID: 'real-project' }), null)
  assert.equal(FA.firestoreEmulatorHost({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_PROJECT_ID: 'demo-trustseal' }), '127.0.0.1:8080')
})

test('emulator: create-if-absent is decided by the storage (second create refused)', { skip }, async () => {
  const s = new FA.FirestoreStore()
  assert.equal(await s.create(C, 'once', { n: 1 }), true)
  assert.equal(await s.create(C, 'once', { n: 2 }), false)
  assert.equal((await s.get(C, 'once')).data.n, 1)
})

test('emulator: a commit guarded by a stale updateTime is rejected and writes nothing', { skip }, async () => {
  const s = new FA.FirestoreStore()
  await s.set(C, 'stale', { n: 1 })
  const v1 = await s.getVersioned(C, 'stale')
  await s.set(C, 'stale', { n: 2 })
  const ok = await s.commitAtomic([{ collection: C, id: 'stale', data: { n: 99 }, precondition: { version: v1.version } }])
  assert.equal(ok, false)
  assert.equal((await s.get(C, 'stale')).data.n, 2)
  const absent = await s.commitAtomic([{ collection: C, id: 'stale', data: { n: 98 }, precondition: { exists: false } }])
  assert.equal(absent, false)
})

test('emulator: a two-document commit is all-or-nothing (one stale precondition → neither written)', { skip }, async () => {
  const s = new FA.FirestoreStore()
  await s.set(C, 'pair_a', { n: 1 })
  await s.set(C, 'pair_b', { n: 1 })
  const va = await s.getVersioned(C, 'pair_a')
  const vb = await s.getVersioned(C, 'pair_b')
  await s.set(C, 'pair_b', { n: 2 }) // b changes after it was read
  const ok = await s.commitAtomic([
    { collection: C, id: 'pair_a', data: { n: 10 }, precondition: { version: va.version } },
    { collection: C, id: 'pair_b', data: { n: 10 }, precondition: { version: vb.version } },
  ])
  assert.equal(ok, false)
  assert.equal((await s.get(C, 'pair_a')).data.n, 1)
  assert.equal((await s.get(C, 'pair_b')).data.n, 2)
})

test('emulator: a racing writer between read and commit forces a re-read (no lost update)', { skip }, async () => {
  const s = new FA.FirestoreStore()
  const AT = await imp('lib/billing/atomic.ts')
  await s.set(C, 'race', { n: 1 })
  // wrap commitAtomic: before the FIRST commit, another writer changes the document
  let once = true
  const racer = new FA.FirestoreStore()
  const w = Object.create(s)
  w.commitAtomic = async (ws) => { if (once) { once = false; await racer.set(C, 'race', { n: 5 }) } return s.commitAtomic(ws) }
  w.getVersioned = (c, id) => s.getVersioned(c, id)
  w.conditionalCommits = true
  const seen = []
  const r = await AT.commitWithRetry(w, [{ collection: C, id: 'race' }], ([d], attempt) => { seen.push(d.n); return { writes: [{ collection: C, id: 'race', data: { n: d.n + 10 } }], result: attempt } }, { label: 'emulator.race' })
  assert.equal(r.committed, true)
  assert.equal(r.attempts, 2)
  assert.deepEqual(seen, [1, 5])
  assert.equal((await s.get(C, 'race')).data.n, 15)
})

test('emulator: a lost commit response is retried safely (the landed write is not applied twice)', { skip }, async () => {
  const s = new FA.FirestoreStore()
  const AT = await imp('lib/billing/atomic.ts')
  const CC = await imp('lib/store/conditional-commit.ts')
  await s.set(C, 'lost', { applied: 0 })
  let first = true
  const w = Object.create(s)
  w.conditionalCommits = true
  w.getVersioned = (c, id) => s.getVersioned(c, id)
  w.commitAtomic = async (ws) => { const ok = await s.commitAtomic(ws); if (first) { first = false; throw new CC.RetryableStoreError('synthetic: response lost after the commit landed') } return ok }
  // idempotent decision: apply once (0 → 1); a re-read that sees 1 writes nothing
  const r = await AT.commitWithRetry(w, [{ collection: C, id: 'lost' }], ([d]) => (d.applied === 0 ? { writes: [{ collection: C, id: 'lost', data: { applied: 1 } }], result: 'applied' } : { writes: [], result: 'already' }), { label: 'emulator.lost' })
  assert.equal(r.result, 'already')
  assert.equal((await s.get(C, 'lost')).data.applied, 1)
})

test('emulator: concurrent writers interleave without lost updates (5 parallel increments)', { skip }, async () => {
  const AT = await imp('lib/billing/atomic.ts')
  const s0 = new FA.FirestoreStore()
  await s0.set(C, 'counter', { n: 0 })
  const one = () => AT.commitWithRetry(new FA.FirestoreStore(), [{ collection: C, id: 'counter' }], ([d]) => ({ writes: [{ collection: C, id: 'counter', data: { n: d.n + 1 } }], result: null }), { label: 'emulator.counter', maxAttempts: 10 })
  const res = await Promise.allSettled([one(), one(), one(), one(), one()])
  const committed = res.filter((x) => x.status === 'fulfilled').length
  assert.equal((await s0.get(C, 'counter')).data.n, committed)
  assert.equal(committed, 5)
})

// ── ADDED 2026-12-23 (owner-approved emulator validation): the explicit positive conditional commit and
// the REAL billing writers (webhook renewal verification, cancel flag, pending checkout) on the emulator.
// Synthetic account ids unique to this run; a synthetic verifier (no Razorpay call).
test('emulator: a commit guarded by the CURRENT updateTime succeeds and advances the version', { skip }, async () => {
  const s = new FA.FirestoreStore()
  await s.set(C, 'current', { n: 1 })
  const v1 = await s.getVersioned(C, 'current')
  assert.equal(await s.commitAtomic([{ collection: C, id: 'current', data: { n: 2 }, precondition: { version: v1.version } }]), true)
  const v2 = await s.getVersioned(C, 'current')
  assert.equal(v2.data.n, 2)
  assert.notEqual(v2.version, v1.version)
  assert.equal(await s.commitAtomic([{ collection: C, id: 'current', data: { n: 3 }, precondition: { version: v1.version } }]), false) // the old version is now stale
})

const DAY = 86_400_000, HOUR = 3_600_000
const T = 1_750_000_000_000, NOW = T + 21 * DAY
const S = (ms) => Math.floor(ms / 1000)
const SUB = `sub_syn_emu_${run}`
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m' }
const payIdFor = (end) => `pay_syn_emu_${run}_${S(end)}`
async function billing() {
  return { M: await imp('lib/billing/model.ts'), W: await imp('lib/billing/webhook.ts'), WR: await imp('lib/billing/writer.ts'), PP: await imp('lib/billing/period-payment.ts') }
}
const paying = (uid) => ({
  id: uid, accountId: uid, plan: 'pro', interval: 'monthly', status: 'active', razorpayCustomerId: null, razorpaySubscriptionId: SUB, razorpayPlanId: 'plan_syn_pro_m',
  currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY, cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_emu0', lastEventAt: T - 10 * DAY, updatedAt: T - 10 * DAY,
})
const renewal = (W, uid, id) => W.parseRazorpayEvent({
  entity: 'event', event: 'subscription.charged', created_at: S(T + 20 * DAY + HOUR),
  payload: {
    subscription: { entity: { id: SUB, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 2, current_start: S(T + 20 * DAY), current_end: S(T + 50 * DAY), cancel_at_cycle_end: false, notes: { uid } } },
    payment: { entity: { id: payIdFor(T + 50 * DAY), amount: 49900, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: `inv_syn_emu_${run}_${S(T + 50 * DAY)}` } },
  },
}, id)
/** Synthetic PeriodVerifier on the REAL decision (evaluatePeriodPayment); hold() parks the next call. */
function verifier(PP, mode) {
  let held = null
  return {
    hold() { let rel, reached; const r = new Promise((x) => { reached = x }); const p = new Promise((x) => { rel = x }); held = { p, reached }; return { reached: r, release: () => rel() } },
    verify: async (q) => {
      if (held) { const h = held; held = null; h.reached(); await h.p }
      if (mode === 'down') return { status: 'unavailable', reason: 'lookup_failed' }
      const plan = { id: q.razorpayPlanId, amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1 }
      const pid = payIdFor(q.periodEnd), iid = `inv_syn_emu_${run}_${S(q.periodEnd)}`
      const inv = { id: iid, status: 'paid', subscriptionId: q.subscriptionId, paymentId: pid, amountPaid: 49900, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd }
      const pay = { id: pid, entity: 'payment', status: 'captured', captured: true, invoiceId: iid, amount: 49900, currency: 'INR', amountRefunded: 0 }
      return PP.evaluatePeriodPayment(q, { subscriptionId: q.subscriptionId, uid: q.uid, planId: q.razorpayPlanId }, [inv], pay, T, plan)
    },
  }
}
/** The FirestoreStore, counting its storage-rejected conditional commits (precondition failures).
 *  `w.afterRead(c, id, fn)`: fn runs once right after the commit's own versioned read of that document —
 *  i.e. INSIDE the read→commit window, so the storage must reject the prepared commit. */
function counted(s) {
  const w = Object.create(s)
  w.rejected = 0
  let hook = null
  w.afterRead = (collection, id, fn) => { hook = { collection, id, fn } }
  w.getVersioned = async (c, id) => { const r = await s.getVersioned(c, id); if (hook && hook.collection === c && hook.id === id) { const h = hook; hook = null; await h.fn() } return r }
  w.commitAtomic = async (ws) => { const ok = await s.commitAtomic(ws); if (!ok) w.rejected++; return ok }
  return w
}

test('emulator: a cancellation scheduled while a renewal is being verified is kept (period verified AND cancel kept)', { skip }, async () => {
  const { M, W, WR, PP } = await billing()
  const uid = `user_syn_emu_cancel_${run}`
  const s = counted(new FA.FirestoreStore())
  await s.set(M.SUBSCRIPTIONS, uid, paying(uid))
  const v = verifier(PP, 'paid'), h = v.hold()
  const p = WR.applyAndUpsert(s, renewal(W, uid, `evt_syn_emu_c_${run}`), { env: ENV, verifyPeriodPayment: v.verify, now: NOW })
  await h.reached
  await WR.setCancelScheduled(new FA.FirestoreStore(), uid, true) // another writer, committed on the emulator meanwhile
  h.release()
  const res = await p
  const r = (await s.get(M.SUBSCRIPTIONS, uid)).data
  assert.equal(res.periodVerification?.outcome, 'verified')
  assert.equal(r.currentEnd, T + 50 * DAY)
  assert.equal(r.lastPeriodVerified?.periodEnd, T + 50 * DAY)
  assert.equal(r.cancelAtCycleEnd, true)
  // the same race INSIDE the commit window: the cancel lands between the commit's versioned read and its
  // write → the emulator rejects the prepared commit (stale updateTime), the writer re-reads and recomputes
  const uid2 = `user_syn_emu_cancel2_${run}`
  const s2 = counted(new FA.FirestoreStore())
  await s2.set(M.SUBSCRIPTIONS, uid2, paying(uid2))
  s2.afterRead(M.SUBSCRIPTIONS, uid2, () => WR.setCancelScheduled(new FA.FirestoreStore(), uid2, true))
  const res2 = await WR.applyAndUpsert(s2, renewal(W, uid2, `evt_syn_emu_c2_${run}`), { env: ENV, verifyPeriodPayment: verifier(PP, 'paid').verify, now: NOW })
  const r2 = (await s2.get(M.SUBSCRIPTIONS, uid2)).data
  assert.equal(s2.rejected, 1, 'the storage rejected exactly the commit prepared before the cancel')
  assert.equal(res2.periodVerification?.outcome, 'verified')
  assert.equal(r2.currentEnd, T + 50 * DAY)
  assert.equal(r2.cancelAtCycleEnd, true, 'the concurrent cancel survives the recomputed renewal')
})

test('emulator: no stale pending decision or pending checkout replaces a verified period', { skip }, async () => {
  const { M, W, WR, PP } = await billing()
  const uid = `user_syn_emu_stale_${run}`
  const s = counted(new FA.FirestoreStore())
  await s.set(M.SUBSCRIPTIONS, uid, paying(uid))
  // A: verification unavailable (would record a pending marker), parked after its first read
  const vA = verifier(PP, 'down'), hA = vA.hold()
  const pA = WR.applyAndUpsert(s, renewal(W, uid, `evt_syn_emu_a_${run}`), { env: ENV, verifyPeriodPayment: vA.verify, now: NOW })
  await hA.reached
  // B: the same period verified and committed meanwhile (another writer)
  const b = await WR.applyAndUpsert(new FA.FirestoreStore(), renewal(W, uid, `evt_syn_emu_b_${run}`), { env: ENV, verifyPeriodPayment: verifier(PP, 'paid').verify, now: NOW })
  assert.equal(b.periodVerification?.outcome, 'verified')
  const verified = (await s.get(M.SUBSCRIPTIONS, uid)).data
  hA.release()
  await pA
  const r = (await s.get(M.SUBSCRIPTIONS, uid)).data
  assert.equal(r.currentEnd, T + 50 * DAY, 'the verified period is kept')
  assert.equal(r.lastPeriodVerified?.paymentId, payIdFor(T + 50 * DAY))
  assert.deepEqual(r.verifiedPeriods, verified.verifiedPeriods)
  assert.notEqual(r.periodPending?.state, 'pending', 'no pending marker from the stale decision')
  assert.equal(M.deriveEntitlement(r, T + 49 * DAY).active, true)
  // the same race INSIDE the commit window: B verifies and commits between A's versioned read and A's
  // write → the emulator rejects A's pending commit; A re-reads the verified record and writes nothing over it
  const uid3 = `user_syn_emu_stale3_${run}`
  const s3 = counted(new FA.FirestoreStore())
  await s3.set(M.SUBSCRIPTIONS, uid3, paying(uid3))
  s3.afterRead(M.SUBSCRIPTIONS, uid3, () => WR.applyAndUpsert(new FA.FirestoreStore(), renewal(W, uid3, `evt_syn_emu_b3_${run}`), { env: ENV, verifyPeriodPayment: verifier(PP, 'paid').verify, now: NOW }))
  await WR.applyAndUpsert(s3, renewal(W, uid3, `evt_syn_emu_a3_${run}`), { env: ENV, verifyPeriodPayment: verifier(PP, 'down').verify, now: NOW })
  const r3 = (await s3.get(M.SUBSCRIPTIONS, uid3)).data
  assert.equal(s3.rejected, 1, 'the storage rejected the stale pending commit')
  assert.equal(r3.currentEnd, T + 50 * DAY)
  assert.equal(r3.lastPeriodVerified?.paymentId, payIdFor(T + 50 * DAY))
  assert.notEqual(r3.periodPending?.state, 'pending')
  // a pending checkout (/subscribe raced the renewal) never overwrites the entitled record
  const before = (await s.getVersioned(M.SUBSCRIPTIONS, uid)).version
  await WR.createPendingSubscription(new FA.FirestoreStore(), { uid, interval: 'monthly', razorpaySubscriptionId: `sub_syn_emu_new_${run}`, razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, NOW)
  const after = await s.getVersioned(M.SUBSCRIPTIONS, uid)
  assert.equal(after.version, before, 'nothing written')
  assert.equal(after.data.razorpaySubscriptionId, SUB)
  assert.equal(after.data.status, 'active')
})
