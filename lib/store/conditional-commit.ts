// ─────────────────────────────────────────────────────────────────
// lib/store/conditional-commit.ts  (billing-safety CR-3)
// Shared contract for CONDITIONAL, ATOMIC multi-document writes.
//
// Dependency-free (no value imports) so it is runtime-tested directly and both
// store backends + the billing writer can import it without an import cycle.
//
// Model: optimistic concurrency. A caller reads documents WITH their version
// (Firestore `updateTime`), decides, then commits every write in ONE atomic commit,
// each guarded by a precondition on the version it read (or `exists: false`).
// If any precondition fails, NOTHING is written and the caller must re-read and
// re-decide from fresh state — a stale decision can never overwrite newer data.
// ─────────────────────────────────────────────────────────────────

/** A document read together with its opaque version (Firestore `updateTime`, verbatim). */
export interface Versioned<T> {
  id: string
  data: T
  version: string
}

/** `{ exists: false }` = the document must not exist; `{ version }` = it must still be at that version. */
export type WritePrecondition = { exists: false } | { version: string }

/**
 * One write inside an atomic commit.
 *  - without `mask`: the whole document is replaced by `data` (plus its `id`);
 *  - with `mask`: only the listed top-level fields are written (others untouched).
 */
export interface AtomicWrite {
  collection: string
  id: string
  data: Record<string, unknown>
  mask?: string[]
  precondition: WritePrecondition
}

/** A transient store failure (contention, unavailability, timeout): safe to retry after re-reading. */
export class RetryableStoreError extends Error {
  readonly retryable = true
  constructor(message: string) {
    super(message)
    this.name = 'RetryableStoreError'
  }
}

/** Thrown when an atomic-capable store is required but the configured one is not. */
export class AtomicStoreRequiredError extends Error {
  readonly code = 'atomic_store_required'
  constructor(storeName: string) {
    super(`store "${storeName}" does not support conditional atomic commits (getVersioned/commitAtomic)`)
    this.name = 'AtomicStoreRequiredError'
  }
}

export type CommitFailureKind = 'conflict' | 'retryable' | 'fatal'

// gRPC status names Firestore returns in the JSON error body (`error.status`).
const CONFLICT = new Set(['FAILED_PRECONDITION', 'ABORTED', 'ALREADY_EXISTS', 'NOT_FOUND'])
const RETRYABLE = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'INTERNAL', 'RESOURCE_EXHAUSTED'])

/**
 * PURE: classify a failed Firestore commit / read response.
 *  - conflict:  a precondition did not hold or the write contended (FAILED_PRECONDITION,
 *               ABORTED, ALREADY_EXISTS, NOT_FOUND) → nothing was written; re-read and re-decide.
 *  - retryable: transient (UNAVAILABLE, DEADLINE_EXCEEDED, INTERNAL, RESOURCE_EXHAUSTED, or an
 *               HTTP 429/500/502/503/504 without a recognisable status) → back off and retry.
 *  - fatal:     anything else (auth, permission, invalid argument…) → do not retry.
 * The exact status Firestore uses for a failed `currentDocument` precondition is not
 * documented, so every precondition-shaped status is treated as a conflict (safe: a
 * conflict only ever causes a fresh read).
 */
export function classifyStoreFailure(httpStatus: number, body: string): CommitFailureKind {
  let status = ''
  try {
    const j = JSON.parse(body) as { error?: { status?: unknown } } | Array<{ error?: { status?: unknown } }>
    const e = Array.isArray(j) ? j.find((x) => x && x.error)?.error : j?.error
    if (e && typeof e.status === 'string') status = e.status
  } catch { /* non-JSON body */ }
  if (CONFLICT.has(status)) return 'conflict'
  if (RETRYABLE.has(status)) return 'retryable'
  if (!status && [429, 500, 502, 503, 504].includes(httpStatus)) return 'retryable'
  return 'fatal'
}

/** Field path addressing the DOCUMENT ID itself (Firestore's `__name__`) in queries. */
export const DOC_ID_FIELD = '__name__'

/** Top-level field names usable in an update mask without quoting. */
export const SIMPLE_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/

/** PURE: copy only the masked top-level fields that are present on `data`. */
export function pickMasked(data: Record<string, unknown>, mask: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of mask) {
    if (!SIMPLE_FIELD.test(k)) throw new Error(`unsupported mask field "${k}"`)
    if (Object.prototype.hasOwnProperty.call(data, k)) out[k] = data[k]
  }
  return out
}
