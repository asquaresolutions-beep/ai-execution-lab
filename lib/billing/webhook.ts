// ─────────────────────────────────────────────────────────────────
// lib/billing/webhook.ts  (asq-trustseal-billing-b2)
// PURE Razorpay subscription-webhook helpers — signature verification, event
// normalization, and the subscription state machine. No project VALUE imports
// (only node:crypto + a type-only model import that is erased at runtime), so the
// logic is unit-tested directly under `node --experimental-strip-types` with zero
// drift from shipped behavior. Mirrors lib/email/webhook.ts.
//
// Phase B2.1 scope: verifyRazorpaySignature / parseRazorpayEvent / applyTransition.
// NO route, NO cron, NO Razorpay API client, NO checkout, NO UI — those are later.
// applyTransition is the ONLY place subscription state is computed; the (future)
// route + reconcile cron both call it so webhook-driven and reconciled writes are
// byte-identical.
// ─────────────────────────────────────────────────────────────────
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Subscription, SubscriptionStatus, BillingInterval, BillingPlan, PlanConflict } from '@/lib/billing/model'
import { billingHoldFor, managedByFirstPaymentRelease, grantCapable, earnedPaidAccess, pausedFirstGrantHold, paidAccessUntil } from './model.ts'
import { PAID_BILLING_PAUSED } from './pause.ts'
import { planEvidenceTier } from './plans.ts'
import { upgradeIntentFor, atUpgradeBoundary } from './period-payment.ts'

/** Options of the state machine / reconcile (tests inject them; production passes none). */
export interface BillingOpts {
  paused?: boolean                              // defaults to PAID_BILLING_PAUSED
  env?: Record<string, string | undefined>      // plan-id configuration; defaults to process.env
}

/**
 * How a change may set the TIER (Release 1 — Business protection). The stored tier is set at
 * /subscribe (or /upgrade) time; a Razorpay plan id only counts as evidence of a tier when it is the
 * id already stored on the record or a configured plan id of that tier (planEvidenceTier).
 *  - trust      : no contradiction — record `tier` (the stored tier when there is one).
 *  - proOnly    : stored Pro, the plan id is a configured BUSINESS id without a recorded upgrade intent at
 *                 the next billing-cycle boundary — the tier, plan id AND paid period are kept (2026-12-22
 *                 owner policy: a Business plan id is not evidence of a paid upgrade, so it never extends
 *                 the Pro period either); only a change that does not extend paid access applies.
 *  - trust Business on a stored Pro record: ONLY with a recorded upgrade intent of this subscription and
 *                 account, at (never before) the next billing-cycle boundary. The raise is a CLAIM: the
 *                 writer / reconcile verify the Business period's payment with Razorpay before it is
 *                 kept (lib/billing/period-payment.ts); without verification nothing is raised or extended.
 *  - reduceOnly : stored Business with a Pro / unknown id, or stored Pro with an unknown id that differs
 *                 from the stored one — the tier, plan id and paid period are kept; only a change that does
 *                 not extend paid access (paidAccessUntil) is applied. A Business customer never silently
 *                 becomes Pro, and contradictory evidence never grants or extends a tier.
 */
export type PlanRule = { mode: 'trust'; tier: BillingPlan } | { mode: 'proOnly' } | { mode: 'reduceOnly' }
export function planRule(
  local: Subscription | null,
  planId: string | null | undefined,
  fallback: BillingPlan,
  env: Record<string, string | undefined> = process.env,
  periodStart: number | null = null,
): PlanRule {
  const stored = local?.plan === 'pro' || local?.plan === 'business' ? local.plan : null
  const seen = planEvidenceTier(planId, env)
  if (!local || !stored) return { mode: 'trust', tier: seen ?? fallback }
  if (!planId || planId === local.razorpayPlanId || seen === stored) return { mode: 'trust', tier: stored }
  if (stored === 'pro' && seen === 'business') return upgradeAtBoundary(local, planId, periodStart) ? { mode: 'trust', tier: 'business' } : { mode: 'proOnly' }
  if (stored === 'pro' && seen === null && !local.razorpayPlanId) return { mode: 'trust', tier: 'pro' } // nothing on record to contradict
  return { mode: 'reduceOnly' }
}

