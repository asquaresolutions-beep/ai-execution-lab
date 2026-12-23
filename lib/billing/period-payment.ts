// ─────────────────────────────────────────────────────────────────
// lib/billing/period-payment.ts  (TrustSeal billing — renewal + upgrade payment verification, 2026-12-22)
// The SAME file ships on Release 1 and on the first-payment release (Phase 1). (2026-12-22: Release 1
// carries the B1 renewal-price fix ahead of Phase 1; the byte-parity check fails until it is ported.)
//
// A paid period is only EXTENDED, and a tier only RAISED, on PROVIDER-VERIFIED payment evidence for
// exactly that period. A webhook payload or a subscription snapshot is never proof of payment: its
// plan id, status, amount and period only say what Razorpay claims. Before such a claim is applied to
// an already-paid record, Razorpay is asked (read-only) for:
//   1. the subscription itself — same id, this account (notes.uid), the claimed plan id;
//   2. its invoices — the one for EXACTLY the claimed billing period, naming this subscription,
//      paid, in INR, at exactly the expected price (below);
//   3. that invoice's payment — linked both ways, captured, INR, the same amount, refund state
//      known and zero.
// An upgrade (Pro → Business) additionally needs a recorded upgrade intent for this subscription and
// account, the configured Business plan id, and a period that starts at (never before) the next
// billing-cycle boundary: the paid Pro period is never shortened or replaced.
//
// Fail-closed and never punitive: when the evidence is not (yet) available or contradicts the claim,
// the record KEEPS what it already earned (tier, plan id, paid period, scheduled cancel; a status is
// never raised), gains no extension, and carries a durable operator-visible marker (periodPending).
// An existing paid period is never shortened or revoked here.
//
// Expected price (2026-12-22, grandfathered renewals):
//   - a RENEWAL on the plan the record already holds ('contract'): the price of that plan as Razorpay
//     itself defines it (its plan entity: amount, INR, interval) — current or grandfathered. When the
//     plan entity cannot be read, only an amount Razorpay already verified for this subscription and
//     plan id ('recorded'; never an amount that was itself priced by the catalog). Nothing else —
//     never the catalog price, a webhook amount or a guess: otherwise the claim stays unverified,
//     PENDING and retryable (Release 1, 2026-12-22 B1: a failed plan lookup never becomes a permanent
//     price mismatch, and the catalog is never recorded as a verified contract price). An amount
//     differing from a recorded one while the plan entity is unreadable is also only pending
//     (contract_price_unconfirmed): a price mismatch is final only against the plan entity.
//   - an UPGRADE, or a renewal on a DIFFERENT configured plan id ('catalog'): exactly the current
//     catalog price, and the plan entity must be read and agree (Release 1 B1: with the plan entity
//     unreadable the claim stays pending — the catalog alone never grants or raises). A different,
//     unconfigured plan id is never accepted, so a new plan cannot borrow the grandfathered path.
// A plan / interval / period change WITHOUT a new paid period (subscription.updated / .cancelled, a
// snapshot) never applies to an earned record either: periodChangeHold keeps the earned plan,
// interval and period and records a 'change' marker for review.
//
// Invoice listing (collectInvoicePages): bounded count/skip pages; a repeated invoice id (the
// listing moved while paging) or a full last page is 'incomplete', a failed page is null — never a
// partial list read as complete.
//
// Retry recovery (Release 1 Stage 1, 2026-12-22): a claim gets PERIOD_MAX_ATTEMPTS provider checks;
// once they are spent it is rechecked automatically every PERIOD_RECHECK_INTERVAL_MS (the same gate, the
// same verifier), and an operator may request an audited recheck (lib/billing/reconcile.ts
// recheckPeriodPayment: gatePeriodPayment with force). Attempts keep counting (history is never reset);
// a recheck that does not verify grants, extends and records nothing; a mismatch stays final.
// Stored plan facts (Stage 1, lib/billing/plan-facts.ts): while the plan entity cannot be read, the
// immutable record of an earlier successful plan read prices the claim ('plan_record'); it never
// verifies on its own (subscription, invoice and payment are still required) and a disagreement with
// it is never a final mismatch (pending until the plan entity itself is read).
//
// PURE except gatePeriodPayment / collectInvoicePages (the injected, read-only provider ports).
// ─────────────────────────────────────────────────────────────────
import type { Subscription, SubscriptionStatus, BillingInterval, BillingPlan, PeriodEvidence, PeriodPending, UpgradeIntent } from './model.ts'
import { PLAN_OPTIONS, planOption } from './plans.ts'
import type { PeriodVerifyContext } from './plan-facts.ts'

/** Clock skew accepted between the event / snapshot, the invoice's billing period and the record. */
export const PERIOD_TOLERANCE_MS = 5 * 60 * 1000
/** Longest billing period accepted per interval (a claim outside this is not a valid service period). */
export const MAX_PERIOD_MS: Record<BillingInterval, number> = { monthly: 32 * 24 * 60 * 60 * 1000, yearly: 367 * 24 * 60 * 60 * 1000 }
/** Provider checks per claimed period before it is left for manual review (no further calls). */
export const PERIOD_MAX_ATTEMPTS = 24
/** Release 1 Stage 1: after the budget is spent, one automatic recheck per claim every 7 days. */
export const PERIOD_RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

export type PaidTier = Exclude<BillingPlan, 'free'>

// ── Provider facts (lib/billing/razorpay.ts produces them; structural, release-independent) ──
export interface PeriodInvoice {
  id: string
  status: string | null
  subscriptionId: string | null
  paymentId: string | null
  amountPaid: number | null
  currency: string | null
  /** Razorpay invoice billing_start / billing_end (ms) — the service period the invoice charges. */
  billingStart?: number | null
  billingEnd?: number | null
}
export interface PeriodPaymentFacts {
  id: string
  entity: string | null
  status: string | null
  captured: boolean | null
  invoiceId: string | null
  amount: number | null
  currency: string | null
  amountRefunded: number | null
}
export type PeriodPaymentLookup = PeriodPaymentFacts | 'not_found' | 'error'
/** Razorpay plan entity facts (GET /v1/plans/:id): period + interval count, item amount + currency. */
export interface PeriodPlanFacts { id: string; amount: number | null; currency: string | null; period: string | null; intervalCount: number | null }
export type PeriodPlanLookup = PeriodPlanFacts | 'not_found' | 'error' | null
export interface PeriodSnapshot { subscriptionId: string; uid: string | null; planId: string | null }

