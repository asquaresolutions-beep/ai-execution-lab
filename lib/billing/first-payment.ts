// ─────────────────────────────────────────────────────────────────
// lib/billing/first-payment.ts  (billing-safety follow-up 2026-12-19, workstream B)
// RULE: no FIRST paid entitlement without independently verified, successful first-payment
// evidence. An active Razorpay status, a subscription id, a plan id, paid_count or an activation
// event is NOT proof of payment. Before a record is granted a paid tier for a subscription it has
// never been paid for, Razorpay is asked (read-only) for:
//   • the subscription itself — its id, notes.uid (this account) and plan id (the plan granted);
//   • its invoices (GET /v1/invoices?subscription_id=…, filtered server-side) — a PAID invoice
//     that itself NAMES this subscription (subscription_id), at the plan's exact price, in INR;
//   • that invoice's payment (GET /v1/payments/:id) — CAPTURED, at the exact price, in INR,
//     pointing back at the same invoice (and the invoice at it).
// Webhook references (payment / invoice id) are never trusted alone: they only choose which
// payment is verified, and must link to this subscription's invoice.
//
// Outcomes:
//   verified    → the grant goes ahead and the evidence is stored with the record;
//   mismatch    → conclusive contradiction (identity, plan, amount, currency, failed / refunded
//                 payment, void invoice): NO grant, durable paymentHold (as PAY-1);
//   unavailable → not provable yet (invoice / payment missing, not captured, not paid, lookup
//                 failed): NO grant, the record stays unpaid with a durable firstPaymentPending
//                 note; retried by later events and the daily reconcile — at most
//                 FIRST_PAYMENT_MAX_ATTEMPTS provider checks within FIRST_PAYMENT_RETRY_WINDOW_MS,
//                 then left for review (no further provider calls).
// Records that were already paid (an earned paid period of the same subscription) are NOT
// re-verified: renewals, valid paid periods and prorated upgrades keep their behaviour.
//
// Pure except gateFirstPayment, whose only I/O is the INJECTED verifier (production:
// lib/billing/razorpay.ts verifyFirstPaymentWithRazorpay).
// ─────────────────────────────────────────────────────────────────
import { isPaidTier, isPaidState, neverPaidRecord, holdUnpaid } from './webhook.ts'
import type { RazorpaySnapshot } from './webhook.ts'
import { planOption } from './plans.ts'
import type { Subscription, FirstPaymentEvidence, FirstPaymentPending, BillingInterval, BillingPlan } from './model.ts'

/** Provider verification attempts per subscription before it is left for review. */
export const FIRST_PAYMENT_MAX_ATTEMPTS = 8
/** Window (from the first attempt) in which verification is retried. */
export const FIRST_PAYMENT_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export interface FirstPaymentQuery {
  subscriptionId: string
  uid: string
  /** The Razorpay plan id the record would be granted for. */
  razorpayPlanId: string
  tier: Exclude<BillingPlan, 'free'>
  interval: BillingInterval
  /** Catalog price of tier + interval (paise): the first payment must equal it. */
  expectedAmountPaise: number
  /** Webhook references (never trusted alone; they only select the payment to verify). */
  paymentId?: string | null
  invoiceId?: string | null
  /** Server-ms deadline for the provider calls (reconcile run budget). */
  deadlineAt?: number
}

export type FirstPaymentCheck =
  | { status: 'verified'; evidence: FirstPaymentEvidence }
  | { status: 'mismatch'; reason: string; amount?: number | null; currency?: string | null }
  | { status: 'unavailable'; reason: string }

/** Port: verify a first payment against the provider (read-only). Must not throw; a throw = unavailable. */
export type FirstPaymentVerifier = (q: FirstPaymentQuery) => Promise<FirstPaymentCheck>

// ── Normalized provider facts (lib/billing/razorpay.ts produces them) ──
export interface ProviderInvoice {
  id: string
  /** Razorpay invoice status: draft / issued / partially_paid / paid / cancelled / expired / deleted. */
  status: string | null
  /** subscription_id when the provider includes it (the list itself is filtered by subscription). */
  subscriptionId: string | null
  paymentId: string | null
  amountPaid: number | null
  currency: string | null
  createdAt: number | null
  paidAt: number | null
}
export interface ProviderPayment {
  id: string
  entity: string | null
  /** Razorpay payment status: created / authorized / captured / refunded / failed. */
  status: string | null
  captured: boolean | null
  invoiceId: string | null
  amount: number | null
  currency: string | null
  amountRefunded: number | null
}
/** Result of fetching a payment: the payment, 'not_found' (HTTP 404), or 'error'. */
export type PaymentLookup = ProviderPayment | 'not_found' | 'error'

