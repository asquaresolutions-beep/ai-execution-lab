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
import { reconcileSubscription, reconcileReplacement, REPLACEMENT_CREATE_GRACE_MS, REPLACEMENT_CREATE_ABANDON_MS, REPLACEMENT_LOOKUP_BEFORE_MS, REPLACEMENT_LOOKUP_AFTER_MS } from './webhook.ts'
import type { RazorpaySnapshot, PlanResolver, ReconcileResult } from './webhook.ts'
import { envPlanResolver } from './plans.ts'
import { SUBSCRIPTIONS } from './model.ts'
import type { Subscription, SubscriptionStatus, ReplacementIntent } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'
import { withConditionalRetry, attachReplacementSubscription, clearUnattachedIntent, processDeferredEvents } from './writer.ts'
import type { RetryOptions } from './writer.ts'
import { AtomicStoreRequiredError } from '../store/conditional-commit.ts'
import { retireUnpaidCheckout } from './retirement.ts'

// Port: fetch the current Razorpay snapshot for a subscription id (null if absent).
export type SubscriptionFetcher = (subscriptionId: string) => Promise<RazorpaySnapshot | null>

/**
 * Result of looking up a subscription by its creation operation id (notes.op). Only
 * 'found' and 'not_found' (result set conclusively exhausted) are conclusive;
 * 'incomplete' (page cap reached) and 'error' never clear an intent or allow a create.
 */
export type FindResult =
  | { status: 'found'; subscriptionId: string; shortUrl: string | null }
  | { status: 'not_found' }
  | { status: 'incomplete' }
  | { status: 'error' }
/** Port: find the subscription created for an operation (Razorpay list filtered by plan + a bounded creation window, matched on notes). */
export type SubscriptionFinder = (q: { planId: string; uid: string; operationId: string; sinceMs: number; untilMs: number }) => Promise<FindResult>

export type ReplacementOutcome =
  | 'adopted' | 'adopted_elsewhere' | 'waiting' | 'abandoned' | 'mismatch' | 'unknown' | 'in_flight' | 'gone'
  /** The replacement had to be retired at Razorpay but that could not be confirmed: kept, flagged, retried. */
  | 'retire_unresolved'

/** Port: cancel a Razorpay subscription (never trusted alone — retirement re-reads). */
export type SubscriptionCanceller = (subscriptionId: string, atCycleEnd: boolean) => Promise<boolean>

/** Optional reconcile ports. Without `cancel`, an open replacement past its TTL is never retired. */
export interface ReconcilePorts {
  finder?: SubscriptionFinder
  cancel?: SubscriptionCanceller
}

interface IntentResult {
  outcome: ReplacementOutcome
  blockOldHeal: boolean
  to?: SubscriptionStatus
  reason?: string
  replacementId?: string
  /** For 'waiting': the replacement's checkout link (stored, or from the fresh snapshot). */
  checkoutUrl?: string | null
}

export interface ReconcileOutcome {
  uid: string
  changed: boolean
  healed: boolean
  from: SubscriptionStatus | 'none'
  to: SubscriptionStatus | 'none'
  skipped?: 'no_subscription' | 'fetch_error' | 'no_snapshot' | 'identity_mismatch' | 'replacement_unknown'
  /** Healed, but the snapshot's plan id has no configured identity → tier 'free'. */
  unmappedPlan?: boolean
  /** What happened to the account's expected replacement (CR-2), when it had one. */
  replacement?: ReplacementOutcome
  replacementReason?: string
}

/**
 * CR-2: resolve the account's EXPLICIT replacement intent before anything else.
 *  - creating, id unknown: within the create grace window → leave it (in flight);
 *    otherwise look it up by operation id (finder) over the bounded window
 *    [createdAt − REPLACEMENT_LOOKUP_BEFORE_MS, createdAt + REPLACEMENT_LOOKUP_AFTER_MS].
 *    Found → attach. CONCLUSIVE not_found after REPLACEMENT_CREATE_ABANDON_MS → clear
 *    (documented terminal outcome). Incomplete search / lookup error / malformed finder
 *    result → 'unknown': the intent is KEPT (whatever its age) and the old subscription
 *    is NOT healed this run (billing-safety B1).
 *  - known id: fetch THAT subscription (per attempt, after the versioned read) and apply
 *    reconcileReplacement: adopt when paid; abandon when ENDED unpaid at Razorpay; past the
 *    TTL but still open → RETIRE AT RAZORPAY FIRST (lib/billing/retirement.ts: verified
 *    unpaid + unauthenticated, cancelled, re-read) and only then clear it locally — a payment
 *    that raced the cancellation is adopted, an unconfirmed retirement is kept and flagged
 *    ('retire_unresolved'); wait otherwise; identity mismatch → never adopted, never
 *    cleared. Fetch error → 'unknown' (old subscription NOT healed this run — never
 *    downgrade merely because a webhook or a fetch failed).
 */
