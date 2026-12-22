# TrustSeal billing: operator endpoints and individual operator identity (Release 1)

**Status: DISABLED.** `lib/billing/operator-access.ts` sets `OPERATOR_BILLING_ROUTES_ENABLED = false`. Both endpoints below answer **404** to every request that passes the admin token, and **401** without it.

**Keep the switch off in Production.** Only turn it on through a reviewed code change, and only after the owner has configured and reviewed individual operator identity, as described in "Enabling" below.

## Endpoints

| Route | Purpose | Function |
|---|---|---|
| `POST /api/admin/billing/period-recheck` | Re-verify one account's pending renewal or upgrade claim, through the same read-only verifier as the webhook and reconcile. | `recheckPeriodPayment` (`lib/billing/reconcile.ts`) |
| `POST /api/admin/billing/refund-review` | Resolve an open refund review: `keep_access`, or `revoke_period` only where the automatic rule itself would revoke. | `resolveRefundReview` (`lib/billing/refunds.ts`) |

## Gates (all required, in this order)

1. **Admin token.** `requireAdmin` checks the shared `ADMIN_API_TOKEN` with a constant-time comparison (`lib/security/safe-compare.ts`). It is a **shared** credential and does not identify a person.
2. **Code switch.** `OPERATOR_BILLING_ROUTES_ENABLED`. When it is off, the route answers 404.
3. **Per-instance burst limit.** 10 requests per minute per client IP. This limit is in memory only.
4. **Individual identity.** The request carries a Firebase ID token in the `x-trustseal-operator-token` header.
   - It is verified by the existing RS256 verifier (`lib/auth/verify-token.ts`).
   - The token's uid must be listed in `TRUSTSEAL_BILLING_OPERATOR_UIDS` (comma-separated). If that variable is unset, nobody passes.
   - The audited operator identity is `fb-<uid>`, taken from the **verified** token. No request field is ever treated as identity.

## Durable bounds and audit (recheck)

- **Operation binding.** Each `operationId` is bound to its account, subscription and claimed period in `ts_billing_operator_ops/op_<id>`.
  - Reusing an id for another account or claim is refused with `operation_id_conflict`.
  - Repeating an id for the same operation returns `duplicate`, together with the first outcome.
  - This applies to finished operations too. Once the record carries a different pending claim, the old id is refused as a conflict. A replay after success, when nothing is pending, is still a `duplicate`.
- **Lease.** An operation holds a 2-minute lease.
  - After a crash, the same id takes the operation over once the lease has expired.
  - The reconcile cron marks operations left untouched for more than an hour as `abandoned`, and audits them.
- **Limits:**
  - a 15-minute cooldown per claim;
  - one in-flight operation per account;
  - 10 operations per operator per hour, counted in `ts_billing_operator_rate`.
- **Single commit.** The subscription record and the operation's completion are written in **one conditional commit**.
- **Audit entries** (all create-only):
  - `billing.period_recheck_requested`, written before any provider call;
  - `billing.period_recheck` (the outcome), or `billing.period_recheck_abandoned`;
  - `billing.period_recheck_refused`, for a reused id.

## Refund reviews (resolution)

- `keep_access` closes the review and records a `review_kept` refund correction (no date change).
- Later refund passes (webhook redelivery, the daily sweep) keep that decision while the processed refund total of the payment is unchanged. A new pending or failed refund attempt does not reopen it.
- A further processed refund of the same payment is evaluated again, and reopens a review if needed.
- `revoke_period` is allowed only where the automatic rule would revoke.
- Contradictory terminal statuses for one refund (`processed` vs `failed`) open a `refund_status_conflict` review and are never decided automatically. The exception is a signed `refund.processed` that arrived first and has already been applied: it is not reverted by a later contradictory report.

## Known limitations (accepted for Release 1; operator routes are disabled)

- **Cooldown is check-then-act.** It is read before the claim. Two concurrent requests with different ids can cause one extra provider verification inside the 15 minutes.
  - Bounded by the in-flight check and the hourly limit; no wrong state is written.
- **Lease takeover can repeat provider calls.** If a provider call outlasts the 2-minute lease, a same-id takeover runs a second verification and is not charged to the rate limit.
  - The claim token and the conditional commit keep the result correct: the first holder commits nothing.
- **The refund sweep reads at most 500 subscriptions per status per run** (`pageLimit`), without paging.
  - Beyond that, a missed refund webhook is caught only by the webhook itself (Razorpay retries).
  - Owner action before scale: add cursor paging.

## Enabling (owner action, not done)

1. Choose the individual operator accounts: Firebase users with strong authentication, MFA recommended.
2. Set `TRUSTSEAL_BILLING_OPERATOR_UIDS` in the target environment. This is owner-only, and the values are never logged.
3. Review and merge a change that sets `OPERATOR_BILLING_ROUTES_ENABLED = true`.
4. Verify against Preview first, never Production first.

**Limitation:** there is no role or claim system. The allowlist is the authorisation. Revoke an operator by removing their uid and redeploying.