export interface PeriodQuery {
  kind: 'renewal' | 'upgrade'
  subscriptionId: string
  uid: string
  /** The plan id the claimed period is charged on (renewal: the record's; upgrade: the intent's Business id). */
  razorpayPlanId: string
  tier: PaidTier
  interval: BillingInterval
  /**
   * 'contract': a renewal on the record's own plan — priced by that plan (Razorpay plan entity).
   * 'catalog': an upgrade or a renewal on another configured plan id — exactly the catalog price.
   */
  pricing: 'contract' | 'catalog'
  /** Current catalog price (paise) of tier + interval when the plan id is configured for it; else null. */
  catalogAmountPaise: number | null
  /** An amount Razorpay already verified for this subscription + plan id (record evidence); else null. */
  recordedAmountPaise: number | null
  /**
   * The amount required when the plan entity cannot be read (catalog: the catalog price; contract:
   * the recorded amount, else the catalog price of a configured plan id). null = no authoritative
   * price without the plan entity (the claim then stays unverified). Release 1 (2026-12-22 B1): for
   * 'contract' only an equal recordedAmountPaise prices the claim; a catalog value here is a hint
   * that never verifies a contract (expectedPeriodAmount).
   */
  expectedAmountPaise: number | null
  periodStart: number
  periodEnd: number
  /** Webhook references (never trusted alone: they must match the provider's listing). */
  invoiceId?: string | null
  paymentId?: string | null
  /** Server-ms deadline for the provider calls (reconcile run budget). */
  deadlineAt?: number
}

export type PeriodCheck =
  | { status: 'verified'; evidence: PeriodEvidence }
  | { status: 'mismatch'; reason: string }
  | { status: 'unavailable'; reason: string }

/**
 * Port: verify a claimed period's payment with the provider (read-only). A throw = unavailable.
 * `ctx` (Release 1 Stage 1) carries the plan-facts record port; a verifier may ignore it.
 */
export type PeriodVerifier = (q: PeriodQuery, ctx?: PeriodVerifyContext) => Promise<PeriodCheck>

const isPaidTier = (p: unknown): p is PaidTier => p === 'pro' || p === 'business'
const near = (a: number | null | undefined, b: number) => typeof a === 'number' && Math.abs(a - b) <= PERIOD_TOLERANCE_MS
const VOID_INVOICE = new Set(['cancelled', 'expired', 'deleted'])
const DEAD_PAYMENT = new Set(['failed', 'refunded'])

/** PURE: the tier + interval a plan id is CONFIGURED for (exact env match; null = unknown / contradictory). */
export function configuredPlanIdentity(
  planId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): { tier: PaidTier; interval: BillingInterval } | null {
  if (!planId) return null
  const hits = PLAN_OPTIONS.filter((p) => !!env[p.envVar] && env[p.envVar] === planId)
  if (hits.length !== 1) return null // unknown, or configured for two options (never guess)
  return { tier: hits[0].tier, interval: hits[0].interval }
}

/**
 * PURE: has `current` EARNED a paid period on subscription `S` — a paid tier with a period on that
 * subscription, past 'created', not held (PAY-1) and not awaiting first-payment verification? Only
 * such a record has a period to extend; a first paid grant is the first-payment gate's / pause's job.
 */
export function earnedPeriodOn(current: Subscription | null | undefined, S: string | null | undefined): boolean {
  return !!current && !!S && isPaidTier(current.plan) && current.razorpaySubscriptionId === S
    && current.status !== 'created' && current.status !== 'none' && typeof current.currentEnd === 'number'
    && current.paymentHold?.subscriptionId !== S && current.firstPaymentPending?.subscriptionId !== S
}

/** PURE: the recorded upgrade intent of `current` for subscription `S` and plan id `planId`, or null. */
export function upgradeIntentFor(current: Subscription | null | undefined, S: string, planId: string | null | undefined): UpgradeIntent | null {
  const i = current?.upgradeIntent
  if (!current || !i || !planId) return null
  if (i.subscriptionId !== S || current.razorpaySubscriptionId !== S) return null
  if (i.accountId !== current.accountId || i.toTier !== 'business' || i.toPlanId !== planId) return null
  return i
}

/**
 * PURE: does a period starting at `periodStart` begin at (never before) the next billing-cycle
 * boundary of `current` for its upgrade intent? The paid period stays as it is: the new tier starts
 * only after both the stored period and the intent's effective boundary.
 */
export function atUpgradeBoundary(current: Subscription, intent: UpgradeIntent, periodStart: number | null | undefined): boolean {
  if (typeof periodStart !== 'number' || typeof current.currentEnd !== 'number') return false
  return periodStart >= Math.max(current.currentEnd, intent.effectiveAt) - PERIOD_TOLERANCE_MS
}

/** Port: the configured identity of a plan id (Phase 1 passes its plan resolver; default: the env ids). */
export type PlanIdentify = (planId: string) => { tier: PaidTier; interval: BillingInterval } | null

export interface PeriodClaim {
  kind: 'renewal' | 'upgrade'
  subscriptionId: string
  /** null → the claim cannot be verified (no catalog price / plan identity / intent): fail closed. */
  query: PeriodQuery | null
  /** Why the claim cannot be verified (query null), or why it is invalid on its face. */
  invalid?: string
}

/**
 * PURE: does `next` (computed from `current` by the webhook / reconcile state machine) CLAIM a paid
 * extension or a higher tier of the subscription `current` already earned? Returns null when it
 * claims neither (a first grant, an adoption, a status-only or reducing change are other gates).
 */
