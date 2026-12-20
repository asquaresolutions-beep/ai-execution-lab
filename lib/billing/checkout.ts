// ─────────────────────────────────────────────────────────────────
// lib/billing/checkout.ts  (billing-safety, CodeRabbit 8cd2e60 I3 / I4 / M12)
// The decision logic of POST /api/trustseal/billing/subscribe, with injected ports so it is
// runtime-tested without network (the route binds the ports to the signed-in user).
//
// Guarantees:
//   • a store failure is never mistaken for "no subscription" (throwing read → 503)  [M12]
//   • an open reactivation is resolved against Razorpay first — never retired by age  [I3]
//   • an existing valid checkout is REUSED (same plan) instead of creating another; a
//     previous unpaid checkout is retired AT RAZORPAY (verified) before a new one  [I4]
//   • ONE winner per account: the pending write is conditional on the record this request
//     read; a losing request never returns its checkout URL and retires its own new
//     subscription at Razorpay (verified unpaid + unauthenticated). If that cannot be
//     confirmed it is recorded as 'retire_pending', which blocks further checkouts until
//     the cron confirms it  [I4]
//   • nothing that may have been paid is ever retired or discarded (retirement.ts)
// ─────────────────────────────────────────────────────────────────
import { SUBSCRIPTIONS, deriveEntitlement } from './model.ts'
import type { Subscription, BillingInterval, BillingPlan } from './model.ts'
import type { RazorpaySnapshot } from './webhook.ts'
import { retirePendingIds } from './webhook.ts'
import { reconcileReplacementIntent } from './reconcile.ts'
import type { FindResult } from './reconcile.ts'
import { retireUnpaidCheckout, snapshotPaid } from './retirement.ts'
import { clearReplacementIntent, markRetirePending, resolveRetirePending, SubscriptionConflictError } from './writer.ts'
import type { RetryOptions, ReviewReporter } from './writer.ts'
import type { FirstPaymentVerifier } from './first-payment.ts'
import { checkoutExpireBy } from './razorpay.ts'
import type { DocumentStore } from '@/lib/store/adapter'

export interface CheckoutRequest {
  uid: string
  planId: string                        // configured Razorpay plan id for tier + interval
  tier: Exclude<BillingPlan, 'free'>
  interval: BillingInterval
}

export interface CheckoutPorts {
  /** Create the Razorpay subscription for THIS request (bound to the signed-in uid by the route). */
  createSubscription(o: { expireBySec: number }): Promise<{ id: string; shortUrl: string | null; customerId?: string | null } | null>
  /** The conditional pending write (createPendingSubscription bound by the route); throws SubscriptionConflictError. */
  persistPending(o: { id: string; customerId: string | null; expectPrevious: string | null }): Promise<unknown>
  fetchSnapshot(subscriptionId: string): Promise<RazorpaySnapshot | null>
  cancelSubscription(subscriptionId: string, atCycleEnd: boolean): Promise<boolean>
  findByOperation?(q: { planId: string; uid: string; operationId: string; sinceMs: number; untilMs: number; deadlineAt?: number }): Promise<FindResult>
  now(): number
  retry?: RetryOptions
  /** Durable store of review warnings of replayed deferred rows (CodeRabbit R4-3). */
  report?: ReviewReporter
  /** First-payment verification (lib/billing/first-payment.ts): absent → a replacement is never adopted from a snapshot here. */
  verifyFirstPayment?: FirstPaymentVerifier
}

export interface CheckoutResponse {
  status: number
  body: Record<string, unknown>
  /** Set when a human should look (e.g. a possibly paid checkout that cannot be retired). */
  review?: string
}

const retryable = (status: number, error: string, extra: Record<string, unknown> = {}): CheckoutResponse => ({ status, body: { error, retryable: true, ...extra } })
const ENDED = new Set(['cancelled', 'expired', 'completed'])

