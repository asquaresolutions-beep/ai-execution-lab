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
import type { Subscription, SubscriptionStatus, BillingInterval, BillingPlan, PlanIdentity, ReplacementIntent, SupersededSubscription, SupersededKind } from '@/lib/billing/model'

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
  /** subscription.notes.op — the server operation id stamped at /reactivate (CR-2); null if absent. */
  operationId: string | null
  /** Razorpay `paid_count` of the subscription in this payload; null when absent (never guessed). */
  paidCount?: number | null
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
    operationId: notes ? str(notes.op) : null,
    paidCount: typeof sub.paid_count === 'number' && Number.isFinite(sub.paid_count) ? sub.paid_count : null,
  }
}

// ── Plan tier validation ──────────────────────────────────────────
/** True only for the paid tiers a subscription may be sold/stored as ('pro' | 'business'). */
export function isPaidTier(plan: unknown): plan is Exclude<BillingPlan, 'free'> {
  return plan === 'pro' || plan === 'business'
}

/** Thrown when a subscription record would be built without a valid paid tier. */
export class InvalidPlanTierError extends Error {
  readonly code = 'invalid_plan_tier'
  constructor(received: unknown) {
    super(`invalid plan tier ${JSON.stringify(received ?? null)}: expected 'pro' or 'business'`)
    this.name = 'InvalidPlanTierError'
  }
}

// ── Builders ──────────────────────────────────────────────────────
// PURE: a fresh 'created' subscription record stamped at /subscribe time, before
// any webhook. Status is 'created' (NOT entitled) — Pro is granted only when the
// activation/charge webhook lands. The id == uid (one subscription per account).
//
// The tier is REQUIRED and validated: a missing or invalid plan throws
// InvalidPlanTierError — it is never silently defaulted to 'pro'. The caller (the
// /subscribe route) passes the catalog PlanOption tier, validated before any
// Razorpay side effect.
export function pendingSubscription(
  uid: string,
  opts: { interval: BillingInterval; razorpaySubscriptionId: string; razorpayPlanId: string; razorpayCustomerId?: string | null; plan: Exclude<BillingPlan, 'free'> },
  now: number,
): Subscription {
  if (!isPaidTier(opts.plan)) throw new InvalidPlanTierError(opts.plan)
  return {
    // Tier PRESERVED across transitions while the Razorpay plan id is unchanged.
    id: uid, accountId: uid, plan: opts.plan, interval: opts.interval, status: 'created',
    razorpayCustomerId: opts.razorpayCustomerId ?? null,
    razorpaySubscriptionId: opts.razorpaySubscriptionId,
    razorpayPlanId: opts.razorpayPlanId,
    currentStart: null, currentEnd: null, cancelAtCycleEnd: false,
    scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: now,
  }
}

// ── State machine ─────────────────────────────────────────────────
// A record built from an event/snapshot with no prior doc starts with NO paid tier;
// the tier is then derived only from a configured plan id (resolvePlanIdentity).
function skeleton(uid: string, subscriptionId: string): Subscription {
  return {
    id: uid, accountId: uid, plan: 'free', interval: null, status: 'created',
    razorpayCustomerId: null, razorpaySubscriptionId: subscriptionId, razorpayPlanId: null,
    currentStart: null, currentEnd: null, cancelAtCycleEnd: false,
    scheduledChange: null, lastEventId: null, lastEventAt: null, updatedAt: 0,
  }
}

// ── Plan identity (injected — this module stays pure) ─────────────
/**
 * Resolves a Razorpay plan id to its server-side identity, or null when the id is
 * unknown / unconfigured. Production injects plans.envPlanResolver; the default
 * here knows NO plans, so an unconfigured caller can never grant a paid tier.
 */
export type PlanResolver = ((planId: string) => PlanIdentity | null) & {
  /**
   * PAY-1: optional payment check for the ONE event this resolver was built for
   * (plans.priceCheckedResolver). Called with the tier + interval the record would be
   * granted, whichever way it was resolved (stored tier kept, configured plan id, or an
   * adopted replacement). `firstPayment` = the record had never been confirmed paid.
   * false → the payment contradicts the plan: no paid state is granted (paymentHold).
   */
  paymentMatches?: (identity: PlanIdentity, firstPayment: boolean) => boolean
  /**
   * CodeRabbit PR136 #12: the plan-IDENTITY resolver without any payment check (a price-checked
   * resolver exposes its base). Plan identity must never depend on payment validity: a payment that
   * contradicts the plan is refused by paymentMatches instead of making the record 'free'.
   */
  identity?: (planId: string) => PlanIdentity | null
}
const NO_PLANS: PlanResolver = () => null

/** PURE: the identity-only view of a resolver (its `identity` base when price-checked, else itself). */
export function identityResolver(r: PlanResolver): PlanResolver {
  return r.identity ?? r
}

export interface ResolvedPlan {
  plan: BillingPlan
  interval: BillingInterval | null
  /** true when the tier could not be established (unknown plan id) → plan 'free'. */
  unmapped: boolean
}

