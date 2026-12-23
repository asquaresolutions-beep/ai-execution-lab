#!/usr/bin/env node
// TrustSeal Billing — Phase B2.3 (reconciliation layer) tests.
// The reconcile service injects BOTH the store and the snapshot fetcher, so we
// exercise the REAL service against a fake store + fake fetcher for true runtime
// coverage of missed-webhook recovery, duplicate/stale/out-of-order resilience,
// and drift healing. Pure reconcileSubscription is tested directly; the cron route
// + Razorpay client are static-asserted (network/'@/'); next build is the proof.
// Run: node --experimental-strip-types scripts/test-trustseal-billing-b2-3.mjs
import fs from 'node:fs'
import { reconcileSubscription, mapRazorpayStatus, parseRazorpayEvent } from '../lib/billing/webhook.ts'
import { reconcileAccount, reconcileDue } from '../lib/billing/reconcile.ts'
import { deriveEntitlement, SUBSCRIPTIONS, BILLING_EVENTS } from '../lib/billing/model.ts'
// CHANGED 2026-12-21 (Release 1 paused first-grant hold): these assertions pin the subscription state
// machine with paid billing ACTIVE. While PAID_BILLING_PAUSED is set, Release 1 holds a FIRST paid grant
// (scripts/test-trustseal-billing-paused-grant.mjs pins that), so every call here passes UNPAUSED
// explicitly. No assertion, input or expected value was changed.
const UNPAUSED = { paused: false }

