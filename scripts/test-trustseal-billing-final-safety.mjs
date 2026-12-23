// scripts/test-trustseal-billing-final-safety.mjs  (TrustSeal Release 1 — final completion, 2026-12-22)
// Deterministic tests of the Release 1 hardening: one conditional commit for every subscription writer
// (CAS), retry recovery, the bound / leased / audited operator recheck, mode-keyed immutable plan facts,
// late refunds, and the existing protections. Synthetic data only; no network (fetch throws); no store
// credentials. Interleavings are forced with gated verifiers (a provider call is held until released).
//
// What this CANNOT prove: the real Firestore conditional-write behaviour. Here the native path runs on
// a fake store implementing the same contract (version preconditions, all-or-nothing). Real Firestore
// (emulator) validation is an outstanding release gate.
//
// Numbered cases follow the completion brief (1–42); extra cases are labelled X*.
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

globalThis.fetch = async () => { throw new Error('network disabled in test') }
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic_final' // synthetic TEST-mode prefix; never sent anywhere

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href)
const PP = await imp('lib/billing/period-payment.ts')
const PF = await imp('lib/billing/plan-facts.ts')
const W = await imp('lib/billing/webhook.ts')
const WR = await imp('lib/billing/writer.ts')
const RC = await imp('lib/billing/reconcile.ts')
const RF = await imp('lib/billing/refunds.ts')
const AT = await imp('lib/billing/atomic.ts')
const CC = await imp('lib/store/conditional-commit.ts')
const M = await imp('lib/billing/model.ts')
const PAUSE = await imp('lib/billing/pause.ts')

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))
const tick = () => new Promise((r) => setTimeout(r, 0))

const DAY = 86_400_000, HOUR = 3_600_000, MIN = 60_000
const T = 1_750_000_000_000
const NOW = T + 21 * DAY
const S = (ms) => Math.floor(ms / 1000)
const UID = 'user_syn_fs', SUB = 'sub_syn_fs'
const ENV = { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_syn_pro_m', RAZORPAY_PLAN_PRO_YEARLY: 'plan_syn_pro_y', RAZORPAY_PLAN_BUSINESS_MONTHLY: 'plan_syn_bus_m', RAZORPAY_PLAN_BUSINESS_YEARLY: 'plan_syn_bus_y' }
const PRICE = { plan_syn_pro_m: 49900, plan_syn_pro_y: 499000, plan_syn_bus_m: 199900, plan_syn_bus_y: 1999000 }
const WEEK = PP.PERIOD_RECHECK_INTERVAL_MS, MAX = PP.PERIOD_MAX_ATTEMPTS

// ── stores ───────────────────────────────────────────────────────────────────────────────────────
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o)
/** A fake DocumentStore. native: also the opt-in conditional-commit contract (versions bump on EVERY write). */
function store(rec, { native = false } = {}) {
  const m = new Map(), ver = new Map(), k = (c, id) => `${c}/${id}`, writes = []
  let seq = 0
  const put = (c, id, d) => { m.set(k(c, id), clone(d)); ver.set(k(c, id), String(++seq)) }
  const s = {
    name: native ? 'fake-native' : 'fake', writes, faults: [],
    _get: (c, id) => clone(m.get(k(c, id))), _set: (c, id, d) => put(c, id, d), _all: (c) => [...m.entries()].filter(([x]) => x.startsWith(c + '/')).map(([x, data]) => ({ id: x.slice(c.length + 1), data: clone(data) })),
    _fault(op, c) { const i = s.faults.findIndex((f) => f.op === op && (!f.c || f.c === c)); if (i >= 0) { const f = s.faults.splice(i, 1)[0]; throw f.err ?? new Error(`synthetic crash in ${op}`) } },
    async get(c, id) { s._fault('get', c); return m.has(k(c, id)) ? { id, data: clone(m.get(k(c, id))) } : null },
    async set(c, id, d) { s._fault('set', c); writes.push(['set', c, id]); put(c, id, d); return id },
    async create(c, id, d) { s._fault('create', c); writes.push(['create', c, id]); if (m.has(k(c, id))) return false; put(c, id, d); return true },
    async update(c, id, p) { writes.push(['update', c, id]); put(c, id, { ...(m.get(k(c, id)) || {}), ...clone(p) }) },
    async delete(c, id) { writes.push(['delete', c, id]); m.delete(k(c, id)); ver.delete(k(c, id)) },
    async query(c, o = {}) {
      s._fault('query', c)
      let rows = s._all(c)
      // ADDED 2026-12-23 (PR #138 N2/N5): the fake query honours the comparison operator and orderBy (the sweeps'
      // keyset cursor: id > cursor, ordered by id) like Firestore; equality filters behave exactly as before
      const opts = o
      const __v = (r, f) => getPath(r.data, f)
      const __ok = (a, op, b) => op === '>' ? a != null && a > b : op === '>=' ? a != null && a >= b : op === '<' ? a != null && a < b : op === '<=' ? a != null && a <= b : op === '!=' ? a !== b : a === b
      for (const f of opts.where || []) rows = rows.filter((r) => __ok(__v(r, f.field), f.op, f.value))
      if (o.orderBy) { const fld = o.orderBy.field, d = o.orderBy.dir === 'desc' ? -1 : 1; rows = rows.filter((r) => __v(r, fld) != null).sort((a, b) => (__v(a, fld) < __v(b, fld) ? -d : __v(a, fld) > __v(b, fld) ? d : 0)) }
      return o.limit ? rows.slice(0, o.limit) : rows
    },
    async increment(c, id, f, by) { const cur = m.get(k(c, id)) || {}; const n = (cur[f] ?? 0) + by; put(c, id, { ...cur, [f]: n }); return n },
  }
  if (native) {
    s.conditionalCommits = true
    s.interfere = null // called inside commitAtomic BEFORE the precondition check (simulates a racing writer)
    s.commits = 0
    s.getVersioned = async (c, id) => m.has(k(c, id)) ? { id, data: clone(m.get(k(c, id))), version: ver.get(k(c, id)) } : null
    s.commitAtomic = async (ws) => {
      s.commits++
      s._fault('commit', ws[0]?.collection)
      if (s.interfere) await s.interfere(ws)
      for (const w of ws) {
        const has = m.has(k(w.collection, w.id))
        if ('exists' in w.precondition ? has : (!has || ver.get(k(w.collection, w.id)) !== w.precondition.version)) return false
      }
      for (const w of ws) { writes.push(['commit', w.collection, w.id]); put(w.collection, w.id, { ...w.data, id: w.id }) }
      return true
    }
  }
  if (rec) put(M.SUBSCRIPTIONS, rec.id, rec)
  return s
}
const recOf = (s, uid = UID) => s._get(M.SUBSCRIPTIONS, uid)

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
const paying = (plan, planId, over = {}) => ({
  id: UID, accountId: UID, plan, interval: 'monthly', status: 'active', razorpayCustomerId: null,
  razorpaySubscriptionId: SUB, razorpayPlanId: planId, currentStart: T - 10 * DAY, currentEnd: T + 20 * DAY,
  cancelAtCycleEnd: false, scheduledChange: null, lastEventId: 'evt_syn_fs0', lastEventAt: T - 10 * DAY, updatedAt: T - 10 * DAY, ...over,
})
const pro = (over = {}) => paying('pro', 'plan_syn_pro_m', over)
const biz = (over = {}) => paying('business', 'plan_syn_bus_m', over)
const snapOf = (over = {}) => ({ subscriptionId: SUB, status: 'active', uid: UID, planId: 'plan_syn_pro_m', currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, cancelAtCycleEnd: false, operationId: null, paidCount: 2, ...over })
const evt = (id, { planId = 'plan_syn_pro_m', at = T + 20 * DAY + HOUR, start = T + 20 * DAY, end = T + 50 * DAY, uid = UID } = {}) => W.parseRazorpayEvent({
  entity: 'event', event: 'subscription.charged', created_at: S(at),
  payload: {
    subscription: { entity: { id: SUB, plan_id: planId, status: 'active', paid_count: 2, current_start: S(start), current_end: S(end), cancel_at_cycle_end: false, notes: { uid } } },
    payment: { entity: { id: payIdFor(end), amount: PRICE[planId] ?? 49900, currency: 'INR', status: 'captured' } }, invoice: { entity: { id: 'inv_syn_' + S(end) } },
  },
}, id)
function payIdFor(end) { return 'pay_syn_' + S(end) } // one payment (and invoice) per claimed period

/** A controllable PeriodVerifier on the REAL decision. mode 'down' | 'paid'. hold() parks the next call until released. */
function verifier(mode = 'down') {
  const calls = []
  let held = null
  const v = {
    mode, calls,
    hold() { let rel, reached; const r = new Promise((x) => { reached = x }); const p = new Promise((x) => { rel = x }); held = { p, reached }; return { reached: r, release: () => rel() } },
    verify: async (q) => {
      calls.push(clone(q))
      if (held) { const h = held; held = null; h.reached(); await h.p }
      if (v.mode === 'down') return { status: 'unavailable', reason: 'lookup_failed' }
      const plan = PRICE[q.razorpayPlanId] != null ? { id: q.razorpayPlanId, amount: PRICE[q.razorpayPlanId], currency: 'INR', period: 'monthly', intervalCount: 1 } : undefined
      const amt = plan?.amount ?? q.expectedAmountPaise
      const pid = payIdFor(q.periodEnd), iid = 'inv_syn_' + S(q.periodEnd)
      const inv = { id: iid, status: 'paid', subscriptionId: q.subscriptionId, paymentId: pid, amountPaid: amt, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd }
      const refunded = v.mode === 'refunded'
      const pay = { id: pid, entity: 'payment', status: refunded ? 'refunded' : 'captured', captured: true, invoiceId: iid, amount: amt, currency: 'INR', amountRefunded: refunded ? amt : 0 }
      return PP.evaluatePeriodPayment(q, { subscriptionId: q.subscriptionId, uid: q.uid, planId: q.razorpayPlanId }, [inv], pay, T, plan)
    },
  }
  return v
}
const reconcile = (s, v, now, snap = snapOf(), uid = UID) => RC.reconcileAccount(s, async () => clone(snap), uid, now, { env: ENV, verifyPeriodPayment: v?.verify })
const recheck = (s, v, now, req = {}, snap = snapOf()) => RC.recheckPeriodPayment(s, async () => clone(snap), { uid: UID, operator: 'fb-opsAA', reason: 'customer reports the renewal was paid', operationId: 'op_syn_fs_' + now, ...req }, { env: ENV, verifyPeriodPayment: v?.verify, now })
const webhook = (s, e, v, now = NOW) => WR.applyAndUpsert(s, e, { env: ENV, verifyPeriodPayment: v?.verify, now })
async function exhaust(s, v, uid = UID) {
  let t = NOW
  for (let i = 0; i < MAX; i++) { await reconcile(s, v, t, snapOf({ uid }), uid); t += DAY }
  return t - DAY
}
const extendedTo = (s, end) => recOf(s).currentEnd === end && recOf(s).lastPeriodVerified?.periodEnd === end && !recOf(s).periodPending

// ══ CONCURRENCY (1–8) ════════════════════════════════════════════════════════════════════════════
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  // 1. operator verification beats a slower reconcile
  {
    const s = store(pro(), { native }), vd = verifier('down')
    const last = await exhaust(s, vd)
    const slow = verifier('down'), h = slow.hold()
    const pr = reconcile(s, slow, last + WEEK) // weekly recheck due: its provider call is parked
    await h.reached
    const op = await recheck(s, verifier('paid'), last + WEEK + MIN, { operationId: 'op_syn_fs_case1' + native })
    h.release()
    const ro = await pr
    ok(`1 ${tag}: operator verifies while a reconcile's check is in flight → verified, extended`, op.status === 'rechecked' && op.outcome === 'verified')
    ok(`1 ${tag}: the slower reconcile re-reads the verified record and writes nothing (no stale pending overwrite)`, extendedTo(s, T + 50 * DAY) && ro.changed === false)
    ok(`1 ${tag}: the operator's outcome audit and the record agree (verified)`, s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_fs_case1' + native, 'result'))?.meta.outcome === 'verified')
  }
  // 2. reconcile commits first; the operator recomputes from the fresh record
  {
    const s = store(pro(), { native }), vd = verifier('down')
    const last = await exhaust(s, vd)
    const vop = verifier('down'), h = vop.hold()
    const pr = recheck(s, vop, last + WEEK, { operationId: 'op_syn_fs_case2' + native })
    await h.reached
    await reconcile(s, verifier('paid'), last + WEEK + MIN) // the weekly recheck is due: it verifies
    h.release()
    const op = await pr
    ok(`2 ${tag}: reconcile verified first; the operator's later (unverified) result never overwrites it`, extendedTo(s, T + 50 * DAY))
    ok(`2 ${tag}: the operator operation completes as already_verified (recomputed, not re-checked)`, op.status === 'rechecked' && op.outcome === 'already_verified' && vop.calls.length === 1)
  }
  // 3. two simultaneous reconciles
  {
    const s = store(pro(), { native })
    await reconcile(s, verifier('down'), NOW)
    const a = verifier('down'), b = verifier('down'), ha = a.hold(), hb = b.hold()
    const pa = reconcile(s, a, NOW + DAY), pb = reconcile(s, b, NOW + DAY)
    await ha.reached; await hb.reached
    ha.release(); await pa; hb.release(); await pb
    ok(`3 ${tag}: two concurrent unverified reconciles → both checks counted (no lost update: 1 + 2 = 3)`, recOf(s).periodPending.attempts === 3 && a.calls.length + b.calls.length === 2)
    for (const order of ['paidFirst', 'downFirst']) {
      const s2 = store(pro(), { native })
      const p = verifier('paid'), d = verifier('down'), hp = p.hold(), hd = d.hold()
      const pp = reconcile(s2, p, NOW), pd = reconcile(s2, d, NOW)
      await hp.reached; await hd.reached
      if (order === 'paidFirst') { hp.release(); await pp; hd.release(); await pd } else { hd.release(); await pd; hp.release(); await pp }
      ok(`3 ${tag}: verified + unverified reconcile at once (${order}) → verified wins in either order`, extendedTo(s2, T + 50 * DAY))
    }
  }
  // 4. duplicate webhook delivered twice + operator recheck, all at once
  {
    // one unverified attempt so far (a webhook past the 24-attempt budget does not call the provider)
    const s = store(pro(), { native }), vd = verifier('down')
    await reconcile(s, vd, NOW)
    const last = NOW
    const v1 = verifier('paid'), v2 = verifier('paid'), v3 = verifier('paid')
    const h1 = v1.hold(), h2 = v2.hold(), h3 = v3.hold()
    const e = evt('evt_syn_fs_dup')
    const p1 = webhook(s, e, v1, last + DAY), p2 = webhook(s, e, v2, last + DAY), p3 = recheck(s, v3, last + DAY, { operationId: 'op_syn_fs_case4' + native })
    await h1.reached; await h2.reached; await h3.reached
    h2.release(); await p2; h3.release(); await p3; h1.release(); await p1
    const r = recOf(s)
    ok(`4 ${tag}: duplicate webhook + operator → one verified period, never extended twice`, extendedTo(s, T + 50 * DAY) && r.verifiedPeriods.length === 1 && r.verifiedPeriods[0].periodEnd === T + 50 * DAY)
  }
  // 5. cancellation during renewal verification (reconcile and webhook)
  {
    const s = store(pro(), { native })
    const v = verifier('paid'), h = v.hold()
    const pr = reconcile(s, v, NOW)
    await h.reached
    await WR.setCancelScheduled(s, UID, true)
    h.release(); await pr
    ok(`5 ${tag}: cancel scheduled while the reconcile verified → period verified AND cancel kept`, extendedTo(s, T + 50 * DAY) && recOf(s).cancelAtCycleEnd === true)
    const s2 = store(pro(), { native })
    const v2 = verifier('paid'), h2 = v2.hold()
    const pw = webhook(s2, evt('evt_syn_fs_c5'), v2)
    await h2.reached
    await WR.setCancelScheduled(s2, UID, true)
    h2.release(); await pw
    ok(`5 ${tag}: cancel scheduled while the webhook verified → period verified AND cancel kept`, extendedTo(s2, T + 50 * DAY) && recOf(s2).cancelAtCycleEnd === true)
    const s3 = store(pro(), { native })
    const v3 = verifier('down'), h3 = v3.hold()
    const p3 = reconcile(s3, v3, NOW) // the snapshot (cancel=false) was read BEFORE the cancel below
    await h3.reached
    await WR.setCancelScheduled(s3, UID, true)
    h3.release(); await p3
    ok(`5 ${tag}: a stale snapshot never clears a cancel recorded meanwhile (unverified claim: period kept, marker)`, recOf(s3).cancelAtCycleEnd === true && recOf(s3).currentEnd === T + 20 * DAY && recOf(s3).periodPending?.state === 'pending')
  }
  // 7. resume after an expired lease (crash after the claim; same operationId takes it over)
  {
    const s = store(pro(), { native }), vd = verifier('down')
    const last = await exhaust(s, vd)
    const p0 = recOf(s).periodPending
    s._set(M.OPERATOR_OPS, 'op_op_syn_fs_case7', { id: 'op_op_syn_fs_case7', kind: 'period_recheck', operationId: 'op_syn_fs_case7', uid: UID, subscriptionId: SUB, periodEnd: p0.periodEnd, operator: 'fb-opsAA', state: 'requested', claimToken: 'crashed', leaseUntil: last + DAY, takeovers: 0, createdAt: last + DAY - 2 * MIN, updatedAt: last + DAY - 2 * MIN, completedAt: null, outcome: null, refusal: null, attemptsAfter: null, pendingReason: null, nextRecheckAt: null })
    const v = verifier('paid')
    const early = await recheck(s, v, last + DAY - MIN, { operationId: 'op_syn_fs_case7' })
    ok(`7 ${tag}: before the lease expires the same id is in progress (duplicate, no provider call)`, early.status === 'duplicate' && early.previous?.state === 'requested' && v.calls.length === 0)
    const late = await recheck(s, v, last + DAY + MIN, { operationId: 'op_syn_fs_case7' })
    const op = s._get(M.OPERATOR_OPS, 'op_op_syn_fs_case7')
    ok(`7 ${tag}: after the lease expired the same id takes the operation over and completes it`, late.status === 'rechecked' && late.outcome === 'verified' && op.state === 'completed' && op.takeovers === 1 && extendedTo(s, T + 50 * DAY))
  }
  // 8. a verified entitlement is never lost to a stale pending decision
  {
    const s = store(pro(), { native })
    const slow = verifier('down'), h = slow.hold()
    const pr = reconcile(s, slow, NOW)
    await h.reached
    await webhook(s, evt('evt_syn_fs_c8'), verifier('paid'))
    h.release(); await pr
    ok(`8 ${tag}: a webhook verified while an unverified reconcile was in flight → verified kept, no marker`, extendedTo(s, T + 50 * DAY) && M.deriveEntitlement(recOf(s), T + 49 * DAY).plan === 'pro')
  }
}
// 6. a stale-version write is rejected (native) + bounded contention + production fail-closed
{
  const s = store({ id: 'doc1', n: 1 }, { native: true })
  const v1 = await s.getVersioned(M.SUBSCRIPTIONS, 'doc1')
  await s.set(M.SUBSCRIPTIONS, 'doc1', { id: 'doc1', n: 2 })
  const stale = await s.commitAtomic([{ collection: M.SUBSCRIPTIONS, id: 'doc1', data: { n: 99 }, precondition: { version: v1.version } }])
  ok('6: a commit guarded by a stale version is rejected and writes nothing', stale === false && s._get(M.SUBSCRIPTIONS, 'doc1').n === 2)
  let once = true
  s.interfere = async () => { if (once) { once = false; await s.set(M.SUBSCRIPTIONS, 'doc1', { id: 'doc1', n: 3 }) } }
  const seen = []
  const r = await AT.commitWithRetry(s, [{ collection: M.SUBSCRIPTIONS, id: 'doc1' }], ([d], attempt) => { seen.push(d.n); return { writes: [{ collection: M.SUBSCRIPTIONS, id: 'doc1', data: { n: d.n + 10 } }], result: attempt } }, { label: 't6' })
  ok('6: on conflict the decision is recomputed from the fresh document (no lost update)', r.committed && r.attempts === 2 && seen.join() === '2,3' && s._get(M.SUBSCRIPTIONS, 'doc1').n === 13 && r.native === true)
  s.interfere = async () => { await s.set(M.SUBSCRIPTIONS, 'doc1', { id: 'doc1', n: Math.random() }) }
  let err = null
  try { await AT.commitWithRetry(s, [{ collection: M.SUBSCRIPTIONS, id: 'doc1' }], () => ({ writes: [{ collection: M.SUBSCRIPTIONS, id: 'doc1', data: { n: -1 } }], result: 0 }), { label: 't6b' }) } catch (e) { err = e }
  ok('6: constant conflict → bounded attempts, then CommitContentionError (retryable), nothing written by the caller', err instanceof AT.CommitContentionError && err.attempts === AT.COMMIT_MAX_ATTEMPTS && err.retryable === true && s._get(M.SUBSCRIPTIONS, 'doc1').n !== -1)
  const sr = store(pro(), { native: true })
  sr.interfere = async () => { const d = sr._get(M.SUBSCRIPTIONS, UID); await sr.set(M.SUBSCRIPTIONS, UID, { ...d, updatedAt: (d.updatedAt ?? 0) + 1 }) }
  const ro = await reconcile(sr, verifier('paid'), NOW)
  ok('6: reconcile under constant contention → skipped commit_conflict (fail safe: earned period unchanged)', ro.skipped === 'commit_conflict' && recOf(sr).currentEnd === T + 20 * DAY)
  let werr = null
  try { await webhook(sr, evt('evt_syn_fs_c6'), verifier('paid')) } catch (e) { werr = e }
  ok('6: webhook under constant contention → throws retryable (the route answers 5xx; Razorpay retries)', werr instanceof AT.CommitContentionError && recOf(sr).currentEnd === T + 20 * DAY)
  // provider verification is never repeated across commit retries
  const sv = store(pro(), { native: true })
  let n = 0
  sv.interfere = async () => { if (n++ < 2) { const d = sv._get(M.SUBSCRIPTIONS, UID); await sv.set(M.SUBSCRIPTIONS, UID, { ...d, updatedAt: (d.updatedAt ?? 0) + 1 }) } }
  const vv = verifier('paid')
  await reconcile(sv, vv, NOW)
  ok('6: conflicts are retried by re-reading and recomputing WITHOUT a second Razorpay call', vv.calls.length === 1 && extendedTo(sv, T + 50 * DAY) && sv.commits === 3)
  // production without the atomic mechanism fails closed
  const prev = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let perr = null
  try { await webhook(store(pro()), evt('evt_syn_fs_prod'), verifier('paid')) } catch (e) { perr = e }
  let perr2 = null
  try { await WR.setCancelScheduled(store(pro()), UID, true) } catch (e) { perr2 = e }
  if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev
  ok('6: in production a store without conditional commits is refused (AtomicStoreRequiredError), nothing written', perr instanceof CC.AtomicStoreRequiredError && perr2 instanceof CC.AtomicStoreRequiredError)
  const stub = { ...store(pro()), getVersioned: async () => { throw new Error('stub') }, commitAtomic: async () => { throw new Error('stub') } }
  ok('6: a store that merely has getVersioned / commitAtomic names (no conditionalCommits declaration) is NOT treated as atomic', CC.hasNativeAtomic(stub) === false && CC.hasNativeAtomic(store(null, { native: true })) === true)
  ok('6: the local (in-process) emulation is never permitted in production', AT.localAtomicAllowed({ NODE_ENV: 'production' }) === false && AT.localAtomicAllowed({ NODE_ENV: 'development' }) === true)
}

