// ─────────────────────────────────────────────────────────────────
// lib/billing/plan-facts.ts  (TrustSeal billing — Release 1 Stage 1, 2026-12-22)
// Immutable plan-facts records: what a SUCCESSFUL read of a Razorpay plan entity (GET /v1/plans/:id)
// returned — plan id, amount, currency, period, interval count — with the retrieval time and its
// provenance. One document per plan id (ts_billing_plan_facts, doc id = plan id), CREATE-ONLY:
//   - the first complete read creates it; an equal later read changes nothing;
//   - a DIFFERENT later read never overwrites it: a create-only review marker
//     (ts_billing_plan_facts_review, doc id = plan id) and a deterministic audit entry are written,
//     and while the marker exists no claim on that plan id is verified (plan_facts_conflict: pending,
//     retried, never a mismatch, never a grant) until an owner resolves it outside this code;
//   - only a live read made by the payment verifier (or the operator backfill) ever writes one: never
//     webhook data, a subscription snapshot or the catalog (plans.ts).
// A record is a PRICE fact about a plan, never proof of payment: period verification still requires
// the subscription itself on that plan id (association), the invoice of exactly that period and its
// captured, unrefunded payment (period-payment.ts evaluatePeriodPayment). It is used only while the
// live plan entity cannot be read (transient error / timeout), never when Razorpay says the plan does
// not exist, and a disagreement with it is pending, never final. A plan id with no record (older
// plans, before the backfill) is handled exactly as before: recorded amount or pending.
//
// The store is an injected port (DocumentStore); every failure is contained (read → 'error',
// write → 'error'): verification then proceeds as if there were no record.
//
// Environment mode (2026-12-22): a plan id is meaningful only within ONE Razorpay mode (Test or Live
// keys see different plans). Every record and review marker is keyed by mode AND plan id
// (doc id "<mode>__<planId>", plus a `mode` field checked on read): a Test read never creates, matches
// or backs a Live claim, or the reverse. The mode is derived from the server key id's PREFIX only
// (rzp_test_ / rzp_live_; the value is never logged). An unknown mode fails closed: no record is read
// (no fallback) and none is written.
// ─────────────────────────────────────────────────────────────────
import type { DocumentStore } from '@/lib/store/adapter'
import { PLAN_FACTS, PLAN_FACTS_REVIEW, AUDIT_LOG, SUBSCRIPTIONS } from './model.ts'
import type { PeriodPlanFacts, PeriodPlanLookup } from './period-payment.ts'

export interface PlanFactsProvenance {
  endpoint: 'GET /v1/plans/:id'
  /** What made the read: a renewal / upgrade payment verification, or the pre-release backfill. */
  via: 'period_verification' | 'backfill'
  /** The subscription being verified when the read was made (internal id; null for the backfill). */
  subscriptionId: string | null
  kind: 'renewal' | 'upgrade' | null
}

/** The Razorpay environment mode of the server credentials ('unknown' = neither prefix: fail closed). */
export type RazorpayMode = 'test' | 'live' | 'unknown'

/** PURE: the mode of the configured server key id (its prefix only; the value is never returned). */
export function razorpayMode(env: Record<string, string | undefined> = process.env): RazorpayMode {
  const k = env.RAZORPAY_KEY_ID ?? ''
  return k.startsWith('rzp_live_') ? 'live' : k.startsWith('rzp_test_') ? 'test' : 'unknown'
}

/** PURE: the document id of a plan's facts / review marker in one mode. */
export function planFactsDocId(mode: 'test' | 'live', planId: string): string {
  return `${mode}__${planId}`
}

export interface PlanFactsRecord {
  planId: string
  /** The Razorpay mode the read was made in (explicit Test / Live separation). */
  mode: 'test' | 'live'
  amount: number
  currency: string
  period: string
  intervalCount: number
  retrievedAt: number
  source: 'razorpay_plan_api'
  provenance: PlanFactsProvenance
}