/**
 * PURE: does `local` carry a recorded upgrade intent for its own subscription and this Business plan id, and
 * does the claimed period start at (never before) the next billing-cycle boundary? (period-payment.ts)
 */
function upgradeAtBoundary(local: Subscription, planId: string | null | undefined, periodStart: number | null | undefined): boolean {
  const S = local.razorpaySubscriptionId
  if (!S || !earnedPaidPeriod(local, S)) return false
  const intent = upgradeIntentFor(local, S, planId)
  return !!intent && atUpgradeBoundary(local, intent, periodStart)
}

/**
 * Apply a non-trust PlanRule to `next` (computed from `current`). proOnly and reduceOnly both keep the
 * stored tier, plan id and paid period (CHANGED 2026-12-22: proOnly used to apply the change as Pro,
 * which extended the Pro period on a Business plan id — not evidence of a Pro payment).
 */
function constrainTier(current: Subscription, next: Subscription, rule: PlanRule): void {
  if (rule.mode === 'trust') { next.plan = rule.tier; return }
  next.razorpayPlanId = current.razorpayPlanId
  next.plan = current.plan
  next.currentStart = current.currentStart
  next.currentEnd = current.currentEnd
  next.cancelAtCycleEnd = current.cancelAtCycleEnd || next.cancelAtCycleEnd
}

// ── Business-tier protection: plan conflicts (observability; same shape and ids as Phase 1) ──
/**
 * PURE: does `current` hold an EARNED paid period of subscription `S` — a paid tier with a period
 * on that subscription, past 'created', and not held (paymentHold / firstPaymentPending)? Only such a
 * record has a verified tier and period to protect; for every other record planRule alone decides
 * (and a first paid grant is held while paid billing is paused).
 */
export function earnedPaidPeriod(current: Subscription | null | undefined, S: string): boolean {
  return !!current && (current.plan === 'pro' || current.plan === 'business') && current.razorpaySubscriptionId === S
    && current.status !== 'created' && current.status !== 'none' && !billingHoldFor(current, S)
    && typeof current.currentEnd === 'number'
}

export interface PlanConflictDecision { mode: PlanConflict['mode']; seenTier: PlanConflict['seenTier'] }

/** PURE: is `c` an open (unresolved) plan conflict? */
export function openPlanConflict(c: PlanConflict | null | undefined): boolean {
  return !!c && c.resolvedAt == null
}

/**
 * PURE: is the plan id Razorpay reports for the stored, EARNED subscription `S` contradictory
 * evidence (Phase 1's detection, with Release 1's never-raise rule for a Business id on Pro)?
 *  - the stored plan id, or a configured id of the stored tier → no conflict;
 *  - stored Pro, a configured Business id → pro_only (never raised, never extended), unless a recorded
 *    upgrade intent of this subscription starts at this period's (next cycle) boundary — then no conflict:
 *    the raise is a claim the writer / reconcile verify with Razorpay (period-payment.ts);
 *  - anything else (stored Business on a Pro id, any unknown id) → reduce_only;
 *  - no plan id is no evidence: an OPEN conflict of S stays in force (reduce_only only).
 */
export function planConflictFor(
  current: Subscription | null, S: string, planId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  periodStart: number | null = null,
): PlanConflictDecision | null {
  if (!current || !earnedPaidPeriod(current, S)) return null
  if (!planId) {
    const prev = current.planConflict
    return prev && openPlanConflict(prev) && prev.subscriptionId === S && prev.mode === 'reduce_only' ? { mode: 'reduce_only', seenTier: prev.seenTier } : null
  }
  if (current.razorpayPlanId != null && planId === current.razorpayPlanId) return null
  const seenTier = planEvidenceTier(planId, env)
  if (seenTier === current.plan) return null
  if (current.plan === 'pro' && seenTier === 'business') return upgradeAtBoundary(current, planId, periodStart) ? null : { mode: 'pro_only', seenTier }
  return { mode: 'reduce_only', seenTier }
}

/**
 * PURE: record the plan-conflict state of `next` (built from `current` for subscription S). With a
 * conflict: next.planConflict is the open marker (an open one of S for the same plan id and mode is
 * kept as it is; otherwise a new one, detectedAt = at). Without one: an open marker of S is RESOLVED
 * only by valid plan evidence — the stored plan id, or a configured id of the stored tier.
 */
