// ─────────────────────────────────────────────────────────────────
// lib/billing/writer.ts  (asq-trustseal-billing-b2)
// Store-bound billing writer — the ONLY code that mutates ts_subscriptions /
// ts_billing_events. The DocumentStore is INJECTED (not fetched here), so this
// layer is store-agnostic and unit-tested at runtime against a fake store, while
// the route supplies the real getStore(). Pure decision logic lives in webhook.ts
// (applyTransition); this file is just persistence + idempotency wiring.
//
// Atomicity (Release 1, 2026-12-22): EVERY write of a ts_subscriptions record goes through ONE
// conditional commit (lib/billing/atomic.ts commitWithRetry): Razorpay verification first, outside the
// commit (memoised), then read the record WITH its version → recompute the transition from that fresh
// record → commit only if the record is still at that version; on conflict re-read and recompute
// (re-applying the memoised provider result, never calling Razorpay again). A slower writer can no
// longer overwrite a newer verified state with an older pending one.
//
// Idempotency model:
//   • ts_billing_events doc id = Razorpay event id.
//   • persistEventOnce skips only FULLY-PROCESSED events → a true replay is a
//     no-op, but a retry of a half-finished event re-processes.
//   • applyTransition is itself idempotent + order-safe, so re-processing never
//     double-applies or downgrades.
// ─────────────────────────────────────────────────────────────────
import { applyTransition, pendingSubscription, planConflictReport, openPlanConflict } from './webhook.ts'
import type { NormalizedSubEvent, BillingOpts, PlanConflictReport } from './webhook.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, AUDIT_LOG, PAYMENT_INDEX, planConflictAuditId } from './model.ts'
import type { Subscription, BillingEvent, SubscriptionStatus, BillingInterval, BillingPlan, PeriodEvidence } from './model.ts'
import { gatePeriodPayment, settlePeriodPayment, periodReviewDetail } from './period-payment.ts'
import type { PeriodVerifier, PeriodOutcome, PeriodReviewDetail, PeriodCheck } from './period-payment.ts'
import { storePlanFacts } from './plan-facts.ts'
import { preloadLegacyRefunds, refundGuardRefs, guardMemo, refundGuardWrites, markHeldPayment } from './refund-guard.ts'
import { commitWithRetry } from './atomic.ts'
import type { DocRef } from './atomic.ts'
import { deriveEntitlement } from './model.ts'

/**
 * Renewal / upgrade payment verification (2026-12-22). A change that would extend an earned paid
 * period, or raise Pro to Business at the cycle boundary, is committed only with verified provider
 * evidence (same subscription, account, configured plan, exact INR catalog price, captured +
 * unrefunded payment linked to that subscription's invoice for that period). Otherwise the paid
 * period already earned is kept unchanged (never revoked) and an operator-visible periodPending
 * marker is stored. No verifier ⇒ fail-closed (no extension).
 */
export interface PeriodVerifyOpts {
  verifyPeriodPayment?: PeriodVerifier
  now?: number
}
export interface PeriodVerificationReport {
  outcome: Exclude<PeriodOutcome, 'not_needed'>
  kind?: 'renewal' | 'upgrade' | 'change'
  reason?: string
  /** Release 1 Stage 1: the operator review detail of an unverified claim (periodReviewDetail). */
  review?: PeriodReviewDetail
}

/** Release 1 Stage 1: the report of a gate result (the review detail only when unverified). */
export function periodVerificationReport(g: { next: Subscription; outcome: PeriodOutcome; kind?: 'renewal' | 'upgrade' | 'change'; reason?: string }): PeriodVerificationReport | undefined {
  if (g.outcome === 'not_needed') return undefined
  const review = g.outcome !== 'verified' ? periodReviewDetail(g.next) : null
  return { outcome: g.outcome, ...(g.kind ? { kind: g.kind } : {}), ...(g.reason ? { reason: g.reason } : {}), ...(review ? { review } : {}) }
}
import type { DocumentStore } from '@/lib/store/adapter'

