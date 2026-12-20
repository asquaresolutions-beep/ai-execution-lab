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
/**
 * The append-only audit log of lib/ai/audit.ts (same collection, same entry shape — no new
 * field). Billing writes ONE entry per subscription adoption under a deterministic id, inside
 * the adoption's own atomic commit (CodeRabbit R4-2): durable with it, never duplicated.
 */
export const AUDIT_LOG = 'audit_log'
/** Deterministic id of the audit entry of `uid` adopting subscription `subscriptionId`. */
export function adoptionAuditId(uid: string, subscriptionId: string): string {
  return `billing-adopt:${uid}:${subscriptionId}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
}
/**
 * CodeRabbit PR136 (architecture, minor): deterministic audit-entry id of ONE reconcile heal — the
 * account plus the version of the record the heal replaced. A conflict retry of the same heal reuses
 * it (no duplicate); a later heal of the same account replaces a newer version (its own entry).
 */
export function healAuditId(uid: string, fromVersion: string): string {
  return `billing-heal:${uid}:${fromVersion}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
}

// ── Enumerated string unions (no TS `enum` — keeps type-stripping simple) ──
export type BillingPlan = 'free' | 'pro' | 'business'
export type BillingInterval = 'monthly' | 'yearly'
// Mirrors the Razorpay subscription lifecycle we care about, plus 'none'.
export type SubscriptionStatus =
  | 'none' | 'created' | 'active' | 'past_due' | 'halted' | 'cancelled' | 'expired'

// Server-side identity of a CONFIGURED Razorpay plan id (tier + billing interval).
// Produced only by plans.planIdentityForRazorpayPlanId (env-matched); an unknown,
// legacy or unconfigured plan id has NO identity (null) and must never grant a tier.
export interface PlanIdentity {
  tier: Exclude<BillingPlan, 'free'>
  interval: BillingInterval
}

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
  // ── billing-safety CR-3 (optional; absent on older records) ──
  /** Last ledger event committed atomically with this record (concurrency stamp; informational). */
  lastLedgerEventId?: string | null
  // ── billing-safety CR-2 (optional; absent on older records) ──
  /** The ONE subscription this account may switch to (set by /billing/reactivate). */
  replacementIntent?: ReplacementIntent | null
  /** Subscriptions this record has moved away from — their events can never take over again. */
  supersededSubscriptions?: SupersededSubscription[]
  // ── PAY-1 (optional; absent on older records) ──
  /**
   * A payment of `subscriptionId` contradicted its plan's catalog price or currency. While it
   * names the stored subscription, deriveEntitlement grants NO paid tier, whatever any later
   * event or reconcile snapshot sets. Cleared only by a reviewed manual correction.
   */
  paymentHold?: PaymentNote | null
  /** PAY-1: the last payment refused for a price / currency mismatch (review trail; grants nothing by itself). */
  lastPaymentReview?: PaymentNote | null
  // ── First-payment evidence (optional; absent on older records) ──
  /**
   * The provider-verified FIRST payment of `subscriptionId` (lib/billing/first-payment.ts):
   * a paid invoice of that subscription and its captured payment, at the plan's exact price,
   * in INR. Recorded when the first paid entitlement is granted; a first paid entitlement is
   * never granted without it.
   */
  firstPaymentVerified?: FirstPaymentEvidence | null
  /**
   * A first payment of `subscriptionId` that could not be verified yet (invoice / payment not
   * available, lookup failed). While it names the stored subscription, deriveEntitlement grants
   * NO paid tier. Retried a bounded number of times (FIRST_PAYMENT_MAX_ATTEMPTS / window).
   */
  firstPaymentPending?: FirstPaymentPending | null
}

/** PAY-1: facts of a refused payment (ids, amount in paise, currency, event time). */
export interface PaymentNote { subscriptionId: string; eventId: string; amount: number | null; currency: string | null; at: number }

/** Provider-verified first payment (ids from Razorpay; amount in paise). */
export interface FirstPaymentEvidence {
  subscriptionId: string
  invoiceId: string
  paymentId: string
  amount: number
  currency: 'INR'
  planId: string
  verifiedAt: number
}

/** A first payment awaiting verification (no paid tier meanwhile). */
export interface FirstPaymentPending {
  subscriptionId: string
  /** Why it is not verified yet (e.g. invoice_missing, payment_not_captured, lookup_failed). */
  reason: string
  /** Provider verification attempts made so far (bounded). */
  attempts: number
  firstAt: number
  lastAt: number
}

/**
 * Explicit, durable intent to replace the stored subscription (CR-2). Created BEFORE the
 * Razorpay subscription is created; its `operationId` is stamped into the new
 * subscription's Razorpay `notes.op`, so a webhook can be correlated even before the new
 * subscription id is saved here, and a lost create response can be recovered by listing.
 * Timestamps are server ms and are used ONLY for TTLs — never to order events.
 */
export interface ReplacementIntent {
  operationId: string
  state: 'creating' | 'awaiting_payment'
  razorpaySubscriptionId: string | null
  shortUrl: string | null
  razorpayPlanId: string
  tier: Exclude<BillingPlan, 'free'>
  interval: BillingInterval
  replacesSubscriptionId: string | null
  createdAt: number
  updatedAt: number
}

/**
 * 'retire_pending' (CodeRabbit 8cd2e60 I4): an UNPAID checkout this account moved away from
 * whose cancellation at Razorpay is not yet confirmed. It blocks new checkouts, is retried by
 * the reconcile cron, is never dropped by the cap, and becomes 'unpaid_checkout' once
 * Razorpay confirms it ended unpaid.
 */
export type SupersededKind = 'unpaid_checkout' | 'ended' | 'replaced' | 'abandoned_replacement' | 'retire_pending'
export interface SupersededSubscription {
  razorpaySubscriptionId: string
  kind: SupersededKind
  at: number
}
// Lifecycle limits (SUPERSEDED_CAP, REPLACEMENT_*_MS) live in lib/billing/webhook.ts,
// which must stay free of value imports.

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
  // ── billing-safety CR-3 (optional; absent on older rows) ──
  /** 'received' (durable receipt, not yet applied) · 'processed' · 'deferred' (kept for later correlation). */
  status?: 'received' | 'processed' | 'deferred'
  /** The normalized event, kept so a received/deferred event can be re-processed later. */
  normalized?: Record<string, unknown> | null
  attempts?: number
  processedAt?: number | null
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
 * The tier (pro vs business) comes from sub.plan: set server-side at /subscribe or
 * /upgrade, preserved while the Razorpay plan id is unchanged, and otherwise
 * re-derived ONLY from a configured plan id (plans.planIdentityForRazorpayPlanId).
 * An unknown plan id yields plan 'free' → no entitlement (fail-safe).
 */
export function deriveEntitlement(sub: Subscription | null | undefined, now: number): Entitlement {
  const plan = sub?.plan
  if (!sub || (plan !== 'pro' && plan !== 'business')) return freeEntitlement(sub?.status ?? 'none')
  // PAY-1: a payment of the stored subscription contradicted its price → no paid tier.
  if (sub.paymentHold && sub.paymentHold.subscriptionId === sub.razorpaySubscriptionId) return freeEntitlement(sub.status)
  // First-payment evidence: a first payment of the stored subscription still awaiting
  // verification grants nothing (defence in depth: such a record is also kept unpaid).
  if (sub.firstPaymentPending && sub.firstPaymentPending.subscriptionId === sub.razorpaySubscriptionId) return freeEntitlement(sub.status)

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