/**
 * PURE: decide the tier + interval a record should carry for an incoming plan id.
 *
 *  1. Same subscription and the event carries NO plan id → KEEP the stored paid
 *     tier (nothing new to resolve; the stored tier was set by our own server).
 *  2. The incoming plan id EQUALS the stored razorpayPlanId (same subscription, or a
 *     reactivation on the same plan) → keep the stored paid tier. Invariant that
 *     makes this safe: a paid tier is only ever stored together with a plan id that
 *     was CONFIGURED when it was stored (/subscribe, /upgrade, or rule 3), so this
 *     also keeps grandfathered subscribers when the RAZORPAY_PLAN_* ids later change.
 *  3. Any other non-null plan id — including a legacy record WITHOUT a stored
 *     razorpayPlanId (CodeRabbit CR-1) — is resolved ONLY from the configured plan
 *     ids via `resolve`; the stored tier is NOT preserved for it.
 *  4. Unknown / unconfigured plan id → plan 'free' (no entitlement), unmapped=true
 *     (callers report it for review). Never guess 'pro'.
 */
export function resolvePlanIdentity(
  current: Subscription | null,
  subscriptionId: string,
  planId: string | null,
  resolve: PlanResolver,
): ResolvedPlan {
  // Only a PAID stored tier is preserved; a stored 'free' (previously unmapped) is
  // re-resolved so a later-configured plan id can still map correctly.
  if (current && isPaidTier(current.plan)) {
    const sameSub = !current.razorpaySubscriptionId || current.razorpaySubscriptionId === subscriptionId
    const noIncomingPlan = planId == null
    const samePlan = planId != null && current.razorpayPlanId != null && planId === current.razorpayPlanId
    if ((sameSub && noIncomingPlan) || samePlan) {
      return { plan: current.plan, interval: current.interval, unmapped: false }
    }
  }
  const id = planId ? resolve(planId) : null
  if (id) return { plan: id.tier, interval: id.interval, unmapped: false }
  return { plan: 'free', interval: current?.interval ?? null, unmapped: true }
}

// ── Replacement lifecycle limits (CR-2) ───────────────────────────
/** Most recent superseded ids kept per account (older ids fall back to "unknown" → never adopted). */
export const SUPERSEDED_CAP = 20
/** An unpaid replacement older than this is abandoned (checkout links are not kept open forever). */
export const REPLACEMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** A 'creating' intent younger than this may still be inside its create request: never touched. */
export const REPLACEMENT_CREATE_GRACE_MS = 2 * 60 * 1000
/**
 * A 'creating' intent is abandoned after this long ONLY on a conclusive 'not_found'
 * lookup (never on an incomplete or failed one). It must exceed the lookup window's
 * upper bound, so the window is closed (no subscription can still enter it) by then.
 */
export const REPLACEMENT_CREATE_ABANDON_MS = 30 * 60 * 1000
/**
 * Operation-id lookup window around intent.createdAt (server ms). The subscription can
 * only have been created DURING the create call that followed the intent write (10 s
 * request timeout), so these margins only absorb clock skew between this server and
 * Razorpay. Bounding both sides keeps the searched set small and fixed.
 */
export const REPLACEMENT_LOOKUP_BEFORE_MS = 10 * 60 * 1000
export const REPLACEMENT_LOOKUP_AFTER_MS = 15 * 60 * 1000

// ── Superseded subscriptions (CR-2) ───────────────────────────────
/**
 * PURE: add `id` to a superseded list (deduped, newest last). The cap applies to RESOLVED
 * entries only: a 'retire_pending' entry (unpaid checkout not yet confirmed cancelled at
 * Razorpay) is never dropped — it blocks new checkouts until it is resolved.
 */
export function supersede(
  list: SupersededSubscription[] | undefined,
  id: string | null,
  kind: SupersededKind,
  at: number,
): SupersededSubscription[] {
  const base = (list ?? []).filter((x) => x.razorpaySubscriptionId !== id)
  if (!id) return list ?? []
  const next = [...base, { razorpaySubscriptionId: id, kind, at }]
  const keep = new Set(next.filter((x) => x.kind !== 'retire_pending').slice(-SUPERSEDED_CAP))
  return next.filter((x) => x.kind === 'retire_pending' || keep.has(x))
}

/** PURE: unpaid checkouts of this account whose retirement at Razorpay is not yet confirmed. */
export function retirePendingIds(current: Subscription | null | undefined): string[] {
  return (current?.supersededSubscriptions ?? []).filter((x) => x.kind === 'retire_pending').map((x) => x.razorpaySubscriptionId)
}

/** PURE: the recorded kind of a superseded subscription id (undefined when not superseded). */
export function supersededKindOf(current: Subscription | null, id: string): SupersededKind | undefined {
  return current?.supersededSubscriptions?.find((x) => x.razorpaySubscriptionId === id)?.kind
}
/** Superseded kinds that were NEVER paid as far as this account knows: any payment of them is unexpected. */
const NEVER_PAID_KINDS: ReadonlySet<SupersededKind> = new Set(['unpaid_checkout', 'abandoned_replacement', 'retire_pending'])

/**
 * PURE: does the payload carry explicit evidence that NO payment has been made yet?
 * Razorpay can deliver `subscription.activated` with `paid_count: 0` (CodeRabbit R2-5): such an
 * event never grants paid entitlement. A payload WITHOUT paid_count (legacy) is unchanged.
 */
export function explicitlyUnpaid(event: NormalizedSubEvent): boolean {
  return event.paidCount === 0
}

// ── Initial payment evidence (CodeRabbit R3-1) ────────────────────
/**
 * PURE: does the event carry evidence that the subscription HAS been paid? paid_count ≥ 1, or an
 * activation/charge that does not explicitly report paid_count 0 (legacy payloads without
 * paid_count keep their previous meaning). A pending / halted / cancelled / updated event without
 * paid_count ≥ 1 is NOT payment evidence.
 */
