# TrustSeal billing — payments received while paid billing is paused

Owner procedure for payments that arrive through checkout links opened **before** the pause
(`PAID_BILLING_PAUSED = true`, `lib/billing/pause.ts`). It never unpauses billing, never grants access
by hand and never runs a billing operation from this repository. Every step that touches Razorpay,
Firebase or a customer is an **owner action** in the provider's own console, read-only unless stated.

## 1. What the code already does while paused

| Situation | Release 1 (rollback floor) | Phase 1 (PR #136 line) |
|---|---|---|
| New checkout, upgrade, reactivation | Refused (`billing_paused`, 503) before any store read or Razorpay call. | Same. |
| **Never-paid** account, first payment arrives (old link) | No paid access. Record keeps the subscription identity and gets `firstPaymentPending` (reason `paused_unverified`) + `pausedGrantEvidence` (event / snapshot references, no secrets). | Same note is honoured; the first payment is verified with Razorpay (read-only: subscription, its earliest paid invoice, that invoice's captured payment, exact catalog price, INR, not refunded). Verified → granted; contradiction → `paymentHold`; not provable yet → stays unpaid and is retried within a bounded budget. |
| **Verified existing** customer (earned paid period on its stored subscription) | Renewal, past_due recovery, cancellation ride-out and halt apply as before. Tier never changes on contradictory plan evidence (Business protection). | Same. |
| **Verified renewal** on the stored plan id or a configured id of the stored tier | Applies (period extended). | Applies (charge price-checked, PAY-1). |
| Renewal on a **contradictory or unknown** plan id | Tier and period kept, not extended; recorded as an open plan conflict, audited, reported by the cron. | Same. |
| A **different** subscription paid on an existing record (old link) | Never adopted; acknowledged as `noop`; ledger keeps the references. | Adopted only through its replacement-intent flow after first-payment verification. |
| **Refund** or contradictory payment evidence | Refund events are not subscription events: acknowledged, no mutation. A stored `paymentHold` (PAY-1) is honoured: no grant. | First-payment verification treats a refunded / failed / partly refunded payment, a wrong amount or currency, or a void invoice as a contradiction → `paymentHold`, no grant. A refund after an earned period does not revoke it automatically (owner review). |

## 2. Owner procedure (per account)

1. **Find the cases (aggregate first).** Read-only: count of `ts_subscriptions` with
   `firstPaymentPending.reason == 'paused_unverified'`, with `paymentHold`, and the cron response's
   `planConflicts` counts. Open the individual records only for the accounts you are resolving; the
   cron's review warning (`cron.billing_reconcile.plan_conflict` in `error_reports`) names accounts by
   internal id only.
2. **Classify the account** with the table in §1:
   - *Never-paid + `paused_unverified`* → step 3.
   - *Verified existing / verified renewal* → nothing to do; access is already correct.
   - *Open plan conflict* → step 4.
   - *`paymentHold` or a refund* → step 5.
3. **Unverified old-link payment.** In the Razorpay dashboard (read-only), check the subscription named by
   `pausedGrantEvidence`: its `notes.uid` is this account, its plan is the one the record names, its first
   invoice is paid at the exact catalog price in INR, and that invoice's payment is captured and not
   refunded. Then choose **one**:
   - **Wait for Phase 1** (recommended): once PR #136 is in Production, its reconcile verifies the same
     evidence with Razorpay and grants access automatically, with billing still paused. No manual grant.
   - **Refund** the payment in the Razorpay dashboard (owner action) and tell the customer checkout is
     paused. The record stays unpaid; nothing in TrustSeal needs changing.
   - If the evidence does not match (wrong account, plan, amount or currency, refunded, not captured):
     do **not** grant; refund or investigate with Razorpay support.
4. **Plan conflict.** The customer keeps the tier they paid for until the end of the period, which is not
   extended. Check in Razorpay which plan the subscription is really on. A conflict clears automatically
   only when Razorpay reports the stored plan id or a configured id of the stored tier for that
   subscription (the next webhook or cron run). If the subscription was moved to another plan by mistake,
   correct it in Razorpay (owner action). If the plan ids are misconfigured, correct the Production
   environment (owner action, §4). Never edit the record by hand.
5. **Refund or contradictory payment.** No access is granted. Decide refunds in Razorpay. A refund after a
   period was already earned is an owner decision (the period is not revoked automatically).
6. **Customer contact** is manual and only after the review above. No email is sent automatically.

## 3. Never

- Never set `PAID_BILLING_PAUSED` to `false` to let one payment through.
- Never write `plan`, `status`, `currentEnd`, `planConflict`, `firstPaymentPending` or `paymentHold` on a
  record by hand. Holds and conflicts are cleared only by verified evidence through the code paths above.
- Never use the Preview deployment for customer, billing or payment operations.
- Never paste plan ids, keys, webhook secrets or customer data into tickets, logs or chat.

## 4. Plan configuration the procedure depends on (Production, owner check)

`RAZORPAY_PLAN_PRO_MONTHLY`, `RAZORPAY_PLAN_PRO_YEARLY`, `RAZORPAY_PLAN_BUSINESS_MONTHLY`,
`RAZORPAY_PLAN_BUSINESS_YEARLY`. Each must exist, name the Razorpay plan of exactly that tier and
interval, and the four values must be distinct. An id configured for both tiers is treated as no evidence
(conflict, never a grant). Missing ids make new checkouts fail (`plan_not_configured`). Renewals on a
record's stored plan id still apply when that id is missing from the configuration. Phase 1's
first-payment verification prices the stored tier and interval from the code catalog and requires
Razorpay's plan id to equal the stored one, so it does not depend on these variables for a record whose
plan id is unchanged; a payment on a different, unconfigured id is never granted.
