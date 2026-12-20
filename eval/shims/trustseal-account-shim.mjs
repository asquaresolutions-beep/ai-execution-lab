// eval/shims/trustseal-account-shim.mjs
// TEST-ONLY stand-in for `@/lib/trustseal/account` used by route-level billing eval tests.
// The real requireUser() verifies a Firebase ID token; here the authenticated uid comes from
// the synthetic `x-test-uid` header so every line of the ROUTE's own logic stays real.
export async function requireUser(req) {
  const uid = req.headers.get('x-test-uid')
  return uid ? { uid, email: '' } : null
}
