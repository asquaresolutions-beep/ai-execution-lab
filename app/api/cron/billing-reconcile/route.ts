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
import { fetchSubscriptionSnapshot } from '@/lib/billing/razorpay'
import { audit } from '@/lib/ai/audit'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  if (!isAuthorizedCron(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  try {
    const { scanned, healed, outcomes } = await reconcileDue(getStore(), fetchSubscriptionSnapshot, { limit: 200 })
    // Business-tier protection: plan conflicts are counted (response: aggregate counts only) and every
    // OPEN one is listed in one review warning for an authorized operator (error_reports + the server
    // log): internal account id, tiers, mode and time only, never customer, payment or secret data.
    const planConflicts = { open: 0, detected: 0, resolved: 0, auditPending: 0 }
    const review: Array<{ uid: string; mode: string; storedTier: string; seenTier: string | null; detectedAt: number; newlyDetected: boolean }> = []
    for (const o of outcomes) {
      if (o.healed) {
        await audit({ action: 'billing.reconcile', actor: 'system', subject: o.uid, ok: true, meta: { from: o.from, to: o.to } })
      }
      const c = o.conflictReport
      if (c?.state === 'open') {
        planConflicts.open++
        if (c.changedNow) planConflicts.detected++
        review.push({ uid: o.uid, mode: c.mode, storedTier: c.storedTier, seenTier: c.seenTier, detectedAt: c.detectedAt, newlyDetected: c.changedNow })
      } else if (c?.state === 'resolved') planConflicts.resolved++
      if (o.conflictAuditPending) planConflicts.auditPending++
    }
    if (review.length || planConflicts.auditPending) {
      await reportError('cron.billing_reconcile.plan_conflict', new Error('plan conflict: Razorpay plan id contradicts the stored tier (tier kept, paid access not extended; owner review)'), {
        severity: 'warning', meta: { ...planConflicts, accounts: review.slice(0, 50) },
      })
    }
    return NextResponse.json({ ok: true, scanned, healed, planConflicts })
  } catch (err) {
    await reportError('cron.billing_reconcile', err, { severity: 'error' })
    return NextResponse.json({ error: 'reconcile_failed' }, { status: 500 })
  }
}