export function periodClaim(
  current: Subscription | null | undefined,
  next: Subscription | null | undefined,
  ctx: { env?: Record<string, string | undefined>; identify?: PlanIdentify; refs?: { invoiceId?: string | null; paymentId?: string | null } } = {},
): PeriodClaim | null {
  const ident = (planId: string | null | undefined): { tier: PaidTier; interval: BillingInterval } | null => {
    if (!planId) return null
    const id = ctx.identify ? ctx.identify(planId) : configuredPlanIdentity(planId, ctx.env)
    return id && isPaidTier(id.tier) && (id.interval === 'monthly' || id.interval === 'yearly') ? id : null
  }
  if (!current || !next) return null
  const S = current.razorpaySubscriptionId
  if (!S || next.razorpaySubscriptionId !== S || !earnedPeriodOn(current, S)) return null
  if (!isPaidTier(next.plan)) return null
  const raise = current.plan === 'pro' && next.plan === 'business'
  const extendsPeriod = typeof next.currentEnd === 'number' && next.currentEnd > (current.currentEnd as number)
  if (!raise && !extendsPeriod) return null
  const kind = raise ? 'upgrade' : 'renewal'
  const fail = (invalid: string): PeriodClaim => ({ kind, subscriptionId: S, query: null, invalid })
  if (next.plan !== current.plan && !raise) return fail('tier_change_without_evidence')
  const start = next.currentStart, end = next.currentEnd
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return fail('period_invalid')
  // a claimed period is a NEW cycle: it starts after the stored period started (never a replay or a
  // backdate of a period already paid for). A renewal may restart the cycle before the stored end (a
  // halt / past-due recovery); its invoice must still cover exactly that period. An upgrade must also
  // start at the cycle boundary (below).
  if (typeof current.currentStart === 'number' && start <= current.currentStart + PERIOD_TOLERANCE_MS) return fail('period_overlaps_paid_period')
  const planId = next.razorpayPlanId
  let tier: PaidTier, interval: BillingInterval
  if (raise) {
    const intent = upgradeIntentFor(current, S, planId)
    if (!intent) return fail('upgrade_without_intent')
    if (!atUpgradeBoundary(current, intent, start)) return fail('upgrade_before_cycle_boundary')
    tier = 'business'; interval = intent.toInterval
    const id = ident(planId)
    if (!planId || !id || id.tier !== tier || id.interval !== interval) return fail('plan_not_configured')
  } else {
    tier = next.plan
    const id = ident(planId)
    if (id) {
      if (id.tier !== tier) return fail('plan_tier_mismatch')
      // a renewal keeps the earned interval: an interval change (another plan of the tier) is a plan
      // change without recorded evidence, never inferred from a plan id (same on both releases)
      if (current.interval != null && id.interval !== current.interval) return fail('interval_mismatch')
      interval = id.interval
    } else {
      // an unconfigured plan id renews only as the SAME plan the record already holds (a grandfathered
      // contract): never a new or different plan, and on the earned interval
      if (!planId || planId !== current.razorpayPlanId) return fail('plan_not_configured')
      if (current.interval !== 'monthly' && current.interval !== 'yearly') return fail('interval_unknown')
      interval = current.interval
    }
  }
  if (!planId) return fail('plan_not_configured')
  if (next.interval != null && next.interval !== interval) return fail('interval_mismatch')
  if (end - start > MAX_PERIOD_MS[interval] + PERIOD_TOLERANCE_MS) return fail('period_too_long')
  const configured = ident(planId)
  const catalog = configured && configured.tier === tier && configured.interval === interval ? planOption(interval, tier)?.amountPaise ?? null : null
  const contract = !raise && planId === current.razorpayPlanId
  const recorded = contract ? recordedAmountFor(current, S, planId) : null
  if (!contract && catalog == null) return fail('no_catalog_price')
  return {
    kind, subscriptionId: S,
    query: {
      kind, subscriptionId: S, uid: current.accountId, razorpayPlanId: planId, tier, interval,
      pricing: contract ? 'contract' : 'catalog', catalogAmountPaise: catalog, recordedAmountPaise: recorded,
      expectedAmountPaise: contract ? recorded ?? catalog : catalog,
      periodStart: start, periodEnd: end, invoiceId: ctx.refs?.invoiceId ?? null, paymentId: ctx.refs?.paymentId ?? null,
    },
  }
}

/**
 * PURE: an amount Razorpay already VERIFIED for subscription S on plan id `planId` (this module's
 * last verified period, or the first-payment release's verified first payment) — recorded evidence,
 * never a webhook / snapshot field. null when there is none. A verified period whose price came from
 * the catalog (priceSource 'catalog') is not a contract amount and is never used (Release 1 B1).
 */
export function recordedAmountFor(current: Subscription, S: string, planId: string): number | null {
  for (const e of [current.lastPeriodVerified, current.firstPaymentVerified]) {
    if (e && 'priceSource' in e && e.priceSource === 'catalog') continue
    if (e && e.subscriptionId === S && e.planId === planId && e.currency === 'INR' && typeof e.amount === 'number' && Number.isInteger(e.amount) && e.amount > 0) return e.amount
  }
  return null
}

/** PURE: the billing interval a Razorpay plan entity charges (null = anything else). */
export function planEntityInterval(p: PeriodPlanFacts): BillingInterval | null {
  if (p.period === 'monthly' && p.intervalCount === 1) return 'monthly'
  if ((p.period === 'yearly' && p.intervalCount === 1) || (p.period === 'monthly' && p.intervalCount === 12)) return 'yearly'
  return null
}

/**
 * PURE: the amount the claimed period must have been charged, and its source (see the header). The
 * plan entity is the contract when readable; otherwise only a recorded amount (contract), never the catalog.
 */
export function expectedPeriodAmount(q: PeriodQuery, plan: PeriodPlanLookup | undefined, planSource: 'live' | 'record' = 'live'): { amount: number; source: PriceSource } | PeriodCheck {
  if (plan && typeof plan === 'object' && planSource === 'record') {
    // Stage 1: stored facts of an earlier successful read of THIS plan id. They price the claim like
    // the plan entity, but a disagreement is never final (the live plan entity decides): pending.
    const r = expectedPeriodAmount(q, plan, 'live')
    if ('status' in r) return r.status === 'mismatch' ? { status: 'unavailable', reason: `plan_record_${r.reason}` } : r
    return { amount: r.amount, source: 'plan_record' }
  }
  if (plan && typeof plan === 'object') {
    if (plan.id !== q.razorpayPlanId) return { status: 'mismatch', reason: 'plan_entity' }
    if (plan.currency == null) return { status: 'unavailable', reason: 'plan_currency_missing' }
    if (plan.currency !== 'INR') return { status: 'mismatch', reason: 'plan_currency' }
    const iv = planEntityInterval(plan)
    if (!iv) return { status: 'unavailable', reason: 'plan_interval_unknown' }
    if (iv !== q.interval) return { status: 'mismatch', reason: 'plan_interval' }
    if (typeof plan.amount !== 'number' || !Number.isInteger(plan.amount) || plan.amount <= 0) return { status: 'unavailable', reason: 'plan_amount_missing' }
    if (q.pricing === 'catalog' && plan.amount !== q.catalogAmountPaise) return { status: 'mismatch', reason: 'plan_price_not_catalog' }
    return { amount: plan.amount, source: 'plan' }
  }
  // no plan entity (lookup failed / timed out / not found / malformed). A contract is priced ONLY by
  // an amount Razorpay already verified for it; the catalog price never stands in for it (B1): the
  // claim stays pending and is retried, never verified or mismatched on a catalog guess.
  if (q.pricing === 'contract') {
    const r = q.recordedAmountPaise
    if (typeof r === 'number' && Number.isInteger(r) && r > 0 && q.expectedAmountPaise === r) return { amount: r, source: 'recorded' }
    return { status: 'unavailable', reason: 'contract_price_unavailable' }
  }
  // an upgrade / another configured plan id: its price is the catalog AND the plan entity must agree;
  // the catalog alone never grants or raises access (B1) — pending until the plan entity is readable
  return { status: 'unavailable', reason: 'plan_price_unavailable' }
}

