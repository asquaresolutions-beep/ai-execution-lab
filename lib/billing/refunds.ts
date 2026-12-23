// ─────────────────────────────────────────────────────────────────
// lib/billing/refunds.ts  (TrustSeal billing, Release 1, 2026-12-22: late refunds)
// A refund of a payment that supports paid access must not leave that access in place — and must
// never take away access the customer independently paid for.
//
// Sources (both signature-/credential-authenticated, both idempotent):
//   • webhook: refund.created / refund.processed / refund.failed (route verifies the signature first);
//   • reconcile sweep: for every verified payment whose period still supports access, the authoritative
//     refund list (GET /v1/payments/:id/refunds, read-only), bounded per run — a missed webhook is caught.
// Ledger: ts_billing_refunds/<refundId> — one row per refund; its status only moves forward
// (pending → processed | failed; a terminal status is never replaced), so duplicate and out-of-order
// events converge. The original payment / invoice identity is kept on every row.
//
// Policy (pure: applyRefundState), on the PROCESSED total of the payment's refunds:
//   • none processed (pending / failed only) → nothing changes (pending is never success, failed never revokes);
//   • FULL (processed ≥ the verified payment amount), renewal period of THIS subscription:
//       – the refunded period is the record's latest → paid-through restored to the period's recorded
//         previousEnd (proven at verification) with NO grace on it (model.ts refundRestoredEnd);
//       – a LATER verified period exists → kept unchanged (an older refund never rewinds it);
//       – the record no longer holds the period → nothing changes (recorded once);
//       – no proven restore point (evidence older than this field), an upgrade period (no automatic
//         Business → Pro), a first payment (no period identity), another subscription, or a later period
//         that is not verified → REVIEW (hold: no new paid period; access not shortened by guessing);
//   • PARTIAL (0 < processed < amount) → REVIEW (earned period not shortened; no new paid period while
//     open); partials reaching the full amount → handled as FULL, and the review is closed 'became_full'.
// Every change is ONE conditional commit of the subscription record (atomic.ts) — recomputed from the
// fresh record — and never extends a period. The 3-day grace is unchanged for all other dates.
// ─────────────────────────────────────────────────────────────────
import type { DocumentStore } from '@/lib/store/adapter'
import { randomUUID } from 'node:crypto'
import { SUBSCRIPTIONS, REFUNDS, PAYMENT_INDEX, REFUND_CHECKS, REFUND_PAYMENTS, AUDIT_LOG, GRACE_MS } from './model.ts'
import type { Subscription, PeriodEvidence, RefundCorrection, RefundReview } from './model.ts'
import { commitWithRetry, CommitContentionError } from './atomic.ts'
import { PERIOD_TOLERANCE_MS, refundReviewScope } from './period-payment.ts'
import { commitSubscription, indexVerifiedPayment, paymentIndexRow } from './writer.ts'
import { rotation, startSweepRun, saveSweepCursor } from './sweep-cursor.ts'

// ── (PR #138 N4/R1) several open refund reviews per record: none is ever discarded ─────────────────
/** Resolved entries kept in `refundReviews` (open ones are never dropped; they are bounded by the verified history). */
const RESOLVED_REVIEWS_KEPT = 10
type ReviewAt = { at: 'primary' } | { at: 'list'; i: number }

/** PURE: where the OPEN review of `paymentId` is on the record (null when none is open). */
export function locateOpenReview(sub: Subscription, paymentId: string): (ReviewAt & { r: RefundReview }) | null {
  const p = sub.refundReview
  if (p && p.resolvedAt == null && p.paymentId === paymentId) return { at: 'primary', r: p }
  const list = Array.isArray(sub.refundReviews) ? sub.refundReviews : []
  const i = list.findIndex((x) => x && x.resolvedAt == null && x.paymentId === paymentId)
  return i >= 0 ? { at: 'list', i, r: list[i] } : null
}

/** PURE: `sub` with review `r` stored — in place of the open review of its payment, else in the free primary slot, else appended. */
export function putReview(sub: Subscription, r: RefundReview, loc: ReviewAt | null = locateOpenReview(sub, r.paymentId)): Subscription {
  const list = Array.isArray(sub.refundReviews) ? [...sub.refundReviews] : []
  if (loc?.at === 'primary') return { ...sub, refundReview: r }
  if (loc?.at === 'list') { list[loc.i] = r; return { ...sub, refundReviews: list } }
  const p = sub.refundReview
  if (!p || p.resolvedAt != null) return { ...sub, refundReview: r }
  // the primary slot holds ANOTHER payment's open review: this one is kept beside it (never discarded)
  const kept = list.filter((x) => x && !(x.paymentId === r.paymentId && x.resolvedAt != null))
  const resolved = kept.filter((x) => x.resolvedAt != null)
  const drop = new Set(resolved.slice(0, Math.max(0, resolved.length - RESOLVED_REVIEWS_KEPT)))
  return { ...sub, refundReviews: [...kept.filter((x) => !drop.has(x)), r] }
}

export type RefundStatus = 'pending' | 'processed' | 'failed'
export interface RefundFact { refundId: string; paymentId: string; amount: number; currency: string | null; status: RefundStatus }
export type RefundListLookup = RefundFact[] | 'not_found' | 'error'
export type RefundFetcher = (paymentId: string) => Promise<RefundListLookup>

/** A refund webhook event (normalised; the route verified the signature and requires the event id). */
export interface RefundEvent { eventId: string; type: 'refund.created' | 'refund.processed' | 'refund.failed'; refund: RefundFact; invoiceId: string | null; createdAt: number | null }