export interface PlanFactsReview {
  planId: string
  mode: 'test' | 'live'
  /** The stored facts and the different facts read later (no customer or payment data). */
  recorded: Pick<PlanFactsRecord, 'amount' | 'currency' | 'period' | 'intervalCount' | 'retrievedAt'> | null
  seen: Pick<PlanFactsRecord, 'amount' | 'currency' | 'period' | 'intervalCount'> & { retrievedAt: number }
  reason: 'facts_differ' | 'record_malformed'
  detectedAt: number
  provenance: PlanFactsProvenance
}

export type PlanFactsRead =
  | { status: 'present'; record: PlanFactsRecord }
  | { status: 'missing' }
  | { status: 'conflict'; reason: PlanFactsReview['reason'] }
  | { status: 'error' }
  /** The server mode is unknown: no record is consulted (fail closed). */
  | { status: 'mode_unknown' }
export type PlanFactsWrite = 'created' | 'unchanged' | 'conflict' | 'invalid' | 'error' | 'mode_unknown'

/** Port: the plan-facts records (store-backed in production: storePlanFacts). */
export interface PlanFactsPort {
  /** The mode this port reads and writes (records of the other mode are invisible to it). */
  readonly mode: RazorpayMode
  read(planId: string): Promise<PlanFactsRead>
  record(facts: PeriodPlanFacts, ctx: { retrievedAt: number; provenance: PlanFactsProvenance }): Promise<PlanFactsWrite>
}

/** What a PeriodVerifier receives besides the query (period-payment.ts PeriodVerifier). */
export interface PeriodVerifyContext { planFacts?: PlanFactsPort }

/** PURE: a plan id usable as a document id (Razorpay plan ids: plan_ + alphanumerics). */
export function validPlanId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
}

/** PURE: are these plan facts complete enough to be recorded (every price field present and sane)? */
export function completePlanFacts(f: PeriodPlanFacts | null | undefined): f is PeriodPlanFacts & { amount: number; currency: string; period: string; intervalCount: number } {
  return !!f && validPlanId(f.id)
    && typeof f.amount === 'number' && Number.isInteger(f.amount) && f.amount > 0
    && typeof f.currency === 'string' && /^[A-Z]{3}$/.test(f.currency)
    && typeof f.period === 'string' && f.period.length > 0 && f.period.length <= 32
    && typeof f.intervalCount === 'number' && Number.isInteger(f.intervalCount) && f.intervalCount > 0
}

/** PURE: do a stored record and a read carry the same plan facts? */
export function samePlanFacts(r: Pick<PlanFactsRecord, 'planId' | 'amount' | 'currency' | 'period' | 'intervalCount'>, f: PeriodPlanFacts): boolean {
  return r.planId === f.id && r.amount === f.amount && r.currency === f.currency && r.period === f.period && r.intervalCount === f.intervalCount
}

/** PURE: a stored document that is a well-formed record of `planId` (else null). */
export function parsePlanFactsRecord(planId: string, d: unknown, mode: 'test' | 'live'): PlanFactsRecord | null {
  if (!d || typeof d !== 'object') return null
  const r = d as PlanFactsRecord
  if (r.planId !== planId || r.mode !== mode || r.source !== 'razorpay_plan_api' || typeof r.retrievedAt !== 'number') return null
  return completePlanFacts({ id: r.planId, amount: r.amount, currency: r.currency, period: r.period, intervalCount: r.intervalCount }) ? r : null
}

/** PURE: the PeriodPlanFacts a record stands for. */
export function recordAsPlanFacts(r: PlanFactsRecord): PeriodPlanFacts {
  return { id: r.planId, amount: r.amount, currency: r.currency, period: r.period, intervalCount: r.intervalCount }
}

