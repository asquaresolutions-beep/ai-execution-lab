// ─────────────────────────────────────────────────────────────────
// lib/billing/razorpay.ts  (asq-trustseal-billing-b2-3)
// Minimal Razorpay REST client — READ-ONLY snapshot fetch for reconciliation.
// Deliberately NOT a full client: no subscription creation, no cancel/update, no
// checkout. Those belong to B3. Server-only (uses the secret key); returns a
// normalized RazorpaySnapshot or null (fail-closed) so the reconcile service never
// downgrades local state on a transient API failure.
// ─────────────────────────────────────────────────────────────────
import type { RazorpaySnapshot } from '@/lib/billing/webhook'
import { evaluateFirstPayment, selectFirstPaymentId } from './first-payment.ts'
import type { FirstPaymentQuery, FirstPaymentCheck, ProviderInvoice, PaymentLookup } from './first-payment.ts'

const API_BASE = 'https://api.razorpay.com/v1'

const numToMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
/** Per-request timeout for Razorpay calls (a webhook/cron must not hang on the API). */
export const RAZORPAY_TIMEOUT_MS = 10_000

/** GET /subscriptions/:id → normalized snapshot, or null on missing config / non-OK / error. */
/** Per-request timeout honouring a caller deadline (server ms): never longer than RAZORPAY_TIMEOUT_MS. */
function requestTimeout(deadlineAt?: number): number {
  if (deadlineAt == null) return RAZORPAY_TIMEOUT_MS
  return Math.max(1, Math.min(RAZORPAY_TIMEOUT_MS, deadlineAt - Date.now()))
}

export async function fetchSubscriptionSnapshot(subscriptionId: string, opts: { deadlineAt?: number } = {}): Promise<RazorpaySnapshot | null> {
  const keyId = process.env.RAZORPAY_KEY_ID
  const keySecret = process.env.RAZORPAY_KEY_SECRET
  if (!keyId || !keySecret || !subscriptionId) return null

  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64')
  let res: Response
  try {
    res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Basic ${auth}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
  } catch {
    return null // network error / timeout → fail-closed (caller skips, keeps local state)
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
    operationId: notes ? str(notes.op) : null,
    paidCount: typeof j.paid_count === 'number' ? j.paid_count : null,
    shortUrl: str(j.short_url), // documented on GET /subscriptions/:id
  }
}

/**
 * Outcome of an operation-id lookup. Only 'found' and 'not_found' are conclusive:
 *  - 'found'      a subscription whose notes.op AND notes.uid both match;
 *  - 'not_found'  the filtered result set was EXHAUSTED (a page shorter than the page
 *                 size was received) without a match;
 *  - 'incomplete' the page cap was reached on a FULL page — more results may exist;
 *  - 'error'      config / network / timeout / HTTP / malformed response.
 * Callers must treat 'incomplete' and 'error' alike: never abandon the intent and never
 * create another subscription on them (billing-safety B1).
 */
export type FindByOperationResult =
  | { status: 'found'; subscriptionId: string; shortUrl: string | null }
  | { status: 'not_found' }
  | { status: 'incomplete' }
  | { status: 'error' }

/** Page size for the lookup — Razorpay's documented maximum `count` for list APIs. */
export const OPERATION_LOOKUP_PAGE_SIZE = 100
/** Pages read before the lookup gives up as 'incomplete' (never 'not_found'). */
export const OPERATION_LOOKUP_MAX_PAGES = 5

/**
 * CR-2 recovery: find the subscription a reactivation created for `operationId`
 * (stamped in notes.op) when the create response was lost. Never creates or mutates.
 *
 * Uses ONLY the documented GET /v1/subscriptions query parameters — plan_id, from, to
 * (UNIX seconds, entity creation time), count (≤ 100) and skip — and matches notes.op
 * AND notes.uid on each item (notes cannot be filtered server-side). The window
 * [sinceMs, untilMs] is bounded on BOTH sides around the intent; boundary inclusivity
 * is not documented, so the window is widened outward to whole seconds and the callers'
 * margins (minutes) make it irrelevant. Item ordering is not documented and is not
 * relied on: every page up to the cap is examined.
 *
 * Razorpay documents no total / has-more field, so exhaustion is established only by a
 * page shorter than the requested count (including an empty page). A full page at the
 * cap → 'incomplete'. A response whose documented `count` (items returned) contradicts
 * its items, or that is not a well-formed collection → 'error'.
 */
