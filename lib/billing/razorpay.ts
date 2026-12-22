// ─────────────────────────────────────────────────────────────────
// lib/billing/razorpay.ts  (asq-trustseal-billing-b2-3)
// Minimal Razorpay REST client — READ-ONLY snapshot fetch for reconciliation.
// Deliberately NOT a full client: no subscription creation, no cancel/update, no
// checkout. Those belong to B3. Server-only (uses the secret key); returns a
// normalized RazorpaySnapshot or null (fail-closed) so the reconcile service never
// downgrades local state on a transient API failure.
// ─────────────────────────────────────────────────────────────────
import type { RazorpaySnapshot } from '@/lib/billing/webhook'
import { evaluatePeriodPayment, selectPeriodPaymentId, collectInvoicePages, INVOICE_PAGE_SIZE, INVOICE_MAX_PAGES } from './period-payment.ts'
import type { PeriodQuery, PeriodCheck, PeriodInvoice, PeriodPaymentLookup, PeriodPlanLookup } from './period-payment.ts'
import { resolvePlanFacts } from './plan-facts.ts'
import type { PeriodVerifyContext } from './plan-facts.ts'
import { refundFactFrom } from './refunds.ts'
import type { RefundListLookup } from './refunds.ts'

const API_BASE = 'https://api.razorpay.com/v1'

const numToMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** GET /subscriptions/:id → normalized snapshot, or null on missing config / non-OK / error. */
export async function fetchSubscriptionSnapshot(subscriptionId: string, opts: { deadlineAt?: number } = {}): Promise<RazorpaySnapshot | null> {
  const keyId = process.env.RAZORPAY_KEY_ID
  const keySecret = process.env.RAZORPAY_KEY_SECRET
  if (!keyId || !keySecret || !subscriptionId) return null

  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64')
  let res: Response
  try {
    if (opts.deadlineAt != null && opts.deadlineAt - Date.now() <= 0) return null
    res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Basic ${auth}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
  } catch {
    return null // network error → fail-closed (caller skips, keeps local state)
  }
  if (!res.ok) return null

  let j: Record<string, unknown>
  try { j = (await res.json()) as Record<string, unknown> } catch { return null }

  const id = str(j.id)
  const status = str(j.status)
  if (!id || !status) return null
  const notes = j.notes && typeof j.notes === 'object' ? (j.notes as Record<string, unknown>) : null

  const cace = j.cancel_at_cycle_end
  return {
    subscriptionId: id,
    status,
    uid: notes ? str(notes.uid) : null,
    planId: str(j.plan_id),
    currentStart: numToMs(j.current_start),
    currentEnd: numToMs(j.current_end),
    cancelAtCycleEnd: typeof cace === 'boolean' ? cace : cace === 1 ? true : cace === 0 ? false : null,
  }
}

function authHeader(): string | null {
  const keyId = process.env.RAZORPAY_KEY_ID
  const keySecret = process.env.RAZORPAY_KEY_SECRET
  if (!keyId || !keySecret) return null
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64')
}

export interface CreatedSubscription {
  id: string
  status: string
  shortUrl: string | null   // Razorpay hosted-checkout URL
  planId: string | null
  customerId: string | null
}

/**
 * POST /subscriptions — create a Razorpay subscription, stamping notes.uid so the
 * webhook + reconcile paths can map every future event back to the account.
 * Returns null on missing config / non-OK / error (caller maps to 5xx). Does NOT
 * grant entitlement — that happens only when the activation webhook lands.
 */
export async function createSubscription(opts: { planId: string; uid: string; totalCount: number }): Promise<CreatedSubscription | null> {
  const auth = authHeader()
  if (!auth || !opts.planId || !opts.uid) return null
  const body = JSON.stringify({
    plan_id: opts.planId,
    total_count: opts.totalCount,
    customer_notify: 1,
    notes: { uid: opts.uid },
  })
  let res: Response
  try {
    res = await fetch(`${API_BASE}/subscriptions`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body,
      cache: 'no-store',
    })
  } catch {
    return null
  }
  if (!res.ok) return null
  let j: Record<string, unknown>
  try { j = (await res.json()) as Record<string, unknown> } catch { return null }
  const id = str(j.id)
  if (!id) return null
  return { id, status: str(j.status) ?? '', shortUrl: str(j.short_url), planId: str(j.plan_id), customerId: str(j.customer_id) }
}

