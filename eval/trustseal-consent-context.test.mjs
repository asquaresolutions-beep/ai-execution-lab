import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTrustSealConsentContext } from '../lib/trustseal/consent-context.ts'

test('TrustSeal custom host resolves visible locale URLs', () => {
  assert.deepEqual(
    resolveTrustSealConsentContext('/hi/legal/privacy', 'trustseal.asquaresolution.com'),
    { locale: 'hi', privacyHref: '/hi/legal/privacy' },
  )
  assert.deepEqual(
    resolveTrustSealConsentContext('/ar/dashboard', 'trustseal-preview.vercel.app'),
    { locale: 'ar', privacyHref: '/ar/legal/privacy' },
  )
})

test('shared app host resolves the internal TrustSeal route', () => {
  assert.deepEqual(
    resolveTrustSealConsentContext('/trustseal/es/pricing', 'lab.asquaresolution.com'),
    { locale: 'es', privacyHref: '/trustseal/es/legal/privacy' },
  )
})

test('does not misclassify other products or locale-like paths', () => {
  assert.equal(resolveTrustSealConsentContext('/hi', 'asquaresolution.com'), null)
  assert.equal(resolveTrustSealConsentContext('/es/privacy-policy', 'scamcheck.asquaresolution.com'), null)
  assert.equal(resolveTrustSealConsentContext('/trustseal/fr/pricing', 'lab.asquaresolution.com'), null)
  assert.equal(resolveTrustSealConsentContext('/en/pricing', 'lab.asquaresolution.com'), null)
})
