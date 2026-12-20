// ─────────────────────────────────────────────────────────────────
// lib/trustseal/document-lang.ts  (CodeRabbit PR #136 #2, 2026-12-20)
// The TrustSeal locale layout sets <html lang> to the TrustSeal locale: an inline script does it
// before first paint, and components/trustseal/html-lang.tsx keeps it in sync on client navigation.
// On leaving TrustSeal the value must go back to the ROOT layout's language. It must not go back to
// the value read at mount: on a direct load the inline script has already replaced it (e.g. "ar"),
// and the root <html> is not re-rendered on a soft navigation, so a ScamCheck/Lab page would keep
// lang="ar". Pure (no React, no DOM globals) so it is unit-testable.
// ─────────────────────────────────────────────────────────────────

/** Mirrors <html lang="en"> in app/layout.tsx (asserted by eval/trustseal-locale-ui.test.mjs). */
export const ROOT_HTML_LANG = 'en'

/** Sets the document language and returns the cleanup that restores the root language. */
export function syncDocumentLang(el: { setAttribute(name: string, value: string): void }, lang: string): () => void {
  el.setAttribute('lang', lang)
  return () => el.setAttribute('lang', ROOT_HTML_LANG)
}
