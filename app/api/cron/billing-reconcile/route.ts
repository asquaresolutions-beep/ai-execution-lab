// ─────────────────────────────────────────────────────────────────
// GET /api/cron/billing-reconcile  (asq-trustseal-billing-b2-3)
// Scheduled reconciliation: heals subscription drift from missed/delayed/dropped
// Razorpay webhooks by reading the authoritative snapshot. Authenticated via
// CRON_SECRET (isAuthorizedCron). Idempotent + fail-closed — see lib/billing/
// reconcile.ts. Audits every healed account; never mutates on a fetch failure.
// ─────────────────────────────────────────────────────────────────
import { NextResponse } from 'next/server'
import { isAuthorizedCron } from '@/lib/cron-auth'
import { getStore } from '@/lib/store/adapter'
import { reconcileDue } from '@/lib/billing/reconcile'
import { fetchSubscriptionSnapshot, findSubscriptionByOperation, cancelSubscription, verifyFirstPaymentWithRazorpay } from '@/lib/billing/razorpay'
import { audit } from '@/lib/ai/audit'
import { reportError } from '@/lib/observability/errors'
import { storeReviewWarning } from '@/lib/billing/review-warnings'

export const dynamic = 'force-dynamic'

/** No audit write is started after this point of the invocation (maxDuration is 60 s). */
const REPORT_DEADLINE_MS = 55_000
/** At most this many warning entries are written (the count of omitted ones is kept). */
const MAX_WARNINGS = 50

export async function GET(req: Request) {
  if (!isAuthorizedCron(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const t0 = Date.now()

  try {
    // CR-2: the finder lets reconcile recover a reactivation whose create response was
    // lost (lookup by notes.op), so no second subscription is ever needed.
    // CodeRabbit 8cd2e60 I1/X2/O1 + 5ddb5cc R2-6/R2-7: the sweep is bounded (45 s budget, one
    // shared deadline for provider calls), resumable (singleton checkpoint with a cursor + retry
    // list), single-run (lease), and isolates every account.
    const { scanned, healed, outcomes, errors, truncated, locked, completedCycle, retryOverflow } = await reconcileDue(getStore(), fetchSubscriptionSnapshot, { limit: 50, finder: findSubscriptionByOperation, cancel: cancelSubscription, report: storeReviewWarning, verifyFirstPayment: verifyFirstPaymentWithRazorpay })
    if (locked) return NextResponse.json({ ok: true, locked: true })

    // CodeRabbit R2-8: reporting is BOUNDED. Audits of healed accounts are written while time
    // remains; every review warning (and any heal not audited in time) goes into ONE coalesced
    // report — a single store write however many accounts are affected. Warnings are derived
    // from account state, so an unresolved one is raised again by the next run.
    const reportDeadline = t0 + REPORT_DEADLINE_MS
    const unaudited: string[] = []
    const warnings: Array<Record<string, unknown>> = []
    for (const o of outcomes) {
      if (o.healed) {
        // CodeRabbit R4-2: an adoption is audited atomically WITH its commit (lib/billing/reconcile.ts);
        // a second entry here would duplicate it.
        // CodeRabbit PR136 (architecture, minor): an ordinary heal is audited atomically WITH its commit
        // (o.audited) — this fallback only covers outcomes that were not.
        if (o.replacement !== 'adopted' && !o.audited) {
          if (Date.now() < reportDeadline) {
            await audit({ action: 'billing.reconcile', actor: 'system', subject: o.uid, ok: true, meta: { from: o.from, to: o.to, ...(o.unmappedPlan ? { unmappedPlan: true } : {}), ...(o.replacement ? { replacement: o.replacement } : {}) } })
          } else {
            unaudited.push(o.uid)
          }
        }
      }
      // Identity guard refusals, unmapped plan ids, replacement problems, unresolved checkout
      // retirements, failed replays and per-account errors are never silent.
      const retireIssue = !!o.retirePending && (o.retirePending.pending > 0 || o.retirePending.paid.length > 0)
      // a replay that could not run at all (CodeRabbit R3-4: returned with the heal, no longer thrown)
      const replayIssue = (o.deferredReplay?.failed ?? 0) > 0 || !!o.deferredReplay?.error
      // CodeRabbit R4-3: a review warning of a replayed row that could not be stored (kept pending, retried)
      const reviewIssue = (o.deferredReplay?.reviewsUnreported ?? 0) > 0
      // first-payment evidence: a first paid grant refused (held, not verifiable yet, or retries used up)
      const firstPaymentIssue = !!o.firstPayment && o.firstPayment.outcome !== 'verified'
      if (o.skipped === 'identity_mismatch' || o.unmappedPlan || o.replacement === 'mismatch' || o.skipped === 'replacement_unknown' || o.replacement === 'retire_unresolved' || o.skipped === 'error' || retireIssue || replayIssue || reviewIssue || firstPaymentIssue) {
        const what = o.skipped === 'error' ? 'account reconcile failed (isolated; retried next run)'
          : firstPaymentIssue ? (o.firstPayment?.outcome === 'mismatch' ? 'first payment contradicts the plan (held; no paid plan granted)'
            : o.firstPayment?.outcome === 'exhausted' ? 'first payment still unverified after the bounded retries (no paid plan granted; manual review)'
              : 'first payment not verified with Razorpay yet (no paid plan granted; retried next run)')
          : o.skipped === 'identity_mismatch' ? 'snapshot identity mismatch (skipped)'
          : o.replacement === 'mismatch' ? 'replacement subscription identity mismatch (not adopted)'
            : o.replacement === 'retire_unresolved' ? 'expired replacement could not be retired at Razorpay yet (kept, retried)'
            : o.skipped === 'replacement_unknown' ? 'replacement status unknown (old subscription left untouched)'
              : retireIssue ? 'unpaid checkout retirement unresolved / possibly paid (blocks new checkouts)'
                : replayIssue ? 'deferred event replay failed (retried next run)'
                  : reviewIssue ? 'review warning of a replayed deferred event not stored yet (kept pending, retried next run)'
                  : 'unmapped Razorpay plan id'
        warnings.push({ uid: o.uid, what, skipped: o.skipped ?? null, replacement: o.replacement ?? null, reason: o.replacementReason ?? null, error: o.error ?? o.deferredReplay?.error ?? null, retirePending: o.retirePending ?? null, firstPayment: o.firstPayment ?? null })
      }
    }
    if (warnings.length || unaudited.length || truncated || retryOverflow.length) {
      await reportError('cron.billing_reconcile.review', new Error(`${warnings.length} account(s) need review${truncated ? '; budget reached before a full cycle (continues next run)' : ''}`), {
        severity: 'warning',
        meta: {
          warnings: warnings.slice(0, MAX_WARNINGS),
          omittedWarnings: Math.max(0, warnings.length - MAX_WARNINGS),
          unaudited,
          truncated,
          scanned,
          // R2-13: failures beyond the retry cap are NOT queued for priority retry
          retryOverflow,
        },
      })
    }
    return NextResponse.json({ ok: true, scanned, healed, errors, truncated, completedCycle, ...(retryOverflow.length ? { retryOverflow: retryOverflow.length } : {}) })
  } catch (err) {
    await reportError('cron.billing_reconcile', err, { severity: 'error' })
    return NextResponse.json({ error: 'reconcile_failed' }, { status: 500 })
  }
}
