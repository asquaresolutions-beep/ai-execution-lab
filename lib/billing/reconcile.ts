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
import { reconcileSubscription, reconcileReplacement, retirePendingIds, REPLACEMENT_CREATE_GRACE_MS, REPLACEMENT_CREATE_ABANDON_MS, REPLACEMENT_LOOKUP_BEFORE_MS, REPLACEMENT_LOOKUP_AFTER_MS } from './webhook.ts'
import type { RazorpaySnapshot, PlanResolver, ReconcileResult } from './webhook.ts'
import { envPlanResolver } from './plans.ts'
import { SUBSCRIPTIONS } from './model.ts'
import type { Subscription, SubscriptionStatus, ReplacementIntent } from './model.ts'
import type { DocumentStore } from '@/lib/store/adapter'
import { withConditionalRetry, attachReplacementSubscription, clearUnattachedIntent, replayDeferredEvents, replayReview, resolveRetirePending, adoptionAuditWrites, healAuditWrites, ledgerWorkPending } from './writer.ts'
import type { RetryOptions, ReviewReporter } from './writer.ts'
import { AtomicStoreRequiredError, DOC_ID_FIELD } from '../store/conditional-commit.ts'
import { retireUnpaidCheckout } from './retirement.ts'
import { gateFirstPayment, isFirstPaidGrant, materiallyChanged } from './first-payment.ts'
import type { FirstPaymentVerifier, FirstPaymentCheck, GateOutcome } from './first-payment.ts'

// Port: fetch the current Razorpay snapshot for a subscription id (null if absent). `deadlineAt`
// (server ms) bounds the request when the caller runs under a time budget.
export type SubscriptionFetcher = (subscriptionId: string, opts?: { deadlineAt?: number }) => Promise<RazorpaySnapshot | null>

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
export type SubscriptionFinder = (q: { planId: string; uid: string; operationId: string; sinceMs: number; untilMs: number; deadlineAt?: number }) => Promise<FindResult>

export type ReplacementOutcome =
  | 'adopted' | 'adopted_elsewhere' | 'waiting' | 'abandoned' | 'mismatch' | 'unknown' | 'in_flight' | 'gone'
  /** The replacement had to be retired at Razorpay but that could not be confirmed: kept, flagged, retried. */
  | 'retire_unresolved'

/** Port: cancel a Razorpay subscription (never trusted alone — retirement re-reads). */
export type SubscriptionCanceller = (subscriptionId: string, atCycleEnd: boolean, opts?: { deadlineAt?: number }) => Promise<boolean>

/** Optional reconcile ports. Without `cancel`, an open replacement past its TTL is never retired. */
export interface ReconcilePorts {
  finder?: SubscriptionFinder
  cancel?: SubscriptionCanceller
  /** Durable store of review warnings found while replaying deferred rows (CodeRabbit R4-3). */
  report?: ReviewReporter
  /**
   * First-payment evidence (lib/billing/first-payment.ts): read-only verification of a FIRST
   * payment before a snapshot may grant a first paid entitlement (heal or replacement adoption).
   * Absent → a snapshot never grants a first paid entitlement (fail-closed; the account waits).
   */
  verifyFirstPayment?: FirstPaymentVerifier
}

/** First-payment gate outcome of one reconcile, when a first paid grant was at stake. */
export interface FirstPaymentOutcome {
  outcome: Exclude<GateOutcome, 'not_first'>
  subscriptionId: string
  reason?: string
}

interface IntentResult {
  outcome: ReplacementOutcome
  blockOldHeal: boolean
  to?: SubscriptionStatus
  reason?: string
  replacementId?: string
  /** For 'waiting': the replacement's checkout link (stored, or from the fresh snapshot). */
  checkoutUrl?: string | null
  firstPayment?: FirstPaymentOutcome
}

