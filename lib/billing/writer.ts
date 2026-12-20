// ─────────────────────────────────────────────────────────────────
// lib/billing/writer.ts  (asq-trustseal-billing-b2, billing-safety CR-3)
// Store-bound billing writer — the ONLY code that mutates ts_subscriptions /
// ts_billing_events. The DocumentStore is INJECTED (not fetched here), so this
// layer is store-agnostic and unit-tested at runtime against a fake store, while
// the route supplies the real getStore(). Pure decision logic lives in webhook.ts
// (classifyEvent / applyTransition); this file is persistence + atomicity wiring.
//
// Concurrency model (CR-3) — optimistic, never last-writer-wins:
//   • Every write to an account's subscription record is a CONDITIONAL atomic
//     commit (store.commitAtomic) guarded by the version read moments earlier
//     (Firestore `updateTime` precondition, or `exists: false`).
//   • The full decision — read subscription + ledger → classify → transition — is
//     recomputed from FRESH state on every attempt; a conflict never reuses an old
//     decision.
//   • A webhook's subscription change and its ledger row (processed=true + result)
//     commit TOGETHER in one atomic commit, so an event is never marked processed
//     unless its transition is durably committed (and vice versa).
//   • Bounded retries with exponential backoff + full jitter; on exhaustion NOTHING
//     is written and ConcurrencyExhaustedError is thrown (the webhook route answers
//     5xx so Razorpay redelivers; the ledger row stays unprocessed).
// ─────────────────────────────────────────────────────────────────
import {
  applyTransition, classifyEvent, pendingSubscription, resolvePlanIdentity, identityResolver, isDeferredDecision, isReviewDecision, supersede,
  retirePendingIds, isPaidTier, REPLACEMENT_TTL_MS, needsProviderConfirmation, contradictsProvider, auditActionFor,
} from './webhook.ts'
import { retireUnpaidCheckout } from './retirement.ts'
import type { RetirementPorts } from './retirement.ts'
import type { NormalizedSubEvent, PlanResolver, EventDecision, RazorpaySnapshot } from './webhook.ts'
import type { ReplacementIntent } from './model.ts'
import { envPlanResolver, priceCheckedResolver } from './plans.ts'
import { gateFirstPayment, applyFirstPaymentGate, isFirstPaidGrant, firstPaymentMemoKey, refuseHeld } from './first-payment.ts'
import type { FirstPaymentVerifier, FirstPaymentCheck, GateResult } from './first-payment.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, AUDIT_LOG, adoptionAuditId, healAuditId, deriveEntitlement } from './model.ts'
import type { Subscription, BillingEvent, SubscriptionStatus, BillingInterval, BillingPlan } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'
import { AtomicStoreRequiredError, RetryableStoreError } from '../store/conditional-commit.ts'
import type { AtomicWrite } from '../store/conditional-commit.ts'

// ── Retry policy ──────────────────────────────────────────────────
export interface RetryOptions {
  /** Total attempts (first try included). Default 5. */
  maxAttempts?: number
  /** Backoff base: attempt n waits random(0, min(maxDelayMs, baseDelayMs · 2^n)). Default 25 ms. */
  baseDelayMs?: number
  /** Backoff cap. Default 400 ms. */
  maxDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}
export const RETRY_DEFAULTS = { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 400 } as const

/** Bounded retries exhausted under contention / transient failure. Nothing was written. */
export class ConcurrencyExhaustedError extends Error {
  readonly code = 'concurrency_exhausted'
  readonly retryable = true
  constructor(what: string, attempts: number) {
    super(`${what}: gave up after ${attempts} conditional-write attempts (nothing written)`)
    this.name = 'ConcurrencyExhaustedError'
  }
}

/**
 * An event needed confirmation against Razorpay (plan change / downgrade, CodeRabbit I6/I12)
 * and the provider could not be read. NOT retried in-process: nothing is written, the
 * webhook answers 5xx and Razorpay redelivers (the receipt stays unprocessed).
 */
export class ProviderConfirmationError extends Error {
  readonly code = 'provider_confirmation_unavailable'
  constructor(eventId: string) {
    super(`event ${eventId}: could not confirm against Razorpay (nothing written)`)
    this.name = 'ProviderConfirmationError'
  }
}