export async function findSubscriptionByOperation(q: { planId: string; uid: string; operationId: string; sinceMs: number; untilMs: number; deadlineAt?: number }): Promise<FindByOperationResult> {
  const auth = authHeader()
  if (!auth || !q.planId || !q.uid || !q.operationId) return { status: 'error' }
  if (!Number.isFinite(q.sinceMs) || !Number.isFinite(q.untilMs) || q.untilMs < q.sinceMs) return { status: 'error' }
  const from = Math.max(0, Math.floor(q.sinceMs / 1000))
  const to = Math.ceil(q.untilMs / 1000)
  for (let page = 0; page < OPERATION_LOOKUP_MAX_PAGES; page++) {
    // CodeRabbit I1: a caller deadline (the cron's run budget) bounds the whole lookup; running
    // out of time is 'incomplete' — never 'not_found'.
    const left = q.deadlineAt != null ? q.deadlineAt - Date.now() : Infinity
    if (left <= 0) return { status: 'incomplete' }
    const url = `${API_BASE}/subscriptions?plan_id=${encodeURIComponent(q.planId)}&from=${from}&to=${to}&count=${OPERATION_LOOKUP_PAGE_SIZE}&skip=${page * OPERATION_LOOKUP_PAGE_SIZE}`
    let res: Response
    try {
      res = await fetch(url, { headers: { Authorization: auth }, cache: 'no-store', signal: AbortSignal.timeout(Math.max(1, Math.min(RAZORPAY_TIMEOUT_MS, left))) })
    } catch {
      return { status: 'error' } // network error / timeout
    }
    if (!res.ok) return { status: 'error' } // HTTP error incl. 401/403 auth failures and 429
    let j: unknown
    try { j = await res.json() } catch { return { status: 'error' } }
    const items = wellFormedPage(j)
    if (!items) return { status: 'error' } // malformed: never read as "no results"
    for (const it of items) {
      const notes = it.notes && typeof it.notes === 'object' ? (it.notes as Record<string, unknown>) : null
      if (notes && notes.op === q.operationId && notes.uid === q.uid) {
        return { status: 'found', subscriptionId: it.id as string, shortUrl: str(it.short_url) }
      }
    }
    if (items.length < OPERATION_LOOKUP_PAGE_SIZE) return { status: 'not_found' } // conclusively exhausted
  }
  return { status: 'incomplete' } // cap reached on a full page: more results may exist
}

/** A documented collection page → its items; anything else → null (treated as an error). */
function wellFormedPage(j: unknown): Array<Record<string, unknown>> | null {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null
  const o = j as Record<string, unknown>
  if (o.entity !== undefined && o.entity !== 'collection') return null
  if (!Array.isArray(o.items)) return null
  if (o.items.length > OPERATION_LOOKUP_PAGE_SIZE) return null
  // documented: `count` = number of items returned. A contradiction means the page cannot be trusted.
  if (o.count !== undefined && o.count !== o.items.length) return null
  if (!o.items.every(wellFormedItem)) return null
  return o.items as Array<Record<string, unknown>>
}

/**
 * A subscription item the lookup can reason about: an object with a non-empty string `id`
 * and `notes` that is absent, null, a plain object, or an EMPTY array (Razorpay serialises
 * empty notes as `[]`). Anything else makes the whole page untrustworthy (B1/CodeRabbit I7):
 * a malformed item must never be skipped into a "not found".
 */
function wellFormedItem(it: unknown): boolean {
  if (!it || typeof it !== 'object' || Array.isArray(it)) return false
  const o = it as Record<string, unknown>
  if (typeof o.id !== 'string' || !o.id) return false
  const n = o.notes
  if (n === undefined || n === null) return true
  if (Array.isArray(n)) return n.length === 0
  return typeof n === 'object'
}

function authHeader(): string | null {
  const keyId = process.env.RAZORPAY_KEY_ID
  const keySecret = process.env.RAZORPAY_KEY_SECRET
  if (!keyId || !keySecret) return null
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64')
}

/** Authorisation window for every new checkout (owner decision 3 Dec 2026: 48 hours). */
export const CHECKOUT_AUTH_WINDOW_SEC = 48 * 60 * 60
/** `expire_by` (UNIX seconds) for a checkout created at server time `nowMs`. */
export function checkoutExpireBy(nowMs: number): number {
  return Math.floor(nowMs / 1000) + CHECKOUT_AUTH_WINDOW_SEC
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
export async function createSubscription(opts: { planId: string; uid: string; totalCount: number; operationId?: string; expireBySec?: number }): Promise<CreatedSubscription | null> {
  const auth = authHeader()
  if (!auth || !opts.planId || !opts.uid) return null
  // CR-2: Razorpay documents no idempotency key for subscription creation, so the
  // reactivation flow stamps its own operation id into notes.op (≤15 notes allowed):
  // webhooks then carry it (correlation before the id is stored locally) and a create
  // whose response was lost can be FOUND by listing instead of creating a duplicate.
  // CodeRabbit 8cd2e60 I8: every checkout gets a documented authorisation deadline
  // (`expire_by`, UNIX seconds) of CHECKOUT_AUTH_WINDOW_SEC — a forgotten link does not stay
  // payable indefinitely. (Retirement never relies on it alone: see lib/billing/retirement.ts.)
  const body = JSON.stringify({
    plan_id: opts.planId,
    total_count: opts.totalCount,
    customer_notify: 1,
    expire_by: opts.expireBySec ?? checkoutExpireBy(Date.now()),
    notes: opts.operationId ? { uid: opts.uid, op: opts.operationId } : { uid: opts.uid },
  })
  let res: Response
  try {
    res = await fetch(`${API_BASE}/subscriptions`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body,
      cache: 'no-store',
      // A timeout means "outcome unknown": callers recover by operation-id lookup.
      signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS),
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

/**
 * POST /subscriptions/:id — UPDATE an existing subscription's plan (in-place
 * upgrade, e.g. Pro → Business) with no cancel/rebuy. schedule_change_at='now'
 * applies immediately. Server-authoritative: local state changes only after the
 * caller persists + the subscription.updated webhook reconciles. False on failure.
 */
export async function updateSubscriptionPlan(subscriptionId: string, planId: string): Promise<boolean> {
  const auth = authHeader()
  if (!auth || !subscriptionId || !planId) return false
  try {
    const res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: 'PATCH',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_id: planId, schedule_change_at: 'now', customer_notify: 1 }),
      cache: 'no-store',
      signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * POST /subscriptions/:id/cancel — request cancellation (default: at cycle end).
 * Server-authoritative: the local state changes only when the resulting
 * subscription.cancelled webhook is processed. Returns false on any failure.
 * NOTE: `true` from here is never treated as proof of cancellation by the retirement
 * flow — it always re-reads the subscription (lib/billing/retirement.ts).
 */
export async function cancelSubscription(subscriptionId: string, atCycleEnd = true, opts: { deadlineAt?: number } = {}): Promise<boolean> {
  const auth = authHeader()
  if (!auth || !subscriptionId) return false
  try {
    const res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cancel_at_cycle_end: atCycleEnd ? 1 : 0 }),
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeout(opts.deadlineAt)),
    })
    return res.ok
  } catch {
    return false
  }
}