// ══ RETRY (9–16) ═════════════════════════════════════════════════════════════════════════════════
{
  const s = store(pro()), v = verifier('down')
  const last = await exhaust(s, v)
  const p = recOf(s).periodPending
  ok('9: the initial budget is 24 attempts → exhausted, earned period kept, next recheck in 7 days', p.attempts === MAX && v.calls.length === MAX && p.exhaustedAt === last && p.nextRecheckAt === last + WEEK && recOf(s).currentEnd === T + 20 * DAY)
  await reconcile(s, v, last + DAY)
  ok('9: past the budget a daily run makes no provider call', v.calls.length === MAX)
  await reconcile(s, v, last + WEEK - 1)
  ok('10: before 7 days → no recheck', v.calls.length === MAX)
  await reconcile(s, v, last + WEEK)
  const p2 = recOf(s).periodPending
  ok('10: at 7 days → exactly one recheck via the same verification; the next is due 7 days later', v.calls.length === MAX + 1 && p2.attempts === MAX + 1 && p2.nextRecheckAt === last + 2 * WEEK)
  ok('11: attempt history is never reset (first attempt, exhaustion time kept)', p2.firstAt === p.firstAt && p2.exhaustedAt === p.exhaustedAt)
  ok('11: exhaustion never grants, extends or makes a permanent mismatch', p2.state === 'pending' && recOf(s).currentEnd === T + 20 * DAY && M.deriveEntitlement(recOf(s), T + 23 * DAY + 1).plan === 'free')
  // 12. operator retry idempotency
  const a = await recheck(s, v, last + WEEK + HOUR, { operationId: 'op_syn_fs_c12' })
  const b = await recheck(s, v, last + WEEK + 2 * HOUR, { operationId: 'op_syn_fs_c12' })
  ok('12: the same operationId twice → one recheck; the second is a duplicate reporting the first outcome', a.status === 'rechecked' && b.status === 'duplicate' && b.previous?.outcome === a.outcome && v.calls.length === MAX + 2)
  // X: per-claim cooldown
  const c = await recheck(s, v, last + WEEK + HOUR + 5 * MIN, { operationId: 'op_syn_fs_cool' })
  ok('X12a: a second operator recheck of the same claim within the cooldown → refused cooldown, no provider call', c.status === 'refused' && c.refusal === 'cooldown' && v.calls.length === MAX + 2)
  ok('X12a: the refusal is audited (create-only result entry)', s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_fs_cool', 'result'))?.meta.refusal === 'cooldown')
}
// 13. operationId reused for another account / claim
{
  const s = store(pro()), v = verifier('down')
  await exhaust(s, v)
  const p = recOf(s).periodPending
  s._set(M.SUBSCRIPTIONS, 'user_syn_other', { ...pro({ periodPending: clone(p) }), id: 'user_syn_other', accountId: 'user_syn_other' })
  const first = await recheck(s, v, NOW + 30 * DAY, { operationId: 'op_syn_fs_shared' })
  const calls = v.calls.length
  const other = await RC.recheckPeriodPayment(s, async () => snapOf({ uid: 'user_syn_other' }), { uid: 'user_syn_other', operator: 'fb-opsAA', reason: 'reusing an id', operationId: 'op_syn_fs_shared' }, { env: ENV, verifyPeriodPayment: v.verify, now: NOW + 30 * DAY + HOUR })
  ok('13: an operationId used for account A and re-sent for account B → refused operation_id_conflict (never "duplicate"), no provider call', first.status === 'rechecked' && other.status === 'refused' && other.refusal === 'operation_id_conflict' && v.calls.length === calls)
  ok('13: the conflicting reuse is audited; account B is untouched', s._all(M.AUDIT_LOG).some((a) => a.data.action === 'billing.period_recheck_refused' && a.data.meta.refusal === 'operation_id_conflict') && JSON.stringify(recOf(s, 'user_syn_other').periodPending) === JSON.stringify(p))
  // X: one in-flight operation per account
  const live = { id: 'op_op_syn_fs_live', kind: 'period_recheck', operationId: 'op_syn_fs_live', uid: UID, subscriptionId: SUB, periodEnd: p.periodEnd, operator: 'fb-opsBB', state: 'requested', claimToken: 'x', leaseUntil: NOW + 40 * DAY, takeovers: 0, createdAt: NOW, updatedAt: NOW, completedAt: null, outcome: null, refusal: null, attemptsAfter: null, pendingReason: null, nextRecheckAt: null }
  s._set(M.OPERATOR_OPS, live.id, live)
  const busy = await recheck(s, v, NOW + 31 * DAY, { operationId: 'op_syn_fs_busy' })
  ok('X13a: another operation in flight for the account → refused operation_in_progress, no provider call', busy.refusal === 'operation_in_progress' && v.calls.length === calls)
}
// X: per-operator hourly rate limit (durable counter)
{
  const s = store(), v = verifier('down')
  const base = pro()
  const uids = Array.from({ length: RC.OPERATOR_HOURLY_LIMIT + 1 }, (_, i) => `user_syn_rl${i}`)
  const marker = { kind: 'renewal', subscriptionId: SUB, state: 'pending', reason: 'lookup_failed', tier: 'pro', interval: 'monthly', planId: 'plan_syn_pro_m', periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, eventId: null, invoiceId: null, paymentId: null, attempts: MAX, firstAt: NOW, lastAt: NOW, exhaustedAt: NOW, nextRecheckAt: NOW + WEEK }
  for (const u of uids) s._set(M.SUBSCRIPTIONS, u, { ...base, id: u, accountId: u, periodPending: marker })
  const out = []
  for (const u of uids) out.push(await RC.recheckPeriodPayment(s, async () => snapOf({ uid: u }), { uid: u, operator: 'fb-opsRL', reason: 'bulk retry', operationId: 'op_syn_fs_rl_' + u }, { env: ENV, verifyPeriodPayment: v.verify, now: NOW + DAY }))
  ok('X13b: an operator is limited per hour (durable counter): the request over the limit is refused rate_limited without a provider call', out.slice(0, -1).every((r) => r.status === 'rechecked') && out.at(-1).refusal === 'rate_limited' && v.calls.length === RC.OPERATOR_HOURLY_LIMIT)
}
// 14. crash after the request audit (before any provider call); 15. crash after verify, before commit; 16. recovery
{
  const s = store(pro(), { native: true }), vd = verifier('down')
  const last = await exhaust(s, vd)
  const before = clone(recOf(s))
  s.faults.push({ op: 'query', c: M.OPERATOR_OPS }) // the in-flight check right after the request audit
  const v = verifier('paid')
  let crashed = false
  try { await recheck(s, v, last + DAY, { operationId: 'op_syn_fs_c14' }) } catch { crashed = true }
  const op = s._get(M.OPERATOR_OPS, 'op_op_syn_fs_c14')
  ok('14: crash after the request audit → request audited, operation left requested, no result, no provider call, record unchanged', crashed && op.state === 'requested' && !!s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_fs_c14', 'request')) && !s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_fs_c14', 'result')) && v.calls.length === 0 && JSON.stringify(recOf(s)) === JSON.stringify(before))
  const resumed = await recheck(s, v, last + DAY + RC.OPERATOR_LEASE_MS + 1, { operationId: 'op_syn_fs_c14' })
  ok('14: the same operationId after the lease → taken over and completed (verified), one result audit', resumed.status === 'rechecked' && resumed.outcome === 'verified' && s._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_fs_c14', 'result'))?.meta.outcome === 'verified' && extendedTo(s, T + 50 * DAY))

  const s2 = store(pro(), { native: true })
  const last2 = await exhaust(s2, verifier('down'))
  const attemptsBefore = recOf(s2).periodPending.attempts
  s2.faults.push({ op: 'commit', c: M.SUBSCRIPTIONS, err: new Error('synthetic crash during the commit') })
  const v2 = verifier('down')
  let crashed2 = false
  try { await recheck(s2, v2, last2 + DAY, { operationId: 'op_syn_fs_c15' }) } catch { crashed2 = true }
  ok('15: crash after verification, before the commit → nothing committed (attempts not counted, operation still requested)', crashed2 && v2.calls.length === 1 && recOf(s2).periodPending.attempts === attemptsBefore && s2._get(M.OPERATOR_OPS, 'op_op_syn_fs_c15').state === 'requested')
  const again = await recheck(s2, v2, last2 + DAY + RC.OPERATOR_LEASE_MS + 1, { operationId: 'op_syn_fs_c15' })
  ok('15: the resumed operation checks once more and counts exactly one attempt (never double-counted)', again.status === 'rechecked' && recOf(s2).periodPending.attempts === attemptsBefore + 1 && recOf(s2).periodPending.operatorRechecks === 1)

  const s3 = store(pro(), { native: true })
  const last3 = await exhaust(s3, verifier('down'))
  s3.faults.push({ op: 'query', c: M.OPERATOR_OPS })
  try { await recheck(s3, verifier('paid'), last3 + DAY, { operationId: 'op_syn_fs_c16' }) } catch { /* crash */ }
  const notYet = await RC.recoverOperatorOps(s3, { now: last3 + DAY + RC.OPERATOR_LEASE_MS + 1 })
  ok('16: the recovery sweep leaves a recently expired operation for a same-id retry', notYet.abandoned === 0 && s3._get(M.OPERATOR_OPS, 'op_op_syn_fs_c16').state === 'requested')
  const swept = await RC.recoverOperatorOps(s3, { now: last3 + DAY + RC.OPERATOR_LEASE_MS + RC.OPERATOR_ABANDON_MS + 1 })
  ok('16: an operation never retried is marked abandoned and audited (no unrecoverable phantom)', swept.abandoned === 1 && s3._get(M.OPERATOR_OPS, 'op_op_syn_fs_c16').state === 'abandoned' && s3._get(M.AUDIT_LOG, RC.periodRecheckAuditId('op_syn_fs_c16', 'abandoned'))?.action === 'billing.period_recheck_abandoned')
  const dup = await recheck(s3, verifier('paid'), last3 + 3 * DAY, { operationId: 'op_syn_fs_c16' })
  const fresh = await recheck(s3, verifier('paid'), last3 + 3 * DAY, { operationId: 'op_syn_fs_c16b' })
  ok('16: the abandoned id reports duplicate (abandoned); a new id proceeds normally', dup.status === 'duplicate' && dup.previous?.state === 'abandoned' && fresh.status === 'rechecked' && fresh.outcome === 'verified')
}