export function eventShowsPayment(event: NormalizedSubEvent): boolean {
  if (typeof event.paidCount === 'number' && event.paidCount >= 1) return true
  return ACTIVATION.has(event.type) && !explicitlyUnpaid(event)
}

/** PURE: does a Razorpay snapshot show a payment? paid_count ≥ 1, or status 'active' when paid_count is unknown. */
export function snapshotShowsPayment(snap: RazorpaySnapshot): boolean {
  if (typeof snap.paidCount === 'number') return snap.paidCount >= 1
  return snap.status === 'active'
}

/**
 * PURE: a record whose subscription has never been CONFIRMED paid: no record yet, the minimal
 * 'none' record, or a 'created' checkout. Every paid status (active / past_due / halted) is only
 * ever entered with payment evidence, so a record in one of them was paid at some point.
 */
export function neverPaidRecord(record: Subscription | null | undefined): boolean {
  return !record || record.status === 'created' || record.status === 'none'
}

/** Statuses deriveEntitlement grants on (with a period): never entered without payment evidence. */
const PAID_STATES: ReadonlySet<SubscriptionStatus> = new Set(['active', 'past_due', 'halted'])

/** PURE: is `status` one deriveEntitlement grants a paid tier on (with a period)? */
export function isPaidState(status: SubscriptionStatus): boolean {
  return PAID_STATES.has(status)
}

/**
 * PURE (CodeRabbit R3-1): keep a never-paid record unpaid when the event / snapshot applied to it
 * carries no payment evidence. Its status never moves into a paid state (it keeps the status it
 * had: 'created' / 'none'; an END — cancelled / expired — is still recorded), and it holds NO paid
 * period: currentStart / currentEnd / cancelAtCycleEnd are cleared, so neither the past_due grace
 * nor the cancelled / halted "rest of the paid period" can ever grant access. Records that were
 * paid before are never passed here (their behaviour is unchanged).
 */
export function holdUnpaid(prevStatus: SubscriptionStatus, next: Subscription): Subscription {
  return {
    ...next,
    status: PAID_STATES.has(next.status) ? prevStatus : next.status,
    currentStart: null,
    currentEnd: null,
    cancelAtCycleEnd: false,
  }
}

/**
 * PURE (CodeRabbit R4-1): Razorpay's `paid_count` is the subscription's CUMULATIVE number of
 * successful charges, so an event / snapshot that explicitly reports `paid_count: 0` is the
 * provider stating that THIS subscription has never been paid. Such evidence never grants:
 * whatever the stored status (e.g. a never-paid checkout already recorded `cancelled`), it
 * cannot move the record into a paid state and cannot set, extend or restore a paid period.
 * Stored values are KEPT — never cleared — so a previously paid record is not harmed by a
 * stale or out-of-order zero-payment payload (its own events carry paid_count ≥ 1).
 * Never-paid is deliberately NOT inferred from cleared period fields: `cancelled` with no period
 * can also be a paid subscription whose provider payloads carried no period (see the R4-1 audit).
 */
function keepUnpaidEvidence(prev: Subscription, next: Subscription): Subscription {
  return {
    ...next,
    status: PAID_STATES.has(next.status) ? prev.status : next.status,
    currentStart: prev.currentStart,
    currentEnd: prev.currentEnd,
    cancelAtCycleEnd: prev.cancelAtCycleEnd,
  }
}

/**
 * PURE (PAY-1): would this activation / charge grant a paid tier whose price its own payment
 * contradicts? Only consulted when the resolver carries a payment check (the webhook path) and
 * the event carries payment data. Pure: the check itself is injected.
 */
function paymentContradictsGrant(current: Subscription | null, event: NormalizedSubEvent, granted: Subscription, resolvePlan: PlanResolver): boolean {
  if (!resolvePlan.paymentMatches || !ACTIVATION.has(event.type)) return false
  if (event.amount == null && event.currency == null) return false // no payment data in this payload
  if (!isPaidTier(granted.plan) || !PAID_STATES.has(granted.status)) return false // grants nothing anyway
  if (!granted.interval) return true // fail closed: no catalog price to compare with
  return !resolvePlan.paymentMatches({ tier: granted.plan, interval: granted.interval }, neverPaidRecord(current))
}

/** PURE (PAY-1): the payment facts recorded with a refusal (for review; never a secret). */
function paymentNote(event: NormalizedSubEvent) {
  return { subscriptionId: event.subscriptionId, eventId: event.eventId, amount: event.amount, currency: event.currency, at: event.createdAt }
}

/**
 * PURE (PAY-1): refuse the grant and record why.
 *  - FIRST payment of a never-paid record: no paid state, no paid period, and a durable
 *    paymentHold on that subscription (deriveEntitlement then grants nothing for it, so a later
 *    snapshot-based heal cannot re-grant it).
 *  - charge of a record that was already paid: the paid state and period it ALREADY had are
 *    kept (not extended, not revoked); flagged for review, no hold.
 */
function refuseForPayment(current: Subscription | null, event: NormalizedSubEvent, granted: Subscription): Subscription {
  const note = paymentNote(event)
  if (neverPaidRecord(current)) return { ...holdUnpaid(current?.status ?? 'created', granted), paymentHold: note, lastPaymentReview: note }
  // CodeRabbit PR136 #12: the already-earned TIER is kept too (a contradictory charge naming another
  // plan must neither change the plan nor revoke the paid period it already had).
  const prev = current as Subscription
  return { ...keepUnpaidEvidence(prev, granted), plan: prev.plan, interval: prev.interval, razorpayPlanId: prev.razorpayPlanId, lastPaymentReview: note }
}