/** Ledger row of one refund. */
export interface RefundLedgerRow {
  id: string
  refundId: string
  paymentId: string
  amount: number
  currency: string | null
  status: RefundStatus
  firstSeenAt: number
  updatedAt: number
  /** Where the status came from last: a signed webhook event or the authoritative refund list. */
  via: 'webhook' | 'reconcile'
  eventIds: string[]
  /** A later source reported a different terminal status (kept for review; the first terminal wins). */
  conflictingStatus?: RefundStatus | null
}

export type { PaymentIndexRow } from './writer.ts'
import type { PaymentIndexRow } from './writer.ts'

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const RANK: Record<RefundStatus, number> = { pending: 1, processed: 2, failed: 2 }

/** PURE: normalise a Razorpay refund entity (null if unusable). */
export function refundFactFrom(e: unknown): RefundFact | null {
  if (!e || typeof e !== 'object') return null
  const r = e as Record<string, unknown>
  const refundId = typeof r.id === 'string' ? r.id : null
  const paymentId = typeof r.payment_id === 'string' ? r.payment_id : null
  const amount = typeof r.amount === 'number' && Number.isInteger(r.amount) && r.amount > 0 ? r.amount : null
  const s = r.status
  const status: RefundStatus | null = s === 'processed' ? 'processed' : s === 'failed' ? 'failed' : s === 'pending' || s === 'created' ? 'pending' : null
  if (!refundId || !ID_RE.test(refundId) || !paymentId || !ID_RE.test(paymentId) || amount == null || !status) return null
  return { refundId, paymentId, amount, currency: typeof r.currency === 'string' ? r.currency : null, status }
}

/** PURE: parse a signed refund webhook body (null = not a supported refund event). */
export function parseRefundEvent(body: unknown, eventId: string): RefundEvent | null {
  if (!body || typeof body !== 'object' || !eventId) return null
  const b = body as Record<string, unknown>
  const type = b.event
  if (type !== 'refund.created' && type !== 'refund.processed' && type !== 'refund.failed') return null
  const payload = b.payload as Record<string, { entity?: unknown }> | undefined
  const fact = refundFactFrom(payload?.refund?.entity)
  if (!fact) return null
  // the event type is authoritative for the status it announces (an entity may lag)
  const status: RefundStatus = type === 'refund.processed' ? 'processed' : type === 'refund.failed' ? 'failed' : fact.status === 'pending' ? 'pending' : fact.status
  const pay = payload?.payment?.entity as Record<string, unknown> | undefined
  const createdAt = typeof b.created_at === 'number' ? b.created_at * 1000 : null
  return { eventId, type, refund: { ...fact, status }, invoiceId: pay && typeof pay.invoice_id === 'string' ? pay.invoice_id : null, createdAt }
}

/** PURE: merge a reported status into a ledger row (never regresses; the first terminal status wins). */
export function mergeRefundRow(prev: RefundLedgerRow | null, f: RefundFact, ctx: { now: number; via: 'webhook' | 'reconcile'; eventId?: string | null }): RefundLedgerRow {
  if (!prev) return { id: f.refundId, refundId: f.refundId, paymentId: f.paymentId, amount: f.amount, currency: f.currency, status: f.status, firstSeenAt: ctx.now, updatedAt: ctx.now, via: ctx.via, eventIds: ctx.eventId ? [ctx.eventId] : [], conflictingStatus: null }
  const eventIds = ctx.eventId && !prev.eventIds.includes(ctx.eventId) ? [...prev.eventIds, ctx.eventId].slice(-10) : prev.eventIds
  let status = prev.status, conflictingStatus = prev.conflictingStatus ?? null, via = prev.via, updatedAt = prev.updatedAt
  if (RANK[f.status] > RANK[prev.status]) { status = f.status; via = ctx.via; updatedAt = ctx.now }
  else if (RANK[f.status] === 2 && RANK[prev.status] === 2 && f.status !== prev.status) conflictingStatus = f.status
  return { ...prev, status, via, updatedAt, eventIds, conflictingStatus, amount: prev.amount, paymentId: prev.paymentId }
}

/** PURE: the refund totals of one payment. */
export interface RefundTotals { processed: number; pending: number; failed: number; refundIds: string[]; conflicting: boolean }
export function refundTotals(rows: RefundLedgerRow[], paymentId: string): RefundTotals {
  const t: RefundTotals = { processed: 0, pending: 0, failed: 0, refundIds: [], conflicting: false }
  for (const r of rows) {
    if (!r || r.paymentId !== paymentId) continue
    t.refundIds.push(r.refundId)
    if (r.status === 'processed') t.processed += r.amount
    else if (r.status === 'pending') t.pending += r.amount
    else t.failed += r.amount
    if (r.conflictingStatus) t.conflicting = true
  }
  t.refundIds.sort()
  return t
}

type Attribution =
  | { kind: 'period'; e: PeriodEvidence }
  | { kind: 'first'; amount: number; subscriptionId: string; invoiceId: string | null }
  | { kind: 'none' }

/** PURE: the verified evidence of `paymentId` on the record (history, latest, or first payment). */
export function attributePayment(sub: Subscription, paymentId: string): Attribution {
  const hist = Array.isArray(sub.verifiedPeriods) ? sub.verifiedPeriods : []
  const h = [...hist].reverse().find((x) => x && x.paymentId === paymentId)
  if (h) return { kind: 'period', e: h }
  if (sub.lastPeriodVerified?.paymentId === paymentId) return { kind: 'period', e: sub.lastPeriodVerified }
  const f = sub.firstPaymentVerified
  if (f && f.paymentId === paymentId) return { kind: 'first', amount: f.amount, subscriptionId: f.subscriptionId, invoiceId: f.invoiceId }
  return { kind: 'none' }
}

