// lib/billing/route-limit.ts
// Per-account rate limit for the billing MUTATION routes (subscribe, upgrade,
// reactivate, cancel). Each of those can reach Razorpay, so a signed-in account
// gets at most BILLING_MUTATION_LIMIT calls per route per minute.
// Fail closed: a store error is rethrown (the route answers 500 and does nothing).
// Called AFTER auth and AFTER the paid-checkout pause gate, so a paused route
// still refuses before any store access.
import { NextResponse } from 'next/server'
import { enforceRateLimit, RateLimitError } from '@/lib/ai/rate-limit'

export const BILLING_MUTATION_LIMIT = 10
export const BILLING_MUTATION_WINDOW_MS = 60_000

export type BillingMutation = 'subscribe' | 'upgrade' | 'reactivate' | 'cancel'

/** null when allowed; a 429 response when the account is over its limit. */
export async function billingRateLimited(uid: string, action: BillingMutation): Promise<Response | null> {
  try {
    await enforceRateLimit({ key: `trustseal:billing:${action}:${uid}`, limit: BILLING_MUTATION_LIMIT, windowMs: BILLING_MUTATION_WINDOW_MS })
    return null
  } catch (e) {
    if (e instanceof RateLimitError) {
      const retryAfter = Math.max(1, Math.ceil((e.resetAt - Date.now()) / 1000))
      return NextResponse.json({ error: 'rate_limited', resetAt: e.resetAt }, { status: 429, headers: { 'retry-after': String(retryAfter), 'cache-control': 'private, no-store' } })
    }
    throw e
  }
}