const VOID_INVOICE = new Set(['cancelled', 'expired', 'deleted'])
const DEAD_PAYMENT = new Set(['failed', 'refunded'])

/**
 * PURE: decide a first payment from provider facts. `invoices` = the subscription's invoices
 * (null = lookup failed, 'incomplete' = more may exist). `payment` = the payment selected by
 * selectFirstPaymentId (or null when none could be selected).
 */
export function evaluateFirstPayment(
  q: FirstPaymentQuery,
  snap: RazorpaySnapshot | null,
  invoices: ProviderInvoice[] | null | 'incomplete',
  payment: PaymentLookup | null,
  now: number,
): FirstPaymentCheck {
  if (!snap) return { status: 'unavailable', reason: 'subscription_unreadable' }
  if (snap.subscriptionId !== q.subscriptionId) return { status: 'mismatch', reason: 'subscription_id' }
  if (snap.uid == null || snap.uid !== q.uid) return { status: 'mismatch', reason: 'account' }
  if (snap.planId !== q.razorpayPlanId) return { status: 'mismatch', reason: 'plan' }
  if (invoices === null) return { status: 'unavailable', reason: 'invoice_lookup_failed' }
  if (invoices === 'incomplete') return { status: 'unavailable', reason: 'invoice_list_incomplete' }
  if (invoices.some((i) => i.subscriptionId != null && i.subscriptionId !== q.subscriptionId)) return { status: 'mismatch', reason: 'invoice_subscription' }

  const sel = selectInvoice(q, invoices, payment)
  if ('status' in sel) return sel
  const inv = sel.invoice
  // Independent review 2026-12-20 (F2): the invoice must NAME this subscription. The server-side
  // filter alone is not proof (an ignored filter would list other customers' paid invoices).
  if (inv.subscriptionId !== q.subscriptionId) return { status: 'unavailable', reason: 'invoice_subscription_unconfirmed' }

  // the invoice: paid, at the exact price, in INR
  if (inv.status !== 'paid') {
    return inv.status && VOID_INVOICE.has(inv.status) ? { status: 'mismatch', reason: 'invoice_void' } : { status: 'unavailable', reason: 'invoice_not_paid' }
  }
  if (inv.currency == null) return { status: 'unavailable', reason: 'invoice_currency_missing' }
  if (inv.currency !== 'INR') return { status: 'mismatch', reason: 'currency', amount: inv.amountPaid, currency: inv.currency }
  if (typeof inv.amountPaid !== 'number') return { status: 'unavailable', reason: 'invoice_amount_missing' }
  if (inv.amountPaid !== q.expectedAmountPaise) return { status: 'mismatch', reason: 'amount', amount: inv.amountPaid, currency: inv.currency }
  if (!inv.paymentId) return { status: 'unavailable', reason: 'invoice_without_payment' }

  // the payment: the invoice's own, captured, at the exact price, in INR, pointing back at it
  if (payment === null || payment === 'not_found') return { status: 'unavailable', reason: 'payment_not_found' }
  if (payment === 'error') return { status: 'unavailable', reason: 'payment_lookup_failed' }
  if (payment.entity != null && payment.entity !== 'payment') return { status: 'mismatch', reason: 'payment_entity' }
  if (payment.id !== inv.paymentId) return { status: 'mismatch', reason: 'payment_invoice_link' }
  if (payment.invoiceId !== inv.id) return { status: 'mismatch', reason: 'payment_invoice_link' }
  if (payment.status && DEAD_PAYMENT.has(payment.status)) return { status: 'mismatch', reason: 'payment_failed_or_refunded', amount: payment.amount, currency: payment.currency }
  if (payment.status !== 'captured' || payment.captured === false) return { status: 'unavailable', reason: 'payment_not_captured' }
  if (typeof payment.amountRefunded === 'number' && payment.amountRefunded > 0) return { status: 'mismatch', reason: 'payment_refunded', amount: payment.amount, currency: payment.currency }
  if (payment.currency !== 'INR') return { status: 'mismatch', reason: 'currency', amount: payment.amount, currency: payment.currency }
  if (payment.amount !== q.expectedAmountPaise) return { status: 'mismatch', reason: 'amount', amount: payment.amount, currency: payment.currency }

  return {
    status: 'verified',
    evidence: { subscriptionId: q.subscriptionId, invoiceId: inv.id, paymentId: payment.id, amount: payment.amount, currency: 'INR', planId: q.razorpayPlanId, verifiedAt: now },
  }
}