/**
 * PURE: the outcome of a paid amount that differs from the expected one. Against the plan entity this
 * is a real contradiction (mismatch); against a recorded amount while the plan entity could not be
 * read it is not yet decidable (pending, retried — B1).
 */
type PriceSource = 'plan' | 'recorded' | 'plan_record'
function amountDiffers(source: PriceSource): PeriodCheck {
  return source !== 'plan' ? { status: 'unavailable', reason: 'contract_price_unconfirmed' } : { status: 'mismatch', reason: 'amount' }
}

/** Invoice listing bounds (Razorpay list APIs: count ≤ 100, skip). */
export const INVOICE_PAGE_SIZE = 100
export const INVOICE_MAX_PAGES = 5

/**
 * ASYNC: read a subscription's invoices page by page (skip = page × size) through the injected,
 * read-only `fetchPage` (null = that page could not be read: error, timeout, malformed). At most
 * INVOICE_MAX_PAGES requests. Returns every invoice once the provider returns a short page; null
 * when any page fails (never a partial list); 'incomplete' when the cap is reached on a full page, or
 * when an invoice id repeats (the listing moved while paging: an invoice may have been missed).
 */
export async function collectInvoicePages<T extends { id: string }>(
  fetchPage: (skip: number, count: number) => Promise<T[] | null>,
  opts: { pageSize?: number; maxPages?: number } = {},
): Promise<T[] | null | 'incomplete'> {
  const size = opts.pageSize ?? INVOICE_PAGE_SIZE, max = opts.maxPages ?? INVOICE_MAX_PAGES
  const seen = new Set<string>()
  const out: T[] = []
  for (let page = 0; page < max; page++) {
    const items = await fetchPage(page * size, size)
    if (!Array.isArray(items) || items.length > size) return null
    for (const it of items) {
      if (!it || typeof it.id !== 'string' || !it.id) return null
      if (seen.has(it.id)) return 'incomplete'
      seen.add(it.id); out.push(it)
    }
    if (items.length < size) return out
  }
  return 'incomplete'
}

/** PURE: the invoice of EXACTLY the claimed period (webhook references must be consistent with it). */
function selectPeriodInvoice(q: PeriodQuery, invoices: PeriodInvoice[]): { invoice: PeriodInvoice } | PeriodCheck {
  const own = invoices.filter((i) => i.subscriptionId === q.subscriptionId)
  if (q.invoiceId && !own.some((i) => i.id === q.invoiceId)) return { status: 'unavailable', reason: 'invoice_not_found' }
  if (q.paymentId && !own.some((i) => i.paymentId === q.paymentId)) return { status: 'unavailable', reason: 'payment_not_linked_to_subscription' }
  const forPeriod = own.filter((i) => near(i.billingStart, q.periodStart) && near(i.billingEnd, q.periodEnd))
  if (q.invoiceId) {
    const ref = own.find((i) => i.id === q.invoiceId) as PeriodInvoice
    if (ref.billingStart == null || ref.billingEnd == null) return { status: 'unavailable', reason: 'invoice_period_missing' }
    if (!forPeriod.includes(ref)) return { status: 'mismatch', reason: 'invoice_period' }
    return { invoice: ref }
  }
  if (forPeriod.length === 0) {
    return own.some((i) => i.billingStart == null || i.billingEnd == null) ? { status: 'unavailable', reason: 'invoice_period_missing' } : { status: 'unavailable', reason: 'invoice_missing_for_period' }
  }
  const paid = forPeriod.filter((i) => i.status === 'paid')
  if (paid.length > 1) return { status: 'unavailable', reason: 'invoice_period_ambiguous' }
  if (paid.length === 1) return { invoice: paid[0] }
  return { invoice: forPeriod[0] }
}

/** PURE: the payment id to fetch for a query (the period invoice's own payment), or null. */
export function selectPeriodPaymentId(q: PeriodQuery, invoices: PeriodInvoice[] | null | 'incomplete'): string | null {
  if (!Array.isArray(invoices)) return null
  const sel = selectPeriodInvoice(q, invoices)
  return 'invoice' in sel ? sel.invoice.paymentId : null
}

