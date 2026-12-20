import { isLocale, type Locale } from './locales'

export interface TrustSealConsentContext {
  locale: Locale
  privacyHref: string
}

/**
 * Resolve the TrustSeal locale from the user-visible route on the custom host,
 * or from the internal route on the shared application host.
 */
export function resolveTrustSealConsentContext(
  pathname: string,
  hostname: string,
): TrustSealConsentContext | null {
  const host = hostname.toLowerCase().split(':')[0]
  const trustSealHost = host.startsWith('trustseal.') || host.startsWith('trustseal-')
  const route = trustSealHost
    ? pathname.match(/^\/(en|hi|es|ar)(?:\/|$)/)
    : pathname.match(/^\/trustseal\/(en|hi|es|ar)(?:\/|$)/)

  const localeValue = route?.[1]
  if (!localeValue || !isLocale(localeValue)) return null

  return {
    locale: localeValue,
    privacyHref: trustSealHost
      ? `/${localeValue}/legal/privacy`
      : `/trustseal/${localeValue}/legal/privacy`,
  }
}