/**
 * PURE: which invoice is the first payment's?
 *  - a referenced invoice id → that invoice of THIS subscription (missing → not available yet);
 *  - a referenced payment → the invoice it points at, which must be one of THIS subscription's;
 *  - no reference → the earliest PAID invoice of the subscription.
 */
function selectInvoice(q: FirstPaymentQuery, invoices: ProviderInvoice[], payment: PaymentLookup | null): { invoice: ProviderInvoice } | FirstPaymentCheck {
  if (q.invoiceId) {
    const inv = invoices.find((i) => i.id === q.invoiceId)
    return inv ? { invoice: inv } : { status: 'unavailable', reason: 'invoice_not_found' }
  }
  if (q.paymentId) {
    if (payment === null || payment === 'not_found') return { status: 'unavailable', reason: 'payment_not_found' }
    if (payment === 'error') return { status: 'unavailable', reason: 'payment_lookup_failed' }
    if (payment.id !== q.paymentId) return { status: 'mismatch', reason: 'payment_reference' }
    if (!payment.invoiceId) return { status: 'unavailable', reason: 'payment_without_invoice' }
    const inv = invoices.find((i) => i.id === payment.invoiceId)
    // the payment's invoice is not (yet) listed for this subscription: never accepted on the payment's word
    return inv ? { invoice: inv } : { status: 'unavailable', reason: 'payment_not_linked_to_subscription' }
  }
  if (invoices.length === 0) return { status: 'unavailable', reason: 'invoice_missing' }
  // only invoices that name this subscription are candidates (F2)
  const own = invoices.filter((i) => i.subscriptionId === q.subscriptionId)
  if (own.length === 0) return { status: 'unavailable', reason: 'invoice_subscription_unconfirmed' }
  const paid = own.filter((i) => i.status === 'paid')
  if (paid.length === 0) {
    return own.every((i) => i.status && VOID_INVOICE.has(i.status)) ? { status: 'mismatch', reason: 'invoice_void' } : { status: 'unavailable', reason: 'invoice_not_paid' }
  }
  const t = (i: ProviderInvoice) => i.paidAt ?? i.createdAt ?? Number.MAX_SAFE_INTEGER
  return { invoice: [...paid].sort((a, b) => t(a) - t(b) || a.id.localeCompare(b.id))[0] }
}

/**
 * PURE: the payment id to fetch for a query, given the subscription's invoices: the referenced
 * payment, else the referenced invoice's payment, else the earliest paid invoice's payment.
 */
export function selectFirstPaymentId(q: FirstPaymentQuery, invoices: ProviderInvoice[] | null | 'incomplete'): string | null {
  if (q.paymentId) return q.paymentId
  if (!Array.isArray(invoices)) return null
  const sel = selectInvoice(q, invoices, null)
  return 'invoice' in sel ? sel.invoice.paymentId : null
}

/**
 * PURE: does `next` grant a FIRST paid entitlement for its subscription — one this record has
 * never earned? True when `next` is a paid tier in a paid state AND the record has no verified
 * first payment of that subscription AND it is not an already-paid record of the same
 * subscription (a record that held a paid period of it). Fail-closed on missing ids.
 */
export function isFirstPaidGrant(current: Subscription | null, next: Subscription | null): boolean {
  // Independent review 2026-12-20 (F1): not only paid STATES grant — deriveEntitlement also grants
  // a cancelled / halted record until its period end. Any paid-tier record that carries a paid
  // period (or a paid state) is grant-capable, so a never-paid record can never obtain a period
  // (or later look "already paid") from a cancelled / completed / expired event or snapshot
  // without a verified first payment.
  if (!next || !isPaidTier(next.plan) || !(isPaidState(next.status) || typeof next.currentEnd === 'number')) return false
  const S = next.razorpaySubscriptionId
  if (!S) return true
  if (current?.firstPaymentVerified?.subscriptionId === S) return false
  if (!current || current.razorpaySubscriptionId !== S) return true
  if (neverPaidRecord(current)) return true
  // a paid / ended record of the same subscription: earned when it held a paid period
  return current.currentEnd == null
}

