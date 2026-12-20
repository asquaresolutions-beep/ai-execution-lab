// eval/trustseal-locale-ui.test.mjs   (added 2026-12-20, CodeRabbit review 6429833365 of PR #136, #1 #2 #3)
//
//  #1  The shared root <html> is NOT changed for TrustSeal (no suppressHydrationWarning): the
//      development-only <html lang> hydration warning is accepted (owner decision 2026-12-20), and the
//      TrustSeal locale layout still sets the locale before first paint.
//  #2  Leaving TrustSeal restores the ROOT layout's language, not the value read at mount (which on a
//      direct load is already the TrustSeal locale set by the inline script).
//  #3  Untranslated Latin SSL/DNS status transitions are an isolated LTR run with "→" in every locale;
//      bands (localised) and scores keep the reading-direction arrow ("←" in RTL).
// Pure modules + static source checks; no DOM, no network.
// Run: node --test --import ./eval/hooks.mjs eval/trustseal-locale-ui.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const B = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
const read = (p) => fs.readFileSync(B + p, 'utf8')
const { ROOT_HTML_LANG, syncDocumentLang } = await import(pathToFileURL(B + 'lib/trustseal/document-lang.ts').href)
const { timelineDetail } = await import(pathToFileURL(B + 'lib/trustseal/timeline.ts').href)

const fakeHtml = (lang) => { const el = { attrs: { lang }, setAttribute(n, v) { this.attrs[n] = v } }; return el }

test('#2: direct load of an Arabic page, then leaving TrustSeal → the root language, not "ar"', () => {
  const html = fakeHtml('en')
  html.setAttribute('lang', 'ar') // the inline script in app/trustseal/[locale]/layout.tsx, before hydration
  const cleanup = syncDocumentLang(html, 'ar') // HtmlLang mounts
  assert.equal(html.attrs.lang, 'ar')
  cleanup() // soft navigation to a ScamCheck / Lab page (root <html> is not re-rendered)
  assert.equal(html.attrs.lang, ROOT_HTML_LANG)
  assert.equal(ROOT_HTML_LANG, 'en')
})

test('#2: switching TrustSeal locales (hi → ar → es) always ends on the current locale', () => {
  const html = fakeHtml('en')
  let cleanup = syncDocumentLang(html, 'hi')
  for (const next of ['ar', 'es']) { cleanup(); cleanup = syncDocumentLang(html, next); assert.equal(html.attrs.lang, next) }
  cleanup()
  assert.equal(html.attrs.lang, 'en')
})

test('#2: ROOT_HTML_LANG mirrors <html lang> of the root layout; HtmlLang uses the shared helper', () => {
  const m = read('app/layout.tsx').match(/<html lang="([^"]+)"/)
  assert.ok(m, 'root <html lang> not found')
  assert.equal(m[1], ROOT_HTML_LANG)
  const comp = read('components/trustseal/html-lang.tsx')
  assert.match(comp, /useLayoutEffect\(\(\) => syncDocumentLang\(document\.documentElement, lang\), \[lang\]\)/)
  assert.doesNotMatch(comp, /getAttribute\('lang'\)/, 'must not restore the value read at mount')
})

test('#1: shared root <html> unchanged (no suppressHydrationWarning); localized first paint kept and the accepted warning documented', () => {
  const root = read('app/layout.tsx')
  assert.doesNotMatch(root, /suppressHydrationWarning/, 'the shared root layout must not suppress hydration warnings')
  assert.match(root, /<html lang="en" className=\{`dark \$\{fontSans\.variable\} \$\{fontMono\.variable\}`\}>/, 'root <html> as before PR #136')
  const layout = read('app/trustseal/[locale]/layout.tsx')
  assert.match(layout, /development-only <html> hydration warning[\s\S]*intentionally accepted/, 'accepted warning documented')
  assert.match(layout, /document\.documentElement\.setAttribute\('lang',\$\{JSON\.stringify\(lc\)\}\)/, 'pre-paint inline script kept')
  assert.match(layout, /<HtmlLang lang=\{lc\} \/>/)
})

const label = (b) => ({ verified: 'موثّق', watch: 'تحت المراقبة' })[b] ?? b
test('#3: RTL — SSL/DNS statuses are an LTR run with →; bands and scores keep ←', () => {
  assert.deepEqual(timelineDetail({ at: 1, kind: 'ssl', from: 'ok', to: 'error' }, true, label), { text: 'ok → error', ltr: true })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'dns', from: 'warn', to: 'ok' }, true, label), { text: 'warn → ok', ltr: true })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'band', from: 'watch', to: 'verified' }, true, label), { text: 'تحت المراقبة ← موثّق', ltr: false })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'score', from: '72', to: '85' }, true, label), { text: '72 ← 85', ltr: false })
})
test('#3: LTR locales unchanged (→ everywhere); one-sided and empty details', () => {
  assert.deepEqual(timelineDetail({ at: 1, kind: 'ssl', from: 'ok', to: 'error' }, false, label), { text: 'ok → error', ltr: true })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'band', from: 'watch', to: 'verified' }, false, (b) => b), { text: 'watch → verified', ltr: false })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'score', from: '72', to: '85' }, false, label), { text: '72 → 85', ltr: false })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'reverified', to: 'verified' }, true, label), { text: 'verified', ltr: false })
  assert.deepEqual(timelineDetail({ at: 1, kind: 'verified' }, true, label), { text: '', ltr: false })
})
test('#3: seal-view renders the LTR detail inside an isolated <bdi dir="ltr"> run', () => {
  const sv = read('components/trustseal/seal-view.tsx')
  assert.match(sv, /const \{ text: detail, ltr \} = timelineDetail\(e, rtl, bandLabel\)/)
  assert.match(sv, /\{ltr \? <bdi dir="ltr">\{detail\}<\/bdi> : detail\}/)
  assert.doesNotMatch(sv, /toArrow/)
})