export type RefundOutcome =
  | 'no_processed_refund' | 'full_revoked' | 'full_later_period_kept' | 'full_already_superseded' | 'review_opened' | 'review_updated'
  | 'already_applied' | 'not_attributed' | 'review_other_open'

/**
 * PURE: the record after the PROCESSED refunds of `paymentId` (null = no change). Never extends a
 * period; never shortens one except the exact refunded latest renewal period back to its proven
 * restore point.
 */
export function applyRefundState(
  cur: Subscription,
  paymentId: string,
  t: RefundTotals,
  ctx: { now: number; source: 'webhook' | 'reconcile' },
): { next: Subscription | null; outcome: RefundOutcome; reason?: RefundReview['reason'] } {
  const att = attributePayment(cur, paymentId)
  if (att.kind === 'none') return { next: null, outcome: 'not_attributed' }
  // contradictory terminal statuses (processed vs failed) for one refund: never decided automatically
  if (t.processed <= 0 && !t.conflicting) return { next: null, outcome: 'no_processed_refund' }
  const corrections = Array.isArray(cur.refundCorrections) ? cur.refundCorrections : []
  const mine = corrections.filter((c) => c && c.paymentId === paymentId)
  if (mine.some((c) => c.kind !== 'review_kept')) return { next: null, outcome: 'already_applied' }
  // an operator's keep_access decision stands while the PROCESSED refund total of the payment is unchanged
  // (a new pending or failed refund attempt does not reopen it; any new processed refund raises the total)
  if (mine.some((c) => c.kind === 'review_kept' && c.refundedAmount === t.processed)) return { next: null, outcome: 'already_applied' }
  const amount = att.kind === 'period' ? att.e.amount : att.amount
  const subscriptionId = att.kind === 'period' ? att.e.subscriptionId : att.subscriptionId
  const invoiceId = att.kind === 'period' ? att.e.invoiceId : att.invoiceId
  const full = t.processed >= amount

  const review = (reason: RefundReview['reason']): { next: Subscription | null; outcome: RefundOutcome; reason: RefundReview['reason'] } => {
    // (PR #138 N4) the open review of THIS payment, wherever it is on the record; another payment's open
    // review never makes this one be dropped — both are kept and each holds what its own scope holds
    const loc = locateOpenReview(cur, paymentId)
    const r = loc?.r ?? null
    const periodStart = att.kind === 'period' ? att.e.periodStart : null, periodEnd = att.kind === 'period' ? att.e.periodEnd : null
    const base: RefundReview = {
      subscriptionId, paymentId, invoiceId: invoiceId ?? null, reason, refundedAmount: t.processed, paymentAmount: amount, refundIds: t.refundIds,
      periodStart, periodEnd, openedAt: r ? r.openedAt : ctx.now, source: ctx.source, resolvedAt: null, resolvedBy: null, resolution: null,
    }
    // (PR #138 R1) the scope never narrows on an update (a once subscription-wide review stays so)
    const scope = r && r.scope === 'subscription' ? 'subscription' : refundReviewScope(base)
    if (r && r.reason === reason && r.refundedAmount === t.processed && JSON.stringify(r.refundIds) === JSON.stringify(t.refundIds) && (r.scope ?? refundReviewScope(r)) === scope) return { next: null, outcome: 'already_applied', reason }
    const opened: RefundReview = { ...base, scope }
    return { next: { ...putReview(cur, opened, loc), updatedAt: ctx.now }, outcome: r ? 'review_updated' : 'review_opened', reason }
  }

  if (t.conflicting) return review('refund_status_conflict')
  if (!full) return review('partial_refund')
  if (att.kind === 'first') return review('first_payment_period_unknown')
  const e = att.e
  if (cur.razorpaySubscriptionId !== e.subscriptionId) return review('subscription_changed')
  const end = typeof cur.currentEnd === 'number' ? cur.currentEnd : null
  const correction = (kind: RefundCorrection['kind'], restoredEnd: number | null): RefundCorrection => ({
    paymentId, invoiceId: e.invoiceId, subscriptionId: e.subscriptionId, periodStart: e.periodStart, periodEnd: e.periodEnd, kind,
    paymentAmount: amount, refundedAmount: t.processed, refundIds: t.refundIds, restoredEnd, previousCurrentEnd: end, appliedAt: ctx.now, source: ctx.source,
  })
  // close an open partial review of this payment that has now become full
  const closeReview = (s: Subscription): Subscription => {
    const loc = locateOpenReview(s, paymentId)
    return loc ? putReview(s, { ...loc.r, resolvedAt: ctx.now, resolvedBy: 'system', resolution: 'became_full', refundedAmount: t.processed, refundIds: t.refundIds }, loc) : s
  }
  // period ends are compared with the same tolerance as period verification (Razorpay reports seconds)
  if (end == null || end < e.periodEnd - PERIOD_TOLERANCE_MS) {
    return { next: closeReview({ ...cur, refundCorrections: [...corrections, correction('full_already_superseded', null)].slice(-50), updatedAt: ctx.now }), outcome: 'full_already_superseded' }
  }
  if (end > e.periodEnd + PERIOD_TOLERANCE_MS) {
    // a later period: kept only if it is itself verified (an older refund never rewinds it)
    const near = (a: number | null | undefined, b: number) => typeof a === 'number' && Math.abs(a - b) <= PERIOD_TOLERANCE_MS
    const later = (Array.isArray(cur.verifiedPeriods) ? cur.verifiedPeriods : []).some((x) => x && x.subscriptionId === e.subscriptionId && x.paymentId !== paymentId && near(x.periodEnd, end) && x.periodStart >= e.periodEnd - PERIOD_TOLERANCE_MS)
      || (!!cur.lastPeriodVerified && cur.lastPeriodVerified.paymentId !== paymentId && near(cur.lastPeriodVerified.periodEnd, end) && cur.lastPeriodVerified.periodStart >= e.periodEnd - PERIOD_TOLERANCE_MS)
    if (!later) return review('attribution_unclear')
    return { next: closeReview({ ...cur, refundCorrections: [...corrections, correction('full_later_period_kept', null)].slice(-50), updatedAt: ctx.now }), outcome: 'full_later_period_kept' }
  }
  // the refunded period is the record's latest
  if (e.kind !== 'renewal') return review('attribution_unclear') // an upgrade period: no automatic Business → Pro
  if (typeof e.previousEnd !== 'number') return review('restore_point_unproven')
  if (e.tier !== cur.plan || (e.previousPlan != null && e.previousPlan !== cur.plan)) return review('attribution_unclear')
  const hist = (Array.isArray(cur.verifiedPeriods) ? cur.verifiedPeriods : []).filter((x) => x && x.paymentId !== paymentId)
  const prior = [...hist].reverse().find((x) => x.subscriptionId === e.subscriptionId && Math.abs(x.periodEnd - (e.previousEnd as number)) <= PERIOD_TOLERANCE_MS) ?? null
  const restored: Subscription = {
    ...cur,
    currentEnd: e.previousEnd,
    currentStart: typeof e.previousStart === 'number' ? e.previousStart : cur.currentStart,
    interval: e.previousInterval ?? cur.interval,
    razorpayPlanId: e.previousPlanId ?? cur.razorpayPlanId,
    lastPeriodVerified: prior,
    refundCorrections: [...corrections, correction('full_revoked', e.previousEnd)].slice(-50),
    updatedAt: ctx.now,
  }
  return { next: closeReview(restored), outcome: 'full_revoked' }
}

