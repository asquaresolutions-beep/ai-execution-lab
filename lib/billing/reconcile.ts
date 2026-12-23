// ─────────────────────────────────────────────────────────────────
// lib/billing/reconcile.ts  (asq-trustseal-billing-b2-3)
// Billing reconciliation SERVICE — recovers subscription state when webhooks are
// missed, delayed, duplicated, or arrive out of order. Razorpay is the source of
// truth: we read its current snapshot and heal local state via the PURE
// reconcileSubscription() in webhook.ts (same model used by the webhook path).
//
// Both the store AND the snapshot fetcher are INJECTED (ports), so the whole
// service is unit-tested at runtime against a fake store + fake fetcher with zero
// network. The cron route supplies the real getStore() + fetchSubscriptionSnapshot.
//
// Guarantees:
//   • Idempotent — no drift ⇒ no write.
//   • Fail-closed — a fetch error / missing snapshot SKIPS that account; it never
//     downgrades or clears local state on a transient failure.
//   • Server-authoritative — Razorpay snapshot wins; the client is never consulted.
// ─────────────────────────────────────────────────────────────────
import { randomUUID, createHash } from 'node:crypto'
import { reconcileSubscription } from './webhook.ts'
import type { RazorpaySnapshot, BillingOpts, PlanConflictReport } from './webhook.ts'
import { ensurePlanConflictAudit, periodVerificationReport, commitSubscription, indexVerifiedPayment, keepConcurrentCancel, verifiedIndexRefs, indexWritesFor } from './writer.ts'
import { SUBSCRIPTIONS, AUDIT_LOG, OPERATOR_OPS, OPERATOR_RATE } from './model.ts'
import type { Subscription, SubscriptionStatus } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'
import { gatePeriodPayment, settlePeriodPayment, periodClaim, periodReviewDetail, PERIOD_MAX_ATTEMPTS } from './period-payment.ts'
import { CommitContentionError, commitWithRetry } from './atomic.ts'
import type { Decision } from './atomic.ts'
import type { PeriodVerifier, PeriodReviewDetail } from './period-payment.ts'
import { storePlanFacts } from './plan-facts.ts'
import type { PeriodVerificationReport } from './writer.ts'
import { preloadLegacyRefunds, refundGuardRefs, guardMemo, refundGuardWrites, markHeldPayment } from './refund-guard.ts'
import { rotation, startSweepRun, saveSweepCursor } from './sweep-cursor.ts'

// Port: fetch the current Razorpay snapshot for a subscription id (null if absent).
export type SubscriptionFetcher = (subscriptionId: string) => Promise<RazorpaySnapshot | null>

export interface ReconcileOutcome {
  uid: string
  changed: boolean
  healed: boolean
  from: SubscriptionStatus | 'none'
  to: SubscriptionStatus | 'none'
  /** commit_conflict: the conditional commit kept conflicting (nothing written; the next run retries). record_changed: the record moved to another subscription meanwhile. */
  skipped?: 'no_subscription' | 'fetch_error' | 'no_snapshot' | 'commit_conflict' | 'record_changed'
  planConflict?: boolean // Release 1: Razorpay's plan id contradicted the stored tier (no tier change, no extension)
  conflictReport?: PlanConflictReport // the record's open (or just resolved) plan conflict
  conflictAuditPending?: boolean // its audit entry could not be written this run (the next run backfills it)
  periodVerification?: PeriodVerificationReport // a period extension / upgrade was checked against payment evidence
}

/** Reconcile options: BillingOpts plus the renewal payment verifier (absent ⇒ fail-closed: no extension). */
export type ReconcileOpts = BillingOpts & { verifyPeriodPayment?: PeriodVerifier; /** (PR #138 F3) provider calls of this account must end by then */ deadlineAt?: number }