export function markPlanConflict(
  current: Subscription | null, next: Subscription, S: string, planId: string | null | undefined,
  env: Record<string, string | undefined> | undefined, at: number, source: PlanConflict['source'],
  periodStart: number | null = null,
): PlanConflictDecision | null {
  const c = planConflictFor(current, S, planId, env, periodStart)
  const prev = current?.planConflict
  if (!c) {
    if (current && planId && prev && openPlanConflict(prev) && prev.subscriptionId === S
      && (current.plan === 'pro' || current.plan === 'business')
      && (planId === current.razorpayPlanId || planEvidenceTier(planId, env) === current.plan)) {
      next.planConflict = { ...prev, resolvedAt: at, resolvedBy: source, resolvedPlanId: planId }
    }
    return null
  }
  const cur = current as Subscription
  next.planConflict = prev && openPlanConflict(prev) && prev.subscriptionId === S && (planId == null || prev.seenPlanId === planId) && prev.mode === c.mode ? prev : {
    subscriptionId: S, storedTier: cur.plan as 'pro' | 'business', storedPlanId: cur.razorpayPlanId, seenPlanId: planId as string,
    seenTier: c.seenTier, mode: c.mode, source, detectedAt: at, resolvedAt: null, resolvedBy: null, resolvedPlanId: null,
  }
  return c
}

/** The PlanRule a conflict imposes (an earned record), else planRule's own decision. */
function effectiveRule(c: PlanConflictDecision | null, fallback: () => PlanRule): PlanRule {
  if (!c) return fallback()
  return c.mode === 'pro_only' ? { mode: 'proOnly' } : { mode: 'reduceOnly' }
}

/** What a run reports about a record's plan conflict (no customer, payment or secret data). */
export interface PlanConflictReport {
  state: 'open' | 'resolved'
  /** open: first recorded by this run. resolved: resolved by this run. */
  changedNow: boolean
  mode: PlanConflict['mode']
  storedTier: PlanConflict['storedTier']
  seenTier: PlanConflict['seenTier']
  detectedAt: number
  resolvedAt: number | null
}

/** PURE: the report of `after`'s plan conflict (`before` = the record this run started from). */
export function planConflictReport(before: Subscription | null, after: Subscription | null): PlanConflictReport | undefined {
  const c = after?.planConflict
  if (!c) return undefined
  const prev = before?.planConflict
  const open = openPlanConflict(c)
  if (!open && !(prev && openPlanConflict(prev) && prev.detectedAt === c.detectedAt)) return undefined // resolved earlier: history only
  return {
    state: open ? 'open' : 'resolved',
    changedNow: open ? !(prev && prev.detectedAt === c.detectedAt && prev.subscriptionId === c.subscriptionId) : true,
    mode: c.mode, storedTier: c.storedTier, seenTier: c.seenTier, detectedAt: c.detectedAt, resolvedAt: c.resolvedAt,
  }
}

// Audit action emitted for a status transition (consumed by the route's audit log).
export type BillingAuditAction =
  | 'billing.activate' | 'billing.renew' | 'billing.past_due'
  | 'billing.halted' | 'billing.cancel' | 'billing.expire'

/**
 * PURE: map a (previous → next) status change to the audit action to log, or null
 * when the change is not auditable (e.g. → created, or no real change). A move INTO
 * active is `activate` from a cold state, else `renew` (recurring charge / recovery).
 */
export function auditActionFor(prev: SubscriptionStatus | 'none', next: SubscriptionStatus): BillingAuditAction | null {
  switch (next) {
    case 'active': return prev === 'active' || prev === 'past_due' ? 'billing.renew' : 'billing.activate'
    case 'past_due': return 'billing.past_due'
    case 'halted': return 'billing.halted'
    case 'cancelled': return 'billing.cancel'
    case 'expired': return 'billing.expire'
    default: return null
  }
}

// ── Signature verification ────────────────────────────────────────
// Razorpay signs webhooks as hex HMAC-SHA256(rawBody, webhookSecret), delivered in
// the `x-razorpay-signature` header. Verify over the RAW body (before JSON.parse).
export function verifyRazorpaySignature(rawBody: string, signature: string, secret: string): boolean {
  if (!rawBody || !signature || !secret) return false
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signature, 'utf8')
  if (a.length !== b.length) return false // timingSafeEqual throws on length mismatch
  return timingSafeEqual(a, b)
}