/** PURE: has this account explicitly moved away from subscription `id`? */
export function isSuperseded(current: Subscription | null, id: string): boolean {
  return !!current?.supersededSubscriptions?.some((x) => x.razorpaySubscriptionId === id)
}

/**
 * PURE: a replacement intent that still owns the account's next subscription.
 *  - known Razorpay id: until REPLACEMENT_TTL_MS (server ms); reconcile then abandons it
 *    from that subscription's own snapshot.
 *  - 'creating' (no id yet): ALWAYS — a subscription may exist whose create response was
 *    lost. It ends only through a conclusive lookup (found → attached; not_found after
 *    REPLACEMENT_CREATE_ABANDON_MS → cleared), never by age alone, so an incomplete or
 *    failing lookup can never let a new checkout create a second subscription (B1).
 */
export function hasFreshReplacementIntent(current: Subscription | null | undefined, now: number): boolean {
  const i = current?.replacementIntent
  if (!i) return false
  if (!i.razorpaySubscriptionId) return true
  return now - i.createdAt < REPLACEMENT_TTL_MS
}

// ── Subscription identity + ordering guard ────────────────────────
/**
 * What to do with an event, decided BEFORE any state is touched. Identity is checked
 * FIRST — no decision compares an event of one subscription with the timeline of
 * another, and no server clock is compared with Razorpay's.
 *
 *  - 'apply'      event of the STORED subscription (or no stored subscription yet)
 *  - 'out_of_order' event of the stored subscription older than its last applied event
 *  - 'duplicate'  same event id as the last applied one
 *  - 'adopt_replacement'     activation/charge of the EXPLICITLY expected replacement
 *                 (replacementIntent: matched by subscription id, or by notes.op while the
 *                 id is not yet stored), with matching account, operation and plan id — or
 *                 ANY event of it whose payload reports paid_count ≥ 1 (it was paid, e.g. a
 *                 halted/cancelled replacement whose activation webhook was lost)
 *  - 'correlate_replacement' another event of the expected replacement while its id is
 *                 not yet stored: records the id, changes nothing else
 *  - 'replacement_pending'   non-paying event of the expected replacement (authenticated,
 *                 pending, updated, HALTED — Razorpay can move a halted subscription back to
 *                 active — or an end whose paid_count is unknown) — no state change
 *  - 'replacement_abandoned' the expected replacement ENDED (cancelled/completed) with
 *                 paid_count 0 confirmed in the payload: the intent is cleared, the id superseded
 *  - 'replacement_mismatch'  looks like the expected replacement but the operation id or
 *                 plan id does not match — never adopted, flagged for review
 *  - 'superseded_payment'    activation/charge of a subscription this account already moved
 *                 away from: never adopted, but kept DURABLY (deferred) and flagged — the
 *                 customer may have paid an old checkout; it is never silently discarded
 *  - 'stale_subscription'    any other event of a superseded subscription — refused (no-op)
 *  - 'concurrent_subscription' activation/charge of an UNKNOWN subscription while the stored
 *                 one still renews — refused, kept durably (deferred), flagged (double charge?)
 *  - 'unexpected_subscription' any other event of an UNKNOWN subscription — never
 *                 automatically adopted; kept durably (deferred) so it can be re-processed
 *                 if it is later correlated
 *  - 'no_account' no stored record and no notes.uid
 */
export type EventDecision =
  | 'apply' | 'out_of_order' | 'duplicate'
  | 'adopt_replacement' | 'correlate_replacement' | 'replacement_pending' | 'replacement_abandoned' | 'replacement_mismatch'
  | 'superseded_payment' | 'stale_subscription' | 'concurrent_subscription' | 'unexpected_subscription'
  | 'stale_vs_provider'
  | 'no_account'

/** Decisions whose event is kept DURABLY (ledger status 'deferred', not processed) for later correlation. */
export function isDeferredDecision(d: EventDecision): boolean {
  return d === 'unexpected_subscription' || d === 'concurrent_subscription' || d === 'superseded_payment'
}

/** Decisions a human should review (reported by the webhook route). */
export function isReviewDecision(d: EventDecision): boolean {
  return d === 'concurrent_subscription' || d === 'unexpected_subscription' || d === 'replacement_mismatch' || d === 'superseded_payment'
}

const ACTIVATION: ReadonlySet<RazorpayEventType> = new Set(['subscription.activated', 'subscription.charged'])
/** Razorpay-confirmed END of a subscription (halted is NOT an end: it can return to active). */
const ENDED: ReadonlySet<RazorpayEventType> = new Set(['subscription.cancelled', 'subscription.completed'])

