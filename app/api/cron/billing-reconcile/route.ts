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
import { fetchSubscriptionSnapshot, findSubscriptionByOperation, cancelSubscription } from '@/lib/billing/razorpay'
import { audit } from '@/lib/ai/audit'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  if (!isAuthorizedCron(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  try {
    // CR-2: the finder lets reconcile recover a reactivation whose create response was
    // lost (lookup by notes.op), so no second subscription is ever needed.
    // CodeRabbit 8cd2e60 I1/X2/O1: the sweep is bounded (45 s budget inside maxDuration 60),
    // resumable (singleton checkpoint with a cursor + retry list), single-run (lease), and
    // isolates every account (one failure never aborts the sweep).
    const { scanned, healed, outcomes, errors, truncated, locked, completedCycle } = await reconcileDue(getStore(), fetchSubscriptionSnapshot, { limit: 50, finder: findSubscriptionByOperation, cancel: cancelSubscription })
    if (locked) return NextResponse.json({ ok: true, locked: true })
    for (const o of outcomes) {
      if (o.healed) {
        await audit({ action: 'billing.reconcile', actor: 'system', subject: o.uid, ok: true, meta: { from: o.from, to: o.to, ...(o.unmappedPlan ? { unmappedPlan: true } : {}), ...(o.replacement ? { replacement: o.replacement } : {}) } })
      }
      // Identity guard refusals, unmapped plan ids, replacement problems, unresolved checkout
      // retirements and per-account errors are never silent.
      const retireIssue = !!o.retirePending && (o.retirePending.pending > 0 || o.retirePending.paid.length > 0)
      if (o.skipped === 'identity_mismatch' || o.unmappedPlan || o.replacement === 'mismatch' || o.skipped === 'replacement_unknown' || o.replacement === 'retire_unresolved' || o.skipped === 'error' || retireIssue || (o.deferredReplay?.failed ?? 0) > 0) {
        const what = o.skipped === 'error' ? 'account reconcile failed (isolated; retried next run)'
          : o.skipped === 'identity_mismatch' ? 'snapshot identity mismatch (skipped)'
          : o.replacement === 'mismatch' ? 'replacement subscription identity mismatch (not adopted)'
            : o.replacement === 'retire_unresolved' ? 'expired replacement could not be retired at Razorpay yet (kept, retried)'
            : o.skipped === 'replacement_unknown' ? 'replacement status unknown (old subscription left untouched)'
              : retireIssue ? 'unpaid checkout retirement unresolved / possibly paid (blocks new checkouts)'
                : (o.deferredReplay?.failed ?? 0) > 0 ? 'deferred event replay failed (retried next run)'
                  : 'unmapped Razorpay plan id'
        await reportError('cron.billing_reconcile.review', new Error(what), {
          severity: 'warning',
          meta: { uid: o.uid, skipped: o.skipped ?? null, replacement: o.replacement ?? null, reason: o.replacementReason ?? null, error: o.error ?? null, retirePending: o.retirePending ?? null },
        })
      }
    }
    if (truncated) await reportError('cron.billing_reconcile.truncated', new Error('reconcile budget reached before a full cycle (continues next run)'), { severity: 'warning', meta: { scanned } })
    return NextResponse.json({ ok: true, scanned, healed, errors, truncated, completedCycle })
  } catch (err) {
    await reportError('cron.billing_reconcile', err, { severity: 'error' })
    return NextResponse.json({ error: 'reconcile_failed' }, { status: 500 })
  }
}
