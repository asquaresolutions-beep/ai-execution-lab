'use client'
// ─────────────────────────────────────────────────────────────────
// components/trustseal/html-lang.tsx  (trustseal-final-closeout-2026-12-17)
// The shared root layout renders <html lang="en"> for every product, and the
// TrustSeal locale layout deliberately does not render <html>. The wrapper <div>
// already carries lang/dir, but screen readers, browser translation and
// hyphenation read the document language from <html>. This sets
// document.documentElement.lang to the TrustSeal locale on mount and on
// client-side locale changes, and restores the previous value on unmount so
// leaving TrustSeal (e.g. to a ScamCheck/Lab page) goes back to the root value.
// `dir` stays on the wrapper only (RTL is scoped to TrustSeal content).
// ─────────────────────────────────────────────────────────────────
import { useLayoutEffect } from 'react'

export function HtmlLang({ lang }: { lang: string }) {
  useLayoutEffect(() => {
    const el = document.documentElement
    const previous = el.getAttribute('lang')
    el.setAttribute('lang', lang)
    return () => {
      if (previous === null) el.removeAttribute('lang')
      else el.setAttribute('lang', previous)
    }
  }, [lang])
  return null
}