export interface ReconcileOutcome {
  uid: string
  changed: boolean
  healed: boolean
  from: SubscriptionStatus | 'none'
  to: SubscriptionStatus | 'none'
  skipped?: 'no_subscription' | 'fetch_error' | 'no_snapshot' | 'identity_mismatch' | 'replacement_unknown' | 'error'
  /** Healed, but the snapshot's plan id has no configured identity → tier 'free'. */
  unmappedPlan?: boolean
  /** What happened to the account's expected replacement (CR-2), when it had one. */
  replacement?: ReplacementOutcome
  replacementReason?: string
  /** Unpaid checkouts awaiting confirmed retirement at Razorpay (CodeRabbit I4), when any. */
  retirePending?: { resolved: number; pending: number; paid: string[] }
  /**
   * Deferred events of the current subscription replayed this run (CodeRabbit I14), when any —
   * or the replay's failure (`error`, CodeRabbit R3-4), which never undoes the heal / adoption.
   */
  deferredReplay?: { reprocessed: number; applied: number; stillDeferred: number; failed: number; reviewsReported?: number; reviewsUnreported?: number; error?: string }
  /** The account's reconcile threw (isolated by the sweep; retried next run). */
  error?: string
  /**
   * A first paid grant was at stake (heal of a never-paid record, or a replacement adoption):
   * 'verified' (granted with provider evidence), 'mismatch' (held), 'pending' (not granted —
   * evidence not available yet; retried, bounded) or 'exhausted' (retries used up: review).
   */
  firstPayment?: FirstPaymentOutcome
  /**
   * CodeRabbit PR136 (architecture, minor): the heal's audit entry was committed ATOMICALLY with the
   * heal (lib/billing/writer.ts healAuditWrites) — the cron must not write a second one.
   */
  audited?: boolean
  /** CodeRabbit PR136 #9: only the account's pending LEDGER work was processed (plain expired record). */
  ledgerOnly?: boolean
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
  const memo = new Map<string, FirstPaymentCheck>()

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
    // First-payment evidence: a snapshot (paid_count / status) is not proof of payment. Adopting a
    // replacement is its FIRST paid grant → its first payment is verified with Razorpay first.
    if (dec.kind === 'adopt' && isFirstPaidGrant(local, dec.next)) {
      const g = await gateFirstPayment(local, dec.next, { verify: ports.verifyFirstPayment, now, memo })
      if (g.outcome !== 'verified' && g.outcome !== 'not_first') {
        const firstPayment: FirstPaymentOutcome = { outcome: g.outcome, subscriptionId: expectedId, ...(g.reason ? { reason: g.reason } : {}) }
        if (materiallyChanged(local, g.next)) {
          const ok = await store.commitAtomic([{ collection: SUBSCRIPTIONS, id: uid, data: g.next as unknown as Record<string, unknown>, precondition: { version: cur.version } }])
          if (!ok) return { done: false }
        }
        return g.outcome === 'mismatch'
          ? { done: true, value: { outcome: 'mismatch' as const, blockOldHeal: false, reason: 'payment_mismatch', replacementId: expectedId, firstPayment } }
          : { done: true, value: { outcome: 'waiting' as const, blockOldHeal: false, reason: 'payment_unverified', replacementId: expectedId, checkoutUrl: live.shortUrl ?? snap.shortUrl ?? null, firstPayment } }
      }
      dec = { kind: 'adopt', next: g.next }
    }
    // CodeRabbit R4-2: the adoption's audit entry is part of the adoption's own commit (all or
    // nothing; deterministic id), so nothing after the commit can lose or duplicate it.
    const audit = dec.kind === 'adopt'
      ? await adoptionAuditWrites(store, {
        uid, subscriptionId: expectedId, at: now, action: 'billing.reconcile',
        meta: { from: local.status, to: dec.next.status, previousSubscriptionId: local.razorpaySubscriptionId ?? null, via: 'reconcile' },
      })
      : []
    const ok = await store.commitAtomic([{ collection: SUBSCRIPTIONS, id: uid, data: dec.next as unknown as Record<string, unknown>, precondition: { version: cur.version } }, ...audit])
    if (!ok) return { done: false }
    return dec.kind === 'adopt'
      ? { done: true, value: { outcome: 'adopted' as const, blockOldHeal: false, to: dec.next.status, replacementId: expectedId, ...(dec.next.firstPaymentVerified?.subscriptionId === expectedId && local.firstPaymentVerified?.subscriptionId !== expectedId ? { firstPayment: { outcome: 'verified' as const, subscriptionId: expectedId } } : {}) } }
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
  // CodeRabbit I4: unpaid checkouts whose cancellation at Razorpay is unconfirmed are retried
  // every run (verified retirement); a paid one is reported, never retired.
  let retirePending: ReconcileOutcome['retirePending']
  if (pre && retirePendingIds(pre.data).length > 0) {
    retirePending = ports.cancel
      ? await resolveRetirePending(store, uid, { fetchSnapshot: fetcher, cancelSubscription: ports.cancel }, now, retry)
      : { resolved: 0, pending: retirePendingIds(pre.data).length, paid: [] }
  }
  const intent = pre?.data?.replacementIntent ?? null
  let replacement: ReplacementOutcome | undefined
  let replacementReason: string | undefined
  let intentFirstPayment: FirstPaymentOutcome | undefined
  let out: ReconcileOutcome | null = null
  if (pre && intent) {
    const r = await reconcileIntent(store, fetcher, uid, intent, now, ports, retry)
    replacement = r.outcome
    replacementReason = r.reason
    intentFirstPayment = r.firstPayment
    if (r.outcome === 'adopted') {
      out = { uid, changed: true, healed: true, from: pre.data.status, to: r.to ?? 'active' }
    } else if (r.blockOldHeal) {
      const st = pre.data.status
      out = { uid, changed: false, healed: false, from: st, to: st, skipped: 'replacement_unknown' }
    }
  }
  if (!out) out = await healStored(store, fetcher, uid, now, resolvePlan, retry, ports)
  if (intentFirstPayment && !out.firstPayment) out = { ...out, firstPayment: intentFirstPayment }
  const deferredReplay = await replayAccountLedger(store, fetcher, uid, resolvePlan, retry, ports)
  return {
    ...out,
    ...(replacement ? { replacement } : {}),
    ...(replacementReason ? { replacementReason } : {}),
    ...(retirePending ? { retirePending } : {}),
    ...(deferredReplay ? { deferredReplay } : {}),
  }
}

