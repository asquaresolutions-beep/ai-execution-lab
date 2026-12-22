// ─────────────────────────────────────────────────────────────────
// lib/billing/atomic.ts  (TrustSeal billing, Release 1, 2026-12-22: one conditional commit for every writer)
// Every write of a subscription record (and of the billing operation / refund rows written with it)
// goes through commitWithRetry: read the documents WITH their version → decide synchronously from that
// fresh state (the caller's decide()) → ONE conditional atomic commit guarded by the versions read →
// on conflict re-read and re-decide (never repeating a Razorpay call: provider checks are made before,
// outside the commit, and only their memoised results are re-applied). An older pending decision can
// therefore never overwrite a newer verified state, whichever writer finishes first.
//
// Backends:
//   - NATIVE (production): the store's optional getVersioned / commitAtomic (Firestore updateTime +
//     documents:commit preconditions, lib/store/conditional-commit.ts). REQUIRED when NODE_ENV is
//     'production': a billing write on a store without it throws AtomicStoreRequiredError (fail-closed;
//     the webhook answers 5xx and Razorpay retries, the cron reports it).
//   - LOCAL (development / tests only, never production): an in-process emulation over a plain
//     DocumentStore — versions are content fingerprints and commits are serialised by a per-process
//     lock. It is NOT safe across processes or instances (MemoryStore data is process-local anyway);
//     it exists so the same code paths run on the in-memory store and on test fakes.
// Bounded: at most COMMIT_MAX_ATTEMPTS attempts; constant conflict → CommitContentionError (retryable,
// nothing written by this caller), which callers turn into an actionable warning.
// ─────────────────────────────────────────────────────────────────
import { createHash } from 'node:crypto'
import type { DocumentStore } from '@/lib/store/adapter'
import { hasNativeAtomic, AtomicStoreRequiredError, RetryableStoreError } from '../store/conditional-commit.ts'
import type { AtomicWrite, Versioned } from '../store/conditional-commit.ts'

export { AtomicStoreRequiredError, RetryableStoreError }
export const COMMIT_MAX_ATTEMPTS = 5

/** Constant conflict / transient failure on every attempt: nothing was written by this caller. */
export class CommitContentionError extends Error {
  readonly retryable = true
  readonly code = 'billing_commit_contention'
  readonly label: string
  readonly attempts: number
  constructor(label: string, attempts: number) {
    super(`billing commit "${label}" did not complete after ${attempts} attempts (conflict / transient store failure); nothing written`)
    this.name = 'CommitContentionError'
    this.label = label
    this.attempts = attempts
  }
}

export interface DocRef { collection: string; id: string }
export interface Decision<R> {
  /** Whole-document writes (each must be one of the refs read). Empty = nothing to write. */
  writes: Array<{ collection: string; id: string; data: object }>
  result: R
}
interface Port {
  readonly native: boolean
  getVersioned<T extends object>(collection: string, id: string): Promise<Versioned<T> | null>
  commitAtomic(writes: AtomicWrite[]): Promise<boolean>
}

/** PURE: a stable fingerprint of a document (LOCAL versions). */
function fingerprint(d: unknown): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
    : v
  return createHash('sha256').update(JSON.stringify(canon(d) ?? null)).digest('hex')
}

// LOCAL: one promise-chain lock per store object (process-local only).
const locks = new WeakMap<object, Promise<unknown>>()
function serial<T>(store: object, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(store) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  locks.set(store, run.catch(() => undefined))
  return run
}

function localPort(store: DocumentStore): Port {
  return {
    native: false,
    async getVersioned<T extends object>(collection: string, id: string) {
      const d = await store.get<T>(collection, id)
      return d ? { id, data: d.data, version: fingerprint(d.data) } : null
    },
    commitAtomic(writes) {
      return serial(store, async () => {
        const before: Array<{ w: AtomicWrite; prev: object | null }> = []
        for (const w of writes) {
          const cur = await store.get<object>(w.collection, w.id)
          const p = w.precondition
          if ('exists' in p) { if (cur) return false } else if (!cur || fingerprint(cur.data) !== p.version) return false
          before.push({ w, prev: cur ? cur.data : null })
        }
        const done: typeof before = []
        try {
          for (const b of before) { await store.set(b.w.collection, b.w.id, b.w.data); done.push(b) }
        } catch (e) {
          // best-effort rollback of this commit's earlier writes (LOCAL only; never production)
          for (const b of done.reverse()) {
            try { if (b.prev) await store.set(b.w.collection, b.w.id, b.prev); else await store.delete(b.w.collection, b.w.id) } catch { /* keep the original error */ }
          }
          throw e
        }
        return true
      })
    },
  }
}

/** Is a LOCAL (non-atomic across instances) port permitted here? Never in production. */
export function localAtomicAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV !== 'production'
}

/**
 * The commit port of `store`: native when the store implements conditional commits; otherwise the
 * LOCAL emulation outside production; in production without native support → AtomicStoreRequiredError.
 */
export function billingCommitPort(store: DocumentStore, opts: { requireNative?: boolean } = {}): Port {
  if (hasNativeAtomic(store)) {
    return { native: true, getVersioned: (c, id) => store.getVersioned(c, id), commitAtomic: (w) => store.commitAtomic(w) }
  }
  if (opts.requireNative ?? !localAtomicAllowed()) throw new AtomicStoreRequiredError(store.name)
  return localPort(store)
}

/**
 * Read `refs` with their versions, decide, commit conditionally; on conflict re-read and re-decide.
 * `decide` must be PURE and synchronous over the fresh documents (no provider call inside).
 */
export async function commitWithRetry<R>(
  store: DocumentStore,
  refs: DocRef[],
  decide: (docs: Array<Record<string, unknown> | null>, attempt: number) => Decision<R>,
  opts: { label: string; maxAttempts?: number; requireNative?: boolean },
): Promise<{ committed: boolean; result: R; attempts: number; native: boolean }> {
  const port = billingCommitPort(store, { requireNative: opts.requireNative })
  const max = opts.maxAttempts ?? COMMIT_MAX_ATTEMPTS
  for (let attempt = 1; attempt <= max; attempt++) {
    try {
      const read = await Promise.all(refs.map((r) => port.getVersioned<Record<string, unknown>>(r.collection, r.id)))
      const d = decide(read.map((x) => (x ? x.data : null)), attempt)
      if (!d.writes.length) return { committed: false, result: d.result, attempts: attempt, native: port.native }
      const writes: AtomicWrite[] = d.writes.map((w) => {
        const i = refs.findIndex((r) => r.collection === w.collection && r.id === w.id)
        if (i < 0) throw new Error(`billing commit "${opts.label}": write to an unread document ${w.collection}/${w.id}`)
        const v = read[i]
        return { collection: w.collection, id: w.id, data: w.data as Record<string, unknown>, precondition: v ? { version: v.version } : { exists: false } }
      })
      if (await port.commitAtomic(writes)) return { committed: true, result: d.result, attempts: attempt, native: port.native }
    } catch (e) {
      if (!(e instanceof RetryableStoreError) && !(e as { retryable?: unknown })?.retryable) throw e
      if (e instanceof CommitContentionError) throw e
    }
  }
  throw new CommitContentionError(opts.label, max)
}
