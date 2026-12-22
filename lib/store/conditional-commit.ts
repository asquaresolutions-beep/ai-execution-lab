// ─────────────────────────────────────────────────────────────────
// lib/store/conditional-commit.ts  (TrustSeal Release 1, 2026-12-22: billing write atomicity)
// OPT-IN contract for conditional, atomic writes. A backend MAY implement it (DocumentStore's optional
// getVersioned / commitAtomic); no existing backend or consumer is required to. In this release only
// the Firestore backend implements it (Firestore `updateTime` + documents:commit `currentDocument`
// preconditions). The in-process MemoryStore does not, and is not changed.
//
// Model: optimistic concurrency. Read a document WITH its version, decide, then commit every write in
// ONE atomic commit, each guarded by a precondition on the version read (or `exists: false`). If any
// precondition fails NOTHING is written and the caller re-reads and re-decides from fresh state — a
// stale decision can never overwrite newer data, whichever writer finishes first.
//
// Dependency-free (types + pure helpers only) so every module can import it without a cycle.
// ─────────────────────────────────────────────────────────────────

/** A document read together with its opaque version (Firestore `updateTime`, passed back verbatim). */
export interface Versioned<T> {
  id: string
  data: T
  version: string
}

/** `{ exists: false }` = the document must not exist; `{ version }` = it must still be at that version. */
export type WritePrecondition = { exists: false } | { version: string }

/** One whole-document write inside an atomic commit (the document is replaced by `data` plus its `id`). */
export interface AtomicWrite {
  collection: string
  id: string
  data: Record<string, unknown>
  precondition: WritePrecondition
}

/** The optional methods a backend implements to offer conditional atomic commits. */
export interface AtomicCapable {
  /** Explicit opt-in marker: the backend declares that getVersioned / commitAtomic are real. */
  readonly conditionalCommits: true
  getVersioned<T extends object>(collection: string, id: string): Promise<Versioned<T> | null>
  /** All writes or none. true = committed; false = a precondition failed / contention (nothing written). */
  commitAtomic(writes: AtomicWrite[]): Promise<boolean>
}

/** A transient store failure (unavailability, timeout, throttling): safe to retry after re-reading. */
export class RetryableStoreError extends Error {
  readonly retryable = true
  constructor(message: string) {
    super(message)
    this.name = 'RetryableStoreError'
  }
}

/** A production billing write was attempted on a store without conditional atomic commits (fail-closed). */
export class AtomicStoreRequiredError extends Error {
  readonly code = 'atomic_store_required'
  constructor(storeName: string) {
    super(`store "${storeName}" does not support conditional atomic commits (getVersioned/commitAtomic)`)
    this.name = 'AtomicStoreRequiredError'
  }
}

/**
 * PURE: does `store` implement the opt-in conditional-commit methods? Requires the EXPLICIT
 * `conditionalCommits === true` declaration as well as both methods: a wrapper or test double that
 * merely forwards (or stubs) method names is not treated as atomic.
 */
export function hasNativeAtomic<S extends object>(store: S): store is S & AtomicCapable {
  const s = store as Partial<AtomicCapable>
  return s.conditionalCommits === true && typeof s.getVersioned === 'function' && typeof s.commitAtomic === 'function'
}

export type CommitFailureKind = 'conflict' | 'retryable' | 'fatal'

// gRPC status names Firestore returns in its JSON error body (`error.status`).
const CONFLICT = new Set(['FAILED_PRECONDITION', 'ABORTED', 'ALREADY_EXISTS', 'NOT_FOUND'])
const RETRYABLE = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'INTERNAL', 'RESOURCE_EXHAUSTED'])
const TERMINAL = new Set(['PERMISSION_DENIED', 'UNAUTHENTICATED', 'INVALID_ARGUMENT', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'DATA_LOSS'])
const RETRYABLE_HTTP = [429, 500, 502, 503, 504]

/**
 * PURE: classify a failed Firestore commit / read response.
 *  - conflict:  a precondition did not hold or the write contended → nothing written; re-read, re-decide.
 *  - retryable: transient (or a 429/5xx without a recognisable status) → back off, re-read, retry.
 *  - fatal:     an explicitly terminal status, or anything else on a non-retryable code → do not retry.
 * The exact status of a failed `currentDocument` precondition is not documented, so every
 * precondition-shaped status counts as a conflict (safe: a conflict only ever causes a fresh read).
 * This classification is NOT validated against a real Firestore (no emulator in this environment).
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
  if (TERMINAL.has(status)) return 'fatal'
  if (RETRYABLE_HTTP.includes(httpStatus)) return 'retryable'
  return 'fatal'
}