/**
 * CodeRabbit PR136 #9 / architecture (major): process ONLY the account's pending ledger work —
 * deferred rows of its current subscription and review warnings not stored yet — without reading
 * Razorpay for the subscription itself. Used for accounts the sweep would otherwise skip (a plain
 * expired record), so ledger work stays recoverable whatever the subscription's status.
 */
export async function reconcileLedgerOnly(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  resolvePlan: PlanResolver = envPlanResolver,
  retry: RetryOptions = {},
  ports: ReconcilePorts = {},
): Promise<ReconcileOutcome> {
  if (typeof store.getVersioned !== 'function' || typeof store.commitAtomic !== 'function') throw new AtomicStoreRequiredError(store.name)
  const st = (await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data?.status ?? 'none'
  const deferredReplay = await replayAccountLedger(store, fetcher, uid, resolvePlan, retry, ports)
  return { uid, changed: false, healed: false, from: st, to: st, ledgerOnly: true, ...(deferredReplay ? { deferredReplay } : {}) }
}

/** Replay the CURRENT subscription's ledger work (shared by reconcileAccount and reconcileLedgerOnly). */
async function replayAccountLedger(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  resolvePlan: PlanResolver,
  retry: RetryOptions,
  ports: ReconcilePorts,
): Promise<ReconcileOutcome['deferredReplay']> {
  // CodeRabbit I14: deferred events of the CURRENT subscription are replayed on EVERY run
  // (not only right after an adoption), each row isolated — a failed row is retried next run.
  let deferredReplay: ReconcileOutcome['deferredReplay']
  // CodeRabbit R4-2: the lookup of the current subscription belongs to the BEST-EFFORT replay —
  // after a committed heal / adoption a failed read is returned as a replay error (the sweep
  // queues the account for a priority retry), never thrown over the committed outcome.
  let currentId: string | null = null
  try {
    currentId = (await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data?.razorpaySubscriptionId ?? null
  } catch (err) {
    deferredReplay = { reprocessed: 0, applied: 0, stillDeferred: 0, failed: 0, error: `current subscription lookup failed: ${String((err as Error)?.message ?? err).slice(0, 160)}` }
  }
  if (currentId) {
    // CodeRabbit R2-4: replayed events get the SAME provider confirmation as live webhooks.
    // CodeRabbit R3-4: best-effort — a failed replay is REPORTED with the heal / adoption result
    // (never turns it into an error); the sweep queues the account for a priority retry.
    // CodeRabbit R4-3: review warnings of these rows (carried or new) are stored durably via `report`.
    const d = await replayDeferredEvents(store, currentId, { resolvePlan, retry, confirm: fetcher, report: ports.report, verifyFirstPayment: ports.verifyFirstPayment })
    if (d.reprocessed > 0 || d.failed > 0 || d.error || (d.reviewsReported ?? 0) > 0 || (d.reviewsUnreported ?? 0) > 0) deferredReplay = d
  }
  return deferredReplay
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
): Promise<{ outcome: ReplacementOutcome; reason?: string; replacementId?: string; checkoutUrl?: string | null; replayError?: string }> {
  const pre = await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid)
  const intent = pre?.data?.replacementIntent
  if (!intent) return { outcome: 'gone' }
  const r = await reconcileIntent(store, fetcher, uid, intent, now, ports, retry)
  let replayError: string | undefined
  if (r.replacementId && (r.outcome === 'adopted' || r.outcome === 'adopted_elsewhere')) {
    // CodeRabbit R3-4: best-effort — the adoption above is already committed and stays successful;
    // a failed replay is returned (rows kept deferred; the daily reconcile replays them).
    replayError = replayReview(r.replacementId, await replayDeferredEvents(store, r.replacementId, { retry, confirm: fetcher, report: ports.report, verifyFirstPayment: ports.verifyFirstPayment }))
  }
  return { outcome: r.outcome, reason: r.reason, replacementId: r.replacementId, checkoutUrl: r.checkoutUrl, ...(replayError ? { replayError } : {}) }
}

/** Heal the STORED subscription against its own Razorpay snapshot (identity-guarded, conditional). */
async function healStored(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  uid: string,
  now: number,
  resolvePlan: PlanResolver,
  retry: RetryOptions,
  ports: ReconcilePorts = {},
): Promise<ReconcileOutcome> {
  // CR-3: one ATTEMPT = versioned read → Razorpay snapshot fetched AFTER that read →
  // decision → conditional commit. A conflict (a webhook committed meanwhile) re-runs
  // the whole attempt, INCLUDING a fresh snapshot, so a heal is never decided from a
  // snapshot older than the record it would overwrite (no cross-clock comparisons).
  // First-payment evidence: at most one provider verification per subscription for all attempts.
  const memo = new Map<string, FirstPaymentCheck>()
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

    // First-payment evidence: a snapshot (status / paid_count) is NOT proof of payment. Healing a
    // never-paid record into a paid state is its FIRST paid grant → verified with Razorpay first
    // (paid invoice + captured payment, exact price, INR, this account, subscription and plan).
    let next = r.next
    let firstPayment: FirstPaymentOutcome | undefined
    if (isFirstPaidGrant(local, next)) {
      const g = await gateFirstPayment(local, next, { verify: ports.verifyFirstPayment, now, memo })
      next = g.next
      if (g.outcome !== 'not_first') firstPayment = { outcome: g.outcome, subscriptionId: local.razorpaySubscriptionId, ...(g.reason ? { reason: g.reason } : {}) }
      // refused and nothing else changed (e.g. retries exhausted): no write
      if (g.outcome !== 'verified' && !materiallyChanged(local, next)) {
        return { done: true, value: { uid, changed: false, healed: false, from, to: from, ...(firstPayment ? { firstPayment } : {}) } }
      }
    }

    // a refused first grant writes only its review state (status unchanged): not a heal
    const healed = !firstPayment || firstPayment.outcome === 'verified'
    // CodeRabbit PR136 (architecture, minor): an ordinary heal commits WITH its durable audit entry
    // (deterministic id per replaced version), so no report deadline or report-store failure in the
    // cron can lose the record of what changed.
    const audit = healed
      ? await healAuditWrites(store, { uid, fromVersion: cur.version, at: now, meta: { from: r.from, to: next.status, subscriptionId: local.razorpaySubscriptionId, ...(r.unmappedPlan ? { unmappedPlan: true } : {}) } })
      : []
    const ok = await store.commitAtomic([{
      collection: SUBSCRIPTIONS, id: uid, data: next as unknown as Record<string, unknown>,
      precondition: { version: cur.version },
    }, ...audit])
    if (!ok) return { done: false }
    return { done: true, value: { uid, changed: true, healed, from: r.from, to: next.status, ...(healed ? { audited: true } : {}), ...(r.unmappedPlan ? { unmappedPlan: true } : {}), ...(firstPayment ? { firstPayment } : {}) } }
  }, retry)
}

