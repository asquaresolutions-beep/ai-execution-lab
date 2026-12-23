// ─────────────────────────────────────────────────────────────────
// lib/billing/sweep-cursor.ts  (TrustSeal billing, Release 1 — PR #138 N2/N5, 2026-12-23)
// Durable, rotating progress for the deadline- and size-bounded cron sweeps (account reconcile and
// refund re-check), so accounts late in the order are never starved and nothing stops at a fixed page.
//
//   • Deterministic order: ascending document id (keyset: `id > cursor`, ordered by `id`; every billing
//     document stores its own id — firestore-adapter set / create / commit write it). A single-field
//     range on one field needs no composite index.
//   • The cursor is the id of the LAST document fully handled. A run resumes strictly after it, wraps to
//     the start once the end is reached, and stops when it is back past where it began: within a pass
//     every id is visited once. An account deferred by the deadline is the first one of the next run.
//   • New accounts are visited when the rotation reaches their id (at the latest one pass later);
//     removed ones simply disappear (the cursor need not exist); a changed status is read at visit time.
//   • The cursor is bookkeeping: an unreadable cursor restarts from the beginning (repeats, never
//     skips); a save is a conditional commit that never moves the cursor of a concurrent run forward
//     past what this run handled (a lost save repeats work, never skips it). Correctness of each
//     account's write still comes from its own conditional commit.
// ─────────────────────────────────────────────────────────────────
import type { DocumentStore, StoredDoc } from '@/lib/store/adapter'
import { randomUUID } from 'node:crypto'
import { commitWithRetry } from './atomic.ts'

export const SWEEP_STATE = 'ts_billing_sweep_state'
const CURSOR_RE = /^[A-Za-z0-9_.:-]{1,200}$/

export interface SweepState {
  name: string
  /** Id of the last document fully handled (null: start from the beginning). */
  cursor: string | null
  /** The run that wrote it (a concurrent run never overwrites another run's newer progress). */
  runId: string
  passes: number
  updatedAt: number
}

/** The stored cursor of sweep `name` (null on absence, malformation or a read failure: start over, never skip). */
export async function readSweepCursor(store: DocumentStore, name: string): Promise<{ cursor: string | null; passes: number }> {
  try {
    const d = (await store.get<SweepState>(SWEEP_STATE, name))?.data
    const c = d && typeof d.cursor === 'string' && CURSOR_RE.test(d.cursor) ? d.cursor : null
    return { cursor: c, passes: typeof d?.passes === 'number' ? d.passes : 0 }
  } catch {
    return { cursor: null, passes: 0 }
  }
}

/** One page of documents strictly after `after`, ascending id (re-applied in process: never out of order). */
export async function pageAfter<T extends object>(store: DocumentStore, collection: string, after: string | null, limit: number): Promise<StoredDoc<T>[]> {
  const rows = await store.query<T>(collection, { ...(after != null ? { where: [{ field: 'id', op: '>', value: after }] } : {}), orderBy: { field: 'id', dir: 'asc' }, limit })
  return rows.filter((r) => typeof r.id === 'string' && (after == null || r.id > after)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit)
}

export interface Rotation<T extends object> {
  /** The next page of the rotation ([] = the pass is complete). */
  next(): Promise<StoredDoc<T>[]>
  /** The rotation wrapped to the start in this run. */
  readonly wrapped: boolean
}

/**
 * The documents of `collection` in rotation order, starting strictly after `start`: to the end, then
 * from the beginning up to and including `start` (so each id is visited at most once per run).
 */
export function rotation<T extends object>(store: DocumentStore, collection: string, start: string | null, pageSize: number): Rotation<T> {
  let after = start, wrapped = false, done = false
  const r: Rotation<T> = {
    get wrapped() { return wrapped },
    async next() {
      while (!done) {
        const page = await pageAfter<T>(store, collection, after, pageSize)
        const take = wrapped && start != null ? page.filter((x) => x.id <= start) : page
        if (take.length < page.length) done = true // back past the start: the pass is complete
        if (page.length) after = page[page.length - 1].id
        if (!done && page.length < pageSize) {
          if (wrapped || start == null) done = true
          else { wrapped = true; after = null }
        }
        if (take.length) return take
      }
      return []
    },
  }
  return r
}

/**
 * Persist `cursor` for sweep `name` (bookkeeping; a failure is not fatal). Written only when the stored
 * cursor is still the one this run started from, or was written by this same run.
 */
export async function saveSweepCursor(store: DocumentStore, name: string, run: { runId: string; start: string | null; passes: number }, cursor: string | null, now: number): Promise<boolean> {
  if (cursor != null && !CURSOR_RE.test(cursor)) return false
  try {
    const out = await commitWithRetry(store, [{ collection: SWEEP_STATE, id: name }], ([d]) => {
      const s = (d as SweepState | null) ?? null
      const cur = s && typeof s.cursor === 'string' ? s.cursor : null
      if (s && s.runId !== run.runId && cur !== run.start) return { writes: [], result: false } // another run progressed: keep its cursor
      const next: SweepState = { name, cursor, runId: run.runId, passes: run.passes, updatedAt: now }
      return { writes: [{ collection: SWEEP_STATE, id: name, data: next }], result: true }
    }, { label: `sweep.cursor.${name}` })
    return out.committed && out.result
  } catch {
    return false
  }
}

/** A new run of sweep `name`: its id and starting point. */
export async function startSweepRun(store: DocumentStore, name: string): Promise<{ runId: string; start: string | null; passes: number }> {
  const { cursor, passes } = await readSweepCursor(store, name)
  return { runId: randomUUID(), start: cursor, passes }
}
