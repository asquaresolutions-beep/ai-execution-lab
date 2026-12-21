// ─────────────────────────────────────────────────────────────────
// lib/billing/pause.ts  (trustseal emergency containment, 2026-12-19)
// Single switch that refuses NEW paid TrustSeal checkouts, reactivations and
// upgrades. A code constant on purpose (not an env var): it can only change
// through a reviewed commit, and no Production env var is involved.
//
// Gated: POST /api/trustseal/billing/subscribe, /reactivate and /upgrade answer
// 503 { error: 'billing_temporarily_unavailable' } right after auth, before any
// store read, Razorpay call or write.
// NOT gated: cancel, status, the Razorpay webhook, the billing-reconcile cron,
// and renewals of existing subscriptions (Razorpay charges those on its own).
// To lift the pause: set PAID_BILLING_PAUSED to false in a reviewed commit.
// Pure and dependency-free (type-only import): safe for route handlers and client components.
// ─────────────────────────────────────────────────────────────────
import type { Locale } from '../trustseal/locales'

/** true = new paid checkouts, reactivations and upgrades are refused. */
export const PAID_BILLING_PAUSED: boolean = true

/** Error code the three gated routes return (HTTP 503). */
export const BILLING_PAUSED_ERROR = 'billing_temporarily_unavailable'

/**
 * In-place Pro → Business upgrade (/upgrade), off INDEPENDENTLY of the pause. It may only be turned on,
 * in a reviewed commit, once the upgrade itself is verified against provider evidence: the same
 * subscription, the exact INR catalog price, a captured and unrefunded payment. No such verification
 * exists in this release (the route writes Business locally before any payment). While false,
 * /upgrade answers 503 { error: 'upgrade_unavailable' } right after the pause gate, before any store
 * read, Razorpay call or write, and the dashboard button stays disabled.
 */
export const IN_PLACE_UPGRADE_ENABLED: boolean = false

/** Error code /upgrade returns (HTTP 503) while IN_PLACE_UPGRADE_ENABLED is false. */
export const UPGRADE_UNAVAILABLE_ERROR = 'upgrade_unavailable'

/** Notice shown wherever a paid action is disabled (same wording as the Phase 1 release). */
export const BILLING_PAUSED_NOTICE: Record<Locale, string> = {
  en: 'Paid subscriptions are temporarily unavailable while billing verification is completed.',
  hi: 'बिलिंग सत्यापन पूरा होने तक सशुल्क सदस्यताएँ अस्थायी रूप से उपलब्ध नहीं हैं।',
  es: 'Las suscripciones de pago no están disponibles temporalmente mientras se completa la verificación de facturación.',
  ar: 'الاشتراكات المدفوعة غير متاحة مؤقتًا ريثما يكتمل التحقق من الفوترة.',
}

export function billingPausedNotice(locale: Locale): string {
  return BILLING_PAUSED_NOTICE[locale] ?? BILLING_PAUSED_NOTICE.en
}

/** User-facing text for an error code of a paid route: the pause code becomes the localised notice. */
export function billingErrorText(locale: Locale, code: string): string {
  return code === BILLING_PAUSED_ERROR ? billingPausedNotice(locale) : code
}

/** Stable element id of the dashboard pause notice (aria-describedby of the disabled paid controls). */
export const BILLING_PAUSED_NOTICE_IDS = { dashboard: 'ts-billing-paused-dashboard' } as const