let pass = 0, fail = 0
const ok = (l, c) => { if (c) pass++; else { fail++; console.error(`✗ ${l}`) } }
const eq = (l, got, want) => ok(`${l} (got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(want))
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))

function fakeStore() {
  const m = new Map(); const k = (c, id) => `${c}/${id}`
  return {
    name: 'fake', _set: (c, id, d) => m.set(k(c, id), clone(d)),
    async get(c, id) { const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { m.set(k(c, id), clone(d)); return id },
    async update(c, id, p) { m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...clone(p) }) },
    async delete(c, id) { m.delete(k(c, id)) },
    async query(c, opts = {}) {
      let rows = [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: clone(data) }))
      // ADDED 2026-12-23 (PR #138 N2/N5): the fake query honours the comparison operator and orderBy (the sweeps'
      // keyset cursor: id > cursor, ordered by id) like Firestore; equality filters behave exactly as before
      const __v = (r, f) => r.data[f]
      const __ok = (a, op, b) => op === '>' ? a != null && a > b : op === '>=' ? a != null && a >= b : op === '<' ? a != null && a < b : op === '<=' ? a != null && a <= b : op === '!=' ? a !== b : a === b
      for (const f of opts.where || []) rows = rows.filter((r) => __ok(__v(r, f.field), f.op, f.value))
      if (opts.orderBy && opts.orderBy.field === 'id') rows = rows.filter((r) => r.data.id != null).sort((a, b) => (a.data.id < b.data.id ? -1 : a.data.id > b.data.id ? 1 : 0) * (opts.orderBy.dir === 'desc' ? -1 : 1))
      else if (opts.orderBy) rows.sort((a, b) => (a.data[opts.orderBy.field] - b.data[opts.orderBy.field]) * (opts.orderBy.dir === 'desc' ? -1 : 1))
      return opts.limit ? rows.slice(0, opts.limit) : rows
    },
    async increment() { return 0 },
  }
}

const T = 1_750_000_000_000 // ms
const sub = (over = {}) => ({
  id: 'user_1', accountId: 'user_1', plan: 'pro', interval: 'monthly', status: 'active',
  razorpayCustomerId: 'cust_1', razorpaySubscriptionId: 'sub_ABC', razorpayPlanId: 'plan_pro_monthly',
  currentStart: T - 5 * 86400000, currentEnd: T + 25 * 86400000, cancelAtCycleEnd: false,
  scheduledChange: null, lastEventId: 'e1', lastEventAt: T - 1000, updatedAt: T - 1000, ...over,
})
// CHANGED (renewal payment verification, 2026-12-22): an extension of an earned paid period is now
// committed only with verified provider evidence. VERIFIED is a stub provider that confirms exactly the
// claimed period (same subscription, configured plan, exact INR catalog price, captured payment linked to
// that period's invoice). Scenarios that expect a renewal to apply pass it; without it (or with no
// configured plan ids) the earned period is kept and a periodPending marker is recorded instead.
const VERIFIED = async (q) => ({ status: 'verified', evidence: { kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: q.invoiceId ?? 'inv_stub', paymentId: q.paymentId ?? 'pay_stub', amount: q.expectedAmountPaise, currency: 'INR', planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: 0 } })
const snap = (over = {}) => ({
  subscriptionId: 'sub_ABC', status: 'active', uid: 'user_1', planId: 'plan_pro_monthly',
  currentStart: T - 5 * 86400000, currentEnd: T + 25 * 86400000, ...over,
})

// ── pure mapping ──────────────────────────────────────────────────
eq('map: active', mapRazorpayStatus('active'), 'active')
eq('map: pending → past_due', mapRazorpayStatus('pending'), 'past_due')
eq('map: halted', mapRazorpayStatus('halted'), 'halted')
eq('map: cancelled', mapRazorpayStatus('cancelled'), 'cancelled')
eq('map: completed → expired', mapRazorpayStatus('completed'), 'expired')
eq('map: authenticated → created', mapRazorpayStatus('authenticated'), 'created')
eq('map: unknown → null (fail-closed)', mapRazorpayStatus('weird'), null)

// ── pure reconcileSubscription ────────────────────────────────────
ok('reconcile: no drift → changed=false (idempotent)', reconcileSubscription(sub(), snap(), T, UNPAUSED).changed === false)
ok('reconcile: unknown snapshot status → no change (fail-closed)', reconcileSubscription(sub(), snap({ status: 'weird' }), T, UNPAUSED).changed === false)
{
  const r = reconcileSubscription(sub({ status: 'created', currentEnd: null }), snap({ status: 'active' }), T, UNPAUSED)
  ok('reconcile: missed activation (created→active) heals', r.changed && r.next.status === 'active' && r.next.currentEnd === T + 25 * 86400000)
}
{
  const r = reconcileSubscription(sub({ status: 'active' }), snap({ status: 'cancelled', currentEnd: T + 10 * 86400000 }), T, UNPAUSED)
  ok('reconcile: drift active→cancelled heals + cancelAtCycleEnd', r.changed && r.next.status === 'cancelled' && r.next.cancelAtCycleEnd === true)
}
{
  const r = reconcileSubscription(sub({ status: 'past_due' }), snap({ status: 'active', currentEnd: T + 60 * 86400000 }), T, UNPAUSED)
  ok('reconcile: recovery past_due→active heals + extends', r.changed && r.next.status === 'active' && r.next.currentEnd === T + 60 * 86400000)
}
ok('reconcile: no local + no uid → no change', reconcileSubscription(null, snap({ uid: null }), T, UNPAUSED).changed === false)
ok('reconcile: leaves lastEventId/At untouched (webhook ordering preserved)', (() => {
  const r = reconcileSubscription(sub({ status: 'created' }), snap({ status: 'active' }), T, UNPAUSED)
  return r.next.lastEventId === 'e1' && r.next.lastEventAt === T - 1000
})())

// ── service: reconcileAccount (real service + fake ports) ─────────
{
  const s = fakeStore(); s._set(SUBSCRIPTIONS, 'user_1', sub({ status: 'created', currentEnd: null }))
  const fetcher = async () => snap({ status: 'active' })
  const out = await reconcileAccount(s, fetcher, 'user_1', T, UNPAUSED)
  ok('service: MISSED WEBHOOK recovery (created→active healed)', out.healed && out.from === 'created' && out.to === 'active')
  ok('service: healed state persisted', (await s.get(SUBSCRIPTIONS, 'user_1')).data.status === 'active')
  // entitlement now Pro (cross-check with B1)
  ok('service: healed sub → entitlement Pro', deriveEntitlement((await s.get(SUBSCRIPTIONS, 'user_1')).data, T).active === true)
}
{
  const s = fakeStore(); s._set(SUBSCRIPTIONS, 'user_1', sub())
  const out = await reconcileAccount(s, async () => snap(), T) // identical → no drift
  ok('service: no drift → not healed (idempotent)', out.healed === false && out.changed === false)
}
{
  const s = fakeStore(); const before = sub(); s._set(SUBSCRIPTIONS, 'user_1', before)
  const out = await reconcileAccount(s, async () => { throw new Error('429') }, 'user_1', T, UNPAUSED) // fetch error
  ok('service: FAIL-CLOSED on fetch error (skipped, no mutation)', out.skipped === 'fetch_error' && out.healed === false)
  eq('service: local unchanged after fetch error', (await s.get(SUBSCRIPTIONS, 'user_1')).data.status, before.status)
}
{
  const s = fakeStore(); s._set(SUBSCRIPTIONS, 'user_1', sub())
  const out = await reconcileAccount(s, async () => null, 'user_1', T, UNPAUSED) // no snapshot
  ok('service: no snapshot → skipped, no mutation', out.skipped === 'no_snapshot' && out.healed === false)
}
{
  const s = fakeStore() // no local doc
  const out = await reconcileAccount(s, async () => snap(), T)
  ok('service: no local subscription → skipped', out.skipped === 'no_subscription')
}

// ── service: reconcileDue sweep ──────────────────────────────────
{
  const s = fakeStore()
  s._set(SUBSCRIPTIONS, 'u_drift', sub({ id: 'u_drift', accountId: 'u_drift', razorpaySubscriptionId: 'sub_d', status: 'past_due' }))
  s._set(SUBSCRIPTIONS, 'u_ok', sub({ id: 'u_ok', accountId: 'u_ok', razorpaySubscriptionId: 'sub_o', status: 'active' }))
  s._set(SUBSCRIPTIONS, 'u_done', sub({ id: 'u_done', accountId: 'u_done', razorpaySubscriptionId: 'sub_x', status: 'expired' })) // terminal, excluded
  // CHANGED (renewal payment verification): the drifted sub's snapshot is now a verifiable next cycle
  // (starts at the stored end, 30 days, configured Pro id) and the sweep carries the stub provider; an
  // unverifiable 90-day jump is covered by the paired check below (kept, not healed).
  // (the snapshot now also carries the drifted account's own subscription id + uid: another subscription
  // id never replaces a subscription whose paid period still grants access.)
  const fetcher = async (id) => id === 'sub_d' ? snap({ subscriptionId: 'sub_d', uid: 'u_drift', status: 'active', currentStart: T + 25 * 86400000, currentEnd: T + 55 * 86400000 }) : snap()
  const res = await reconcileDue(s, fetcher, { now: T, limit: 50, paused: false, env: { RAZORPAY_PLAN_PRO_MONTHLY: 'plan_pro_monthly' }, verifyPeriodPayment: VERIFIED })
  ok('sweep: scans non-terminal subs only (expired excluded)', res.scanned === 2)
  ok('sweep: heals exactly the drifted one', res.healed === 1 && res.outcomes.find((o) => o.uid === 'u_drift').to === 'active')
  ok('sweep: drifted sub persisted as active', (await s.get(SUBSCRIPTIONS, 'u_drift')).data.status === 'active')
  // paired: the old fixture's unverifiable extension (same start, 90-day end, no verifier) is held
  const s2 = fakeStore(); const pd = sub({ id: 'u_drift', accountId: 'u_drift', razorpaySubscriptionId: 'sub_d', status: 'past_due' }); s2._set(SUBSCRIPTIONS, 'u_drift', pd)
  const r2 = await reconcileDue(s2, async () => snap({ subscriptionId: 'sub_d', uid: 'u_drift', status: 'active', currentEnd: T + 90 * 86400000 }), { now: T, limit: 50, paused: false })
  const d2 = (await s2.get(SUBSCRIPTIONS, 'u_drift')).data
  ok('sweep: an unverifiable extension is NOT healed; status and earned period kept, flagged', r2.healed === 0 && d2.status === 'past_due' && d2.currentEnd === pd.currentEnd && !!d2.periodPending)
}

// ── audit finding F3: metadata persisted on billing events ───────
{
  const ev = parseRazorpayEvent({
    entity: 'event', event: 'subscription.charged', created_at: T / 1000,
    payload: {
      subscription: { entity: { id: 'sub_ABC', plan_id: 'plan_pro_monthly', status: 'active', current_start: T / 1000, current_end: T / 1000 + 30 * 86400, notes: { uid: 'user_1' } } },
      payment: { entity: { id: 'pay_1', amount: 49900, currency: 'INR' } },
      invoice: { entity: { id: 'inv_1' } },
    },
  }, 'evt_meta')
  ok('F3: event parses amount + currency', ev.amount === 49900 && ev.currency === 'INR')
  const w = read('lib/billing/writer.ts')
  ok('F3: writer persists paymentId/invoiceId/amount/currency/period', /paymentId: event\.paymentId/.test(w) && /invoiceId: event\.invoiceId/.test(w) && /amount: event\.amount/.test(w) && /currency: event\.currency/.test(w) && /currentEnd: event\.currentEnd/.test(w))
  const model = read('lib/billing/model.ts')
  ok('F3: BillingEvent model carries the metadata fields', /paymentId: string \| null/.test(model) && /amount: number \| null/.test(model) && /currentEnd: number \| null/.test(model))
}

// ── audit findings F1 + F2: route guards (static-assert) ─────────
const route = read('app/api/trustseal/webhooks/razorpay/route.ts')
ok('F1: route rejects empty event id with 400', /if \(!eventId\) return NextResponse\.json\(\{ error: 'missing_event_id' \}, \{ status: 400 \}\)/.test(route))
ok('F2: route reports unmapped events (missing uid)', /if \(!event\.uid\)/.test(route) && /reportError\('webhook\.razorpay\.unmapped'/.test(route))

// ── cron route + client (static-assert) ──────────────────────────
const cron = read('app/api/cron/billing-reconcile/route.ts')
ok('cron: CRON_SECRET auth via isAuthorizedCron, 401', /isAuthorizedCron\(req\)/.test(cron) && /status: 401/.test(cron))
ok('cron: calls reconcileDue with the real snapshot fetcher', /reconcileDue\(getStore\(\), fetchSubscriptionSnapshot/.test(cron))
ok('cron: audits healed accounts (billing.reconcile)', /action: 'billing\.reconcile'/.test(cron) && /if \(o\.healed\)/.test(cron))
ok('cron: fail-closed → 500 + reportError', /status: 500/.test(cron) && /reportError\('cron\.billing_reconcile'/.test(cron))
const client = read('lib/billing/razorpay.ts')
ok('client: exposes snapshot fetch for reconcile', /export async function fetchSubscriptionSnapshot/.test(client))
ok('client: fail-closed (returns null on missing config / error)', /if \(!keyId \|\| !keySecret/.test(client) && /return null/.test(client))

// audit union extended
const auditTs = read('lib/ai/audit.ts')
ok('audit union: billing.reconcile + billing.unmapped', /'billing\.reconcile'/.test(auditTs) && /'billing\.unmapped'/.test(auditTs))

// vercel cron registered
const vercel = JSON.parse(read('vercel.json'))
ok('vercel: billing-reconcile cron scheduled', vercel.crons.some((c) => c.path === '/api/cron/billing-reconcile'))

// ── scope guard: NO checkout / subscription-creation / UI ────────
// Durable: the reconcile path is READ-ONLY — the service + cron never create or
// cancel subscriptions (B3 owns those writes, elsewhere).
const reconcileSrc = read('lib/billing/reconcile.ts')
ok('scope: reconcile service never creates/cancels subscriptions', !/createSubscription|cancelSubscription/.test(reconcileSrc))
ok('scope: reconcile cron never creates/cancels subscriptions', !/createSubscription|cancelSubscription/.test(cron))

console.log(`\nBilling B2.3 reconciliation tests: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
