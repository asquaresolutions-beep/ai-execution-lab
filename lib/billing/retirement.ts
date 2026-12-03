// ─────────────────────────────────────────────────────────────────
// lib/billing/retirement.ts  (billing-safety, CodeRabbit 8cd2e60 I8/I3/I4)
// Retire an UNPAID checkout at Razorpay before it is retired locally.
//
// A checkout that is only forgotten locally stays payable at Razorpay; paying it later
// would leave the customer charged but not entitled. So a checkout is retired locally
// ONLY when Razorpay itself confirms it has ended unpaid:
//   1. read the subscription (fresh GET);
//   2. paid (paid_count ≥ 1, or a paid status when paid_count is absent) → 'paid':
//      never retired — the caller adopts it or flags it;
//   3. already ended (cancelled / expired / completed) and unpaid → 'retired';
//   4. 'created' (unauthenticated) and unpaid → cancel it immediately
//      (cancel_at_cycle_end = false; Razorpay rejects `true` for created/authenticated),
//      then ALWAYS re-read: ended + unpaid → 'retired'; paid (a payment raced the cancel)
//      → 'paid'; anything else → 'unresolved';
//   5. 'authenticated' (the customer is mid-authorisation), halted/pending, an unknown
//      status, a failed read, a failed or uncertain cancel → 'unresolved': the caller
//      keeps it flagged and retries later; nothing is retired.
// Ports are injected (runtime-tested without network). No value imports.
// ─────────────────────────────────────────────────────────────────
import type { RazorpaySnapshot } from './webhook.ts'

export interface RetirementPorts {
  fetchSnapshot(subscriptionId: string): Promise<RazorpaySnapshot | null>
  cancelSubscription(subscriptionId: string, atCycleEnd: boolean): Promise<boolean>
}

export type RetireOutcome =
  | { status: 'retired'; providerStatus: string; cancelledNow: boolean }
  | { status: 'paid'; snapshot: RazorpaySnapshot }
  | { status: 'unresolved'; reason: 'fetch_failed' | 'identity_mismatch' | 'authenticated' | 'open_status' | 'paid_count_unknown' | 'cancel_failed' | 'not_ended_after_cancel' }

const ENDED = new Set(['cancelled', 'expired', 'completed'])
const PAID_STATUS = new Set(['active', 'pending', 'halted'])

/** PURE: does this snapshot show (or possibly show) a successful payment? */
export function snapshotPaid(snap: RazorpaySnapshot): boolean | null {
  if (typeof snap.paidCount === 'number') return snap.paidCount >= 1
  if (PAID_STATUS.has(snap.status)) return true
  if (snap.status === 'created') return false
  return null // ended / authenticated without paid_count: unknown
}

async function read(ports: RetirementPorts, id: string): Promise<RazorpaySnapshot | null> {
  try { return await ports.fetchSnapshot(id) } catch { return null }
}

/**
 * Retire subscription `subscriptionId` at Razorpay if — and only if — it is verifiably
 * unpaid and unauthenticated. `expectUid` (notes.uid) guards against acting on another
 * account's subscription.
 */
export async function retireUnpaidCheckout(subscriptionId: string, ports: RetirementPorts, expectUid?: string | null): Promise<RetireOutcome> {
  const snap = await read(ports, subscriptionId)
  if (!snap || snap.subscriptionId !== subscriptionId) return { status: 'unresolved', reason: 'fetch_failed' }
  if (expectUid && snap.uid != null && snap.uid !== expectUid) return { status: 'unresolved', reason: 'identity_mismatch' }
  const paid = snapshotPaid(snap)
  if (paid === true) return { status: 'paid', snapshot: snap }
  if (paid === null) return { status: 'unresolved', reason: snap.status === 'authenticated' ? 'authenticated' : 'paid_count_unknown' }
  if (ENDED.has(snap.status)) return { status: 'retired', providerStatus: snap.status, cancelledNow: false }
  if (snap.status === 'authenticated') return { status: 'unresolved', reason: 'authenticated' }
  if (snap.status !== 'created') return { status: 'unresolved', reason: 'open_status' }

  let cancelOk = false
  try { cancelOk = await ports.cancelSubscription(subscriptionId, false) } catch { cancelOk = false }
  // Never trust the cancel response alone: a payment may have raced the cancellation.
  const after = await read(ports, subscriptionId)
  if (!after || after.subscriptionId !== subscriptionId) return { status: 'unresolved', reason: cancelOk ? 'not_ended_after_cancel' : 'cancel_failed' }
  const paidAfter = snapshotPaid(after)
  if (paidAfter === true) return { status: 'paid', snapshot: after }
  if (paidAfter === false && ENDED.has(after.status)) return { status: 'retired', providerStatus: after.status, cancelledNow: true }
  return { status: 'unresolved', reason: cancelOk ? 'not_ended_after_cancel' : 'cancel_failed' }
}