export function classifyEvent(current: Subscription | null, event: NormalizedSubEvent): EventDecision {
  if (!current) return event.uid ? 'apply' : 'no_account'
  if (current.lastEventId === event.eventId) return 'duplicate'

  const stored = current.razorpaySubscriptionId
  const E = event.subscriptionId
  // 1. the stored subscription: normal, order-guarded state machine
  if (!stored || stored === E) {
    const isOlder = current.lastEventAt != null && event.createdAt < current.lastEventAt
    return isOlder ? 'out_of_order' : 'apply'
  }

  // 2. the EXPLICITLY expected replacement (by stored id, or by operation id before the id is stored)
  const intent = current.replacementIntent ?? null
  const byId = !!intent?.razorpaySubscriptionId && intent.razorpaySubscriptionId === E
  const byOp = !!intent && !intent.razorpaySubscriptionId && !!event.operationId && event.operationId === intent.operationId
  if (intent && (byId || byOp)) {
    const accountOk = event.uid != null && event.uid === current.accountId
    const operationOk = event.operationId == null ? byId : event.operationId === intent.operationId
    const planOk = event.planId != null && event.planId === intent.razorpayPlanId
    if (!accountOk || !operationOk || !planOk) return 'replacement_mismatch'
    // Adopt ONLY on payment evidence (CodeRabbit R2-5): paid_count ≥ 1, or an activation/charge
    // whose payload does not say otherwise. An explicit paid_count 0 keeps it correlated.
    const paid = typeof event.paidCount === 'number' && event.paidCount >= 1
    if (paid || (ACTIVATION.has(event.type) && !explicitlyUnpaid(event))) return 'adopt_replacement'
    // Abandon only on a Razorpay-confirmed end that is confirmed UNPAID; an end with an
    // unknown paid_count waits for reconcile (which reads paid_count from the snapshot).
    if (ENDED.has(event.type) && event.paidCount === 0) return 'replacement_abandoned'
    return byOp ? 'correlate_replacement' : 'replacement_pending'
  }

  // 3. a subscription this account already moved away from: never takes over. A PAYMENT of
  //    it is kept durably and flagged (never silently discarded); other events are no-ops.
  //    CodeRabbit R2-2: payment EVIDENCE (paid_count ≥ 1) in any event of a checkout this account
  //    never paid (unpaid / abandoned / retirement pending) is flagged too — e.g. only its later
  //    `cancelled` arrives because the charge webhook was lost. The end of a previously PAID
  //    subscription (replaced / ended) legitimately carries paid_count ≥ 1 and stays a no-op.
  if (isSuperseded(current, E)) {
    if (ACTIVATION.has(event.type)) return 'superseded_payment'
    const kind = supersededKindOf(current, E)
    const paidEvidence = typeof event.paidCount === 'number' && event.paidCount >= 1
    return paidEvidence && kind && NEVER_PAID_KINDS.has(kind) ? 'superseded_payment' : 'stale_subscription'
  }

  // 4. an UNKNOWN subscription: never automatically adopted
  if (ACTIVATION.has(event.type)) {
    const storedRenews = current.status === 'active' && !current.cancelAtCycleEnd
    return storedRenews ? 'concurrent_subscription' : 'unexpected_subscription'
  }
  return 'unexpected_subscription'
}

/**
 * PURE: switch the record to its expected replacement (shared by the webhook path and the
 * reconcile path so both write identical state). The previous subscription is superseded
 * ('replaced'); the tier/interval/plan come from the intent (set server-side from the
 * configured catalog when the replacement was created); the intent is cleared.
 */
export function adoptReplacement(
  current: Subscription,
  intent: ReplacementIntent,
  data: {
    subscriptionId: string
    status: SubscriptionStatus
    currentStart: number | null
    currentEnd: number | null
    cancelAtCycleEnd: boolean
    lastEventId: string | null
    lastEventAt: number | null
    at: number
  },
): Subscription {
  const tierOk = isPaidTier(intent.tier)
  return {
    ...current,
    supersededSubscriptions: supersede(current.supersededSubscriptions, current.razorpaySubscriptionId, 'replaced', data.at),
    razorpaySubscriptionId: data.subscriptionId,
    razorpayPlanId: intent.razorpayPlanId,
    plan: tierOk ? intent.tier : 'free',
    interval: intent.interval,
    status: data.status,
    currentStart: data.currentStart,
    currentEnd: data.currentEnd,
    cancelAtCycleEnd: data.cancelAtCycleEnd,
    scheduledChange: null,
    replacementIntent: null,
    lastEventId: data.lastEventId,
    lastEventAt: data.lastEventAt,
    updatedAt: data.at,
  }
}

// ── Provider confirmation of ambiguous events (CodeRabbit 8cd2e60 I6 / I12) ──
// Razorpay documents no webhook delivery order, and a locally written plan change (/upgrade)
// or a snapshot-based adoption carries no provider event time. Two kinds of 'apply' events
// are therefore confirmed against Razorpay's CURRENT state before they change the record:
//   • a PLAN CHANGE of the stored subscription (event plan id ≠ stored plan id);
//   • a DOWNGRADE of an active record to past_due / halted (subscription.pending / .halted).
// If Razorpay currently shows otherwise (another plan / still active) the event is stale:
// acknowledged, recorded, and not applied ('stale_vs_provider').

/** PURE: does this 'apply' event need confirmation against the provider before it is applied? */
export function needsProviderConfirmation(current: Subscription | null, event: NormalizedSubEvent): boolean {
  if (!current) return false
  const planChange = event.planId != null && current.razorpayPlanId != null && event.planId !== current.razorpayPlanId
  const downgrade = (event.type === 'subscription.pending' || event.type === 'subscription.halted') && current.status === 'active'
  return planChange || downgrade
}

