// eval/shims/next-server-shim.mjs
// Minimal stand-in for `next/server` used ONLY by route-level eval tests that need it.
// Under Node 25 + module.registerHooks, `next/server` (a CommonJS barrel that re-exports
// via require()) resolves with its export names but undefined values in this harness, so
// a route importing NextResponse crashes before running any of its own code. The routes
// exercised here only use `NextResponse.json(body, init)`, which is exactly the Web
// `Response.json` — so this shim keeps every line of the route's own logic real.
export class NextResponse extends Response {
  static json(body, init) {
    return Response.json(body, init)
  }
}