export { indexVerifiedPayment }

/** The account a payment belongs to: the index, else the records' verified evidence (bounded queries). */
async function accountOfPayment(store: DocumentStore, paymentId: string): Promise<string | null> {
  const ix = await store.get<PaymentIndexRow>(PAYMENT_INDEX, paymentId)
  if (ix?.data?.uid) return ix.data.uid
  for (const field of ['lastPeriodVerified.paymentId', 'firstPaymentVerified.paymentId']) {
    const rows = await store.query<Subscription>(SUBSCRIPTIONS, { where: [{ field, op: '==', value: paymentId }], limit: 2 })
    if (rows.length === 1) return rows[0].id
    if (rows.length > 1) return null // ambiguous: never guess (reported unattributed)
  }
  return null
}

/**
 * (PR #138 F5) The refund state of ONE payment as a single document, written in the same conditional
 * commit as every ledger row of that payment. The record correction reads it INSIDE its own conditional
 * commit and rewrites it there, so a concurrent ledger update (a new refund, a status change, a
 * conflicting status) forces a re-read: totals are never stale and a conflict flag is never lost.
 */
export interface RefundPaymentState {
  paymentId: string
  rows: Record<string, { amount: number; status: RefundStatus; conflictingStatus: RefundStatus | null }>
  updatedAt: number
  lastAppliedAt?: number | null
  /**
   * (PR #138 N1) Written by a renewal commit that granted a period on this payment (refund-guard.ts):
   * the grant was conditional on this document. `guardOnly` = created by that commit with no refund rows
   * (legacy ledger rows, if any, are still seeded into it as if it were absent).
   */
  renewalGuardAt?: number | null
  guardOnly?: boolean
}

/** PURE: a state document that stands for the payment's refunds (a guard-only one does not, for seeding). */
function realState(d: unknown): RefundPaymentState | null {
  const s = (d as RefundPaymentState | null) ?? null
  return s && !s.guardOnly ? s : null
}
/** PURE: `s` without the guard-only flag (once it holds ledger rows it is a real state document). */
function asReal(s: RefundPaymentState): RefundPaymentState {
  const { guardOnly: _g, ...rest } = s
  return rest
}
const MAX_REFUNDS_PER_PAYMENT = 100

/** PURE: the totals of a payment's refund state document (empty when absent). */
export function refundTotalsOf(state: RefundPaymentState | null | undefined, paymentId: string): RefundTotals {
  const rows = Object.entries(state?.rows ?? {}).map(([refundId, r]) => ({ refundId, paymentId, amount: r.amount, status: r.status, conflictingStatus: r.conflictingStatus } as RefundLedgerRow))
  return refundTotals(rows, paymentId)
}

/** Seed a missing state document from ledger rows written before it existed (legacy rows; bounded). */
async function seedPaymentState(store: DocumentStore, paymentId: string, now: number): Promise<RefundPaymentState> {
  const rows = (await store.query<RefundLedgerRow>(REFUNDS, { where: [{ field: 'paymentId', op: '==', value: paymentId }], limit: MAX_REFUNDS_PER_PAYMENT })).map((r) => r.data)
  const out: RefundPaymentState = { paymentId, rows: {}, updatedAt: now }
  for (const r of rows) if (r && r.paymentId === paymentId) out.rows[r.refundId] = { amount: r.amount, status: r.status, conflictingStatus: r.conflictingStatus ?? null }
  return out
}