async function reconcileIntent(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  intent0: ReplacementIntent,
  now: number,
  ports: ReconcilePorts,
  retry: RetryOptions,
): Promise<IntentResult> {
  const finder = ports.finder
  let intentId = intent0.razorpaySubscriptionId
  if (!intentId) {
    if (now - intent0.createdAt < REPLACEMENT_CREATE_GRACE_MS) return { outcome: 'in_flight', blockOldHeal: false }
    if (!finder) return { outcome: 'unknown', blockOldHeal: false, reason: 'no_finder' }
    let found: FindResult | null
    try {
      found = await finder({
        planId: intent0.razorpayPlanId, uid, operationId: intent0.operationId,
        sinceMs: intent0.createdAt - REPLACEMENT_LOOKUP_BEFORE_MS,
        untilMs: intent0.createdAt + REPLACEMENT_LOOKUP_AFTER_MS,
      })
    } catch {
      found = { status: 'error' }
    }
    if (found?.status === 'not_found') {
      // conclusive: the bounded set was exhausted without a match
      if (now - intent0.createdAt < REPLACEMENT_CREATE_ABANDON_MS) return { outcome: 'in_flight', blockOldHeal: false }
      // CodeRabbit I9: clear ONLY if still unattached at commit time — a webhook / late create
      // response may have attached a subscription after the lookup sampled Razorpay.
      const c = await clearUnattachedIntent(store, uid, intent0.operationId, now, retry)
      if (c === 'cleared') return { outcome: 'abandoned', blockOldHeal: false, reason: 'never_created' }
      if (c === 'gone') return { outcome: 'gone', blockOldHeal: false }
      const fresh = (await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data?.replacementIntent
      if (!fresh || fresh.operationId !== intent0.operationId || !fresh.razorpaySubscriptionId) return { outcome: 'gone', blockOldHeal: false }
      intentId = fresh.razorpaySubscriptionId // continue on the attached-subscription path
    } else {
      if (found?.status !== 'found' || typeof found.subscriptionId !== 'string' || !found.subscriptionId) {
        // inconclusive (incomplete search, lookup error, or a malformed finder result):
        // keep the intent, never create, leave the old subscription untouched this run
        return { outcome: 'unknown', blockOldHeal: true, reason: found?.status === 'incomplete' ? 'lookup_incomplete' : 'lookup_error' }
      }
      const a = await attachReplacementSubscription(store, uid, intent0.operationId, { razorpaySubscriptionId: found.subscriptionId, shortUrl: found.shortUrl ?? null }, now, retry)
      if (a === 'adopted') return { outcome: 'adopted_elsewhere', blockOldHeal: false, replacementId: found.subscriptionId }
      if (a === 'gone') return { outcome: 'gone', blockOldHeal: false }
      if (a === 'mismatch') return { outcome: 'mismatch', blockOldHeal: false, reason: 'attached_id_differs' }
      intentId = found.subscriptionId
    }
  }
  if (!intentId) return { outcome: 'gone', blockOldHeal: false }
  const expectedId = intentId

  return withConditionalRetry<IntentResult>(`replacement ${uid}`, async () => {
    const cur = await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid)
    const local = cur?.data ?? null
    if (local?.razorpaySubscriptionId === expectedId) return { done: true, value: { outcome: 'adopted_elsewhere' as const, blockOldHeal: false, replacementId: expectedId } }
    const live = local?.replacementIntent
    if (!cur || !local || !live || live.operationId !== intent0.operationId || live.razorpaySubscriptionId !== expectedId) {
      return { done: true, value: { outcome: 'gone' as const, blockOldHeal: false } }
    }
    let snap: RazorpaySnapshot | null
    try { snap = await fetcher(expectedId) } catch { snap = null }
    if (!snap) return { done: true, value: { outcome: 'unknown' as const, blockOldHeal: true, reason: 'fetch_failed' } }
    let dec = reconcileReplacement(local, snap, now)
    if (dec.kind === 'retire') {
      // CodeRabbit I8/I3: never forget a checkout locally while it is still payable at Razorpay.
      if (!ports.cancel) return { done: true, value: { outcome: 'retire_unresolved' as const, blockOldHeal: true, reason: 'no_cancel_port', replacementId: expectedId } }
      const r = await retireUnpaidCheckout(expectedId, { fetchSnapshot: fetcher, cancelSubscription: ports.cancel }, uid)
      if (r.status === 'unresolved') return { done: true, value: { outcome: 'retire_unresolved' as const, blockOldHeal: true, reason: r.reason, replacementId: expectedId } }
      if (r.status === 'paid') {
        dec = reconcileReplacement(local, r.snapshot, now) // a payment raced the cancellation: adopt it
        if (dec.kind !== 'adopt') return { done: true, value: { outcome: 'retire_unresolved' as const, blockOldHeal: true, reason: 'paid_not_adoptable', replacementId: expectedId } }
      }
    }
    if (dec.kind === 'wait') return { done: true, value: { outcome: 'waiting' as const, blockOldHeal: false, reason: dec.reason, replacementId: expectedId, checkoutUrl: live.shortUrl ?? snap.shortUrl ?? null } }
    if (dec.kind === 'mismatch') return { done: true, value: { outcome: 'mismatch' as const, blockOldHeal: false, reason: dec.reason } }
    const ok = await store.commitAtomic([{ collection: SUBSCRIPTIONS, id: uid, data: dec.next as unknown as Record<string, unknown>, precondition: { version: cur.version } }])
    if (!ok) return { done: false }
    return dec.kind === 'adopt'
      ? { done: true, value: { outcome: 'adopted' as const, blockOldHeal: false, to: dec.next.status, replacementId: expectedId } }
      : { done: true, value: { outcome: 'abandoned' as const, blockOldHeal: false, reason: dec.reason } }
  }, retry)
}

