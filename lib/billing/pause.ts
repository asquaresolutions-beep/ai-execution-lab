// ─────────────────────────────────────────────────────────────────
// lib/billing/pause.ts  (trustseal-billing-pause-2026-12-16)
// Single switch for pausing NEW paid TrustSeal checkouts while billing
// verification is completed. A code constant on purpose (not an env var), so the
// pause can only change through a reviewed commit.
//
// Gated while paused: /api/trustseal/billing/subscribe, /reactivate and /upgrade
// (503 right after auth, before any store read, Razorpay call or write), and the
// matching buttons on the pricing page and in the dashboard billing section.
// NOT gated: cancel, status, the Razorpay webhook, the billing-reconcile cron,
// renewals of existing subscriptions, and the free plan / free verification.
//
// Pure and dependency-free: safe to import from route handlers and client
// components alike. To lift the pause, set PAID_BILLING_PAUSED to false.
// ─────────────────────────────────────────────────────────────────
import type { Locale } from '../trustseal/locales'

/** true = new paid checkouts, reactivations and upgrades are refused. */
export const PAID_BILLING_PAUSED: boolean = true

/** Error code the three gated routes return (HTTP 503). */
export const BILLING_PAUSED_ERROR = 'billing_temporarily_unavailable'

/** Notice shown wherever a paid action is disabled. */
export const BILLING_PAUSED_NOTICE: Record<Locale, string> = {
  en: 'Paid subscriptions are temporarily unavailable while billing verification is completed.',
  hi: 'बिलिंग सत्यापन पूरा होने तक सशुल्क सदस्यताएँ अस्थायी रूप से उपलब्ध नहीं हैं।',
  es: 'Las suscripciones de pago no están disponibles temporalmente mientras se completa la verificación de facturación.',
  ar: 'الاشتراكات المدفوعة غير متاحة مؤقتًا ريثما يكتمل التحقق من الفوترة.',
}

export function billingPausedNotice(locale: Locale): string {
  return BILLING_PAUSED_NOTICE[locale] ?? BILLING_PAUSED_NOTICE.en
}
