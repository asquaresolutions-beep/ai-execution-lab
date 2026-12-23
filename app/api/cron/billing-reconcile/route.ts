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
import { reconcileDue, recoverOperatorOps, CRON_ACCOUNTS_BUDGET_MS, CRON_REFUNDS_BUDGET_MS } from '@/lib/billing/reconcile'
import { fetchSubscriptionSnapshot, verifyPeriodPaymentWithRazorpay, fetchPaymentRefunds } from '@/lib/billing/razorpay'
import { reconcileRefunds } from '@/lib/billing/refunds'
import { audit } from '@/lib/ai/audit'
import { reportError } from '@/lib/observability/errors'
import type { PeriodReviewDetail } from '@/lib/billing/period-payment'

export const dynamic = 'force-dynamic'
// (PR #138 F3) one shared deadline inside the function's 60 s maxDuration (vercel.json), see
// lib/billing/reconcile.ts CRON_ACCOUNTS_BUDGET_MS / CRON_REFUNDS_BUDGET_MS.

export async function GET(req: Request) {
  if (!isAuthorizedCron(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const startedAt = Date.now()
  const incomplete: string[] = []
  try {
    const { scanned, healed, outcomes, deferred } = await reconcileDue(getStore(), fetchSubscriptionSnapshot, { limit: 200, verifyPeriodPayment: verifyPeriodPaymentWithRazorpay, deadlineAt: startedAt + CRON_ACCOUNTS_BUDGET_MS })
    if (deferred) incomplete.push('accounts_deferred')
    // Business-tier protection: plan conflicts are counted (response: aggregate counts only) and every
    // OPEN one is listed in one review warning for an authorized operator (error_reports + the server
    // log): internal account id, tiers, mode and time only, never customer, payment or secret data.
    const planConflicts = { open: 0, detected: 0, resolved: 0, auditPending: 0 }
    // Renewal / upgrade payment verification: aggregate counts; unverified accounts are one review warning.
    const periodVerification = { verified: 0, pending: 0, mismatch: 0, exhausted: 0 }
    // Stage 1: each entry also carries the review detail — subscription id, plan id, affected period,
    // paid-through date, attempt count, last attempt, next scheduled recheck, pending reason (no customer data)
    const periodReview: Array<{ uid: string; outcome: string; kind: string | null; reason: string | null } & Partial<PeriodReviewDetail>> = []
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
      const pv = o.periodVerification
      if (pv) {
        periodVerification[pv.outcome]++
        if (pv.outcome !== 'verified') periodReview.push({ uid: o.uid, outcome: pv.outcome, kind: pv.kind ?? null, reason: pv.reason ?? null, ...(pv.review ?? {}) })
      }
    }
    if (periodReview.length) {
      await reportError('cron.billing_reconcile.period_unverified', new Error('period unverified: paid period not extended without verified payment evidence (earned period kept; owner review)'), {
        severity: 'warning', meta: { ...periodVerification, accounts: periodReview.slice(0, 50) },
      })
    }
    if (review.length || planConflicts.auditPending) {
      await reportError('cron.billing_reconcile.plan_conflict', new Error('plan conflict: Razorpay plan id contradicts the stored tier (tier kept, paid access not extended; owner review)'), {
        severity: 'warning', meta: { ...planConflicts, accounts: review.slice(0, 50) },
      })
    }
    // Commit contention (nothing written for those accounts; the next run retries) is an operator warning.
    const contended = outcomes.filter((o) => o.skipped === 'commit_conflict').length
    if (contended) {
      await reportError('cron.billing_reconcile.commit_conflict', new Error('billing commit did not complete after bounded retries (nothing written; retried next run)'), { severity: 'warning', meta: { accounts: contended } })
    }
    // Late refunds (2026-12-22): a separate, bounded sweep of verified payments (a missed refund webhook
    // cannot leave a refunded payment supporting access), and recovery of crashed operator operations.
    // (PR #138 F11) each runs on its own: a failure of one never skips the other, and is reported.
    try {
      const refunds = await reconcileRefunds(getStore(), fetchPaymentRefunds, { limit: 50, deadlineAt: startedAt + CRON_REFUNDS_BUDGET_MS })
      if (refunds.deferred) incomplete.push('refunds_deferred')
      if (refunds.revoked || refunds.reviews || refunds.conflicts || refunds.unavailable || refunds.deferred) {
        await reportError('cron.billing_reconcile.refunds', new Error('refund sweep: refunded periods revoked / reviews open / checks unavailable or deferred (owner review)'), { severity: 'warning', meta: { ...refunds } })
      }
    } catch (err) {
      incomplete.push('refunds_failed')
      await reportError('cron.billing_reconcile.refunds', err, { severity: 'error' })
    }
    try {
      const ops = await recoverOperatorOps(getStore())
      if (ops.abandoned) await reportError('cron.billing_reconcile.operator_ops', new Error('operator billing operations abandoned after a crash (audited; nothing was committed)'), { severity: 'warning', meta: ops })
    } catch (err) {
      incomplete.push('operator_recovery_failed')
      await reportError('cron.billing_reconcile.operator_ops', err, { severity: 'error' })
    }
    // (PR #138 F11) incomplete work is visible: ok is false and the unfinished parts are named (aggregate
    // labels only); a failed step answers 500 so the run shows as failed in the cron logs.
    const failed = incomplete.some((x) => x.endsWith('_failed'))
    return NextResponse.json({ ok: incomplete.length === 0, scanned, healed, planConflicts, periodVerification, ...(incomplete.length ? { incomplete } : {}) }, { status: failed ? 500 : 200 })
  } catch (err) {
    await reportError('cron.billing_reconcile', err, { severity: 'error' })
    return NextResponse.json({ error: 'reconcile_failed' }, { status: 500 })
  }
}