/** PURE: decide a claimed period's payment from provider facts. */
export function evaluatePeriodPayment(
  q: PeriodQuery,
  snap: PeriodSnapshot | null,
  invoices: PeriodInvoice[] | null | 'incomplete',
  payment: PeriodPaymentLookup | null,
  now: number,
  plan?: PeriodPlanLookup,
  planCtx: { source?: 'live' | 'record'; conflict?: boolean } = {},
): PeriodCheck {
  if (!snap) return { status: 'unavailable', reason: 'subscription_unreadable' }
  if (snap.subscriptionId !== q.subscriptionId) return { status: 'mismatch', reason: 'subscription_id' }
  if (snap.uid == null) return { status: 'unavailable', reason: 'account_unconfirmed' }
  if (snap.uid !== q.uid) return { status: 'mismatch', reason: 'account' }
  // (PR #138 N10) a field the provider did not return is incomplete evidence — retried (pending), never
  // a permanent mismatch and never a grant; only a value that is PRESENT and wrong is a contradiction
  if (snap.planId == null || snap.planId === '') return { status: 'unavailable', reason: 'subscription_plan_missing' }
  if (snap.planId !== q.razorpayPlanId) return { status: 'mismatch', reason: 'plan' }
  // Stage 1: conflicting stored facts for this plan id are an owner review condition — nothing is
  // verified on this plan until it is resolved (pending, retried; never a mismatch, never a grant)
  if (planCtx.conflict) return { status: 'unavailable', reason: 'plan_facts_conflict' }
  const price = expectedPeriodAmount(q, plan, planCtx.source ?? 'live')
  if ('status' in price) return price
  const expected = price.amount
  if (invoices === null) return { status: 'unavailable', reason: 'invoice_lookup_failed' }
  if (invoices === 'incomplete') return { status: 'unavailable', reason: 'invoice_list_incomplete' }
  if (invoices.some((i) => i.subscriptionId != null && i.subscriptionId !== q.subscriptionId)) return { status: 'mismatch', reason: 'invoice_subscription' }
  const sel = selectPeriodInvoice(q, invoices)
  if ('status' in sel) return sel
  const inv = sel.invoice
  if (inv.subscriptionId !== q.subscriptionId) return { status: 'unavailable', reason: 'invoice_subscription_unconfirmed' }
  if (inv.status !== 'paid') return inv.status && VOID_INVOICE.has(inv.status) ? { status: 'mismatch', reason: 'invoice_void' } : { status: 'unavailable', reason: 'invoice_not_paid' }
  if (inv.currency == null) return { status: 'unavailable', reason: 'invoice_currency_missing' }
  if (inv.currency !== 'INR') return { status: 'mismatch', reason: 'currency' }
  if (typeof inv.amountPaid !== 'number') return { status: 'unavailable', reason: 'invoice_amount_missing' }
  if (inv.amountPaid !== expected) return amountDiffers(price.source)
  if (!inv.paymentId) return { status: 'unavailable', reason: 'invoice_without_payment' }
  if (payment === null || payment === 'not_found') return { status: 'unavailable', reason: 'payment_not_found' }
  if (payment === 'error') return { status: 'unavailable', reason: 'payment_lookup_failed' }
  if (payment.entity != null && payment.entity !== 'payment') return { status: 'mismatch', reason: 'payment_entity' }
  if (payment.id == null || payment.id === '') return { status: 'unavailable', reason: 'payment_id_missing' }
  if (payment.invoiceId == null || payment.invoiceId === '') return { status: 'unavailable', reason: 'payment_invoice_missing' }
  if (payment.id !== inv.paymentId || payment.invoiceId !== inv.id) return { status: 'mismatch', reason: 'payment_invoice_link' }
  if (payment.status && DEAD_PAYMENT.has(payment.status)) return { status: 'mismatch', reason: 'payment_failed_or_refunded' }
  if (payment.status !== 'captured' || payment.captured === false) return { status: 'unavailable', reason: 'payment_not_captured' }
  if (typeof payment.amountRefunded !== 'number' || !Number.isFinite(payment.amountRefunded) || payment.amountRefunded < 0) return { status: 'unavailable', reason: 'payment_refund_state_unknown' }
  if (payment.amountRefunded > 0) return { status: 'mismatch', reason: 'payment_refunded' }
  if (payment.currency == null || payment.currency === '') return { status: 'unavailable', reason: 'payment_currency_missing' }
  if (payment.currency !== 'INR') return { status: 'mismatch', reason: 'currency' }
  if (typeof payment.amount !== 'number' || !Number.isFinite(payment.amount)) return { status: 'unavailable', reason: 'payment_amount_missing' }
  if (payment.amount !== expected) return amountDiffers(price.source)
  return {
    status: 'verified',
    evidence: {
      kind: q.kind, subscriptionId: q.subscriptionId, invoiceId: inv.id, paymentId: payment.id, amount: payment.amount, currency: 'INR',
      planId: q.razorpayPlanId, tier: q.tier, interval: q.interval, periodStart: q.periodStart, periodEnd: q.periodEnd, verifiedAt: now, priceSource: price.source,
    },
  }
}

/**
 * Access a status grants, period / tier / holds being equal (deriveEntitlement order). 'active' ranks
 * above 'past_due': a recovery to active is itself a payment claim, so an unverified one keeps past_due
 * (the operator-visible failed-payment state; access within the earned period is the same).
 */
function accessRank(status: SubscriptionStatus): number {
  return status === 'active' ? 3 : status === 'past_due' ? 2 : status === 'cancelled' || status === 'halted' ? 1 : 0
}

/**
 * PURE: `next` without the claimed extension / raise — what `current` already earned is kept (tier,
 * interval, plan id, paid period; a scheduled cancel is never undone; a status is never raised). Other
 * changes of `next` that do not extend access (a scheduled cancel, a move to a lower state) apply.
 */
export function keepEarnedPeriod(current: Subscription, next: Subscription): Subscription {
  return {
    ...next,
    plan: current.plan, interval: current.interval, razorpayPlanId: current.razorpayPlanId,
    currentStart: current.currentStart, currentEnd: current.currentEnd,
    cancelAtCycleEnd: current.cancelAtCycleEnd || next.cancelAtCycleEnd,
    status: accessRank(next.status) > accessRank(current.status) ? current.status : next.status,
  }
}

export type PeriodOutcome = 'not_needed' | 'verified' | 'pending' | 'mismatch' | 'exhausted'
export interface PeriodGateResult {
  next: Subscription
  outcome: PeriodOutcome
  kind?: 'renewal' | 'upgrade' | 'change'
  reason?: string
}

/** PURE: does verified evidence carry an amount the query accepts (see expectedPeriodAmount)? */
function priceMatches(q: PeriodQuery, e: PeriodEvidence): boolean {
  if (typeof e.amount !== 'number' || !Number.isInteger(e.amount) || e.amount <= 0) return false
  if (q.pricing === 'catalog' && e.amount !== q.catalogAmountPaise) return false
  if (e.priceSource === 'plan' || e.priceSource === 'plan_record') return true // the plan's own price (catalog-checked above when required)
  return q.expectedAmountPaise != null && e.amount === q.expectedAmountPaise
}

/** PURE: is `p` the marker of exactly this claim (subscription, kind and claimed period end)? */
function sameClaim(p: PeriodPending | null | undefined, c: PeriodClaim, end: number | null): boolean {
  return !!p && p.subscriptionId === c.subscriptionId && p.kind === c.kind && p.periodEnd === end
}

/**
 * PURE: apply a provider check to a claim.
 *  - verified for exactly this claim → `next` + the evidence (an upgrade also clears its intent and
 *    resolves an open plan conflict of the subscription); a marker of this claim is cleared;
 *  - otherwise → keepEarnedPeriod(current, next) + a durable periodPending marker (state 'mismatch'
 *    for a contradiction, else 'pending'; `attempted` = a provider check was made → counted).
 */