// (2026-12-22) The immediate plan change (schedule_change_at 'now') is removed: /upgrade schedules
// the change for the next cycle only (scheduleSubscriptionPlanChange, below).

/**
 * POST /subscriptions/:id/cancel — request cancellation (default: at cycle end).
 * Server-authoritative: the local state changes only when the resulting
 * subscription.cancelled webhook is processed. Returns false on any failure.
 */
export async function cancelSubscription(subscriptionId: string, atCycleEnd = true): Promise<boolean> {
  const auth = authHeader()
  if (!auth || !subscriptionId) return false
  try {
    const res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cancel_at_cycle_end: atCycleEnd ? 1 : 0 }),
      cache: 'no-store',
    })
    return res.ok
  } catch {
    return false
  }
}

// ── Renewal / upgrade payment evidence (2026-12-22; same endpoints and fields as the first-payment release) ──
// READ-ONLY lookups used before an already-paid subscription's period is extended or its tier raised
// (lib/billing/period-payment.ts). Documented endpoints and fields only (Razorpay API):
//   GET /v1/invoices?subscription_id=…&count=…&skip=… → { entity: 'collection', count, items: invoice[] }
//   GET /v1/plans/:id → plan: id, period, interval, item.amount, item.currency (the contracted price)
//       invoice: id, status, subscription_id, payment_id, amount_paid, currency, billing_start, billing_end
//   GET /v1/payments/:id → payment: id, entity, status, captured, invoice_id, amount, currency, amount_refunded
// Nothing here creates, captures, refunds or changes anything. Fail-closed: any error → null / 'error'.

/** Bound of one Razorpay request (ms). */
export const RAZORPAY_TIMEOUT_MS = 10_000
function requestTimeout(deadlineAt?: number): number {
  if (deadlineAt == null) return RAZORPAY_TIMEOUT_MS
  return Math.max(1, Math.min(RAZORPAY_TIMEOUT_MS, deadlineAt - Date.now()))
}

/** Page size of the invoice lookup (Razorpay's documented maximum `count`). */
export const INVOICE_LOOKUP_PAGE_SIZE = INVOICE_PAGE_SIZE
/** Most invoice pages read per lookup (bounded request count). */
export const INVOICE_LOOKUP_MAX_PAGES = INVOICE_MAX_PAGES