/** Upsert ledger rows (one conditional commit per refund, with its payment's state; never regresses a status). */
async function recordRefunds(store: DocumentStore, facts: RefundFact[], ctx: { now: number; via: 'webhook' | 'reconcile'; eventId?: string | null }): Promise<void> {
  for (const f of facts) {
    const seed = realState((await store.get<RefundPaymentState>(REFUND_PAYMENTS, f.paymentId))?.data) ? null : await seedPaymentState(store, f.paymentId, ctx.now)
    await commitWithRetry(store, [{ collection: REFUNDS, id: f.refundId }, { collection: REFUND_PAYMENTS, id: f.paymentId }], ([d, a]) => {
      const prev = (d as RefundLedgerRow | null) ?? null
      if (prev && prev.paymentId !== f.paymentId) return { writes: [], result: null } // a refund id never moves to another payment
      const next = mergeRefundRow(prev, f, ctx)
      const guard = (a as RefundPaymentState | null) ?? null
      const state = realState(a) ?? (seed ? { ...(guard ?? {}), ...seed, rows: { ...(guard?.rows ?? {}), ...seed.rows } } : null) ?? guard ?? { paymentId: f.paymentId, rows: {}, updatedAt: ctx.now }
      const summary = { amount: next.amount, status: next.status, conflictingStatus: next.conflictingStatus ?? null }
      const known = state.rows[f.refundId]
      const stateChanged = !a || !realState(a) || !known || known.status !== summary.status || known.conflictingStatus !== summary.conflictingStatus || known.amount !== summary.amount
      if (!known && Object.keys(state.rows).length >= MAX_REFUNDS_PER_PAYMENT) throw new Error('billing refund ledger: too many refunds for one payment (owner review)')
      const writes: Array<{ collection: string; id: string; data: object }> = []
      if (JSON.stringify(next) !== JSON.stringify(prev)) writes.push({ collection: REFUNDS, id: f.refundId, data: next })
      if (stateChanged) writes.push({ collection: REFUND_PAYMENTS, id: f.paymentId, data: { ...asReal(state), rows: { ...state.rows, [f.refundId]: summary }, updatedAt: ctx.now } })
      return { writes, result: null }
    }, { label: 'refund.ledger' })
  }
}

export interface RefundProcessResult {
  paymentId: string
  outcome: RefundOutcome | 'authoritative_unavailable' | 'commit_conflict'
  reason?: RefundReview['reason']
  /** The authoritative refund list could not be read (the ledger's signed facts were used). */
  authoritative: boolean
  uid: string | null
}

/**
 * Process the refunds of one payment: ledger (signed event facts and/or the authoritative list) →
 * attribution → ONE conditional commit of the record (applyRefundState over the fresh record) → audit.
 */