/**
 * ONE conditional commit of an account's subscription record (plus optional extra documents written
 * in the same commit). `mutate` gets the FRESH record (and extra docs) each attempt and returns the
 * whole next record (null = write nothing) — synchronous, no provider call. Returns the record written
 * (or null) and the mutate result of the attempt that committed.
 */
export async function commitSubscription<R = undefined>(
  store: DocumentStore,
  uid: string,
  mutate: (current: Subscription | null, extra: Array<Record<string, unknown> | null>, attempt: number) => { next: Subscription | null; result?: R; extra?: Array<{ collection: string; id: string; data: object }> },
  opts: { label: string; extraRefs?: DocRef[] },
): Promise<{ written: Subscription | null; current: Subscription | null; result: R | undefined; attempts: number }> {
  const refs: DocRef[] = [{ collection: SUBSCRIPTIONS, id: uid }, ...(opts.extraRefs ?? [])]
  const out = await commitWithRetry(store, refs, (docs, attempt) => {
    const current = (docs[0] as Subscription | null) ?? null
    const m = mutate(current, docs.slice(1), attempt)
    if (m.next && m.next.id !== uid) throw new Error(`billing commit "${opts.label}": record id does not match the account`)
    const writes = [...(m.next ? [{ collection: SUBSCRIPTIONS, id: uid, data: m.next }] : []), ...(m.extra ?? [])]
    return { writes, result: { written: m.next, current, result: m.result } }
  }, { label: opts.label })
  const r = out.result
  return { written: out.committed ? r.written : null, current: r.current, result: r.result, attempts: out.attempts }
}

/**
 * PURE (2026-12-22, review P8): a scheduled cancel that was recorded on the record WHILE this writer's
 * provider reads were in flight (`before` = the record this writer first read, `cur` = the fresh one)
 * is newer than the snapshot / event being applied: it is kept. `compute` recomputes the transition from
 * a base record; when the cancel flag was the only difference the result is "no change" (null).
 */
export function keepConcurrentCancel(before: Subscription | null, cur: Subscription, next: Subscription | null, compute: (base: Subscription) => Subscription | null): Subscription | null {
  if (!next || next.cancelAtCycleEnd === true || cur.cancelAtCycleEnd !== true || before?.cancelAtCycleEnd === true) return next
  const without = compute({ ...cur, cancelAtCycleEnd: false })
  if (!without || without === cur) return null
  return { ...without, cancelAtCycleEnd: true }
}

/** Payment → account index of a verified payment (create-only; lets a refund find its period). */
export interface PaymentIndexRow { paymentId: string; uid: string; subscriptionId: string; kind: 'renewal' | 'upgrade' | 'first'; invoiceId: string | null; periodStart: number | null; periodEnd: number | null; amount: number; verifiedAt: number }

/** Create-only payment index entry of the record's latest verified period (best effort; never fails the caller). */
const PAY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** PURE: the payment-index row of one verified period of `sub` (null if the evidence has no usable id). */
export function paymentIndexRow(sub: Subscription, e: PeriodEvidence | null | undefined): PaymentIndexRow | null {
  if (!e || typeof e.paymentId !== 'string' || !PAY_ID_RE.test(e.paymentId)) return null
  return { paymentId: e.paymentId, uid: sub.accountId ?? sub.id, subscriptionId: e.subscriptionId, kind: e.kind, invoiceId: e.invoiceId ?? null, periodStart: e.periodStart, periodEnd: e.periodEnd, amount: e.amount, verifiedAt: e.verifiedAt }
}

/**
 * (PR #138 F4) The index refs of the payments a pre-commit verification found (memo), so the index row
 * is written IN THE SAME conditional commit as the verified record (durable together, or not at all).
 */
export function verifiedIndexRefs(memo: Map<string, PeriodCheck> | null | undefined): DocRef[] {
  const ids = new Set<string>()
  for (const c of memo?.values() ?? []) if (c && c.status === 'verified' && typeof c.evidence?.paymentId === 'string' && PAY_ID_RE.test(c.evidence.paymentId)) ids.add(c.evidence.paymentId)
  return [...ids].map((id) => ({ collection: PAYMENT_INDEX, id }))
}

