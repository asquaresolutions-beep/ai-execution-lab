import type { Metadata } from 'next'
import { fontSans } from '@/lib/fonts/inter'
import { fontMono } from '@/lib/fonts/jetbrains-mono'
import './font-fallbacks.css'
import './globals.css'
import { Analytics } from '@/components/analytics'
import { Analytics as VercelAnalytics } from '@vercel/analytics/react'
import { Clarity } from '@/components/analytics/clarity'
import { SiteChrome } from '@/components/layout/site-chrome'
import { ConsentBanner } from '@/components/consent/consent-banner'

// A Square Solutions AdSense publisher ID (shared across properties). Overridable
// via env. Used to load AdSense + render ad units.
const ADSENSE_CLIENT = process.env.NEXT_PUBLIC_ADSENSE_CLIENT || 'ca-pub-3102382127523426'

// Google Consent Mode v2 — set BEFORE any ad/analytics tag loads. Defaults to
// denied (GDPR/UK/EU); the consent banner upgrades on user choice. Reflects a
// previously-stored "accept" immediately to avoid a denied flash.
const CONSENT_DEFAULT = `
window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}
gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied',wait_for_update:500});
try{var c=JSON.parse(localStorage.getItem('sc-consent-v1')||'null');if(c){gtag('consent','update',{ad_storage:c.ads?'granted':'denied',ad_user_data:c.ads?'granted':'denied',ad_personalization:c.ads?'granted':'denied',analytics_storage:c.analytics?'granted':'denied'});}}catch(e){}
`

// ─── Fonts ───────────────────────────────────────────────────
// Inter (--font-geist-sans) and JetBrains Mono (--font-geist-mono, 400/500/600) are self-hosted
// via next/font/local in lib/fonts/ — same files, subsets and preloads Google served before.

// ─── Base URL ────────────────────────────────────────────────
const SITE_URL = 'https://lab.asquaresolution.com' // metadataBase = Lab host; ScamCheck/TrustSeal pages set absolute URLs via their own builders

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: 'AI Execution Lab — A Square Solutions',
    template: '%s | AI Execution Lab',
  },
  description:
    'A practical AI systems lab by A Square Solutions. Real workflows, real tools, real results — built while shipping production AI systems, SEO engineering pipelines, and GEO strategies.',
  keywords: [
    'AI execution',
    'Claude Code',
    'GEO',
    'generative engine optimization',
    'AI workflows',
    'AI automation',
    'SEO engineering',
    'A Square Solutions',
    'WordPress automation',
    'LiteSpeed',
  ],
  authors: [{ name: 'A Square Solutions', url: 'https://asquaresolution.com' }],
  creator: 'A Square Solutions',
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: SITE_URL,
    siteName: 'AI Execution Lab',
    title: 'AI Execution Lab — A Square Solutions',
    description: 'Real AI workflows, systems, and research from building production tools.',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'AI Execution Lab — A Square Solutions',
    description: 'Real AI workflows, systems, and research from building production tools.',
    creator: '@asquaresolution',
  },
  robots: { index: true, follow: true },
  // RSS discovery for the Lab. ScamCheck pages override `alternates` via buildMeta,
  // so this only surfaces on Lab pages.
  alternates: { types: { 'application/rss+xml': 'https://lab.asquaresolution.com/feed.xml' } },
  // No hardcoded canonical here: a fixed canonical made every page that didn't
  // override it (all Lab pages) canonicalize to the ScamCheck domain. Each page
  // now self-canonicalizes (ScamCheck pages set their own via buildMeta; Lab
  // pages default to the requested URL).
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning (PR #136, CodeRabbit #1): on TrustSeal pages an inline script in
    // app/trustseal/[locale]/layout.tsx sets <html lang> to the page locale BEFORE hydration, so
    // the first paint is announced in the right language. It suppresses only the warning for this
    // element's own attributes (not its children) and changes no rendered output.
    <html lang="en" className={`dark ${fontSans.variable} ${fontMono.variable}`} suppressHydrationWarning>
      <head>
        {/* Consent Mode v2 defaults — MUST run before AdSense/analytics load. */}
        <script dangerouslySetInnerHTML={{ __html: CONSENT_DEFAULT }} />
        {/* Ecosystem (AI Execution Lab / A Square Solutions) JSON-LD is no longer
            emitted globally here — it leaked sibling-brand entities onto the
            standalone TrustSeal pages. It now renders per-surface in SiteChrome
            (Lab/ScamCheck only); TrustSeal emits its own clean graph. */}
        {/* Google AdSense loader — consent governs personalisation (non-personalised
            ads serve until the visitor accepts). Placement is explicit via <AdSlot>. */}
        {ADSENSE_CLIENT && (
          <script
            async
            src={`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`}
            crossOrigin="anonymous"
          />
        )}
      </head>
      <body className="text-surface-200 antialiased">
        {/* Chrome is route-aware: ScamCheck product nav/footer on ScamCheck
            routes, AI Execution Lab chrome (passed as props) elsewhere. */}
        <SiteChrome>
          {children}
        </SiteChrome>

        {/* Plausible + GA4 — production only, env-gated via NEXT_PUBLIC_* vars */}
        <Analytics />

        {/* Vercel Analytics — single script, all routes, minimal overhead */}
        <VercelAnalytics />

        {/* Microsoft Clarity — per-hostname project, production hosts only, consent-aware */}
        <Clarity />

        {/* GDPR/UK/EU cookie consent — Google Consent Mode v2 */}
        <ConsentBanner />
      </body>
    </html>
  )
}