export function applyPeriodCheck(
  current: Subscription,
  next: Subscription,
  claim: PeriodClaim,
  check: PeriodCheck | null,
  ctx: { now: number; eventId?: string | null; attempted: boolean; exhausted?: boolean; source?: 'webhook' | 'reconcile'; operator?: boolean },
): PeriodGateResult {
  const q = claim.query
  // B1 (Release 1): nothing is verified on a catalog price alone — such evidence is not recorded and
  // the claim stays pending (retried), never a permanent mismatch
  if (check?.status === 'verified' && q && check.evidence?.priceSource === 'catalog') check = { status: 'unavailable', reason: q.pricing === 'contract' ? 'contract_price_unavailable' : 'plan_price_unavailable' }
  if (check?.status === 'verified' && q) {
    const e = check.evidence
    if (e.subscriptionId === q.subscriptionId && e.planId === q.razorpayPlanId && priceMatches(q, e) && e.currency === 'INR'
      && e.periodStart === q.periodStart && e.periodEnd === q.periodEnd && e.tier === q.tier && e.interval === q.interval && e.kind === q.kind) {
      const out: Subscription = { ...next, lastPeriodVerified: e, periodPending: sameClaim(next.periodPending, claim, q.periodEnd) || next.periodPending?.subscriptionId === q.subscriptionId ? null : next.periodPending ?? null }
      // refund attribution (2026-12-22): the verified period joins a bounded history together with what
      // the record had earned immediately before it (restored exactly if THIS payment is fully refunded)
      out.verifiedPeriods = appendVerifiedPeriod(current, e)
      if (q.kind === 'upgrade') {
        out.plan = 'business'; out.interval = q.interval; out.razorpayPlanId = q.razorpayPlanId; out.upgradeIntent = null
        const c = out.planConflict
        if (c && c.resolvedAt == null && c.subscriptionId === q.subscriptionId) out.planConflict = { ...c, resolvedAt: ctx.now, resolvedBy: ctx.source ?? 'webhook', resolvedPlanId: q.razorpayPlanId }
      }
      return { next: out, outcome: 'verified', kind: claim.kind }
    }
    check = { status: 'mismatch', reason: 'evidence_does_not_match_claim' }
  }
  const end = typeof next.currentEnd === 'number' ? next.currentEnd : null
  const state = check?.status === 'mismatch' || (!q && !!claim.invalid) ? 'mismatch' : 'pending'
  const reason = ctx.exhausted ? 'retry_budget_exhausted' : check && check.status !== 'verified' ? check.reason : check ? 'evidence_does_not_match_claim' : claim.invalid ?? 'no_verifier'
  const prev = sameClaim(current.periodPending, claim, end) ? current.periodPending as PeriodPending : null
  const marker: PeriodPending = {
    kind: claim.kind, subscriptionId: claim.subscriptionId, state: ctx.exhausted && prev ? prev.state : state, reason: ctx.exhausted && prev ? prev.reason : reason,
    tier: isPaidTier(next.plan) ? next.plan : null, interval: q?.interval ?? next.interval ?? null, planId: next.razorpayPlanId ?? null,
    periodStart: typeof next.currentStart === 'number' ? next.currentStart : null, periodEnd: end,
    eventId: ctx.eventId ?? prev?.eventId ?? null, invoiceId: q?.invoiceId ?? prev?.invoiceId ?? null, paymentId: q?.paymentId ?? prev?.paymentId ?? null,
    attempts: (prev?.attempts ?? 0) + (ctx.attempted ? 1 : 0), firstAt: prev?.firstAt ?? ctx.now, lastAt: ctx.attempted ? ctx.now : prev?.lastAt ?? ctx.now,
  }
  // Stage 1 retry recovery: once the budget is spent the marker says when it was and when the next
  // automatic recheck is due; operator rechecks are counted. Attempt history is never reset.
  const rechecks = (prev?.operatorRechecks ?? 0) + (ctx.operator && ctx.attempted ? 1 : 0)
  if (marker.attempts >= PERIOD_MAX_ATTEMPTS) { marker.exhaustedAt = prev?.exhaustedAt ?? ctx.now; marker.nextRecheckAt = marker.lastAt + PERIOD_RECHECK_INTERVAL_MS }
  if (rechecks > 0) marker.operatorRechecks = rechecks
  // a recheck after the budget was spent that still does not verify reports 'exhausted' (not a new claim)
  const recheckFailed = ctx.attempted && !!prev && prev.attempts >= PERIOD_MAX_ATTEMPTS && state === 'pending'
  return { next: { ...keepEarnedPeriod(current, next), periodPending: marker }, outcome: ctx.exhausted || recheckFailed ? 'exhausted' : state, kind: claim.kind, reason: marker.reason }
}

/** Verified periods kept per record (refund attribution history). */
export const VERIFIED_PERIOD_HISTORY = 24

/** PURE (2026-12-22): the record's verified-period history with `e` appended, carrying what `current` earned before it. */
export function appendVerifiedPeriod(current: Subscription, e: PeriodEvidence): PeriodEvidence[] {
  const hist = (Array.isArray(current.verifiedPeriods) ? current.verifiedPeriods : []).filter((x) => x && x.paymentId !== e.paymentId)
  const entry: PeriodEvidence = {
    ...e,
    previousEnd: typeof current.currentEnd === 'number' ? current.currentEnd : null,
    previousStart: typeof current.currentStart === 'number' ? current.currentStart : null,
    previousPlan: isPaidTier(current.plan) ? current.plan : null,
    previousInterval: current.interval ?? null,
    previousPlanId: current.razorpayPlanId ?? null,
  }
  return [...hist, entry].slice(-VERIFIED_PERIOD_HISTORY)
}

type Review = NonNullable<Subscription['refundReview']>

/** PURE (PR #138 N4): every refund review on the record — the primary one and the further ones. */
export function refundReviewsOf(sub: Subscription | null | undefined): Review[] {
  if (!sub) return []
  const more = Array.isArray(sub.refundReviews) ? sub.refundReviews : []
  return [...(sub.refundReview ? [sub.refundReview] : []), ...more].filter((r): r is Review => !!r && typeof r === 'object')
}

/** Reasons that are an integrity conflict of the whole subscription (every new paid period held). */
const SUBSCRIPTION_WIDE_REVIEW = new Set<string>(['attribution_unclear', 'refund_status_conflict', 'first_payment_period_unknown'])

/**
 * PURE (PR #138 R1): what an open review holds.
 *   'payment' — a refund attributed to ONE identified, verified period (a partial refund; a full refund
 *     whose restore point is unproven; a refund of another subscription's payment): only claims
 *     overlapping that period are held, and the refunded payment itself never verifies anything;
 *   'subscription' — unclear attribution, contradictory refund statuses, a refunded first payment whose
 *     period is unknown, or ANY review without a known period: every new paid period is held.
 * A scope stored on the review can only widen the derived one, never narrow it.
 */
export function refundReviewScope(r: Review): 'payment' | 'subscription' {
  if (r.scope === 'subscription' || SUBSCRIPTION_WIDE_REVIEW.has(r.reason)) return 'subscription'
  if (typeof r.periodEnd !== 'number' || typeof r.periodStart !== 'number') return 'subscription'
  return 'payment'
}