export interface ReconcileSweep {
  scanned: number
  healed: number
  outcomes: ReconcileOutcome[]
  /** Accounts whose reconcile threw (isolated; kept in the checkpoint retry list). */
  errors: number
  /** The 45 s processing budget ran out before a full cycle (the cursor continues next run). */
  truncated: boolean
  /** Another run holds the checkpoint lease: nothing was processed. */
  locked?: boolean
  /** Every account was visited in this run (cursor reset to the start). */
  completedCycle: boolean
  cursor: string | null
  /** Failed accounts beyond the retry-list cap: NOT queued for priority retry — they wait for the cyclic scan (R2-13). */
  retryOverflow: string[]
}

// ── Sweep checkpoint (CodeRabbit 8cd2e60 I1 / X2 / O1; owner decision 3) ──
/** Singleton checkpoint document of the reconcile sweep. */
export const RECONCILE_CHECKPOINT_COLLECTION = 'ts_billing_cron'
export const RECONCILE_CHECKPOINT_ID = 'reconcile'
/** Processing budget inside the route's 60 s maxDuration: no account is STARTED after it. */
export const RECONCILE_BUDGET_MS = 45_000
/** Lease of one run on the checkpoint (longer than the platform limit). */
export const RECONCILE_LEASE_MS = 70_000
/** After the account budget, provider calls already under way may still start for this long (R2-6). */
export const RECONCILE_CALL_GRACE_MS = 5_000
/** Share of the budget the retry phase may use before the cursor scan gets the rest (R2-7). */
export const RECONCILE_RETRY_SHARE = 0.4
/**
 * CodeRabbit PR136 #10: the most ONE account may take (its provider calls and review-warning writes).
 * A slow account is interrupted at this bound (left UNFINISHED: first in line next run) so it cannot
 * starve the cursor phase or unrelated accounts.
 */
