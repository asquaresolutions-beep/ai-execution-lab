// ─────────────────────────────────────────────────────────────────
// lib/billing/plans.ts  (asq-trustseal-billing-b3)
// Pure plan catalog bridging our internal interval ↔ the Razorpay plan objects.
// Dependency-free (only a type-only import) so it is runtime-tested directly.
// Razorpay plan IDs are environment-scoped (test vs live differ), so we expose the
// ENV VAR NAME here and read the actual id in the route — never hardcode a plan id.
// ─────────────────────────────────────────────────────────────────
import type { BillingInterval, BillingPlan, PlanIdentity } from '@/lib/billing/model'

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

/** Resolve a plan option by tier + interval. Defaults to the Pro tier (back-compat). */
export function planOption(interval: string, tier: 'pro' | 'business' = 'pro'): PlanOption | null {
  return PLAN_OPTIONS.find((p) => p.tier === tier && p.interval === interval) ?? null
}

/**
 * Resolve a Razorpay plan id to its server-side identity (tier + interval) by an
 * EXACT match against the configured plan-id env vars of PLAN_OPTIONS.
 *
 * Fail-safe: anything not configured — an unknown id, a legacy plan (e.g. the
 * retired live ₹149 "Basic" / ₹299 "Pro" plans), a test-mode id under live config,
 * or a missing id — returns null. Callers must then grant NO paid tier; they must
 * never guess 'pro'. `env` is injectable for testing; defaults to process.env.
 */
export function planIdentityForRazorpayPlanId(
  planId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): PlanIdentity | null {
  if (!planId) return null
  const opt = PLAN_OPTIONS.find((p) => !!env[p.envVar] && env[p.envVar] === planId)
  return opt ? { tier: opt.tier, interval: opt.interval } : null
}

/**
 * Tier-only view of planIdentityForRazorpayPlanId. Returns null for an unknown /
 * unconfigured plan id (previously defaulted to 'pro', which granted Pro to any
 * unmapped plan — the fail-open bug fixed in billing-safety phase 1).
 */
export function planTierForRazorpayPlanId(
  planId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): Exclude<BillingPlan, 'free'> | null {
  return planIdentityForRazorpayPlanId(planId, env)?.tier ?? null
}

/** Default plan resolver for the webhook + reconcile paths (reads process.env at call time). */
export function envPlanResolver(planId: string): PlanIdentity | null {
  return planIdentityForRazorpayPlanId(planId)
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