/**
 * PURE (PR #138 F1, widened by R1 and N4): does any OPEN refund review of the subscription hold THIS
 * claimed period? Every open review is checked (none is ever discarded):
 *   - a payment-scope review holds only a claim overlapping its refunded period; a later, distinct
 *     period (starting at or after the refunded period's end) is verified on its own evidence — its own
 *     invoice, captured and unrefunded payment, subscription, plan, amount, currency and period;
 *   - a subscription-scope review holds every new paid period of the subscription until an operator
 *     resolves it (an integrity conflict invalidates even independent-looking evidence).
 * The reviews are never closed here, and a refunded period is never extended.
 */
export function refundReviewBlocks(sub: Subscription | null | undefined, q: { subscriptionId: string; periodStart: number; periodEnd: number }): boolean {
  for (const r of refundReviewsOf(sub)) {
    if (r.resolvedAt != null || !q.subscriptionId || r.subscriptionId !== q.subscriptionId) continue
    if (refundReviewScope(r) === 'subscription') return true
    const distinctLater = typeof q.periodStart === 'number' && typeof q.periodEnd === 'number'
      && q.periodStart >= (r.periodEnd as number) - PERIOD_TOLERANCE_MS && q.periodEnd > (r.periodEnd as number) + PERIOD_TOLERANCE_MS
    if (!distinctLater) return true
  }
  return false
}

/** PURE (PR #138 F1/N4): verified evidence that is a payment under (any open) refund review never verifies a period. */
function refundedEvidence(sub: Subscription | null | undefined, check: PeriodCheck | undefined): boolean {
  if (check?.status !== 'verified') return false
  return refundReviewsOf(sub).some((r) => r.resolvedAt == null && check.evidence.paymentId === r.paymentId)
}

/** PURE (2026-12-22): an OPEN refund review of subscription `S` on the record (see refundReviewBlocks for which claims it holds). */
export function openRefundReview(sub: Subscription | null | undefined, S: string | null | undefined): boolean {
  return !!S && refundReviewsOf(sub).some((r) => r.resolvedAt == null && r.subscriptionId === S)
}

/** PURE: memo key of one verification (subscription, kind, plan, price, claimed period, webhook references). */
export function periodMemoKey(q: PeriodQuery): string {
  return `${q.subscriptionId}|${q.kind}|${q.razorpayPlanId}|${q.tier}|${q.interval}|${q.pricing}|${q.catalogAmountPaise ?? ''}|${q.recordedAmountPaise ?? ''}|${q.expectedAmountPaise ?? ''}|${q.periodStart}|${q.periodEnd}|${q.invoiceId ?? ''}|${q.paymentId ?? ''}`
}

export interface PeriodGateOpts {
  now: number
  eventId?: string | null
  refs?: { invoiceId?: string | null; paymentId?: string | null }
  env?: Record<string, string | undefined>
  identify?: PlanIdentify
  /** Provider checks already made (by query): the synchronous step reads only these. */
  memo?: Map<string, PeriodCheck>
  source?: 'webhook' | 'reconcile'
  /** Stage 1: the plan-facts port handed to the verifier (writer / reconcile supply a store-backed one). */
  verifyCtx?: PeriodVerifyContext
  /**
   * Stage 1: an audited operator recheck (reconcile.ts recheckPeriodPayment) — one provider check even
   * past the budget or before the weekly recheck is due. Never past a mismatch; never verifies by itself.
   */
  force?: boolean
}

/** PURE (Stage 1): is the automatic weekly recheck of an exhausted pending claim due at `now`? */
export function periodRecheckDue(p: PeriodPending | null | undefined, now: number): boolean {
  return !!p && p.state === 'pending' && p.attempts >= PERIOD_MAX_ATTEMPTS && now >= p.lastAt + PERIOD_RECHECK_INTERVAL_MS
}

/**
 * PURE (synchronous): settle a claim with the checks already in `memo` (no provider call). A claim
 * with no check there is kept unverified (earned period kept + marker); used directly inside a
 * synchronous conditional mutate after gatePeriodPayment pre-verified on an earlier read.
 */
export function settlePeriodPayment(current: Subscription | null, next: Subscription, opts: PeriodGateOpts & { verifierPresent?: boolean }): PeriodGateResult {
  const claim = periodClaim(current, next, { env: opts.env, identify: opts.identify, refs: opts.refs })
  if (!current) return { next, outcome: 'not_needed' }
  if (!claim) {
    const why = periodChangeHold(current, next, { env: opts.env, identify: opts.identify })
    return why ? holdPeriodChange(current, next, why, { now: opts.now, eventId: opts.eventId }) : { next, outcome: 'not_needed' }
  }
  const ctx = { now: opts.now, eventId: opts.eventId, source: opts.source, operator: !!opts.force }
  if (!claim.query) return applyPeriodCheck(current, next, claim, null, { ...ctx, attempted: false })
  const q = claim.query
  // refunds (2026-12-22; scope PR #138 F1): while a refund review that holds this claim is open, no new
  // paid period is verified (kept pending, not counted, earned period unchanged) — resolved only by
  // operator review. A partial-refund review of an earlier period does not hold a later distinct period.
  if (refundReviewBlocks(current, q)) return applyPeriodCheck(current, next, claim, { status: 'unavailable', reason: 'refund_review_open' }, { ...ctx, attempted: false })
  const prev = sameClaim(current.periodPending, claim, q.periodEnd) ? current.periodPending as PeriodPending : null
  if (prev?.state === 'mismatch') return applyPeriodCheck(current, next, claim, { status: 'mismatch', reason: prev.reason }, { ...ctx, attempted: false })
  const check = opts.memo?.get(periodMemoKey(q))
  if (refundedEvidence(current, check)) return applyPeriodCheck(current, next, claim, { status: 'unavailable', reason: 'refund_review_open' }, { ...ctx, attempted: false })
  if (check) return applyPeriodCheck(current, next, claim, check, { ...ctx, attempted: true })
  if (prev && prev.attempts >= PERIOD_MAX_ATTEMPTS) return applyPeriodCheck(current, next, claim, null, { ...ctx, attempted: false, exhausted: true })
  return applyPeriodCheck(current, next, claim, opts.verifierPresent ? { status: 'unavailable', reason: 'not_verified' } : null, { ...ctx, attempted: false })
}

/**
 * ASYNC gate: verify the claim of `next` (if any) with the provider — at most once per query per
 * memo, never for an invalid claim, a claim already found contradictory, or past the retry budget
 * (except the weekly recheck, periodRecheckDue, and an operator's forced recheck) —
 * then settle it (settlePeriodPayment). No verifier ⇒ fail-closed (earned period kept, marker).
 * A throwing / malformed verifier result = unavailable.
 */