export const RECONCILE_ACCOUNT_BUDGET_MS = 15_000
const RETRY_CAP = 50

/** A Razorpay call was refused because the run's hard deadline passed (R2-6). */
export class ReconcileDeadlineError extends Error {
  readonly code = 'reconcile_deadline'
  constructor() {
    super('reconcile run deadline reached (account left unfinished, retried first next run)')
    this.name = 'ReconcileDeadlineError'
  }
}

export interface ReconcileCheckpoint {
  id: string
  /** Last account (document id) processed in cyclic id order; null = start of the collection. */
  cursor: string | null
  /** Accounts whose reconcile failed; processed FIRST by the next run. */
  retryIds: string[]
  leaseOwner: string | null
  leaseUntil: number
  lastRunAt: number | null
  lastRun: { scanned: number; healed: number; errors: number; truncated: boolean; completedCycle: boolean } | null
  updatedAt: number
}

const emptyCheckpoint = (): ReconcileCheckpoint => ({ id: RECONCILE_CHECKPOINT_ID, cursor: null, retryIds: [], leaseOwner: null, leaseUntil: 0, lastRunAt: null, lastRun: null, updatedAt: 0 })

/** An account worth visiting: anything but a plain expired record (an expired one that still holds an intent or an unresolved retirement IS visited — O1). */
function isSweepable(sub: Subscription): boolean {
  return sub.status !== 'expired' || !!sub.replacementIntent || retirePendingIds(sub).length > 0
}

