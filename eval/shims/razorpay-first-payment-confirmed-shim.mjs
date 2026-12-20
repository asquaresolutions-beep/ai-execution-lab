// eval/shims/razorpay-first-payment-confirmed-shim.mjs   (added 2026-12-19, first-payment evidence)
//
// For suites that test something OTHER than payment evidence through the real webhook route, but run
// with no Razorpay at all (e.g. eval/billing-atomic-writes.test.mjs: no RAZORPAY_KEY_*, so the
// subscription confirmation is skipped exactly as before). Everything is the REAL lib/billing/razorpay.ts
// except verifyFirstPaymentWithRazorpay, which is replaced by the explicit fixture "Razorpay confirms a
// full-price captured first payment" (eval/shims/first-payment-fixtures.mjs). Without this, the real
// verifier (no keys → no provider) correctly refuses every first paid grant (fail closed).
// Synthetic only; no network.
export * from '../../lib/billing/razorpay.ts'
export { providerConfirmsFirstPayment as verifyFirstPaymentWithRazorpay } from './first-payment-fixtures.mjs'