/** PURE (PR #138 F4): the index write owed by `next` among the refs read (create-only: an existing row is kept). */
export function indexWritesFor(next: Subscription | null, refs: DocRef[], docs: Array<Record<string, unknown> | null>): Array<{ collection: string; id: string; data: object }> {
  const row = next ? paymentIndexRow(next, next.lastPeriodVerified) : null
  if (!row) return []
  const i = refs.findIndex((r) => r.collection === PAYMENT_INDEX && r.id === row.paymentId)
  return i >= 0 && !docs[i] ? [{ collection: PAYMENT_INDEX, id: row.paymentId, data: row }] : []
}

/**
 * Create-if-absent index row of the record's latest verified payment (a fallback after the commit, and
 * the replay path). Returns whether a row exists now; a failure is NOT fatal — the refund sweep repairs
 * missing rows from the records' own evidence (refunds.ts reconcileRefunds).
 */
export async function indexVerifiedPayment(store: DocumentStore, sub: Subscription | null | undefined): Promise<boolean> {
  const row = sub ? paymentIndexRow(sub, sub.lastPeriodVerified) : null
  if (!row) return false
  try { await store.create(PAYMENT_INDEX, row.paymentId, row); return true } catch { return false }
}

/**
 * Persist the 'created' subscription reference at /subscribe time (before any
 * webhook). Status is 'created' (not entitled); the activation webhook flips it to
 * active. Safe to overwrite a prior non-entitled record (new checkout attempt) —
 * the route guards against overwriting a currently-entitled subscription.
 */
export async function createPendingSubscription(
  store: DocumentStore,
  opts: { uid: string; interval: BillingInterval; razorpaySubscriptionId: string; razorpayPlanId: string; razorpayCustomerId?: string | null; plan?: BillingPlan },
  now: number = Date.now(),
): Promise<Subscription> {
  const sub = pendingSubscription(opts.uid, opts, now)
  // Release 1 (2026-12-22): conditional commit. The route checks entitlement before creating the
  // Razorpay subscription; a record that became entitled in between (an activation webhook landing
  // meanwhile) is never overwritten by the new 'created' record — the existing record is returned.
  const r = await commitSubscription(store, opts.uid, (cur) => (cur && deriveEntitlement(cur, now).active ? { next: null } : { next: sub }), { label: 'subscription.create_pending' })
  return r.written ?? r.current ?? sub
}

/**
 * Record the event under its id, returning firstSeen=false ONLY for a replay of an
 * already-processed event (→ caller no-ops). Half-finished events (processed=false)
 * report firstSeen=true so a retry re-processes them.
 */
export async function persistEventOnce(
  store: DocumentStore,
  event: NormalizedSubEvent,
  payloadDigest: string,
): Promise<{ firstSeen: boolean }> {
  const existing = await store.get<BillingEvent>(BILLING_EVENTS, event.eventId)
  if (existing && existing.data.processed) return { firstSeen: false } // true replay → skip

  const record: BillingEvent = {
    id: event.eventId,
    type: event.type,
    subscriptionId: event.subscriptionId,
    accountId: event.uid,
    payloadDigest,
    receivedAt: Date.now(),
    processed: false,
    // Persist invoice/audit metadata now so B5 (GST invoices) needs no re-fetch.
    paymentId: event.paymentId,
    invoiceId: event.invoiceId,
    amount: event.amount,
    currency: event.currency,
    currentStart: event.currentStart,
    currentEnd: event.currentEnd,
  }
  await store.set<BillingEvent>(BILLING_EVENTS, event.eventId, record)
  return { firstSeen: true }
}

