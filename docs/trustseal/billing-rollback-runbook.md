# TrustSeal billing — rollback runbook

Scope: TrustSeal paid billing only (Razorpay subscriptions, `ts_subscriptions`, `ts_billing_events`).
Not the ScamCheck / Lab deploy guide (`DEPLOY.md`). Last reviewed: 2026-12-22.

Every step here that touches Production is an **owner action** and needs its own explicit approval.
Nothing in this document unpauses billing. `PAID_BILLING_PAUSED` (`lib/billing/pause.ts`) stays `true`
throughout; it is a code constant and changes only through a reviewed commit.

## 1. Release order and the rollback floor

| Release | Branch | What it adds |
|---|---|---|
| PR #137 (on master, `5b7f12f`) | `master` | Emergency pause of new checkouts, reactivations and upgrades. |
| **Release 1** — billing hold-compat | `trustseal/billing-hold-compat-release1` | Reads the fields PR #136 writes and never grants what PR #136 refused. While paid billing is paused it also holds every FIRST paid grant (`firstPaymentPending`, reason `paused_unverified`) and never adopts another subscription onto a record. |
| PR #136 — first-payment verification / PAY-1 | `trustseal/completion-2026-12-19` | Verifies first payments, holds mismatches (`paymentHold`, `firstPaymentPending`), replacement intents, deferred events. |

Rules:

1. **Release 1 is the minimum safe rollback floor** once PR #136 has run in Production.
2. **Deploy Release 1 to Production (and let it run) before PR #136 is ever deployed.** Otherwise the only
   rollback target for PR #136 is code that ignores its holds.
3. **Never roll Production back below Release 1 after first-payment hold records may exist.** Code older
   than Release 1 ignores `paymentHold` / `firstPaymentPending`: a held, never-verified subscription would
   be granted Pro by its next `activated` / `charged` webhook or by the reconcile cron. This applies to
   Vercel instant rollback (promoting an older deployment) as much as to `git revert`.
4. Before an instant rollback, identify the target deployment's commit and confirm it contains Release 1
   (`git merge-base --is-ancestor <release-1 commit> <target commit>`).

What Release 1 guarantees on a record written by PR #136 (tests:
`scripts/test-trustseal-billing-hold-compat.mjs`):

- a held / first-payment-pending stored subscription grants no paid entitlement (`deriveEntitlement`);
- reconcile never moves it to `active` / `past_due` or gives it a period (`reconcileSubscription`);
- `activated` / `charged` / `pending` / `updated` webhooks for it are ignored (`applyTransition`);
- on a record PR #136 managed (any of its fields present), a webhook of **another** subscription
  (a replacement, or a superseded subscription sending a late event) is never adopted — the stored
  subscription and its paid period are kept;
- verified and legacy paid customers, renewals, cancellation ride-out and halts behave as before.

What Release 1 does **not** do (accepted residuals, see §6): it does not verify first payments itself.

## 2. Before any emergency rollback (owner actions)

Decide first whether a rollback is needed at all: the pause already blocks new paid checkouts,
reactivations and upgrades on every release listed above.

1. **Freeze billing writes that run on their own** (choose what applies, owner-approved):
   - *Reconcile cron* (`/api/cron/billing-reconcile`, daily 05:00 UTC, `vercel.json`): disable it for the
     rollback window — either through the Vercel project's cron controls, or with a reviewed commit that
     removes the entry from `vercel.json`, deployed before the rollback. Do not edit Production config
     ad hoc.
   - *Razorpay webhook* (`/api/trustseal/webhooks/razorpay`): leave delivery ON by default — renewals and
     cancellations of existing customers depend on it, and every release listed above handles them.
     Pause delivery in the Razorpay dashboard only if the incident itself is in webhook processing.
     Confirm Razorpay's current retry / disable behaviour in its documentation before relying on it;
     events not delivered during the pause must be recovered by reconcile afterwards (§4).
2. **Record a read-only baseline** (Production read access only; no writes):
   - deployed commit and deployment id of the current Production build;
   - counts of `ts_subscriptions` records with `paymentHold`, `firstPaymentPending`,
     `replacementIntent`, and with `firstPaymentVerified`;
   - for a sample of verified paid accounts: `plan`, `status`, `currentEnd`, `cancelAtCycleEnd`;
   - count of `ts_billing_events` rows with `processed == false` (deferred / in-flight rows).
3. Confirm the rollback target contains Release 1 (§1 rule 4).

## 3. After the rollback (read-only checks)

1. The deployed commit is the intended target and contains Release 1.
2. The pause holds: an authenticated request to `/subscribe`, `/reactivate` and `/upgrade` returns
   `503 { "error": "billing_temporarily_unavailable" }` (use an internal test account; the route answers
   before any store read, Razorpay call or write). Do not complete any checkout.