export async function processPaymentRefunds(
  store: DocumentStore,
  paymentId: string,
  opts: { now?: number; source: 'webhook' | 'reconcile'; event?: RefundEvent | null; fetchRefunds?: RefundFetcher | null },
): Promise<RefundProcessResult> {
  const now = opts.now ?? Date.now()
  if (opts.event) await recordRefunds(store, [opts.event.refund], { now, via: 'webhook', eventId: opts.event.eventId })
  let authoritative = false
  if (opts.fetchRefunds) {
    let list: RefundListLookup
    try { list = await opts.fetchRefunds(paymentId) } catch { list = 'error' }
    if (Array.isArray(list)) {
      authoritative = true
      await recordRefunds(store, list.filter((f) => f.paymentId === paymentId), { now, via: 'reconcile' })
    }
  }
  // legacy ledger rows without a state document: seed it once (create-only, conditional)
  if (!realState((await store.get<RefundPaymentState>(REFUND_PAYMENTS, paymentId))?.data)) {
    const seed = await seedPaymentState(store, paymentId, now)
    if (Object.keys(seed.rows).length) {
      await commitWithRetry(store, [{ collection: REFUND_PAYMENTS, id: paymentId }], ([a]) => (realState(a) ? { writes: [], result: null } : { writes: [{ collection: REFUND_PAYMENTS, id: paymentId, data: { ...asReal({ ...((a as RefundPaymentState | null) ?? {}), ...seed }), rows: { ...((a as RefundPaymentState | null)?.rows ?? {}), ...seed.rows } } }], result: null }), { label: 'refund.state_seed' })
    }
  }
  const uid = await accountOfPayment(store, paymentId)
  if (!uid) {
    const t0 = refundTotalsOf((await store.get<RefundPaymentState>(REFUND_PAYMENTS, paymentId))?.data, paymentId)
    await markChecked(store, paymentId, now, t0, 'not_attributed')
    return { paymentId, outcome: 'not_attributed', authoritative, uid: null }
  }
  let outcome: RefundOutcome = 'no_processed_refund'
  let reason: RefundReview['reason'] | undefined
  let t: RefundTotals = refundTotalsOf(null, paymentId)
  // (PR #138 F8) the audit entry is written IN the correction's commit (create-only id unique per call):
  // a correction is never stored without its audit, and an audit never claims an uncommitted correction
  const auditId = `billing-refund:${paymentId}:${now}:${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
  try {
    const c = await commitSubscription<{ outcome: RefundOutcome; reason?: RefundReview['reason']; t: RefundTotals }>(store, uid, (cur, [stateDoc, auditDoc]) => {
      // (PR #138 F5) totals from the payment's state document read in THIS commit (re-read on conflict)
      const state = (stateDoc as RefundPaymentState | null) ?? null
      const tt = refundTotalsOf(state, paymentId)
      if (!cur) return { next: null, result: { outcome: 'not_attributed', t: tt } }
      const r = applyRefundState(cur, paymentId, tt, { now, source: opts.source })
      if (!r.next) return { next: null, result: { outcome: r.outcome, reason: r.reason, t: tt } }
      const extra: Array<{ collection: string; id: string; data: object }> = []
      if (state) extra.push({ collection: REFUND_PAYMENTS, id: paymentId, data: { ...state, lastAppliedAt: now } })
      if (!auditDoc) {
        extra.push({ collection: AUDIT_LOG, id: auditId, data: {
          ts: now, action: 'billing.refund_applied', actor: 'system', subject: uid, ok: true,
          meta: { paymentId, outcome: r.outcome, reason: r.reason ?? null, refundedAmount: tt.processed, refundIds: tt.refundIds, source: opts.source, authoritative,
            currentEnd: typeof r.next.currentEnd === 'number' ? r.next.currentEnd : null },
        } })
      }
      return { next: r.next, result: { outcome: r.outcome, reason: r.reason, t: tt }, extra }
    }, { label: 'refund.apply', extraRefs: [{ collection: REFUND_PAYMENTS, id: paymentId }, { collection: AUDIT_LOG, id: auditId }] })
    outcome = c.result?.outcome ?? 'no_processed_refund'
    reason = c.result?.reason
    if (c.result?.t) t = c.result.t
  } catch (e) {
    if (e instanceof CommitContentionError) return { paymentId, outcome: 'commit_conflict', authoritative, uid }
    throw e
  }
  await markChecked(store, paymentId, now, t, outcome)
  return { paymentId, outcome, ...(reason ? { reason } : {}), authoritative, uid }
}

interface RefundCheckRow { paymentId: string; lastCheckedAt: number; processed: number; pending: number; outcome: string }
async function markChecked(store: DocumentStore, paymentId: string, now: number, t: RefundTotals, outcome: string): Promise<void> {
  try { await store.set<RefundCheckRow>(REFUND_CHECKS, paymentId, { paymentId, lastCheckedAt: now, processed: t.processed, pending: t.pending, outcome }) } catch { /* bookkeeping only */ }
}

export const REFUND_RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const SWEEP_STATUSES = ['active', 'past_due', 'cancelled', 'halted'] as const

export interface RefundSweep { examined: number; checked: number; revoked: number; reviews: number; laterKept: number; pendingOnly: number; unavailable: number; conflicts: number; skippedRecent: number; /** (PR #138 F3) due payments left for the next run (deadline or limit) */ deferred: number; /** (PR #138 F4) payment-index rows repaired from record evidence */ indexRepaired: number; /** (PR #138 N5) 1 when the rotation wrapped to the start in this run (a full pass completed) */ wrapped: number }

/** (PR #138 N5) the durable cursor of the refund sweep (lib/billing/sweep-cursor.ts). */
export const REFUND_SWEEP = 'refunds'

type SweepEvidence = { paymentId: string; end: number | null; ix: PaymentIndexRow | null }
/** PURE: the verified payments of one record whose period still supports access at `now`. */
function sweepEvidence(s: Subscription, now: number): SweepEvidence[] {
  const ev: SweepEvidence[] = []
  for (const e of [...(Array.isArray(s.verifiedPeriods) ? s.verifiedPeriods : []), ...(s.lastPeriodVerified ? [s.lastPeriodVerified] : [])]) if (e?.paymentId) ev.push({ paymentId: e.paymentId, end: e.periodEnd, ix: paymentIndexRow(s, e) })
  const f = s.firstPaymentVerified
  if (f?.paymentId) ev.push({ paymentId: f.paymentId, end: typeof s.currentEnd === 'number' ? s.currentEnd : null,
    ix: { paymentId: f.paymentId, uid: s.accountId ?? s.id, subscriptionId: f.subscriptionId, kind: 'first', invoiceId: f.invoiceId ?? null, periodStart: null, periodEnd: null, amount: f.amount, verifiedAt: f.verifiedAt } })
  return ev.filter((x) => x.end != null && x.end + GRACE_MS >= now && ID_RE.test(x.paymentId))
}

/**
 * Reconcile sweep: re-check the refunds of every verified payment whose period still supports access
 * (period end + grace not passed), each payment at most once per REFUND_RECHECK_INTERVAL_MS, at most
 * `limit` provider reads per run, until the shared cron deadline. Aggregate counts only.
 * (PR #138 N5) Durable, rotating progress over ALL subscriptions (sweep-cursor.ts): pages of
 * `pageLimit` records in ascending id order, resuming right after the last record whose due payments
 * were all handled — never a fixed first page, so a missed webhook of any record is eventually caught.
 * A record left part-way (deadline or limit) is resumed first next run; its payments already re-checked
 * are skipped as recent, so nothing is checked twice and nothing is skipped.
 */
export async function reconcileRefunds(store: DocumentStore, fetchRefunds: RefundFetcher, opts: { now?: number; limit?: number; pageLimit?: number; maxRecords?: number; deadlineAt?: number; clock?: () => number } = {}): Promise<RefundSweep> {
  const now = opts.now ?? Date.now()
  const limit = opts.limit ?? 50
  const pageLimit = Math.max(1, opts.pageLimit ?? 500)
  // bounded execution: at most this many records are scanned per run (the rest: next run, from the cursor)
  const maxRecords = Math.max(1, opts.maxRecords ?? pageLimit * SWEEP_STATUSES.length)
  let scanned = 0
  const clock = opts.clock ?? Date.now
  const out: RefundSweep = { examined: 0, checked: 0, revoked: 0, reviews: 0, laterKept: 0, pendingOnly: 0, unavailable: 0, conflicts: 0, skippedRecent: 0, deferred: 0, indexRepaired: 0, wrapped: 0 }
  // paymentId → the index row its record's own evidence implies (null when two records claim it within
  // this run's scan: never guessed); handled payments are not re-checked twice in one run
  const candidates = new Map<string, PaymentIndexRow | null>()
  const handled = new Set<string>()
  const run: string[] = []
  const sweepRun = await startSweepRun(store, REFUND_SWEEP)
  const rot = rotation<Subscription>(store, SUBSCRIPTIONS, sweepRun.start, pageLimit)
  let cursor = sweepRun.start, stopped = false
  const statuses = new Set<string>(SWEEP_STATUSES)

  for (let page = await rot.next(); page.length && !stopped; page = stopped ? [] : await rot.next()) {
    const rows = page.map((row) => ({ id: row.id, s: { ...row.data, id: row.data?.id ?? row.id } as Subscription }))
    // the page's candidates first (a payment claimed by two records of the page is never indexed)
    for (const { s } of rows) {
      if (!statuses.has(s.status)) continue
      for (const x of sweepEvidence(s, now)) {
        const prev = candidates.get(x.paymentId)
        candidates.set(x.paymentId, prev === undefined ? x.ix : prev && x.ix && prev.uid === x.ix.uid ? prev : null)
      }
    }
    for (const { id, s } of rows) {
      if (stopped) break // nothing is read after the stop: the next run resumes at the cursor
      if (!statuses.has(s.status)) { cursor = id; continue }
      if (scanned >= maxRecords) { stopped = true; break }
      scanned++
      out.examined++
      const due: Array<[string, number]> = []
      for (const x of sweepEvidence(s, now)) {
        if (handled.has(x.paymentId)) continue
        handled.add(x.paymentId)
        const ix = candidates.get(x.paymentId)
        // (PR #138 F4) a payment-index row lost after its record committed is repaired from the record's
        // own verified evidence (create-only; a payment two records claim is never indexed by guessing)
        if (ix) {
          const have = await store.get<PaymentIndexRow>(PAYMENT_INDEX, x.paymentId)
          if (!have) { try { if (await store.create(PAYMENT_INDEX, x.paymentId, ix)) out.indexRepaired++ } catch { /* retried next run */ } }
        }
        const c = await store.get<RefundCheckRow>(REFUND_CHECKS, x.paymentId)
        const last = c?.data?.lastCheckedAt ?? 0
        // a payment last found unattributed is re-checked at once (its index may have been repaired above)
        if (now - last < REFUND_RECHECK_INTERVAL_MS && c?.data?.outcome !== 'not_attributed') { out.skippedRecent++; continue }
        due.push([x.paymentId, last])
      }
      due.sort((a, b) => a[1] - b[1])
      let finished = true
      for (const [pid] of due) {
        // (PR #138 F3) the shared cron deadline / the per-run provider-read limit: this record and the
        // rest are left for the next run, which resumes at this record (N5)
        if ((opts.deadlineAt != null && clock() >= opts.deadlineAt) || run.length >= limit) { stopped = true; finished = false; out.deferred++; continue }
        run.push(pid)
        const r = await processPaymentRefunds(store, pid, { now, source: 'reconcile', fetchRefunds })
        out.checked++
        if (!r.authoritative) out.unavailable++
        if (r.outcome === 'full_revoked') out.revoked++
        else if (r.outcome === 'review_opened' || r.outcome === 'review_updated' || r.outcome === 'review_other_open') out.reviews++
        else if (r.outcome === 'full_later_period_kept') out.laterKept++
        else if (r.outcome === 'commit_conflict') out.conflicts++
      }
      if (finished) cursor = id
    }
  }
  if (rot.wrapped) out.wrapped = 1
  await saveSweepCursor(store, REFUND_SWEEP, { ...sweepRun, passes: sweepRun.passes + out.wrapped }, cursor, now)
  // pending-only payments (processed nothing yet) are counted from the ledger bookkeeping
  for (const pid of run) {
    const c = await store.get<RefundCheckRow>(REFUND_CHECKS, pid)
    if (c?.data && c.data.pending > 0 && c.data.processed === 0) out.pendingOnly++
  }
  return out
}

/**
 * Operator resolution of an open refund review (behind lib/billing/operator-access.ts; the route is
 * disabled). keep_access: the review is closed, the earned period is kept, new periods verify again.
 * revoke_period: for a FULL refund of the record's latest renewal period whose restore point is
 * recorded, the same restore as applyRefundState; otherwise refused (no guessing). ONE conditional commit.
 */
export async function resolveRefundReview(
  store: DocumentStore,
  req: { uid: string; paymentId: string; resolution: 'keep_access' | 'revoke_period'; operator: string; reason: string },
  opts: { now?: number } = {},
): Promise<{ status: 'resolved' | 'refused'; refusal?: 'invalid_request' | 'no_open_review' | 'cannot_revoke' }> {
  const now = opts.now ?? Date.now()
  // (PR #138 R1) the operator is the VERIFIED individual Firebase identity (operator-access.ts
  // authenticateOperator: `fb-<uid>`), never a caller-supplied name
  if (!req || !/^[A-Za-z0-9_-]{1,128}$/.test(req.uid) || !ID_RE.test(req.paymentId) || (req.resolution !== 'keep_access' && req.resolution !== 'revoke_period')
    || !/^fb-[A-Za-z0-9_-]{1,61}$/.test(req.operator ?? '') || typeof req.reason !== 'string' || req.reason.trim().length < 3 || req.reason.length > 500) return { status: 'refused', refusal: 'invalid_request' }
  // (PR #138 F8) the resolution's audit entry is written in the same conditional commit as the record;
  // (R1) a refused request is audited too (request, decision and outcome), in a commit of its own read
  const auditId = `billing-refund-review:${req.paymentId}:${now}:${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
  const auditOf = (outcome: 'resolved' | 'no_open_review' | 'cannot_revoke', next: Subscription | null, r: RefundReview | null, auditDoc: Record<string, unknown> | null) => (auditDoc ? [] : [{ collection: AUDIT_LOG, id: auditId, data: {
    ts: now, action: outcome === 'resolved' ? 'billing.refund_review_resolved' : 'billing.refund_review_refused', actor: `operator:${req.operator}`, subject: req.uid, ok: outcome === 'resolved',
    meta: { paymentId: req.paymentId, resolution: req.resolution, reason: req.reason.trim(), outcome,
      review: r ? { reason: r.reason, scope: r.scope ?? refundReviewScope(r), openedAt: r.openedAt, periodStart: r.periodStart ?? null, periodEnd: r.periodEnd ?? null, refundedAmount: r.refundedAmount } : null,
      currentEnd: next && typeof next.currentEnd === 'number' ? next.currentEnd : null },
  } }])
  const audited = (next: Subscription, auditDoc: Record<string, unknown> | null, r: RefundReview) => auditOf('resolved', next, r, auditDoc)
  const c = await commitSubscription<'resolved' | 'no_open_review' | 'cannot_revoke'>(store, req.uid, (cur, [auditDoc]) => {
    // (PR #138 N4) the open review of THIS payment, wherever it is (the primary slot or the further reviews)
    const loc = cur ? locateOpenReview(cur, req.paymentId) : null
    if (!cur || !loc) return { next: null, result: 'no_open_review', extra: cur ? auditOf('no_open_review', null, null, auditDoc) : [] }
    const r = loc.r
    const closed: RefundReview = { ...r, resolvedAt: now, resolvedBy: `operator:${req.operator}`, resolution: req.resolution }
    if (req.resolution === 'keep_access') {
      // recorded as a correction so later refund passes keep the decision (until the refunds change)
      const att = attributePayment(cur, req.paymentId)
      const kept: RefundCorrection = {
        paymentId: req.paymentId, invoiceId: r.invoiceId ?? null, subscriptionId: r.subscriptionId,
        periodStart: att.kind === 'period' ? att.e.periodStart : null, periodEnd: att.kind === 'period' ? att.e.periodEnd : null,
        kind: 'review_kept', paymentAmount: r.paymentAmount ?? 0, refundedAmount: r.refundedAmount, refundIds: [...r.refundIds].sort(),
        restoredEnd: null, previousCurrentEnd: typeof cur.currentEnd === 'number' ? cur.currentEnd : null, appliedAt: now, source: 'operator',
      }
      const list = Array.isArray(cur.refundCorrections) ? cur.refundCorrections : []
      const kn = { ...putReview(cur, closed, loc), refundCorrections: [...list, kept].slice(-50), updatedAt: now }
      return { next: kn, result: 'resolved', extra: audited(kn, auditDoc, r) }
    }
    // revoke only where the automatic rule itself would (a full refund of the latest renewal period
    // with a recorded restore point); everything else needs a deliberate manual correction (never a
    // guessed restore date). Other payments' reviews are untouched.
    const t: RefundTotals = { processed: r.refundedAmount, pending: 0, failed: 0, refundIds: r.refundIds, conflicting: false }
    const others = Array.isArray(cur.refundReviews) ? cur.refundReviews : []
    const stripped: Subscription = loc.at === 'primary' ? { ...cur, refundReview: null } : { ...cur, refundReviews: others.filter((_, j) => j !== loc.i) }
    const forced = applyRefundState({ ...stripped, refundCorrections: (Array.isArray(cur.refundCorrections) ? cur.refundCorrections : []).filter((x) => !(x && x.paymentId === req.paymentId && x.kind === 'review_kept')) }, req.paymentId, t, { now, source: 'reconcile' })
    if (forced.outcome !== 'full_revoked' || !forced.next) return { next: null, result: 'cannot_revoke', extra: auditOf('cannot_revoke', null, r, auditDoc) }
    const rn = loc.at === 'primary' ? { ...forced.next, refundReview: closed } : { ...forced.next, refundReviews: others.map((x, j) => (j === loc.i ? closed : x)) }
    return { next: rn, result: 'resolved', extra: audited(rn, auditDoc, r) }
  }, { label: 'refund.review_resolve', extraRefs: [{ collection: AUDIT_LOG, id: auditId }] })
  if (c.result !== 'resolved') return { status: 'refused', refusal: c.result ?? 'no_open_review' }
  return { status: 'resolved' }
}