export interface ApplyResult {
  applied: boolean
  previousStatus: SubscriptionStatus | 'none'
  nextStatus: SubscriptionStatus | 'none'
  /** Business-tier protection: the plan conflict this event newly recorded or resolved (none otherwise). */
  planConflict?: PlanConflictReport
  /** The write only recorded / resolved the plan conflict marker (no status, period, tier or plan change). */
  conflictOnly?: boolean
  /** A period extension / upgrade claim was checked against provider payment evidence. */
  periodVerification?: PeriodVerificationReport
}

/**
 * Load the account's subscription, apply the event via the pure state machine, and
 * persist only when state actually changed. No account (no notes.uid, no existing
 * doc) or a no-op (idempotent / out-of-order) returns applied=false.
 */
export async function applyAndUpsert(store: DocumentStore, event: NormalizedSubEvent, opts: BillingOpts & PeriodVerifyOpts = {}): Promise<ApplyResult> {
  const uid = event.uid
  if (!uid) return { applied: false, previousStatus: 'none', nextStatus: 'none' } // no account: nothing to apply
  const now = opts.now ?? Date.now()
  // Renewal / upgrade payment verification: an extension or raise of an earned period needs verified
  // payment evidence; otherwise the earned period is kept and a periodPending marker recorded.
  // 1) provider verification OUTSIDE the commit, on a first read (result memoised by claim);
  const memo = new Map()
  const gateOpts = {
    now, eventId: event.eventId, refs: { invoiceId: event.invoiceId, paymentId: event.paymentId }, env: opts.env, source: 'webhook' as const,
    verifyCtx: { planFacts: storePlanFacts(store) }, // Stage 1: immutable plan-facts records
    memo,
  }
  const pre = (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
  const first = applyTransition(pre, event, opts) // opts.paused defaults to PAID_BILLING_PAUSED
  if (first && first !== pre) await gatePeriodPayment(pre, first, { ...gateOpts, verify: opts.verifyPeriodPayment })
  // 2) conditional commit: recompute the transition from the FRESH record each attempt and settle the
  //    claim with the memoised check only (an older pending decision never overwrites a newer state).
  let periodVerification: PeriodVerificationReport | undefined
  // (PR #138 N1) a refund of the verified payment that landed after the provider read holds the grant:
  // legacy ledger rows are checked here, the payment's refund state document INSIDE the commit
  await preloadLegacyRefunds(store, memo)
  const ixRefs = verifiedIndexRefs(memo)
  const refs = [...ixRefs, ...refundGuardRefs(memo, uid)]
  const c = await commitSubscription(store, uid, (cur, extra) => {
    periodVerification = undefined
    const raw = applyTransition(cur, event, opts)
    if (!raw || raw === cur) return { next: null }
    const candidate = cur ? keepConcurrentCancel(pre, cur, raw, (base) => { const x = applyTransition(base, event, opts); return x === base ? null : x }) : raw
    if (!candidate) return { next: null }
    const guard = guardMemo(memo, refs, extra)
    const g0 = settlePeriodPayment(cur, candidate, { ...gateOpts, memo: guard.memo, verifierPresent: !!opts.verifyPeriodPayment })
    const granted = g0.outcome === 'verified'
    const g = granted ? g0 : { ...g0, next: markHeldPayment(g0.next, guard.held) }
    periodVerification = periodVerificationReport(g)
    return { next: g.next, extra: [...(granted ? indexWritesFor(g.next, refs, extra) : []), ...refundGuardWrites(g.next, granted, granted ? [] : guard.held, uid, refs, extra, now)] }
  }, { label: 'webhook.apply', extraRefs: refs })
  const current = c.current
  const next = c.written

  if (!next) {
    if (!current) return { applied: false, previousStatus: 'none', nextStatus: 'none' }
    // (PR #138 F4) a replay re-indexes the record's latest verified payment (create-if-absent)
    if (current.lastPeriodVerified) await indexVerifiedPayment(store, current)
    // A retry of an event whose record write landed but whose audit entry did not: backfill it here,
    // before the route marks the event processed (create-if-absent: never a duplicate).
    await ensurePlanConflictAudit(store, { uid, after: current, at: Date.now(), via: 'webhook', eventId: event.eventId })
    return { applied: false, previousStatus: current.status, nextStatus: current.status }
  }

  if (periodVerification?.outcome === 'verified') await indexVerifiedPayment(store, next)
  // Business-tier protection: the conflict's durable audit entry is written after the record (so an
  // entry never claims a conflict that is not stored) and before the event is marked processed (a
  // failure here is a 5xx: Razorpay retries and the branch above backfills it).
  await ensurePlanConflictAudit(store, { uid: next.accountId, after: next, at: Date.now(), via: 'webhook', eventId: event.eventId })
  const report = planConflictReport(current, next)
  const planConflict = report && report.changedNow ? report : undefined
  const conflictOnly = !!current && next.planConflict !== current.planConflict && next.status === current.status
    && next.plan === current.plan && next.razorpayPlanId === current.razorpayPlanId && next.currentStart === current.currentStart
    && next.currentEnd === current.currentEnd && next.cancelAtCycleEnd === current.cancelAtCycleEnd
  return { applied: true, previousStatus: current?.status ?? 'none', nextStatus: next.status, ...(planConflict ? { planConflict } : {}), ...(conflictOnly ? { conflictOnly } : {}), ...(periodVerification ? { periodVerification } : {}) }
}

/**
 * Business-tier protection: the durable audit entries of the plan conflict `after` carries —
 * 'detected' while it is open, 'detected' + 'resolved' once valid plan evidence resolved it. One
 * deterministic id per (account, subscription, detectedAt, transition), the same id Phase 1 writes,
 * created only if absent (store.create), so the webhook, the reconcile cron (which backfills an entry
 * it does not find) and either release never duplicate it. Tiers, mode, plan ids and timestamps only:
 * no customer, payment or secret data. Returns the number of entries this call created.
 */
export async function ensurePlanConflictAudit(
  store: DocumentStore,
  e: { uid: string; after: Subscription | null; at: number; via: 'webhook' | 'reconcile'; eventId?: string },
): Promise<number> {
  const c = e.after?.planConflict
  if (!c) return 0
  let created = 0
  for (const transition of openPlanConflict(c) ? ['detected'] as const : ['detected', 'resolved'] as const) {
    const ok = await store.create(AUDIT_LOG, planConflictAuditId(e.uid, c.subscriptionId, c.detectedAt, transition), {
      ts: e.at, action: transition === 'detected' ? 'billing.plan_conflict' : 'billing.plan_conflict_resolved', actor: 'system', subject: e.uid, ok: transition === 'resolved',
      meta: {
        subscriptionId: c.subscriptionId, mode: c.mode, storedTier: c.storedTier, seenTier: c.seenTier, storedPlanId: c.storedPlanId, seenPlanId: c.seenPlanId,
        detectedAt: c.detectedAt, source: c.source, resolvedAt: c.resolvedAt, resolvedBy: c.resolvedBy, resolvedPlanId: c.resolvedPlanId, via: e.via,
        ...(e.eventId ? { eventId: e.eventId } : {}),
      },
    })
    if (ok) created++
  }
  return created
}

/**
 * Persist the scheduled-cancel flag immediately after a confirmed Razorpay
 * cancel-at-cycle-end request (Razorpay returned 200, so this is authoritative,
 * not client-trusted). Status stays 'active' until the cycle-end webhook; the
 * webhook + reconcile keep this flag in sync thereafter. No-op if no doc exists.
 */
export async function setCancelScheduled(store: DocumentStore, uid: string, value: boolean): Promise<void> {
  // conditional commit of the whole record (no lost update against a concurrent webhook / reconcile)
  await commitSubscription(store, uid, (cur) => ({ next: cur ? { ...cur, cancelAtCycleEnd: value, updatedAt: Date.now() } : null }), { label: 'subscription.cancel_flag' })
}

/** Mark a billing event fully processed (idempotency anchor for future replays). */
export async function markProcessed(store: DocumentStore, eventId: string, result: string): Promise<void> {
  await store.update<BillingEvent>(BILLING_EVENTS, eventId, { processed: true, result })
}
