// ─────────────────────────────────────────────────────────────────
// lib/billing/review-warnings.ts  (billing-safety, CodeRabbit R4-3)
// The DURABLE store of review warnings found while a deferred billing event is replayed by the
// reconcile cron, /billing/reactivate or /billing/subscribe — i.e. BEFORE Razorpay redelivers it.
//
// Same record as the webhook route's own review warnings (scope 'webhook.razorpay.review', the
// same idempotency key review:<eventId>:<reason>), written create-if-absent: concurrent or repeated
// reports of one (event, reason) produce ONE record, and a changed reason gets its own. Returns
// true ONLY once the record is stored, so the ledger marker is never set before persistence
// (lib/billing/writer.ts processDeferredEvents). No new collection, field or index.
// ─────────────────────────────────────────────────────────────────
import { reportError } from '@/lib/observability/errors'
import { reviewWarningKey } from './writer.ts'
import type { ReviewWarning } from './writer.ts'

export async function storeReviewWarning(w: ReviewWarning): Promise<boolean> {
  const id = await reportError('webhook.razorpay.review', new Error(`${w.reason} (reported by the ${w.via} of event ${w.eventId})`), {
    severity: 'warning',
    // CodeRabbit R5-4: planId as in the webhook route's own review warnings (free-form meta; no new field)
    meta: { eventId: w.eventId, type: w.type, subscriptionId: w.subscriptionId, planId: w.planId, review: w.reason, via: w.via },
    dedupeKey: reviewWarningKey(w.eventId, w.reason),
  })
  return id !== ''
}