3. `/api/trustseal/billing/status` for the internal test account answers normally.
4. Re-read the §2 baseline sample: every verified paid account has the same `plan`, `status`,
   `currentEnd` and `cancelAtCycleEnd` (renewals that happened in between may only move `currentEnd`
   forward). Hold / pending counts are unchanged.
5. Billing errors in the observability log (`reportError`) and the webhook / cron audit entries show no
   spike.

## 4. Recovery and return to PR #136

1. Fix forward on PR #136 (or the release after it) in a reviewed change; redeploy it with owner approval.
2. Re-enable the reconcile cron if it was disabled; let it run once (or trigger it with the cron secret,
   owner action).
3. Known ledger effect of a rollback window: Release 1 writes ledger rows in its own format. If Razorpay
   **re-delivers** an event whose PR #136 ledger row was still unprocessed (e.g. a deferred row), Release
   1 rewrites that row, applies the event under its guards and marks it processed — PR #136 will not
   replay it afterwards, and review markers stored only on that row are lost. Entitlement is not
   affected (the Release 1 guards apply). After returning to PR #136: list `ts_billing_events` rows
   written during the window, compare with the §2 baseline of unprocessed rows, and review any account
   they touched. PR #136's reconcile re-derives subscription state from Razorpay snapshots.
4. Events Release 1 refused (held subscriptions, replacements on managed records) were acknowledged as
   `noop`. PR #136's reconcile adopts a paid replacement only after verifying its first payment
   (replacement-intent lookup), and heals the stored subscription from its snapshot.
5. Customer-entitlement verification: repeat §3 step 4 for the baseline sample, plus every account with a
   hold, a pending first payment or a replacement intent, and every account whose ledger rows changed in
   the window. Any account whose paid access changed unexpectedly is reviewed by the owner before any
   customer contact; no customer email is sent automatically.

## 5. Never

- Never unpause billing as part of a rollback.
- Never roll Production below Release 1 once PR #136 has run (§1).
- Never "repair" a held record by hand to grant access; holds are cleared only by PR #136's verified flow.
- Never use the Preview deployment for customer, billing, Firebase, Resend or payment operations —
  Preview environment isolation is not established.

## 6. Accepted residuals of Release 1 (owner decisions)

- Release 1 has no first-payment verifier. While `PAID_BILLING_PAUSED` is `true` it therefore grants no
  FIRST paid entitlement at all: a checkout opened before the pause that is paid later (webhook or a
  reconcile snapshot) leaves the account unpaid, keeps the subscription identity, and records
  `firstPaymentPending` with reason `paused_unverified` plus `pausedGrantEvidence` (the event's or
  snapshot's references). PR #136 verifies that payment with Razorpay before any entitlement. **Customer
  impact (owner decision):** such a customer has paid but has no Pro until PR #136 is in Production or the
  owner resolves the account; the ledger row keeps the payment references for that review.
- Already-paying subscriptions are not first grants: renewals, past_due recovery, cancellation ride-out
  and halt apply as before. Another subscription is never adopted onto a record while paused (its events
  are acknowledged as `noop` and kept in the ledger).
- Read-only check after a Release 1 deploy (owner): count of `ts_subscriptions` whose
  `firstPaymentPending.reason` is `paused_unverified` (aggregate only).
- **Business tier.** Code older than this change (master included) rewrites `plan` to `pro` on every
  reconcile heal, so a Business record is downgraded by its first healed renewal, recovery or cancel.
  Release 1 keeps the stored tier. A Razorpay plan id counts as evidence only when it is the id already
  on the record or a configured id of the stored tier (`RAZORPAY_PLAN_{PRO,BUSINESS}_{MONTHLY,YEARLY}`).
  Contradictory or unknown ids never raise the tier and never extend paid access: a stored Pro record on a
  Business id renews as Pro, and a stored Business record on a Pro or unknown id keeps its tier and period
  and records only a cancel / halt. For an already-paid record the conflict is stored on the record
  (`planConflict`, the same shape PR #136 writes), audited once (`billing.plan_conflict` /
  `billing.plan_conflict_resolved`, ids shared with PR #136), counted in the reconcile cron response
  (`planConflicts`: open / detected / resolved / auditPending) and listed by internal account id in the
  `cron.billing_reconcile.plan_conflict` review warning; the webhook marks the ledger row
  `;review=plan_conflict`. It clears only when Razorpay reports the stored plan id or a configured id of
  the stored tier. Unresolved records lapse at the end of their period (procedure:
  `docs/trustseal/paused-billing-pending-payments.md` §2 step 4). Rolling back below this change brings
  the downgrade back.
- The ledger effect in §4 step 3.
