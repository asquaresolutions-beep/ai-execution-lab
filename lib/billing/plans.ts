// ─────────────────────────────────────────────────────────────────
// lib/billing/plans.ts  (asq-trustseal-billing-b3)
// Pure plan catalog bridging our internal interval ↔ the Razorpay plan objects.
// Dependency-free (only a type-only import) so it is runtime-tested directly.
// Razorpay plan IDs are environment-scoped (test vs live differ), so we expose the
// ENV VAR NAME here and read the actual id in the route — never hardcode a plan id.
// ─────────────────────────────────────────────────────────────────
import type { BillingInterval, BillingPlan } from '@/lib/billing/model'

export interface PlanOption {
  tier: Exclude<BillingPlan, 'free'> // 'pro' | 'business'
  interval: BillingInterval
  amountPaise: number       // display price, minor units (GST-inclusive)
  label: string
  envVar: string            // env var holding the Razorpay plan_id for this option
  totalCount: number        // number of billing cycles ("until cancelled")
}

export const PLAN_OPTIONS: PlanOption[] = [
  { tier: 'pro', interval: 'monthly', amountPaise: 49900, label: 'Pro · Monthly', envVar: 'RAZORPAY_PLAN_PRO_MONTHLY', totalCount: 120 },
  { tier: 'pro', interval: 'yearly', amountPaise: 499000, label: 'Pro · Yearly', envVar: 'RAZORPAY_PLAN_PRO_YEARLY', totalCount: 10 },
  { tier: 'business', interval: 'monthly', amountPaise: 199900, label: 'Business · Monthly', envVar: 'RAZORPAY_PLAN_BUSINESS_MONTHLY', totalCount: 120 },
  { tier: 'business', interval: 'yearly', amountPaise: 1999000, label: 'Business · Yearly', envVar: 'RAZORPAY_PLAN_BUSINESS_YEARLY', totalCount: 10 },
]

/**
 * Plan options that are NOT SOLD (no new checkout, no reactivation onto them). Business yearly stays
 * unavailable until its Production plan variable is configured and verified (owner decision,
 * 2026-12-22: it is missing from every environment). Its catalog entry is kept, so a record that already
 * holds it still prices, renews and is reconciled as before.
 */
export const UNSOLD_PLAN_ENV_VARS: readonly string[] = ['RAZORPAY_PLAN_BUSINESS_YEARLY']

/** Error code of a subscribe / reactivate request for an option that is not sold (HTTP 409). */
export const PLAN_UNAVAILABLE_ERROR = 'plan_unavailable'

/** Can this option be sold (subscribe / reactivate)? */
export function isPlanOptionSellable(opt: PlanOption): boolean {
  return !UNSOLD_PLAN_ENV_VARS.includes(opt.envVar)
}

/**
 * PURE: the plan option a cancel-scheduled record is reactivated onto — its OWN tier and interval
 * (Business stays Business: never re-sold at Pro pricing). A record without a paid tier (free /
 * unmapped / legacy) or without an interval is refused (fail closed), and so is an option that is not
 * sold. The caller still requires the option's plan id to be configured (plan_not_configured).
 */
export function reactivationOption(sub: { plan?: string | null; interval?: string | null }): { opt: PlanOption } | { status: number; error: string } {
  const tier = sub.plan === 'pro' || sub.plan === 'business' ? sub.plan : null
  if (!tier) return { status: 409, error: 'not_eligible' }
  const opt = sub.interval ? planOption(sub.interval, tier) : null
  if (!opt) return { status: 400, error: 'invalid_plan' }
  if (!isPlanOptionSellable(opt)) return { status: 409, error: PLAN_UNAVAILABLE_ERROR }
  return { opt }
}

/** Resolve a plan option by tier + interval. Defaults to the Pro tier (back-compat). */
export function planOption(interval: string, tier: 'pro' | 'business' = 'pro'): PlanOption | null {
  return PLAN_OPTIONS.find((p) => p.tier === tier && p.interval === interval) ?? null
}

/**
 * Map a Razorpay plan id back to our internal tier, by matching it against the
 * configured Business plan-id env vars. Anything else (incl. the Pro plan ids) →
 * 'pro'. This is how the webhook learns whether a subscription is Business.
 * `env` is injectable for testing; defaults to process.env.
 */
export function planTierForRazorpayPlanId(
  planId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): Exclude<BillingPlan, 'free'> {
  if (!planId) return 'pro'
  const businessIds = [env.RAZORPAY_PLAN_BUSINESS_MONTHLY, env.RAZORPAY_PLAN_BUSINESS_YEARLY].filter(Boolean)
  return businessIds.includes(planId) ? 'business' : 'pro'
}

/**
 * The tier a Razorpay plan id is EVIDENCE of: 'business' or 'pro' only when it is one of the configured
 * plan ids of exactly that tier. null when the id is missing, is not a configured id (unknown), or is
 * configured for both tiers (contradictory configuration). Unlike planTierForRazorpayPlanId, an
 * unknown id is NOT read as Pro: callers decide how to fail closed.
 */
export function planEvidenceTier(
  planId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): Exclude<BillingPlan, 'free'> | null {
  if (!planId) return null
  const isBusiness = [env.RAZORPAY_PLAN_BUSINESS_MONTHLY, env.RAZORPAY_PLAN_BUSINESS_YEARLY].includes(planId)
  const isPro = [env.RAZORPAY_PLAN_PRO_MONTHLY, env.RAZORPAY_PLAN_PRO_YEARLY].includes(planId)
  if (isBusiness === isPro) return null
  return isBusiness ? 'business' : 'pro'
}

/** True when the configured Razorpay key is a TEST-mode key. */
export function isTestModeKey(keyId: string | undefined | null): boolean {
  return !!keyId && keyId.startsWith('rzp_test_')
}

/**
 * True when a usable Razorpay key is configured — TEST or LIVE. Billing routes gate
 * on this (not on test-mode) so live mode works; an unconfigured key is refused.
 */
export function isRazorpayConfigured(keyId: string | undefined | null): boolean {
  return !!keyId && (keyId.startsWith('rzp_test_') || keyId.startsWith('rzp_live_'))
}
