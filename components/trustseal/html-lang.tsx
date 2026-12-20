'use client'
// ─────────────────────────────────────────────────────────────────
// components/trustseal/html-lang.tsx  (trustseal-final-closeout-2026-12-17)
// The shared root layout renders <html lang="en"> for every product, and the
// TrustSeal locale layout deliberately does not render <html>. The wrapper <div>
// already carries lang/dir, but screen readers, browser translation and
// hyphenation read the document language from <html>. This sets
// document.documentElement.lang to the TrustSeal locale on mount and on
// client-side locale changes, and restores the ROOT layout's language on unmount
// so leaving TrustSeal (e.g. to a ScamCheck/Lab page) goes back to the root value.
// CHANGED 2026-12-20 (CodeRabbit PR #136 #2): it used to restore the value read at
// mount, which on a direct load is already the TrustSeal locale (set by the inline
// script in app/trustseal/[locale]/layout.tsx); see lib/trustseal/document-lang.ts.
// `dir` stays on the wrapper only (RTL is scoped to TrustSeal content).
// ─────────────────────────────────────────────────────────────────
import { useLayoutEffect } from 'react'
import { syncDocumentLang } from '@/lib/trustseal/document-lang'

export function HtmlLang({ lang }: { lang: string }) {
  useLayoutEffect(() => syncDocumentLang(document.documentElement, lang), [lang])
  return null
}