// ── Event normalization ───────────────────────────────────────────
// The subscription lifecycle events we act on. 'subscription.updated' is handled
// (refresh plan/identity) but does not by itself change status.
export type RazorpayEventType =
  | 'subscription.authenticated'
  | 'subscription.activated'
  | 'subscription.charged'
  | 'subscription.pending'
  | 'subscription.halted'
  | 'subscription.cancelled'
  | 'subscription.completed'
  | 'subscription.updated'

// status to set per event ('updated' → null = leave status unchanged).
const STATUS_BY_EVENT: Record<RazorpayEventType, SubscriptionStatus | null> = {
  'subscription.authenticated': 'created',
  'subscription.activated': 'active',
  'subscription.charged': 'active',
  'subscription.pending': 'past_due',
  'subscription.halted': 'halted',
  'subscription.cancelled': 'cancelled',
  'subscription.completed': 'expired',
  'subscription.updated': null,
}

export interface NormalizedSubEvent {
  eventId: string            // x-razorpay-event-id (idempotency key)
  type: RazorpayEventType
  createdAt: number          // event time, ms (ordering key)
  subscriptionId: string
  uid: string | null         // from subscription.notes.uid (account mapping)
  planId: string | null
  razorpayStatus: string | null
  currentStart: number | null // ms
  currentEnd: number | null   // ms
  paymentId: string | null
  invoiceId: string | null
  amount: number | null       // minor units (paise), from the payment entity
  currency: string | null
  cancelAtCycleEnd: boolean | null // Razorpay sub `cancel_at_cycle_end` (null if absent)
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const secToMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : null)
// Razorpay sends booleans as true/false or 1/0; null when the field is absent.
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : v === 1 ? true : v === 0 ? false : null)

/**
 * Normalize a Razorpay webhook body into our subscription event, or null for
 * payloads we do not handle (non-subscription events, malformed). `eventId` is the
 * `x-razorpay-event-id` header (the route supplies it; falls back to body.id).
 */
export function parseRazorpayEvent(body: unknown, eventId: string): NormalizedSubEvent | null {
  if (!isObj(body)) return null
  const type = str(body.event)
  if (!type || !(type in STATUS_BY_EVENT)) return null

  const payload = isObj(body.payload) ? body.payload : null
  const subWrap = payload && isObj(payload.subscription) ? payload.subscription : null
  const sub = subWrap && isObj(subWrap.entity) ? subWrap.entity : null
  const subId = sub ? str(sub.id) : null
  if (!sub || !subId) return null

  const payWrap = payload && isObj(payload.payment) ? payload.payment : null
  const pay = payWrap && isObj(payWrap.entity) ? payWrap.entity : null
  const invWrap = payload && isObj(payload.invoice) ? payload.invoice : null
  const inv = invWrap && isObj(invWrap.entity) ? invWrap.entity : null
  const notes = isObj(sub.notes) ? sub.notes : null

  return {
    eventId: eventId || str(body.id) || '',
    type: type as RazorpayEventType,
    createdAt: secToMs(body.created_at) ?? 0,
    subscriptionId: subId,
    uid: notes ? str(notes.uid) : null,
    planId: str(sub.plan_id),
    razorpayStatus: str(sub.status),
    currentStart: secToMs(sub.current_start),
    currentEnd: secToMs(sub.current_end),
    paymentId: pay ? str(pay.id) : null,
    invoiceId: inv ? str(inv.id) : null,
    amount: pay && typeof pay.amount === 'number' ? pay.amount : null,
    currency: pay ? str(pay.currency) : null,
    cancelAtCycleEnd: bool(sub.cancel_at_cycle_end),
  }
}

