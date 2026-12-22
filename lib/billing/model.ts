// ─────────────────────────────────────────────────────────────────
// lib/billing/model.ts  (asq-trustseal-billing-b1)
// TrustSeal billing FOUNDATION — pure data model + entitlement decision logic.
//
// This module is intentionally DEPENDENCY-FREE (no '@/...' imports, no store, no
// network) so the entitlement logic can be unit-tested at runtime via Node's
// native type-stripping (no drift between tested and shipped logic). The
// store-bound service (getEntitlement / getSubscription) lives in ./entitlement.ts.
//
// Phase B1 scope: collections, types, the Free/Pro plan catalog, and the PURE
// deriveEntitlement() resolver. NO Razorpay, NO webhooks, NO UI — those land in
// later phases and are the ONLY things that write subscription state.
// ─────────────────────────────────────────────────────────────────

// ── Collections (created on first write in a later phase) ──────────
export const SUBSCRIPTIONS = 'ts_subscriptions'
export const BILLING_EVENTS = 'ts_billing_events'
export const INVOICES = 'ts_invoices'
/** The audit collection (lib/ai/audit.ts writes the same one); plan-conflict entries use deterministic ids. */
export const AUDIT_LOG = 'audit_log'

/**
 * Deterministic audit-entry id of one plan-conflict transition — the SAME id Phase 1 uses, so an entry
 * written by either release is never duplicated by the other (create-if-absent).
 */