// ── First-payment evidence (billing-safety follow-up 2026-12-19, workstream B) ──
// READ-ONLY lookups used before a FIRST paid entitlement is granted (lib/billing/first-payment.ts).
// Documented endpoints and fields only (Razorpay API; razorpay-node 2.9.6 type definitions):
//   GET /v1/invoices?subscription_id=…&count=… → { entity: 'collection', count, items: invoice[] }
//       invoice: id, status (draft|issued|partially_paid|paid|cancelled|expired|deleted),
//       payment_id, amount_paid, currency, created_at, paid_at (+ subscription_id when present)
//   GET /v1/payments/:id → payment: id, entity 'payment', status (created|authorized|captured|
//       refunded|failed), captured, invoice_id, amount, currency, amount_refunded
// Nothing here creates, captures, refunds or changes anything. Fail-closed: any error →
// null / 'error' (the first grant then waits; it is never assumed).

/** Page size of the invoice lookup (Razorpay's documented maximum `count`). */
export const INVOICE_LOOKUP_PAGE_SIZE = 100

/**
 * The invoices of a subscription (server-side `subscription_id` filter, one page). null on any
 * error or a malformed response; 'incomplete' when the page is full (more may exist — a first
 * payment is then never decided from a partial list).
 */
export async function listSubscriptionInvoices(subscriptionId: string, opts: { deadlineAt?: number } = {}): Promise<ProviderInvoice[] | null | 'incomplete'> {
  const auth = authHeader()
  if (!auth || !subscriptionId) return null
  if (opts.deadlineAt != null && opts.deadlineAt - Date.now() <= 0) return null
  let res: Response
  try {
    res = await fetch(`${API_BASE}/invoices?subscription_id=${encodeURIComponent(subscriptionId)}&count=${INVOICE_LOOKUP_PAGE_SIZE}`, {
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
  if (!Array.isArray(o.items) || o.items.length > INVOICE_LOOKUP_PAGE_SIZE) return null
  if (o.count !== undefined && o.count !== o.items.length) return null
  const items: ProviderInvoice[] = []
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
      createdAt: numToMs(r.created_at),
      paidAt: numToMs(r.paid_at),
    })
  }
  return items.length === INVOICE_LOOKUP_PAGE_SIZE ? 'incomplete' : items
}

/** GET /v1/payments/:id → normalized payment, 'not_found' (404) or 'error'. */
export async function fetchPaymentEntity(paymentId: string, opts: { deadlineAt?: number } = {}): Promise<PaymentLookup> {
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
 * Production FirstPaymentVerifier: subscription (identity + plan) → its invoices → the selected
 * payment, decided by the PURE evaluateFirstPayment. At most three read-only GETs per call.
 */
export async function verifyFirstPaymentWithRazorpay(q: FirstPaymentQuery): Promise<FirstPaymentCheck> {
  const o = q.deadlineAt != null ? { deadlineAt: q.deadlineAt } : {}
  const snap = await fetchSubscriptionSnapshot(q.subscriptionId, o)
  if (!snap) return evaluateFirstPayment(q, null, null, null, Date.now())
  const invoices = await listSubscriptionInvoices(q.subscriptionId, o)
  const pid = selectFirstPaymentId(q, invoices)
  const payment = pid && Array.isArray(invoices) ? await fetchPaymentEntity(pid, o) : null
  return evaluateFirstPayment(q, snap, invoices, payment, Date.now())
}