// ── Builders ──────────────────────────────────────────────────────
// PURE: a fresh 'created' subscription record stamped at /subscribe time, before
// any webhook. Status is 'created' (NOT entitled) — Pro is granted only when the
// activation/charge webhook lands. The id == uid (one subscription per account).
export function pendingSubscription(
  uid: string,
  opts: { interval: BillingInterval; razorpaySubscriptionId: string; razorpayPlanId: string; razorpayCustomerId?: string | null; plan?: BillingPlan },
  now: number,
): Subscription {
  return {
    // Tier is decided by the caller (the /subscribe route knows the PlanOption tier)
    // and PRESERVED across transitions — keeps this pure module free of value imports.
    id: uid, accountId: uid, plan: opts.plan ?? 'pro', interval: opts.interval, status: 'created',
    razorpayCustomerId: opts.razorpayCustomerId ?? null,
    razorpaySubscriptionId: opts.razorpaySubscriptionId,
    razorpayPlanId: opts.razorpayPlanId,
    currentStart: null, currentEnd: null, cancelAtCycleEnd: false,
    scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: now,
  }
}

// ── State machine ─────────────────────────────────────────────────
function skeleton(uid: string, subscriptionId: string): Subscription {
  return {
    id: uid, accountId: uid, plan: 'pro', interval: null, status: 'created',
    razorpayCustomerId: null, razorpaySubscriptionId: subscriptionId, razorpayPlanId: null,
    currentStart: null, currentEnd: null, cancelAtCycleEnd: false,
    scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: 0,
  }
}

/**
 * Apply a normalized event to the current subscription, returning the next state.
 * PURE and deterministic (no clock — derives all timestamps from the event).
 *
 *  - Idempotent: re-applying the same eventId returns the current state unchanged.
 *  - Order-safe: an event OLDER than the last applied one is ignored, so a late
 *    `pending` can never downgrade an already-recovered `active` subscription.
 *  - Returns null only when no account can be resolved (no current doc AND no
 *    notes.uid on the event) — the caller logs/skips.
 */