/** Take the singleton lease with a conditional write; null when another live run holds it. */
async function acquireLease(store: DocumentStore, runId: string, clock: () => number, leaseMs: number): Promise<{ version: string; cp: ReconcileCheckpoint } | null> {
  for (let i = 0; i < 3; i++) {
    const cur = await store.getVersioned<ReconcileCheckpoint>(RECONCILE_CHECKPOINT_COLLECTION, RECONCILE_CHECKPOINT_ID)
    const t = clock()
    const cp: ReconcileCheckpoint = { ...emptyCheckpoint(), ...(cur?.data ?? {}) }
    if (cp.leaseOwner && cp.leaseOwner !== runId && cp.leaseUntil > t) return null
    const next: ReconcileCheckpoint = { ...cp, id: RECONCILE_CHECKPOINT_ID, leaseOwner: runId, leaseUntil: t + leaseMs, updatedAt: t }
    const ok = await store.commitAtomic([{
      collection: RECONCILE_CHECKPOINT_COLLECTION, id: RECONCILE_CHECKPOINT_ID, data: next as unknown as Record<string, unknown>,
      precondition: cur ? { version: cur.version } : { exists: false },
    }])
    if (!ok) continue // another run wrote first: re-read
    const fresh = await store.getVersioned<ReconcileCheckpoint>(RECONCILE_CHECKPOINT_COLLECTION, RECONCILE_CHECKPOINT_ID)
    return fresh && fresh.data.leaseOwner === runId ? { version: fresh.version, cp: fresh.data } : null
  }
  return null
}

/**
 * Sweep accounts and heal drift — bounded, resumable and isolated:
 *  • one run at a time: a lease on the singleton checkpoint (conditional writes); a run that
 *    loses it stops before writing the cursor again;
 *  • accounts that failed earlier are retried FIRST (checkpoint retry list);
 *  • then a CYCLIC cursor over ts_subscriptions ordered by document id (`__name__` — no
 *    composite index), resuming after the last processed id and wrapping once;
 *  • a processing budget (45 s by default): no account is started after it; the cursor is
 *    persisted so the next run continues where this one stopped;
 *  • every account is isolated: an error is recorded, the account kept for retry, and the
 *    sweep goes on (X2);
 *  • an expired record that still holds an intent / unresolved retirement is visited (O1);
 *  • Razorpay lookups are bounded by the run deadline (an unfinished lookup is 'incomplete',
 *    which never clears an intent or creates anything).
 */
