# TrustSeal billing: plan-facts coverage dry run, inventory and backfill (Release 1)

**Status:** this procedure has been written but **not run** against Production. Production coverage is **unknown** and the historical backfill is **incomplete**. It stays incomplete until an owner-authorised, read-only audit establishes coverage, or the owner records the accepted gaps.

**Code:** `lib/billing/plan-facts.ts`:
- `planFactsDryRun`: counts only, read-only;
- `inventoryPlanFacts`;
- `backfillPlanFacts`;
- `storePlanFacts(store, mode)`;
- `razorpayMode`.

**CLI:** `scripts/trustseal-plan-facts-dry-run.mjs`. It runs a synthetic fixture by default and refuses any write by construction.

**Collections:**
- `ts_billing_plan_facts`: one document per (mode, plan id), with the id `<mode>__<planId>`. Create-only.
- `ts_billing_plan_facts_review`: conflict markers, same id scheme. Create-only.
- `audit_log`: `billing.plan_facts_conflict` entries.

## Why

The renewal verifier prices a contract renewal with the Razorpay plan entity, by calling `GET /v1/plans/:id`.

When that read fails because of a transient error or a timeout, the immutable plan-facts record of an earlier successful read can price the claim instead. The subscription-to-plan association, the invoice for the period and the captured, unrefunded payment are still required.

A plan id without a record falls back to the conservative rule: a recorded amount, or else pending. During a Razorpay plan-API outage, renewals on uncovered plan ids therefore stay pending: they are retried, and the earned period is kept but not extended. So customers on uncovered plans lose paid access after the 3-day grace.

The backfill closes that gap for every plan id that can still renew.

## Rules (enforced by code)

- **Test/Live separation.** A record belongs to one Razorpay mode. The mode comes from the server key-id **prefix** (`rzp_test_` / `rzp_live_`); the value is never logged. A Test read never creates, matches or backs a Live claim, or the reverse. In an **unknown** mode no record is read (no fallback) and none is written.
- **Create-only, in the storage operation.** Records are written with `store.create`, which is an atomic create-if-absent: Firestore `createDocument`, and `409 ALREADY_EXISTS` means not written. No code path updates, overwrites or deletes a record.
- **Conflicts.** A read that differs from the record never replaces it. It opens a review marker and writes an audit entry. Until an owner resolves the review, claims on that plan id stay pending (`plan_facts_conflict`): never a mismatch, never a grant.
- **Source.** Only a successful, complete `GET /v1/plans/:id` read creates a record, made by the verifier or by the backfill. Webhook payloads, subscription snapshots and the catalog (`plans.ts`) never do. The catalog price is never historical evidence.
- **Use.**
  - A record never proves payment.
  - It is used only while the live plan read fails transiently. It is never used after an authoritative 404 or for an invalid plan.

## Procedure

Every step needs the owner's explicit authorisation for Production. Run it from a trusted operator environment whose credentials are already configured there. Never paste credentials into a ticket, log or chat.

1. **Dry run: read-only, counts only.** Run `planFactsDryRun(store)`, or the CLI with `--owner-authorised-production-read`. The output holds only these counts:
   - subscriptions examined;
   - unique plan ids;
   - subscriptions without a plan id;
   - invalid plan ids;
   - Test and Live coverage: recorded, missing, conflict and error;
   - conflicting plan ids;
   - unverifiable plan ids;
   - the server mode;
   - `complete`.

   It contains no plan ids, names, emails, subscription ids or payment details. It cannot write, because every write method of its store view throws, and it never calls Razorpay.
2. **Owner decision.** If `complete === true`, coverage is established: attach the counts to the release ticket. Otherwise continue with steps 3–5, or record the gaps the owner accepts in the ticket together with their impact: renewals on uncovered ids stay pending during a plan-API outage.
3. **Inventory (read-only).** Run `inventoryPlanFacts(store, storePlanFacts(store), { configuredPlanIds })`. `configuredPlanIds` holds the four `RAZORPAY_PLAN_*` values, read in-process and never printed. The inventory lists the plan ids and their coverage in the server mode. Keep this list inside the operator environment, not in tickets.
4. **Backfill.** Run `backfillPlanFacts(inventory, storePlanFacts(store), fetchPlanEntity)`.
   - It makes one read-only `GET /v1/plans/:id` per missing row and writes a create-only record with `via: 'backfill'`.
   - Possible results: `created`, `unchanged`, `conflict`, `not_found`, `lookup_failed`, `skipped_*` and `mode_unknown` (nothing is done in an unknown mode).
5. **Re-run the dry run** and attach its counts.

## Resolving a conflict (owner)

A conflict means two successful reads of the same plan id, in the same mode, returned different facts. Razorpay plans are not editable, so this indicates a wrong account or key, or data corruption.

To resolve it, the owner:
1. confirms the true facts in the Razorpay dashboard;
2. corrects the review marker and the record by a deliberate manual store operation, with its own audit note. No application code path does this.

## Operator recheck (related)

The route is `POST /api/admin/billing/period-recheck`. It is **disabled**: `OPERATOR_BILLING_ROUTES_ENABLED = false` makes it return 404. See `docs/trustseal/operator-billing-access.md`.