export function applyTransition(current: Subscription | null, event: NormalizedSubEvent, opts: BillingOpts = {}): Subscription | null {
  const uid = current?.accountId ?? event.uid
  if (!uid) return null // cannot map event to an account

  if (current) {
    if (current.lastEventId === event.eventId) return current // idempotent replay
    if (current.lastEventAt != null && event.createdAt < current.lastEventAt) return current // out-of-order
  }

  // Release 1: a record managed by the first-payment release never ADOPTS another subscription here
  // (a replacement, or a superseded one sending a late event): adopting it would grant or change
  // paid access without that release's first-payment verification. The stored subscription and
  // its paid period are kept; recovery is that release's own reconcile, which verifies first.
  if (current && current.razorpaySubscriptionId && event.subscriptionId !== current.razorpaySubscriptionId && managedByFirstPaymentRelease(current)) return current

  // Release 1: never grant or adopt a HELD subscription (paymentHold / firstPaymentPending).
  if (current && billingHoldFor(current, event.subscriptionId)) {
    const mapped = STATUS_BY_EVENT[event.type]
    const held = heldTransition(current, event.subscriptionId, mapped)
    if (!held) return current
    held.lastEventId = event.eventId
    held.lastEventAt = event.createdAt
    held.updatedAt = event.createdAt
    return held
  }

  // Release 1 (2026-12-22): a DIFFERENT subscription never replaces one whose earned paid period still
  // grants access — paused or not (Release 1 cannot verify a replacement's payment). The stored
  // subscription, its status and its paid period are kept.
  if (current && current.razorpaySubscriptionId && event.subscriptionId !== current.razorpaySubscriptionId
    && earnedPaidPeriod(current, current.razorpaySubscriptionId) && paidAccessUntil(current) > event.createdAt) return current

  // Release 1 — paid billing PAUSED (lib/billing/pause.ts): never ADOPT a different subscription onto
  // a stored record, whatever the event (an old checkout paid late, or a late event of an abandoned
  // one): the stored subscription, its status and its paid period are kept.
  const paused = opts.paused ?? PAID_BILLING_PAUSED
  if (paused && current && current.razorpaySubscriptionId && event.subscriptionId !== current.razorpaySubscriptionId) return current

  const next: Subscription = { ...(current ?? skeleton(uid, event.subscriptionId)) }
  // Preserve the tier set at /subscribe time (pro/business); only default to 'pro'
  // when there's no prior record (e.g. an event seen before the pending write).
  next.plan = current?.plan ?? 'pro'
  if (event.subscriptionId) next.razorpaySubscriptionId = event.subscriptionId
  if (event.planId) next.razorpayPlanId = event.planId

  const mapped = STATUS_BY_EVENT[event.type]
  if (mapped) next.status = mapped

  switch (event.type) {
    case 'subscription.activated':
    case 'subscription.charged':
      if (event.currentStart != null) next.currentStart = event.currentStart
      if (event.currentEnd != null) next.currentEnd = event.currentEnd
      // A fresh charge clears any scheduled cancel unless Razorpay still flags it.
      next.cancelAtCycleEnd = event.cancelAtCycleEnd === true
      break
    case 'subscription.updated':
      // Cancel-at-cycle-end keeps status 'active' and arrives as `updated`; sync the
      // scheduled-cancel flag (and any period change) so the dashboard reflects it.
      if (event.currentEnd != null) next.currentEnd = event.currentEnd
      if (event.cancelAtCycleEnd != null) next.cancelAtCycleEnd = event.cancelAtCycleEnd
      break
    case 'subscription.cancelled':
      if (event.currentEnd != null) next.currentEnd = event.currentEnd
      // Cycle-end cancel keeps Pro until currentEnd; immediate cancel ends now.
      next.cancelAtCycleEnd = event.currentEnd != null && event.currentEnd > event.createdAt
      break
    // authenticated / pending / halted / completed: keep currentEnd as-is.
    default:
      break
  }

  // Release 1 — Business protection: the tier never follows an unproven plan id (see planRule). An
  // earned record's contradictory evidence is also recorded as a plan conflict (markPlanConflict).
  const conflict = markPlanConflict(current, next, event.subscriptionId, event.planId, opts.env, event.createdAt, 'webhook', event.currentStart)
  const rule = effectiveRule(conflict, () => planRule(current, event.planId, current?.plan ?? 'pro', opts.env, event.currentStart))
  if (current) constrainTier(current, next, rule)
  else if (rule.mode === 'trust') next.plan = rule.tier
  // an intent-backed raise claims the intent's interval (verified, with its payment, by the writer)
  if (current?.plan === 'pro' && next.plan === 'business' && current.upgradeIntent) next.interval = current.upgradeIntent.toInterval

  // Release 1 — paid billing PAUSED: a FIRST paid grant (this record never earned paid access on this
  // subscription) is not granted. The record stays unpaid, keeps the subscription identity, and gets a
  // durable firstPaymentPending note (paused_unverified) with the event's references; the hold keeps it
  // unpaid until the first-payment release verifies the payment with Razorpay. Renewals, recovery,
  // cancellation and halt of an already-paying subscription are not first grants and apply as before.
  if (paused && grantCapable(next) && !earnedPaidAccess(current, event.subscriptionId)) {
    const held = pausedFirstGrantHold(current ?? skeleton(uid, event.subscriptionId), mapped ?? current?.status ?? 'created', {
      source: 'webhook', accountId: uid, subscriptionId: event.subscriptionId, eventId: event.eventId, eventType: event.type,
      razorpayStatus: event.razorpayStatus, planId: event.planId, paymentId: event.paymentId, invoiceId: event.invoiceId,
      amount: event.amount, currency: event.currency, currentStart: event.currentStart, currentEnd: event.currentEnd, at: event.createdAt,
    })
    held.lastEventId = event.eventId
    held.lastEventAt = event.createdAt
    held.updatedAt = event.createdAt
    return held
  }

  // Contradictory plan evidence: apply only a change that does not extend paid access, and only when it
  // changes something (status / scheduled cancel); otherwise the event is a no-op on this record.
  // A newly recorded conflict is still persisted (the stored record + the marker; nothing else changes).
  if (rule.mode !== 'trust' && current && (paidAccessUntil(next) > paidAccessUntil(current)
    || (next.status === current.status && next.cancelAtCycleEnd === current.cancelAtCycleEnd))) {
    if (next.planConflict === current.planConflict) return current
    return { ...current, planConflict: next.planConflict, lastEventId: event.eventId, lastEventAt: event.createdAt, updatedAt: event.createdAt }
  }

  next.lastEventId = event.eventId
  next.lastEventAt = event.createdAt
  next.updatedAt = event.createdAt
  return next
}