/**
 * Reconcile one account's subscription against Razorpay. Fail-closed + idempotent.
 * Identity-safe: a snapshot that is not of the stored subscription (or carries a
 * different notes.uid) is skipped, never applied. Plan-safe: the tier follows the
 * configured plan ids via `resolvePlan` (never hardcoded).
 */
export async function reconcileAccount(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  now: number = Date.now(),
  resolvePlan: PlanResolver = envPlanResolver,
  retry: RetryOptions = {},
  ports: ReconcilePorts = {},
): Promise<ReconcileOutcome> {
  if (typeof store.getVersioned !== 'function' || typeof store.commitAtomic !== 'function') throw new AtomicStoreRequiredError(store.name)

  // CR-2: the EXPECTED replacement is resolved FIRST — before the old subscription is
  // healed — so a paid replacement whose webhook was lost is adopted instead of the
  // customer being moved to the old subscription's end state.
  const pre = await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid)
  const intent = pre?.data?.replacementIntent ?? null
  let replacement: ReplacementOutcome | undefined
  let replacementReason: string | undefined
  if (pre && intent) {
    const r = await reconcileIntent(store, fetcher, uid, intent, now, ports, retry)
    replacement = r.outcome
    replacementReason = r.reason
    if (r.replacementId && (r.outcome === 'adopted' || r.outcome === 'adopted_elsewhere')) {
      // events of the replacement that arrived before it could be correlated
      await processDeferredEvents(store, r.replacementId, { resolvePlan, retry })
    }
    if (r.outcome === 'adopted') {
      return { uid, changed: true, healed: true, from: pre.data.status, to: r.to ?? 'active', replacement, ...(replacementReason ? { replacementReason } : {}) }
    }
    if (r.blockOldHeal) {
      const st = pre.data.status
      return { uid, changed: false, healed: false, from: st, to: st, skipped: 'replacement_unknown', replacement, ...(replacementReason ? { replacementReason } : {}) }
    }
  }
  const out = await healStored(store, fetcher, uid, now, resolvePlan, retry)
  return replacement ? { ...out, replacement, ...(replacementReason ? { replacementReason } : {}) } : out
}

/**
 * Resolve ONLY the account's replacement intent (used by /billing/reactivate before it
 * would ever create another subscription). Same rules as the reconcile path.
 */
