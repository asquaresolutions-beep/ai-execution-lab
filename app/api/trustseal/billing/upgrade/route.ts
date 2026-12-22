// POST /api/trustseal/billing/upgrade  (asq-trustseal-hardening; rewritten 2026-12-22)
// Cycle-end Pro → Business upgrade. This route NEVER assigns Business: it records an explicit
// upgrade intent for the account's existing, earned Pro subscription (lib/billing/upgrade-intent.ts)
// and then asks Razorpay to move THAT subscription to the configured Business plan from its next
// billing cycle (schedule_change_at cycle_end; no proration, the paid Pro period is unchanged).
// Business is granted only when the first Business period of that subscription is provider-verified
// (lib/billing/period-payment.ts: intent, same subscription, account, configured Business plan id,
// exact INR catalog price, paid invoice of that period, captured + unrefunded payment, cycle
// boundary). Until then the account stays Pro. Order: intent first, then Razorpay — if Razorpay
// refuses, the intent is withdrawn; if its answer is lost after it scheduled the change, the Business
// charge arrives without an intent and is held as a plan conflict (never an early grant).
// Switched off (lib/billing/pause.ts IN_PLACE_UPGRADE_ENABLED = false) and paused (PAID_BILLING_PAUSED).
import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { PAID_BILLING_PAUSED, BILLING_PAUSED_ERROR, IN_PLACE_UPGRADE_ENABLED, UPGRADE_UNAVAILABLE_ERROR } from '@/lib/billing/pause'
import { requireUser } from '@/lib/trustseal/account'
import { getStore } from '@/lib/store/adapter'
import { getEntitlement, getSubscription } from '@/lib/billing/entitlement'
import { scheduleSubscriptionPlanChange } from '@/lib/billing/razorpay'
import { planCycleEndUpgrade, withUpgradeIntent, withoutUpgradeIntent } from '@/lib/billing/upgrade-intent'
import { SUBSCRIPTIONS } from '@/lib/billing/model'
import type { Subscription } from '@/lib/billing/model'
import { reportError } from '@/lib/observability/errors'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'cache-control': 'private, no-store' }

export async function POST(req: Request) {
  const user = await requireUser(req)
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (PAID_BILLING_PAUSED) {
    return NextResponse.json({ error: BILLING_PAUSED_ERROR }, { status: 503, headers: { 'cache-control': 'private, no-store' } })
  }
  if (!IN_PLACE_UPGRADE_ENABLED) {
    return NextResponse.json({ error: UPGRADE_UNAVAILABLE_ERROR }, { status: 503, headers: { 'cache-control': 'private, no-store' } })
  }
  const ent = await getEntitlement(user.uid)
  if (!ent.active || ent.plan !== 'pro') {
    return NextResponse.json({ error: 'not_eligible', plan: ent.plan }, { status: 409, headers: NO_STORE })
  }
  const sub = await getSubscription(user.uid)
  const plan = planCycleEndUpgrade(sub, { now: Date.now(), operationId: randomUUID() })
  if (!plan.ok) return NextResponse.json({ error: plan.error }, { status: plan.status, headers: NO_STORE })
  const { intent } = plan
  const store = getStore()
  if (!plan.reused) {
    // record the intent on the SAME record first (re-read; only the intent field is written)
    const fresh = (await store.get<Subscription>(SUBSCRIPTIONS, user.uid))?.data ?? null
    const next = withUpgradeIntent(fresh, intent, Date.now())
    if (!next) return NextResponse.json({ error: 'upgrade_target_changed' }, { status: 409, headers: NO_STORE })
    await store.update<Subscription>(SUBSCRIPTIONS, user.uid, { upgradeIntent: intent, updatedAt: next.updatedAt })
  }
  const ok = await scheduleSubscriptionPlanChange(intent.subscriptionId, intent.toPlanId)
  if (!ok) {
    try {
      const fresh = (await store.get<Subscription>(SUBSCRIPTIONS, user.uid))?.data ?? null
      if (withoutUpgradeIntent(fresh, intent.operationId, Date.now())) await store.update<Subscription>(SUBSCRIPTIONS, user.uid, { upgradeIntent: null, updatedAt: Date.now() })
    } catch { /* the unused intent grants nothing; a later request reuses or replaces it */ }
    return NextResponse.json({ error: 'razorpay_error' }, { status: 502, headers: NO_STORE })
  }
  // the account must still carry THIS intent: if it moved to another subscription meanwhile, the change was
  // scheduled on a subscription that is no longer its own — reported for review (it can never raise this
  // account: a Business charge without a matching intent is held as a plan conflict).
  const after = (await store.get<Subscription>(SUBSCRIPTIONS, user.uid))?.data ?? null
  if (after?.upgradeIntent?.operationId !== intent.operationId || after?.razorpaySubscriptionId !== intent.subscriptionId) {
    await reportError('billing.upgrade.review', new Error('cycle-end plan change scheduled, but the account no longer carries this upgrade intent'), {
      severity: 'warning', meta: { uid: user.uid, subscriptionId: intent.subscriptionId, operationId: intent.operationId },
    })
    return NextResponse.json({ error: 'upgrade_target_changed' }, { status: 409, headers: NO_STORE })
  }
  return NextResponse.json({ ok: true, plan: 'pro', upgrade: 'scheduled', effectiveAt: intent.effectiveAt }, { status: 202, headers: NO_STORE })
}