// ── Reconciliation (snapshot-based healing) ───────────────────────
// When webhooks are missed/delayed/dropped, the reconcile path reads Razorpay's
// CURRENT subscription snapshot (the source of truth) and heals local state to
// match. Unlike applyTransition this is NOT event-ordered — the snapshot is
// authoritative now — but it deliberately leaves lastEventId/lastEventAt untouched
// so the webhook ordering guard still protects against post-reconcile stale events.

/**
 * Release 1 — PURE: the next record for a change to a HELD subscription `subscriptionId`
 * (billingHoldFor(current, subscriptionId) is set), or null = keep `current` unchanged:
 *  - a held subscription that is NOT the stored one (an unverified / refused replacement) is never
 *    adopted: nothing changes, so the stored subscription and its paid period stay as they are;
 *  - the stored subscription never moves into a paid state (active / past_due) and never gains a
 *    period here (activated / charged / pending / updated are ignored);
 *  - a move to a non-paid state (created / halted / cancelled / expired) records the STATUS only —
 *    the period and the scheduled-cancel flag are kept, the hold fields are kept.
 * deriveEntitlement grants nothing for a held stored subscription in any case (defence in depth).
 */
export function heldTransition(current: Subscription, subscriptionId: string, mapped: SubscriptionStatus | null): Subscription | null {
  if (subscriptionId !== current.razorpaySubscriptionId) return null
  if (!mapped || mapped === 'active' || mapped === 'past_due' || mapped === current.status) return null
  return { ...current, status: mapped }
}

// A normalized Razorpay subscription snapshot (from GET /subscriptions/:id).
export interface RazorpaySnapshot {
  subscriptionId: string
  status: string            // Razorpay's own status string
  uid: string | null        // notes.uid
  planId: string | null
  currentStart: number | null // ms
  currentEnd: number | null   // ms
  cancelAtCycleEnd: boolean | null
}

// Razorpay subscription status → our SubscriptionStatus. Unknown → null (skip,
// never guess — fail-closed: do not mutate state from an unrecognized status).
const RZ_STATUS_MAP: Record<string, SubscriptionStatus> = {
  created: 'created',
  authenticated: 'created',
  active: 'active',
  pending: 'past_due',
  halted: 'halted',
  paused: 'past_due',
  cancelled: 'cancelled',
  completed: 'expired',
  expired: 'expired',
}
export function mapRazorpayStatus(status: string): SubscriptionStatus | null {
  return RZ_STATUS_MAP[status] ?? null
}

export interface ReconcileResult {
  changed: boolean
  next: Subscription | null
  from: SubscriptionStatus | 'none'
  to: SubscriptionStatus | 'none'
  planConflict?: boolean   // Release 1: the snapshot's plan id contradicted the stored tier (planRule)
  conflictReport?: PlanConflictReport // the record's open (or just resolved) plan conflict, for the cron's report
}

/**
 * PURE: heal a local subscription against a Razorpay snapshot. Returns changed=false
 * (no write) when there is no drift, no account can be resolved, or the snapshot
 * status is unrecognized (fail-closed — never downgrade on an unknown status).
 */