export async function reconcileDue(
  store: DocumentStore,
  fetcher: SubscriptionFetcher,
  opts: {
    now?: number; limit?: number; resolvePlan?: PlanResolver; finder?: SubscriptionFinder; cancel?: SubscriptionCanceller
    budgetMs?: number; clock?: () => number; runId?: string; leaseMs?: number; checkpointEvery?: number
    /** Durable store of review warnings of replayed deferred rows (CodeRabbit R4-3). */
    report?: ReviewReporter
    /** First-payment verification (read-only); bounded by the run's hard deadline like every provider call. */
    verifyFirstPayment?: FirstPaymentVerifier
  } = {},
): Promise<ReconcileSweep> {
  const clock = opts.clock ?? Date.now
  const startedAt = clock()
  const now = opts.now ?? startedAt
  const page = opts.limit ?? 50
  const budget = opts.budgetMs ?? RECONCILE_BUDGET_MS
  const every = opts.checkpointEvery ?? 10
  const runId = opts.runId ?? `run_${startedAt}_${Math.random().toString(36).slice(2, 10)}`
  const resolvePlan = opts.resolvePlan ?? envPlanResolver
  // CodeRabbit R2-6: ONE hard deadline for every Razorpay call of the run (no account is
  // STARTED after `budget`; no provider call starts after `budget + RECONCILE_CALL_GRACE_MS`),
  // leaving the rest of the route's 60 s for the checkpoint and the report.
  const hardDeadline = startedAt + budget + RECONCILE_CALL_GRACE_MS
  // CodeRabbit PR136 #10: the deadline that bounds the CURRENT account's provider calls and review
  // writes — the earliest of the run's hard deadline, its phase's deadline (the retry phase ends at
  // its share of the budget) and the per-account bound. Set by processOne for every account.
  let callDeadline = hardDeadline
  let deadlineHit = false
  const beforeCall = () => { if (clock() >= callDeadline) { deadlineHit = true; throw new ReconcileDeadlineError() } }
  const timedFetcher: SubscriptionFetcher = async (id) => { beforeCall(); return fetcher(id, { deadlineAt: callDeadline }) }
  const userFinder = opts.finder, userCancel = opts.cancel, userReport = opts.report, userVerify = opts.verifyFirstPayment
  // CodeRabbit R5-3: review-warning writes are bounded by the same hard deadline. The deadline is checked
  // before EACH write starts; a write already running is allowed to finish (and its warning is then marked
  // reported as usual). A warning not started is "not stored" → it stays pending on its ledger row and
  // the account is UNFINISHED (first in line next run) — a deadline skip, not a store error.
  let reportsSkipped = 0
  const ports: ReconcilePorts = {
    finder: userFinder ? async (q) => { beforeCall(); return userFinder({ ...q, deadlineAt: callDeadline }) } : undefined,
    cancel: userCancel ? async (id, atCycleEnd) => { beforeCall(); return userCancel(id, atCycleEnd, { deadlineAt: callDeadline }) } : undefined,
    // the verification makes up to three read-only GETs; none starts after the account's call deadline
    verifyFirstPayment: userVerify ? async (q) => { beforeCall(); return userVerify({ ...q, deadlineAt: Math.min(q.deadlineAt ?? callDeadline, callDeadline) }) } : undefined,
    report: userReport ? async (w) => {
      if (clock() >= callDeadline) { deadlineHit = true; reportsSkipped++; return false }
      return userReport(w)
    } : undefined,
  }

  const lease = await acquireLease(store, runId, clock, opts.leaseMs ?? RECONCILE_LEASE_MS)
  if (!lease) return { scanned: 0, healed: 0, outcomes: [], errors: 0, truncated: false, locked: true, completedCycle: false, cursor: null, retryOverflow: [] }
  let { version, cp } = lease

  const outcomes: ReconcileOutcome[] = []
  const seen = new Set<string>()
  const failed = new Set<string>()
  const unfinished = new Set<string>()
  let errors = 0
  let truncated = false
  let lostLease = false
  const overBudget = () => clock() - startedAt >= budget

  const processOne = async (uid: string, phaseDeadline: number, mode: 'full' | 'ledger' = 'full') => {
    seen.add(uid)
    deadlineHit = false
    reportsSkipped = 0
    callDeadline = Math.min(hardDeadline, phaseDeadline, clock() + RECONCILE_ACCOUNT_BUDGET_MS)
    try {
      const o = mode === 'ledger'
        ? await reconcileLedgerOnly(store, timedFetcher, uid, resolvePlan, {}, ports)
        : await reconcileAccount(store, timedFetcher, uid, now, resolvePlan, {}, ports)
      outcomes.push(o)
      // CodeRabbit R2-9: outstanding replay work keeps the account queued (even an expired one
      // whose intent was cleared — the cyclic scan would skip it).
      if ((o.deferredReplay?.failed ?? 0) > 0) failed.add(uid)
      // CodeRabbit R3-4: a replay that could not run at all is an error of this run (queued too)
      if (o.deferredReplay?.error) { errors++; failed.add(uid) }
      // CodeRabbit R4-3: a review warning that could not be stored is kept pending and retried first
      // (R5-3: warnings skipped at the deadline are not store failures — the account is unfinished instead)
      else if ((o.deferredReplay?.reviewsUnreported ?? 0) > reportsSkipped) { errors++; failed.add(uid) }
    } catch (err) {
      if (!deadlineHit) {
        errors++
        failed.add(uid)
      }
      outcomes.push({ uid, changed: false, healed: false, from: 'none', to: 'none', skipped: 'error', error: String((err as Error)?.message ?? err).slice(0, 200) })
    }
    // R2-6: an account interrupted by a deadline is UNFINISHED — first in line next run.
    // CodeRabbit PR136 #10: only the RUN's hard deadline ends the sweep; an account stopped by its
    // phase or per-account bound is carried forward while the sweep goes on with other accounts.
    if (deadlineHit) {
      unfinished.add(uid)
      if (clock() >= hardDeadline) truncated = true
    }
  }
  // CodeRabbit PR136 #9 / architecture (major): a record the scan would skip (plain expired) is still
  // visited when its ledger owns work (deferred rows, review warnings not stored) — eligibility
  // follows the LEDGER, not the subscription status, so an account beyond the retry cap is never
  // stranded. One store query, no provider call. A failing probe queues the account for retry.
  const hasLedgerWork = async (sub: Subscription, uid: string): Promise<boolean> => {
    if (!sub.razorpaySubscriptionId) return false
    try { return await ledgerWorkPending(store, sub.razorpaySubscriptionId) } catch { errors++; failed.add(uid); return false }
  }
  // CodeRabbit R2-13: the retry list is capped; failures beyond it are REPORTED as awaiting the
  // cyclic scan instead of being promised a priority retry.
  const allRetry = (carry: string[]) => [...new Set([...unfinished, ...failed, ...carry])]
  const retryList = (carry: string[]) => allRetry(carry).slice(0, RETRY_CAP)
  const save = async (patch: Partial<ReconcileCheckpoint>): Promise<boolean> => {
    const next: ReconcileCheckpoint = { ...cp, ...patch, updatedAt: clock() }
    const ok = await store.commitAtomic([{
      collection: RECONCILE_CHECKPOINT_COLLECTION, id: RECONCILE_CHECKPOINT_ID, data: next as unknown as Record<string, unknown>, precondition: { version },
    }])
    if (!ok) { lostLease = true; return false } // someone else wrote the checkpoint: stop, never overwrite it
    const fresh = await store.getVersioned<ReconcileCheckpoint>(RECONCILE_CHECKPOINT_COLLECTION, RECONCILE_CHECKPOINT_ID)
    if (!fresh || fresh.data.leaseOwner !== runId) { lostLease = true; return false }
    version = fresh.version
    cp = fresh.data
    return true
  }

  // 1. accounts that failed in earlier runs first — but only within a SHARE of the budget, so
  //    slow failures can never starve the cursor scan (CodeRabbit R2-7). Not reached → carried.
  const retryIds = [...(cp.retryIds ?? [])]
  const retryQueued = new Set(retryIds)
  const retryBudget = Math.floor(budget * RECONCILE_RETRY_SHARE)
  // CodeRabbit PR136 #10: the retry share bounds the retry accounts' actual provider and reporting
  // work (callDeadline), not only the check before each account starts.
  const retryDeadline = startedAt + retryBudget
  for (const uid of retryIds) {
    if (overBudget()) { truncated = true; break }
    if (clock() >= retryDeadline) break
    await processOne(uid, retryDeadline)
    if (truncated) break
  }
  const carry = () => retryIds.filter((id) => !seen.has(id))

  // 2. cyclic cursor by document id (accounts queued for retry are left to the retry phase)
  const startCursor = cp.cursor ?? null
  let after: string | null = startCursor
  let wrapped = startCursor === null
  let cursorOut: string | null = startCursor
  let completedCycle = false
  let sinceSave = 0
  outer: while (!truncated && !lostLease) {
    const rows = await store.query<Subscription>(SUBSCRIPTIONS, {
      ...(after ? { where: [{ field: DOC_ID_FIELD, op: '>' as const, value: after }] } : {}),
      orderBy: { field: DOC_ID_FIELD, dir: 'asc' },
      limit: page,
    })
    for (const row of rows) {
      if (wrapped && startCursor !== null && row.id > startCursor) { completedCycle = true; cursorOut = null; break outer }
      if (overBudget()) { truncated = true; break outer }
      after = row.id
      if (!seen.has(row.id) && !retryQueued.has(row.id)) {
        if (isSweepable(row.data)) await processOne(row.id, hardDeadline)
        else if (await hasLedgerWork(row.data, row.id)) await processOne(row.id, hardDeadline, 'ledger')
      }
      cursorOut = row.id
      if (truncated) break outer
      if (++sinceSave >= every) {
        sinceSave = 0
        if (!(await save({ cursor: cursorOut, retryIds: retryList(carry()) }))) break outer
      }
    }
    if (rows.length < page) {
      if (!wrapped) { wrapped = true; after = null; continue }
      completedCycle = true
      cursorOut = null
      break
    }
  }

  const healed = outcomes.filter((o) => o.healed).length
  const retryOverflow = allRetry(carry()).slice(RETRY_CAP)
  if (!lostLease) {
    await save({
      cursor: cursorOut, retryIds: retryList(carry()), leaseOwner: null, leaseUntil: 0, lastRunAt: startedAt,
      lastRun: { scanned: seen.size, healed, errors, truncated, completedCycle },
    })
  }
  return { scanned: seen.size, healed, outcomes, errors, truncated, completedCycle, cursor: cursorOut, retryOverflow }
}
