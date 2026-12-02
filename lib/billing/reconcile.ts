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
import { reconcileSubscription } from './webhook.ts'
import type { RazorpaySnapshot, PlanResolver, ReconcileResult } from './webhook.ts'
import { envPlanResolver } from './plans.ts'
import { SUBSCRIPTIONS } from './model.ts'
import type { Subscription, SubscriptionStatus } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'
import { withConditionalRetry } from './writer.ts'
import type { RetryOptions } from './writer.ts'
import { AtomicStoreRequiredError } from '../store/conditional-commit.ts'

// Port: fetch the current Razorpay snapshot for a subscription id (null if absent).
export type SubscriptionFetcher = (subscriptionId: string) => Promise<RazorpaySnapshot | null>

export interface ReconcileOutcome {
  uid: string
  changed: boolean
  healed: boolean
  from: SubscriptionStatus | 'none'
  to: SubscriptionStatus | 'none'
  skipped?: 'no_subscription' | 'fetch_error' | 'no_snapshot' | 'identity_mismatch'
  /** Healed, but the snapshot's plan id has no configured identity → tier 'free'. */
  unmappedPlan?: boolean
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
): Promise<ReconcileOutcome> {
  if (typeof store.getVersioned !== 'function' || typeof store.commitAtomic !== 'function') throw new AtomicStoreRequiredError(store.name)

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
  opts: { now?: number; limit?: number; resolvePlan?: PlanResolver } = {},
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
      outcomes.push(await reconcileAccount(store, fetcher, row.id, now, resolvePlan))
    }
  }

  return { scanned: seen.size, healed: outcomes.filter((o) => o.healed).length, outcomes }
}
