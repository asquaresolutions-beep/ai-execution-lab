// ─────────────────────────────────────────────────────────────────
// lib/billing/pause.ts  (trustseal emergency containment, 2026-12-19)
// Single switch that refuses NEW paid TrustSeal checkouts, reactivations and
// upgrades. A code constant on purpose (not an env var): it can only change
// through a reviewed commit, and no Production env var is involved.
//
// Gated: POST /api/trustseal/billing/subscribe, /reactivate and /upgrade answer
// 503 { error: 'billing_temporarily_unavailable' } right after auth, before any
// store read, Razorpay call or write.
// NOT gated: cancel, status, the Razorpay webhook, the billing-reconcile cron,
// and renewals of existing subscriptions (Razorpay charges those on its own).
// To lift the pause: set PAID_BILLING_PAUSED to false in a reviewed commit.
// ─────────────────────────────────────────────────────────────────

/** true = new paid checkouts, reactivations and upgrades are refused. */
export const PAID_BILLING_PAUSED: boolean = true

/** Error code the three gated routes return (HTTP 503). */
export const BILLING_PAUSED_ERROR = 'billing_temporarily_unavailable'
