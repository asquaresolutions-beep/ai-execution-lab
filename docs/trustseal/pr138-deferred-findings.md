# PR #138: deferred P3 findings (F12–F24)

Owner decision (Option 1): the PR #138 corrective pass fixes P1 F1 and P2 F3–F11 only. The P3 findings below
were **not fixed** in that pass. They are recorded here so that they stay tracked. Each keeps its review id. Line
numbers refer to the PR head `70cd60c` and are approximate.

Firestore conditional-write validation (F2) is covered separately: see the "Firestore emulator validation"
section at the end. It was run on the local Firestore emulator on 2026-12-23 (emulator-level evidence only; not
a Production Firestore validation).

| Id | Area | Finding (not fixed) | Why deferred |
|----|------|---------------------|--------------|
| F12 | `lib/billing/refunds.ts` ~214–226 | A full refund of P2 restores access to P1 even when P1 was itself already fully refunded. | P3. Paid billing is paused, and the restore path needs a design for chained refunds. |
| F13 | `lib/store/atomic.ts` ~151, `lib/store/firestore-adapter.ts` | After retries, the "nothing written" message can be false when a commit response was lost. | P3. The message is diagnostic only; idempotent replays already cover the write itself. |
| F14 | `lib/store/atomic.ts` ~91 | The local rollback misses the write that failed. | P3. Affects local/test emulation only, not Firestore. |
| F15 | `lib/billing/reconcile.ts` ~463–464 | The abandonment audit is never retried. | P3. The operator routes are disabled (`OPERATOR_BILLING_ROUTES_ENABLED = false`). |
| F16 | `lib/billing/reconcile.ts` ~435 | Commit contention marks the operation as failed, so a retry with the same id is impossible. | P3. The operator routes are disabled. |
| F17 | `lib/billing/period-payment.ts` ~544–555 | The operator cooldown timestamp is dropped when the webhook or cron rebuilds the pending marker. | P3. The operator routes are disabled. |
| F18 | `lib/billing/operator-access.ts` | The operator identity is truncated to 64 characters. | P3. Audit fidelity only; the operator routes are disabled. |
| F19 | `lib/billing/reconcile.ts` ~261–263 | A lease takeover keeps the first operator's name in the audits. | P3. Audit attribution; the operator routes are disabled. |
| F20 | `lib/billing/refunds.ts` ~404–406 | The refund-review resolver can revoke access where the automatic rules would open a review instead. | P3. The resolver is operator-only, and the operator routes are disabled. |
| F21 | `docs/trustseal/paused-billing-pending-payments.md` ~12 | The doc says `billing_paused`, but the pause error code is `billing_temporarily_unavailable`. | P3 docs. Left unchanged on purpose in the F9 doc fix. |
| F22 | `docs/trustseal/plan-facts-backfill.md` ~55 | The docs do not say that a dry-run `complete` result covers only plan ids that subscriptions reference. | P3 docs. |
| F23 | `lib/billing/period-payment.ts` ~501–503 | The claim identity ignores the plan id. **UNVERIFIED: needs Razorpay to confirm how it behaves** (whether one invoice/payment can change plan between claims). | P3. Needs provider confirmation before any change. |
| F24 | `lib/billing/writer.ts` ~187–194 | The webhook verifier path has no deadline. | P3. The webhook route is bounded by the platform timeout; it needs a separate design. |

## Firestore emulator validation (F2)

**Status: PASSED at emulator level (2026-12-23), 10 of 10 tests.** This is evidence from the local Cloud Firestore
emulator (`cloud-firestore-emulator-v1.23.0`, Firebase CLI 16.0.1, Temurin JRE 25.0.5.1 LTS), project
`demo-trustseal` only. It is **not** a validation against Production Firestore. No defect was found, so no
implementation change was needed. A mutation check against the emulator (6 mutations of the adapter
preconditions, the retry loop and the webhook / cancel / pending-checkout writers) killed all 6.

Isolation: the tools were installed user-locally outside the repository, and the CLI ran with an empty
environment and an isolated HOME (no login, no credentials). The emulator was bound to 127.0.0.1:8080. The test
process ran with an empty environment except for the emulator variables, under a network guard that blocks every
non-loopback host. Every request it made went to `http://127.0.0.1:8080`, and nothing was blocked.

What is in place:

- `lib/store/firestore-adapter.ts` honours `FIRESTORE_EMULATOR_HOST` only when all of these hold:
  - `NODE_ENV` is not `production`;
  - the host is a loopback address (`localhost`, `127.0.0.1` or `[::1]`) with a port;
  - the project id starts with `demo-`.
- `eval/billing-firestore-emulator.test.mjs` contains nine tests that run against an emulator, plus the guard:
  - create-if-absent;
  - rejection of a stale `updateTime`;
  - a two-document all-or-nothing commit;
  - a racing writer followed by a re-read;
  - a retry after a lost response;
  - five concurrent increments;
  - a commit guarded by the current `updateTime` succeeds and advances the version;
  - a cancellation scheduled during renewal verification is kept, including when it lands inside the
    read→commit window (the emulator rejects the prepared commit, and the writer re-reads and recomputes);
  - a stale pending decision (also inside the commit window) and a pending checkout never replace a
    verified period.

  Without an emulator these nine tests are reported as **skipped**, not passed. A guard test always runs.

To run it (Firebase CLI 16 needs Java 25 or newer):

```
firebase emulators:start --only firestore --project demo-trustseal
# in another shell, from the repo root:
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_PROJECT_ID=demo-trustseal FIREBASE_API_KEY=emulator \
  node --experimental-strip-types --test --import ./eval/hooks.mjs eval/billing-firestore-emulator.test.mjs
```

Never point it at a real project: the adapter refuses any project id that does not start with `demo-`.