// ══ PLAN FACTS (17–24) ═══════════════════════════════════════════════════════════════════════════
const facts = (id, o = {}) => ({ id, amount: PRICE[id] ?? 39900, currency: 'INR', period: 'monthly', intervalCount: 1, ...o })
const prov = { endpoint: 'GET /v1/plans/:id', via: 'period_verification', subscriptionId: SUB, kind: 'renewal' }
{
  const s = store(), test = PF.storePlanFacts(s, 'test'), live = PF.storePlanFacts(s, 'live')
  ok('17: a complete successful read creates the record (create-only); an equal read changes nothing', await test.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov }) === 'created' && await test.record(facts('plan_syn_pro_m'), { retrievedAt: T + DAY, provenance: prov }) === 'unchanged' && s._get(M.PLAN_FACTS, PF.planFactsDocId('test', 'plan_syn_pro_m')).retrievedAt === T)
  ok('17: the port writes records only through create (never set / update / delete)', s.writes.every(([op, c]) => op === 'create' || (c !== M.PLAN_FACTS && c !== M.PLAN_FACTS_REVIEW)))
  ok('18: a conflicting read never overwrites; it opens a review and the plan reads as conflict', await test.record(facts('plan_syn_pro_m', { amount: 59900 }), { retrievedAt: T + 2 * DAY, provenance: prov }) === 'conflict' && s._get(M.PLAN_FACTS, PF.planFactsDocId('test', 'plan_syn_pro_m')).amount === 49900 && (await test.read('plan_syn_pro_m')).status === 'conflict')
  ok('19: Test and Live records are separate: a Test record is invisible to the Live port', (await live.read('plan_syn_pro_m')).status === 'missing')
  ok('19: a Live read with other facts creates the Live record (no conflict with Test); each record carries its mode', await live.record(facts('plan_syn_pro_m', { amount: 69900 }), { retrievedAt: T, provenance: prov }) === 'created' && s._get(M.PLAN_FACTS, PF.planFactsDocId('live', 'plan_syn_pro_m')).mode === 'live' && s._get(M.PLAN_FACTS, PF.planFactsDocId('test', 'plan_syn_pro_m')).mode === 'test')
  const s2 = store(); s2._set(M.PLAN_FACTS, PF.planFactsDocId('live', 'plan_syn_pro_y'), { planId: 'plan_syn_pro_y', mode: 'test', amount: 499000, currency: 'INR', period: 'yearly', intervalCount: 1, retrievedAt: T, source: 'razorpay_plan_api', provenance: prov })
  ok('19: a record whose mode field contradicts its key is never used (conflict / malformed)', (await PF.storePlanFacts(s2, 'live').read('plan_syn_pro_y')).status === 'conflict')
  const lr = await PF.resolvePlanFacts('error', 'plan_syn_pro_m', PF.storePlanFacts(store(), 'live'), { now: T, subscriptionId: SUB, kind: 'renewal' })
  ok('19: a transient Live failure never falls back to a Test record', lr.source === 'live' && lr.plan === 'error')
  const un = PF.storePlanFacts(s, 'unknown'), w0 = s.writes.length
  ok('20: unknown mode: no record is read (no fallback) and none is written', (await un.read('plan_syn_pro_m')).status === 'mode_unknown' && await un.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov }) === 'mode_unknown' && s.writes.length === w0)
  ok('20: the mode comes from the key-id prefix only (unknown otherwise)', PF.razorpayMode({ RAZORPAY_KEY_ID: 'rzp_live_x' }) === 'live' && PF.razorpayMode({ RAZORPAY_KEY_ID: 'rzp_test_x' }) === 'test' && PF.razorpayMode({ RAZORPAY_KEY_ID: 'key_x' }) === 'unknown' && PF.razorpayMode({}) === 'unknown')
  const ur = await PF.resolvePlanFacts('error', 'plan_syn_pro_m', un, { now: T, subscriptionId: SUB, kind: 'renewal' })
  ok('20: unknown mode + transient failure → the failure stands (fail closed for fallback)', ur.source === 'live' && ur.plan === 'error')
  // 21–24 against the real decision
  const q = PP.periodClaim(pro(), W.reconcileSubscription(pro(), snapOf(), NOW, { env: ENV }).next, { env: ENV }).query
  const inv = { id: 'inv_syn_q', status: 'paid', subscriptionId: SUB, paymentId: 'pay_syn_q', amountPaid: 49900, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd }
  const pay = { id: 'pay_syn_q', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_syn_q', amount: 49900, currency: 'INR', amountRefunded: 0 }
  const snap = { subscriptionId: SUB, uid: UID, planId: 'plan_syn_pro_m' }
  const missing = await PF.resolvePlanFacts('error', 'plan_syn_pro_m', PF.storePlanFacts(store(), 'test'), { now: T, subscriptionId: SUB, kind: 'renewal' })
  const c21 = PP.evaluatePeriodPayment(q, snap, [inv], pay, T, missing.plan, { source: missing.source, conflict: missing.conflict })
  ok('21: no historical record + transient plan failure → not verified and not a permanent mismatch (pending, retried)', c21.status !== 'verified' && c21.status !== 'mismatch')
  const sr = store(); await PF.storePlanFacts(sr, 'test').record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  const fb = await PF.resolvePlanFacts('error', 'plan_syn_pro_m', PF.storePlanFacts(sr, 'test'), { now: T, subscriptionId: SUB, kind: 'renewal' })
  const c22 = PP.evaluatePeriodPayment(q, snap, [inv], pay, T, fb.plan, { source: fb.source, conflict: fb.conflict })
  ok('22: transient plan failure + a matching trusted record → used, with every other check still required (verified)', fb.source === 'record' && c22.status === 'verified' && c22.evidence.priceSource === 'plan_record')
  const c22b = PP.evaluatePeriodPayment(q, snap, [inv], { ...pay, amountRefunded: 49900, status: 'refunded' }, T, fb.plan, { source: fb.source })
  ok('22: the record never proves payment (refunded payment → not verified)', c22b.status !== 'verified')
  const nf = await PF.resolvePlanFacts('not_found', 'plan_syn_pro_m', PF.storePlanFacts(sr, 'test'), { now: T, subscriptionId: SUB, kind: 'renewal' })
  ok('23: an authoritative 404 is never replaced by a stored record', nf.source === 'live' && nf.plan === 'not_found')
  const c24 = PP.evaluatePeriodPayment(q, { ...snap, planId: 'plan_syn_bus_m' }, [inv], pay, T, fb.plan, { source: fb.source })
  ok('24: the subscription must be on the claimed plan: a snapshot on another plan id is never verified from the record', c24.status !== 'verified')
}
// X: counts-only, read-only dry run
{
  const s = store()
  s._set(M.SUBSCRIPTIONS, 'u1', { status: 'active', razorpayPlanId: 'plan_syn_pro_m' }); s._set(M.SUBSCRIPTIONS, 'u2', { status: 'past_due', razorpayPlanId: 'plan_syn_bus_m' })
  s._set(M.SUBSCRIPTIONS, 'u3', { status: 'active', razorpayPlanId: null }); s._set(M.SUBSCRIPTIONS, 'u4', { status: 'expired', razorpayPlanId: 'plan_syn_old' })
  await PF.storePlanFacts(s, 'live').record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  const w0 = s.writes.length
  const d = await PF.planFactsDryRun(s, { serverMode: 'live' })
  ok('X24a: dry run counts subscriptions, unique ids, Test / Live coverage, gaps (counts only)', d.subscriptionsExamined === 3 && d.uniquePlanIds === 2 && d.withoutPlanId === 1 && d.coverage.live.recorded === 1 && d.coverage.live.missing === 1 && d.coverage.test.missing === 2 && d.unverifiable === 1 && d.complete === false)
  ok('X24a: dry run output has no plan ids or account ids and writes nothing', !/plan_syn|u1|u2|sub_/.test(JSON.stringify(d)) && s.writes.length === w0)
  const ro = PF.readOnlyStore(s)
  let refused = 0
  for (const f of [() => ro.set('x', 'y', {}), () => ro.create('x', 'y', {}), () => ro.update('x', 'y', {}), () => ro.delete('x', 'y'), () => ro.increment('x', 'y', 'n', 1)]) { try { await f() } catch { refused++ } }
  ok('X24a: the dry-run store view refuses every write method', refused === 5)
  ok('X24a: unknown server mode → never complete, everything unverifiable', (await PF.planFactsDryRun(s, { serverMode: 'unknown' })).complete === false)
}

