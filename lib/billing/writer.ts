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
import { applyTransition, classifyEvent, pendingSubscription, resolvePlanIdentity } from './webhook.ts'
import type { NormalizedSubEvent, PlanResolver, EventDecision } from './webhook.ts'
import { envPlanResolver } from './plans.ts'
import { SUBSCRIPTIONS, BILLING_EVENTS, deriveEntitlement } from './model.ts'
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
): Promise<Subscription> {
  const sub = pendingSubscription(opts.uid, opts, now)
  const { result } = await casMutateSubscription<string | null>(store, opts.uid, (current) => {
    if (current && deriveEntitlement(current, now).active) return { next: null, result: 'already_subscribed' }
    return { next: sub, result: null }
  }, retry)
  if (result) throw new SubscriptionConflictError(result)
  return sub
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
async function ensureReceipt(store: DocumentStore, event: NormalizedSubEvent, payloadDigest: string, opts: RetryOptions = {}): Promise<{ processed: boolean }> {
  requireAtomic(store)
  return withConditionalRetry<{ processed: boolean }>(`receipt ${event.eventId}`, async () => {
    const existing = await store.getVersioned<BillingEvent>(BILLING_EVENTS, event.eventId)
    if (existing) return { done: true, value: { processed: existing.data.processed === true } }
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
}

export interface ProcessResult extends ApplyResult {
  /** The ledger already had this event as processed (true replay) — nothing done. */
  duplicate: boolean
}

/** Shared pure step: decide an event against FRESH state. */
function decide(current: Subscription | null, event: NormalizedSubEvent, resolvePlan: PlanResolver) {
  const decision = classifyEvent(current, event)
  const next = applyTransition(current, event, resolvePlan)
  const changed = !!next && next !== current
  const unmappedPlan = changed ? resolvePlanIdentity(current, event.subscriptionId, event.planId, resolvePlan).unmapped : false
  const result: ApplyResult = !next
    ? { applied: false, previousStatus: current?.status ?? 'none', nextStatus: 'none', decision }
    : !changed
      ? { applied: false, previousStatus: current!.status, nextStatus: current!.status, decision }
      : { applied: true, previousStatus: current?.status ?? 'none', nextStatus: next.status, decision, unmappedPlan: unmappedPlan || undefined }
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
): Promise<ApplyResult> {
  const uid = event.uid
  if (!uid) return { applied: false, previousStatus: 'none', nextStatus: 'none', decision: classifyEvent(null, event) }
  const { result } = await casMutateSubscription<ApplyResult>(store, uid, (current) => {
    const d = decide(current, event, resolvePlan) // runs on this attempt's FRESH record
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
  opts: { resolvePlan?: PlanResolver; now?: () => number; retry?: RetryOptions } = {},
): Promise<ProcessResult> {
  requireAtomic(store)
  const resolvePlan = opts.resolvePlan ?? envPlanResolver
  const now = opts.now ?? Date.now
  const receipt = await ensureReceipt(store, event, payloadDigest, opts.retry)
  if (receipt.processed) return { duplicate: true, applied: false, previousStatus: 'none', nextStatus: 'none', decision: 'duplicate' }

  const uid = event.uid
  return withConditionalRetry<ProcessResult>(`event ${event.eventId}`, async () => {
    const [sub, led] = await Promise.all([
      uid ? store.getVersioned<Subscription>(SUBSCRIPTIONS, uid) : Promise.resolve(null),
      store.getVersioned<BillingEvent>(BILLING_EVENTS, event.eventId),
    ])
    if (!led) throw new RetryableStoreError(`ledger row ${event.eventId} missing after receipt`)
    if (led.data.processed === true) {
      return { done: true, value: { duplicate: true, applied: false, previousStatus: 'none', nextStatus: 'none', decision: 'duplicate' } }
    }
    const current = sub?.data ?? null
    // No notes.uid → no account to change (decision 'no_account'): ledger-only commit.
    const d = decide(current, event, resolvePlan)

    const writes: AtomicWrite[] = []
    if (uid && d.next) {
      writes.push({ collection: SUBSCRIPTIONS, id: uid, data: d.next as unknown as Record<string, unknown>, precondition: sub ? { version: sub.version } : { exists: false } })
    } else if (uid && sub) {
      // No state change: still guard the decision with the record's version.
      writes.push({ collection: SUBSCRIPTIONS, id: uid, data: { lastLedgerEventId: event.eventId }, mask: ['lastLedgerEventId'], precondition: { version: sub.version } })
    }
    const ledgerPatch = {
      processed: true,
      status: 'processed',
      result: d.result.applied ? `applied:${d.result.nextStatus}` : `noop:${d.decision}`,
      processedAt: now(),
      attempts: (led.data.attempts ?? 0) + 1,
    }
    writes.push({ collection: BILLING_EVENTS, id: event.eventId, data: ledgerPatch, mask: Object.keys(ledgerPatch), precondition: { version: led.version } })

    const ok = await store.commitAtomic(writes)
    if (!ok) return { done: false }
    return { done: true, value: { duplicate: false, ...d.result } }
  }, opts.retry)
}

/**
 * Persist the scheduled-cancel flag immediately after a confirmed Razorpay
 * cancel-at-cycle-end request (Razorpay returned 200, so this is authoritative,
 * not client-trusted). Status stays 'active' until the cycle-end webhook; the
 * webhook + reconcile keep this flag in sync thereafter. No-op if no doc exists.
 * Conditional write (CR-3): computed from the fresh record, never a blind merge.
 */
export async function setCancelScheduled(store: DocumentStore, uid: string, value: boolean, retry: RetryOptions = {}): Promise<void> {
  await casMutateSubscription<null>(store, uid, (current) => {
    if (!current || current.cancelAtCycleEnd === value) return { next: null, result: null }
    return { next: { ...current, cancelAtCycleEnd: value, updatedAt: Date.now() }, result: null }
  }, retry)
}

/**
 * Mark a billing event fully processed. LEGACY helper kept for callers/tests that
 * drive the ledger step by step; the webhook route uses processSubscriptionEvent,
 * which commits the ledger row atomically WITH the subscription transition.
 */
export async function markProcessed(store: DocumentStore, eventId: string, result: string): Promise<void> {
  await store.update<BillingEvent>(BILLING_EVENTS, eventId, { processed: true, result, status: 'processed' })
}
