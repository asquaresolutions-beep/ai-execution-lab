// ─────────────────────────────────────────────────────────────────
// lib/billing/refund-guard.ts  (TrustSeal billing, Release 1 — PR #138 N1, 2026-12-23)
// A renewal is verified on a provider read made BEFORE its conditional commit. A refund of that very
// payment can land in between (payment read → refund processed → renewal commit). So the commit that
// grants a new paid period also reads the payment's refund state document (refunds.ts
// RefundPaymentState, written in the same conditional commit as every ledger row of the payment) and
// decides on it:
//   • any PENDING or PROCESSED refund, or contradictory refund statuses → the period is NOT granted
//     (pending 'payment_refund_detected', retried; the provider read then reports the refund);
//   • the state document is rewritten (or created, guard-only) in the granting commit itself, so a
//     ledger update racing the commit fails its precondition → re-read → re-decided on fresh evidence.
// The hold is audited (create-only, one entry per account + payment) so the refund stays attributable.
// Legacy ledger rows written before the state document existed are checked before the commit.
// ─────────────────────────────────────────────────────────────────
import type { DocumentStore } from '@/lib/store/adapter'
import { REFUNDS, REFUND_PAYMENTS, AUDIT_LOG } from './model.ts'
import type { Subscription } from './model.ts'
import type { PeriodCheck } from './period-payment.ts'
import type { DocRef } from './atomic.ts'

export const REFUND_DETECTED = 'payment_refund_detected'
const PAY_RE = /^[A-Za-z0-9_-]{1,64}$/

type StateRow = { amount?: unknown; status?: unknown; conflictingStatus?: unknown }
type StateDoc = { paymentId?: unknown; rows?: Record<string, StateRow> | null; guardOnly?: boolean } & Record<string, unknown>

/** PURE: does a refund row block a grant (pending, processed, or a contradictory status)? */
function rowBlocks(r: StateRow | null | undefined): boolean {
  if (!r || typeof r !== 'object') return false
  return r.status === 'pending' || r.status === 'processed' || (r.conflictingStatus != null && r.conflictingStatus !== '')
}

/** PURE: does the payment's refund state document show refund activity that blocks a grant? */
export function refundStateBlocks(doc: Record<string, unknown> | null | undefined): boolean {
  const rows = (doc as StateDoc | null | undefined)?.rows
  if (!rows || typeof rows !== 'object') return false
  return Object.values(rows).some(rowBlocks)
}

/** The verified payment ids of a memo (each one a candidate for a grant). */
function verifiedPayments(memo: Map<string, PeriodCheck>): Array<[string, string]> {
  const out: Array<[string, string]> = []
  for (const [k, c] of memo) if (c && c.status === 'verified' && typeof c.evidence?.paymentId === 'string' && PAY_RE.test(c.evidence.paymentId)) out.push([k, c.evidence.paymentId])
  return out
}

/** Deterministic audit id of one renewal held for a refund (create-only: one per account + payment). */
export function refundHoldAuditId(uid: string, paymentId: string): string {
  return `billing-renewal-refund-held:${uid}:${paymentId}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 200)
}

/** The documents a granting commit must read: each verified payment's refund state and its hold audit. */
export function refundGuardRefs(memo: Map<string, PeriodCheck> | null | undefined, uid: string): DocRef[] {
  const ids = new Set(verifiedPayments(memo ?? new Map()).map(([, p]) => p))
  return [...ids].flatMap((id) => [{ collection: REFUND_PAYMENTS, id }, { collection: AUDIT_LOG, id: refundHoldAuditId(uid, id) }])
}

/**
 * Before the commit: a verified payment with LEGACY ledger rows (no state document yet, or only a
 * guard-only one) that show refund activity is held. A store failure here fails closed (held).
 */
export async function preloadLegacyRefunds(store: DocumentStore, memo: Map<string, PeriodCheck>): Promise<void> {
  for (const [key, pid] of verifiedPayments(memo)) {
    try {
      const st = await store.get<StateDoc>(REFUND_PAYMENTS, pid)
      if (st && !st.data?.guardOnly) continue // the in-commit read decides on it
      const rows = await store.query<StateRow & { paymentId?: string }>(REFUNDS, { where: [{ field: 'paymentId', op: '==', value: pid }], limit: 100 })
      if (rows.some((r) => r.data?.paymentId === pid && rowBlocks(r.data))) memo.set(key, { status: 'unavailable', reason: REFUND_DETECTED })
    } catch {
      memo.set(key, { status: 'unavailable', reason: 'refund_state_unreadable' })
    }
  }
}

/** PURE (inside the commit): the memo with every verified check whose payment shows refund activity held. */
export function guardMemo(memo: Map<string, PeriodCheck>, refs: DocRef[], docs: Array<Record<string, unknown> | null>): { memo: Map<string, PeriodCheck>; held: string[] } {
  const out = new Map(memo)
  const held: string[] = []
  for (const [key, pid] of verifiedPayments(memo)) {
    const i = refs.findIndex((r) => r.collection === REFUND_PAYMENTS && r.id === pid)
    // a payment whose state document was not read in this commit is never granted (fail closed)
    if (i < 0 || refundStateBlocks(docs[i])) { out.set(key, { status: 'unavailable', reason: i < 0 ? 'refund_state_unread' : REFUND_DETECTED }); if (i >= 0) held.push(pid) }
  }
  return { memo: out, held }
}

/**
 * PURE (inside the commit): the writes that make a grant conditional on the refund state it read, and
 * the audit of a hold. `granted` = the record's verified payment when this commit grants a period.
 */
export function refundGuardWrites(
  next: Subscription | null,
  granted: boolean,
  held: string[],
  uid: string,
  refs: DocRef[],
  docs: Array<Record<string, unknown> | null>,
  now: number,
): Array<{ collection: string; id: string; data: object }> {
  const writes: Array<{ collection: string; id: string; data: object }> = []
  const pid = granted ? next?.lastPeriodVerified?.paymentId : null
  if (pid) {
    const i = refs.findIndex((r) => r.collection === REFUND_PAYMENTS && r.id === pid)
    if (i >= 0) {
      const d = docs[i]
      writes.push({ collection: REFUND_PAYMENTS, id: pid, data: d ? { ...d, renewalGuardAt: now } : { paymentId: pid, rows: {}, updatedAt: now, guardOnly: true, renewalGuardAt: now } })
    }
  }
  for (const h of held) {
    const aid = refundHoldAuditId(uid, h)
    const i = refs.findIndex((r) => r.collection === AUDIT_LOG && r.id === aid)
    if (i >= 0 && !docs[i]) {
      const p = next?.periodPending
      writes.push({ collection: AUDIT_LOG, id: aid, data: {
        ts: now, action: 'billing.renewal_refund_held', actor: 'system', subject: uid, ok: false,
        meta: { paymentId: h, subscriptionId: p?.subscriptionId ?? null, kind: p?.kind ?? null, periodStart: p?.periodStart ?? null, periodEnd: p?.periodEnd ?? null },
      } })
    }
  }
  return writes
}

/** PURE: a hold's pending marker names the refunded payment (attributable on reconciliation). */
export function markHeldPayment(next: Subscription, held: string[]): Subscription {
  const p = next.periodPending
  if (!p || p.reason !== REFUND_DETECTED || held.length !== 1 || p.paymentId) return next
  return { ...next, periodPending: { ...p, paymentId: held[0] } }
}