// ══ REFUNDS (25–35) ══════════════════════════════════════════════════════════════════════════════
const refundEvt = (type, { id = 'rfnd_syn_1', paymentId, amount, status } = {}, eventId = 'evt_rf_' + type + '_' + id) => RF.parseRefundEvent({
  entity: 'event', event: type, created_at: S(NOW),
  payload: { refund: { entity: { id, entity: 'refund', payment_id: paymentId, amount, currency: 'INR', status: status ?? (type === 'refund.processed' ? 'processed' : type === 'refund.failed' ? 'failed' : 'pending') } } },
}, eventId)
const P1 = payIdFor(T + 50 * DAY), P2 = payIdFor(T + 80 * DAY)
/** A record with one (or two) verified renewals. */
async function renewed(n = 1, base = pro(), { native = false } = {}) {
  const s = store(base, { native }), v = verifier('paid')
  const planId = base.razorpayPlanId // a renewal on the record's own plan
  await webhook(s, evt('evt_syn_rn1', { planId }), v, NOW)
  if (n > 1) await webhook(s, evt('evt_syn_rn2', { planId, at: T + 50 * DAY + HOUR, start: T + 50 * DAY, end: T + 80 * DAY }), v, T + 51 * DAY)
  return s
}
const refund = (s, e, o = {}) => RF.processPaymentRefunds(s, e.refund.paymentId, { now: o.now ?? NOW + DAY, source: 'webhook', event: e, fetchRefunds: o.fetch ?? null })
{
  const s = await renewed(1)
  const r0 = recOf(s)
  ok('setup: a verified renewal records its history with the restore point and indexes the payment', r0.currentEnd === T + 50 * DAY && r0.verifiedPeriods.length === 1 && r0.verifiedPeriods[0].previousEnd === T + 20 * DAY && s._get(M.PAYMENT_INDEX, P1)?.uid === UID)
  const p = await refund(s, refundEvt('refund.created', { paymentId: P1, amount: 49900 }))
  ok('25: a pending refund changes nothing (pending is never success, never revokes)', p.outcome === 'no_processed_refund' && JSON.stringify(recOf(s)) === JSON.stringify(r0) && s._get(M.REFUNDS, 'rfnd_syn_1').status === 'pending')
  const f = await refund(s, refundEvt('refund.processed', { paymentId: P1, amount: 49900 }))
  const r1 = recOf(s)
  ok('26: a full refund of the latest renewal → paid-through restored to the previous earned date', f.outcome === 'full_revoked' && r1.currentEnd === T + 20 * DAY && r1.refundCorrections.length === 1 && r1.refundCorrections[0].restoredEnd === T + 20 * DAY)
  ok('26: no extra grace on the restored date (the 3-day grace is unchanged elsewhere)', M.deriveEntitlement(r1, T + 20 * DAY).plan === 'pro' && M.deriveEntitlement(r1, T + 20 * DAY + 1).plan === 'free' && M.deriveEntitlement(pro(), T + 20 * DAY + 2 * DAY).plan === 'pro' && M.paidAccessUntil(r1) === T + 20 * DAY)
  ok('26: the refund is audited with the payment identity', s._all(M.AUDIT_LOG).some((a) => a.data.action === 'billing.refund_applied' && a.data.meta.paymentId === P1 && a.data.meta.outcome === 'full_revoked'))
  const d = await refund(s, refundEvt('refund.processed', { paymentId: P1, amount: 49900 }))
  ok('30: the same refund event again → idempotent (one correction, no further change)', d.outcome === 'already_applied' && recOf(s).refundCorrections.length === 1 && JSON.stringify(recOf(s)) === JSON.stringify(r1))
  // ADDED 2026-12-23: a further processed refund after the revocation is idempotent too (one correction, no change)
  const extra = await refund(s, refundEvt('refund.processed', { id: 'rfnd_syn_extra', paymentId: P1, amount: 100 }))
  ok('X50: an additional processed refund of an already revoked payment → already_applied (one correction, record unchanged)', extra.outcome === 'already_applied' && recOf(s).refundCorrections.length === 1 && JSON.stringify(recOf(s)) === JSON.stringify(r1))
  const re = await reconcile(s, verifier('refunded'), NOW + 2 * DAY)
  ok('42: after the revocation the provider snapshot (still showing the period) cannot re-extend it: the refunded payment fails verification', recOf(s).currentEnd === T + 20 * DAY && re.periodVerification?.outcome !== 'verified' && M.deriveEntitlement(recOf(s), NOW + 2 * DAY).plan === 'free')
}
{
  // 27. partial; 28. partials summing to full
  const s = await renewed(1)
  const a = await refund(s, refundEvt('refund.processed', { id: 'rfnd_syn_p1', paymentId: P1, amount: 20000 }))
  const r = recOf(s)
  ok('27: a partial refund → review (partial_refund); the earned period is NOT shortened', a.outcome === 'review_opened' && r.refundReview?.reason === 'partial_refund' && r.currentEnd === T + 50 * DAY && M.deriveEntitlement(r, T + 49 * DAY).plan === 'pro')
  // CHANGED (PR #138 F1, owner-approved): the former check "while the partial review is open no new paid
  // period is verified" encoded the defect F1 fixes (a partial refund of P2 blocked a genuinely paid P3
  // forever). It moved to the F1 block below, which asserts the approved scope: the later distinct period
  // verifies on its own evidence while the review stays open, and overlapping / full / unclear cases stay held.
  const b = await refund(s, refundEvt('refund.processed', { id: 'rfnd_syn_p2', paymentId: P1, amount: 29900 }))
  const r2 = recOf(s)
  ok('28: partials reaching the full amount → handled as full (revoked to the previous earned date)', b.outcome === 'full_revoked' && r2.currentEnd === T + 20 * DAY && r2.refundCorrections[0].refundedAmount === 49900)
  ok('28: the partial review is closed as became_full', r2.refundReview?.resolution === 'became_full' && r2.refundReview.resolvedAt != null)
}
{
  // 29. failed; 31. out of order
  const s = await renewed(1)
  const r0 = recOf(s)
  const f = await refund(s, refundEvt('refund.failed', { id: 'rfnd_syn_f', paymentId: P1, amount: 49900 }))
  ok('29: a failed refund never revokes', f.outcome === 'no_processed_refund' && JSON.stringify(recOf(s)) === JSON.stringify(r0) && s._get(M.REFUNDS, 'rfnd_syn_f').status === 'failed')
  const s2 = await renewed(1)
  await refund(s2, refundEvt('refund.processed', { id: 'rfnd_syn_o', paymentId: P1, amount: 49900 }))
  const late = await refund(s2, refundEvt('refund.created', { id: 'rfnd_syn_o', paymentId: P1, amount: 49900 }))
  ok('31: a late "created" after "processed" never regresses the ledger (still processed; revoked once)', s2._get(M.REFUNDS, 'rfnd_syn_o').status === 'processed' && late.outcome === 'already_applied' && recOf(s2).currentEnd === T + 20 * DAY)
  await refund(s2, refundEvt('refund.failed', { id: 'rfnd_syn_o', paymentId: P1, amount: 49900 }))
  ok('31: a contradictory terminal status is kept for review; the first terminal status wins', s2._get(M.REFUNDS, 'rfnd_syn_o').status === 'processed' && s2._get(M.REFUNDS, 'rfnd_syn_o').conflictingStatus === 'failed')
  const s3 = await renewed(1)
  await refund(s3, refundEvt('refund.created', { id: 'rfnd_syn_x', paymentId: P1, amount: 49900 }, 'evt_x2'))
  await refund(s3, refundEvt('refund.processed', { id: 'rfnd_syn_x', paymentId: P1, amount: 49900 }, 'evt_x1'))
  ok('31: created then processed (any order of delivery) converges to the same correction', recOf(s3).currentEnd === T + 20 * DAY)
}
{
  // 32. refund of the latest renewal right after a second verified renewal; 34. older period refunded, later one independently paid
  const s = await renewed(2)
  ok('setup: two verified renewals', recOf(s).currentEnd === T + 80 * DAY && recOf(s).verifiedPeriods.length === 2)
  const older = await refund(s, refundEvt('refund.processed', { id: 'rfnd_syn_old', paymentId: P1, amount: 49900 }))
  ok('34: an OLDER period refunded while a later one was independently paid → the later period is kept', older.outcome === 'full_later_period_kept' && recOf(s).currentEnd === T + 80 * DAY && M.deriveEntitlement(recOf(s), T + 79 * DAY).plan === 'pro')
  const s2 = await renewed(2)
  const latest = await refund(s2, refundEvt('refund.processed', { id: 'rfnd_syn_new', paymentId: P2, amount: 49900 }))
  const r = recOf(s2)
  ok('32: the latest of two verified renewals refunded → restored to the earlier verified period end (no grace), earlier evidence restored', latest.outcome === 'full_revoked' && r.currentEnd === T + 50 * DAY && r.lastPeriodVerified?.paymentId === P1 && M.deriveEntitlement(r, T + 50 * DAY + 1).plan === 'free')
}
{
  // 33. a missed webhook caught by the reconcile sweep
  const s = await renewed(1)
  const fetchRefunds = async (pid) => (pid === P1 ? [{ refundId: 'rfnd_syn_m', paymentId: P1, amount: 49900, currency: 'INR', status: 'processed' }] : [])
  const sw = await RF.reconcileRefunds(s, fetchRefunds, { now: NOW + DAY })
  ok('33: the sweep finds the refunded payment without any webhook and revokes its period', sw.checked === 1 && sw.revoked === 1 && recOf(s).currentEnd === T + 20 * DAY)
  const sw2 = await RF.reconcileRefunds(s, fetchRefunds, { now: NOW + DAY + HOUR })
  ok('33: the sweep is bounded and idempotent (rechecked at most once per 24h)', sw2.checked === 0 && sw2.skippedRecent >= 1)
  ok('33: the sweep reports aggregate counts only', Object.values(sw).every((x) => typeof x === 'number'))
  const s2 = await renewed(1)
  const down = await RF.reconcileRefunds(s2, async () => 'error', { now: NOW + DAY })
  ok('33: an unavailable refund list changes nothing and is counted', down.unavailable === 1 && recOf(s2).currentEnd === T + 50 * DAY)
  const s3 = store(); s3._set(M.SUBSCRIPTIONS, 'u_many', { ...pro(), id: 'u_many', lastPeriodVerified: { kind: 'renewal', subscriptionId: SUB, invoiceId: 'i', paymentId: 'pay_old', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', periodStart: T, periodEnd: T + DAY, verifiedAt: T } })
  const old = await RF.reconcileRefunds(s3, async () => { throw new Error('should not be called') }, { now: NOW })
  ok('33: payments whose period no longer supports access are not re-checked', old.checked === 0)
}
{
  // 35. ambiguous attribution → review / hold (never a guess)
  const legacyEv = { kind: 'renewal', subscriptionId: SUB, invoiceId: 'inv_l', paymentId: 'pay_legacy', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, verifiedAt: T }
  const s = store(pro({ currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, lastPeriodVerified: legacyEv }))
  const a = await refund(s, refundEvt('refund.processed', { id: 'rf_l', paymentId: 'pay_legacy', amount: 49900 }))
  ok('35: evidence without a recorded restore point → review restore_point_unproven; access not shortened', a.outcome === 'review_opened' && recOf(s).refundReview.reason === 'restore_point_unproven' && recOf(s).currentEnd === T + 50 * DAY)
  const s2 = store(pro({ currentEnd: T + 80 * DAY, verifiedPeriods: [{ ...legacyEv, previousEnd: T + 20 * DAY }], lastPeriodVerified: { ...legacyEv } }))
  const b = await refund(s2, refundEvt('refund.processed', { id: 'rf_u', paymentId: 'pay_legacy', amount: 49900 }))
  ok('35: a later period that is NOT verified → review attribution_unclear (never rewound, never guessed)', b.outcome === 'review_opened' && recOf(s2).refundReview.reason === 'attribution_unclear' && recOf(s2).currentEnd === T + 80 * DAY)
  const s3 = store(pro({ firstPaymentVerified: { subscriptionId: SUB, invoiceId: 'inv_f', paymentId: 'pay_first', amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', verifiedAt: T } }))
  const c = await refund(s3, refundEvt('refund.processed', { id: 'rf_f', paymentId: 'pay_first', amount: 49900 }))
  ok('35: a refunded FIRST payment (no period identity) → conservative hold (review, no new paid period)', c.outcome === 'review_opened' && recOf(s3).refundReview.reason === 'first_payment_period_unknown' && PP.openRefundReview(recOf(s3), SUB))
  const up = { ...legacyEv, kind: 'upgrade', planId: 'plan_syn_bus_m', tier: 'business', amount: 199900, paymentId: 'pay_up', previousEnd: T + 20 * DAY, previousPlan: 'pro' }
  const s4 = store(biz({ currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, lastPeriodVerified: up, verifiedPeriods: [up] }))
  const d = await refund(s4, refundEvt('refund.processed', { id: 'rf_up', paymentId: 'pay_up', amount: 199900 }))
  ok('35/37: a refunded UPGRADE period → review (no automatic Business → Pro); tier and period unchanged', d.outcome === 'review_opened' && recOf(s4).plan === 'business' && recOf(s4).currentEnd === T + 50 * DAY)
  const s5 = store(pro())
  const e = await refund(s5, refundEvt('refund.processed', { id: 'rf_none', paymentId: 'pay_unknown', amount: 100 }))
  ok('35: a refund of a payment no record holds → not attributed (ledger kept, nothing changed)', e.outcome === 'not_attributed' && !!s5._get(M.REFUNDS, 'rf_none') && JSON.stringify(recOf(s5)) === JSON.stringify(pro()))
  // operator resolution (function behind the disabled route)
  const k = await RF.resolveRefundReview(s, { uid: UID, paymentId: 'pay_legacy', resolution: 'revoke_period', operator: 'fb-opsAA', reason: 'confirmed' }, { now: NOW + 2 * DAY })
  ok('X35a: an operator cannot revoke where the automatic rule could not (no restore point) → refused cannot_revoke', k.status === 'refused' && k.refusal === 'cannot_revoke' && recOf(s).currentEnd === T + 50 * DAY)
  const kk = await RF.resolveRefundReview(s, { uid: UID, paymentId: 'pay_legacy', resolution: 'keep_access', operator: 'fb-opsAA', reason: 'goodwill confirmed by owner' }, { now: NOW + 2 * DAY })
  ok('X35a: keep_access closes the review (audited); new periods can verify again', kk.status === 'resolved' && !PP.openRefundReview(recOf(s), SUB) && s._all(M.AUDIT_LOG).some((x) => x.data.action === 'billing.refund_review_resolved'))
  // ADDED 2026-12-23 (independent review finding 1): the operator's keep_access decision must survive later refund passes
  const keptRec = clone(recOf(s))
  ok('X47: keep_access is recorded as a review_kept correction (no date change)', keptRec.refundCorrections?.some((c) => c.paymentId === 'pay_legacy' && c.kind === 'review_kept' && c.restoredEnd === null) && keptRec.currentEnd === T + 50 * DAY && !M.refundRestoredEnd(keptRec, keptRec.currentEnd))
  const rd = await refund(s, refundEvt('refund.processed', { id: 'rf_l', paymentId: 'pay_legacy', amount: 49900 }, 'evt_rf_redelivered_x47'), { now: NOW + 3 * DAY })
  ok('X47: a redelivered refund event after keep_access → already_applied; the review stays closed, record unchanged', rd.outcome === 'already_applied' && !PP.openRefundReview(recOf(s), SUB) && JSON.stringify(recOf(s)) === JSON.stringify(keptRec))
  const sw = await RF.reconcileRefunds(s, async () => ({ status: 'ok', refunds: [{ refundId: 'rf_l', paymentId: 'pay_legacy', amount: 49900, currency: 'INR', status: 'processed' }] }), { now: NOW + 5 * DAY })
  ok('X47: the daily sweep after keep_access does not reopen the review (no renewal block)', sw.reviews === 0 && !PP.openRefundReview(recOf(s), SUB) && recOf(s).currentEnd === T + 50 * DAY)
  const fa = await refund(s, refundEvt('refund.failed', { id: 'rf_l_failed', paymentId: 'pay_legacy', amount: 100 }), { now: NOW + 5 * DAY + HOUR })
  ok('X47: a new FAILED refund attempt after keep_access does not reopen the review (processed total unchanged)', fa.outcome === 'already_applied' && !PP.openRefundReview(recOf(s), SUB) && recOf(s).currentEnd === T + 50 * DAY)
  const grown = await refund(s, refundEvt('refund.processed', { id: 'rf_l2', paymentId: 'pay_legacy', amount: 100 }), { now: NOW + 6 * DAY })
  ok('X47: a further refund of that payment after keep_access → evaluated again (review reopened), never silently kept', grown.outcome === 'review_opened' && PP.openRefundReview(recOf(s), SUB) && recOf(s).refundReview.refundedAmount === 50000 && recOf(s).currentEnd === T + 50 * DAY)
}
{
  // 37. Business: a full refund of a Business renewal restores within the same tier (never a tier change)
  const s = await renewed(1, biz())
  const r0 = recOf(s)
  const PB = r0.lastPeriodVerified?.paymentId
  const f = PB ? await refund(s, refundEvt('refund.processed', { id: 'rf_b', paymentId: PB, amount: r0.lastPeriodVerified.amount })) : null
  ok('37: a Business renewal is verified on its own plan and stays Business', r0.plan === 'business' && r0.currentEnd === T + 50 * DAY)
  ok('37: its full refund restores the previous Business period end; tier stays Business', f?.outcome === 'full_revoked' && recOf(s).plan === 'business' && recOf(s).currentEnd === T + 20 * DAY)
}
// X: period ends compared with the verification tolerance (Razorpay reports seconds; a heal may round)
{
  const s = await renewed(1)
  const r = recOf(s)
  s._set(M.SUBSCRIPTIONS, UID, { ...r, currentEnd: r.currentEnd - 900 }) // sub-second rounding by a later heal
  const f = await refund(s, refundEvt('refund.processed', { id: 'rf_tol', paymentId: P1, amount: 49900 }))
  ok('X35c: a sub-second difference in the period end never hides the refunded latest period (still revoked)', f.outcome === 'full_revoked' && recOf(s).currentEnd === T + 20 * DAY)
  const s2 = await renewed(1)
  const r2 = recOf(s2)
  s2._set(M.SUBSCRIPTIONS, UID, { ...r2, currentEnd: r2.currentEnd + 10 * DAY })
  const g = await refund(s2, refundEvt('refund.processed', { id: 'rf_tol2', paymentId: P1, amount: 49900 }))
  ok('X35c: a clearly later, unverified end is not treated as the refunded period (review, not revoked)', g.outcome === 'review_opened' && recOf(s2).currentEnd === r2.currentEnd + 10 * DAY)
}
// refunds under concurrency (native CAS): a refund and a renewal at once
{
  const s = await renewed(1, pro(), { native: true })
  const v = verifier('paid'), h = v.hold()
  const pr = reconcile(s, v, T + 51 * DAY, snapOf({ currentStart: T + 50 * DAY, currentEnd: T + 80 * DAY }))
  await h.reached
  await refund(s, refundEvt('refund.processed', { id: 'rf_cc', paymentId: P1, amount: 49900 }), { now: T + 51 * DAY })
  h.release(); await pr
  const r = recOf(s)
  ok('X35b: a refund committed while a renewal of the NEXT period was being verified → the renewal recomputes from the revoked record (never resurrects the refunded period)', r.refundCorrections?.length === 1 && r.currentEnd === T + 20 * DAY)
}

// ══ EXISTING PROTECTIONS (36–42) ═════════════════════════════════════════════════════════════════
{
  // 36. first payment: paused first grant (Release 1 pause) — an activation never grants
  const s = store()
  await WR.createPendingSubscription(s, { uid: UID, interval: 'monthly', razorpaySubscriptionId: SUB, razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, T)
  const act = W.parseRazorpayEvent({ entity: 'event', event: 'subscription.activated', created_at: S(T + HOUR), payload: { subscription: { entity: { id: SUB, plan_id: 'plan_syn_pro_m', status: 'active', paid_count: 1, current_start: S(T), current_end: S(T + 30 * DAY), notes: { uid: UID } } } } }, 'evt_syn_act')
  await webhook(s, act, verifier('paid'), T + HOUR)
  ok('36: paid billing paused: a first activation never grants paid access', M.deriveEntitlement(recOf(s), T + 2 * HOUR).active === false)
  // X: a pending checkout record never overwrites an entitled record (new safety fix)
  const s2 = await renewed(1)
  const before = clone(recOf(s2))
  await WR.createPendingSubscription(s2, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_new', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, NOW)
  ok('X36a: /subscribe racing an activation never overwrites a currently entitled record', JSON.stringify(recOf(s2)) === JSON.stringify(before))
  const s3 = store(pro({ status: 'expired', currentEnd: T - DAY }))
  await WR.createPendingSubscription(s3, { uid: UID, interval: 'monthly', razorpaySubscriptionId: 'sub_syn_new', razorpayPlanId: 'plan_syn_pro_m', plan: 'pro' }, NOW)
  ok('X36a: a non-entitled record is still replaced by the new checkout (unchanged behaviour)', recOf(s3).razorpaySubscriptionId === 'sub_syn_new' && recOf(s3).status === 'created')
}
{
  // 37/38 tiers
  const s = await renewed(1)
  ok('38: a Pro renewal stays Pro', recOf(s).plan === 'pro')
  const sb = store(pro())
  await reconcile(sb, verifier('paid'), NOW, snapOf({ planId: 'plan_syn_bus_m' }))
  ok('37: a Business plan id alone never raises Pro to Business (no automatic Pro → Business)', recOf(sb).plan === 'pro' && M.deriveEntitlement(recOf(sb), NOW).plan !== 'business')
  const sd = store(biz())
  await reconcile(sd, verifier('paid'), NOW, snapOf({ planId: 'plan_syn_pro_m' }))
  ok('37: a Pro plan id never silently downgrades Business (no automatic Business → Pro)', recOf(sd).plan === 'business')
}
{
  // 39. cancellation kept
  const s = store(pro())
  await WR.setCancelScheduled(s, UID, true)
  await reconcile(s, verifier('paid'), NOW, snapOf({ cancelAtCycleEnd: true }))
  ok('39: a scheduled cancel survives a verified renewal (reconcile)', recOf(s).cancelAtCycleEnd === true && recOf(s).currentEnd === T + 50 * DAY)
  const s2 = store()
  await WR.setCancelScheduled(s2, UID, true)
  ok('39: a cancel flag for an account without a record creates nothing', recOf(s2) == null)
}
{
  // 40. pause and switches
  const OA = await import(pathToFileURL(path.join(ROOT, 'lib/billing/operator-access.ts')).href).catch(() => null)
  ok('40: PAID_BILLING_PAUSED = true, IN_PLACE_UPGRADE_ENABLED = false (unchanged)', PAUSE.PAID_BILLING_PAUSED === true && PAUSE.IN_PLACE_UPGRADE_ENABLED === false)
  const fs = await import('node:fs')
  const src = fs.readFileSync(path.join(ROOT, 'lib/billing/operator-access.ts'), 'utf8')
  ok('40: the operator billing routes are switched off in code (OPERATOR_BILLING_ROUTES_ENABLED = false)', /export const OPERATOR_BILLING_ROUTES_ENABLED: boolean = false/.test(src) && (OA == null || OA.OPERATOR_BILLING_ROUTES_ENABLED === false))
  for (const f of ['app/api/admin/billing/period-recheck/route.ts', 'app/api/admin/billing/refund-review/route.ts']) {
    const r = fs.readFileSync(path.join(ROOT, f), 'utf8')
    ok(`40: ${f}: admin token first, then 404 while switched off, then the individual operator identity`, r.indexOf('requireAdmin(req)') > 0 && r.indexOf('requireAdmin(req)') < r.indexOf('if (!OPERATOR_BILLING_ROUTES_ENABLED)') && r.indexOf('if (!OPERATOR_BILLING_ROUTES_ENABLED)') < r.indexOf('authenticateOperator(req)') && !/body\.operator/.test(r))
  }
  const up = fs.readFileSync(path.join(ROOT, 'app/api/trustseal/billing/upgrade/route.ts'), 'utf8')
  ok('40: /upgrade stays behind the pause and the switch, and writes only through the conditional commit', up.indexOf('if (PAID_BILLING_PAUSED)') > 0 && up.indexOf('if (!IN_PLACE_UPGRADE_ENABLED)') > 0 && !/store\.update/.test(up) && /commitSubscription\(/.test(up))
  for (const f of ['lib/billing/writer.ts', 'lib/billing/reconcile.ts', 'lib/billing/refunds.ts', 'app/api/trustseal/billing/upgrade/route.ts']) {
    const x = fs.readFileSync(path.join(ROOT, f), 'utf8')
    ok(`X40a: ${f}: no direct (unconditional) write of a subscription record`, !/store\.(set|update)<Subscription>\(SUBSCRIPTIONS/.test(x) && !/store\.(set|update)\(SUBSCRIPTIONS/.test(x))
  }
}
{
  // 41. no unverified extension; 42. no accidental grant
  const s = store(pro())
  await webhook(s, evt('evt_syn_c41'), verifier('down'))
  ok('41: a renewal without verified evidence never extends (earned period kept, pending marker)', recOf(s).currentEnd === T + 20 * DAY && recOf(s).periodPending?.state === 'pending')
  const s2 = store(pro())
  await webhook(s2, evt('evt_syn_c41b'), null)
  ok('41: no verifier configured → fail closed (no extension)', recOf(s2).currentEnd === T + 20 * DAY)
  // every refund path: the paid-through date never grows
  let grew = false
  for (const amt of [1, 20000, 49899, 49900, 60000]) {
    for (const type of ['refund.created', 'refund.processed', 'refund.failed']) {
      const sx = await renewed(1)
      const before = recOf(sx).currentEnd
      await refund(sx, refundEvt(type, { id: 'rf_g_' + amt, paymentId: P1, amount: amt }))
      if (recOf(sx).currentEnd > before) grew = true
    }
  }
  ok('42: no refund event (any status, any amount) ever extends a period or grants access', !grew)
  const sp = store(pro({ status: 'created', currentEnd: null, currentStart: null }))
  await refund(sp, refundEvt('refund.processed', { id: 'rf_np', paymentId: 'pay_x', amount: 10 }))
  ok('42: a refund on a never-paid record grants nothing', M.deriveEntitlement(recOf(sp), NOW).active === false)
}

// ══ PR #138 CORRECTIVE PASS (F1, F3–F11) ══════════════════════════════════════════════════════════
// ADDED 2026-12-23: regression checks for the owner-approved P1/P2 findings. Additive (see the CHANGED
// note at 27 for the one assertion this pass replaced).
const laterSnap = snapOf({ currentStart: T + 50 * DAY, currentEnd: T + 80 * DAY })
const P2pay = payIdFor(T + 80 * DAY)
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  // F1. a partial refund of P2 never blocks a genuinely paid, independently verified P3
  {
    const s = await renewed(1, pro(), { native })
    await refund(s, refundEvt('refund.processed', { id: 'rf_f1_p', paymentId: P1, amount: 20000 }))
    const rv = clone(recOf(s).refundReview)
    const v = verifier('paid')
    await reconcile(s, v, T + 51 * DAY, laterSnap)
    const r = recOf(s)
    ok(`F1 ${tag}: P2 partially refunded → P3 (own invoice, captured unrefunded payment) is verified and extended`, v.calls.length === 1 && r.currentEnd === T + 80 * DAY && r.lastPeriodVerified?.periodEnd === T + 80 * DAY && r.lastPeriodVerified?.paymentId === P2pay && M.deriveEntitlement(r, T + 79 * DAY).plan === 'pro')
    ok(`F1 ${tag}: the P2 review stays OPEN and unchanged (not closed automatically); P2 is not extended or corrected`, JSON.stringify(r.refundReview) === JSON.stringify(rv) && r.refundReview.resolvedAt === null && r.refundReview.periodEnd === T + 50 * DAY && !(r.refundCorrections ?? []).length && r.verifiedPeriods.find((x) => x.paymentId === P1)?.periodEnd === T + 50 * DAY)
    ok(`F1 ${tag}: period attribution and history are preserved (P2 and P3 both in the verified history)`, r.verifiedPeriods.map((x) => x.paymentId).join() === [P1, P2pay].join())
  }
}
{
  // F1. holds that must stay effective
  const later = async (s) => { const v = verifier('paid'); await reconcile(s, v, T + 51 * DAY, laterSnap); return v }
  const heldBy = (s, v) => recOf(s).currentEnd === T + 50 * DAY && v.calls.length === 0 && recOf(s).periodPending?.reason === 'refund_review_open'
  const s1 = await renewed(1)
  await refund(s1, refundEvt('refund.processed', { id: 'rf_f1_o', paymentId: P1, amount: 20000 }))
  const v1 = verifier('paid')
  await reconcile(s1, v1, T + 41 * DAY, snapOf({ currentStart: T + 40 * DAY, currentEnd: T + 80 * DAY }))
  ok('F1: a claim OVERLAPPING the partially refunded period stays held (not verified, no provider call)', recOf(s1).currentEnd === T + 50 * DAY && v1.calls.length === 0)
  // ADDED (mutation follow-up): the record-level case above is also held by period continuity, so the
  // review-scope rule itself is checked directly (only a later, DISTINCT period is exempt).
  {
    const sub = { ...recOf(s1) }
    const rr = sub.refundReview
    const at = (a, b) => PP.refundReviewBlocks(sub, { subscriptionId: SUB, periodStart: a, periodEnd: b })
    ok('F1 scope: partial review of P2 — a distinct later period is exempt; overlapping, same and inner periods are held',
      rr.reason === 'partial_refund' && rr.periodEnd === T + 50 * DAY &&
      at(T + 50 * DAY, T + 80 * DAY) === false && at(T + 40 * DAY, T + 80 * DAY) === true && at(rr.periodStart, rr.periodEnd) === true &&
      at(T + 30 * DAY, T + 45 * DAY) === true && at(T + 10 * DAY, T + 51 * DAY + HOUR) === true)
    ok('F1 scope: another subscription is not held by this review; a resolved review holds nothing',
      PP.refundReviewBlocks(sub, { subscriptionId: 'sub_other', periodStart: T + 40 * DAY, periodEnd: T + 80 * DAY }) === false &&
      PP.refundReviewBlocks({ ...sub, refundReview: { ...rr, resolvedAt: NOW } }, { subscriptionId: SUB, periodStart: T + 40 * DAY, periodEnd: T + 80 * DAY }) === false)
  }
  const s2 = await renewed(1)
  const r2 = recOf(s2)
  s2._set(M.SUBSCRIPTIONS, UID, { ...r2, verifiedPeriods: r2.verifiedPeriods.map((x) => { const y = { ...x }; delete y.previousEnd; return y }) })
  const f2 = await refund(s2, refundEvt('refund.processed', { id: 'rf_f1_f', paymentId: P1, amount: 49900 }))
  // CHANGED 2026-12-23 (PR #138 R1, supersedes F1's partial-only rule): a full refund whose restore point is
  // unproven is a PAYMENT-scope review — its own period is never shortened by guessing and the review stays
  // open, but a later, distinct period with its own verified payment is no longer held by it
  const rv2 = clone(recOf(s2).refundReview)
  const v2 = await later(s2)
  ok('F1/R1: a FULL refund held for review (no proven restore point) → the review stays open and the refunded period is not touched; the later distinct paid period verifies on its own evidence',
    f2.outcome === 'review_opened' && rv2.reason === 'restore_point_unproven' && rv2.scope === 'payment' && v2.calls.length === 1 &&
    JSON.stringify(recOf(s2).refundReview) === JSON.stringify(rv2) && recOf(s2).currentEnd === T + 80 * DAY && recOf(s2).lastPeriodVerified?.paymentId === P2pay &&
    recOf(s2).verifiedPeriods.find((x) => x.paymentId === P1)?.periodEnd === T + 50 * DAY && !(recOf(s2).refundCorrections ?? []).length)
  const s3 = await renewed(1)
  s3._set(M.SUBSCRIPTIONS, UID, { ...recOf(s3), refundReview: { subscriptionId: SUB, paymentId: P1, invoiceId: null, reason: 'attribution_unclear', refundedAmount: 49900, paymentAmount: 49900, refundIds: ['rf_u'], periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, openedAt: NOW, source: 'webhook', resolvedAt: null } })
  ok('F1: an attribution-unclear review still holds the later period', heldBy(s3, await later(s3)))
  const s4 = await renewed(1)
  s4._set(M.SUBSCRIPTIONS, UID, { ...recOf(s4), refundReview: { subscriptionId: SUB, paymentId: P1, invoiceId: null, reason: 'partial_refund', refundedAmount: 100, paymentAmount: 49900, refundIds: ['rf_l'], openedAt: NOW, source: 'webhook', resolvedAt: null } })
  ok('F1: a partial review whose period is unknown (recorded before this field) still holds (conservative)', heldBy(s4, await later(s4)))
  const s5 = await renewed(1)
  s5._set(M.SUBSCRIPTIONS, UID, { ...recOf(s5), refundReview: { subscriptionId: SUB, paymentId: 'pay_first', invoiceId: null, reason: 'first_payment_period_unknown', refundedAmount: 49900, paymentAmount: 49900, refundIds: ['rf_x'], periodStart: null, periodEnd: null, openedAt: NOW, source: 'webhook', resolvedAt: null } })
  ok('F1: a first-payment refund review still holds the later period', heldBy(s5, await later(s5)))
  const s6 = await renewed(1)
  await refund(s6, refundEvt('refund.processed', { id: 'rf_f1_e', paymentId: P1, amount: 20000 }))
  const base = verifier('paid')
  const sneaky = { verify: async (q) => { const c = await base.verify(q); return c.status === 'verified' ? { ...c, evidence: { ...c.evidence, paymentId: P1 } } : c } }
  await reconcile(s6, sneaky, T + 51 * DAY, laterSnap)
  ok('F1: evidence naming the payment under review never verifies a period (refunded / ambiguous payment grants nothing)', recOf(s6).currentEnd === T + 50 * DAY && recOf(s6).lastPeriodVerified?.periodEnd === T + 50 * DAY)
  const s7 = await renewed(1)
  await refund(s7, refundEvt('refund.processed', { id: 'rf_f1_r', paymentId: P1, amount: 20000 }))
  await reconcile(s7, verifier('refunded'), T + 51 * DAY, laterSnap)
  ok('F1: a later period whose OWN payment is refunded is not verified', recOf(s7).currentEnd === T + 50 * DAY)
}
{
  // F3. one shared cron deadline: the account sweep and the refund sweep stop and report the rest
  const s = store(pro())
  s._set(M.SUBSCRIPTIONS, 'user_syn_f3b', pro({ id: 'user_syn_f3b', accountId: 'user_syn_f3b', razorpaySubscriptionId: 'sub_syn_f3b' }))
  s._set(M.SUBSCRIPTIONS, 'user_syn_f3c', pro({ id: 'user_syn_f3c', accountId: 'user_syn_f3c', razorpaySubscriptionId: 'sub_syn_f3c' }))
  let t = 0
  const sw = await RC.reconcileDue(s, async () => clone(snapOf()), { now: NOW, env: ENV, deadlineAt: 1, clock: () => t++ })
  ok('F3: the account sweep starts no account after the deadline; the rest are reported deferred', sw.scanned === 1 && sw.deferred === 2)
  const full = await RC.reconcileDue(s, async () => clone(snapOf()), { now: NOW, env: ENV })
  ok('F3: without a deadline every due account is processed (deferred 0)', full.deferred === 0 && full.scanned === 3)
  const s2 = await renewed(2)
  let t2 = 0
  const rs = await RF.reconcileRefunds(s2, async () => [], { now: T + 52 * DAY, deadlineAt: 1, clock: () => t2++ })
  ok('F3: the refund sweep stops at the deadline and reports the payments left (deferred)', rs.checked === 1 && rs.deferred === 1)
  const fs = await import('node:fs')
  const route = fs.readFileSync(path.join(ROOT, 'app/api/cron/billing-reconcile/route.ts'), 'utf8')
  ok('F3: the cron passes one shared deadline to both sweeps, inside the 60 s function limit with time reserved', RC.CRON_ACCOUNTS_BUDGET_MS < RC.CRON_REFUNDS_BUDGET_MS && RC.CRON_REFUNDS_BUDGET_MS <= 50_000 && /deadlineAt: startedAt \+ CRON_ACCOUNTS_BUDGET_MS/.test(route) && /deadlineAt: startedAt \+ CRON_REFUNDS_BUDGET_MS/.test(route))
}
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  // F4. the payment index is durable with the verified record
  {
    const s = store(pro(), { native })
    s.faults.push({ op: 'create', c: M.PAYMENT_INDEX })
    await webhook(s, evt('evt_syn_f4'), verifier('paid'))
    ok(`F4 ${tag}: the index row commits WITH the verified record (a failing separate index write cannot lose it)`, extendedTo(s, T + 50 * DAY) && s._get(M.PAYMENT_INDEX, P1)?.uid === UID)
    await s.delete(M.PAYMENT_INDEX, P1)
    await webhook(s, evt('evt_syn_f4'), verifier('paid'))
    ok(`F4 ${tag}: a replay of the verified event re-indexes a missing row`, s._get(M.PAYMENT_INDEX, P1)?.uid === UID)
  }
  {
    // ADDED (mutation follow-up): the same durability for a period verified by the reconcile sweep
    const s = await renewed(1, pro(), { native })
    s.faults.push({ op: 'create', c: M.PAYMENT_INDEX })
    await reconcile(s, verifier('paid'), T + 51 * DAY, laterSnap)
    ok(`F4 ${tag}: a reconcile-verified period commits its index row with the record (separate index write failing)`, recOf(s).currentEnd === T + 80 * DAY && s._get(M.PAYMENT_INDEX, P2pay)?.uid === UID)
  }
}
{
  // F4. a refund of an OLDER verified period stays attributable after its index row was lost
  const s = await renewed(2)
  await s.delete(M.PAYMENT_INDEX, P1)
  const w = await refund(s, refundEvt('refund.processed', { id: 'rf_f4_old', paymentId: P1, amount: 49900 }), { now: T + 52 * DAY - HOUR })
  ok('F4: without its index row the webhook cannot attribute the older payment (recorded, not guessed)', w.outcome === 'not_attributed' && !!s._get(M.REFUNDS, 'rf_f4_old'))
  const sw = await RF.reconcileRefunds(s, async (pid) => (pid === P1 ? [{ refundId: 'rf_f4_old', paymentId: P1, amount: 49900, currency: 'INR', status: 'processed' }] : []), { now: T + 52 * DAY })
  const r = recOf(s)
  ok('F4: the sweep repairs the index from the record evidence and re-checks the unattributed payment at once', sw.indexRepaired >= 1 && s._get(M.PAYMENT_INDEX, P1)?.uid === UID && r.refundCorrections?.some((c) => c.paymentId === P1 && c.kind === 'full_later_period_kept'))
  ok('F4: the later verified period is kept (an older refund never rewinds it)', r.currentEnd === T + 80 * DAY)
}
{
  // F5. totals are read inside the correction's commit: a concurrent ledger change forces a re-read
  const s = await renewed(1, pro(), { native: true })
  let once = true
  s.interfere = async (ws) => {
    if (once && ws.some((w) => w.collection === M.SUBSCRIPTIONS)) {
      once = false
      const st = s._get(M.REFUND_PAYMENTS, P1)
      s._set(M.REFUND_PAYMENTS, P1, { ...st, rows: { ...st.rows, rf_f5: { ...st.rows.rf_f5, conflictingStatus: 'failed' } } })
    }
  }
  const a = await refund(s, refundEvt('refund.processed', { id: 'rf_f5', paymentId: P1, amount: 49900 }))
  ok('F5: a conflicting status recorded concurrently is not lost: review refund_status_conflict, no revocation from stale totals', a.outcome === 'review_opened' && a.reason === 'refund_status_conflict' && recOf(s).currentEnd === T + 50 * DAY && !(recOf(s).refundCorrections ?? []).length)
  const s2 = await renewed(1, pro(), { native: true })
  let once2 = true
  s2.interfere = async (ws) => {
    if (once2 && ws.some((w) => w.collection === M.SUBSCRIPTIONS)) {
      once2 = false
      const st = s2._get(M.REFUND_PAYMENTS, P1)
      s2._set(M.REFUND_PAYMENTS, P1, { ...st, rows: { ...st.rows, rf_f5_b: { amount: 29900, status: 'processed', conflictingStatus: null } } })
    }
  }
  const b = await refund(s2, refundEvt('refund.processed', { id: 'rf_f5_a', paymentId: P1, amount: 20000 }))
  ok('F5: a refund added concurrently is counted: the partial becomes full in the same pass (revoked once, exact amount)', b.outcome === 'full_revoked' && recOf(s2).currentEnd === T + 20 * DAY && recOf(s2).refundCorrections.length === 1 && recOf(s2).refundCorrections[0].refundedAmount === 49900)
}
{
  // F6. a detected plan-facts conflict holds verification even when the review marker cannot be written
  const s = store(), port = PF.storePlanFacts(s, 'test')
  await port.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  s.faults.push({ op: 'create', c: M.PLAN_FACTS_REVIEW })
  const w = await port.record(facts('plan_syn_pro_m', { amount: 59900 }), { retrievedAt: T + DAY, provenance: prov })
  const rz = await PF.resolvePlanFacts(facts('plan_syn_pro_m', { amount: 59900 }), 'plan_syn_pro_m', port, { now: T + DAY, subscriptionId: SUB, kind: 'renewal' })
  ok('F6: the conflict is reported (conflict) although the review marker write failed; the record is not overwritten', w === 'conflict' && s._get(M.PLAN_FACTS, PF.planFactsDocId('test', 'plan_syn_pro_m')).amount === 49900)
  ok('F6: resolvePlanFacts reports the conflict (verification held)', rz.conflict === true)
}
{
  // F7. an open plan-facts review is honoured on a provider 404 and on a mismatched plan identity
  const s = store(), port = PF.storePlanFacts(s, 'test')
  await port.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  await port.record(facts('plan_syn_pro_m', { amount: 59900 }), { retrievedAt: T + DAY, provenance: prov }) // opens the review
  const nf = await PF.resolvePlanFacts('not_found', 'plan_syn_pro_m', port, { now: T + 2 * DAY, subscriptionId: SUB, kind: 'renewal' })
  const other = await PF.resolvePlanFacts(facts('plan_syn_other'), 'plan_syn_pro_m', port, { now: T + 2 * DAY, subscriptionId: SUB, kind: 'renewal' })
  ok('F7: a 404 with an open review → conflict (held); a 404 still never substitutes the record', nf.conflict === true && nf.plan === 'not_found' && nf.source === 'live')
  ok('F7: a live plan of another identity with an open review → conflict (held)', other.conflict === true)
  const clean = PF.storePlanFacts(store(), 'test')
  const nf2 = await PF.resolvePlanFacts('not_found', 'plan_syn_pro_m', clean, { now: T, subscriptionId: SUB, kind: 'renewal' })
  ok('F7: without a review a 404 is unchanged (no conflict)', nf2.conflict === false)
  const broken = store(); broken.faults.push({ op: 'get', c: M.PLAN_FACTS_REVIEW })
  const nf3 = await PF.resolvePlanFacts('not_found', 'plan_syn_pro_m', PF.storePlanFacts(broken, 'test'), { now: T, subscriptionId: SUB, kind: 'renewal' })
  ok('F7: an unreadable review state on a 404 fails closed (held)', nf3.conflict === true)
  const q = PP.periodClaim(pro(), W.reconcileSubscription(pro(), snapOf(), NOW, { env: ENV }).next, { env: ENV }).query
  const q2 = { ...q, recordedAmountPaise: 49900, expectedAmountPaise: 49900 }
  const inv = { id: 'inv_syn_f7', status: 'paid', subscriptionId: SUB, paymentId: 'pay_syn_f7', amountPaid: 49900, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd }
  const pay = { id: 'pay_syn_f7', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_syn_f7', amount: 49900, currency: 'INR', amountRefunded: 0 }
  const snap = { subscriptionId: SUB, uid: UID, planId: 'plan_syn_pro_m' }
  const held = PP.evaluatePeriodPayment(q2, snap, [inv], pay, T, nf.plan, { source: nf.source, conflict: nf.conflict })
  const free = PP.evaluatePeriodPayment(q2, snap, [inv], pay, T, nf2.plan, { source: nf2.source, conflict: nf2.conflict })
  ok('F7: with the review open the claim does not verify on the recorded amount (without it, it would)', held.status !== 'verified' && free.status === 'verified')
}
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  // F8. refund audits are written in the correction's own commit
  const s = await renewed(1, pro(), { native })
  s.faults.push({ op: 'create', c: M.AUDIT_LOG })
  const f = await refund(s, refundEvt('refund.processed', { id: 'rf_f8', paymentId: P1, amount: 49900 }))
  const audits = s._all(M.AUDIT_LOG).filter((a) => a.data.action === 'billing.refund_applied' && a.data.meta.paymentId === P1)
  ok(`F8 ${tag}: the correction and its audit are durable together (a failing separate audit write cannot lose it)`, f.outcome === 'full_revoked' && audits.length === 1 && audits[0].data.meta.outcome === 'full_revoked' && audits[0].data.meta.currentEnd === T + 20 * DAY)
  const s2 = await renewed(1, pro(), { native })
  s2.faults.push({ op: native ? 'commit' : 'set', c: M.SUBSCRIPTIONS, err: new Error('synthetic crash during the correction commit') })
  let crashed = false
  try { await refund(s2, refundEvt('refund.processed', { id: 'rf_f8b', paymentId: P1, amount: 49900 })) } catch { crashed = true }
  const none = s2._all(M.AUDIT_LOG).filter((a) => a.data.action === 'billing.refund_applied').length
  const again = await refund(s2, refundEvt('refund.processed', { id: 'rf_f8b', paymentId: P1, amount: 49900 }, 'evt_rf_retry_f8b'))
  const after = s2._all(M.AUDIT_LOG).filter((a) => a.data.action === 'billing.refund_applied').length
  ok(`F8 ${tag}: a crash in the commit leaves neither correction nor audit; the retry applies both exactly once`, crashed && none === 0 && again.outcome === 'full_revoked' && after === 1 && recOf(s2).refundCorrections.length === 1)
  const s3 = await renewed(1, pro(), { native })
  await refund(s3, refundEvt('refund.processed', { id: 'rf_f8c', paymentId: P1, amount: 20000 }))
  s3.faults.push({ op: 'create', c: M.AUDIT_LOG })
  const k = await RF.resolveRefundReview(s3, { uid: UID, paymentId: P1, resolution: 'keep_access', operator: 'fb-opsAA', reason: 'goodwill confirmed by owner' }, { now: NOW + 2 * DAY })
  const ra = s3._all(M.AUDIT_LOG).filter((a) => a.data.action === 'billing.refund_review_resolved')
  ok(`F8 ${tag}: a review resolution and its audit commit together`, k.status === 'resolved' && ra.length === 1 && recOf(s3).refundReview.resolvedAt != null)
}
{
  // F9. the paused-billing procedure describes the actual refund and renewal behaviour
  const fs = await import('node:fs')
  const doc = fs.readFileSync(path.join(ROOT, 'docs/trustseal/paused-billing-pending-payments.md'), 'utf8')
  ok('F9: the doc no longer claims refunds cause no mutation or are never revoked automatically', !/Refund events are not subscription events: acknowledged, no mutation/.test(doc) && !/the period is not revoked automatically/.test(doc))
  ok('F9: the doc describes automatic full-refund revocation, refund reviews and verified renewals', /revokes that period automatically/.test(doc) && /no 3-day grace/.test(doc) && /refund review/.test(doc) && /verified payment evidence/.test(doc) && /later, distinct period/.test(doc))
}
{
  // F10. coverage is never complete while renewable records lack a plan id (without an approved disposition)
  const s = store()
  s._set(M.SUBSCRIPTIONS, 'u_f10_a', { id: 'u_f10_a', status: 'active', razorpayPlanId: 'plan_syn_pro_m' })
  s._set(M.SUBSCRIPTIONS, 'u_f10_b', { id: 'u_f10_b', status: 'created', razorpayPlanId: null })
  const port = PF.storePlanFacts(s, 'test')
  await port.record(facts('plan_syn_pro_m'), { retrievedAt: T, provenance: prov })
  const inv = await PF.inventoryPlanFacts(s, port)
  ok('F10: inventory with a record lacking a plan id → not complete', inv.withoutPlanId === 1 && inv.complete === false && inv.withoutPlanIdApproved === 0)
  const ok1 = await PF.inventoryPlanFacts(s, port, { withoutPlanIdDisposition: { approvedCount: 1, approvedBy: 'owner', reason: 'checkout never completed' } })
  const short = await PF.inventoryPlanFacts(s, port, { withoutPlanIdDisposition: { approvedCount: 0, approvedBy: 'owner', reason: 'none expected' } })
  const anon = await PF.inventoryPlanFacts(s, port, { withoutPlanIdDisposition: { approvedCount: 5, approvedBy: '', reason: 'x' } })
  ok('F10: an explicit owner-approved disposition covering them allows completeness; an insufficient or anonymous one does not', ok1.complete === true && ok1.withoutPlanIdApproved === 1 && short.complete === false && anon.complete === false)
  const dr = await PF.planFactsDryRun(s, { serverMode: 'test' })
  const dr2 = await PF.planFactsDryRun(s, { serverMode: 'test', withoutPlanIdDisposition: { approvedCount: 1, approvedBy: 'owner', reason: 'checkout never completed' } })
  ok('F10: the counts-only dry run applies the same rule', dr.complete === false && dr.withoutPlanId === 1 && dr2.complete === true)
}

// ══ INDEPENDENT-REVIEW FIXES (X48–X49) ══════════════════════════════════════════════════════════
// ADDED 2026-12-23: checks for the independent review's confirmed findings 2 and 3. Additive only.
{
  // X48. contradictory terminal statuses for one refund → review, never decided automatically
  const s = await renewed(1)
  const r0 = recOf(s)
  const a = await refund(s, refundEvt('refund.failed', { id: 'rfnd_syn_cf', paymentId: P1, amount: 49900 }))
  ok('X48: a failed refund changes nothing', a.outcome === 'no_processed_refund' && JSON.stringify(recOf(s)) === JSON.stringify(r0))
  const b = await refund(s, refundEvt('refund.processed', { id: 'rfnd_syn_cf', paymentId: P1, amount: 49900 }))
  ok('X48: a later "processed" for a refund already reported failed → review refund_status_conflict; period kept, not revoked', b.outcome === 'review_opened' && recOf(s).refundReview?.reason === 'refund_status_conflict' && recOf(s).currentEnd === T + 50 * DAY && s._get(M.REFUNDS, 'rfnd_syn_cf').conflictingStatus === 'processed')
}
{
  // X49. a finished operationId reused for a DIFFERENT pending claim → conflict, not a misleading duplicate
  const s = store(pro())
  const last = await exhaust(s, verifier('down'))
  const first = await recheck(s, verifier('paid'), last + DAY, { operationId: 'op_syn_fs_x49' })
  const replay = await recheck(s, verifier('paid'), last + DAY + HOUR, { operationId: 'op_syn_fs_x49' })
  ok('X49: a replay after success (nothing pending) is still a duplicate of the first outcome', first.outcome === 'verified' && replay.status === 'duplicate' && replay.previous?.outcome === 'verified')
  const okRec = recOf(s)
  s._set(M.SUBSCRIPTIONS, UID, { ...okRec, periodPending: { kind: 'change', subscriptionId: SUB, state: 'pending', reason: 'plan_change_hold', tier: 'business', interval: 'monthly', planId: 'plan_syn_bus_m', periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY + HOUR, eventId: null, invoiceId: null, paymentId: null, attempts: 0, firstAt: last + DAY, lastAt: last + DAY } })
  const replay2 = await recheck(s, verifier('paid'), last + DAY + 2 * HOUR, { operationId: 'op_syn_fs_x49' })
  ok('X49: a replay while only a plan-change hold is recorded is still a duplicate (a change hold is not a payment claim)', replay2.status === 'duplicate' && replay2.previous?.outcome === 'verified')
  s._set(M.SUBSCRIPTIONS, UID, okRec)
  await reconcile(s, verifier('down'), T + 51 * DAY, snapOf({ currentStart: T + 50 * DAY, currentEnd: T + 80 * DAY }))
  const p = recOf(s).periodPending
  const reused = await recheck(s, verifier('paid'), T + 51 * DAY + HOUR, { operationId: 'op_syn_fs_x49' }, snapOf({ currentStart: T + 50 * DAY, currentEnd: T + 80 * DAY }))
  ok('X49: the same id once the record carries a new claim → refused operation_id_conflict (audited), record unchanged', p?.periodEnd === T + 80 * DAY && reused.status === 'refused' && reused.refusal === 'operation_id_conflict' && recOf(s).currentEnd === T + 50 * DAY && s._all(M.AUDIT_LOG).some((x) => x.data.action === 'billing.period_recheck_refused'))
}
// ══ MUTATION-GAP CLOSERS (X43–X46) ══════════════════════════════════════════════════════════════
// ADDED 2026-12-23: four checks for gaps the final mutation run (F1, F16, F17, F23) found surviving.
// Additive only; no existing check was changed.
{
  // X43. the LOCAL (non-production) port also rejects a stale version and recomputes
  const s = store({ id: 'doc1', n: 1 })
  const seen = []
  const r = await AT.commitWithRetry(s, [{ collection: M.SUBSCRIPTIONS, id: 'doc1' }], ([d], attempt) => {
    seen.push(d.n)
    if (attempt === 1) s._set(M.SUBSCRIPTIONS, 'doc1', { id: 'doc1', n: 5 }) // a racing writer between read and commit
    return { writes: [{ collection: M.SUBSCRIPTIONS, id: 'doc1', data: { id: 'doc1', n: d.n + 10 } }], result: attempt }
  }, { label: 'x43' })
  ok('X43 [local CAS]: a write between read and commit is detected → re-read, recomputed, no lost update', r.committed && r.native === false && r.attempts === 2 && seen.join() === '1,5' && s._get(M.SUBSCRIPTIONS, 'doc1').n === 15)
}
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  // X44. the operator's lease was taken over while its provider call was in flight → it commits nothing
  {
    const s = store(pro(), { native })
    const last = await exhaust(s, verifier('down'))
    const before = clone(recOf(s))
    const v = verifier('paid'), h = v.hold()
    const pr = recheck(s, v, last + DAY, { operationId: 'op_syn_fs_x44' + native })
    await h.reached
    const o = s._get(M.OPERATOR_OPS, 'op_op_syn_fs_x44' + native)
    s._set(M.OPERATOR_OPS, o.id ?? 'op_op_syn_fs_x44' + native, { ...o, claimToken: 'tok_syn_other_instance', takeovers: (o.takeovers ?? 0) + 1 })
    h.release()
    const res = await pr
    ok(`X44 ${tag}: an operator whose lease was taken over commits nothing (record unchanged, the new holder keeps the operation)`, res.status === 'duplicate' && JSON.stringify(recOf(s)) === JSON.stringify(before) && s._get(M.OPERATOR_OPS, 'op_op_syn_fs_x44' + native).claimToken === 'tok_syn_other_instance')
  }
  // X45. a refund review opened while the operator's check was in flight blocks the new period
  {
    const s = store(pro(), { native })
    const last = await exhaust(s, verifier('down'))
    const v = verifier('paid'), h = v.hold()
    const pr = recheck(s, v, last + DAY, { operationId: 'op_syn_fs_x45' + native })
    await h.reached
    const cur = recOf(s)
    s._set(M.SUBSCRIPTIONS, UID, { ...cur, refundReview: { subscriptionId: SUB, paymentId: 'pay_syn_x45', invoiceId: null, reason: 'partial_refund', refundedAmount: 100, paymentAmount: 49900, refundIds: ['rfnd_syn_x45'], openedAt: last + DAY, source: 'webhook', resolvedAt: null, resolvedBy: null, resolution: null }, updatedAt: last + DAY })
    h.release()
    const res = await pr
    ok(`X45 ${tag}: the operator's result is recomputed from the fresh record → open refund review: not verified, period not extended, review kept`, res.outcome !== 'verified' && recOf(s).currentEnd === T + 20 * DAY && recOf(s).refundReview?.resolvedAt === null && recOf(s).periodPending?.reason === 'refund_review_open')
  }
}
{
  // X46. a full refund of an UPGRADE period is never auto-revoked, even when the tier and plan checks pass
  const s = await renewed(1, biz())
  const r0 = recOf(s)
  const up = (e) => (e && e.paymentId === P1 ? { ...e, kind: 'upgrade', previousPlan: null } : e)
  s._set(M.SUBSCRIPTIONS, UID, { ...r0, lastPeriodVerified: up(r0.lastPeriodVerified), verifiedPeriods: r0.verifiedPeriods.map(up) })
  const f = await refund(s, refundEvt('refund.processed', { id: 'rfnd_syn_x46', paymentId: P1, amount: PRICE.plan_syn_bus_m }))
  ok('X46: a full refund of an upgrade period → review (attribution_unclear); no automatic Business → Pro, period not shortened', f.outcome === 'review_opened' && recOf(s).refundReview?.reason === 'attribution_unclear' && recOf(s).currentEnd === T + 50 * DAY && recOf(s).plan === 'business')
}

// ══ PR #138 SECOND CORRECTIVE PASS (2026-12-23): N1, N2, N3, N4, N5, N10, R1 — ALL ADDED ══════════
const SP_P3 = snapOf({ currentStart: T + 80 * DAY, currentEnd: T + 110 * DAY }) // a third paid period (after P2)
const P3pay = payIdFor(T + 110 * DAY)
const audits = (s, action) => s._all(M.AUDIT_LOG).filter((a) => a.data.action === action)

// ── N10. missing Razorpay fields: retryable unavailable, never a permanent mismatch, never a grant ──
{
  const q = { uid: UID, subscriptionId: SUB, kind: 'renewal', razorpayPlanId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', pricing: 'plan', catalogAmountPaise: 49900, recordedAmountPaise: null, expectedAmountPaise: null, periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, invoiceId: null, paymentId: null }
  const plan = { id: 'plan_syn_pro_m', amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1 }
  const snap = { subscriptionId: SUB, uid: UID, planId: 'plan_syn_pro_m' }
  const inv = { id: 'inv_n10', status: 'paid', subscriptionId: SUB, paymentId: 'pay_n10', amountPaid: 49900, currency: 'INR', billingStart: q.periodStart, billingEnd: q.periodEnd }
  const pay = { id: 'pay_n10', entity: 'payment', status: 'captured', captured: true, invoiceId: 'inv_n10', amount: 49900, currency: 'INR', amountRefunded: 0 }
  const ev = (o = {}) => PP.evaluatePeriodPayment(q, { ...snap, ...(o.snap ?? {}) }, [{ ...inv, ...(o.inv ?? {}) }], { ...pay, ...(o.pay ?? {}) }, T, plan)
  ok('N10: control — complete evidence verifies', ev().status === 'verified')
  const missing = [
    ['subscription plan id', { snap: { planId: null } }, 'subscription_plan_missing'],
    ['subscription plan id (empty)', { snap: { planId: '' } }, 'subscription_plan_missing'],
    ['payment invoice id', { pay: { invoiceId: null } }, 'payment_invoice_missing'],
    ['payment id', { pay: { id: null } }, 'payment_id_missing'],
    ['payment currency', { pay: { currency: null } }, 'payment_currency_missing'],
    ['payment amount', { pay: { amount: null } }, 'payment_amount_missing'],
    ['payment amount (undefined)', { pay: { amount: undefined } }, 'payment_amount_missing'],
    ['invoice currency', { inv: { currency: null } }, 'invoice_currency_missing'],
    ['invoice amount', { inv: { amountPaid: null } }, 'invoice_amount_missing'],
  ]
  for (const [what, o, reason] of missing) {
    const c = ev(o)
    ok(`N10: missing ${what} → unavailable (${reason}), not a mismatch`, c.status === 'unavailable' && c.reason === reason)
  }
  const contradictions = [
    ['a different plan id', { snap: { planId: 'plan_syn_pro_y' } }, 'plan'],
    ['another invoice on the payment', { pay: { invoiceId: 'inv_other' } }, 'payment_invoice_link'],
    ['a wrong currency', { pay: { currency: 'USD' } }, 'currency'],
    ['a wrong amount', { pay: { amount: 100 } }, null],
    ['a refunded payment', { pay: { amountRefunded: 100 } }, 'payment_refunded'],
    ['a refunded status', { pay: { status: 'refunded' } }, 'payment_failed_or_refunded'],
  ]
  for (const [what, o, reason] of contradictions) {
    const c = ev(o)
    ok(`N10: a real contradiction (${what}) is still a mismatch`, c.status === 'mismatch' && (reason == null || c.reason === reason))
  }
  // an incomplete provider response, then a complete one on retry
  for (const [what, o] of missing.slice(0, 6)) {
    const s = store(pro())
    let complete = false
    const v = { verify: async (qq) => {
      const base = verifier('paid')
      const c = await base.verify(qq)
      if (complete || c.status !== 'verified') return c
      const pid = payIdFor(qq.periodEnd), iid = 'inv_syn_' + S(qq.periodEnd)
      const i = { id: iid, status: 'paid', subscriptionId: qq.subscriptionId, paymentId: pid, amountPaid: 49900, currency: 'INR', billingStart: qq.periodStart, billingEnd: qq.periodEnd }
      const p = { id: pid, entity: 'payment', status: 'captured', captured: true, invoiceId: iid, amount: 49900, currency: 'INR', amountRefunded: 0 }
      return PP.evaluatePeriodPayment(qq, { subscriptionId: qq.subscriptionId, uid: qq.uid, planId: qq.razorpayPlanId, ...(o.snap ?? {}) }, [{ ...i, ...(o.inv ?? {}) }], { ...p, ...(o.pay ?? {}) }, T, plan)
    } }
    await reconcile(s, v, NOW)
    const r1 = recOf(s)
    ok(`N10: incomplete response (${what}) → pending (retried), not a mismatch; nothing granted or extended`, r1.periodPending?.state === 'pending' && r1.currentEnd === T + 20 * DAY && !r1.lastPeriodVerified)
    complete = true
    await reconcile(s, v, NOW + DAY)
    ok(`N10: a complete response on retry (${what}) → verified and extended`, extendedTo(s, T + 50 * DAY))
  }
}

// ── N3. unreadable plan-review state fails closed on every path ──────────────────────────────────
{
  const PFID = (id) => PF.planFactsDocId('test', id)
  const port = (s) => PF.storePlanFacts(s, 'test')
  const live = facts('plan_syn_pro_m')
  const ctx = { now: T, subscriptionId: SUB, kind: 'renewal' }
  const run = async (lv, faults, seed) => { const s = store(); if (seed) seed(s); s.faults.push(...faults); return PF.resolvePlanFacts(lv, 'plan_syn_pro_m', port(s), ctx) }
  ok('N3: control — live success, clean store → no conflict (recorded)', (await run(live, [])).conflict === false)
  ok('N3: live success + review-marker read failure → conflict (fail closed)', (await run(live, [{ op: 'get', c: M.PLAN_FACTS_REVIEW }])).conflict === true)
  ok('N3: live success + record write failure → conflict (fail closed)', (await run(live, [{ op: 'create', c: M.PLAN_FACTS }])).conflict === true)
  ok('N3: live success + conflicting record + review write failure → still a conflict (F6)', (await run(facts('plan_syn_pro_m', { amount: 1 }), [{ op: 'create', c: M.PLAN_FACTS_REVIEW }], (s) => s._set(M.PLAN_FACTS, PFID('plan_syn_pro_m'), { planId: 'plan_syn_pro_m', mode: 'test', amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1, retrievedAt: T, source: 'razorpay_plan_api', provenance: prov }))).conflict === true)
  ok('N3: live success + an existing review marker → conflict', (await run(live, [], (s) => s._set(M.PLAN_FACTS_REVIEW, PFID('plan_syn_pro_m'), { planId: 'plan_syn_pro_m', reason: 'facts_differ' }))).conflict === true)
  ok('N3: live incomplete facts (invalid) + a review marker → conflict; + an unreadable marker → conflict; clean → no conflict',
    (await run(facts('plan_syn_pro_m', { amount: null }), [], (s) => s._set(M.PLAN_FACTS_REVIEW, PFID('plan_syn_pro_m'), { planId: 'plan_syn_pro_m', reason: 'facts_differ' }))).conflict === true &&
    (await run(facts('plan_syn_pro_m', { amount: null }), [{ op: 'get', c: M.PLAN_FACTS_REVIEW }])).conflict === true &&
    (await run(facts('plan_syn_pro_m', { amount: null }), [])).conflict === false)
  ok('N3: transient live failure + marker read failure → conflict (fail closed)', (await run('error', [{ op: 'get', c: M.PLAN_FACTS_REVIEW }])).conflict === true && (await run(null, [{ op: 'get', c: M.PLAN_FACTS_REVIEW }])).conflict === true)
  ok('N3: transient live failure + record read failure → conflict', (await run('error', [{ op: 'get', c: M.PLAN_FACTS }])).conflict === true)
  ok('N3: not_found + marker read failure → conflict', (await run('not_found', [{ op: 'get', c: M.PLAN_FACTS_REVIEW }])).conflict === true)
  ok('N3: plan id mismatch + marker read failure → conflict', (await run(facts('plan_syn_other'), [{ op: 'get', c: M.PLAN_FACTS_REVIEW }])).conflict === true)
  const throwing = { mode: 'test', async read() { throw new Error('boom') }, async record() { throw new Error('boom') } }
  ok('N3: a port that throws (read or write) → conflict on every path',
    (await PF.resolvePlanFacts(live, 'plan_syn_pro_m', throwing, ctx)).conflict === true && (await PF.resolvePlanFacts('error', 'plan_syn_pro_m', throwing, ctx)).conflict === true &&
    (await PF.resolvePlanFacts('not_found', 'plan_syn_pro_m', throwing, ctx)).conflict === true)
  // end to end: payment evidence alone never bypasses an unreadable plan-facts review
  const s = store(pro())
  const base = verifier('paid')
  const v = { verify: async (qq, vctx) => {
    const f = await PF.resolvePlanFacts(facts(qq.razorpayPlanId), qq.razorpayPlanId, vctx?.planFacts, { now: T, subscriptionId: qq.subscriptionId, kind: qq.kind })
    const c = await base.verify(qq)
    return f.conflict ? { status: 'unavailable', reason: 'plan_facts_conflict' } : c
  } }
  s.faults.push({ op: 'get', c: M.PLAN_FACTS_REVIEW })
  await reconcile(s, v, NOW)
  ok('N3: end to end — a store failure on the review marker keeps the renewal pending (plan_facts_conflict), not extended', recOf(s).periodPending?.reason === 'plan_facts_conflict' && recOf(s).currentEnd === T + 20 * DAY)
  await reconcile(s, v, NOW + DAY)
  ok('N3: end to end — once the store reads again the same claim verifies (the failure never became a clear result or a mismatch)', extendedTo(s, T + 50 * DAY))
}

// ── R1. every refund-review reason followed by a legitimate paid renewal ──────────────────────────
{
  const review = (o) => ({ subscriptionId: SUB, paymentId: P1, invoiceId: null, refundedAmount: 20000, paymentAmount: 49900, refundIds: ['rf_r1'], periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, openedAt: NOW, source: 'webhook', resolvedAt: null, resolvedBy: null, resolution: null, ...o })
  const later = async (s) => { const v = verifier('paid'); await reconcile(s, v, T + 51 * DAY, laterSnap); return v }
  const cases = [
    ['partial_refund', {}, 'payment'],
    ['restore_point_unproven', { refundedAmount: 49900 }, 'payment'],
    ['previous_period_refunded', { refundedAmount: 49900 }, 'payment'],
    ['subscription_changed', { subscriptionId: 'sub_syn_old', refundedAmount: 49900 }, 'payment'],
    ['attribution_unclear', { refundedAmount: 49900 }, 'subscription'],
    ['refund_status_conflict', {}, 'subscription'],
    ['first_payment_period_unknown', { paymentId: 'pay_syn_first', periodStart: null, periodEnd: null, refundedAmount: 49900 }, 'subscription'],
    ['first_payment_period_unknown (a period recorded anyway)', { reason: 'first_payment_period_unknown', paymentId: 'pay_syn_first', refundedAmount: 49900 }, 'subscription'],
    ['partial_refund (period unknown)', { reason: 'partial_refund', periodStart: null, periodEnd: null }, 'subscription'],
    ['partial_refund (stored scope subscription)', { reason: 'partial_refund', scope: 'subscription' }, 'subscription'],
  ]
  for (const [label, o, scope] of cases) {
    const reason = o.reason ?? label
    const s = await renewed(1)
    const rv = review({ reason, ...o })
    s._set(M.SUBSCRIPTIONS, UID, { ...recOf(s), refundReview: rv })
    ok(`R1 ${label}: derived scope is ${scope}`, PP.refundReviewScope(rv) === scope)
    const v = await later(s)
    const r = recOf(s)
    if (scope === 'payment') {
      ok(`R1 ${label}: a later, distinct, independently verified paid period is granted on its own evidence (one provider check)`, v.calls.length === 1 && r.currentEnd === T + 80 * DAY && r.lastPeriodVerified?.paymentId === P2pay)
    } else {
      ok(`R1 ${label}: an integrity conflict holds the later period (no provider call, pending refund_review_open, not extended)`, v.calls.length === 0 && r.currentEnd === T + 50 * DAY && r.periodPending?.reason === 'refund_review_open')
    }
    ok(`R1 ${label}: the review stays open and unchanged; the refunded period is never extended or shortened by guessing`, JSON.stringify(r.refundReview) === JSON.stringify(rv) && r.verifiedPeriods.find((x) => x.paymentId === P1)?.periodEnd === T + 50 * DAY && !(r.refundCorrections ?? []).length)
    if (scope === 'subscription' && rv.subscriptionId === SUB) {
      // the audited owner-resolution workflow (the route stays disabled; the library takes only a verified identity)
      const forged = await RF.resolveRefundReview(s, { uid: UID, paymentId: rv.paymentId, resolution: 'keep_access', operator: 'Owner Name', reason: 'goodwill confirmed by owner' }, { now: T + 52 * DAY })
      ok(`R1 ${label}: a caller-supplied operator name is refused (only the verified fb-<uid> identity is accepted)`, forged.status === 'refused' && forged.refusal === 'invalid_request' && recOf(s).refundReview.resolvedAt === null)
      const k = await RF.resolveRefundReview(s, { uid: UID, paymentId: rv.paymentId, resolution: 'keep_access', operator: 'fb-opsAA', reason: 'goodwill confirmed by owner' }, { now: T + 52 * DAY })
      const au = audits(s, 'billing.refund_review_resolved').find((a) => a.data.meta.paymentId === rv.paymentId)
      ok(`R1 ${label}: owner resolution is audited with the request, decision and outcome`, k.status === 'resolved' && recOf(s).refundReview.resolvedBy === 'operator:fb-opsAA' && au?.data.actor === 'operator:fb-opsAA' && au.data.meta.outcome === 'resolved' && au.data.meta.review?.reason === reason && au.data.meta.review?.scope === 'subscription')
      const v2 = await later(s)
      ok(`R1 ${label}: after the owner resolved it, the legitimate paid renewal is verified on its own evidence`, v2.calls.length === 1 && recOf(s).currentEnd === T + 80 * DAY)
    }
  }
  // the refunded payment itself never verifies anything, whatever the scope
  {
    const s = await renewed(1)
    s._set(M.SUBSCRIPTIONS, UID, { ...recOf(s), refundReview: review({ reason: 'restore_point_unproven', refundedAmount: 49900 }) })
    const base = verifier('paid')
    const sneaky = { verify: async (qq) => { const c = await base.verify(qq); return c.status === 'verified' ? { ...c, evidence: { ...c.evidence, paymentId: P1 } } : c } }
    await reconcile(s, sneaky, T + 51 * DAY, laterSnap)
    ok('R1: evidence naming the refunded payment under a payment-scope review never verifies a period', recOf(s).currentEnd === T + 50 * DAY)
    const s2 = await renewed(1)
    s2._set(M.SUBSCRIPTIONS, UID, { ...recOf(s2), refundReview: review({ reason: 'restore_point_unproven', refundedAmount: 49900 }) })
    await reconcile(s2, verifier('refunded'), T + 51 * DAY, laterSnap)
    ok('R1: a later period whose own payment is refunded is not granted under a payment-scope review', recOf(s2).currentEnd === T + 50 * DAY)
    const s3 = await renewed(1)
    s3._set(M.SUBSCRIPTIONS, UID, { ...recOf(s3), refundReview: review({ reason: 'restore_point_unproven', refundedAmount: 49900 }) })
    const v3 = verifier('paid')
    await reconcile(s3, v3, T + 41 * DAY, snapOf({ currentStart: T + 40 * DAY, currentEnd: T + 80 * DAY }))
    ok('R1: a claim overlapping the refunded period stays held under a payment-scope review (no provider call)', v3.calls.length === 0 && recOf(s3).currentEnd === T + 50 * DAY)
  }
  // a real full refund without a proven restore point: revoke_period is refused (no guessed restore date), audited
  {
    const s = await renewed(1)
    const r0 = recOf(s)
    s._set(M.SUBSCRIPTIONS, UID, { ...r0, verifiedPeriods: r0.verifiedPeriods.map((x) => { const y = { ...x }; delete y.previousEnd; return y }) })
    await refund(s, refundEvt('refund.processed', { id: 'rf_r1_rv', paymentId: P1, amount: 49900 }))
    const rv = await RF.resolveRefundReview(s, { uid: UID, paymentId: P1, resolution: 'revoke_period', operator: 'fb-opsAA', reason: 'owner asked to revoke' }, { now: NOW + 2 * DAY })
    ok('R1: revoke_period without a proven restore point is refused (never a guessed restore date); the review stays open; refusal audited',
      rv.status === 'refused' && rv.refusal === 'cannot_revoke' && recOf(s).refundReview?.resolvedAt === null && recOf(s).currentEnd === T + 50 * DAY &&
      audits(s, 'billing.refund_review_refused').some((a) => a.data.meta.outcome === 'cannot_revoke' && a.data.actor === 'operator:fb-opsAA'))
    const none = await RF.resolveRefundReview(s, { uid: UID, paymentId: 'pay_syn_none', resolution: 'keep_access', operator: 'fb-opsAA', reason: 'no such review' }, { now: NOW + 2 * DAY })
    ok('R1: a resolution of a review that does not exist is refused and audited', none.refusal === 'no_open_review' && audits(s, 'billing.refund_review_refused').some((a) => a.data.meta.outcome === 'no_open_review'))
  }
  {
    const fs = await import('node:fs')
    const oa = fs.readFileSync(path.join(ROOT, 'lib/billing/operator-access.ts'), 'utf8')
    const route = fs.readFileSync(path.join(ROOT, 'app/api/admin/billing/refund-review/route.ts'), 'utf8')
    ok('R1: the operator resolution route stays disabled by default and passes only the verified operator identity', /export const OPERATOR_BILLING_ROUTES_ENABLED(: boolean)? = false\b/.test(oa) && /if \(!OPERATOR_BILLING_ROUTES_ENABLED\)/.test(route) && /operator: op\.operator/.test(route) && !/body\.operator/.test(route))
  }
}

// ── N4. several refund reviews: a stronger conflict on another payment is never discarded ─────────
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  const s = await renewed(2, pro(), { native })
  ok(`N4 ${tag}: setup — two verified renewals (P1, P2)`, recOf(s).currentEnd === T + 80 * DAY && recOf(s).verifiedPeriods.length === 2)
  const a = await refund(s, refundEvt('refund.processed', { id: 'rf_n4_p1', paymentId: P1, amount: 20000 }))
  const primary = clone(recOf(s).refundReview)
  ok(`N4 ${tag}: P1 partial refund → a payment-scope review (primary)`, a.outcome === 'review_opened' && primary.paymentId === P1 && primary.reason === 'partial_refund' && primary.scope === 'payment')
  await refund(s, refundEvt('refund.processed', { id: 'rf_n4_p2', paymentId: P2, amount: 100 }))
  const b = await refund(s, refundEvt('refund.failed', { id: 'rf_n4_p2', paymentId: P2, amount: 100 }))
  const r = recOf(s)
  const second = (r.refundReviews ?? []).find((x) => x.paymentId === P2)
  ok(`N4 ${tag}: P2 contradictory refund statuses → a SECOND review is kept (never discarded), subscription-wide`, (b.outcome === 'review_opened' || b.outcome === 'review_updated') && second?.reason === 'refund_status_conflict' && second.scope === 'subscription' && second.resolvedAt === null)
  ok(`N4 ${tag}: the first review is unchanged`, JSON.stringify(r.refundReview) === JSON.stringify(primary))
  const v = verifier('paid')
  await reconcile(s, v, T + 81 * DAY, SP_P3)
  ok(`N4 ${tag}: P3 stays pending — the P2 conflict affects subscription integrity (no provider call, not extended)`, v.calls.length === 0 && recOf(s).currentEnd === T + 80 * DAY && recOf(s).periodPending?.reason === 'refund_review_open')
  const again = await refund(s, refundEvt('refund.failed', { id: 'rf_n4_p2', paymentId: P2, amount: 100 }, 'evt_rf_n4_dup'))
  ok(`N4 ${tag}: the same conflict again is idempotent (one review per payment)`, again.outcome === 'already_applied' && (recOf(s).refundReviews ?? []).filter((x) => x.paymentId === P2).length === 1)
  const k = await RF.resolveRefundReview(s, { uid: UID, paymentId: P2, resolution: 'keep_access', operator: 'fb-opsAA', reason: 'owner confirmed the P2 refund failed' }, { now: T + 82 * DAY })
  ok(`N4 ${tag}: the second review is resolved on its own (in place); the P1 review stays open`, k.status === 'resolved' && recOf(s).refundReviews.find((x) => x.paymentId === P2).resolvedAt === T + 82 * DAY && recOf(s).refundReview.resolvedAt === null)
  const v2 = verifier('paid')
  await reconcile(s, v2, T + 83 * DAY, SP_P3)
  ok(`N4 ${tag}: then P3 (distinct, later than the partially refunded P1 period) verifies on its own evidence`, v2.calls.length === 1 && recOf(s).currentEnd === T + 110 * DAY && recOf(s).lastPeriodVerified?.paymentId === P3pay)
}
{
  // a weaker second review (payment scope) is kept too, and holds only its own period
  const s = await renewed(2)
  await refund(s, refundEvt('refund.processed', { id: 'rf_n4w_1', paymentId: P1, amount: 20000 }))
  await refund(s, refundEvt('refund.processed', { id: 'rf_n4w_2', paymentId: P2, amount: 20000 }))
  const two = recOf(s).refundReviews?.find((x) => x.paymentId === P2)
  ok('N4: a second partial review is stored beside the first (payment scope)', two?.reason === 'partial_refund' && two.scope === 'payment' && recOf(s).refundReview.paymentId === P1)
  ok('N4: each payment-scope review holds its own period; a claim after both verifies',
    PP.refundReviewBlocks(recOf(s), { subscriptionId: SUB, periodStart: T + 50 * DAY, periodEnd: T + 80 * DAY }) === true &&
    PP.refundReviewBlocks(recOf(s), { subscriptionId: SUB, periodStart: T + 80 * DAY, periodEnd: T + 110 * DAY }) === false)
  const full = await refund(s, refundEvt('refund.processed', { id: 'rf_n4w_3', paymentId: P2, amount: 29900 }))
  ok('N4: the second review becoming full closes IT (became_full) — the first stays open', full.outcome === 'full_revoked' && recOf(s).refundReviews.find((x) => x.paymentId === P2).resolution === 'became_full' && recOf(s).refundReview.resolvedAt === null && recOf(s).currentEnd === T + 50 * DAY)
  const legacy = { ...recOf(s), refundReview: { ...recOf(s).refundReview } }
  delete legacy.refundReview.scope
  ok('N4/R1: a legacy review without a stored scope derives it (partial with a known period → payment)', PP.refundReviewScope(legacy.refundReview) === 'payment')
}

// ── N1. a refund that lands between the payment read and the renewal commit ───────────────────────
const stateWith = (pid, status, amount = 49900) => ({ paymentId: pid, rows: { rf_n1_x: { amount, status, conflictingStatus: null } }, updatedAt: NOW })
for (const native of [false, true]) {
  const tag = native ? '[native CAS]' : '[local CAS]'
  for (const [label, type] of [['processed', 'refund.processed'], ['pending', 'refund.created']]) {
    // payment read (held verifier) → refund recorded → renewal commit
    const s = await renewed(1, pro(), { native })
    const v = verifier('paid'), h = v.hold()
    const pr = reconcile(s, v, T + 51 * DAY, laterSnap)
    await h.reached
    const w = await refund(s, refundEvt(type, { id: 'rf_n1_' + label, paymentId: P2pay, amount: 49900 }), { now: T + 51 * DAY })
    h.release()
    await pr
    const r = recOf(s)
    ok(`N1 ${tag}: payment read → ${label} refund → renewal commit: the new period is NOT granted (pending payment_refund_detected)`, w.outcome === 'not_attributed' && r.currentEnd === T + 50 * DAY && r.lastPeriodVerified?.paymentId === P1 && r.periodPending?.state === 'pending' && r.periodPending.reason === 'payment_refund_detected')
    ok(`N1 ${tag}: the hold is attributable — the marker names the payment, a create-only audit links account and payment, the ledger keeps the refund`,
      r.periodPending.paymentId === P2pay && audits(s, 'billing.renewal_refund_held').length === 1 && audits(s, 'billing.renewal_refund_held')[0].data.meta.paymentId === P2pay && s._get(M.REFUNDS, 'rf_n1_' + label)?.paymentId === P2pay && !s._get(M.PAYMENT_INDEX, P2pay))
    await reconcile(s, verifier('paid'), T + 52 * DAY, laterSnap)
    ok(`N1 ${tag}: a later retry with the refund still recorded stays held (idempotent: one audit, no grant)`, recOf(s).currentEnd === T + 50 * DAY && audits(s, 'billing.renewal_refund_held').length === 1)
  }
  if (native) {
    // the refund lands INSIDE the commit window (after the commit read its documents, before it commits)
    const s = await renewed(1, pro(), { native })
    let once = true
    s.interfere = async (ws) => { if (once && ws.some((x) => x.collection === M.SUBSCRIPTIONS)) { once = false; s._set(M.REFUND_PAYMENTS, P2pay, stateWith(P2pay, 'processed')) } }
    const c0 = s.commits
    await reconcile(s, verifier('paid'), T + 51 * DAY, laterSnap)
    s.interfere = null
    ok(`N1 ${tag}: a refund racing the commit fails its precondition → re-read → the renewal stays pending (not granted)`, !once && s.commits - c0 >= 2 && recOf(s).currentEnd === T + 50 * DAY && recOf(s).periodPending?.reason === 'payment_refund_detected' && !s._get(M.PAYMENT_INDEX, P2pay))
  }
  {
    // a contradictory status (failed first, then processed for the same refund) blocks the grant
    const s = await renewed(1, pro(), { native })
    s._set(M.REFUND_PAYMENTS, P2pay, { paymentId: P2pay, rows: { rf_n1_c: { amount: 49900, status: 'failed', conflictingStatus: 'processed' } }, updatedAt: NOW })
    await reconcile(s, verifier('paid'), T + 51 * DAY, laterSnap)
    ok(`N1 ${tag}: contradictory refund statuses of the payment (failed vs processed) → not granted`, recOf(s).currentEnd === T + 50 * DAY && recOf(s).periodPending?.reason === 'payment_refund_detected')
  }
  {
    // control: a FAILED refund only does not block; the granting commit makes itself conditional on the state
    const s = await renewed(1, pro(), { native })
    s._set(M.REFUND_PAYMENTS, P2pay, stateWith(P2pay, 'failed'))
    await reconcile(s, verifier('paid'), T + 51 * DAY, laterSnap)
    ok(`N1 ${tag}: a failed-only refund never blocks a paid renewal (verified, extended)`, recOf(s).currentEnd === T + 80 * DAY && s._get(M.REFUND_PAYMENTS, P2pay)?.renewalGuardAt === T + 51 * DAY)
  }
  {
    // the grant writes the guard; a refund arriving AFTER the grant is processed normally (revoked to the restore point)
    const s = await renewed(1, pro(), { native })
    await reconcile(s, verifier('paid'), T + 51 * DAY, laterSnap)
    const g = s._get(M.REFUND_PAYMENTS, P2pay)
    ok(`N1 ${tag}: the granting commit created a guard-only refund state for the payment (and the index row)`, recOf(s).currentEnd === T + 80 * DAY && g?.guardOnly === true && Object.keys(g.rows).length === 0 && s._get(M.PAYMENT_INDEX, P2pay)?.uid === UID)
    const f = await refund(s, refundEvt('refund.processed', { id: 'rf_n1_after', paymentId: P2pay, amount: 49900 }), { now: T + 52 * DAY })
    ok(`N1 ${tag}: a refund after the grant is attributed and the period restored (the guard became a real state document)`, f.outcome === 'full_revoked' && recOf(s).currentEnd === T + 50 * DAY && s._get(M.REFUND_PAYMENTS, P2pay)?.guardOnly === undefined && s._get(M.REFUND_PAYMENTS, P2pay)?.rows?.rf_n1_after?.status === 'processed')
  }
}
{
  // webhook path and operator recheck path carry the same guard
  const s = await renewed(1)
  s._set(M.REFUND_PAYMENTS, P2pay, stateWith(P2pay, 'processed'))
  await webhook(s, evt('evt_syn_n1w', { start: T + 50 * DAY, end: T + 80 * DAY, at: T + 50 * DAY + HOUR }), verifier('paid'), T + 51 * DAY)
  ok('N1: webhook renewal with a processed refund of its payment → not granted', recOf(s).currentEnd === T + 50 * DAY && recOf(s).periodPending?.reason === 'payment_refund_detected')
  const s2 = store(pro())
  const last = await exhaust(s2, verifier('down'))
  s2._set(M.REFUND_PAYMENTS, P1, stateWith(P1, 'pending'))
  const res = await recheck(s2, verifier('paid'), last + DAY, { operationId: 'op_syn_n1op' })
  ok('N1: operator recheck with a pending refund of the payment → not verified, not extended', res.outcome !== 'verified' && recOf(s2).currentEnd === T + 20 * DAY && recOf(s2).periodPending?.reason === 'payment_refund_detected')
  // legacy ledger rows (no state document) are checked before the commit
  const s3 = await renewed(1)
  s3._set(M.REFUNDS, 'rf_n1_legacy', { refundId: 'rf_n1_legacy', paymentId: P2pay, amount: 49900, status: 'processed', via: 'webhook', updatedAt: NOW, eventIds: [] })
  await reconcile(s3, verifier('paid'), T + 51 * DAY, laterSnap)
  ok('N1: a legacy ledger row without a state document also holds the renewal', recOf(s3).currentEnd === T + 50 * DAY && recOf(s3).periodPending?.reason === 'payment_refund_detected')
  // a guard-only state document never hides legacy ledger rows of its payment from the refund pass
  const s5 = await renewed(1)
  await reconcile(s5, verifier('paid'), T + 51 * DAY, laterSnap)
  s5._set(M.REFUNDS, 'rf_n1_legacy2', { refundId: 'rf_n1_legacy2', paymentId: P2pay, amount: 49900, status: 'processed', via: 'webhook', updatedAt: NOW, eventIds: [] })
  const lg = await RF.processPaymentRefunds(s5, P2pay, { now: T + 52 * DAY, source: 'reconcile' })
  ok('N1: legacy ledger rows behind a guard-only state are seeded and applied (period restored)', s5._get(M.REFUND_PAYMENTS, P2pay)?.guardOnly === undefined && lg.outcome === 'full_revoked' && recOf(s5).currentEnd === T + 50 * DAY)
  const s4 = await renewed(1)
  s4.faults.push({ op: 'get', c: M.REFUND_PAYMENTS })
  await reconcile(s4, verifier('paid'), T + 51 * DAY, laterSnap)
  ok('N1: an unreadable refund state before the commit fails closed (pending, not granted)', recOf(s4).currentEnd === T + 50 * DAY && recOf(s4).periodPending?.state === 'pending')
}

// ── N2. the account sweep: durable rotating progress under the shared deadline ─────────────────────
{
  const ids = ['u_n2_a', 'u_n2_b', 'u_n2_c', 'u_n2_d', 'u_n2_e', 'u_n2_f', 'u_n2_g']
  const s = store()
  for (const id of ids) s._set(M.SUBSCRIPTIONS, id, pro({ id, accountId: id, razorpaySubscriptionId: 'sub_' + id }))
  const visited = []
  const fetcher = async (sid) => { visited.push(sid.replace(/^sub_/, '')); return null }
  const runOnce = async (budget, o = {}) => { let t = 0; return RC.reconcileDue(s, fetcher, { now: NOW, env: ENV, deadlineAt: budget, clock: () => t++, ...o }) }
  const r1 = await runOnce(3)
  ok('N2: run 1 (fake clock: 3 accounts before the deadline) → a, b, c; the rest deferred', r1.scanned === 3 && visited.join() === 'u_n2_a,u_n2_b,u_n2_c' && r1.deferred >= 1 && r1.cursor === 'u_n2_c')
  ok('N2: the cursor is durable (sweep state document)', s._get('ts_billing_sweep_state', 'reconcile')?.cursor === 'u_n2_c')
  visited.length = 0
  const r2 = await runOnce(3)
  ok('N2: run 2 resumes beyond the accounts already handled → d, e, f (later accounts are not starved)', visited.join() === 'u_n2_d,u_n2_e,u_n2_f' && r2.cursor === 'u_n2_f')
  // new, removed and changed accounts between runs
  s._set(M.SUBSCRIPTIONS, 'u_n2_0new', pro({ id: 'u_n2_0new', accountId: 'u_n2_0new', razorpaySubscriptionId: 'sub_u_n2_0new' }))
  await s.delete(M.SUBSCRIPTIONS, 'u_n2_f') // the cursor's own account is removed
  s._set(M.SUBSCRIPTIONS, 'u_n2_b', { ...s._get(M.SUBSCRIPTIONS, 'u_n2_b'), status: 'expired' }) // no longer swept
  visited.length = 0
  const r3 = await runOnce(3)
  ok('N2: run 3 continues after the removed cursor account, wraps, and reaches the NEW account (lower id) — g, 0new, a', visited.join() === 'u_n2_g,u_n2_0new,u_n2_a' && r3.wrapped === true)
  visited.length = 0
  await runOnce(10)
  ok('N2: run 4 (ample budget) → one full pass from the cursor: c, d, e, g, then wrapped 0new, a — the expired account is skipped, no swept account is skipped or visited twice', visited.join() === 'u_n2_c,u_n2_d,u_n2_e,u_n2_g,u_n2_0new,u_n2_a')
  // coverage over consecutive runs: every swept account is visited, no account twice within a run
  visited.length = 0
  for (let i = 0; i < 4; i++) await runOnce(2)
  const swept = ['u_n2_0new', 'u_n2_a', 'u_n2_c', 'u_n2_d', 'u_n2_e', 'u_n2_g']
  ok('N2: 4 runs × 2 accounts cover every swept account (deterministic order, nothing lost)', swept.every((id) => visited.includes(id)))
  // per-run cap without a deadline
  visited.length = 0
  const capped = await RC.reconcileDue(s, fetcher, { now: NOW, env: ENV, maxAccounts: 2 })
  ok('N2: the per-run cap bounds a run without a deadline (the rest next run)', capped.scanned === 2 && capped.deferred >= 1)
  // an unreadable cursor restarts from the beginning (repeats, never skips)
  s.faults.push({ op: 'get', c: 'ts_billing_sweep_state' })
  visited.length = 0
  await runOnce(1)
  ok('N2: an unreadable cursor restarts from the first account (never skips)', visited.join() === 'u_n2_0new')
  // a concurrent run's newer progress is never moved forward past what this run handled
  const SC = await imp('lib/billing/sweep-cursor.ts')
  const runA = await SC.startSweepRun(s, 'x_test'), runB = await SC.startSweepRun(s, 'x_test')
  await SC.saveSweepCursor(s, 'x_test', runA, 'u_n2_c', NOW)
  const lost = await SC.saveSweepCursor(s, 'x_test', runB, 'u_n2_g', NOW)
  ok('N2: a second concurrent run cannot overwrite the first run\'s saved progress (a lost save repeats work, never skips it)', lost === false && s._get('ts_billing_sweep_state', 'x_test').cursor === 'u_n2_c')
  ok('N2: the cron still passes one shared deadline; the refund reserve is unchanged', RC.CRON_ACCOUNTS_BUDGET_MS === 30_000 && RC.CRON_REFUNDS_BUDGET_MS === 45_000)
}

// ── N5. the refund sweep: 501+ subscriptions processed across runs ────────────────────────────────
{
  const n = 505, pad = (i) => String(i).padStart(4, '0')
  const s = store()
  const ev = (i) => ({ kind: 'renewal', subscriptionId: 'sub_n5_' + pad(i), invoiceId: 'inv_n5_' + pad(i), paymentId: 'pay_n5_' + pad(i), amount: 49900, currency: 'INR', planId: 'plan_syn_pro_m', tier: 'pro', interval: 'monthly', periodStart: T + 20 * DAY, periodEnd: T + 50 * DAY, verifiedAt: T, priceSource: 'plan' })
  for (let i = 0; i < n; i++) {
    const id = 'u_n5_' + pad(i), e = ev(i)
    s._set(M.SUBSCRIPTIONS, id, pro({ id, accountId: id, razorpaySubscriptionId: e.subscriptionId, currentStart: T + 20 * DAY, currentEnd: T + 50 * DAY, lastPeriodVerified: e,
      verifiedPeriods: [{ ...e, previousEnd: T + 20 * DAY, previousStart: T - 10 * DAY, previousPlan: 'pro', previousInterval: 'monthly', previousPlanId: 'plan_syn_pro_m' }] }))
  }
  const LATE = 'pay_n5_' + pad(503) // beyond the old fixed first page of 500
  const calls = []
  const fetch = async (pid) => { calls.push(pid); return pid === LATE ? [{ refundId: 'rf_n5_late', paymentId: LATE, amount: 49900, currency: 'INR', status: 'processed' }] : [] }
  const now = T + 30 * DAY
  const runs = []
  for (let k = 0; k < 3; k++) runs.push(await RF.reconcileRefunds(s, fetch, { now: now + k * MIN, limit: 200, pageLimit: 100 }))
  ok('N5: three bounded runs (200 provider reads each) check 200, 200, 105 — the sweep never stops at 500 subscriptions', runs.map((r) => r.checked).join() === '200,200,105')
  ok('N5: every payment is checked exactly once across the runs (no duplicate, none skipped)', calls.length === n && new Set(calls).size === n)
  ok('N5: the missed webhook beyond the 500th subscription is recovered (refund found, period revoked)', calls.includes(LATE) && s._get(M.SUBSCRIPTIONS, 'u_n5_' + pad(503)).currentEnd === T + 20 * DAY && runs.reduce((a, r) => a + r.revoked, 0) === 1)
  ok('N5: the sweep cursor is durable', typeof s._get('ts_billing_sweep_state', 'refunds')?.cursor === 'string')
  const r4 = await RF.reconcileRefunds(s, fetch, { now: now + 10 * MIN, limit: 200, pageLimit: 100 })
  ok('N5: a fourth run inside the recheck interval makes no provider read (all recent)', r4.checked === 0 && calls.length === n)
  // a run stopped part-way by the deadline resumes at the record it left (nothing skipped)
  const s2 = await renewed(2)
  s2._set(M.SUBSCRIPTIONS, 'u_n5_z', { ...pro({ id: 'u_n5_z', accountId: 'u_n5_z', razorpaySubscriptionId: 'sub_n5_z' }), lastPeriodVerified: { ...ev(9999), subscriptionId: 'sub_n5_z', paymentId: 'pay_n5_z' }, currentEnd: T + 50 * DAY })
  const c2 = []
  let t = 0
  const a = await RF.reconcileRefunds(s2, async (pid) => { c2.push(pid); return [] }, { now: T + 52 * DAY, deadlineAt: 1, clock: () => t++ })
  const b = await RF.reconcileRefunds(s2, async (pid) => { c2.push(pid); return [] }, { now: T + 52 * DAY })
  ok('N5: a deadline-stopped run resumes at the record it left — every due payment is checked once overall', a.checked === 1 && a.deferred >= 1 && b.checked === 2 && new Set(c2).size === 3 && c2.length === 3)
  // a record left part-way is the FIRST one handled next run (its remaining payment before any later record)
  {
    const s5 = await renewed(2) // UID: P1 + P2 (ids sort: u_n5p_a < user_syn_fs < z…)
    const one = (id, pid) => s5._set(M.SUBSCRIPTIONS, id, { ...pro({ id, accountId: id, razorpaySubscriptionId: 'sub_' + id }), lastPeriodVerified: { ...ev(1), subscriptionId: 'sub_' + id, paymentId: pid }, currentEnd: T + 50 * DAY })
    one('u_n5p_a', 'pay_n5p_a'); one('zz_n5p_c', 'pay_n5p_c')
    const seen = []
    let t5 = 0
    const f5 = async (pid) => { seen.push(pid); return [] }
    await RF.reconcileRefunds(s5, f5, { now: T + 52 * DAY, deadlineAt: 2, clock: () => t5++ })
    const firstRun = [...seen]
    await RF.reconcileRefunds(s5, f5, { now: T + 52 * DAY, limit: 1 })
    ok('N5: the record stopped part-way is resumed first — its remaining payment before the next record', firstRun.length === 2 && firstRun[0] === 'pay_n5p_a' && seen.length === 3 && [P1, P2].includes(seen[2]) && !seen.includes('pay_n5p_c'))
  }
  // bounded execution: at most maxRecords records are scanned per run, the rest next run
  {
    const s6 = store()
    for (let i = 0; i < 6; i++) { const id = 'u_n5m_' + i; s6._set(M.SUBSCRIPTIONS, id, pro({ id, accountId: id, razorpaySubscriptionId: 'sub_' + id })) }
    const m1 = await RF.reconcileRefunds(s6, async () => [], { now, maxRecords: 4 })
    const m2 = await RF.reconcileRefunds(s6, async () => [], { now, maxRecords: 4 })
    ok('N5: a run scans at most maxRecords records; the next run continues from the cursor', m1.examined === 4 && m2.examined === 4 && s6._get('ts_billing_sweep_state', 'refunds')?.cursor === 'u_n5m_1')
  }
  // collection changes between runs: a removed subscription and a new one
  const s3 = store()
  for (let i = 0; i < 6; i++) { const id = 'u_n5c_' + i, e = { ...ev(i), subscriptionId: 'sub_n5c_' + i, paymentId: 'pay_n5c_' + i }; s3._set(M.SUBSCRIPTIONS, id, pro({ id, accountId: id, razorpaySubscriptionId: e.subscriptionId, currentEnd: T + 50 * DAY, lastPeriodVerified: e })) }
  const c3 = []
  const f3 = async (pid) => { c3.push(pid); return [] }
  await RF.reconcileRefunds(s3, f3, { now, limit: 3 })
  await s3.delete(M.SUBSCRIPTIONS, 'u_n5c_3')
  s3._set(M.SUBSCRIPTIONS, 'u_n5c_00', pro({ id: 'u_n5c_00', accountId: 'u_n5c_00', razorpaySubscriptionId: 'sub_n5c_00', currentEnd: T + 50 * DAY, lastPeriodVerified: { ...ev(0), subscriptionId: 'sub_n5c_00', paymentId: 'pay_n5c_00' } }))
  await RF.reconcileRefunds(s3, f3, { now, limit: 3 })
  await RF.reconcileRefunds(s3, f3, { now, limit: 3 })
  ok('N5: concurrent collection changes — a removed record is simply gone, a new one is reached; no payment checked twice', ['pay_n5c_0', 'pay_n5c_1', 'pay_n5c_2', 'pay_n5c_4', 'pay_n5c_5', 'pay_n5c_00'].every((p) => c3.includes(p)) && new Set(c3).size === c3.length)
}

console.log(`TrustSeal billing Release 1 final-safety tests: ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
