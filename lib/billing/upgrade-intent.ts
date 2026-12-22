// ─────────────────────────────────────────────────────────────────
// lib/billing/upgrade-intent.ts  (TrustSeal billing — cycle-end Pro → Business upgrade, 2026-12-22)
// The SAME file ships on Release 1 and on the first-payment release (Phase 1).
//
// /upgrade never assigns Business. It only RECORDS an explicit upgrade intent for the account's
// existing, earned Pro subscription and asks Razorpay to move that subscription to the configured
// Business plan from its NEXT billing cycle (schedule_change_at 'cycle_end'). The paid Pro period is
// unchanged. Business is granted later, and only by period-payment.ts, when the first Business
// period of THAT subscription is provider-verified: recorded intent, same subscription, account,
// configured Business plan id, exact INR catalog price, paid invoice of that period, captured and
// unrefunded payment, period starting at the intent's cycle boundary. Until then the record stays
// Pro (a Business plan id seen earlier is a recorded plan conflict, never an early grant).
//
// The route stays switched off (pause.ts IN_PLACE_UPGRADE_ENABLED = false); this is the flow it runs
// once enabled. PURE: no I/O here — the routes do the store write and the Razorpay call.
// ─────────────────────────────────────────────────────────────────
import type { Subscription, UpgradeIntent } from './model.ts'
import { planOption, isPlanOptionSellable, PLAN_UNAVAILABLE_ERROR } from './plans.ts'
import { configuredPlanIdentity, earnedPeriodOn } from './period-payment.ts'

export type UpgradePlan =
  | { ok: true; intent: UpgradeIntent; reused: boolean }
  | { ok: false; status: number; error: string }

/**
 * PURE: the cycle-end upgrade intent for `current`, or why there is none. Eligible: an ACTIVE Pro
 * record that has earned a paid period on its own subscription (not held, not awaiting first-payment
 * verification), with no scheduled cancel, reactivation, open plan conflict or period review, whose
 * period has not ended, and whose Business option (same interval) is configured, priced and sold.
 * An existing intent for the same subscription, account and plan is reused (idempotent retry).
 */
export function planCycleEndUpgrade(
  current: Subscription | null | undefined,
  opts: { now: number; operationId: string; env?: Record<string, string | undefined> },
): UpgradePlan {
  const env = opts.env ?? process.env
  if (!current || !current.razorpaySubscriptionId) return { ok: false, status: 409, error: 'no_subscription' }
  const S = current.razorpaySubscriptionId
  if (current.plan !== 'pro' || current.status !== 'active' || !earnedPeriodOn(current, S)) return { ok: false, status: 409, error: 'not_eligible' }
  if (current.replacementIntent) return { ok: false, status: 409, error: 'reactivation_pending' }
  if (current.cancelAtCycleEnd) return { ok: false, status: 409, error: 'cancel_scheduled' }
  const conflict = current.planConflict
  if ((conflict && conflict.resolvedAt == null && conflict.subscriptionId === S) || current.periodPending?.subscriptionId === S) {
    return { ok: false, status: 409, error: 'billing_review_pending' }
  }
  if ((current.currentEnd as number) <= opts.now) return { ok: false, status: 409, error: 'not_eligible' }
  if (current.interval !== 'monthly' && current.interval !== 'yearly') return { ok: false, status: 409, error: 'not_eligible' }
  const opt = planOption(current.interval, 'business')
  if (!opt || !isPlanOptionSellable(opt)) return { ok: false, status: 409, error: PLAN_UNAVAILABLE_ERROR }
  if (typeof opt.amountPaise !== 'number' || !Number.isInteger(opt.amountPaise) || opt.amountPaise <= 0) return { ok: false, status: 503, error: 'plan_not_configured' }
  const planId = env[opt.envVar]
  const id = planId ? configuredPlanIdentity(planId, env) : null
  if (!planId || !id || id.tier !== 'business' || id.interval !== current.interval) return { ok: false, status: 503, error: 'plan_not_configured' }
  const existing = current.upgradeIntent
  if (existing) {
    if (existing.subscriptionId === S && existing.accountId === current.accountId && existing.toPlanId === planId) return { ok: true, intent: existing, reused: true }
    return { ok: false, status: 409, error: 'upgrade_pending' }
  }
  return {
    ok: true, reused: false,
    intent: {
      subscriptionId: S, accountId: current.accountId, fromPlanId: current.razorpayPlanId ?? null,
      toTier: 'business', toInterval: current.interval, toPlanId: planId, operationId: opts.operationId,
      createdAt: opts.now, effectiveAt: current.currentEnd as number,
    },
  }
}

/**
 * PURE: `current` with `intent` recorded — only when it is still the same subscription and account
 * and carries no other intent (null = the account moved on: nothing is written). The tier, plan id
 * and paid period are untouched.
 */
export function withUpgradeIntent(current: Subscription | null | undefined, intent: UpgradeIntent, now: number): Subscription | null {
  if (!current || current.razorpaySubscriptionId !== intent.subscriptionId || current.accountId !== intent.accountId) return null
  if (current.upgradeIntent && current.upgradeIntent.operationId !== intent.operationId) return null
  return { ...current, upgradeIntent: intent, updatedAt: now }
}

/** PURE: `current` without the intent of `operationId` (Razorpay refused to schedule it); null = nothing to clear. */
export function withoutUpgradeIntent(current: Subscription | null | undefined, operationId: string, now: number): Subscription | null {
  if (!current || current.upgradeIntent?.operationId !== operationId) return null
  return { ...current, upgradeIntent: null, updatedAt: now }
}
