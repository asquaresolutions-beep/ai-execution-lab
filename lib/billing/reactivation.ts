// ─────────────────────────────────────────────────────────────────
// lib/billing/reactivation.ts  (billing-safety CR-2)
// Reactivation of a subscription that is scheduled to cancel at cycle end. Razorpay
// has NO "un-cancel" API for a cycle-end cancellation, so reactivation = a fresh
// subscription (same tier + interval) through the hosted checkout.
//
// Explicit replacement identity (CR-2):
//   1. An existing replacement intent is ALWAYS resolved first — a reactivation never
//      creates a second subscription while one may already exist (double click,
//      retried request, lost create response).
//   2. Otherwise the intent is persisted FIRST (conditional write; operationId),
//   3. then the Razorpay subscription is created with notes.op = operationId,
//   4. then its id + checkout URL are attached to the intent.
// A webhook arriving between 3 and 4 is correlated by notes.op; a create whose
// response was lost (timeout) is found by listing (notes.op) — Razorpay documents no
// idempotency key for subscription creation. Only this expected replacement can ever
// be adopted (lib/billing/webhook.ts classifyEvent / reconcileReplacement).
//
// Ports are injected so this service is runtime-tested without network; the route
// (app/api/trustseal/billing/reactivate/route.ts) supplies the real Razorpay client.
// It never writes a pending subscription and never touches the current entitlement:
// the customer keeps the paid period of the old subscription until the new one is adopted.
// ─────────────────────────────────────────────────────────────────
import { planOption } from './plans.ts'
import { SUBSCRIPTIONS } from './model.ts'
import type { Subscription } from './model.ts'
import type { RazorpaySnapshot } from './webhook.ts'
import { beginReplacementIntent, attachReplacementSubscription, replayDeferredEvents, replayReview } from './writer.ts'
import type { RetryOptions, ReviewReporter } from './writer.ts'
import type { FirstPaymentVerifier } from './first-payment.ts'
import { reconcileReplacementIntent } from './reconcile.ts'
import { checkoutExpireBy } from './razorpay.ts'
import type { FindResult } from './reconcile.ts'
import type { DocumentStore } from '@/lib/store/adapter'

export interface ReactivationPorts {
  createSubscription(opts: { planId: string; uid: string; totalCount: number; operationId: string; expireBySec?: number }): Promise<{ id: string; shortUrl: string | null } | null>
  fetchSnapshot(subscriptionId: string): Promise<RazorpaySnapshot | null>
  findByOperation?(q: { planId: string; uid: string; operationId: string; sinceMs: number; untilMs: number; deadlineAt?: number }): Promise<FindResult>
  /** Cancel at Razorpay (used only to retire a verified-unpaid replacement past its TTL). */
  cancelSubscription?(subscriptionId: string, atCycleEnd: boolean): Promise<boolean>
  newOperationId(): string
  now(): number
  env?: Record<string, string | undefined>
  retry?: RetryOptions
  /** Durable store of review warnings of replayed deferred rows (CodeRabbit R4-3). */
  report?: ReviewReporter
  /** First-payment verification (lib/billing/first-payment.ts): absent → a replacement is never adopted from a snapshot here. */
  verifyFirstPayment?: FirstPaymentVerifier
}

export interface ReactivationResponse {
  status: number
  body: Record<string, unknown>
  /** Set when a human should look (e.g. a deferred-event replay that could not complete; CodeRabbit R3-3). */
  review?: string
}