/** Deterministic audit-entry id of one conflicting read of a plan id (create-only: one per distinct facts). */
export function planFactsConflictAuditId(planId: string, f: PeriodPlanFacts, mode: 'test' | 'live'): string {
  return `billing-plan-facts-conflict:${mode}:${planId}:${f.amount}:${f.currency}:${f.period}:${f.intervalCount}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
}

/**
 * The store-backed port of one mode (default: the server key's mode, razorpayMode()). Create-only
 * writes (store.create: the storage operation itself refuses an existing document); nothing here
 * updates, overwrites or deletes a record.
 */
export function storePlanFacts(store: DocumentStore, mode: RazorpayMode = razorpayMode()): PlanFactsPort {
  if (mode !== 'test' && mode !== 'live') {
    return { mode: 'unknown', async read() { return { status: 'mode_unknown' } }, async record() { return 'mode_unknown' } }
  }
  const m = mode
  const docId = (planId: string) => planFactsDocId(m, planId)
  async function openReview(planId: string, recorded: PlanFactsRecord | null, f: PeriodPlanFacts, ctx: { retrievedAt: number; provenance: PlanFactsProvenance }, reason: PlanFactsReview['reason']): Promise<void> {
    const review: PlanFactsReview = {
      planId, mode: m,
      recorded: recorded ? { amount: recorded.amount, currency: recorded.currency, period: recorded.period, intervalCount: recorded.intervalCount, retrievedAt: recorded.retrievedAt } : null,
      seen: { amount: f.amount as number, currency: f.currency as string, period: f.period as string, intervalCount: f.intervalCount as number, retrievedAt: ctx.retrievedAt },
      reason, detectedAt: ctx.retrievedAt, provenance: ctx.provenance,
    }
    await store.create(PLAN_FACTS_REVIEW, docId(planId), review) // the first conflict opens it; later ones never replace it
    await store.create(AUDIT_LOG, planFactsConflictAuditId(planId, f, m), {
      ts: ctx.retrievedAt, action: 'billing.plan_facts_conflict', actor: 'system', subject: planId, ok: false,
      meta: { planId, mode: m, reason, recorded: review.recorded, seen: review.seen, via: ctx.provenance.via, subscriptionId: ctx.provenance.subscriptionId },
    })
  }
  return {
    mode: m,
    async read(planId) {
      if (!validPlanId(planId)) return { status: 'missing' }
      try {
        const review = await store.get<PlanFactsReview>(PLAN_FACTS_REVIEW, docId(planId))
        if (review) return { status: 'conflict', reason: review.data.reason === 'record_malformed' ? 'record_malformed' : 'facts_differ' }
        const doc = await store.get<PlanFactsRecord>(PLAN_FACTS, docId(planId))
        if (!doc) return { status: 'missing' }
        const record = parsePlanFactsRecord(planId, doc.data, m)
        return record ? { status: 'present', record } : { status: 'conflict', reason: 'record_malformed' }
      } catch {
        return { status: 'error' }
      }
    },
    async record(f, ctx) {
      if (!completePlanFacts(f)) return 'invalid'
      const planId = f.id
      const rec: PlanFactsRecord = {
        planId, mode: m, amount: f.amount, currency: f.currency, period: f.period, intervalCount: f.intervalCount,
        retrievedAt: ctx.retrievedAt, source: 'razorpay_plan_api', provenance: ctx.provenance,
      }
      try {
        if (await store.get<PlanFactsReview>(PLAN_FACTS_REVIEW, docId(planId))) return 'conflict'
        if (await store.create<PlanFactsRecord>(PLAN_FACTS, docId(planId), rec)) return 'created'
        const doc = await store.get<PlanFactsRecord>(PLAN_FACTS, docId(planId))
        if (!doc) return 'error'
        const existing = parsePlanFactsRecord(planId, doc.data, m)
        if (existing && samePlanFacts(existing, f)) return 'unchanged'
        // (PR #138 F6) the conflict is DETECTED here: it holds this verification even when storing the
        // review marker (or its audit) fails — the marker is retried on the next read of this plan id
        try { await openReview(planId, existing, f, ctx, existing ? 'facts_differ' : 'record_malformed') } catch { /* still a conflict */ }
        return 'conflict'
      } catch {
        return 'error'
      }
    },
  }
}

/**
 * The plan facts a verification uses (called by the production verifier with the live read):
 *  - live read succeeded → it is recorded (create-only) and used; a conflict with the record → review;
 *  - live read failed transiently ('error' / null) → the stored record, if any ('record');
 *  - Razorpay says the plan does not exist ('not_found'), no port, no record or a store error → the
 *    live result as before (no record is ever substituted for a definite answer).
 */
/** (PR #138 F7) Does a stored review marker (or an unreadable state) hold verification of `planId`? */
async function reviewHolds(port: PlanFactsPort, planId: string): Promise<boolean> {
  try {
    const r = await port.read(planId)
    return r.status === 'conflict' || r.status === 'error'
  } catch { return true }
}

export async function resolvePlanFacts(
  live: PeriodPlanLookup,
  planId: string,
  port: PlanFactsPort | undefined,
  ctx: { now: number; subscriptionId: string | null; kind: 'renewal' | 'upgrade' | null },
): Promise<{ plan: PeriodPlanLookup; source: 'live' | 'record'; conflict: boolean; write?: PlanFactsWrite; read?: PlanFactsRead['status'] }> {
  if (!port) return { plan: live, source: 'live', conflict: false }
  const provenance: PlanFactsProvenance = { endpoint: 'GET /v1/plans/:id', via: 'period_verification', subscriptionId: ctx.subscriptionId, kind: ctx.kind }
  if (live && typeof live === 'object') {
    if (live.id !== planId) return { plan: live, source: 'live', conflict: await reviewHolds(port, planId) } // the verifier reports plan_entity (mismatch)
    // (PR #138 N3) fail closed on EVERY path: a store error while recording / checking the review marker
    // never reads as "no conflict" (a detected conflict is never cleared by a failed read or write, and
    // payment evidence alone never bypasses an unresolved — or unreadable — plan-facts review)
    let write: PlanFactsWrite
    try { write = await port.record(live, { retrievedAt: ctx.now, provenance }) } catch { write = 'error' }
    const conflict = write === 'conflict' || write === 'error' || (write === 'invalid' && await reviewHolds(port, planId))
    return { plan: live, source: 'live', conflict, write }
  }
  // (PR #138 F7) a definite 'not found' still never substitutes a record, but an open review marker of
  // this plan id (or an unreadable one: fail closed) keeps the claim held instead of letting it verify
  // on a recorded amount
  if (live === 'not_found') return { plan: live, source: 'live', conflict: await reviewHolds(port, planId) }
  let r: PlanFactsRead
  try { r = await port.read(planId) } catch { r = { status: 'error' } }
  if (r.status === 'present') return { plan: recordAsPlanFacts(r.record), source: 'record', conflict: false, read: r.status }
  // (PR #138 N3) an unreadable marker during a transient plan-read failure holds too (fail closed)
  return { plan: live, source: 'live', conflict: r.status === 'conflict' || r.status === 'error', read: r.status }
}

// ── Pre-release inventory / backfill (operator procedure: docs/trustseal/plan-facts-backfill.md) ──

/** Subscription statuses whose plan ids can still be renewed / reconciled (reconcile.ts SWEEP_STATUSES). */
export const INVENTORY_STATUSES = ['created', 'active', 'past_due', 'halted', 'cancelled'] as const

export interface PlanInventoryRow { planId: string; subscriptions: number; configured: boolean; coverage: 'recorded' | 'missing' | 'conflict' | 'error' | 'mode_unknown' }
export interface PlanInventory { plans: PlanInventoryRow[]; invalidPlanIds: number; withoutPlanId: number; /** (PR #138 F10) records without a plan id the owner approved a disposition for */ withoutPlanIdApproved: number; complete: boolean }

/**
 * (PR #138 F10) An owner-approved disposition of renewable records that carry no plan id (for example
 * checkouts that never completed): coverage can be complete only when there are none, or no more than
 * the approved count. The approval is recorded in the release ticket (docs/trustseal/plan-facts-backfill.md).
 */
export interface WithoutPlanIdDisposition { approvedCount: number; approvedBy: string; reason: string }
function withoutPlanIdCovered(n: number, d: WithoutPlanIdDisposition | null | undefined): boolean {
  if (n === 0) return true
  return !!d && Number.isInteger(d.approvedCount) && d.approvedCount >= n && typeof d.approvedBy === 'string' && d.approvedBy.trim().length > 0 && typeof d.reason === 'string' && d.reason.trim().length >= 3
}

/**
 * Inventory (READ-ONLY): every distinct plan id referenced by a subscription in a renewable status,
 * plus the configured plan ids (names of the env keys are the caller's; values are passed in), and
 * whether each has a usable record. Counts only — no account ids, customer or payment data.
 * `complete` = every referenced and configured plan id has a record and none is in conflict.
 */
export async function inventoryPlanFacts(
  store: DocumentStore,
  port: PlanFactsPort,
  opts: { configuredPlanIds?: Array<string | null | undefined>; pageLimit?: number; withoutPlanIdDisposition?: WithoutPlanIdDisposition | null } = {},
): Promise<PlanInventory> {
  const counts = new Map<string, number>()
  let invalidPlanIds = 0, withoutPlanId = 0
  for (const status of INVENTORY_STATUSES) {
    const rows = await store.query<{ razorpayPlanId?: string | null }>(SUBSCRIPTIONS, { where: [{ field: 'status', op: '==', value: status }], ...(opts.pageLimit ? { limit: opts.pageLimit } : {}) })
    for (const row of rows) {
      const id = row.data.razorpayPlanId
      if (id == null || id === '') { withoutPlanId++; continue }
      if (!validPlanId(id)) { invalidPlanIds++; continue }
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  const configured = new Set((opts.configuredPlanIds ?? []).filter((x): x is string => validPlanId(x)))
  for (const id of configured) if (!counts.has(id)) counts.set(id, 0)
  const plans: PlanInventoryRow[] = []
  for (const [planId, subscriptions] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const r = await port.read(planId)
    plans.push({ planId, subscriptions, configured: configured.has(planId), coverage: r.status === 'present' ? 'recorded' : r.status })
  }
  const approved = withoutPlanIdCovered(withoutPlanId, opts.withoutPlanIdDisposition)
  return { plans, invalidPlanIds, withoutPlanId, withoutPlanIdApproved: approved && withoutPlanId > 0 ? withoutPlanId : 0, complete: invalidPlanIds === 0 && approved && plans.every((p) => p.coverage === 'recorded') }
}

export interface BackfillResult { planId: string; result: PlanFactsWrite | 'not_found' | 'lookup_failed' | 'skipped_recorded' | 'skipped_conflict' }

/**
 * Backfill (operator-run, pre-release): for each plan id the inventory reports as missing, ONE read-only
 * plan read through the injected `fetchPlan` (production: razorpay.ts fetchPlanEntity) and a
 * create-only record of a successful, complete read. Never overwrites; a conflict opens a review;
 * a failed / not-found read records nothing (the plan stays uncovered and is reported).
 */
export async function backfillPlanFacts(
  inventory: PlanInventory,
  port: PlanFactsPort,
  fetchPlan: (planId: string) => Promise<PeriodPlanLookup>,
  now: () => number = Date.now,
): Promise<BackfillResult[]> {
  const out: BackfillResult[] = []
  for (const row of inventory.plans) {
    if (row.coverage === 'recorded') { out.push({ planId: row.planId, result: 'skipped_recorded' }); continue }
    if (row.coverage === 'conflict') { out.push({ planId: row.planId, result: 'skipped_conflict' }); continue }
    if (row.coverage === 'mode_unknown' || port.mode === 'unknown') { out.push({ planId: row.planId, result: 'mode_unknown' }); continue }
    let live: PeriodPlanLookup
    try { live = await fetchPlan(row.planId) } catch { live = 'error' }
    if (live === 'not_found') { out.push({ planId: row.planId, result: 'not_found' }); continue }
    if (!live || typeof live !== 'object' || live.id !== row.planId) { out.push({ planId: row.planId, result: 'lookup_failed' }); continue }
    const result = await port.record(live, { retrievedAt: now(), provenance: { endpoint: 'GET /v1/plans/:id', via: 'backfill', subscriptionId: null, kind: null } })
    out.push({ planId: row.planId, result })
  }
  return out
}

// ── Counts-only, read-only coverage dry run (2026-12-22; docs/trustseal/plan-facts-backfill.md) ──

/** A view of `store` that can only READ: every write method throws (the dry run cannot write by construction). */
export function readOnlyStore(store: DocumentStore): DocumentStore {
  const refuse = (op: string) => async () => { throw new Error(`read-only dry run: ${op} refused`) }
  return {
    name: `${store.name}:read-only`,
    get: (c, id) => store.get(c, id),
    query: (c, o) => store.query(c, o),
    set: refuse('set') as DocumentStore['set'],
    create: refuse('create') as DocumentStore['create'],
    update: refuse('update') as DocumentStore['update'],
    delete: refuse('delete') as DocumentStore['delete'],
    increment: refuse('increment') as DocumentStore['increment'],
  }
}

type CoverageCounts = { recorded: number; missing: number; conflict: number; error: number }
export interface PlanFactsDryRun {
  readOnly: true
  /** The server key's mode at run time ('unknown' ⇒ nothing can be relied on: fail closed). */
  serverMode: RazorpayMode
  subscriptionsExamined: number
  uniquePlanIds: number
  withoutPlanId: number
  /** (PR #138 F10) of those, covered by an owner-approved disposition (0 when none is given) */
  withoutPlanIdApproved: number
  invalidPlanIds: number
  /** Per-mode record coverage of the unique plan ids (each id counted once per mode). */
  coverage: { test: CoverageCounts; live: CoverageCounts }
  /** Unique plan ids with a review marker (conflicting facts) in either mode. */
  conflictingPlanIds: number
  /** Plan ids that cannot be covered from records: invalid, missing in the server mode, or any id when the mode is unknown. */
  unverifiable: number
  /** Every unique plan id is recorded in the server mode, none conflicts, and the mode is known. */
  complete: boolean
}

/**
 * READ-ONLY, COUNTS-ONLY coverage dry run: every plan id referenced by a subscription in a renewable
 * status, and whether a record covers it in each mode. Returns numbers only — no plan ids, account,
 * subscription, customer or payment data. Writes are impossible (readOnlyStore). It does not call
 * Razorpay. Run against Production ONLY with the owner's authorisation (operator procedure).
 */
export async function planFactsDryRun(store: DocumentStore, opts: { serverMode?: RazorpayMode; pageLimit?: number; withoutPlanIdDisposition?: WithoutPlanIdDisposition | null } = {}): Promise<PlanFactsDryRun> {
  const ro = readOnlyStore(store)
  const serverMode = opts.serverMode ?? razorpayMode()
  const ids = new Set<string>()
  let examined = 0, withoutPlanId = 0, invalidPlanIds = 0
  for (const status of INVENTORY_STATUSES) {
    const rows = await ro.query<{ razorpayPlanId?: string | null }>(SUBSCRIPTIONS, { where: [{ field: 'status', op: '==', value: status }], ...(opts.pageLimit ? { limit: opts.pageLimit } : {}) })
    for (const row of rows) {
      examined++
      const id = row.data.razorpayPlanId
      if (id == null || id === '') { withoutPlanId++; continue }
      if (!validPlanId(id)) { invalidPlanIds++; continue }
      ids.add(id)
    }
  }
  const zero = (): CoverageCounts => ({ recorded: 0, missing: 0, conflict: 0, error: 0 })
  const coverage = { test: zero(), live: zero() }
  let conflicting = 0, missingInServerMode = 0
  for (const id of ids) {
    let anyConflict = false
    for (const mode of ['test', 'live'] as const) {
      const r = await storePlanFacts(ro, mode).read(id)
      const k = r.status === 'present' ? 'recorded' : r.status === 'conflict' ? 'conflict' : r.status === 'missing' ? 'missing' : 'error'
      coverage[mode][k]++
      if (k === 'conflict') anyConflict = true
      if (mode === serverMode && k !== 'recorded') missingInServerMode++
    }
    if (anyConflict) conflicting++
  }
  const unverifiable = invalidPlanIds + (serverMode === 'unknown' ? ids.size : missingInServerMode)
  const approved = withoutPlanIdCovered(withoutPlanId, opts.withoutPlanIdDisposition)
  return {
    readOnly: true, serverMode, subscriptionsExamined: examined, uniquePlanIds: ids.size, withoutPlanId, withoutPlanIdApproved: approved && withoutPlanId > 0 ? withoutPlanId : 0, invalidPlanIds, coverage,
    conflictingPlanIds: conflicting, unverifiable, complete: serverMode !== 'unknown' && invalidPlanIds === 0 && missingInServerMode === 0 && conflicting === 0 && approved,
  }
}
