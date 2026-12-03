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
    const { scanned, healed, outcomes } = await reconcileDue(getStore(), fetchSubscriptionSnapshot, { limit: 200, finder: findSubscriptionByOperation, cancel: cancelSubscription })
    for (const o of outcomes) {
      if (o.healed) {
        await audit({ action: 'billing.reconcile', actor: 'system', subject: o.uid, ok: true, meta: { from: o.from, to: o.to, ...(o.unmappedPlan ? { unmappedPlan: true } : {}), ...(o.replacement ? { replacement: o.replacement } : {}) } })
      }
      // Identity guard refusals, unmapped plan ids and replacement problems are never silent.
      if (o.skipped === 'identity_mismatch' || o.unmappedPlan || o.replacement === 'mismatch' || o.skipped === 'replacement_unknown' || o.replacement === 'retire_unresolved') {
        const what = o.skipped === 'identity_mismatch' ? 'snapshot identity mismatch (skipped)'
          : o.replacement === 'mismatch' ? 'replacement subscription identity mismatch (not adopted)'
            : o.replacement === 'retire_unresolved' ? 'expired replacement could not be retired at Razorpay yet (kept, retried)'
            : o.skipped === 'replacement_unknown' ? 'replacement status unknown (old subscription left untouched)'
              : 'unmapped Razorpay plan id'
        await reportError('cron.billing_reconcile.review', new Error(what), {
          severity: 'warning',
          meta: { uid: o.uid, skipped: o.skipped ?? null, replacement: o.replacement ?? null, reason: o.replacementReason ?? null },
        })
      }
    }
    return NextResponse.json({ ok: true, scanned, healed })
  } catch (err) {
    await reportError('cron.billing_reconcile', err, { severity: 'error' })
    return NextResponse.json({ error: 'reconcile_failed' }, { status: 500 })
  }
}