/** Resolve an EXISTING intent. Returns a response, or null when it ended and a new one may be created. */
async function resumeIntent(store: DocumentStore, uid: string, ports: ReactivationPorts, now: number): Promise<ReactivationResponse | null> {
  const r = await reconcileReplacementIntent(store, ports.fetchSnapshot, uid, now, { finder: ports.findByOperation, cancel: ports.cancelSubscription, report: ports.report, verifyFirstPayment: ports.verifyFirstPayment }, ports.retry)
  switch (r.outcome) {
    case 'adopted':
    case 'adopted_elsewhere':
      // CodeRabbit R3-4: the adoption stands even if the replay after it failed (rows kept deferred)
      return { status: 200, body: { ok: true, reactivated: true, subscriptionId: r.replacementId ?? null }, ...(r.replayError ? { review: r.replayError } : {}) }
    case 'waiting': {
      // Same subscription, still unpaid: hand back ITS checkout (no second subscription).
      // Re-read (CodeRabbit M13): a webhook may have adopted it meanwhile, or another intent
      // may own the account now. Never answer ok with no usable link (CodeRabbit I2).
      const cur = (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
      if (r.replacementId && cur?.razorpaySubscriptionId === r.replacementId) {
        return { status: 200, body: { ok: true, reactivated: true, subscriptionId: r.replacementId } }
      }
      const intent = cur?.replacementIntent ?? null
      if (!intent || intent.razorpaySubscriptionId !== r.replacementId) return { status: 409, body: { error: 'reactivation_changed', retryable: true } }
      const shortUrl = intent.shortUrl ?? r.checkoutUrl ?? null
      if (!shortUrl) return { status: 409, body: { error: 'checkout_unavailable', retryable: true } }
      return { status: 200, body: { ok: true, pending: true, subscriptionId: intent.razorpaySubscriptionId, shortUrl } }
    }
    case 'in_flight':
      return { status: 409, body: { error: 'reactivation_in_progress', retryable: true } }
    case 'unknown':
    case 'retire_unresolved':
      // lookup inconclusive (incomplete search, Razorpay error/timeout, malformed response),
      // replacement fetch failed, or an expired replacement could not be retired at Razorpay
      // yet: retry later — never create another subscription (B1, CodeRabbit I8)
      return { status: 503, body: { error: 'replacement_status_unknown', retryable: true } }
    case 'mismatch':
      return { status: 409, body: { error: 'reactivation_review', reason: r.reason ?? null } }
    case 'abandoned':
    case 'gone':
      return null
  }
}

type Reservation =
  | { kind: 'reserved'; planId: string; operationId: string; totalCount: number }
  | { kind: 'plan_changed' }
  | ReactivationResponse // refused: answer with this response

/** Validate the record and persist the replacement intent for ITS current tier + interval. */
async function reserve(store: DocumentStore, uid: string, sub: Subscription, ports: ReactivationPorts, now: number, env: Record<string, string | undefined>): Promise<Reservation> {
  if (!sub.cancelAtCycleEnd) return { status: 409, body: { error: 'not_cancel_scheduled' } }
  // Preserve the customer's paid tier (Pro stays Pro, Business stays Business). A
  // record without a paid tier (free / unmapped / legacy) is never re-sold a guessed
  // plan — it must go through normal checkout instead.
  const tier = sub.plan === 'pro' || sub.plan === 'business' ? sub.plan : null
  if (!tier) return { status: 409, body: { error: 'not_eligible', plan: sub.plan } }
  const opt = sub.interval ? planOption(sub.interval, tier) : null
  if (!opt) return { status: 400, body: { error: 'invalid_plan' } }
  const planId = env[opt.envVar]
  if (!planId) return { status: 503, body: { error: 'plan_not_configured' } }
  const operationId = ports.newOperationId()
  const begun = await beginReplacementIntent(store, uid, { operationId, razorpayPlanId: planId, tier, interval: opt.interval }, now, ports.retry)
  if (begun.ok) return { kind: 'reserved', planId, operationId, totalCount: opt.totalCount }
  if (begun.reason === 'plan_changed') return { kind: 'plan_changed' }
  if (begun.reason === 'intent_exists') return { status: 409, body: { error: 'reactivation_in_progress', retryable: true } }
  if (begun.reason === 'no_subscription') return { status: 404, body: { error: 'no_subscription' } }
  if (begun.reason === 'checkout_unresolved') return { status: 409, body: { error: 'checkout_unresolved', retryable: true } }
  return { status: 409, body: { error: begun.reason } }
}

export async function runReactivation(store: DocumentStore, uid: string, ports: ReactivationPorts): Promise<ReactivationResponse> {
  const now = ports.now()
  const env = ports.env ?? process.env
  let sub = (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
  if (!sub) return { status: 404, body: { error: 'no_subscription' } }

  // 1. never create another subscription while one may already exist
  if (sub.replacementIntent) {
    const resumed = await resumeIntent(store, uid, ports, now)
    if (resumed) return resumed
    sub = (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
    if (!sub) return { status: 404, body: { error: 'no_subscription' } }
  }

  // 2. persist the explicit intent FIRST (conditional; a concurrent request loses here). The
  //    tier + interval are re-derived if the record's plan changed between our read and the
  //    reservation (CodeRabbit I13) — at most one re-read, never a stale plan.
  let reserved = await reserve(store, uid, sub, ports, now, env)
  if ('kind' in reserved && reserved.kind === 'plan_changed') {
    sub = (await store.get<Subscription>(SUBSCRIPTIONS, uid))?.data ?? null
    if (!sub) return { status: 404, body: { error: 'no_subscription' } }
    reserved = await reserve(store, uid, sub, ports, now, env)
  }
  if (!('kind' in reserved)) return reserved
  if (reserved.kind !== 'reserved') return { status: 409, body: { error: 'plan_changed', retryable: true } }
  const { planId, operationId } = reserved
  const plan = reserved

  // 3. create the replacement in Razorpay, stamped with notes.op = operationId and a 48 h
  //    authorisation deadline (expire_by; CodeRabbit I8)
  const created = await ports.createSubscription({ planId, uid, totalCount: plan.totalCount, operationId, expireBySec: checkoutExpireBy(now) })
  if (!created) {
    // Outcome unknown (error / timeout): the intent stays 'creating'. A retry or the daily
    // reconcile FINDS it by operation id — never a blind second create.
    return { status: 502, body: { error: 'razorpay_error', retryable: true } }
  }

  // 4. attach its id + checkout URL to the intent
  const attached = await attachReplacementSubscription(store, uid, operationId, { razorpaySubscriptionId: created.id, shortUrl: created.shortUrl }, now, ports.retry)
  if (attached === 'adopted') return { status: 200, body: { ok: true, reactivated: true, subscriptionId: created.id } }
  if (attached !== 'attached') return { status: 409, body: { error: 'reactivation_conflict' } }
  // R2-4: replayed events get the provider confirmation. CodeRabbit R3-3: BEST-EFFORT — the attach
  // above succeeded and its checkout link is returned whatever the replay does; rows not replayed
  // stay 'deferred' and are replayed by the daily reconcile (see replayDeferredEvents).
  const review = replayReview(created.id, await replayDeferredEvents(store, created.id, { retry: ports.retry, confirm: ports.fetchSnapshot, report: ports.report, verifyFirstPayment: ports.verifyFirstPayment }))
  return { status: 200, body: { ok: true, subscriptionId: created.id, shortUrl: created.shortUrl }, ...(review ? { review } : {}) }
}
