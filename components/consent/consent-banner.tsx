'use client'

// components/consent/consent-banner.tsx
// GDPR / UK-GDPR / ePrivacy cookie consent, wired to Google Consent Mode v2.
// The root layout sets all consent signals to "denied" by default (before any
// ad/analytics tag loads). This banner lets the visitor Accept all, Reject
// non-essential, or Customize, then calls gtag('consent','update',…) and
// persists the choice in localStorage so it isn't asked again.
//
// Essential storage (the consent choice itself, auth, credits) always works;
// only ad_storage / ad_personalization / ad_user_data / analytics_storage are
// gated. Until the user accepts, AdSense serves non-personalised ads only.

import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { setClarityConsent } from '@/components/analytics/clarity'
import type { Locale } from '@/lib/trustseal/locales'
import { t } from '@/lib/trustseal/messages'

const KEY = 'sc-consent-v1'
type Prefs = { analytics: boolean; ads: boolean }

function readSavedPrefs(): Prefs | null {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<Prefs> | null
    if (value && typeof value.analytics === 'boolean' && typeof value.ads === 'boolean') {
      return { analytics: value.analytics, ads: value.ads }
    }
  } catch { /* invalid or unavailable storage: ask again */ }
  return null
}

declare global {
  interface Window { gtag?: (...args: unknown[]) => void }
}

function apply(prefs: Prefs) {
  const g = typeof window !== 'undefined' ? window.gtag : undefined
  if (typeof g === 'function') {
    g('consent', 'update', {
      ad_storage: prefs.ads ? 'granted' : 'denied',
      ad_user_data: prefs.ads ? 'granted' : 'denied',
      ad_personalization: prefs.ads ? 'granted' : 'denied',
      analytics_storage: prefs.analytics ? 'granted' : 'denied',
    })
  }
  // Microsoft Clarity (Consent API v2) — no-op where Clarity isn't loaded.
  setClarityConsent(prefs)
}

export function ConsentBanner() {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState(false)
  const [prefs, setPrefs] = useState<Prefs>({ analytics: false, ads: false })
  const pathname = usePathname()
  // Embeddable routes (/embed/*) render inside an <iframe> on external blog pages.
  // The embedding site owns the top-level cookie consent, and a second banner
  // glued to the bottom of the iframe would cover the checker. Suppress it here.
  // Consent stays at the layout default (denied) for the iframe origin, so GA4
  // still receives events as cookieless Consent-Mode pings — attribution intact,
  // no cookies set without consent.
  const isEmbed = pathname?.startsWith('/embed')
  const localeMatch = pathname?.match(/^\/trustseal\/(en|hi|es|ar)(?:\/|$)/)
  const consentLocale = localeMatch?.[1] as Locale | undefined
  const label = (key: string, fallback: string) => consentLocale ? t(consentLocale, `consent.${key}`) : fallback

  useEffect(() => {
    if (isEmbed) return
    setOpen(readSavedPrefs() === null)
  }, [isEmbed])

  useEffect(() => {
    if (isEmbed) return
    const openSettings = () => {
      setPrefs(readSavedPrefs() ?? { analytics: false, ads: false })
      setCustom(true)
      setOpen(true)
    }
    window.addEventListener('sc-consent-open', openSettings)
    return () => window.removeEventListener('sc-consent-open', openSettings)
  }, [isEmbed])

  function save(next: Prefs) {
    try { localStorage.setItem(KEY, JSON.stringify({ ...next, ts: Date.now() })) } catch { /* private mode */ }
    apply(next)
    setOpen(false)
  }

  if (isEmbed || !open) return null

  return (
    <div role="dialog" aria-label={label("heading", "Cookie consent")} aria-live="polite" dir={consentLocale === "ar" ? "rtl" : "ltr"}
      className="fixed inset-x-0 bottom-0 z-[60] border-t border-zinc-700 bg-zinc-950/95 p-4 backdrop-blur sm:p-5">
      <div className="mx-auto max-w-3xl text-sm text-zinc-300">
        <p className="font-medium text-zinc-100">{label("heading", "We value your privacy")}</p>
        <p className="mt-1 text-xs text-zinc-400">
          {label("description", "We use essential cookies to run this site, and — with your consent — analytics and advertising technologies. You can accept all, reject non-essential, or customize your choice.")}
          {" "}<a href={consentLocale ? `/trustseal/${consentLocale}/legal/privacy` : "/privacy-policy"} className="text-sky-400 hover:underline">{label("privacy", "Privacy Policy")}</a>.
        </p>

        {custom && (
          <div className="mt-3 space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-xs">
            <label className="flex items-center justify-between gap-3">
              <span><span className="text-zinc-100">{label("essential", "Essential")}</span> — {label("essentialDescription", "Always on for security, sign-in and saving your privacy choice.")}</span>
              <input type="checkbox" checked disabled aria-label="Essential cookies (always on)" />
            </label>
            <label className="flex items-center justify-between gap-3">
              <span><span className="text-zinc-100">{label("analytics", "Analytics")}</span> — {label("analyticsDescription", "Help us improve the product.")}</span>
              <input type="checkbox" checked={prefs.analytics} onChange={(e) => setPrefs((p) => ({ ...p, analytics: e.target.checked }))} aria-label="Analytics cookies" />
            </label>
            <label className="flex items-center justify-between gap-3">
              <span><span className="text-zinc-100">{label("advertising", "Advertising")}</span> — {label("advertisingDescription", "Advertising-related storage and personalisation signals.")}</span>
              <input type="checkbox" checked={prefs.ads} onChange={(e) => setPrefs((p) => ({ ...p, ads: e.target.checked }))} aria-label="Advertising cookies" />
            </label>
          </div>
        )}

        <div className="mt-3 flex flex-wrap gap-2">
          <button onClick={() => save({ analytics: true, ads: true })}
            className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-400">{label("acceptAll", "Accept all")}</button>
          <button onClick={() => save({ analytics: false, ads: false })}
            className="rounded-lg border border-zinc-700 px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800">{label("reject", "Reject non-essential")}</button>
          {custom
            ? <button onClick={() => save(prefs)} className="rounded-lg border border-sky-500/50 px-4 py-2 text-xs text-sky-300 hover:bg-sky-500/10">{label("save", "Save preferences")}</button>
            : <button onClick={() => setCustom(true)} className="rounded-lg border border-zinc-700 px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800">{label("customize", "Customize")}</button>}
        </div>
      </div>
    </div>
  )
}