/** PURE: the verification query for granting `next`, or null when it cannot be priced / identified. */
export function firstPaymentQuery(next: Subscription, refs: { paymentId?: string | null; invoiceId?: string | null } = {}): FirstPaymentQuery | null {
  if (!isPaidTier(next.plan) || !next.interval || !next.razorpaySubscriptionId || !next.razorpayPlanId || !next.accountId) return null
  const opt = planOption(next.interval, next.plan)
  if (!opt) return null
  return {
    subscriptionId: next.razorpaySubscriptionId, uid: next.accountId, razorpayPlanId: next.razorpayPlanId,
    tier: next.plan, interval: next.interval, expectedAmountPaise: opt.amountPaise,
    paymentId: refs.paymentId ?? null, invoiceId: refs.invoiceId ?? null,
  }
}

/** PURE: may the provider still be asked about subscription `S` (bounded retries)? */
export function verificationBudgetLeft(current: Subscription | null, S: string, now: number): boolean {
  const p = current?.firstPaymentPending
  if (!p || p.subscriptionId !== S) return true
  return p.attempts < FIRST_PAYMENT_MAX_ATTEMPTS && now - p.firstAt < FIRST_PAYMENT_RETRY_WINDOW_MS
}

export type GateOutcome = 'not_first' | 'verified' | 'mismatch' | 'pending' | 'exhausted'
export interface GateResult {
  next: Subscription
  outcome: GateOutcome
  reason?: string
}

/**
 * PURE: apply a verification result to a would-be first grant.
 *  - verified (for exactly this subscription, plan and price) → `next` + the evidence;
 *  - mismatch → no grant: the record keeps what it had (a replacement is not adopted; an own
 *    subscription stays unpaid with no paid period) and the subscription is HELD (paymentHold);
 *  - otherwise (unavailable / no verifier / budget exhausted) → no grant: kept unpaid, with a
 *    durable firstPaymentPending note (`attempted` = a provider check was made → counted).
 */
export function applyFirstPaymentGate(
  current: Subscription | null,
  next: Subscription,
  check: FirstPaymentCheck | null,
  ctx: { now: number; eventId?: string | null; attempted: boolean; exhausted?: boolean },
): GateResult {
  if (!isFirstPaidGrant(current, next)) return { next, outcome: 'not_first' }
  const S = next.razorpaySubscriptionId as string
  const q = firstPaymentQuery(next)
  const replacement = !!current && current.razorpaySubscriptionId != null && current.razorpaySubscriptionId !== S
  // an own subscription that is refused keeps the status the record had ('created' / 'none' …);
  // holdUnpaid never lets it into a paid state and clears any paid period
  const prevStatus = current && !replacement ? current.status : 'created'

  if (check?.status === 'verified' && q && check.evidence.subscriptionId === S && check.evidence.planId === q.razorpayPlanId && check.evidence.amount === q.expectedAmountPaise && check.evidence.currency === 'INR') {
    return { next: { ...next, firstPaymentVerified: check.evidence, firstPaymentPending: null }, outcome: 'verified' }
  }
  if (check?.status === 'mismatch') {
    const note = { subscriptionId: S, eventId: ctx.eventId ?? `provider-check:${ctx.now}`, amount: check.amount ?? null, currency: check.currency ?? null, at: ctx.now }
    const base = replacement ? { ...(current as Subscription), updatedAt: ctx.now } : holdUnpaid(prevStatus, next)
    const pending = base.firstPaymentPending?.subscriptionId === S ? null : base.firstPaymentPending ?? null
    return { next: { ...base, paymentHold: note, lastPaymentReview: note, firstPaymentPending: pending }, outcome: 'mismatch', reason: check.reason }
  }
  const reason = ctx.exhausted ? 'retry_budget_exhausted' : check?.status === 'unavailable' ? check.reason : q ? 'no_verifier' : 'unverifiable_plan'
  const prev = current?.firstPaymentPending?.subscriptionId === S ? current.firstPaymentPending : null
  const pending: FirstPaymentPending = {
    subscriptionId: S,
    reason: ctx.exhausted && prev ? prev.reason : reason,
    attempts: (prev?.attempts ?? 0) + (ctx.attempted ? 1 : 0),
    firstAt: prev?.firstAt ?? ctx.now,
    lastAt: ctx.attempted ? ctx.now : prev?.lastAt ?? ctx.now,
  }
  const base = replacement ? { ...(current as Subscription) } : holdUnpaid(prevStatus, next)
  return { next: { ...base, firstPaymentPending: pending }, outcome: ctx.exhausted ? 'exhausted' : 'pending', reason: ctx.exhausted ? 'retry_budget_exhausted' : reason }
}