export async function gatePeriodPayment(
  current: Subscription | null,
  next: Subscription,
  opts: PeriodGateOpts & { verify?: PeriodVerifier; deadlineAt?: number },
): Promise<PeriodGateResult> {
  const memo = opts.memo ?? new Map<string, PeriodCheck>()
  const claim = periodClaim(current, next, { env: opts.env, identify: opts.identify, refs: opts.refs })
  if (current && claim?.query && opts.verify) {
    const q = claim.query
    const prev = sameClaim(current.periodPending, claim, q.periodEnd) ? current.periodPending as PeriodPending : null
    const key = periodMemoKey(q)
    const budget = !(prev && prev.attempts >= PERIOD_MAX_ATTEMPTS) || periodRecheckDue(prev, opts.now) || !!opts.force
    if (prev?.state !== 'mismatch' && budget && !memo.has(key) && !refundReviewBlocks(current, q)) {
      let check: PeriodCheck
      const vq = { ...q, ...(opts.deadlineAt != null ? { deadlineAt: opts.deadlineAt } : {}) }
      try { check = await (opts.verifyCtx ? opts.verify(vq, opts.verifyCtx) : opts.verify(vq)) } catch { check = { status: 'unavailable', reason: 'lookup_failed' } }
      if (!check || typeof check !== 'object' || !('status' in check)) check = { status: 'unavailable', reason: 'lookup_failed' }
      memo.set(key, check)
    }
  }
  return settlePeriodPayment(current, next, { ...opts, memo })
}

/**
 * PURE: does `next` CHANGE what `current` earned on its subscription WITHOUT claiming a new paid
 * period — a shorter or missing period, or another plan id / interval of the same tier? Such a change
 * (subscription.updated / .cancelled, an incomplete event, a stale snapshot) is never applied to an
 * earned record unverified: returns the reason it is held, or null. Tier changes are the plan-conflict
 * rules' (and periodClaim's) job; status-only changes and scheduled cancels apply as before.
 */
export function periodChangeHold(
  current: Subscription | null | undefined,
  next: Subscription,
  ctx: { env?: Record<string, string | undefined>; identify?: PlanIdentify } = {},
): string | null {
  if (!current) return null
  const S = current.razorpaySubscriptionId
  if (!S || next.razorpaySubscriptionId !== S || !earnedPeriodOn(current, S)) return null
  if (next.plan !== current.plan) return null
  const end = current.currentEnd as number
  if (typeof next.currentEnd !== 'number') return 'period_missing'
  if (typeof current.currentStart === 'number' && typeof next.currentStart !== 'number') return 'period_missing'
  if (next.currentEnd < end - PERIOD_TOLERANCE_MS) return 'period_shortened'
  const planChanged = !!next.razorpayPlanId && next.razorpayPlanId !== current.razorpayPlanId
  const id = planChanged ? (ctx.identify ? ctx.identify(next.razorpayPlanId as string) : configuredPlanIdentity(next.razorpayPlanId, ctx.env)) : null
  const intervalChanged = (next.interval != null && current.interval != null && next.interval !== current.interval) || (!!id && current.interval != null && id.interval !== current.interval)
  if (intervalChanged) return 'interval_change_unverified'
  if (planChanged) return 'plan_change_unverified'
  return null
}

/** PURE: keep the earned plan, interval and period of `current` and record a 'change' marker for review. */
function holdPeriodChange(current: Subscription, next: Subscription, reason: string, ctx: { now: number; eventId?: string | null }): PeriodGateResult {
  const S = current.razorpaySubscriptionId as string
  const p = current.periodPending
  const same = !!p && p.kind === 'change' && p.subscriptionId === S && p.reason === reason && p.planId === (next.razorpayPlanId ?? null) && p.periodEnd === (typeof next.currentEnd === 'number' ? next.currentEnd : null)
  const marker: PeriodPending = {
    kind: 'change', subscriptionId: S, state: 'pending', reason,
    tier: isPaidTier(next.plan) ? next.plan : null, interval: next.interval ?? null, planId: next.razorpayPlanId ?? null,
    periodStart: typeof next.currentStart === 'number' ? next.currentStart : null, periodEnd: typeof next.currentEnd === 'number' ? next.currentEnd : null,
    eventId: ctx.eventId ?? (same ? p?.eventId ?? null : null), invoiceId: null, paymentId: null,
    attempts: 0, firstAt: same && p ? p.firstAt : ctx.now, lastAt: ctx.now,
  }
  const kept: Subscription = {
    ...next,
    plan: current.plan, interval: current.interval, razorpayPlanId: current.razorpayPlanId,
    currentStart: current.currentStart, currentEnd: current.currentEnd, periodPending: marker,
  }
  return { next: kept, outcome: 'pending', kind: 'change', reason }
}

/** Operator review detail of an unverified claim (internal ids, plan id, dates, counts; no customer or payment data). */
export interface PeriodReviewDetail {
  subscriptionId: string
  planId: string | null
  periodStart: number | null
  periodEnd: number | null
  /** The record's earned paid-through date (currentEnd), kept unchanged while the claim is unverified. */
  paidThrough: number | null
  attempts: number
  lastAttemptAt: number
  nextRecheckAt: number | null
  pendingReason: string
  state: 'pending' | 'mismatch'
}

/** PURE (Stage 1): the review detail of a record's current period marker, or null. */
export function periodReviewDetail(sub: Subscription | null | undefined): PeriodReviewDetail | null {
  const p = sub?.periodPending
  if (!p || p.subscriptionId !== sub?.razorpaySubscriptionId) return null
  return {
    subscriptionId: p.subscriptionId, planId: p.planId, periodStart: p.periodStart, periodEnd: p.periodEnd,
    paidThrough: typeof sub.currentEnd === 'number' ? sub.currentEnd : null,
    attempts: p.attempts, lastAttemptAt: p.lastAt,
    // before the budget is spent the next check is the next webhook / daily reconcile run (not scheduled here)
    nextRecheckAt: p.state === 'pending' && p.kind !== 'change' ? p.nextRecheckAt ?? null : null,
    pendingReason: p.reason, state: p.state,
  }
}

/** PURE: the operator-visible state of a record's period verification (no customer or payment data). */
export function periodPendingState(sub: Subscription | null | undefined): 'pending' | 'mismatch' | null {
  const p = sub?.periodPending
  return p && p.subscriptionId === sub?.razorpaySubscriptionId ? p.state : null
}