export function reconcileSubscription(local: Subscription | null, snap: RazorpaySnapshot, now: number, opts: BillingOpts = {}): ReconcileResult {
  const uid = local?.accountId ?? snap.uid
  if (!uid) return { changed: false, next: null, from: local?.status ?? 'none', to: 'none' }

  const mapped = mapRazorpayStatus(snap.status)
  if (!mapped) return { changed: false, next: local, from: local?.status ?? 'none', to: local?.status ?? 'none', ...reportOf(local, local) }

  // Release 1: a HELD subscription is never healed into a paid state, given a period, or adopted.
  if (local && billingHoldFor(local, snap.subscriptionId)) {
    const held = heldTransition(local, snap.subscriptionId, mapped)
    if (!held) return { changed: false, next: local, from: local.status, to: local.status, ...reportOf(local, local) }
    held.updatedAt = now
    return { changed: true, next: held, from: local.status, to: held.status, ...reportOf(local, held) }
  }

  // Release 1 (2026-12-22): a different subscription never replaces an earned, still-granting one.
  if (local && local.razorpaySubscriptionId && snap.subscriptionId !== local.razorpaySubscriptionId
    && earnedPaidPeriod(local, local.razorpaySubscriptionId) && paidAccessUntil(local) > now) {
    return { changed: false, next: local, from: local.status, to: local.status, ...reportOf(local, local) }
  }

  // Release 1 — paid billing PAUSED: never adopt a snapshot of a different subscription.
  const paused = opts.paused ?? PAID_BILLING_PAUSED
  if (paused && local && local.razorpaySubscriptionId && snap.subscriptionId !== local.razorpaySubscriptionId) {
    return { changed: false, next: local, from: local.status, to: local.status, ...reportOf(local, local) }
  }

  const base = local ?? skeleton(uid, snap.subscriptionId)
  const next: Subscription = { ...base }
  next.status = mapped
  next.razorpaySubscriptionId = snap.subscriptionId
  if (snap.planId) next.razorpayPlanId = snap.planId
  if (snap.currentStart != null) next.currentStart = snap.currentStart
  if (snap.currentEnd != null) next.currentEnd = snap.currentEnd
  // Honor Razorpay's scheduled-cancel flag (covers cancels done directly in the
  // Razorpay dashboard); fall back to the cancelled-with-future-end inference.
  next.cancelAtCycleEnd = snap.cancelAtCycleEnd === true
    || (mapped === 'cancelled' && snap.currentEnd != null && snap.currentEnd > now)
  next.updatedAt = now

  // Release 1 — Business protection: the heal keeps the stored tier (this path used to write 'pro' on
  // every heal, downgrading a Business record); an unproven plan id never raises it (see planRule).
  const conflict = markPlanConflict(local, next, snap.subscriptionId, snap.planId, opts.env, now, 'reconcile', snap.currentStart)
  const rule = effectiveRule(conflict, () => planRule(local, snap.planId, 'pro', opts.env, snap.currentStart))
  if (local) constrainTier(local, next, rule)
  else if (rule.mode === 'trust') next.plan = rule.tier
  if (local?.plan === 'pro' && next.plan === 'business' && local.upgradeIntent) next.interval = local.upgradeIntent.toInterval
  const planConflict = rule.mode !== 'trust'
  if (local && rule.mode !== 'trust' && paidAccessUntil(next) > paidAccessUntil(local)) {
    if (next.planConflict === local.planConflict) {
      return { changed: false, next: local, from: local.status, to: local.status, planConflict, ...reportOf(local, local) }
    }
    const kept: Subscription = { ...local, planConflict: next.planConflict, updatedAt: now } // record the conflict only
    return { changed: true, next: kept, from: local.status, to: local.status, planConflict, ...reportOf(local, kept) }
  }

  // Release 1 — paid billing PAUSED: a snapshot is not proof of payment. A FIRST paid grant is held
  // (same rule and record as the webhook path); an already-paying subscription heals as before.
  if (paused && grantCapable(next) && !earnedPaidAccess(local, snap.subscriptionId)) {
    const held = pausedFirstGrantHold(base, mapped, {
      source: 'reconcile', accountId: uid, subscriptionId: snap.subscriptionId, eventId: null, eventType: null,
      razorpayStatus: snap.status, planId: snap.planId, paymentId: null, invoiceId: null, amount: null, currency: null,
      currentStart: snap.currentStart, currentEnd: snap.currentEnd, at: now,
    })
    held.updatedAt = now
    return { changed: true, next: held, from: local?.status ?? 'none', to: held.status }
  }

  const changed = !local
    || local.status !== next.status
    || local.currentEnd !== next.currentEnd
    || local.currentStart !== next.currentStart
    || local.razorpayPlanId !== next.razorpayPlanId
    || local.cancelAtCycleEnd !== next.cancelAtCycleEnd
    || local.planConflict !== next.planConflict
  if (!changed) return { changed: false, next: local, from: local.status, to: local.status, ...(planConflict ? { planConflict } : {}), ...reportOf(local, local) }

  return { changed: true, next, from: local?.status ?? 'none', to: next.status, ...(planConflict ? { planConflict } : {}), ...reportOf(local, next) }
}

function reportOf(before: Subscription | null, after: Subscription | null): { conflictReport?: PlanConflictReport } {
  const r = planConflictReport(before, after)
  return r ? { conflictReport: r } : {}
}