/** A subscription change was refused because fresh state forbids it (e.g. already entitled). */
export class SubscriptionConflictError extends Error {
  readonly code: string
  constructor(code: string) {
    super(`subscription write refused: ${code}`)
    this.name = 'SubscriptionConflictError'
    this.code = code
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function requireAtomic(store: DocumentStore): void {
  if (typeof store.getVersioned !== 'function' || typeof store.commitAtomic !== 'function') {
    throw new AtomicStoreRequiredError(store.name)
  }
}

function isRetryable(err: unknown): boolean {
  return err instanceof RetryableStoreError || (typeof err === 'object' && err !== null && (err as { retryable?: unknown }).retryable === true && !(err instanceof ConcurrencyExhaustedError))
}

/**
 * Run `attempt` until it reports done, re-running it from scratch (fresh reads) after
 * a conflict (`done: false`) or a retryable store error, with exponential backoff and
 * full jitter. Non-retryable errors propagate immediately.
 */
export async function withConditionalRetry<R>(
  what: string,
  attempt: () => Promise<{ done: true; value: R } | { done: false }>,
  opts: RetryOptions = {},
): Promise<R> {
  const max = opts.maxAttempts ?? RETRY_DEFAULTS.maxAttempts
  const base = opts.baseDelayMs ?? RETRY_DEFAULTS.baseDelayMs
  const cap = opts.maxDelayMs ?? RETRY_DEFAULTS.maxDelayMs
  const sleep = opts.sleep ?? defaultSleep
  const random = opts.random ?? Math.random
  for (let i = 0; i < max; i++) {
    try {
      const r = await attempt()
      if (r.done) return r.value
    } catch (err) {
      if (!isRetryable(err)) throw err
    }
    if (i < max - 1) await sleep(Math.floor(random() * Math.min(cap, base * 2 ** i)))
  }
  throw new ConcurrencyExhaustedError(what, max)
}

/**
 * Conditionally mutate ONE account's subscription record. `mutate` receives the
 * FRESH current record (re-read on every attempt) and returns the full next record
 * (or null / the same object for "no write"). The write is committed only if the
 * record is still at the version that was read — otherwise the whole decision is
 * re-run. This is the only way any code path writes a subscription record.
 */
export async function casMutateSubscription<R>(
  store: DocumentStore,
  uid: string,
  mutate: (current: Subscription | null) => { next: Subscription | null; result: R },
  opts: RetryOptions = {},
): Promise<{ written: boolean; result: R }> {
  requireAtomic(store)
  return withConditionalRetry<{ written: boolean; result: R }>(`subscription ${uid}`, async () => {
    const cur = await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid)
    const current = cur?.data ?? null
    const { next, result } = mutate(current)
    if (!next || next === current) return { done: true, value: { written: false, result } }
    const ok = await store.commitAtomic([{
      collection: SUBSCRIPTIONS, id: uid, data: next as unknown as Record<string, unknown>,
      precondition: cur ? { version: cur.version } : { exists: false },
    }])
    return ok ? { done: true, value: { written: true, result } } : { done: false }
  }, opts)
}

/**
 * Persist the 'created' subscription reference at /subscribe time (before any
 * webhook). Status is 'created' (not entitled); the activation webhook flips it to
 * active. A prior NON-entitled record (new checkout attempt) may be overwritten; a
 * currently-entitled record is NEVER overwritten — re-checked on fresh state inside
 * the conditional write (throws SubscriptionConflictError('already_subscribed')).
 * A missing/invalid `plan` throws InvalidPlanTierError BEFORE anything is written.
 */
export async function createPendingSubscription(
  store: DocumentStore,
  opts: { uid: string; interval: BillingInterval; razorpaySubscriptionId: string; razorpayPlanId: string; razorpayCustomerId?: string | null; plan: Exclude<BillingPlan, 'free'> },
  now: number = Date.now(),
  retry: RetryOptions = {},
  guard: { expectPrevious?: string | null } = {},
): Promise<Subscription> {
  const sub = pendingSubscription(opts.uid, opts, now)
  const { result } = await casMutateSubscription<{ refused: string | null; written: Subscription | null }>(store, opts.uid, (current) => {
    // CodeRabbit R2-10: THIS request's own pending write already landed (its response was lost and
    // the write was retried) — that is success, never "another request won".
    if (current && current.status === 'created' && current.razorpaySubscriptionId === sub.razorpaySubscriptionId) {
      return { next: null, result: { refused: null, written: current } }
    }
    if (current && deriveEntitlement(current, now).active) return { next: null, result: { refused: 'already_subscribed', written: null } }
    // CR-2 / CodeRabbit I3: an open reactivation (explicit replacement intent) owns this
    // account's next subscription — WHATEVER its age. It is resolved against Razorpay first
    // (lib/billing/checkout.ts); it is never retired here merely because it is old.
    if (current?.replacementIntent) return { next: null, result: { refused: 'reactivation_pending', written: null } }
    // CodeRabbit I4: an unpaid checkout whose cancellation at Razorpay is unconfirmed blocks
    // any new checkout until the cron (or a later request) confirms it.
    if (retirePendingIds(current).length > 0) return { next: null, result: { refused: 'checkout_unresolved', written: null } }
    // CodeRabbit I4: ONE winner. The caller decided (reuse / retire / create) from the record
    // it read; if another request changed it since, this write is refused (no overwrite of a
    // checkout URL another request already returned).
    if (guard.expectPrevious !== undefined && (current?.razorpaySubscriptionId ?? null) !== guard.expectPrevious) {
      return { next: null, result: { refused: 'checkout_in_progress', written: null } }
    }
    // CR-2: the subscription being replaced is superseded, so a delayed activation/charge
    // of it can never take this record over again (CodeRabbit CR-2). An unpaid previous
    // checkout is 'unpaid_checkout'; anything else 'ended'. (A payment of it is still kept
    // and flagged — 'superseded_payment' — never silently discarded.)
    let superseded = current?.supersededSubscriptions ?? []
    if (current?.razorpaySubscriptionId && current.razorpaySubscriptionId !== sub.razorpaySubscriptionId) {
      superseded = supersede(superseded, current.razorpaySubscriptionId, current.status === 'created' ? 'unpaid_checkout' : 'ended', now)
    }
    const next: Subscription = { ...sub, supersededSubscriptions: superseded }
    return { next, result: { refused: null, written: next } }
  }, retry)
  if (result.refused) throw new SubscriptionConflictError(result.refused)
  return result.written ?? sub
}

/**
 * Record an unpaid checkout whose cancellation at Razorpay could not be confirmed
 * (kind 'retire_pending'): it blocks new checkouts and is retried by the cron. Its events
 * are those of a superseded subscription (a payment of it is kept + flagged, never adopted).
 */
export async function markRetirePending(store: DocumentStore, uid: string, subscriptionId: string, now: number, retry: RetryOptions = {}): Promise<'recorded' | 'already_pending' | 'is_current'> {
  const { result } = await casMutateSubscription<'recorded' | 'already_pending' | 'is_current'>(store, uid, (current) => {
    if (current?.razorpaySubscriptionId === subscriptionId) return { next: null, result: 'is_current' }
    if (retirePendingIds(current).includes(subscriptionId)) return { next: null, result: 'already_pending' }
    // CodeRabbit R2-3: no record yet (the pending write failed before its first write) → the
    // obligation is still recorded, on a MINIMAL record with existing fields only: no paid tier,
    // no subscription, status 'none'. A concurrent winner's record is never overwritten (the
    // conditional write is `exists: false` when none was read, else version-guarded).
    const base: Subscription = current ?? {
      id: uid, accountId: uid, plan: 'free', interval: null, status: 'none',
      razorpayCustomerId: null, razorpaySubscriptionId: null, razorpayPlanId: null,
      currentStart: null, currentEnd: null, cancelAtCycleEnd: false,
      scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: now,
    }
    return { next: { ...base, supersededSubscriptions: supersede(base.supersededSubscriptions, subscriptionId, 'retire_pending', now) }, result: 'recorded' }
  }, retry)
  return result
}

/**
 * Retry every 'retire_pending' checkout of the account at Razorpay (verified retirement).
 * Confirmed ended unpaid → the entry becomes 'unpaid_checkout'. Paid or unresolved → kept
 * (blocking) and counted; a paid one needs a human (possible double charge).
 */
export async function resolveRetirePending(
  store: DocumentStore,
  uid: string,
  ports: RetirementPorts,
  now: number,
  retry: RetryOptions = {},
): Promise<{ resolved: number; pending: number; paid: string[] }> {
  const ids = retirePendingIds((await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null)
  let resolved = 0
  const paid: string[] = []
  for (const id of ids) {
    const r = await retireUnpaidCheckout(id, ports, uid)
    if (r.status === 'paid') { paid.push(id); continue }
    if (r.status !== 'retired') continue
    const { written } = await casMutateSubscription<null>(store, uid, (current) => {
      const list = current?.supersededSubscriptions ?? []
      if (!current || !list.some((x) => x.razorpaySubscriptionId === id && x.kind === 'retire_pending')) return { next: null, result: null }
      return { next: { ...current, supersededSubscriptions: list.map((x) => (x.razorpaySubscriptionId === id && x.kind === 'retire_pending' ? { ...x, kind: 'unpaid_checkout' as const } : x)) }, result: null }
    }, retry)
    if (written) resolved++
  }
  const left = retirePendingIds((await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null).length
  return { resolved, pending: left, paid }
}

// ── Replacement intent (CR-2) ─────────────────────────────────────
export type BeginIntentResult =
  | { ok: true; intent: ReplacementIntent }
  | { ok: false; reason: 'no_subscription' | 'not_eligible' | 'not_cancel_scheduled' | 'intent_exists' | 'checkout_unresolved' | 'plan_changed'; intent?: ReplacementIntent | null }

/**
 * Persist the explicit replacement intent BEFORE the Razorpay subscription is created
 * (conditional write; refused when the record is not eligible or an intent already
 * exists). The returned intent's operationId must be stamped into the new
 * subscription's notes.op.
 */
export async function beginReplacementIntent(
  store: DocumentStore,
  uid: string,
  input: { operationId: string; razorpayPlanId: string; tier: Exclude<BillingPlan, 'free'>; interval: BillingInterval },
  now: number,
  retry: RetryOptions = {},
): Promise<BeginIntentResult> {
  if (!isPaidTier(input.tier)) return { ok: false, reason: 'not_eligible' }
  const { result } = await casMutateSubscription<BeginIntentResult>(store, uid, (current) => {
    if (!current || !current.razorpaySubscriptionId) return { next: null, result: { ok: false, reason: 'no_subscription' } }
    // CodeRabbit I15: this request's OWN intent (its commit landed but the response was lost and
    // the write was retried) is success, not "intent exists" — operation ids are per request.
    if (current.replacementIntent && current.replacementIntent.operationId === input.operationId) {
      return { next: null, result: { ok: true, intent: current.replacementIntent } }
    }
    if (!isPaidTier(current.plan)) return { next: null, result: { ok: false, reason: 'not_eligible' } }
    // CodeRabbit I13: the caller chose tier + interval from an earlier read; if the record's plan
    // changed since, refuse (the caller re-reads) — never reserve a replacement on a stale plan.
    if (current.plan !== input.tier || current.interval !== input.interval) return { next: null, result: { ok: false, reason: 'plan_changed' } }
    if (!current.cancelAtCycleEnd) return { next: null, result: { ok: false, reason: 'not_cancel_scheduled' } }
    if (current.replacementIntent) return { next: null, result: { ok: false, reason: 'intent_exists', intent: current.replacementIntent } }
    // CodeRabbit I4: no new checkout while an unpaid one awaits confirmed cancellation at Razorpay
    if (retirePendingIds(current).length > 0) return { next: null, result: { ok: false, reason: 'checkout_unresolved' } }
    const intent: ReplacementIntent = {
      operationId: input.operationId,
      state: 'creating',
      razorpaySubscriptionId: null,
      shortUrl: null,
      razorpayPlanId: input.razorpayPlanId,
      tier: input.tier,
      interval: input.interval,
      replacesSubscriptionId: current.razorpaySubscriptionId,
      createdAt: now,
      updatedAt: now,
    }
    return { next: { ...current, replacementIntent: intent }, result: { ok: true, intent } }
  }, retry)
  return result
}

/**
 * Record the Razorpay subscription created for intent `operationId` (state →
 * 'awaiting_payment'). Applied only while the record still holds THAT intent; if a
 * webhook already correlated the same id it just fills in the checkout URL. Returns
 * 'adopted' when the replacement was already adopted, 'gone' when the intent is no
 * longer there, 'mismatch' when the intent already points at a different id.
 */
export async function attachReplacementSubscription(
  store: DocumentStore,
  uid: string,
  operationId: string,
  created: { razorpaySubscriptionId: string; shortUrl: string | null },
  now: number,
  retry: RetryOptions = {},
): Promise<'attached' | 'adopted' | 'gone' | 'mismatch'> {
  const { result } = await casMutateSubscription<'attached' | 'adopted' | 'gone' | 'mismatch'>(store, uid, (current) => {
    if (current?.razorpaySubscriptionId === created.razorpaySubscriptionId) return { next: null, result: 'adopted' }
    const intent = current?.replacementIntent
    if (!current || !intent || intent.operationId !== operationId) return { next: null, result: 'gone' }
    if (intent.razorpaySubscriptionId && intent.razorpaySubscriptionId !== created.razorpaySubscriptionId) return { next: null, result: 'mismatch' }
    const next: Subscription = {
      ...current,
      replacementIntent: { ...intent, razorpaySubscriptionId: created.razorpaySubscriptionId, shortUrl: created.shortUrl ?? intent.shortUrl, state: 'awaiting_payment', updatedAt: now },
    }
    return { next, result: 'attached' }
  }, retry)
  return result
}

/**
 * Clear intent `operationId` ONLY while it is still unattached (no Razorpay subscription id).
 * Used for the "never created" outcome (CodeRabbit I9): if a webhook or a late create
 * response attached a subscription to the operation after the lookup sampled Razorpay, the
 * intent is NOT cleared ('attached') and the caller continues with that subscription.
 */
export async function clearUnattachedIntent(
  store: DocumentStore,
  uid: string,
  operationId: string,
  now: number,
  retry: RetryOptions = {},
): Promise<'cleared' | 'attached' | 'gone'> {
  const { result } = await casMutateSubscription<'cleared' | 'attached' | 'gone'>(store, uid, (current) => {
    const intent = current?.replacementIntent
    if (!current || !intent || intent.operationId !== operationId) return { next: null, result: 'gone' }
    if (intent.razorpaySubscriptionId) return { next: null, result: 'attached' }
    return { next: { ...current, replacementIntent: null }, result: 'cleared' }
  }, retry)
  return result
}

/**
 * Clear intent `operationId` after a documented terminal outcome (abandoned, ended
 * unpaid — verified at Razorpay). Its subscription id (if any) is superseded so it can
 * never be adopted later. No-op if the record no longer holds that intent.
 */
export async function clearReplacementIntent(
  store: DocumentStore,
  uid: string,
  operationId: string,
  now: number,
  retry: RetryOptions = {},
): Promise<boolean> {
  const { written } = await casMutateSubscription<null>(store, uid, (current) => {
    const intent = current?.replacementIntent
    if (!current || !intent || intent.operationId !== operationId) return { next: null, result: null }
    return {
      next: {
        ...current,
        replacementIntent: null,
        supersededSubscriptions: intent.razorpaySubscriptionId
          ? supersede(current.supersededSubscriptions, intent.razorpaySubscriptionId, 'abandoned_replacement', now)
          : current.supersededSubscriptions ?? [],
      },
      result: null,
    }
  }, retry)
  return written
}

/** True when the intent is past its TTL (server ms; used for abandonment only). */
export function isReplacementExpired(intent: ReplacementIntent, now: number): boolean {
  return now - intent.createdAt >= REPLACEMENT_TTL_MS
}

// ── Event ledger (ts_billing_events) ──────────────────────────────
function receiptRecord(event: NormalizedSubEvent, payloadDigest: string, receivedAt: number): BillingEvent {
  return {
    id: event.eventId,
    type: event.type,
    subscriptionId: event.subscriptionId,
    accountId: event.uid,
    payloadDigest,
    receivedAt,
    processed: false,
    status: 'received',
    // Kept so a received-but-unapplied (or deferred) event can be re-processed later.
    normalized: { ...event } as unknown as Record<string, unknown>,
    attempts: 0,
    processedAt: null,
    // Persist invoice/audit metadata now so B5 (GST invoices) needs no re-fetch.
    paymentId: event.paymentId,
    invoiceId: event.invoiceId,
    amount: event.amount,
    currency: event.currency,
    currentStart: event.currentStart,
    currentEnd: event.currentEnd,
  }
}

/**
 * Durably record the event's receipt (first writer wins, atomically: `exists: false`).
 * An existing row is never overwritten. Returns whether the event is already fully
 * processed (→ a true replay the caller acknowledges as a duplicate).
 */
async function ensureReceipt(store: DocumentStore, event: NormalizedSubEvent, payloadDigest: string, opts: RetryOptions = {}): Promise<{ processed: boolean; result?: string }> {
  requireAtomic(store)
  return withConditionalRetry<{ processed: boolean; result?: string }>(`receipt ${event.eventId}`, async () => {
    const existing = await store.getVersioned<BillingEvent>(BILLING_EVENTS, event.eventId)
    if (existing) return { done: true, value: { processed: existing.data.processed === true, result: existing.data.result } }
    const ok = await store.commitAtomic([{
      collection: BILLING_EVENTS, id: event.eventId,
      data: receiptRecord(event, payloadDigest, Date.now()) as unknown as Record<string, unknown>,
      precondition: { exists: false },
    }])
    return ok ? { done: true, value: { processed: false } } : { done: false } // lost the race → re-read
  }, opts)
}

/**
 * Record the event under its id, returning firstSeen=false ONLY for a replay of an
 * already-processed event (→ caller no-ops). Half-finished events (processed=false)
 * report firstSeen=true so a retry re-processes them. The receipt is created
 * atomically and an existing row is never overwritten.
 */
export async function persistEventOnce(
  store: DocumentStore,
  event: NormalizedSubEvent,
  payloadDigest: string,
): Promise<{ firstSeen: boolean }> {
  const { processed } = await ensureReceipt(store, event, payloadDigest)
  return { firstSeen: !processed }
}

export interface ApplyResult {
  applied: boolean
  previousStatus: SubscriptionStatus | 'none'
  nextStatus: SubscriptionStatus | 'none'
  /** Why the event was applied or refused (identity / ordering / idempotency guard). */
  decision?: EventDecision
  /** Applied, but the plan id has no configured identity → tier set to 'free'. */
  unmappedPlan?: boolean
  /** PAY-1: applied without a paid tier because the payment contradicted the plan's price. */
  paymentMismatch?: boolean
  /**
   * First-payment evidence: a first paid grant was REFUSED because the first payment could not
   * be verified with Razorpay yet (kept unpaid; firstPaymentPending; retried, bounded).
   */
  paymentUnverified?: boolean
}

/**
 * PURE: fold a first-payment gate result into a decision. A refused grant still commits (the
 * record is kept unpaid / held and the review note is durable); a verified grant commits the
 * evidence with it.
 */
function withGate(d: { decision: EventDecision; next: Subscription | null; result: ApplyResult }, current: Subscription | null, g: GateResult): { decision: EventDecision; next: Subscription | null; result: ApplyResult } {
  if (g.outcome === 'not_first') return d
  const next = g.next
  return {
    decision: d.decision,
    next,
    result: {
      ...d.result,
      applied: true,
      previousStatus: current?.status ?? 'none',
      nextStatus: next.status,
      paymentMismatch: g.outcome === 'mismatch' || d.result.paymentMismatch || undefined,
      paymentUnverified: g.outcome === 'pending' || g.outcome === 'exhausted' || undefined,
    },
  }
}

export interface ProcessResult extends ApplyResult {
  /** The ledger already had this event as processed (true replay) — nothing done. */
  duplicate: boolean
  /** Kept durably (ledger 'deferred', not processed) for later correlation (CR-2). */
  deferred?: boolean
  /**
   * CodeRabbit M14: a review warning recorded with this event's commit but not yet marked as
   * reported (e.g. the commit landed, its response was lost, and this is the retry / a
   * redelivery). The caller reports it, then calls markReviewReported().
   */
  pendingReview?: string
  /**
   * CodeRabbit R4-3: EVERY review reason of this event that is not stored yet — including one an
   * earlier delivery could not store and that was CARRIED onto this result (deferred row,
   * replay, changed reason). Present on processed, deferred and duplicate results alike; the
   * caller stores each, then marks it with markReviewReported(store, eventId, retry, reason).
   */
  pendingReviews?: string[]
}

/**
 * CodeRabbit R4-2: the audit entry of a subscription ADOPTION, as a write for the adoption's
 * own atomic commit — so the adoption is never committed without it and a failure after the
 * commit (e.g. a later read) can never lose it. Deterministic id per (account, subscription):
 * a retry, a redelivery, a replay or a second adopter never adds a second entry. Same
 * collection and entry shape as lib/ai/audit.ts (no new field). An entry that already exists
 * is not written again (no permanent precondition conflict for the adoption).
 */
export async function adoptionAuditWrites(
  store: DocumentStore,
  e: { uid: string; subscriptionId: string; at: number; action: string; meta: Record<string, unknown> },
): Promise<AtomicWrite[]> {
  const id = adoptionAuditId(e.uid, e.subscriptionId)
  if (await store.getVersioned(AUDIT_LOG, id)) return []
  return [{
    collection: AUDIT_LOG,
    id,
    data: { ts: e.at, action: e.action, actor: 'system', subject: e.uid, ok: true, meta: { replacement: 'adopted', subscriptionId: e.subscriptionId, ...e.meta } },
    precondition: { exists: false },
  }]
}

/**
 * CodeRabbit PR136 (architecture, minor): the audit entry of an ORDINARY reconcile heal, as a write
 * for the heal's own atomic commit (same pattern as adoptionAuditWrites) — a heal is never committed
 * without its durable audit record, so neither the cron's report deadline nor a failing report store
 * can lose it. Deterministic id per (account, replaced version); same collection and entry shape as
 * lib/ai/audit.ts. An entry that already exists is not written again.
 */
export async function healAuditWrites(
  store: DocumentStore,
  e: { uid: string; fromVersion: string; at: number; meta: Record<string, unknown> },
): Promise<AtomicWrite[]> {
  const id = healAuditId(e.uid, e.fromVersion)
  if (await store.getVersioned(AUDIT_LOG, id)) return []
  return [{
    collection: AUDIT_LOG,
    id,
    data: { ts: e.at, action: 'billing.reconcile', actor: 'system', subject: e.uid, ok: true, meta: { ...e.meta, via: 'reconcile' } },
    precondition: { exists: false },
  }]
}

// ── Review markers on the ledger row (CodeRabbit M14 / R3-5 / R4-3) ──
// The `result` string of a ledger row carries, after its outcome, one marker per review reason:
//   `<outcome>;review=<reason>`            — a warning a human must see, NOT stored yet (pending)
//   `<outcome>;review=<reason>;reported`   — stored (the `;reported` follows ITS reason)
// A deferred row's own reason is its outcome: `deferred:<reason>` is pending, and
// `deferred:<reason>;reported` stored. Re-processing (redelivery, replay) CARRIES every marker
// onto the new result, so a reason that was never stored survives any later decision.
// Same existing `result` field, no new field. Single-reason rows keep the M14 format exactly.
interface ReviewMarker { reason: string; reported: boolean }
const DEFERRED_RESULT = /^deferred:([a-z_]+)$/

/** PURE: the outcome part and the review markers of a ledger result. */
export function reviewMarkersOf(result: string | undefined | null): { base: string; markers: ReviewMarker[] } {
  if (!result) return { base: '', markers: [] }
  const [base, ...tokens] = result.split(';')
  const markers: ReviewMarker[] = []
  let last: ReviewMarker | null = null
  const own = DEFERRED_RESULT.exec(base)?.[1]
  if (own) { last = { reason: own, reported: false }; markers.push(last) }
  for (const t of tokens) {
    const m = /^review=([a-z_]+)$/.exec(t)
    if (m) {
      last = markers.find((x) => x.reason === m[1]) ?? null
      if (!last) { last = { reason: m[1], reported: false }; markers.push(last) }
    } else if (t === 'reported' && last) {
      last.reported = true
    }
  }
  return { base, markers }
}

/** PURE: a ledger result from its outcome part and review markers (inverse of reviewMarkersOf). */
function withReviewMarkers(base: string, markers: ReviewMarker[]): string {
  const ownReason = DEFERRED_RESULT.exec(base)?.[1]
  const own = ownReason ? markers.find((m) => m.reason === ownReason) : undefined
  let out = base + (own?.reported ? ';reported' : '')
  for (const m of markers) if (m !== own) out += `;review=${m.reason}${m.reported ? ';reported' : ''}`
  return out
}

/** PURE: every review reason of a ledger result that has not been stored yet. */
export function pendingReviewsOf(result: string | undefined | null): string[] {
  return reviewMarkersOf(result).markers.filter((m) => !m.reported).map((m) => m.reason)
}

/** The first review reason of a ledger result that has not been reported yet (M14). */
export function pendingReviewOf(result: string | undefined | null): string | undefined {
  return pendingReviewsOf(result)[0]
}

/** The idempotency key of a stored review warning: ONE record per (event, reason) — R2-11 / R3-6. */
export function reviewWarningKey(eventId: string, reason: string): string {
  return `review:${eventId}:${reason}`
}

/**
 * Mark ONE review reason of an event as reported (conditional on the row's version), so ordinary
 * duplicates do not repeat a warning that was already stored. Call it only AFTER the warning was
 * stored (R3-5). `reason` names the stored reason (R4-3); without it the first pending one.
 */
export async function markReviewReported(store: DocumentStore, eventId: string, retry: RetryOptions = {}, reason?: string): Promise<void> {
  requireAtomic(store)
  await withConditionalRetry<null>(`review ${eventId}`, async () => {
    const led = await store.getVersioned<BillingEvent>(BILLING_EVENTS, eventId)
    if (!led) return { done: true, value: null }
    const { base, markers } = reviewMarkersOf(led.data.result)
    const target = markers.find((m) => !m.reported && (reason == null || m.reason === reason))
    if (!target) return { done: true, value: null }
    target.reported = true
    const ok = await store.commitAtomic([{ collection: BILLING_EVENTS, id: eventId, data: { result: withReviewMarkers(base, markers) }, mask: ['result'], precondition: { version: led.version } }])
    return ok ? { done: true, value: null } : { done: false }
  }, retry)
}

/** A review warning of a replayed ledger row, handed to the durable reporter (R4-3). */
export interface ReviewWarning {
  eventId: string
  reason: string
  type: string
  subscriptionId: string | null
  /** CodeRabbit R5-4: the Razorpay plan id of the row's normalized event (null on rows that have none). */
  planId: string | null
  accountId: string | null
  via: 'replay'
}
/**
 * Stores a review warning durably and idempotently (keyed by reviewWarningKey) and resolves
 * TRUE only once it is stored; false / a throw = not stored (the marker stays pending).
 * Production: lib/billing/review-warnings.ts (error_reports via reportError's dedupe key).
 */
export type ReviewReporter = (w: ReviewWarning) => Promise<boolean>

/** PURE (R5-4): the plan id of a ledger row's normalized event — the same value the webhook path reports. */
function normalizedPlanId(row: BillingEvent): string | null {
  const planId = (row.normalized as { planId?: unknown } | null | undefined)?.planId
  return typeof planId === 'string' && planId !== '' ? planId : null
}

/** Shared pure step: decide an event against FRESH state. */
function decide(current: Subscription | null, event: NormalizedSubEvent, resolvePlan: PlanResolver) {
  const decision = classifyEvent(current, event)
  const next = applyTransition(current, event, resolvePlan)
  const changed = !!next && next !== current
  const unmappedPlan = !changed ? false
    : decision === 'adopt_replacement' ? next!.plan === 'free'
      : decision === 'apply' ? resolvePlanIdentity(current, event.subscriptionId, event.planId, identityResolver(resolvePlan)).unmapped
        : false
  const result: ApplyResult = !next
    ? { applied: false, previousStatus: current?.status ?? 'none', nextStatus: 'none', decision }
    : !changed
      ? { applied: false, previousStatus: current!.status, nextStatus: current!.status, decision }
      : { applied: true, previousStatus: current?.status ?? 'none', nextStatus: next.status, decision, unmappedPlan: unmappedPlan || undefined, paymentMismatch: next.lastPaymentReview?.eventId === event.eventId || undefined }
  return { decision, next: changed ? next : null, result }
}

/**
 * Load the account's subscription, apply the event via the pure state machine, and
 * persist only when state actually changed — as a CONDITIONAL write (CR-3). No
 * account (no notes.uid, no existing doc) or a refusal (duplicate / out-of-order /
 * stale or concurrent subscription) returns applied=false with the `decision`.
 * Does not touch the ledger; the webhook route uses processSubscriptionEvent.
 *
 * `resolvePlan` maps a Razorpay plan id to its configured tier; production uses
 * the env-backed resolver (exact match on the RAZORPAY_PLAN_* ids only).
 */
export async function applyAndUpsert(
  store: DocumentStore,
  event: NormalizedSubEvent,
  resolvePlan: PlanResolver = envPlanResolver,
  retry: RetryOptions = {},
  /** First-payment evidence: without it a FIRST paid grant is never made here (fail-closed). */
  verifyFirstPayment?: FirstPaymentVerifier,
): Promise<ApplyResult> {
  const uid = event.uid
  if (!uid) return { applied: false, previousStatus: 'none', nextStatus: 'none', decision: classifyEvent(null, event) }
  requireAtomic(store)
  // The conditional mutate below is synchronous, so a first payment is verified BEFORE it (on a
  // fresh read) and the result is looked up per attempt. If the attempt's fresh state needs a
  // check that was not made, the grant is refused (fail-closed), never assumed.
  const memo = new Map<string, FirstPaymentCheck>()
  const refs = { paymentId: event.paymentId, invoiceId: event.invoiceId }
  if (verifyFirstPayment) {
    const pre = (await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
    const d0 = decide(pre, event, resolvePlan)
    if (d0.next && isFirstPaidGrant(pre, d0.next)) await gateFirstPayment(pre, d0.next, { verify: verifyFirstPayment, now: event.createdAt, eventId: event.eventId, refs, memo })
  }
  const { result } = await casMutateSubscription<ApplyResult>(store, uid, (current) => {
    let d = decide(current, event, resolvePlan) // runs on this attempt's FRESH record
    if (d.next && isFirstPaidGrant(current, d.next)) {
      const check = d.next.razorpaySubscriptionId ? memo.get(firstPaymentMemoKey(d.next.razorpaySubscriptionId, refs)) ?? null : null
      d = withGate(d, current, current && current.paymentHold?.subscriptionId === d.next.razorpaySubscriptionId
        ? refuseHeld(current, d.next, event.createdAt)
        : applyFirstPaymentGate(current, d.next, check, { now: event.createdAt, eventId: event.eventId, attempted: !!check }))
    }
    return { next: d.next, result: d.result }
  }, retry)
  return result
}

/**
 * ATOMIC webhook processing (CR-3). One call = receipt + decision + commit:
 *   1. durable receipt (ledger row, processed=false) — never overwritten;
 *   2. on every attempt: read the subscription AND the ledger row with versions,
 *      classify + transition from that fresh state;
 *   3. ONE atomic commit: the subscription write (or a version-guarded stamp when
 *      nothing changes, so the decision is still validated against the latest
 *      record) + the ledger row (processed=true, result) guarded by its own version.
 * A conflict re-runs the whole decision; exhaustion throws with nothing written and
 * the ledger row still unprocessed, so a redelivery is processed, never discarded.
 */
export async function processSubscriptionEvent(
  store: DocumentStore,
  event: NormalizedSubEvent,
  payloadDigest: string,
  opts: {
    resolvePlan?: PlanResolver
    now?: () => number
    retry?: RetryOptions
    /** Read Razorpay's current snapshot to confirm a plan change / downgrade (CodeRabbit I6/I12). */
    confirm?: (subscriptionId: string) => Promise<RazorpaySnapshot | null>
    /**
     * First-payment evidence (lib/billing/first-payment.ts): verifies a FIRST payment with Razorpay
     * before a first paid grant. Absent → no first paid grant is ever made (fail-closed).
     */
    verifyFirstPayment?: FirstPaymentVerifier
  } = {},
): Promise<ProcessResult> {
  requireAtomic(store)
  const resolvePlan = opts.resolvePlan ?? envPlanResolver
  const now = opts.now ?? Date.now
  // one provider verification per subscription for all conflict retries of this delivery
  const memo = new Map<string, FirstPaymentCheck>()
  const receipt = await ensureReceipt(store, event, payloadDigest, opts.retry)
  if (receipt.processed) {
    const pendingReviews = pendingReviewsOf(receipt.result)
    return { duplicate: true, applied: false, previousStatus: 'none', nextStatus: 'none', decision: 'duplicate', ...(pendingReviews.length ? { pendingReview: pendingReviews[0], pendingReviews } : {}) }
  }

  const uid = event.uid
  return withConditionalRetry<ProcessResult>(`event ${event.eventId}`, async () => {
    const [sub, led] = await Promise.all([
      uid ? store.getVersioned<Subscription>(SUBSCRIPTIONS, uid) : Promise.resolve(null),
      store.getVersioned<BillingEvent>(BILLING_EVENTS, event.eventId),
    ])
    if (!led) throw new RetryableStoreError(`ledger row ${event.eventId} missing after receipt`)
    if (led.data.processed === true) {
      // e.g. our own commit landed but its response was lost and the attempt was retried
      const pendingReviews = pendingReviewsOf(led.data.result)
      return { done: true, value: { duplicate: true, applied: false, previousStatus: 'none', nextStatus: 'none', decision: 'duplicate', ...(pendingReviews.length ? { pendingReview: pendingReviews[0], pendingReviews } : {}) } }
    }
    const current = sub?.data ?? null
    // No notes.uid → no account to change (decision 'no_account'): ledger-only commit.
    let d = decide(current, event, resolvePlan)
    // CodeRabbit I6/I12: an ambiguous 'apply' (plan change, active → past_due/halted) is
    // confirmed against Razorpay's CURRENT state before it may change the record.
    if (opts.confirm && current && d.decision === 'apply' && needsProviderConfirmation(current, event)) {
      let snap: RazorpaySnapshot | null = null
      try { snap = await opts.confirm(event.subscriptionId) } catch { snap = null }
      if (!snap || snap.subscriptionId !== event.subscriptionId) throw new ProviderConfirmationError(event.eventId)
      if (contradictsProvider(current, event, snap)) {
        d = { decision: 'stale_vs_provider', next: null, result: { applied: false, previousStatus: current.status, nextStatus: current.status, decision: 'stale_vs_provider' } }
      }
    }
    // First-payment evidence: a FIRST paid grant (a never-paid record, or an adopted replacement)
    // needs a verified first payment of THAT subscription (paid invoice + captured payment, exact
    // price, INR, this account and plan). Webhook payment / invoice ids only select what is verified.
    if (uid && d.next && isFirstPaidGrant(current, d.next)) {
      const g = await gateFirstPayment(current, d.next, {
        verify: opts.verifyFirstPayment, now: now(), eventId: event.eventId,
        refs: { paymentId: event.paymentId, invoiceId: event.invoiceId }, memo,
      })
      d = withGate(d, current, g)
    }

    const writes: AtomicWrite[] = []
    if (uid && d.next) {
      writes.push({ collection: SUBSCRIPTIONS, id: uid, data: d.next as unknown as Record<string, unknown>, precondition: sub ? { version: sub.version } : { exists: false } })
    } else if (uid && sub) {
      // No state change: still guard the decision with the record's version.
      writes.push({ collection: SUBSCRIPTIONS, id: uid, data: { lastLedgerEventId: event.eventId }, mask: ['lastLedgerEventId'], precondition: { version: sub.version } })
    }
    // CR-2: an event of an UNKNOWN subscription is never applied and never discarded: it
    // is kept durably as 'deferred' (processed=false) and re-processed once correlated.
    const deferred = isDeferredDecision(d.decision)
    // CodeRabbit M14: a warning a human must see is recorded WITH the commit (`;review=`), so a
    // retried / redelivered duplicate can still report it if the first response was lost.
    // CodeRabbit R4-3: every reason an EARLIER processing of this row recorded is CARRIED (with its
    // stored / not-stored state), so a warning that was never stored survives a replay or a
    // redelivery that reaches a different decision; a new reason is added, never substituted.
    const review = d.result.paymentMismatch ? 'payment_mismatch' : d.result.paymentUnverified ? 'payment_unverified' : d.result.unmappedPlan ? 'unmapped_plan' : isReviewDecision(d.decision) ? d.decision : null
    const carried = reviewMarkersOf(led.data.result).markers
    const markers = review && !carried.some((m) => m.reason === review) ? [...carried, { reason: review, reported: false }] : carried
    const pendingReviews = markers.filter((m) => !m.reported).map((m) => m.reason)
    const ledgerPatch = deferred
      ? { processed: false, status: 'deferred', result: withReviewMarkers(`deferred:${d.decision}`, markers), processedAt: null, attempts: (led.data.attempts ?? 0) + 1 }
      : {
        processed: true,
        status: 'processed',
        result: withReviewMarkers(d.result.applied ? `applied:${d.result.nextStatus}` : `noop:${d.decision}`, markers),
        processedAt: now(),
        attempts: (led.data.attempts ?? 0) + 1,
      }
    writes.push({ collection: BILLING_EVENTS, id: event.eventId, data: ledgerPatch, mask: Object.keys(ledgerPatch), precondition: { version: led.version } })
    // CodeRabbit R4-2: an adoption by its own webhook is audited IN the same commit (durable with
    // it, deterministic id → never duplicated by a redelivery, a replay or the reconcile cron).
    // PAY-1: a replacement refused for its payment is not adopted → no adoption audit entry.
    if (uid && d.next && d.decision === 'adopt_replacement' && d.next.razorpaySubscriptionId === event.subscriptionId) {
      const from = current?.status ?? 'none'
      writes.push(...await adoptionAuditWrites(store, {
        uid, subscriptionId: event.subscriptionId, at: now(),
        action: auditActionFor(from, d.next.status) ?? 'billing.reconcile',
        meta: { from, to: d.next.status, previousSubscriptionId: current?.razorpaySubscriptionId ?? null, via: 'webhook', eventId: event.eventId },
      }))
    }

    const ok = await store.commitAtomic(writes)
    if (!ok) return { done: false }
    return { done: true, value: { duplicate: false, ...d.result, ...(deferred ? { deferred: true } : {}), ...(pendingReviews.length ? { pendingReviews } : {}) } }
  }, opts.retry)
}

/**
 * Re-process events of `subscriptionId` that were kept as 'deferred' (received before
 * they could be correlated), oldest first, through the same atomic path. Idempotent:
 * an event already processed is a duplicate; one still uncorrelatable stays deferred.
 * Uses a single-field equality query (Firestore's automatic index — no new index).
 *
 * CodeRabbit R4-3: with a `report` port, every review warning of these rows that is not stored
 * yet — one CARRIED from an earlier delivery whose store failed, or one this replay produced —
 * is stored through it (idempotent: one record per event and reason) and marked reported ONLY
 * after it is stored. Rows processed earlier whose warning is still pending (from the SAME
 * query result) are retried too, so the daily reconcile keeps retrying until it is stored. A
 * warning that cannot be stored stays pending on the row (counted in `reviewsUnreported`).
 */
/**
 * CodeRabbit PR136 #9 / architecture (major): does the ledger still OWN work for subscription `id` —
 * a deferred (unprocessed) row, or a processed row whose review warning is not stored yet? Read-only
 * (one store query, no provider call). The reconcile sweep uses it so pending ledger work stays
 * eligible INDEPENDENTLY of the subscription's lifecycle status (e.g. a plain expired record).
 */
export async function ledgerWorkPending(store: DocumentStore, subscriptionId: string): Promise<boolean> {
  const rows = await store.query<BillingEvent>(BILLING_EVENTS, { where: [{ field: 'subscriptionId', op: '==', value: subscriptionId }] })
  return rows.some(({ data: e }) => (e.processed !== true && e.status === 'deferred' && !!e.normalized && typeof e.normalized === 'object')
    || (e.processed === true && pendingReviewsOf(e.result).length > 0))
}

export async function processDeferredEvents(
  store: DocumentStore,
  subscriptionId: string,
  opts: {
    resolvePlan?: PlanResolver
    now?: () => number
    retry?: RetryOptions
    /** Same provider confirmation as live webhooks (CodeRabbit R2-4) — passed to every replay. */
    confirm?: (subscriptionId: string) => Promise<RazorpaySnapshot | null>
    /** Durable, idempotent store of review warnings (CodeRabbit R4-3); production: storeReviewWarning. */
    report?: ReviewReporter
    /** Same first-payment verification as live webhooks (absent → no first paid grant). */
    verifyFirstPayment?: FirstPaymentVerifier
  } = {},
): Promise<{ reprocessed: number; applied: number; stillDeferred: number; failed: number; reviewsReported: number; reviewsUnreported: number }> {
  const rows = await store.query<BillingEvent>(BILLING_EVENTS, { where: [{ field: 'subscriptionId', op: '==', value: subscriptionId }] })
  const withId = rows.map((r) => ({ docId: r.id, row: r.data }))
  const pending = withId
    .filter(({ row: e }) => e.processed !== true && e.status === 'deferred' && e.normalized && typeof e.normalized === 'object')
    .sort((a, b) => Number((a.row.normalized as { createdAt?: number }).createdAt ?? 0) - Number((b.row.normalized as { createdAt?: number }).createdAt ?? 0))
  // processed earlier, warning still not stored (e.g. the store failed during a previous replay)
  const unreported = opts.report ? withId.filter(({ row: e }) => e.processed === true && pendingReviewsOf(e.result).length > 0) : []
  let applied = 0, stillDeferred = 0, failed = 0, reviewsReported = 0, reviewsUnreported = 0
  const reportPending = async (docId: string, row: BillingEvent, reasons: string[]) => {
    if (!opts.report) return
    for (const reason of reasons) {
      let stored = false
      try {
        stored = await opts.report({ eventId: docId, reason, type: row.type, subscriptionId: row.subscriptionId, planId: normalizedPlanId(row), accountId: row.accountId ?? null, via: 'replay' })
      } catch { stored = false }
      if (!stored) { reviewsUnreported++; continue } // stays pending on the row: retried next run / by redelivery
      reviewsReported++
      try { await markReviewReported(store, docId, opts.retry, reason) } catch { /* stored; re-marked by the next report (deduplicated) */ }
    }
  }
  for (const { docId, row } of pending) {
    // CodeRabbit I14: one failing row never stops the rest; it stays 'deferred' (unprocessed)
    // and is retried by the next reconcile run (which replays the stored subscription's rows).
    let r: ProcessResult
    try {
      const ev = row.normalized as unknown as NormalizedSubEvent
      // PAY-1: a replayed payment is price-checked exactly like a live webhook delivery.
      r = await processSubscriptionEvent(store, ev, row.payloadDigest, { ...opts, resolvePlan: priceCheckedResolver(ev, opts.resolvePlan ?? envPlanResolver) })
    } catch {
      failed++
      continue
    }
    if (r.applied) applied++
    if (r.deferred) stillDeferred++
    if (r.pendingReviews?.length) await reportPending(docId, row, r.pendingReviews)
  }
  for (const { docId, row } of unreported) await reportPending(docId, row, pendingReviewsOf(row.result))
  return { reprocessed: pending.length, applied, stillDeferred, failed, reviewsReported, reviewsUnreported }
}

export interface DeferredReplayResult {
  reprocessed: number
  applied: number
  stillDeferred: number
  failed: number
  /** Review warnings of replayed rows stored by this replay (CodeRabbit R4-3). */
  reviewsReported?: number
  /** Review warnings that could NOT be stored: kept pending on their rows, retried (R4-3). */
  reviewsUnreported?: number
  /** The replay could not run (e.g. the deferred-row query failed): nothing was replayed. */
  error?: string
}

/**
 * BEST-EFFORT replay of the deferred events of `subscriptionId` (CodeRabbit R3-3 / R3-4) — the
 * one replay entry point after a successful attach / adoption / heal, shared by /reactivate,
 * /subscribe (via reconcileReplacementIntent) and the reconcile cron. It NEVER throws: a failure
 * (e.g. the deferred-row query itself) is returned as `error`, so it cannot turn the success that
 * preceded it into an error. Nothing is lost: rows that were not replayed stay 'deferred'
 * (durable, unprocessed) and are replayed again by the daily reconcile — which replays the stored
 * subscription's deferred rows on every run and queues the account for a priority retry when a
 * replay fails (R2-9) — or re-processed by a redelivery of their own webhook.
 */
export async function replayDeferredEvents(
  store: DocumentStore,
  subscriptionId: string,
  opts: Parameters<typeof processDeferredEvents>[2] = {},
): Promise<DeferredReplayResult> {
  try {
    return await processDeferredEvents(store, subscriptionId, opts)
  } catch (err) {
    return { reprocessed: 0, applied: 0, stillDeferred: 0, failed: 0, error: String((err as Error)?.message ?? err).slice(0, 200) }
  }
}

/** A review note for a replay that left work behind (undefined when it completed). */
export function replayReview(subscriptionId: string, r: DeferredReplayResult): string | undefined {
  if (r.error) return `deferred-event replay for ${subscriptionId} failed (${r.error}); rows kept deferred, replayed by the daily reconcile`
  const unstored = r.reviewsUnreported ?? 0
  if (unstored > 0) return `deferred-event replay for ${subscriptionId}: ${r.failed > 0 ? `${r.failed} row(s) failed (kept deferred); ` : ''}${unstored} review warning(s) could not be stored; kept pending on the ledger, retried by the daily reconcile and by webhook redelivery`
  if (r.failed > 0) return `deferred-event replay for ${subscriptionId}: ${r.failed} row(s) failed; kept deferred, replayed by the daily reconcile`
  return undefined
}

/**
 * Persist the scheduled-cancel flag immediately after a confirmed Razorpay
 * cancel-at-cycle-end request (Razorpay returned 200, so this is authoritative,
 * not client-trusted). Status stays 'active' until the cycle-end webhook; the
 * webhook + reconcile keep this flag in sync thereafter. No-op if no doc exists.
 * Conditional write (CR-3): computed from the fresh record, never a blind merge.
 */
export async function setCancelScheduled(store: DocumentStore, uid: string, subscriptionId: string, value: boolean, retry: RetryOptions = {}): Promise<'written' | 'unchanged' | 'subscription_changed'> {
  const { result } = await casMutateSubscription<'written' | 'unchanged' | 'subscription_changed'>(store, uid, (current) => {
    // CodeRabbit M16: the flag belongs to the subscription Razorpay confirmed the cancel for;
    // if the record moved to another subscription meanwhile, it is left untouched.
    if (!current || current.razorpaySubscriptionId !== subscriptionId) return { next: null, result: 'subscription_changed' }
    if (current.cancelAtCycleEnd === value) return { next: null, result: 'unchanged' }
    return { next: { ...current, cancelAtCycleEnd: value, updatedAt: Date.now() }, result: 'written' }
  }, retry)
  return result
}

/**
 * Mark a billing event fully processed. LEGACY helper kept for callers/tests that
 * drive the ledger step by step; the webhook route uses processSubscriptionEvent,
 * which commits the ledger row atomically WITH the subscription transition.
 */
export async function markProcessed(store: DocumentStore, eventId: string, result: string): Promise<void> {
  await store.update<BillingEvent>(BILLING_EVENTS, eventId, { processed: true, result, status: 'processed' })
}
