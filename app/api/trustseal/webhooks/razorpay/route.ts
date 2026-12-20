// ─────────────────────────────────────────────────────────────────
// POST /api/trustseal/webhooks/razorpay  (asq-trustseal-billing-b2)
// Razorpay subscription webhook sink. Verifies the signature over the RAW body,
// dedupes by event id, applies the pure state machine, persists, and audits.
//
// Security:
//   • raw-body HMAC verification (req.text() BEFORE JSON.parse)
//   • timingSafeEqual signature check (in verifyRazorpaySignature)
//   • invalid signature → 401 (no state change); missing secret → 503
//   • fail-closed: a processing error → 500 so Razorpay retries; redelivery RESUMES FROM THE
//     DURABLE LEDGER (the event row may hold only a receipt, or — if a commit landed but its
//     response was lost — the completed transition, which is then a duplicate), never a
//     silent success
//   • unsupported events → ACK 200 with NO mutation
//   • replayed (already-processed) events → ACK 200 no-op
//   • price guard (2026-12-19): a payment whose currency is not INR, or whose amount contradicts
//     the configured plan, resolves to no plan identity → no tier granted, review warning
//   • PAY-1 (2026-12-19): the payload's payment is also checked against the price of the tier the
//     record would be GRANTED (incl. a stored tier kept for the same plan id); a refused first
//     payment is held (paymentHold), so neither a later event nor the daily cron re-grants it
//   • first-payment evidence (2026-12-19): a FIRST paid grant (never-paid record, or an adopted
//     replacement) is made only on a first payment VERIFIED with Razorpay (read-only: subscription
//     identity + plan, its paid invoice, the captured payment — exact price, INR). Not verifiable
//     yet → no grant, durable firstPaymentPending + review warning, bounded retries (later events,
//     daily cron). Payload amounts / ids alone never grant.
//   • CR-3: the subscription transition and the ledger row (processed=true) commit
//     in ONE atomic conditional commit (processSubscriptionEvent); concurrent
//     deliveries re-read and re-decide instead of overwriting each other. If the
//     bounded retries are exhausted NOTHING is written, the row stays unprocessed
//     and we answer 500 so Razorpay redelivers.
//
// Writes happen ONLY via lib/billing/writer.ts. Razorpay calls are read-only GETs: one to confirm
// an ambiguous event (plan change / downgrade), and the first-payment verification above.
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { getStore } from '@/lib/store/adapter'
import { verifyRazorpaySignature, parseRazorpayEvent, auditActionFor, isReviewDecision } from '@/lib/billing/webhook'
import { processSubscriptionEvent, markReviewReported } from '@/lib/billing/writer'
import { fetchSubscriptionSnapshot, verifyFirstPaymentWithRazorpay } from '@/lib/billing/razorpay'
import { priceCheckedResolver } from '@/lib/billing/plans'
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
    // Durable receipt + fresh-state decision + ONE atomic commit of the subscription
    // change and the ledger row (result records WHY a refused event was a no-op,
    // e.g. noop:stale_subscription). A replay of a processed event is a duplicate.
    // CodeRabbit I6/I12: a plan change or an active → past_due/halted downgrade is confirmed
    // against Razorpay's current state first (read-only GET); stale events are not applied.
    const { duplicate, applied, previousStatus, nextStatus, decision, unmappedPlan, paymentMismatch, paymentUnverified, deferred, pendingReview, pendingReviews } = await processSubscriptionEvent(store, event, digest, { confirm: fetchSubscriptionSnapshot, resolvePlan: priceCheckedResolver(event), verifyFirstPayment: verifyFirstPaymentWithRazorpay })
    // CodeRabbit M14: a warning recorded with the original commit but never reported (lost
    // response → retry → duplicate) is reported now, exactly once.
    // CodeRabbit R4-3: EVERY pending reason is reported (a row can carry several — e.g. a reason that
    // changed while an earlier one was still unstored), each marked only once its own warning is stored.
    // CodeRabbit R5-1: a reason that cannot be stored never stops the others — every pending reason is
    // attempted; the delivery is answered retryable afterwards if any of them is still not stored.
    if (duplicate && pendingReview) {
      let unstored = false
      for (const reason of pendingReviews ?? [pendingReview]) {
        const reportId = await reportError('webhook.razorpay.review', new Error(`${reason} (reported on redelivery)`), {
          severity: 'warning',
          meta: { eventId: event.eventId, type: event.type, subscriptionId: event.subscriptionId, planId: event.planId, review: reason },
          // R2-11 / CodeRabbit R3-6: idempotent per event AND reason — concurrent redeliveries create ONE
          // warning, while a changed reason for the same event gets its own (never suppressed)
          dedupeKey: reviewKey(event.eventId, reason),
        })
        // CodeRabbit R3-5: marked reported ONLY once the warning is stored; otherwise the marker is
        // kept and Razorpay is asked to redeliver (non-2xx) until it is.
        if (!reportId) { unstored = true; continue }
        try { await markReviewReported(store, event.eventId, undefined, reason) } catch { /* stored; a later duplicate re-marks it (deduplicated) */ }
      }
      if (unstored) return reviewNotRecorded()
    }
    if (duplicate) return NextResponse.json({ ok: true, duplicate: true }) // replay → no-op

    // Cases a human must look at (CR-2): a second subscription charging while the stored
    // one still renews (possible double charge), an event of an unknown subscription
    // (never adopted; kept durably as 'deferred'), an expected replacement whose
    // operation/plan/account does not match (never adopted), or a plan id with no
    // configured tier (applied as plan 'free' — no entitlement granted).
    // CodeRabbit R3-5: a warning that could NOT be stored is never marked reported. The committed
    // ledger row keeps it pending (`;review=` marker, or the 'deferred' row itself) and the
    // response is non-2xx, so Razorpay redelivers and the warning is reported then.
    // CodeRabbit R4-3: a deferred row is marked too (`deferred:<reason>;reported`) — its reason stays
    // recorded and is carried by any later replay/redelivery, so a cron or checkout replay that
    // processes it first neither loses an unstored warning nor repeats a stored one.
    let reviewLost = false
    // the same reason the ledger marker records (`;review=<reason>`), so a redelivery deduplicates with it
    const current = paymentMismatch ? 'payment_mismatch' : paymentUnverified ? 'payment_unverified' : (decision && isReviewDecision(decision)) || unmappedPlan ? (unmappedPlan ? 'unmapped_plan' : String(decision)) : null
    // CodeRabbit R5-2: ONLY the reasons the committed ledger row still holds as NOT stored — this delivery's
    // own reason (added by the commit when new) and every reason carried from an earlier delivery (R4-3).
    // A reason already stored and marked is never reported again, so a store outage cannot turn an
    // already-recorded warning into a retry. `current` only words the message.
    const reasons = pendingReviews ?? []
    for (const reason of reasons) {
      const reportId = await reportError('webhook.razorpay.review', new Error(reason !== current ? `${reason} (carried from an earlier delivery)` : paymentMismatch ? 'payment amount or currency does not match the plan price (no paid plan granted)' : paymentUnverified ? 'first payment not verified with Razorpay yet (no paid plan granted; retried by later events and the daily cron)' : unmappedPlan ? 'unmapped Razorpay plan id' : `subscription event refused: ${decision}`), {
        severity: 'warning',
        meta: { eventId: event.eventId, type: event.type, subscriptionId: event.subscriptionId, planId: event.planId, decision, review: reason, deferred: deferred === true },
        dedupeKey: reviewKey(event.eventId, reason),
      })
      if (!reportId) { reviewLost = true; continue }
      try { await markReviewReported(store, event.eventId, undefined, reason) } catch { /* stored; a later duplicate re-marks it (deduplicated) */ }
    }
    // Kept durably for later correlation (not applied, not discarded) — acknowledged once its warning is stored.
    if (deferred) return reviewLost ? reviewNotRecorded() : NextResponse.json({ ok: true, deferred: true, decision })

    // CodeRabbit R4-2: an adoption is audited atomically with its commit (lib/billing/writer.ts).
    if (applied && nextStatus !== 'none' && decision !== 'adopt_replacement') {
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
    // the transition is committed and audited; only its warning is outstanding → redelivery reports it
    if (reviewLost) return reviewNotRecorded()
    return NextResponse.json({ ok: true, applied, status: nextStatus })
  } catch (err) {
    // Fail-closed: surface a 5xx so Razorpay retries. Redelivery resumes from the durable
    // ledger: a receipt-only row is processed again; a transition whose commit landed (response
    // lost) is found processed and acknowledged as a duplicate (CodeRabbit R2-12).
    // Includes ConcurrencyExhaustedError and ProviderConfirmationError (nothing written by them).
    await reportError('webhook.razorpay', err, { severity: 'error' })
    return NextResponse.json({ error: 'processing_failed' }, { status: 500 })
  }
}

/**
 * Dedupe key of a review warning: one record per (event, reason). CodeRabbit R3-6: keyed by the
 * event id alone, a redelivery whose reason CHANGED (e.g. unexpected_subscription → concurrent_
 * subscription once the stored subscription renews again) was silently deduplicated away.
 */
function reviewKey(eventId: string, reason: string): string {
  return `review:${eventId}:${reason}`
}

/**
 * CodeRabbit R3-5: the event is durably committed but its review warning could not be stored.
 * A non-2xx makes Razorpay redeliver; the redelivery (a duplicate, or a re-processed deferred row)
 * reports the still-pending warning. Nothing is applied twice (the ledger makes it idempotent).
 */
function reviewNotRecorded(): Response {
  return NextResponse.json({ error: 'review_not_recorded', retryable: true }, { status: 500 })
}
