// ─────────────────────────────────────────────────────────────────
// lib/billing/razorpay.ts  (asq-trustseal-billing-b2-3)
// Minimal Razorpay REST client — READ-ONLY snapshot fetch for reconciliation.
// Deliberately NOT a full client: no subscription creation, no cancel/update, no
// checkout. Those belong to B3. Server-only (uses the secret key); returns a
// normalized RazorpaySnapshot or null (fail-closed) so the reconcile service never
// downgrades local state on a transient API failure.
// ─────────────────────────────────────────────────────────────────
import type { RazorpaySnapshot } from '@/lib/billing/webhook'

const API_BASE = 'https://api.razorpay.com/v1'

const numToMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
/** Per-request timeout for Razorpay calls (a webhook/cron must not hang on the API). */
const RAZORPAY_TIMEOUT_MS = 10_000

/** GET /subscriptions/:id → normalized snapshot, or null on missing config / non-OK / error. */
export async function fetchSubscriptionSnapshot(subscriptionId: string): Promise<RazorpaySnapshot | null> {
  const keyId = process.env.RAZORPAY_KEY_ID
  const keySecret = process.env.RAZORPAY_KEY_SECRET
  if (!keyId || !keySecret || !subscriptionId) return null

  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64')
  let res: Response
  try {
    res = await fetch(`${API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Basic ${auth}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS),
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
  }
}

export type FindByOperationResult =
  | { status: 'found'; subscriptionId: string; shortUrl: string | null }
  | { status: 'not_found' }
  | { status: 'error' }

/**
 * CR-2 recovery: find the subscription a reactivation created for `operationId`
 * (stamped in notes.op) when the create response was lost. Uses the documented
 * GET /v1/subscriptions filters only (plan_id, from, count ≤ 100, skip) and matches
 * notes.op AND notes.uid. Reads at most 5 pages. Never creates or mutates anything.
 */
export async function findSubscriptionByOperation(q: { planId: string; uid: string; operationId: string; sinceMs: number }): Promise<FindByOperationResult> {
  const auth = authHeader()
  if (!auth || !q.planId || !q.operationId) return { status: 'error' }
  const from = Math.max(0, Math.floor(q.sinceMs / 1000))
  for (let page = 0; page < 5; page++) {
    const url = `${API_BASE}/subscriptions?plan_id=${encodeURIComponent(q.planId)}&from=${from}&count=100&skip=${page * 100}`
    let res: Response
    try {
      res = await fetch(url, { headers: { Authorization: auth }, cache: 'no-store', signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS) })
    } catch {
      return { status: 'error' }
    }
    if (!res.ok) return { status: 'error' }
    let j: { items?: Array<Record<string, unknown>> }
    try { j = (await res.json()) as { items?: Array<Record<string, unknown>> } } catch { return { status: 'error' } }
    const items = Array.isArray(j.items) ? j.items : []
    for (const it of items) {
      const notes = it.notes && typeof it.notes === 'object' ? (it.notes as Record<string, unknown>) : null
      if (notes && notes.op === q.operationId && notes.uid === q.uid && typeof it.id === 'string') {
        return { status: 'found', subscriptionId: it.id, shortUrl: str(it.short_url) }
      }
    }
    if (items.length < 100) return { status: 'not_found' }
  }
  return { status: 'not_found' }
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
export async function createSubscription(opts: { planId: string; uid: string; totalCount: number; operationId?: string }): Promise<CreatedSubscription | null> {
  const auth = authHeader()
  if (!auth || !opts.planId || !opts.uid) return null
  // CR-2: Razorpay documents no idempotency key for subscription creation, so the
  // reactivation flow stamps its own operation id into notes.op (≤15 notes allowed):
  // webhooks then carry it (correlation before the id is stored locally) and a create
  // whose response was lost can be FOUND by listing instead of creating a duplicate.
  const body = JSON.stringify({
    plan_id: opts.planId,
    total_count: opts.totalCount,
    customer_notify: 1,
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