export async function reconcileReplacementIntent(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  now: number,
  ports: ReconcilePorts = {},
  retry: RetryOptions = {},
): Promise<{ outcome: ReplacementOutcome; reason?: string; replacementId?: string; checkoutUrl?: string | null }> {
  const pre = await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid)
  const intent = pre?.data?.replacementIntent
  if (!intent) return { outcome: 'gone' }
  const r = await reconcileIntent(store, fetcher, uid, intent, now, ports, retry)
  if (r.replacementId && (r.outcome === 'adopted' || r.outcome === 'adopted_elsewhere')) {
    await processDeferredEvents(store, r.replacementId, { retry })
  }
  return { outcome: r.outcome, reason: r.reason, replacementId: r.replacementId, checkoutUrl: r.checkoutUrl }
}

/** Heal the STORED subscription against its own Razorpay snapshot (identity-guarded, conditional). */
async function healStored(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  now: number,
  resolvePlan: PlanResolver,
  retry: RetryOptions,
): Promise<ReconcileOutcome> {
  // CR-3: one ATTEMPT = versioned read → Razorpay snapshot fetched AFTER that read →
  // decision → conditional commit. A conflict (a webhook committed meanwhile) re-runs
  // the whole attempt, INCLUDING a fresh snapshot, so a heal is never decided from a
  // snapshot older than the record it would overwrite (no cross-clock comparisons).
  return withConditionalRetry<ReconcileOutcome>(`reconcile ${uid}`, async () => {
    const cur = await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid)
    const local = cur?.data ?? null
    const from = local?.status ?? 'none'
    if (!cur || !local || !local.razorpaySubscriptionId) {
      return { done: true, value: { uid, changed: false, healed: false, from, to: from, skipped: 'no_subscription' } }
    }

    let fetched: RazorpaySnapshot | null
    try {
      fetched = await fetcher(local.razorpaySubscriptionId)
    } catch {
      return { done: true, value: { uid, changed: false, healed: false, from, to: from, skipped: 'fetch_error' } } // fail-closed: keep local
    }
    if (!fetched) return { done: true, value: { uid, changed: false, healed: false, from, to: from, skipped: 'no_snapshot' } }
    const snap: RazorpaySnapshot = fetched

    const r: ReconcileResult = reconcileSubscription(local, snap, now, resolvePlan)
    if (r.identityMismatch) return { done: true, value: { uid, changed: false, healed: false, from, to: from, skipped: 'identity_mismatch' } }
    if (!r.changed || !r.next) return { done: true, value: { uid, changed: false, healed: false, from: r.from, to: r.to } }

    const ok = await store.commitAtomic([{
      collection: SUBSCRIPTIONS, id: uid, data: r.next as unknown as Record<string, unknown>,
      precondition: { version: cur.version },
    }])
    if (!ok) return { done: false }
    return { done: true, value: { uid, changed: true, healed: true, from: r.from, to: r.to, ...(r.unmappedPlan ? { unmappedPlan: true } : {}) } }
  }, retry)
}

export interface ReconcileSweep {
  scanned: number
  healed: number
  outcomes: ReconcileOutcome[]
}

// Subscriptions in these states can drift and are worth re-checking. 'expired' is
// terminal (no further changes) so it is intentionally excluded from the sweep.
const SWEEP_STATUSES: SubscriptionStatus[] = ['created', 'active', 'past_due', 'halted', 'cancelled']

/**
 * Sweep reconcilable subscriptions and heal drift. Iterates per status (using the
 * ts_subscriptions (status, currentEnd) index) so each query is index-served, then
 * dedupes ids across statuses.
 */
export async function reconcileDue(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  opts: { now?: number; limit?: number; resolvePlan?: PlanResolver; finder?: SubscriptionFinder; cancel?: SubscriptionCanceller } = {},
): Promise<ReconcileSweep> {
  const now = opts.now ?? Date.now()
  const limit = opts.limit ?? 100
  const resolvePlan = opts.resolvePlan ?? envPlanResolver
  const seen = new Set<string>()
  const outcomes: ReconcileOutcome[] = []

  for (const status of SWEEP_STATUSES) {
    const rows = await store.query<Subscription>(SUBSCRIPTIONS, {
      where: [{ field: 'status', op: '==', value: status }],
      orderBy: { field: 'currentEnd', dir: 'asc' },
      limit,
    })
    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      outcomes.push(await reconcileAccount(store, fetcher, row.id, now, resolvePlan, {}, { finder: opts.finder, cancel: opts.cancel }))
    }
  }

  return { scanned: seen.size, healed: outcomes.filter((o) => o.healed).length, outcomes }
}
