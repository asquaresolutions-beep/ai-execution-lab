// ─────────────────────────────────────────────────────────────────
// lib/billing/writer.ts  (asq-trustseal-billing-b2)
// Store-bound billing writer — the ONLY code that mutates ts_subscriptions /
// ts_billing_events. The DocumentStore is INJECTED (not fetched here), so this
// layer is store-agnostic and unit-tested at runtime against a fake store, while
// the route supplies the real getStore(). Pure decision logic lives in webhook.ts
// (applyTransition); this file is just persistence + idempotency wiring.
//
// Idempotency model (the store has no transactions):
//   • ts_billing_events doc id = Razorpay event id.
//   • persistEventOnce skips only FULLY-PROCESSED events → a true replay is a
//     no-op, but a retry of a half-finished event re-processes.
//   • applyTransition is itself idempotent + order-safe, so re-processing never
//     double-applies or downgrades.
// ─────────────────────────────────────────────────────────────────
import { applyTransition, pendingSubscription, planConflictReport, openPlanConflict } from './webhook.ts'
import type { NormalizedSubEvent, BillingOpts, PlanConflictReport } from './webhook.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, AUDIT_LOG, planConflictAuditId } from './model.ts'
import type { Subscription, BillingEvent, SubscriptionStatus, BillingInterval, BillingPlan } from './model.ts'
import { gatePeriodPayment } from './period-payment.ts'
import type { PeriodVerifier, PeriodOutcome } from './period-payment.ts'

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
export interface PeriodVerificationReport { outcome: Exclude<PeriodOutcome, 'not_needed'>; kind?: 'renewal' | 'upgrade' | 'change'; reason?: string }
import type { DocumentStore } from '@/lib/store/adapter'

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
  await store.set<Subscription>(SUBSCRIPTIONS, sub.id, sub)
  return sub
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
  const current = uid ? (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null : null
  const candidate = applyTransition(current, event, opts) // opts.paused defaults to PAID_BILLING_PAUSED
  // Renewal / upgrade payment verification: an extension or raise of an earned period needs verified
  // payment evidence; otherwise the earned period is kept and a periodPending marker recorded.
  let next = candidate
  let periodVerification: PeriodVerificationReport | undefined
  if (candidate && candidate !== current) {
    const g = await gatePeriodPayment(current, candidate, {
      verify: opts.verifyPeriodPayment, now: opts.now ?? Date.now(), eventId: event.eventId,
      refs: { invoiceId: event.invoiceId, paymentId: event.paymentId }, env: opts.env, source: 'webhook',
    })
    next = g.next
    if (g.outcome !== 'not_needed') periodVerification = { outcome: g.outcome, ...(g.kind ? { kind: g.kind } : {}), ...(g.reason ? { reason: g.reason } : {}) }
  }

  if (!next) return { applied: false, previousStatus: current?.status ?? 'none', nextStatus: 'none' }
  if (current && next === current) {
    // A retry of an event whose record write landed but whose audit entry did not: backfill it here,
    // before the route marks the event processed (create-if-absent: never a duplicate).
    if (uid) await ensurePlanConflictAudit(store, { uid, after: current, at: Date.now(), via: 'webhook', eventId: event.eventId })
    return { applied: false, previousStatus: current.status, nextStatus: current.status }
  }

  await store.set<Subscription>(SUBSCRIPTIONS, next.id, next)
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
  await store.update<Subscription>(SUBSCRIPTIONS, uid, { cancelAtCycleEnd: value, updatedAt: Date.now() })
}

/** Mark a billing event fully processed (idempotency anchor for future replays). */
export async function markProcessed(store: DocumentStore, eventId: string, result: string): Promise<void> {
  await store.update<BillingEvent>(BILLING_EVENTS, eventId, { processed: true, result })
}