/**
 * Gate a would-be first grant (the only async step: the injected verifier).
 *  - not a first grant → unchanged;
 *  - subscription already HELD (PAY-1 / an earlier mismatch) → refused, no provider call;
 *  - retry budget exhausted → refused, no provider call;
 *  - otherwise ONE verification (memoised per subscription for the caller's attempts), then
 *    applyFirstPaymentGate. A missing verifier or a throwing one is "unavailable" (fail-closed).
 */
export async function gateFirstPayment(
  current: Subscription | null,
  next: Subscription,
  opts: {
    verify?: FirstPaymentVerifier
    now: number
    eventId?: string | null
    refs?: { paymentId?: string | null; invoiceId?: string | null }
    deadlineAt?: number
    /** Per-call memo: subscription id → check, so conflict retries do not repeat provider calls. */
    memo?: Map<string, FirstPaymentCheck>
  },
): Promise<GateResult> {
  if (!isFirstPaidGrant(current, next)) return { next, outcome: 'not_first' }
  const S = next.razorpaySubscriptionId as string
  if (current?.paymentHold?.subscriptionId === S) return refuseHeld(current, next, opts.now)
  const q = firstPaymentQuery(next, opts.refs)
  if (!q || !opts.verify) return applyFirstPaymentGate(current, next, null, { now: opts.now, eventId: opts.eventId, attempted: false })
  const memoKey = firstPaymentMemoKey(S, opts.refs)
  let check = opts.memo?.get(memoKey)
  let attempted = false
  if (!check) {
    if (!verificationBudgetLeft(current, S, opts.now)) return applyFirstPaymentGate(current, next, null, { now: opts.now, eventId: opts.eventId, attempted: false, exhausted: true })
    try { check = await opts.verify({ ...q, ...(opts.deadlineAt != null ? { deadlineAt: opts.deadlineAt } : {}) }) } catch { check = { status: 'unavailable', reason: 'lookup_failed' } }
    if (!check || typeof check !== 'object' || !('status' in check)) check = { status: 'unavailable', reason: 'lookup_failed' }
    opts.memo?.set(memoKey, check)
    attempted = true
  }
  return applyFirstPaymentGate(current, next, check, { now: opts.now, eventId: opts.eventId, attempted })
}

/** PURE: memo key of one verification (subscription + the webhook references that select the payment). */
export function firstPaymentMemoKey(subscriptionId: string, refs: { paymentId?: string | null; invoiceId?: string | null } = {}): string {
  return `${subscriptionId}|${refs.paymentId ?? ''}|${refs.invoiceId ?? ''}`
}

/**
 * PURE: refuse a first grant of a subscription that is already HELD (PAY-1 / an earlier
 * mismatch) — no provider call; the existing hold and review notes are kept exactly as they are.
 */
export function refuseHeld(current: Subscription, next: Subscription, now: number): GateResult {
  const hold = current.paymentHold as NonNullable<Subscription['paymentHold']>
  const g = applyFirstPaymentGate(current, next, { status: 'mismatch', reason: 'payment_hold', amount: hold.amount, currency: hold.currency }, { now, eventId: hold.eventId, attempted: false })
  return { ...g, next: { ...g.next, paymentHold: hold, lastPaymentReview: current.lastPaymentReview ?? hold } }
}

/** PURE: does `next` differ from `current` in anything entitlement- or review-relevant? */
export function materiallyChanged(current: Subscription | null, next: Subscription | null): boolean {
  if (!next) return false
  if (!current) return true
  const keys: Array<keyof Subscription> = ['status', 'plan', 'interval', 'currentStart', 'currentEnd', 'cancelAtCycleEnd', 'razorpaySubscriptionId', 'razorpayPlanId', 'paymentHold', 'firstPaymentPending', 'firstPaymentVerified', 'replacementIntent', 'supersededSubscriptions']
  return keys.some((k) => JSON.stringify(current[k] ?? null) !== JSON.stringify(next[k] ?? null))
}