async function readThrowing(store: DocumentStore, uid: string): Promise<Subscription | null> {
  return (await store.getVersioned<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
}

export async function runCheckout(store: DocumentStore, req: CheckoutRequest, ports: CheckoutPorts): Promise<CheckoutResponse> {
  const now = ports.now()
  const retirement = { fetchSnapshot: ports.fetchSnapshot, cancelSubscription: ports.cancelSubscription }
  let cur: Subscription | null
  try { cur = await readThrowing(store, req.uid) } catch { return retryable(503, 'store_unavailable') } // M12
  if (cur && deriveEntitlement(cur, now).active) return { status: 409, body: { error: 'already_subscribed' } }

  // 1. unpaid checkouts awaiting confirmed cancellation block new checkouts (try them now)
  if (retirePendingIds(cur).length > 0) {
    const r = await resolveRetirePending(store, req.uid, retirement, now, ports.retry)
    if (r.pending > 0) return { ...retryable(409, 'checkout_unresolved'), ...(r.paid.length ? { review: `possibly paid superseded checkout(s): ${r.paid.join(', ')}` } : {}) }
    try { cur = await readThrowing(store, req.uid) } catch { return retryable(503, 'store_unavailable') }
  }

  // 2. an open reactivation intent is resolved against Razorpay FIRST (I3) — whatever its age
  if (cur?.replacementIntent) {
    const r = await reconcileReplacementIntent(store, ports.fetchSnapshot, req.uid, now, { finder: ports.findByOperation, cancel: ports.cancelSubscription, report: ports.report, verifyFirstPayment: ports.verifyFirstPayment }, ports.retry)
    switch (r.outcome) {
      case 'adopted':
      case 'adopted_elsewhere':
        return { status: 409, body: { error: 'already_subscribed' }, ...(r.replayError ? { review: r.replayError } : {}) } // R3-4: adoption stands
      case 'in_flight':
        return retryable(409, 'reactivation_in_progress')
      case 'unknown':
      case 'retire_unresolved':
      case 'mismatch':
        return retryable(409, 'reactivation_pending')
      case 'waiting': {
        const intent = (await readThrowing(store, req.uid))?.replacementIntent ?? null
        if (!intent || !r.replacementId || intent.razorpaySubscriptionId !== r.replacementId) return retryable(409, 'reactivation_changed')
        if (intent.razorpayPlanId === req.planId) {
          // same plan: the open replacement IS this checkout — reuse it, never create a second one
          const url = intent.shortUrl ?? r.checkoutUrl ?? null
          return url ? { status: 200, body: { ok: true, subscriptionId: intent.razorpaySubscriptionId, shortUrl: url, reused: true } } : retryable(409, 'checkout_unavailable')
        }
        // another plan was requested: retire the unpaid replacement at Razorpay first (verified)
        const ret = await retireUnpaidCheckout(r.replacementId, retirement, req.uid)
        if (ret.status !== 'retired') return retryable(409, 'reactivation_pending')
        await clearReplacementIntent(store, req.uid, intent.operationId, now, ports.retry)
        break
      }
      case 'abandoned':
      case 'gone':
        break
    }
    try { cur = await readThrowing(store, req.uid) } catch { return retryable(503, 'store_unavailable') }
    if (cur?.replacementIntent) return retryable(409, 'reactivation_pending')
    if (cur && deriveEntitlement(cur, now).active) return { status: 409, body: { error: 'already_subscribed' } }
  }

  // 3. this account's pending (unpaid) checkout: REUSE it for the same plan, otherwise retire
  //    it at Razorpay (verified) before creating another (I4)
  if (cur && cur.status === 'created' && cur.razorpaySubscriptionId) {
    const S = cur.razorpaySubscriptionId
    let snap: RazorpaySnapshot | null = null
    try { snap = await ports.fetchSnapshot(S) } catch { snap = null }
    if (!snap || snap.subscriptionId !== S) return retryable(503, 'checkout_status_unknown')
    const paid = snapshotPaid(snap)
    if (paid === true) return retryable(409, 'checkout_completed') // activation follows via webhook / reconcile
    const open = snap.status === 'created' || snap.status === 'authenticated'
    if (paid === false && open && snap.planId === req.planId && snap.shortUrl) {
      return { status: 200, body: { ok: true, subscriptionId: S, shortUrl: snap.shortUrl, reused: true } }
    }
    if (!(paid === false && ENDED.has(snap.status))) {
      const ret = await retireUnpaidCheckout(S, retirement, req.uid)
      if (ret.status === 'paid') return retryable(409, 'checkout_completed')
      if (ret.status !== 'retired') return retryable(409, 'checkout_unresolved')
    }
  }
  const expectPrevious = cur?.razorpaySubscriptionId ?? null

  // 4. create (48 h authorisation window) — only after every guard above
  const created = await ports.createSubscription({ expireBySec: checkoutExpireBy(now) })
  if (!created) return { status: 502, body: { error: 'razorpay_error' } }

  // 5. ONE winner: conditional on the record read above
  try {
    await ports.persistPending({ id: created.id, customerId: created.customerId ?? null, expectPrevious })
  } catch (err) {
    // CodeRabbit R2-10: if the record already holds THIS checkout, the write landed (its response
    // was lost): it is published — never cancel it; this request is the winner.
    let stored: Subscription | null
    try {
      stored = await readThrowing(store, req.uid)
    } catch {
      // CodeRabbit R3-2: ownership UNKNOWN (the write may have landed and published this checkout).
      // Never cancel it blind: answer retryable and keep it. A retry reads the record again — if it
      // holds this checkout it is reused (same plan); if not, nobody ever received its URL and it
      // lapses unpaid at its 48 h expire_by (any payment of it is deferred + flagged, never dropped).
      return {
        ...retryable(503, 'checkout_state_unknown'),
        review: `checkout ${created.id} created but its ownership could not be read (store unavailable) — not cancelled; reused on retry if stored, otherwise it expires unpaid (expire_by)`,
      }
    }
    if (stored?.razorpaySubscriptionId === created.id) {
      return { status: 200, body: { ok: true, subscriptionId: created.id, shortUrl: created.shortUrl } }
    }
    // Loser (or a failed write): this request's checkout URL is NEVER returned. Retire the
    // subscription it just created at Razorpay; if that cannot be confirmed, record it as
    // 'retire_pending' (blocks new checkouts; the cron retries) — even when no record exists yet.
    const ret = await retireUnpaidCheckout(created.id, retirement, req.uid)
    let review: string | undefined
    if (ret.status !== 'retired') {
      review = ret.status === 'paid' ? `losing checkout ${created.id} was paid` : `losing checkout ${created.id} not confirmed cancelled (${ret.reason})`
      try {
        const m = await markRetirePending(store, req.uid, created.id, now, ports.retry)
        if (m === 'is_current') review += '; it is the stored subscription'
      } catch { review += '; retire_pending NOT recorded (store unavailable) — its events are those of an unknown subscription (deferred + flagged)' }
    }
    if (err instanceof SubscriptionConflictError) return { ...retryable(409, err.code), ...(review ? { review } : {}) }
    if (review) (err as { review?: string }).review = review
    throw err
  }
  return { status: 200, body: { ok: true, subscriptionId: created.id, shortUrl: created.shortUrl } }
}
