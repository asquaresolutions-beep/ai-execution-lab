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
import { applyTransition, classifyEvent, pendingSubscription, resolvePlanIdentity } from './webhook.ts'
import type { NormalizedSubEvent, PlanResolver, EventDecision } from './webhook.ts'
import { envPlanResolver } from './plans.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS } from './model.ts'
import type { Subscription, BillingEvent, SubscriptionStatus, BillingInterval, BillingPlan } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'

/**
 * Persist the 'created' subscription reference at /subscribe time (before any
 * webhook). Status is 'created' (not entitled); the activation webhook flips it to
 * active. Safe to overwrite a prior non-entitled record (new checkout attempt) —
 * the route guards against overwriting a currently-entitled subscription.
 * A missing/invalid `plan` throws InvalidPlanTierError BEFORE anything is written.
 */
export async function createPendingSubscription(
  store: DocumentStore,
  opts: { uid: string; interval: BillingInterval; razorpaySubscriptionId: string; razorpayPlanId: string; razorpayCustomerId?: string | null; plan: Exclude<BillingPlan, 'free'> },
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
  /** Why the event was applied or refused (identity / ordering / idempotency guard). */
  decision?: EventDecision
  /** Applied, but the plan id has no configured identity → tier set to 'free'. */
  unmappedPlan?: boolean
}

/**
 * Load the account's subscription, apply the event via the pure state machine, and
 * persist only when state actually changed. No account (no notes.uid, no existing
 * doc) or a refusal (duplicate / out-of-order / stale or concurrent subscription)
 * returns applied=false with the `decision` that explains it.
 *
 * `resolvePlan` maps a Razorpay plan id to its configured tier; production uses
 * the env-backed resolver (exact match on the RAZORPAY_PLAN_* ids only).
 */
export async function applyAndUpsert(
  store: DocumentStore,
  event: NormalizedSubEvent,
  resolvePlan: PlanResolver = envPlanResolver,
): Promise<ApplyResult> {
  const uid = event.uid
  const current = uid ? (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null : null
  const decision = classifyEvent(current, event)
  const next = applyTransition(current, event, resolvePlan)

  if (!next) return { applied: false, previousStatus: current?.status ?? 'none', nextStatus: 'none', decision }
  if (current && next === current) return { applied: false, previousStatus: current.status, nextStatus: current.status, decision }

  const unmappedPlan = resolvePlanIdentity(current, event.subscriptionId, event.planId, resolvePlan).unmapped
  await store.set<Subscription>(SUBSCRIPTIONS, next.id, next)
  return { applied: true, previousStatus: current?.status ?? 'none', nextStatus: next.status, decision, unmappedPlan: unmappedPlan || undefined }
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
