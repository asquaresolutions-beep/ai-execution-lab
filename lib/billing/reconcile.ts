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
import type { RazorpaySnapshot, BillingOpts, PlanConflictReport } from './webhook.ts'
import { ensurePlanConflictAudit } from './writer.ts'
import { SUBSCRIPTIONS } from './model.ts'
import type { Subscription, SubscriptionStatus } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'
import { gatePeriodPayment } from './period-payment.ts'
import type { PeriodVerifier } from './period-payment.ts'
import type { PeriodVerificationReport } from './writer.ts'

// Port: fetch the current Razorpay snapshot for a subscription id (null if absent).
export type SubscriptionFetcher = (subscriptionId: string) => Promise<RazorpaySnapshot | null>

export interface ReconcileOutcome {
  uid: string
  changed: boolean
  healed: boolean
  from: SubscriptionStatus | 'none'
  to: SubscriptionStatus | 'none'
  skipped?: 'no_subscription' | 'fetch_error' | 'no_snapshot'
  planConflict?: boolean // Release 1: Razorpay's plan id contradicted the stored tier (no tier change, no extension)
  conflictReport?: PlanConflictReport // the record's open (or just resolved) plan conflict
  conflictAuditPending?: boolean // its audit entry could not be written this run (the next run backfills it)
  periodVerification?: PeriodVerificationReport // a period extension / upgrade was checked against payment evidence
}

/** Reconcile options: BillingOpts plus the renewal payment verifier (absent ⇒ fail-closed: no extension). */
export type ReconcileOpts = BillingOpts & { verifyPeriodPayment?: PeriodVerifier }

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
  const g = await gatePeriodPayment(local, r.next, { verify: opts.verifyPeriodPayment, now, env: opts.env, source: 'reconcile' })
  const next = g.next
  const held = g.outcome !== 'not_needed' && g.outcome !== 'verified'
  const pv = g.outcome !== 'not_needed' ? { periodVerification: { outcome: g.outcome, ...(g.kind ? { kind: g.kind } : {}), ...(g.reason ? { reason: g.reason } : {}) } } : {}
  await store.set<Subscription>(SUBSCRIPTIONS, next.id, next)
  return { uid, changed: true, healed: !held, from: r.from, to: held ? next.status : r.to, ...pc, ...pv, ...(await conflictAudit(store, uid, next, now)) }
}

// The conflict's audit entry, after the record is stored (also backfills one written by an
// earlier run or the webhook path that did not land). A failure never fails the account's heal.
async function conflictAudit(store: DocumentStore, uid: string, after: Subscription, now: number): Promise<{ conflictAuditPending?: true }> {
  if (!after.planConflict) return {}
  try { await ensurePlanConflictAudit(store, { uid, after, at: now, via: 'reconcile' }); return {} } catch { return { conflictAuditPending: true } }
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
  opts: { now?: number; limit?: number; paused?: boolean; env?: Record<string, string | undefined>; verifyPeriodPayment?: PeriodVerifier } = {},
): Promise<ReconcileSweep> {
  const now = opts.now ?? Date.now()
  const limit = opts.limit ?? 100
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
      const fwd: ReconcileOpts = {}
      if (opts.verifyPeriodPayment) fwd.verifyPeriodPayment = opts.verifyPeriodPayment
      if (opts.paused !== undefined) fwd.paused = opts.paused
      if (opts.env !== undefined) fwd.env = opts.env
      outcomes.push(await reconcileAccount(store, fetcher, row.id, now, fwd))
    }
  }

  return { scanned: seen.size, healed: outcomes.filter((o) => o.healed).length, outcomes }
}