/** One page of a subscription's invoices (skip / count). null on any error / malformed response. */
async function fetchInvoicePage(subscriptionId: string, skip: number, count: number, opts: { deadlineAt?: number }): Promise<PeriodInvoice[] | null> {
  const auth = authHeader()
  if (!auth || !subscriptionId) return null
  if (opts.deadlineAt != null && opts.deadlineAt - Date.now() <= 0) return null
  let res: Response
  try {
    res = await fetch(`${API_BASE}/invoices?subscription_id=${encodeURIComponent(subscriptionId)}&count=${count}&skip=${skip}`, {
      headers: { Authorization: auth }, cache: 'no-store', signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
  } catch {
    return null
  }
  if (!res.ok) return null
  let j: unknown
  try { j = await res.json() } catch { return null }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null
  const o = j as Record<string, unknown>
  if (o.entity !== undefined && o.entity !== 'collection') return null
  if (!Array.isArray(o.items) || o.items.length > count) return null
  if (o.count !== undefined && o.count !== o.items.length) return null
  const items: PeriodInvoice[] = []
  for (const it of o.items) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return null
    const r = it as Record<string, unknown>
    const id = str(r.id)
    if (!id) return null
    if (r.entity !== undefined && r.entity !== 'invoice') return null
    items.push({
      id,
      status: str(r.status),
      subscriptionId: str(r.subscription_id),
      paymentId: str(r.payment_id),
      amountPaid: typeof r.amount_paid === 'number' && Number.isFinite(r.amount_paid) ? r.amount_paid : null,
      currency: str(r.currency),
      billingStart: numToMs(r.billing_start),
      billingEnd: numToMs(r.billing_end),
    })
  }
  return items
}

/**
 * The invoices of a subscription, ALL pages (2026-12-22): Razorpay's documented list contract is
 * count (≤ 100) + skip, with no total / has-more field — a page shorter than `count` ends the list.
 * Read through collectInvoicePages (period-payment.ts): at most INVOICE_MAX_PAGES requests; a failed,
 * timed-out or malformed page → null (never a partial list); the cap reached on a full page, or an
 * invoice id seen twice (the listing moved while paging) → 'incomplete'. Callers never decide from
 * anything but a complete list.
 */
export async function listSubscriptionInvoices(subscriptionId: string, opts: { deadlineAt?: number } = {}): Promise<PeriodInvoice[] | null | 'incomplete'> {
  if (!subscriptionId) return null
  return collectInvoicePages((skip, count) => fetchInvoicePage(subscriptionId, skip, count, opts), { pageSize: INVOICE_LOOKUP_PAGE_SIZE, maxPages: INVOICE_MAX_PAGES })
}

/**
 * GET /v1/plans/:id → the plan's own price and interval (period + interval count, item.amount +
 * item.currency): the contracted price of every subscription on it, current or grandfathered.
 * 'not_found' (404) / 'error' otherwise. Read-only.
 */
export async function fetchPlanEntity(planId: string, opts: { deadlineAt?: number } = {}): Promise<PeriodPlanLookup> {
  const auth = authHeader()
  if (!auth || !planId) return 'error'
  if (opts.deadlineAt != null && opts.deadlineAt - Date.now() <= 0) return 'error'
  let res: Response
  try {
    res = await fetch(`${API_BASE}/plans/${encodeURIComponent(planId)}`, {
      headers: { Authorization: auth }, cache: 'no-store', signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
  } catch {
    return 'error'
  }
  if (res.status === 404) return 'not_found'
  if (!res.ok) return 'error'
  let j: unknown
  try { j = await res.json() } catch { return 'error' }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'error'
  const o = j as Record<string, unknown>
  const id = str(o.id)
  if (!id || (o.entity !== undefined && o.entity !== 'plan')) return 'error'
  const item = o.item && typeof o.item === 'object' && !Array.isArray(o.item) ? (o.item as Record<string, unknown>) : null
  return {
    id,
    amount: item && typeof item.amount === 'number' && Number.isFinite(item.amount) ? item.amount : null,
    currency: item ? str(item.currency) : null,
    period: str(o.period),
    intervalCount: typeof o.interval === 'number' && Number.isFinite(o.interval) ? o.interval : null,
  }
}

/**
 * PATCH /subscriptions/:id with schedule_change_at 'cycle_end' — ask Razorpay to move the
 * subscription to `planId` from its NEXT billing cycle (the paid cycle is not changed or prorated).
 * Used only by the cycle-end upgrade (after its intent is recorded). False on any failure.
 */
export async function scheduleSubscriptionPlanChange(subscriptionId: string, planId: string): Promise<boolean> {
  const auth = authHeader()
  if (!auth || !subscriptionId || !planId) return false
  try {
    const res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: 'PATCH',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_id: planId, schedule_change_at: 'cycle_end', customer_notify: 1 }),
      cache: 'no-store',
      signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * GET /v1/payments/:id/refunds (READ-ONLY, 2026-12-22) → the payment's refunds (status pending /
 * processed / failed), 'not_found' (404) or 'error'. One page of up to 100; a fuller page, a malformed
 * item or any failure → 'error' (the caller keeps the signed ledger facts and re-checks later).
 */
export async function fetchPaymentRefunds(paymentId: string, opts: { deadlineAt?: number } = {}): Promise<RefundListLookup> {
  const auth = authHeader()
  if (!auth || !paymentId) return 'error'
  if (opts.deadlineAt != null && opts.deadlineAt - Date.now() <= 0) return 'error'
  let res: Response
  try {
    res = await fetch(`${API_BASE}/payments/${encodeURIComponent(paymentId)}/refunds?count=100`, {
      headers: { Authorization: auth }, cache: 'no-store', signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
  } catch {
    return 'error'
  }
  if (res.status === 404) return 'not_found'
  if (!res.ok) return 'error'
  let j: Record<string, unknown>
  try { j = (await res.json()) as Record<string, unknown> } catch { return 'error' }
  const items = j && Array.isArray(j.items) ? j.items : null
  if (!items || items.length >= 100) return 'error'
  const out = []
  for (const it of items) {
    const f = refundFactFrom(it)
    if (!f || f.paymentId !== paymentId) return 'error'
    out.push(f)
  }
  return out
}

/** GET /v1/payments/:id → normalized payment, 'not_found' (404) or 'error'. */
export async function fetchPaymentEntity(paymentId: string, opts: { deadlineAt?: number } = {}): Promise<PeriodPaymentLookup> {
  const auth = authHeader()
  if (!auth || !paymentId) return 'error'
  if (opts.deadlineAt != null && opts.deadlineAt - Date.now() <= 0) return 'error'
  let res: Response
  try {
    res = await fetch(`${API_BASE}/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: auth }, cache: 'no-store', signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
  } catch {
    return 'error'
  }
  if (res.status === 404) return 'not_found'
  if (!res.ok) return 'error'
  let j: Record<string, unknown>
  try { j = (await res.json()) as Record<string, unknown> } catch { return 'error' }
  if (!j || typeof j !== 'object') return 'error'
  const id = str(j.id)
  if (!id) return 'error'
  return {
    id,
    entity: str(j.entity),
    status: str(j.status),
    captured: typeof j.captured === 'boolean' ? j.captured : null,
    invoiceId: str(j.invoice_id),
    amount: typeof j.amount === 'number' && Number.isFinite(j.amount) ? j.amount : null,
    currency: str(j.currency),
    amountRefunded: typeof j.amount_refunded === 'number' && Number.isFinite(j.amount_refunded) ? j.amount_refunded : null,
  }
}

/**
 * Production PeriodVerifier (lib/billing/period-payment.ts): before an already-paid subscription's
 * period is EXTENDED or its tier RAISED, Razorpay is asked — read-only — for the subscription
 * (identity + plan), its invoices (the one of exactly the claimed billing period) and that invoice's
 * payment; the PURE evaluatePeriodPayment decides. At most three GETs per call; any error → the
 * claim stays unverified (the earned period is kept, nothing is extended).
 * Release 1 Stage 1: with `ctx.planFacts` (writer / reconcile supply a store-backed port), a
 * successful plan read is recorded create-only, and a transiently failed one falls back to that
 * record (plan-facts.ts resolvePlanFacts). The same function serves the webhook, the daily reconcile,
 * the weekly recheck and the operator recheck.
 */
export async function verifyPeriodPaymentWithRazorpay(q: PeriodQuery, ctx: PeriodVerifyContext = {}): Promise<PeriodCheck> {
  const o = q.deadlineAt != null ? { deadlineAt: q.deadlineAt } : {}
  const snap = await fetchSubscriptionSnapshot(q.subscriptionId, o)
  if (!snap) return evaluatePeriodPayment(q, null, null, null, Date.now())
  const live = await fetchPlanEntity(q.razorpayPlanId, o) // the contracted price (current or grandfathered)
  const facts = await resolvePlanFacts(live, q.razorpayPlanId, ctx.planFacts, { now: Date.now(), subscriptionId: q.subscriptionId, kind: q.kind })
  const invoices = await listSubscriptionInvoices(q.subscriptionId, o)
  const pid = selectPeriodPaymentId(q, invoices)
  const payment = pid && Array.isArray(invoices) ? await fetchPaymentEntity(pid, o) : null
  return evaluatePeriodPayment(q, snap, invoices, payment, Date.now(), facts.plan, { source: facts.source, conflict: facts.conflict })
}
