// ─────────────────────────────────────────────────────────────────
// lib/store/adapter.ts
// A minimal, Firestore-shaped document store interface.
//
// Both engines (distribution + scam-intel) persist ONLY through this
// interface, so the storage backend is a single swap:
//   - dev / tests / Vercel preview → MemoryStore (file-backed)
//   - production                   → FirestoreStore (REST adapter)
//
// The method shapes (collection/doc, where, orderBy, limit) mirror the
// Firebase Web SDK so migration is mechanical.
// ─────────────────────────────────────────────────────────────────

export type DocData = Record<string, unknown>

export type WhereOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains'

export interface QueryFilter {
  field: string
  op: WhereOp
  value: unknown
}

export interface QueryOptions {
  where?: QueryFilter[]
  orderBy?: { field: string; dir?: 'asc' | 'desc' }
  limit?: number
  offset?: number
}

export interface StoredDoc<T extends object = DocData> {
  id: string
  data: T
}

import type { Versioned, AtomicWrite } from './conditional-commit'
import { DOC_ID_FIELD } from './conditional-commit'
export { DOC_ID_FIELD }
export type { Versioned, AtomicWrite, WritePrecondition } from './conditional-commit'

export interface DocumentStore {
  readonly name: string
  /** Create or fully overwrite a document. Generates an id when omitted. */
  set<T extends object = DocData>(collection: string, id: string | null, data: T): Promise<string>
  /**
   * Create a document ONLY if none exists under this id. Resolves true when this call
   * created it and false when one was already there (which is left untouched). In the
   * production store (Firestore) and in the in-memory store the existence check and the
   * write are a single step, so of any number of concurrent callers using the same id
   * exactly one gets true. The exception is the in-memory store when it is backed by a
   * file (STORE_FILE, development only): while that file is still being loaded, several
   * callers can each be told they won. Use `create` wherever "the first caller wins" has
   * to hold; `set` and `update` give no such guarantee anywhere.
   */
  create<T extends object = DocData>(collection: string, id: string, data: T): Promise<boolean>
  /** Merge fields into an existing document (creates if absent). */
  update<T extends object = DocData>(collection: string, id: string, patch: Partial<T>): Promise<void>
  get<T extends object = DocData>(collection: string, id: string): Promise<StoredDoc<T> | null>
  query<T extends object = DocData>(collection: string, opts?: QueryOptions): Promise<StoredDoc<T>[]>
  delete(collection: string, id: string): Promise<void>
  /** Atomic-ish numeric increment for counters (rate limits, metrics). */
  increment(collection: string, id: string, field: string, by: number): Promise<number>
  /**
   * Read a document together with its opaque version (Firestore `updateTime`). The
   * version is only meaningful as a `commitAtomic` precondition; never parse it.
   */
  getVersioned<T extends object = DocData>(collection: string, id: string): Promise<Versioned<T> | null>
  /**
   * Apply every write ATOMICALLY (all or nothing), each guarded by its precondition.
   * Resolves true when committed, false when any precondition failed or the commit
   * contended (nothing written → caller re-reads and re-decides). Throws
   * RetryableStoreError for transient failures and Error for anything else.
   */
  commitAtomic(writes: AtomicWrite[]): Promise<boolean>
}

// ── Shared query evaluation (used by every in-process backend) ─────
export function matchesFilters(data: object, filters: QueryFilter[] = []): boolean {
  return filters.every((f) => {
    const v = getPath(data, f.field)
    switch (f.op) {
      case '==': return v === f.value
      case '!=': return v !== f.value
      case '<': return (v as number) < (f.value as number)
      case '<=': return (v as number) <= (f.value as number)
      case '>': return (v as number) > (f.value as number)
      case '>=': return (v as number) >= (f.value as number)
      case 'in': return Array.isArray(f.value) && f.value.includes(v)
      case 'array-contains': return Array.isArray(v) && v.includes(f.value)
      default: return false
    }
  })
}

/**
 * DOC_ID_FIELD (`__name__`) addresses the DOCUMENT ID itself. Supported in where (string
 * comparison of ids) and orderBy, so a collection can be paged by id with a cursor without
 * any composite index (billing-safety: reconcile sweep checkpoint).
 */
const withId = (r: StoredDoc<object>): object => ({ ...r.data, [DOC_ID_FIELD]: r.id })

export function applyQuery<T extends object = DocData>(
  rows: StoredDoc<T>[],
  opts: QueryOptions = {},
): StoredDoc<T>[] {
  let out = rows.filter((r) => matchesFilters(withId(r), opts.where))
  if (opts.orderBy) {
    const { field, dir = 'asc' } = opts.orderBy
    out = [...out].sort((a, b) => {
      const av = getPath(withId(a), field) as number | string
      const bv = getPath(withId(b), field) as number | string
      if (av === bv) return 0
      const cmp = av < bv ? -1 : 1
      return dir === 'asc' ? cmp : -cmp
    })
  }
  if (opts.offset) out = out.slice(opts.offset)
  if (opts.limit != null) out = out.slice(0, opts.limit)
  return out
}

export function getPath(obj: object, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object') return (acc as Record<string, unknown>)[key]
    return undefined
  }, obj)
}

export function genId(prefix = ''): string {
  const rand = Math.random().toString(36).slice(2, 10)
  const ts = Date.now().toString(36)
  return `${prefix}${ts}${rand}`
}

// ── Backend selection ──────────────────────────────────────────────
import { MemoryStore } from './memory-store'
import { FirestoreStore } from './firestore-adapter'

let _store: DocumentStore | null = null

export function getStore(): DocumentStore {
  if (_store) return _store
  const useFirestore =
    !!process.env.FIREBASE_PROJECT_ID && !!process.env.FIREBASE_API_KEY
  _store = useFirestore ? new FirestoreStore() : new MemoryStore()
  return _store
}

export function setStore(s: DocumentStore | null): void {
  _store = s
}