/**
 * PURE: does Razorpay's current snapshot contradict the event (→ the event is stale)?
 *  - plan change: the snapshot must show the event's plan id;
 *  - downgrade: the snapshot must show the event's TARGET status (pending → past_due,
 *    halted → halted). Any other state — active (recovered), cancelled, completed, … — means
 *    the event is stale: a cancelled subscription is never written as past_due (which would
 *    grant a grace window that cancelled does not; CodeRabbit R2-1).
 */
export function contradictsProvider(current: Subscription, event: NormalizedSubEvent, snap: RazorpaySnapshot): boolean {
  const planChange = event.planId != null && current.razorpayPlanId != null && event.planId !== current.razorpayPlanId
  if (planChange && snap.planId !== event.planId) return true
  const downgrade = (event.type === 'subscription.pending' || event.type === 'subscription.halted') && current.status === 'active'
  if (downgrade && mapRazorpayStatus(snap.status) !== STATUS_BY_EVENT[event.type]) return true
  return false
}

// Paid states an `authenticated` event (the very first step of a subscription) must
// never move a record back from.
const PAID_OR_LATER: ReadonlySet<SubscriptionStatus> = new Set(['active', 'past_due', 'halted', 'cancelled', 'expired'])

/**
 * Apply a normalized event to the current subscription, returning the next state.
 * PURE and deterministic (no clock — derives all timestamps from the event).
 *
 *  - Identity-safe (CR-2): only the stored subscription's events change its state; the
 *    ONLY way to switch to another subscription is adopting the explicitly expected
 *    replacement (classifyEvent). An old or unknown subscription can never take over.
 *  - Idempotent: re-applying the same eventId returns the current state unchanged.
 *  - Order-safe: an event OLDER than the last applied one is ignored, so a late
 *    `pending` can never downgrade an already-recovered `active` subscription; a late
 *    `authenticated` never moves a paid record back to 'created'.
 *  - Plan-safe: the tier follows resolvePlanIdentity — preserved while the plan id
 *    is unchanged, otherwise only from a configured plan id; unknown → 'free'.
 *  - Returns null only when no account can be resolved (no current doc AND no
 *    notes.uid on the event) — the caller logs/skips. Every other refusal returns
 *    `current` itself (reference-equal), which callers treat as a no-op.
 */
export function applyTransition(
  current: Subscription | null,
  event: NormalizedSubEvent,
  resolvePlan: PlanResolver = NO_PLANS,
): Subscription | null {
  const decision = classifyEvent(current, event)
  if (decision === 'no_account') return null

  if (current && decision === 'adopt_replacement') {
    const intent = current.replacementIntent as ReplacementIntent
    // CodeRabbit PR136 #11: an event without a fixed target status (subscription.updated) adopts
    // with the status Razorpay REPORTS for the replacement (halted / cancelled / completed are kept
    // as such — never assumed active). Unknown or unpaid ('created') → not adopted: the replacement
    // stays pending (same rule as reconcileReplacement's 'unknown_status').
    const fixed = STATUS_BY_EVENT[event.type]
    const adoptStatus = fixed ?? (event.razorpayStatus ? mapRazorpayStatus(event.razorpayStatus) : null)
    if (!adoptStatus || adoptStatus === 'created') return current
    const adopted = adoptReplacement(current, intent, {
      subscriptionId: event.subscriptionId,
      status: adoptStatus,
      currentStart: event.currentStart,
      currentEnd: event.currentEnd,
      cancelAtCycleEnd: event.cancelAtCycleEnd === true || (adoptStatus === 'cancelled' && event.currentEnd != null && event.currentEnd > event.createdAt),
      lastEventId: event.eventId,
      lastEventAt: event.createdAt,
      at: event.createdAt,
    })
    // PAY-1: the replacement's FIRST payment must match its catalog price. On a mismatch it is NOT
    // adopted: the record keeps the subscription (and paid period) it had, and the replacement is
    // held, so no later heal can adopt it into a paid tier.
    if (paymentContradictsGrant(null, event, adopted, resolvePlan)) {
      const note = paymentNote(event)
      return { ...current, paymentHold: note, lastPaymentReview: note, updatedAt: event.createdAt }
    }
    return adopted
  }
  if (current && decision === 'correlate_replacement') {
    const intent = current.replacementIntent as ReplacementIntent
    return { ...current, replacementIntent: { ...intent, razorpaySubscriptionId: event.subscriptionId, state: 'awaiting_payment' } }
  }
  if (current && decision === 'replacement_abandoned') {
    return {
      ...current,
      replacementIntent: null,
      supersededSubscriptions: supersede(current.supersededSubscriptions, event.subscriptionId, 'abandoned_replacement', event.createdAt),
    }
  }
  if (decision !== 'apply') return current

  const uid = (current?.accountId ?? event.uid) as string
  const next: Subscription = { ...(current ?? skeleton(uid, event.subscriptionId)) }
  // CodeRabbit PR136 #12: the plan IDENTITY is resolved independently of payment validity; the
  // payment is then checked against the tier that would be granted (paymentContradictsGrant), so
  // a contradictory charge is refused WITHOUT turning an earned paid record into 'free'.
  const resolved = resolvePlanIdentity(current, event.subscriptionId, event.planId, identityResolver(resolvePlan))
  next.plan = resolved.plan
  next.interval = resolved.interval
  if (event.subscriptionId) next.razorpaySubscriptionId = event.subscriptionId
  if (event.planId) next.razorpayPlanId = event.planId

  const mapped = STATUS_BY_EVENT[event.type]
  const regress = event.type === 'subscription.authenticated' && current != null && PAID_OR_LATER.has(current.status)
  if (mapped && !regress) next.status = mapped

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

  // CodeRabbit R2-5 / R3-1: a subscription never confirmed paid gains NO paid state and NO paid
  // period from an event without payment evidence — e.g. `activated` with paid_count 0, then a
  // `pending` / `halted` / `cancelled` with paid_count 0. The confirmed charge grants it.
  // CodeRabbit R4-1: whatever the stored status, an explicit paid_count 0 never grants (kept as stored).
  const held = neverPaidRecord(current) && !eventShowsPayment(event) ? holdUnpaid(current?.status ?? 'created', next)
    : current && explicitlyUnpaid(event) ? keepUnpaidEvidence(current, next)
      : next
  // PAY-1: the payment of an activation / charge must match the price of the tier it would grant,
  // also when the stored tier is kept (same plan id, resolvePlanIdentity rules 1/2).
  const out = paymentContradictsGrant(current, event, held, resolvePlan) ? refuseForPayment(current, event, held) : held

  out.lastEventId = event.eventId
  out.lastEventAt = event.createdAt
  out.updatedAt = event.createdAt
  return out
}

