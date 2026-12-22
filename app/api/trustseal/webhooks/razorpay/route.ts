// ─────────────────────────────────────────────────────────────────
// POST /api/trustseal/webhooks/razorpay  (asq-trustseal-billing-b2)
// Razorpay subscription webhook sink. Verifies the signature over the RAW body,
// dedupes by event id, applies the pure state machine, persists, and audits.
//
// Security:
//   • raw-body HMAC verification (req.text() BEFORE JSON.parse)
//   • timingSafeEqual signature check (in verifyRazorpaySignature)
//   • invalid signature → 401 (no state change); missing secret → 503
//   • fail-closed: a processing error → 500 (Razorpay retries; the event row stays
//     processed=false so the retry re-runs), never a silent success
//   • unsupported events → ACK 200 with NO mutation
//   • replayed (already-processed) events → ACK 200 no-op
//
// Writes happen ONLY via lib/billing/writer.ts. The only Razorpay API calls are the READ-ONLY
// renewal / upgrade payment verification (verifyPeriodPaymentWithRazorpay: subscription, invoices,
// payment) made when an event would extend an earned paid period; without verified evidence the
// earned period is kept and the event is a review item.
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { getStore } from '@/lib/store/adapter'
import { verifyRazorpaySignature, parseRazorpayEvent, auditActionFor } from '@/lib/billing/webhook'
import { persistEventOnce, applyAndUpsert, markProcessed } from '@/lib/billing/writer'
import { verifyPeriodPaymentWithRazorpay, fetchPaymentRefunds } from '@/lib/billing/razorpay'
import { parseRefundEvent, processPaymentRefunds } from '@/lib/billing/refunds'
import { BILLING_EVENTS } from '@/lib/billing/model'
import { audit } from '@/lib/ai/audit'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || ''
  if (!secret) return NextResponse.json({ error: 'webhook_not_configured' }, { status: 503 })

  // Raw body FIRST — signature is computed over the exact bytes Razorpay signed.
  const rawBody = await req.text()
  const signature = req.headers.get('x-razorpay-signature') || ''
  if (!verifyRazorpaySignature(rawBody, signature, secret)) {
    return NextResponse.json({ error: 'invalid_signature' }, { status: 401 })
  }

  let body: unknown
  try { body = JSON.parse(rawBody) } catch { return NextResponse.json({ error: 'bad_json' }, { status: 400 }) }

  // Reject events with no idempotency key — an empty id would collide all events
  // onto one doc and silently drop every event after the first (audit finding F1).
  const eventId = req.headers.get('x-razorpay-event-id') || ''
  if (!eventId) return NextResponse.json({ error: 'missing_event_id' }, { status: 400 })

  // Late refunds (2026-12-22): refund.created / .processed / .failed — signature already verified above.
  // Recorded idempotently per refund id; the payment's authoritative refund list is re-read; the record
  // is corrected by one conditional commit (lib/billing/refunds.ts). Never extends a period.
  const refund = parseRefundEvent(body, eventId)
  if (refund) {
    const store = getStore()
    try {
      const seen = await store.get<{ processed?: boolean }>(BILLING_EVENTS, eventId)
      if (seen?.data?.processed) return NextResponse.json({ ok: true, duplicate: true })
      await store.set(BILLING_EVENTS, eventId, { id: eventId, type: refund.type, refundId: refund.refund.refundId, paymentId: refund.refund.paymentId, amount: refund.refund.amount, status: refund.refund.status, receivedAt: Date.now(), processed: false })
      const r = await processPaymentRefunds(store, refund.refund.paymentId, { source: 'webhook', event: refund, fetchRefunds: fetchPaymentRefunds })
      if (r.outcome === 'commit_conflict') throw new Error('refund commit did not complete (contention); Razorpay will retry')
      if (r.outcome === 'review_opened' || r.outcome === 'review_updated' || r.outcome === 'review_other_open' || r.outcome === 'not_attributed' || r.outcome === 'full_revoked') {
        await reportError('webhook.razorpay.refund', new Error(r.outcome === 'full_revoked' ? 'refund: the refunded paid period was revoked (restored to the previous earned date, no grace)' : 'refund: review needed (access not shortened by guessing; no new paid period while open)'), {
          severity: 'warning', meta: { eventId, outcome: r.outcome, reason: r.reason ?? null, subject: r.uid, authoritative: r.authoritative },
        })
      }
      await store.update(BILLING_EVENTS, eventId, { processed: true, result: `refund:${r.outcome}` })
      return NextResponse.json({ ok: true, refund: true })
    } catch (err) {
      await reportError('webhook.razorpay.refund', err, { severity: 'error' })
      return NextResponse.json({ error: 'processing_failed' }, { status: 500 })
    }
  }

  const event = parseRazorpayEvent(body, eventId)
  if (!event) return NextResponse.json({ ok: true, ignored: true }) // unsupported → ACK, no mutation

  const store = getStore()
  try {
    // Surface unmapped events (no notes.uid) — they cannot be applied and would
    // otherwise no-op silently (audit finding F2). Still persisted for the trail.
    if (!event.uid) {
      await reportError('webhook.razorpay.unmapped', new Error('subscription event missing notes.uid'), {
        severity: 'warning',
        meta: { eventId: event.eventId, type: event.type, subscriptionId: event.subscriptionId },
      })
    }

    const digest = createHash('sha256').update(rawBody, 'utf8').digest('hex')
    const { firstSeen } = await persistEventOnce(store, event, digest)
    if (!firstSeen) return NextResponse.json({ ok: true, duplicate: true }) // replay → no-op

    const { applied, previousStatus, nextStatus, planConflict, conflictOnly, periodVerification } = await applyAndUpsert(store, event, { verifyPeriodPayment: verifyPeriodPaymentWithRazorpay })
    // Business-tier protection: a newly recorded plan conflict is a review item for an authorized
    // operator (error_reports + server log; internal ids and tiers only). The public response is unchanged.
    const conflictReview = planConflict?.state === 'open'
    if (conflictReview) {
      await reportError('webhook.razorpay.review', new Error('plan conflict: the plan id contradicts the stored tier (tier kept, paid access not extended; owner review)'), {
        severity: 'warning',
        meta: { reason: 'plan_conflict', eventId: event.eventId, subject: event.uid, mode: planConflict.mode, storedTier: planConflict.storedTier, seenTier: planConflict.seenTier, detectedAt: planConflict.detectedAt },
      })
    }
    // Renewal / upgrade payment verification: an unverified extension is a review item (internal ids,
    // kind and reason only; never customer, payment amounts or secrets). The earned period was kept.
    const periodReview = !!periodVerification && periodVerification.outcome !== 'verified'
    if (periodReview) {
      await reportError('webhook.razorpay.review', new Error('period unverified: paid period not extended without verified payment evidence (earned period kept; owner review)'), {
        severity: 'warning',
        meta: { reason: 'period_unverified', eventId: event.eventId, subject: event.uid, outcome: periodVerification.outcome, kind: periodVerification.kind ?? null, detail: periodVerification.reason ?? null, ...(periodVerification.review ? { review: periodVerification.review } : {}) },
      })
    }
    await markProcessed(store, event.eventId, (applied ? `applied:${nextStatus}` : 'noop') + (conflictReview ? ';review=plan_conflict' : '') + (periodReview ? ';review=period_unverified' : ''))

    // A write that only recorded the plan conflict is not a status transition (its own audit entry is
    // billing.plan_conflict), so no billing.renew / activate entry is written for it.
    // An unverified extension (earned period kept, marker only) is not a renewal either.
    if (applied && nextStatus !== 'none' && !conflictOnly && !(periodReview && previousStatus === nextStatus)) {
      const action = auditActionFor(previousStatus, nextStatus)
      if (action) {
        await audit({
          action,
          actor: 'public:razorpay',
          subject: event.uid ?? event.subscriptionId,
          ok: true,
          meta: { eventId: event.eventId, type: event.type, previousStatus, nextStatus },
        })
      }
    }
    return NextResponse.json({ ok: true, applied, status: nextStatus })
  } catch (err) {
    // Fail-closed: surface a 5xx so Razorpay retries; the event row remains
    // processed=false, so the retry re-processes (applyTransition stays idempotent).
    await reportError('webhook.razorpay', err, { severity: 'error' })
    return NextResponse.json({ error: 'processing_failed' }, { status: 500 })
  }
}
