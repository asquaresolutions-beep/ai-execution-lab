// eval/shims/first-payment-fixtures.mjs   (added 2026-12-19, first-payment evidence)
//
// Since the first-payment evidence rule (lib/billing/first-payment.ts), a FIRST paid entitlement
// is granted only after Razorpay confirms the first payment (paid invoice + captured payment, exact
// plan price, INR). Suites written before that rule test OTHER properties (concurrency, CR-2
// replacements, ordering, reconcile healing …) on customers who DID pay. They use these fixtures to
// state that precondition explicitly — nothing about what they assert changes.
//
//  • providerConfirmsFirstPayment — a FirstPaymentVerifier standing for "Razorpay has a paid
//    invoice of exactly this subscription, at exactly the queried plan price, and its captured
//    payment". It answers only what it is asked (subscription, plan, price come from the query the
//    billing code built), so a refusal decided BEFORE verification (paid_count 0, PAY-1 payload
//    price, identity / plan guards, holds) is unaffected.
//  • providerEvidence — the same facts served through the REAL documented endpoints for suites that
//    drive the real routes over a fake Razorpay: GET /v1/invoices?subscription_id=… and
//    GET /v1/payments/:id. The production verifier (verifyFirstPaymentWithRazorpay) then runs for real.
//
// Synthetic ids only; no network, no secrets.

/** FirstPaymentVerifier fixture: the provider confirms a full-price captured first payment. */
export async function providerConfirmsFirstPayment(q) {
  return {
    status: 'verified',
    evidence: {
      subscriptionId: q.subscriptionId,
      invoiceId: q.invoiceId ?? `inv_fx_${q.subscriptionId}`,
      paymentId: q.paymentId ?? `pay_fx_${q.subscriptionId}`,
      amount: q.expectedAmountPaise,
      currency: 'INR',
      planId: q.razorpayPlanId,
      verifiedAt: 0,
    },
  }
}

/** Plan prices (paise) by plan id, from the env-configured RAZORPAY_PLAN_* ids (catalog in lib/billing/plans.ts). */
export function priceByPlanId(env = process.env) {
  return {
    [env.RAZORPAY_PLAN_PRO_MONTHLY]: 49900,
    [env.RAZORPAY_PLAN_PRO_YEARLY]: 499000,
    [env.RAZORPAY_PLAN_BUSINESS_MONTHLY]: 199900,
    [env.RAZORPAY_PLAN_BUSINESS_YEARLY]: 1999000,
  }
}

/**
 * In-memory invoices + payments of a fake Razorpay. `pay(subscriptionId, amountPaise, opts)` records
 * a paid invoice and its captured payment (opts can make them otherwise, for negative tests).
 * `handle(url, method)` answers the two documented read endpoints, or returns null (not ours).
 */
export function providerEvidence() {
  const invoices = new Map() // id → invoice entity
  const payments = new Map() // id → payment entity
  let seq = 0
  const ev = {
    invoices, payments,
    pay(subscriptionId, amountPaise, o = {}) {
      const n = ++seq
      const invId = o.invoiceId ?? `inv_fx_${subscriptionId}_${n}`
      const payId = o.paymentId ?? `pay_fx_${subscriptionId}_${n}`
      const t = Math.floor((o.at ?? Date.now()) / 1000)
      invoices.set(invId, { id: invId, entity: 'invoice', subscription_id: subscriptionId, status: o.invoiceStatus ?? 'paid', payment_id: payId, amount_paid: o.invoiceAmount ?? amountPaise, currency: o.invoiceCurrency ?? 'INR', created_at: t, paid_at: t })
      payments.set(payId, { id: payId, entity: 'payment', status: o.paymentStatus ?? 'captured', captured: (o.paymentStatus ?? 'captured') === 'captured', invoice_id: invId, amount: o.paymentAmount ?? amountPaise, currency: o.paymentCurrency ?? 'INR', amount_refunded: o.amountRefunded ?? 0 })
      return { invoiceId: invId, paymentId: payId }
    },
    handle(url, method = 'GET') {
      const u = new URL(url)
      if (u.hostname !== 'api.razorpay.com' || method !== 'GET') return null
      if (u.pathname === '/v1/invoices') {
        const sid = u.searchParams.get('subscription_id')
        const items = [...invoices.values()].filter((i) => i.subscription_id === sid)
        return Response.json({ entity: 'collection', count: items.length, items })
      }
      const m = u.pathname.match(/^\/v1\/payments\/([^/]+)$/)
      if (m) {
        const p = payments.get(decodeURIComponent(m[1]))
        return p ? Response.json(p) : new Response(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR' } }), { status: 404 })
      }
      return null
    },
  }
  return ev
}
