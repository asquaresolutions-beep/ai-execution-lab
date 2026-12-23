// scripts/trustseal-plan-facts-dry-run.mjs  (TrustSeal Release 1, 2026-12-22)
// READ-ONLY, COUNTS-ONLY plan-facts coverage dry run (lib/billing/plan-facts.ts planFactsDryRun).
// Procedure: docs/trustseal/plan-facts-backfill.md.
//
//   default (no flag): runs against a SYNTHETIC in-process fixture (no store credentials, no network) and
//                      prints the counts — a demonstration / self-check of the tooling.
//   --owner-authorised-production-read: runs against the configured store (getStore()). ONLY with the
//                      owner's explicit authorisation, from a trusted operator environment. Refuses unless
//                      the configured store is Firestore. Never calls Razorpay; cannot write (readOnlyStore).
//
// Output: JSON counts only (no plan ids, account / subscription ids, names, emails or payment data).
// Usage: node --experimental-strip-types --import ./eval/hooks.mjs scripts/trustseal-plan-facts-dry-run.mjs [flag]
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href)
const PF = await imp('lib/billing/plan-facts.ts')
const M = await imp('lib/billing/model.ts')

const production = process.argv.includes('--owner-authorised-production-read')

function fixtureStore() {
  const m = new Map(), k = (c, id) => `${c}/${id}`
  const s = {
    name: 'synthetic-fixture',
    async get(c, id) { return m.has(k(c, id)) ? { id, data: structuredClone(m.get(k(c, id))) } : null },
    async query(c, o = {}) {
      let rows = [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: structuredClone(data) }))
      for (const f of o.where || []) rows = rows.filter((r) => r.data[f.field] === f.value)
      return o.limit ? rows.slice(0, o.limit) : rows
    },
    async set(c, id, d) { m.set(k(c, id), structuredClone(d)); return id },
    async create(c, id, d) { if (m.has(k(c, id))) return false; m.set(k(c, id), structuredClone(d)); return true },
    async update() {}, async delete() {}, async increment() { return 0 },
  }
  const sub = (id, status, planId) => m.set(k(M.SUBSCRIPTIONS, id), { id, status, razorpayPlanId: planId })
  sub('u_syn_1', 'active', 'plan_syn_covered'); sub('u_syn_2', 'active', 'plan_syn_covered'); sub('u_syn_3', 'past_due', 'plan_syn_missing')
  sub('u_syn_4', 'cancelled', null); sub('u_syn_5', 'expired', 'plan_syn_old')
  m.set(k(M.PLAN_FACTS, PF.planFactsDocId('test', 'plan_syn_covered')), { planId: 'plan_syn_covered', mode: 'test', amount: 49900, currency: 'INR', period: 'monthly', intervalCount: 1, retrievedAt: 1, source: 'razorpay_plan_api', provenance: { endpoint: 'GET /v1/plans/:id', via: 'backfill', subscriptionId: null, kind: null } })
  return s
}

let store, serverMode
if (production) {
  if (!process.env.FIREBASE_PROJECT_ID) { console.error('refused: no store configured in this environment'); process.exit(2) }
  const { getStore } = await imp('lib/store/adapter.ts')
  store = getStore()
  if (store.name !== 'firestore') { console.error('refused: the configured store is not Firestore'); process.exit(2) }
  serverMode = PF.razorpayMode()
} else {
  store = fixtureStore()
  serverMode = 'test'
}
// (PR #138 F10) renewable records without a plan id keep coverage incomplete unless the owner recorded
// an approved disposition for them: --approved-without-plan-id=<count> --approved-by=<name> --approval-reason=<text>
const arg = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null }
const approvedCount = arg('approved-without-plan-id')
const withoutPlanIdDisposition = approvedCount != null ? { approvedCount: Number(approvedCount), approvedBy: arg('approved-by') ?? '', reason: arg('approval-reason') ?? '' } : null
const report = await PF.planFactsDryRun(store, { serverMode, withoutPlanIdDisposition })
console.log(JSON.stringify({ target: production ? 'configured-store' : 'synthetic-fixture', ...report }, null, 2))