export function planConflictAuditId(uid: string, subscriptionId: string, detectedAt: number, transition: 'detected' | 'resolved'): string {
  return `billing-plan-conflict:${uid}:${subscriptionId}:${detectedAt}:${transition}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
}

// ── Enumerated string unions (no TS `enum` — keeps type-stripping simple) ──
export type BillingPlan = 'free' | 'pro' | 'business'
export type BillingInterval = 'monthly' | 'yearly'
// Mirrors the Razorpay subscription lifecycle we care about, plus 'none'.
export type SubscriptionStatus =
  | 'none' | 'created' | 'active' | 'past_due' | 'halted' | 'cancelled' | 'expired'

// ── Stored documents ──────────────────────────────────────────────
// One subscription per account (owner-scoped v1); doc id = Firebase uid.
export interface Subscription {
  id: string
  accountId: string
  plan: BillingPlan
  interval: BillingInterval | null
  status: SubscriptionStatus
  razorpayCustomerId: string | null
  razorpaySubscriptionId: string | null
  razorpayPlanId: string | null
  currentStart: number | null            // epoch ms
  currentEnd: number | null              // entitlement valid through (pre-grace)
  cancelAtCycleEnd: boolean
  scheduledChange: { plan: BillingPlan; interval: BillingInterval; effectiveAt: number } | null
  lastEventId: string | null
  lastEventAt: number | null
  updatedAt: number
  // ── Release 1 (forward compatibility with the first-payment / PAY-1 release, PR #136) ──
  // Written only by that newer release; absent on every record this release writes. This release
  // READS them so that a rollback below that release never grants what it refused. Every write
  // here spreads the existing record, so these fields are also preserved as they are.
  /** PAY-1: this subscription's payment contradicted its price → it grants nothing. */
  paymentHold?: PaymentNote | null
  /** PAY-1 review trail (grants nothing by itself; preserved, not interpreted here). */
  lastPaymentReview?: PaymentNote | null
  /** Provider-verified first payment (preserved, not required here: older paid records have none). */
  firstPaymentVerified?: FirstPaymentEvidence | null
  /** A first payment of this subscription still awaiting provider verification → it grants nothing. */
  firstPaymentPending?: FirstPaymentPending | null
  // Other fields of the first-payment release, read here only to recognise a record it manages
  // (shapes are that release's; this release never interprets or writes them).
  replacementIntent?: Record<string, unknown> | null
  supersededSubscriptions?: unknown[] | null
  lastLedgerEventId?: string | null
  /** Release 1: what a first paid grant refused while paid billing is paused carried (see PausedGrantEvidence). */
  pausedGrantEvidence?: PausedGrantEvidence | null
  /**
   * Business-tier protection (shared with Phase 1, same shape): the latest plan conflict — a plan id
   * Razorpay reported for the stored, already-paid subscription that is not valid evidence of its
   * stored tier. Open (resolvedAt null): the tier is never changed by it and paid access is never
   * extended by a reduce_only conflict. Resolved only by valid plan evidence (the stored id, or a
   * configured id of the stored tier, reported for the same subscription).
   */
  planConflict?: PlanConflict | null
  // ── Renewal + upgrade payment verification (lib/billing/period-payment.ts; same shapes on both releases) ──
  /** A recorded Pro → Business upgrade for the next billing-cycle boundary (never granted before it is verified). */
  upgradeIntent?: UpgradeIntent | null
  /** A claimed extension / raise that is not (yet) provider-verified: the earned period is kept, nothing is extended. */
  periodPending?: PeriodPending | null
  /** Provider evidence of the latest verified paid period (renewal or upgrade). */
  lastPeriodVerified?: PeriodEvidence | null
}

/**
 * A recorded request to move subscription `subscriptionId` from Pro to Business at the next billing-cycle
 * boundary (`effectiveAt` = the paid Pro period's end when it was recorded). It is NOT evidence of payment:
 * the tier changes only once the Business period's payment is provider-verified (period-payment.ts).
 */
export interface UpgradeIntent {
  subscriptionId: string
  accountId: string
  fromPlanId: string | null
  toTier: 'business'
  toInterval: BillingInterval
  toPlanId: string
  operationId: string
  createdAt: number
  effectiveAt: number
}

/** Provider evidence of one verified paid period (invoice + captured, unrefunded payment at the catalog price). */
export interface PeriodEvidence {
  kind: 'renewal' | 'upgrade'
  subscriptionId: string
  invoiceId: string
  paymentId: string
  amount: number
  currency: 'INR'
  planId: string
  tier: 'pro' | 'business'
  interval: BillingInterval
  periodStart: number
  periodEnd: number
  verifiedAt: number
  /**
   * Where the expected amount came from: 'plan' = Razorpay's plan entity of the subscription's own
   * plan (the contracted price, current or grandfathered); 'recorded' = an amount Razorpay already
   * verified for this subscription and plan id; 'catalog' = the current catalog price (plans.ts).
   */
  priceSource?: 'plan' | 'recorded' | 'catalog'
}

/**
 * A claimed extension / raise of an already-paid subscription that is not provider-verified (state
 * 'pending': evidence not available yet, retried; 'mismatch': evidence contradicts it, owner review).
 * Grants nothing: the earned period is kept as it was. Internal ids, tiers and times only.
 */
export interface PeriodPending {
  /** 'change': a plan / interval / period change without a new paid period (never applied unverified). */
  kind: 'renewal' | 'upgrade' | 'change'
  subscriptionId: string
  state: 'pending' | 'mismatch'
  reason: string
  tier: 'pro' | 'business' | null
  interval: BillingInterval | null
  planId: string | null
  periodStart: number | null
  periodEnd: number | null
  eventId: string | null
  invoiceId: string | null
  paymentId: string | null
  attempts: number
  firstAt: number
  lastAt: number
}

export interface PlanConflict {
  subscriptionId: string
  storedTier: 'pro' | 'business'
  storedPlanId: string | null
  /** The plan id Razorpay reported, and the tier it is configured for (null = unknown / contradictory). */
  seenPlanId: string
  seenTier: 'pro' | 'business' | null
  /**
   * reduce_only: tier, plan id and paid period kept; only a change that does not extend paid access applies.
   * pro_only (Release 1 only): a stored Pro record on a configured Business id — never raised; the change
   * applies as Pro and the Pro plan id is kept (Phase 1 treats this id as its price-checked upgrade).
   */
  mode: 'reduce_only' | 'pro_only'
  source: 'webhook' | 'reconcile'
  detectedAt: number
  resolvedAt: number | null
  resolvedBy: 'webhook' | 'reconcile' | null
  resolvedPlanId: string | null
}

/**
 * Release 1: firstPaymentPending.reason of a first paid grant refused while PAID_BILLING_PAUSED is set.
 * The record stays unpaid until the first-payment release verifies that payment with Razorpay.
 */
export const PAUSED_UNVERIFIED = 'paused_unverified'

/**
 * Release 1: the identity and provider references a refused first grant carried (webhook event or
 * reconcile snapshot). Recorded for the verifying release and for owner review; it is NOT evidence of
 * payment and never grants anything — Razorpay is asked again before any entitlement.
 */
export interface PausedGrantEvidence {
  source: 'webhook' | 'reconcile'
  accountId: string
  subscriptionId: string
  eventId: string | null
  eventType: string | null
  razorpayStatus: string | null
  planId: string | null
  paymentId: string | null
  invoiceId: string | null
  amount: number | null
  currency: string | null
  currentStart: number | null
  currentEnd: number | null
  at: number
}

/** Release 1: shapes of the first-payment / PAY-1 release. This release writes only FirstPaymentPending (paused_unverified). */
export interface PaymentNote { subscriptionId: string; eventId: string; amount: number | null; currency: string | null; at: number }
export interface FirstPaymentEvidence { subscriptionId: string; invoiceId: string; paymentId: string; amount: number; currency: 'INR'; planId: string; verifiedAt: number }
export interface FirstPaymentPending { subscriptionId: string; reason: string; attempts: number; firstAt: number; lastAt: number; lastCheckId?: string | null }

/**
 * Release 1 — PURE: has the first-payment release (PR #136) managed this record? True when it carries
 * any field only that release writes. Such a record's replacements and superseded subscriptions
 * need that release's first-payment verification, which this release cannot perform.
 */
export function managedByFirstPaymentRelease(sub: Subscription | null | undefined): boolean {
  if (!sub) return false
  return sub.paymentHold != null || sub.lastPaymentReview != null || sub.firstPaymentVerified != null
    || sub.firstPaymentPending != null || sub.replacementIntent != null || sub.lastLedgerEventId != null
    || (Array.isArray(sub.supersededSubscriptions) && sub.supersededSubscriptions.length > 0)
    || sub.pausedGrantEvidence != null
}

/**
 * Release 1 — PURE: is subscription `subscriptionId` HELD on this record (PAY-1 paymentHold) or
 * awaiting first-payment verification (firstPaymentPending)? A held subscription must never be
 * granted a paid state or period, or adopted, by this release (rollback floor of PR #136).
 */
export function billingHoldFor(sub: Subscription | null | undefined, subscriptionId: string | null | undefined): 'payment_hold' | 'first_payment_pending' | null {
  if (!sub || !subscriptionId) return null
  if (sub.paymentHold?.subscriptionId === subscriptionId) return 'payment_hold'
  if (sub.firstPaymentPending?.subscriptionId === subscriptionId) return 'first_payment_pending'
  return null
}

/**
 * Release 1 — PURE: can `sub` grant a paid tier (deriveEntitlement)? A paid tier in a paid state, or
 * any paid-tier record carrying a period (cancelled / halted ride out their period). Same rule as the
 * first-payment release's isFirstPaidGrant.
 */
export function grantCapable(sub: Subscription | null | undefined): boolean {
  if (!sub || (sub.plan !== 'pro' && sub.plan !== 'business')) return false
  return sub.status === 'active' || sub.status === 'past_due' || sub.status === 'halted' || typeof sub.currentEnd === 'number'
}

/**
 * Release 1 — PURE: has `current` already EARNED paid access on subscription `subscriptionId`? True for
 * a verified first payment of it, or a paid-tier record of that same subscription that is not
 * created / none, not held, and holds a paid period (an existing paying customer: renewals, recovery,
 * cancellation and halt keep working). Anything else is a FIRST paid grant. Mirrors the exemption in
 * the first-payment release's isFirstPaidGrant.
 */
export function earnedPaidAccess(current: Subscription | null | undefined, subscriptionId: string | null | undefined): boolean {
  if (!current || !subscriptionId) return false
  if (current.firstPaymentVerified?.subscriptionId === subscriptionId) return true
  if (current.razorpaySubscriptionId !== subscriptionId) return false
  if (current.status === 'created' || current.status === 'none') return false
  if (current.plan !== 'pro' && current.plan !== 'business') return false
  if (billingHoldFor(current, subscriptionId)) return false
  return typeof current.currentEnd === 'number'
}

/**
 * Release 1 — PURE: the record kept for a FIRST paid grant refused while paid billing is paused: no
 * paid state, no period, the subscription identity of `subscriptionId`, and a durable
 * firstPaymentPending note (reason paused_unverified) with the refused grant's references. The
 * hold (billingHoldFor) then keeps every later event and snapshot of that subscription unpaid until
 * the first-payment release verifies its first payment with Razorpay.
 */
export function pausedFirstGrantHold(
  base: Subscription,
  status: SubscriptionStatus,
  evidence: PausedGrantEvidence,
): Subscription {
  const paidStatus = status === 'active' || status === 'past_due' || status === 'halted'
  return {
    ...base,
    status: paidStatus ? (base.status === 'none' ? 'created' : base.status) : status,
    razorpaySubscriptionId: evidence.subscriptionId,
    razorpayPlanId: evidence.planId ?? base.razorpayPlanId,
    currentStart: null,
    currentEnd: null,
    cancelAtCycleEnd: false,
    firstPaymentPending: { subscriptionId: evidence.subscriptionId, reason: PAUSED_UNVERIFIED, attempts: 0, firstAt: evidence.at, lastAt: evidence.at, lastCheckId: null },
    pausedGrantEvidence: evidence,
  }
}

// Append-only webhook log; doc id = Razorpay event id (the idempotency key).
// Carries enough payment/period metadata to (a) generate GST invoices later
// (B5) without re-fetching Razorpay, and (b) serve as a durable audit trail.
export interface BillingEvent {
  id: string
  type: string
  subscriptionId: string | null
  accountId: string | null
  payloadDigest: string
  receivedAt: number
  processed: boolean
  result?: string
  // ── invoice / audit metadata (nullable; present on charge events) ──
  paymentId: string | null
  invoiceId: string | null
  amount: number | null        // minor units (paise)
  currency: string | null
  currentStart: number | null  // billing period start, ms
  currentEnd: number | null    // billing period end, ms
}

// GST tax-invoice record; doc id = sequential invoice number (e.g. TS-2026-0001).
export interface Invoice {
  id: string
  accountId: string
  razorpayInvoiceId: string | null
  razorpayPaymentId: string | null
  amount: number                         // minor units (paise)
  currency: 'INR'
  taxBreakup: { base: number; cgst: number; sgst: number; igst: number; rate: number }
  placeOfSupply: string
  customerGstin: string | null
  sellerGstin: string
  hsnSac: string
  periodStart: number
  periodEnd: number
  issuedAt: number
  pdfUrl: string | null
}

// ── Plan catalog (the gates Free vs Pro unlock) ───────────────────
export interface PlanFeatures {
  badgeWidget: boolean        // embeddable signed badge widget
  signedBadge: boolean        // HMAC-signed badge payload
  analytics: boolean          // badge / verification analytics
  commandCenter: boolean      // /command intelligence surface
  customStyling: boolean      // custom seal styling
  continuousReverify: boolean // priority / continuous re-verification
  monitoring: boolean         // continuous monitoring + alerts (Business value prop)
}
export interface PlanDef {
  plan: BillingPlan
  maxDomains: number
  features: PlanFeatures
}

export const PLANS: Record<BillingPlan, PlanDef> = {
  free: {
    plan: 'free',
    maxDomains: 1,
    features: { badgeWidget: false, signedBadge: false, analytics: false, commandCenter: false, customStyling: false, continuousReverify: false, monitoring: false },
  },
  pro: {
    plan: 'pro',
    maxDomains: 10,
    features: { badgeWidget: true, signedBadge: true, analytics: true, commandCenter: true, customStyling: true, continuousReverify: true, monitoring: true },
  },
  business: {
    plan: 'business',
    maxDomains: 10,
    features: { badgeWidget: true, signedBadge: true, analytics: true, commandCenter: true, customStyling: true, continuousReverify: true, monitoring: true },
  },
}

// Dunning grace beyond currentEnd for active/past_due — keeps Pro live while
// Razorpay smart-retries run, so a single failed charge doesn't instantly revoke.
export const GRACE_MS = 3 * 24 * 60 * 60 * 1000 // 3 days

// ── Entitlement (what every protected action reads) ───────────────
export interface Entitlement {
  plan: BillingPlan
  status: SubscriptionStatus
  active: boolean                        // are Pro features unlocked right now?
  features: PlanFeatures
  limits: { maxDomains: number }
  currentEnd: number | null
  inGrace: boolean                       // granted via the post-currentEnd grace window
}

export function freeEntitlement(status: SubscriptionStatus = 'none'): Entitlement {
  const p = PLANS.free
  return { plan: 'free', status, active: false, features: { ...p.features }, limits: { maxDomains: p.maxDomains }, currentEnd: null, inGrace: false }
}

// A paid tier (pro OR business) grants that plan's features/limits. Generalized
// from the original pro-only helper so Business reuses the exact same lifecycle.
function paidEntitlement(plan: 'pro' | 'business', status: SubscriptionStatus, currentEnd: number, inGrace: boolean): Entitlement {
  const p = PLANS[plan]
  return { plan, status, active: true, features: { ...p.features }, limits: { maxDomains: p.maxDomains }, currentEnd, inGrace }
}

/**
 * PURE entitlement resolver — the single source of truth for Free vs a paid tier
 * (Pro / Business). Fail-closed: anything missing/malformed/unrecognized → Free.
 *
 *  - active / past_due : paid through currentEnd, then through currentEnd+GRACE.
 *  - cancelled / halted: paid only for the remainder of the paid period (no extra
 *                        grace) — access ends exactly at currentEnd.
 *  - created / expired / none / free: Free.
 *
 * The tier (pro vs business) comes from sub.plan, which the webhook sets from the
 * Razorpay plan id (see plans.planTierForRazorpayPlanId).
 */
export function deriveEntitlement(sub: Subscription | null | undefined, now: number): Entitlement {
  const plan = sub?.plan
  if (!sub || (plan !== 'pro' && plan !== 'business')) return freeEntitlement(sub?.status ?? 'none')
  // Release 1: a stored subscription that is HELD (PAY-1) or whose first payment is still awaiting
  // verification grants nothing — whatever its status or period (same rule as the PR #136 release).
  if (billingHoldFor(sub, sub.razorpaySubscriptionId)) return freeEntitlement(sub.status)

  const end = sub.currentEnd
  if (typeof end !== 'number') return freeEntitlement(sub.status) // fail-closed: no period boundary

  const s = sub.status
  if (s === 'active' || s === 'past_due') {
    if (now <= end) return paidEntitlement(plan, s, end, false)
    if (now <= end + GRACE_MS) return paidEntitlement(plan, s, end, true)
    return freeEntitlement(s)
  }
  if (s === 'cancelled' || s === 'halted') {
    if (now < end) return paidEntitlement(plan, s, end, false) // ride out the paid period only
    return freeEntitlement(s)
  }
  return freeEntitlement(s) // created / expired / none
}

/**
 * PURE: the last instant `sub` can grant paid access under deriveEntitlement (-Infinity = never):
 * active / past_due → currentEnd + GRACE_MS, cancelled / halted → currentEnd. Lets a caller check that
 * a change never extends paid access (contradictory plan evidence may only reduce it).
 */
export function paidAccessUntil(sub: Subscription | null | undefined): number {
  if (!sub || (sub.plan !== 'pro' && sub.plan !== 'business')) return -Infinity
  if (billingHoldFor(sub, sub.razorpaySubscriptionId)) return -Infinity
  const end = sub.currentEnd
  if (typeof end !== 'number') return -Infinity
  if (sub.status === 'active' || sub.status === 'past_due') return end + GRACE_MS
  if (sub.status === 'cancelled' || sub.status === 'halted') return end
  return -Infinity
}