// ── Reconciliation (snapshot-based healing) ───────────────────────
// When webhooks are missed/delayed/dropped, the reconcile path reads Razorpay's
// CURRENT subscription snapshot (the source of truth) and heals local state to
// match. Unlike applyTransition this is NOT event-ordered — the snapshot is
// authoritative now — but it deliberately leaves lastEventId/lastEventAt untouched
// so the webhook ordering guard still protects against post-reconcile stale events.

// A normalized Razorpay subscription snapshot (from GET /subscriptions/:id).
export interface RazorpaySnapshot {
  subscriptionId: string
  status: string            // Razorpay's own status string
  uid: string | null        // notes.uid
  planId: string | null
  currentStart: number | null // ms
  currentEnd: number | null   // ms
  cancelAtCycleEnd: boolean | null
  /** notes.op (CR-2); null/undefined when absent. */
  operationId?: string | null
  /** Razorpay `paid_count` — number of successful charges; null/undefined when unknown. */
  paidCount?: number | null
  /** Razorpay `short_url` (hosted authorisation/checkout link); null/undefined when absent. */
  shortUrl?: string | null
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
  /** The snapshot is not of the stored subscription / account → never applied. */
  identityMismatch?: boolean
  /** The snapshot's plan id has no configured identity → tier set to 'free'. */
  unmappedPlan?: boolean
}

/**
 * PURE: heal a local subscription against a Razorpay snapshot. Returns changed=false
 * (no write) when there is no drift, no account can be resolved, the snapshot is
 * not OF the stored subscription/account (identity guard), or the snapshot status
 * is unrecognized (fail-closed — never downgrade on an unknown status).
 *
 * The tier is NOT hardcoded: it follows resolvePlanIdentity (stored tier kept
 * while the plan id is unchanged; otherwise only a configured plan id; unknown →
 * 'free', flagged unmappedPlan).
 */
export function reconcileSubscription(
  local: Subscription | null,
  snap: RazorpaySnapshot,
  now: number,
  resolvePlan: PlanResolver = NO_PLANS,
): ReconcileResult {
  const uid = local?.accountId ?? snap.uid
  if (!uid) return { changed: false, next: null, from: local?.status ?? 'none', to: 'none' }

  // Identity guard: only a snapshot of the STORED subscription, carrying THIS
  // account's notes.uid (when present), may heal the record.
  if (local && (
    (local.razorpaySubscriptionId != null && snap.subscriptionId !== local.razorpaySubscriptionId)
    || (snap.uid != null && snap.uid !== local.accountId)
  )) {
    return { changed: false, next: local, from: local.status, to: local.status, identityMismatch: true }
  }

  const mapped = mapRazorpayStatus(snap.status)
  if (!mapped) return { changed: false, next: local, from: local?.status ?? 'none', to: local?.status ?? 'none' }

  const base = local ?? skeleton(uid, snap.subscriptionId)
  const healed: Subscription = { ...base }
  const resolved = resolvePlanIdentity(local, snap.subscriptionId, snap.planId, resolvePlan)
  healed.plan = resolved.plan
  healed.interval = resolved.interval
  healed.status = mapped
  healed.razorpaySubscriptionId = snap.subscriptionId
  if (snap.planId) healed.razorpayPlanId = snap.planId
  if (snap.currentStart != null) healed.currentStart = snap.currentStart
  if (snap.currentEnd != null) healed.currentEnd = snap.currentEnd
  // Honor Razorpay's scheduled-cancel flag (covers cancels done directly in the
  // Razorpay dashboard); fall back to the cancelled-with-future-end inference.
  healed.cancelAtCycleEnd = snap.cancelAtCycleEnd === true
    || (mapped === 'cancelled' && snap.currentEnd != null && snap.currentEnd > now)
  // CodeRabbit R2-5 / R3-1: a snapshot without payment evidence (paid_count 0) never promotes a
  // never-paid record into a paid state and never gives it a paid period (no grace, no
  // cancelled / halted "rest of period"); the same rule as the webhook path.
  // CodeRabbit R4-1: a snapshot reporting paid_count 0 never grants, whatever the stored status.
  const next = neverPaidRecord(local) && !snapshotShowsPayment(snap) ? holdUnpaid(base.status, healed)
    : local && snap.paidCount === 0 ? keepUnpaidEvidence(local, healed)
      : healed
  next.updatedAt = now

  const changed = !local
    || local.status !== next.status
    || local.currentEnd !== next.currentEnd
    || local.currentStart !== next.currentStart
    || local.razorpayPlanId !== next.razorpayPlanId
    || local.cancelAtCycleEnd !== next.cancelAtCycleEnd
    || local.plan !== next.plan
    || local.interval !== next.interval
  if (!changed) return { changed: false, next: local, from: local.status, to: local.status }

  return { changed: true, next, from: local?.status ?? 'none', to: next.status, unmappedPlan: resolved.unmapped || undefined }
}

