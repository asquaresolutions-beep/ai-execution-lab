// eval/shims/billing-pause-off-shim.mjs   (added 2026-12-19, completion integration branch)
//
// eval/billing-routes.test.mjs exercises the billing-safety LOGIC of the subscribe and
// upgrade routes (CAS, intents, Razorpay lookups). On a branch that also carries the
// paid-checkout pause (lib/billing/pause.ts, PAID_BILLING_PAUSED = true), those routes
// stop at the 503 gate first, so the logic under test is never reached. This shim lifts
// the pause for that suite only: everything else is the real module. The pause itself
// is tested by scripts/test-trustseal-billing-pause.mjs, and billing-routes.test.mjs
// asserts that the REAL module still has the pause ON.
export * from '../../lib/billing/pause.ts'
export const PAID_BILLING_PAUSED = false