/** Reconcile one account's subscription against Razorpay. Fail-closed + idempotent. */
export async function reconcileAccount(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  now: number = Date.now(),
  opts: ReconcileOpts = {}, // paused defaults to PAID_BILLING_PAUSED (Release 1 first-grant hold); env to process.env
): Promise<ReconcileOutcome> {
  const local = (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
  const from = local?.status ?? 'none'
  if (!local || !local.razorpaySubscriptionId) {
    return { uid, changed: false, healed: false, from, to: from, skipped: 'no_subscription' }
  }

  let snap: RazorpaySnapshot | null
  try {
    snap = await fetcher(local.razorpaySubscriptionId)
  } catch {
    return { uid, changed: false, healed: false, from, to: from, skipped: 'fetch_error' } // fail-closed: keep local
  }
  if (!snap) return { uid, changed: false, healed: false, from, to: from, skipped: 'no_snapshot' }

  const r = reconcileSubscription(local, snap, now, opts)
  const pc = { ...(r.planConflict ? { planConflict: true } : {}), ...(r.conflictReport ? { conflictReport: r.conflictReport } : {}) }
  if (!r.changed || !r.next) return { uid, changed: false, healed: false, from: r.from, to: r.to, ...pc, ...(await conflictAudit(store, uid, local, now)) }

  // Renewal / upgrade payment verification: never an extension or raise from a snapshot alone. Without
  // verified evidence the earned period is kept (never revoked) and a periodPending marker stored.
  // Stage 1: past the retry budget the same gate rechecks weekly (periodRecheckDue); plan facts of a
  // successful plan read are recorded create-only (plan-facts.ts).
  // Release 1 (2026-12-22): verification OUTSIDE the commit (memoised), then ONE conditional commit that
  // recomputes the heal from the FRESH record each attempt (never a provider call inside it).
  const memo = new Map()
  const gateOpts = { now, env: opts.env, source: 'reconcile' as const, verifyCtx: { planFacts: storePlanFacts(store) }, memo }
  await gatePeriodPayment(local, r.next, { ...gateOpts, verify: opts.verifyPeriodPayment, ...(opts.deadlineAt != null ? { deadlineAt: opts.deadlineAt } : {}) })
  type Step = { kind: 'gone' } | { kind: 'noop'; r: ReturnType<typeof reconcileSubscription> } | { kind: 'write'; r: ReturnType<typeof reconcileSubscription>; g: ReturnType<typeof settlePeriodPayment> }
  // (PR #138 N1) legacy refund rows checked here; the payment's refund state is read INSIDE the commit
  await preloadLegacyRefunds(store, memo)
  const ixRefs = verifiedIndexRefs(memo) // (PR #138 F4) the index row commits with the verified record
  const refs = [...ixRefs, ...refundGuardRefs(memo, uid)]
  let c
  try {
    c = await commitSubscription<Step>(store, uid, (cur, extra) => {
      if (!cur || cur.razorpaySubscriptionId !== local.razorpaySubscriptionId) return { next: null, result: { kind: 'gone' } }
      const r2 = reconcileSubscription(cur, snap, now, opts)
      if (!r2.changed || !r2.next) return { next: null, result: { kind: 'noop', r: r2 } }
      // a cancel recorded while the snapshot / provider reads were in flight is newer than the snapshot (P8)
      const healed = keepConcurrentCancel(local, cur, r2.next, (base) => { const x = reconcileSubscription(base, snap, now, opts); return x.changed ? x.next : null })
      if (!healed) return { next: null, result: { kind: 'noop', r: { ...r2, changed: false, next: null, to: cur.status } } }
      const guard = guardMemo(memo, refs, extra)
      const g0 = settlePeriodPayment(cur, healed, { ...gateOpts, memo: guard.memo, verifierPresent: !!opts.verifyPeriodPayment })
      const granted = g0.outcome === 'verified'
      const g = granted ? g0 : { ...g0, next: markHeldPayment(g0.next, guard.held) }
      return { next: g.next, result: { kind: 'write', r: r2, g }, extra: [...(granted ? indexWritesFor(g.next, refs, extra) : []), ...refundGuardWrites(g.next, granted, granted ? [] : guard.held, uid, refs, extra, now)] }
    }, { label: 'reconcile.account', extraRefs: refs })
  } catch (e) {
    if (e instanceof CommitContentionError) return { uid, changed: false, healed: false, from, to: from, skipped: 'commit_conflict', ...pc }
    throw e
  }
  const step = c.result as Step
  if (step.kind === 'gone') return { uid, changed: false, healed: false, from, to: c.current?.status ?? 'none', skipped: 'record_changed' }
  if (step.kind === 'noop') {
    const pc2 = { ...(step.r.planConflict ? { planConflict: true } : {}), ...(step.r.conflictReport ? { conflictReport: step.r.conflictReport } : {}) }
    return { uid, changed: false, healed: false, from: step.r.from, to: step.r.to, ...pc2, ...(await conflictAudit(store, uid, c.current as Subscription, now)) }
  }
  const { g } = step
  const r3 = step.r
  const next = g.next
  const held = g.outcome !== 'not_needed' && g.outcome !== 'verified'
  const report = periodVerificationReport(g)
  const pv = report ? { periodVerification: report } : {}
  const pc3 = { ...(r3.planConflict ? { planConflict: true } : {}), ...(r3.conflictReport ? { conflictReport: r3.conflictReport } : {}) }
  if (g.outcome === 'verified') await indexVerifiedPayment(store, next)
  return { uid, changed: true, healed: !held, from: r3.from, to: held ? next.status : r3.to, ...pc3, ...pv, ...(await conflictAudit(store, uid, next, now)) }
}

// The conflict's audit entry, after the record is stored (also backfills one written by an
// earlier run or the webhook path that did not land). A failure never fails the account's heal.
async function conflictAudit(store: DocumentStore, uid: string, after: Subscription, now: number): Promise<{ conflictAuditPending?: true }> {
  if (!after.planConflict) return {}
  try { await ensurePlanConflictAudit(store, { uid, after, at: now, via: 'reconcile' }); return {} } catch { return { conflictAuditPending: true } }
}

/**
 * (PR #138 F3) The billing-reconcile cron's shared deadline inside its 60 s maxDuration (vercel.json):
 * the account sweep starts no account after CRON_ACCOUNTS_BUDGET_MS, the refund sweep no payment after
 * CRON_REFUNDS_BUDGET_MS, and operator-operation recovery keeps the remaining time. Unfinished work is
 * reported in the response (F11) and picked up by the next run.
 */
export const CRON_ACCOUNTS_BUDGET_MS = 30_000
export const CRON_REFUNDS_BUDGET_MS = 45_000

export interface ReconcileSweep {
  scanned: number
  healed: number
  outcomes: ReconcileOutcome[]
  /** (PR #138 F3) accounts left for the next run because the sweep's deadline (or per-run cap) was reached. */
  deferred: number
  /** (PR #138 N2) the rotation wrapped to the start during this run (a full pass completed). */
  wrapped?: boolean
  /** (PR #138 N2) the id after which the next run resumes (null: from the beginning). */
  cursor?: string | null
}

// Subscriptions in these states can drift and are worth re-checking. 'expired' is
// terminal (no further changes) so it is intentionally excluded from the sweep.
const SWEEP_STATUSES: SubscriptionStatus[] = ['created', 'active', 'past_due', 'halted', 'cancelled']
/** (PR #138 N2) the durable cursor of the account sweep (lib/billing/sweep-cursor.ts). */
export const RECONCILE_SWEEP = 'reconcile'
const CURSOR_SAVE_EVERY = 20

/**
 * Sweep reconcilable subscriptions and heal drift. (PR #138 N2) Rotating, durable progress: the
 * accounts are visited in ascending id order starting right after the last account the previous run
 * handled (sweep-cursor.ts), `limit` documents per page and at most `maxAccounts` per run, until the
 * shared cron deadline. An account deferred by the deadline or the cap is the first one of the next run,
 * so later accounts are never starved; each id is visited at most once per run.
 */
export async function reconcileDue(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  opts: { now?: number; limit?: number; maxAccounts?: number; paused?: boolean; env?: Record<string, string | undefined>; verifyPeriodPayment?: PeriodVerifier; deadlineAt?: number; clock?: () => number } = {},
): Promise<ReconcileSweep> {
  const now = opts.now ?? Date.now()
  const limit = Math.max(1, opts.limit ?? 100)
  const maxAccounts = Math.max(1, opts.maxAccounts ?? limit * SWEEP_STATUSES.length)
  const clock = opts.clock ?? Date.now
  const seen = new Set<string>()
  const outcomes: ReconcileOutcome[] = []
  let deferred = 0
  const run = await startSweepRun(store, RECONCILE_SWEEP)
  const rot = rotation<Subscription>(store, SUBSCRIPTIONS, run.start, limit)
  let cursor = run.start, sinceSave = 0, stopped = false
  const save = () => saveSweepCursor(store, RECONCILE_SWEEP, { ...run, passes: run.passes + (rot.wrapped ? 1 : 0) }, cursor, now)

  for (let page = await rot.next(); page.length; page = stopped ? [] : await rot.next()) {
    for (const row of page) {
      if (stopped) { if (SWEEP_STATUSES.includes(row.data?.status as SubscriptionStatus) && !seen.has(row.id)) deferred++; continue }
      if (!SWEEP_STATUSES.includes(row.data?.status as SubscriptionStatus) || seen.has(row.id)) { cursor = row.id; continue }
      // (PR #138 F3) the shared cron deadline: stop starting accounts once it is reached (the refund
      // sweep and operator recovery keep their reserved time); (N2) the next run resumes HERE
      if ((opts.deadlineAt != null && clock() >= opts.deadlineAt) || seen.size >= maxAccounts) { stopped = true; deferred++; continue }
      seen.add(row.id)
      const fwd: ReconcileOpts = {}
      if (opts.verifyPeriodPayment) fwd.verifyPeriodPayment = opts.verifyPeriodPayment
      if (opts.paused !== undefined) fwd.paused = opts.paused
      if (opts.env !== undefined) fwd.env = opts.env
      if (opts.deadlineAt != null) fwd.deadlineAt = opts.deadlineAt
      outcomes.push(await reconcileAccount(store, fetcher, row.id, now, fwd))
      cursor = row.id
      if (++sinceSave >= CURSOR_SAVE_EVERY) { sinceSave = 0; await save() }
    }
  }
  await save()

  return { scanned: seen.size, healed: outcomes.filter((o) => o.healed).length, outcomes, deferred, wrapped: rot.wrapped, cursor }
}

// ── Release 1 (2026-12-22): audited, bound, idempotent operator re-verification of a pending claim ──
//
// Hardening over Stage 1 (review findings P1–P5):
//   • ONE atomic commit writes the subscription record AND the operation's completion (commitWithRetry):
//     a slower reconcile can no longer overwrite a verified operator result, nor the reverse;
//   • the operationId is BOUND (ts_billing_operator_ops/<opId>: account, subscription, claimed period):
//     reusing it for another account or claim is refused (operation_id_conflict), never 'duplicate';
//   • a lease (OPERATOR_LEASE_MS) marks an in-flight operation; a crash leaves a recoverable row: the
//     same operationId takes it over once the lease expired, and the cron's recovery sweep marks rows
//     left longer than OPERATOR_ABANDON_MS as 'abandoned' (audited) — no unrecoverable phantom;
//   • per-claim cooldown (OPERATOR_CLAIM_COOLDOWN_MS), one in-flight operation per account, and a
//     per-operator hourly budget (OPERATOR_HOURLY_LIMIT) bound the provider calls an operator can cause;
//   • every request, refusal and outcome is audited (create-only, deterministic ids; backfilled on replay).
// The lease and limits only reduce duplicate work; correctness comes from the conditional commit.

export const OPERATOR_LEASE_MS = 2 * 60 * 1000
export const OPERATOR_ABANDON_MS = 60 * 60 * 1000
export const OPERATOR_CLAIM_COOLDOWN_MS = 15 * 60 * 1000
export const OPERATOR_HOURLY_LIMIT = 10

export interface PeriodRecheckRequest {
  uid: string
  /** The AUTHENTICATED operator identity (set by the route from a verified credential; never a request field). */
  operator: string
  /** Why (free text, bounded; stored in the audit entry). */
  reason: string
  /** Idempotency key chosen by the caller: bound to this account + claim; never runs a second verification. */
  operationId: string
}
export type PeriodRecheckStatus = 'rechecked' | 'duplicate' | 'refused' | 'failed'
export type PeriodRecheckRefusal =
  | 'invalid_request' | 'no_verifier' | 'no_subscription' | 'not_pending' | 'mismatch_final' | 'fetch_error' | 'no_snapshot' | 'no_claim' | 'claim_changed'
  | 'operation_id_conflict' | 'cooldown' | 'operation_in_progress' | 'rate_limited' | 'rate_limit_unavailable' | 'commit_conflict'
export interface PeriodRecheckResult {
  status: PeriodRecheckStatus
  /** refused / failed: why nothing (more) was checked or committed. */
  refusal?: PeriodRecheckRefusal
  outcome?: 'verified' | 'pending' | 'mismatch' | 'exhausted' | 'already_verified'
  review?: PeriodReviewDetail | null
  /** duplicate: the outcome the first request with this operationId recorded (null while it is still running). */
  previous?: { outcome: string | null; at: number | null; state?: OperatorOpState }
}

export type OperatorOpState = 'requested' | 'completed' | 'refused' | 'failed' | 'abandoned'
/** One operator operation (create-only id = operationId; state only moves forward, by conditional commit). */
export interface OperatorOp {
  id: string
  kind: 'period_recheck' | 'refund_review'
  operationId: string
  uid: string
  subscriptionId: string | null
  /** The claimed period end (period_recheck) / the refunded payment id (refund_review) it is bound to. */
  periodEnd: number | null
  paymentId?: string | null
  operator: string
  state: OperatorOpState
  claimToken: string
  leaseUntil: number
  takeovers: number
  createdAt: number
  updatedAt: number
  completedAt: number | null
  outcome: string | null
  refusal: string | null
  attemptsAfter: number | null
  pendingReason: string | null
  nextRecheckAt: number | null
}

/** Deterministic audit-entry ids of one operator recheck (request + result; create-only). */
export function periodRecheckAuditId(operationId: string, part: 'request' | 'result' | 'abandoned'): string {
  return `billing-period-recheck:${operationId}:${part}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
}
const opDocId = (operationId: string) => `op_${operationId}`
const rateDocId = (operator: string, now: number) => `${createHash('sha256').update(operator).digest('hex').slice(0, 24)}_${Math.floor(now / 3_600_000)}`

const OPERATOR_RE = /^[A-Za-z0-9 ._@-]{1,64}$/
const OPERATION_RE = /^[A-Za-z0-9_-]{8,80}$/

type ClaimOutcome = { kind: 'claimed'; op: OperatorOp } | { kind: 'existing'; op: OperatorOp }

/** Create (or, after an expired lease of the SAME binding, take over) the operation row — one conditional commit. */
async function claimOperation(store: DocumentStore, fresh: OperatorOp, now: number): Promise<ClaimOutcome> {
  const ref = { collection: OPERATOR_OPS, id: fresh.id }
  const c = await commitWithRetry<ClaimOutcome>(store, [ref], ([d]) => {
    const op = d as OperatorOp | null
    if (!op) return { writes: [{ ...ref, data: fresh }], result: { kind: 'claimed', op: fresh } }
    const sameBinding = op.kind === fresh.kind && op.uid === fresh.uid && op.subscriptionId === fresh.subscriptionId && op.periodEnd === fresh.periodEnd && (op.paymentId ?? null) === (fresh.paymentId ?? null)
    if (op.state === 'requested' && op.leaseUntil <= now && sameBinding) {
      const taken: OperatorOp = { ...op, claimToken: fresh.claimToken, leaseUntil: now + OPERATOR_LEASE_MS, takeovers: (op.takeovers ?? 0) + 1, updatedAt: now }
      return { writes: [{ ...ref, data: taken }], result: { kind: 'claimed', op: taken } }
    }
    return { writes: [], result: { kind: 'existing', op } }
  }, { label: 'operator.claim' })
  return c.result
}

/** Move an operation THIS caller holds to a final state (no-op if the lease was lost). */
async function finalizeOperation(store: DocumentStore, id: string, token: string, patch: Partial<OperatorOp>, now: number): Promise<OperatorOp | null> {
  const ref = { collection: OPERATOR_OPS, id }
  const c = await commitWithRetry<OperatorOp | null>(store, [ref], ([d]) => {
    const op = d as OperatorOp | null
    if (!op || op.claimToken !== token || op.state !== 'requested') return { writes: [], result: null }
    const done: OperatorOp = { ...op, ...patch, updatedAt: now, completedAt: now }
    return { writes: [{ ...ref, data: done }], result: done }
  }, { label: 'operator.finalize' })
  return c.result
}

/** The create-only outcome audit of a final operation (also the backfill on a replay after a crash). */
async function ensureResultAudit(store: DocumentStore, op: OperatorOp, status: PeriodRecheckStatus): Promise<void> {
  if (op.state === 'requested') return
  await store.create(AUDIT_LOG, periodRecheckAuditId(op.operationId, op.state === 'abandoned' ? 'abandoned' : 'result'), {
    ts: op.completedAt ?? op.updatedAt, action: op.state === 'abandoned' ? 'billing.period_recheck_abandoned' : 'billing.period_recheck', actor: `operator:${op.operator}`, subject: op.uid, ok: op.outcome === 'verified',
    meta: { operationId: op.operationId, status, state: op.state, refusal: op.refusal ?? null, outcome: op.outcome ?? null,
      attemptsAfter: op.attemptsAfter ?? null, pendingReason: op.pendingReason ?? null, nextRecheckAt: op.nextRecheckAt ?? null, takeovers: op.takeovers ?? 0 },
  })
}

function duplicateOf(op: OperatorOp): PeriodRecheckResult {
  return { status: 'duplicate', previous: { outcome: op.state === 'requested' ? null : op.outcome ?? null, at: op.state === 'requested' ? null : op.completedAt ?? null, state: op.state } }
}

/**
 * Operator-triggered re-verification of a record's PENDING renewal / upgrade claim (typically one whose
 * retry budget is spent). It runs the SAME path as the webhook and the daily reconcile: the current
 * Razorpay snapshot → reconcileSubscription → gatePeriodPayment with the same verifier, only with
 * `force` (one provider check regardless of the budget / weekly timing) — then ONE conditional commit
 * that recomputes from the FRESH record (re-applying the memoised check, never calling Razorpay again)
 * and completes the operation row in the same commit. It never grants, extends or records anything
 * without verified evidence; never re-opens a mismatch; never resets attempts (operatorRechecks counted).
 * The audit entries carry the operator identity, the reason and internal ids / dates only.
 */
export async function recheckPeriodPayment(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  req: PeriodRecheckRequest,
  opts: ReconcileOpts & { now?: number } = {},
): Promise<PeriodRecheckResult> {
  const now = opts.now ?? Date.now()
  const operator = typeof req?.operator === 'string' ? req.operator.trim() : ''
  const reason = typeof req?.reason === 'string' ? req.reason.trim() : ''
  if (!req || typeof req.uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(req.uid) || !OPERATOR_RE.test(operator)
    || reason.length < 3 || reason.length > 500 || typeof req.operationId !== 'string' || !OPERATION_RE.test(req.operationId)) {
    return { status: 'refused', refusal: 'invalid_request' }
  }
  if (!opts.verifyPeriodPayment) return { status: 'refused', refusal: 'no_verifier' }
  const reqId = periodRecheckAuditId(req.operationId, 'request')
  const id = opDocId(req.operationId)
  const token = randomUUID()

  // 1) bind + claim the operation id (conditional commit; concurrent identical requests: exactly one proceeds)
  const local0 = (await store.get<Subscription>(SUBSCRIPTIONS, req.uid))?.data ?? null
  const p0 = local0?.periodPending
  const fresh: OperatorOp = {
    id, kind: 'period_recheck', operationId: req.operationId, uid: req.uid, subscriptionId: local0?.razorpaySubscriptionId ?? null,
    // a change hold is not a payment claim: it never binds the operation's period
    periodEnd: p0 && p0.subscriptionId === local0?.razorpaySubscriptionId && p0.kind !== 'change' ? p0.periodEnd : null, operator, state: 'requested', claimToken: token,
    leaseUntil: now + OPERATOR_LEASE_MS, takeovers: 0, createdAt: now, updatedAt: now, completedAt: null,
    outcome: null, refusal: null, attemptsAfter: null, pendingReason: null, nextRecheckAt: null,
  }
  const claimed = await claimOperation(store, fresh, now)
  if (claimed.kind === 'existing') {
    const op = claimed.op
    // the binding is checked for finished operations too, whenever the record now carries a claim: a
    // replay after success (nothing pending any more) is a duplicate; a different claim is a conflict
    const rebound = op.state === 'requested'
      ? op.subscriptionId !== fresh.subscriptionId || op.periodEnd !== fresh.periodEnd
      : (fresh.subscriptionId != null && op.subscriptionId !== fresh.subscriptionId) || (fresh.periodEnd != null && op.periodEnd !== fresh.periodEnd)
    if (op.kind !== 'period_recheck' || op.uid !== req.uid || rebound) {
      // never reported as 'duplicate': the id belongs to another account / claim
      await store.create(AUDIT_LOG, `${periodRecheckAuditId(req.operationId, 'request')}:conflict:${now}`.slice(0, 220), {
        ts: now, action: 'billing.period_recheck_refused', actor: `operator:${operator}`, subject: req.uid, ok: false,
        meta: { operationId: req.operationId, refusal: 'operation_id_conflict' },
      })
      return { status: 'refused', refusal: 'operation_id_conflict' }
    }
    await ensureResultAudit(store, op, op.state === 'completed' ? 'rechecked' : op.state === 'refused' ? 'refused' : 'failed') // backfill after a crash
    return duplicateOf(op)
  }
  const op = claimed.op

  // 2) durable request audit BEFORE any provider call (create-only; a takeover finds it present)
  await store.create(AUDIT_LOG, reqId, {
    ts: now, action: 'billing.period_recheck_requested', actor: `operator:${operator}`, subject: req.uid, ok: true,
    meta: { operationId: req.operationId, reason, subscriptionId: p0?.subscriptionId ?? local0?.razorpaySubscriptionId ?? null, kind: p0?.kind ?? null, planId: p0?.planId ?? null,
      periodStart: p0?.periodStart ?? null, periodEnd: p0?.periodEnd ?? null,
      paidThrough: typeof local0?.currentEnd === 'number' ? local0.currentEnd : null, attemptsBefore: p0?.attempts ?? null, exhausted: !!p0 && p0.attempts >= PERIOD_MAX_ATTEMPTS },
  })

  const finish = async (r: PeriodRecheckResult, final?: OperatorOp | null): Promise<PeriodRecheckResult> => {
    const done = final ?? await finalizeOperation(store, id, token, {
      state: r.status === 'rechecked' ? 'completed' : r.status === 'failed' ? 'failed' : 'refused',
      outcome: r.outcome ?? null, refusal: r.refusal ?? null,
      attemptsAfter: r.review?.attempts ?? null, pendingReason: r.review?.pendingReason ?? null, nextRecheckAt: r.review?.nextRecheckAt ?? null,
    }, now)
    if (done) await ensureResultAudit(store, done, r.status)
    return r
  }

  const local = local0
  const p = local?.periodPending
  if (!local || !local.razorpaySubscriptionId) return finish({ status: 'refused', refusal: 'no_subscription' })
  if (!p || p.subscriptionId !== local.razorpaySubscriptionId || p.kind === 'change') return finish({ status: 'refused', refusal: 'not_pending' })
  if (p.state === 'mismatch') return finish({ status: 'refused', refusal: 'mismatch_final' })
  // 3) bounds: per-claim cooldown, one in-flight operation per account, per-operator hourly budget
  if (typeof p.lastOperatorRecheckAt === 'number' && now - p.lastOperatorRecheckAt < OPERATOR_CLAIM_COOLDOWN_MS) return finish({ status: 'refused', refusal: 'cooldown', review: periodReviewDetail(local) })
  const inflight = await store.query<OperatorOp>(OPERATOR_OPS, { where: [{ field: 'uid', op: '==', value: req.uid }, { field: 'state', op: '==', value: 'requested' }], limit: 20 })
  if (inflight.some((r) => r.id !== id && r.data.id !== id && typeof r.data.leaseUntil === 'number' && r.data.leaseUntil > now)) return finish({ status: 'refused', refusal: 'operation_in_progress' })
  if (op.takeovers === 0) {
    let used: number
    try { used = await store.increment(OPERATOR_RATE, rateDocId(operator, now), 'count', 1) } catch { return finish({ status: 'refused', refusal: 'rate_limit_unavailable' }) }
    if (typeof used === 'number' && used > OPERATOR_HOURLY_LIMIT) return finish({ status: 'refused', refusal: 'rate_limited' })
  }

  // 4) provider verification OUTSIDE the commit (the SAME path as the sweep; memoised)
  let snap: RazorpaySnapshot | null
  try { snap = await fetcher(local.razorpaySubscriptionId) } catch { return finish({ status: 'refused', refusal: 'fetch_error', review: periodReviewDetail(local) }) }
  if (!snap) return finish({ status: 'refused', refusal: 'no_snapshot', review: periodReviewDetail(local) })
  const r = reconcileSubscription(local, snap, now, opts)
  if (!r.changed || !r.next) return finish({ status: 'refused', refusal: 'no_claim', review: periodReviewDetail(local) })
  const claim = periodClaim(local, r.next, { env: opts.env })
  if (!claim || !claim.query || claim.subscriptionId !== p.subscriptionId || claim.kind !== p.kind || r.next.currentEnd !== p.periodEnd) {
    return finish({ status: 'refused', refusal: 'claim_changed', review: periodReviewDetail(local) })
  }
  const memo = new Map()
  const g = await gatePeriodPayment(local, r.next, { verify: opts.verifyPeriodPayment, now, env: opts.env, source: 'reconcile', force: true, memo, verifyCtx: { planFacts: storePlanFacts(store) } })
  if (g.outcome === 'not_needed') return finish({ status: 'refused', refusal: 'no_claim', review: periodReviewDetail(local) })
  await preloadLegacyRefunds(store, memo) // (PR #138 N1) legacy refund rows; the refund state is read in the commit

  // 5) ONE conditional commit: the record (recomputed from its FRESH state) + the operation's completion
  type Out = { kind: 'lost' } | { kind: 'done'; res: PeriodRecheckResult; op: OperatorOp; next: Subscription | null }
  let out: Out
  try {
    const opRefs = [{ collection: SUBSCRIPTIONS, id: req.uid }, { collection: OPERATOR_OPS, id }, ...verifiedIndexRefs(memo), ...refundGuardRefs(memo, req.uid)] // F4: index row in the same commit; N1: refund state
    let held: string[] = []
    const c = await commitWithRetry<Out>(store, opRefs, (docs) => {
      const [sd, od] = docs
      const cur = sd as Subscription | null
      const o = od as OperatorOp | null
      if (!o || o.claimToken !== token || o.state !== 'requested') return { writes: [], result: { kind: 'lost' } }
      const close = (res: PeriodRecheckResult, next: Subscription | null): Decision<Out> => {
        const done: OperatorOp = { ...o, state: res.status === 'rechecked' ? 'completed' : 'refused', outcome: res.outcome ?? null, refusal: res.refusal ?? null,
          attemptsAfter: res.review?.attempts ?? null, pendingReason: res.review?.pendingReason ?? null, nextRecheckAt: res.review?.nextRecheckAt ?? null, updatedAt: now, completedAt: now }
        const granted = !!next && res.outcome === 'verified'
        const ix = granted ? indexWritesFor(next, opRefs, docs) : []
        const gw = next ? refundGuardWrites(next, granted, granted ? [] : held, req.uid, opRefs, docs, now) : []
        return { writes: [...(next ? [{ collection: SUBSCRIPTIONS, id: req.uid, data: next }] : []), { collection: OPERATOR_OPS, id, data: done }, ...ix, ...gw], result: { kind: 'done', res, op: done, next } }
      }
      if (!cur || cur.razorpaySubscriptionId !== p.subscriptionId) return close({ status: 'refused', refusal: 'claim_changed', review: periodReviewDetail(cur) }, null)
      const lv = cur.lastPeriodVerified
      if (lv && lv.subscriptionId === p.subscriptionId && lv.periodEnd === p.periodEnd && cur.currentEnd === p.periodEnd) return close({ status: 'rechecked', outcome: 'already_verified', review: null }, null)
      const r2 = reconcileSubscription(cur, snap, now, opts)
      const claim2 = r2.changed && r2.next ? periodClaim(cur, r2.next, { env: opts.env }) : null
      const p2 = cur.periodPending
      if (!r2.next || !claim2 || !claim2.query || claim2.subscriptionId !== p.subscriptionId || claim2.kind !== p.kind || r2.next.currentEnd !== p.periodEnd || !p2 || p2.state === 'mismatch') {
        return close({ status: 'refused', refusal: p2?.state === 'mismatch' ? 'mismatch_final' : 'claim_changed', review: periodReviewDetail(cur) }, null)
      }
      const healed = keepConcurrentCancel(local, cur, r2.next, (base) => { const x = reconcileSubscription(base, snap, now, opts); return x.changed ? x.next : null }) ?? r2.next
      const guard = guardMemo(memo, opRefs, docs)
      held = guard.held
      const g2 = settlePeriodPayment(cur, { ...healed, cancelAtCycleEnd: healed.cancelAtCycleEnd || (cur.cancelAtCycleEnd === true && local.cancelAtCycleEnd !== true) }, { now, env: opts.env, source: 'reconcile', force: true, memo: guard.memo, verifierPresent: true })
      if (g2.outcome === 'not_needed') return close({ status: 'refused', refusal: 'no_claim', review: periodReviewDetail(cur) }, null)
      let next = g2.outcome === 'verified' ? g2.next : markHeldPayment(g2.next, held)
      if (next.periodPending) next = { ...next, periodPending: { ...next.periodPending, lastOperatorRecheckAt: now } }
      const outcome = g2.outcome as 'verified' | 'pending' | 'mismatch' | 'exhausted'
      return close({ status: 'rechecked', outcome, review: outcome === 'verified' ? null : periodReviewDetail(next) }, next)
    }, { label: 'operator.period_recheck' })
    out = c.result
  } catch (e) {
    if (!(e instanceof CommitContentionError)) throw e
    return finish({ status: 'failed', refusal: 'commit_conflict', review: periodReviewDetail(local) })
  }
  if (out.kind === 'lost') {
    const now2 = (await store.get<OperatorOp>(OPERATOR_OPS, id))?.data
    return now2 ? duplicateOf(now2) : { status: 'failed', refusal: 'commit_conflict' }
  }
  if (out.next) await conflictAudit(store, req.uid, out.next, now)
  if (out.next && out.res.outcome === 'verified') await indexVerifiedPayment(store, out.next)
  return finish(out.res, out.op)
}

/**
 * Recovery sweep (run by the reconcile cron): operations still 'requested' long after their lease
 * expired (a crash between claim and commit, never retried) are marked 'abandoned' and audited. A
 * same-id retry before then takes the operation over instead. Bounded; aggregate counts only.
 */
export async function recoverOperatorOps(store: DocumentStore, opts: { now?: number; limit?: number } = {}): Promise<{ scanned: number; abandoned: number }> {
  const now = opts.now ?? Date.now()
  const rows = await store.query<OperatorOp>(OPERATOR_OPS, { where: [{ field: 'state', op: '==', value: 'requested' }], limit: opts.limit ?? 50 })
  let abandoned = 0
  for (const row of rows) {
    const o = row.data
    if (!o || typeof o.leaseUntil !== 'number' || o.leaseUntil + OPERATOR_ABANDON_MS > now) continue
    const c = await commitWithRetry<OperatorOp | null>(store, [{ collection: OPERATOR_OPS, id: o.id }], ([d]) => {
      const x = d as OperatorOp | null
      if (!x || x.state !== 'requested' || x.leaseUntil + OPERATOR_ABANDON_MS > now) return { writes: [], result: null }
      const done: OperatorOp = { ...x, state: 'abandoned', refusal: 'abandoned_after_crash', updatedAt: now, completedAt: now }
      return { writes: [{ collection: OPERATOR_OPS, id: x.id, data: done }], result: done }
    }, { label: 'operator.recover' }).catch(() => null)
    if (c?.result) { abandoned++; await ensureResultAudit(store, c.result, 'failed') }
  }
  return { scanned: rows.length, abandoned }
}