// ── Replacement recovery from a Razorpay snapshot (CR-2) ──────────
export type ReplacementDecision =
  | { kind: 'adopt'; next: Subscription }
  | { kind: 'wait'; reason: 'not_paid_yet' | 'charge_pending' | 'unknown_status' | 'halted_unpaid' | 'payment_hold' }
  /** Ended at Razorpay (cancelled/expired/completed) and unpaid: provider-confirmed, retire locally. */
  | { kind: 'abandon'; next: Subscription; reason: 'ended_unpaid' }
  /**
   * Past the local TTL but still OPEN at Razorpay: it must first be retired AT RAZORPAY
   * (verified unpaid, cancelled, re-read) — the caller commits `next` only after that.
   */
  | { kind: 'retire'; next: Subscription; reason: 'expired_unpaid' }
  | { kind: 'mismatch'; reason: 'subscription' | 'account' | 'operation' | 'plan' | 'no_intent' }

/** Razorpay statuses that END a subscription for good (halted is NOT one: it can return to active). */
const RZ_ENDED = new Set(['cancelled', 'expired', 'completed'])

/**
 * PURE: decide what to do with the record's expected replacement given Razorpay's
 * CURRENT snapshot of exactly that subscription (fetched by its stored id).
 *  - Identity: the snapshot must be OF the expected subscription, carry THIS account's
 *    notes.uid, the intent's notes.op (when present) and the intent's plan id —
 *    otherwise 'mismatch' (never adopted, never cleared).
 *  - Paid (paid_count ≥ 1, or status 'active' when paid_count is unknown) → 'adopt',
 *    with the status Razorpay reports now (active / past_due / cancelled-but-paid …).
 *  - Unpaid and ended in Razorpay → 'abandon' (documented terminal outcome).
 *  - Unpaid and still open: 'wait' until REPLACEMENT_TTL_MS, then 'abandon'.
 * The watermark after adoption is the snapshot's current period start (Razorpay's
 * clock), so older events of the new subscription are ignored as out-of-order.
 */
export function reconcileReplacement(local: Subscription, snap: RazorpaySnapshot, now: number): ReplacementDecision {
  const intent = local.replacementIntent
  if (!intent || !intent.razorpaySubscriptionId) return { kind: 'mismatch', reason: 'no_intent' }
  if (snap.subscriptionId !== intent.razorpaySubscriptionId) return { kind: 'mismatch', reason: 'subscription' }
  if (snap.uid == null || snap.uid !== local.accountId) return { kind: 'mismatch', reason: 'account' }
  if (snap.operationId != null && snap.operationId !== intent.operationId) return { kind: 'mismatch', reason: 'operation' }
  if (snap.planId !== intent.razorpayPlanId) return { kind: 'mismatch', reason: 'plan' }

  const paid = typeof snap.paidCount === 'number' ? snap.paidCount >= 1 : snap.status === 'active'
  // PAY-1: its first payment contradicted the plan price → never adopted from a snapshot (no amount there).
  if (paid && local.paymentHold?.subscriptionId === intent.razorpaySubscriptionId) return { kind: 'wait', reason: 'payment_hold' }
  if (paid) {
    const mapped = mapRazorpayStatus(snap.status)
    if (!mapped || mapped === 'created') return { kind: 'wait', reason: 'unknown_status' }
    return {
      kind: 'adopt',
      next: adoptReplacement(local, intent, {
        subscriptionId: snap.subscriptionId,
        status: mapped,
        currentStart: snap.currentStart,
        currentEnd: snap.currentEnd,
        cancelAtCycleEnd: snap.cancelAtCycleEnd === true || (mapped === 'cancelled' && snap.currentEnd != null && snap.currentEnd > now),
        lastEventId: null,
        lastEventAt: snap.currentStart,
        at: now,
      }),
    }
  }
  const cleared: Subscription = {
    ...local,
    replacementIntent: null,
    supersededSubscriptions: supersede(local.supersededSubscriptions, intent.razorpaySubscriptionId, 'abandoned_replacement', now),
  }
  // An unpaid status without a reliable paid_count is never treated as "ended unpaid".
  if (typeof snap.paidCount !== 'number' && snap.status !== 'created') return { kind: 'wait', reason: 'unknown_status' }
  if (RZ_ENDED.has(snap.status)) return { kind: 'abandon', reason: 'ended_unpaid', next: cleared }
  if (snap.status === 'halted') return { kind: 'wait', reason: 'halted_unpaid' } // may still recover to active
  if (now - intent.createdAt >= REPLACEMENT_TTL_MS) return { kind: 'retire', reason: 'expired_unpaid', next: cleared }
  return { kind: 'wait', reason: snap.status === 'pending' ? 'charge_pending' : 'not_paid_yet' }
}
