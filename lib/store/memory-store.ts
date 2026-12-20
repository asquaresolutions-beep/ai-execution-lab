// ─────────────────────────────────────────────────────────────────
// lib/store/memory-store.ts
// In-process DocumentStore with optional JSON file persistence.
// Default backend for dev / tests / preview. Data survives within a
// single server process; set STORE_FILE to persist to disk across runs.
//
// Integrity rules (billing-safety, CodeRabbit 8cd2e60 O2 / O3 / M7 / M8):
//   • callers never hold live references: reads return copies, writes store copies (O2);
//   • every mutation bumps the document version (conditional commits detect it);
//   • commitAtomic validates + PREPARES every write before publishing any (M8);
//   • file mode: one shared load (O3), and mutations are serialised and PERSISTED BEFORE
//     they are published — a caller can never observe a commit that failed to persist (M7).
//     Without STORE_FILE, publication is immediate (no await inside a commit).
// ─────────────────────────────────────────────────────────────────

import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  type DocumentStore,
  type DocData,
  type StoredDoc,
  type QueryOptions,
  applyQuery,
  genId,
} from './adapter'
import { type AtomicWrite, type Versioned, pickMasked } from './conditional-commit'

const STORE_FILE = process.env.STORE_FILE || ''
const copy = <T>(v: T): T => (v == null ? v : structuredClone(v))

/**
 * CodeRabbit PR136 #13: replace `file` atomically. The complete snapshot is written to a fresh
 * temporary file in the SAME directory (same filesystem), flushed to disk, then renamed over `file`
 * (an atomic replace on POSIX; on Windows Node's rename replaces the target in one call). If anything
 * fails before the rename, the previous durable snapshot is untouched and the temporary file is
 * removed; the error is rethrown, so the caller publishes nothing (M7).
 */
async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`)
  try {
    const fh = await fs.open(tmp, 'wx')
    try {
      await fh.writeFile(data, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    await fs.rename(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/** A prepared change: the full next document (null = delete). */
type Change = { collection: string; id: string; doc: DocData | null }

export class MemoryStore implements DocumentStore {
  readonly name = 'memory'
  private db = new Map<string, Map<string, DocData>>()
  private loading: Promise<void> | null = null
  // Per-document version, bumped by EVERY mutation (so conditional commits detect
  // writes made through set/update/create/increment/delete too).
  private versions = new Map<string, number>()
  private seq = 0
  // File mode: mutations run one at a time (persist-then-publish must not interleave).
  private chain: Promise<unknown> = Promise.resolve()

  private bump(collection: string, id: string): void {
    this.versions.set(`${collection}/${id}`, ++this.seq)
  }
  private versionOf(collection: string, id: string): string {
    return String(this.versions.get(`${collection}/${id}`) ?? 0)
  }

  private col(name: string): Map<string, DocData> {
    let c = this.db.get(name)
    if (!c) {
      c = new Map()
      this.db.set(name, c)
    }
    return c
  }

  /** One shared load for every caller (CodeRabbit O3): concurrent first calls never reload over a write. */
  private ensureLoaded(): Promise<void> {
    if (!STORE_FILE) return Promise.resolve()
    if (!this.loading) this.loading = this.loadFromFile()
    return this.loading
  }

  private async loadFromFile(): Promise<void> {
    try {
      const raw = await fs.readFile(STORE_FILE, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, Record<string, DocData>>
      for (const [col, docs] of Object.entries(parsed)) {
        this.db.set(col, new Map(Object.entries(docs)))
      }
    } catch {
      /* first run — no file yet */
    }
  }

  /** Serialise a mutation in file mode; run it directly otherwise. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (!STORE_FILE) return fn()
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Write the DB as it WOULD be after `changes` (file mode only). Throws → nothing published. */
  private async persistWith(changes: Change[]): Promise<void> {
    if (!STORE_FILE) return
    const obj: Record<string, Record<string, DocData>> = {}
    for (const [col, docs] of this.db) obj[col] = Object.fromEntries(docs)
    for (const ch of changes) {
      const c = (obj[ch.collection] ??= {})
      if (ch.doc) c[ch.id] = ch.doc
      else delete c[ch.id]
    }
    await fs.mkdir(path.dirname(STORE_FILE), { recursive: true })
    await writeFileAtomic(STORE_FILE, JSON.stringify(obj, null, 2))
  }

  /** Publish prepared changes synchronously (no await): all-or-nothing in memory. */
  private publish(changes: Change[]): void {
    for (const ch of changes) {
      if (ch.doc) this.col(ch.collection).set(ch.id, ch.doc)
      else this.col(ch.collection).delete(ch.id)
      this.bump(ch.collection, ch.id)
    }
  }

  /**
   * Persist (file mode) THEN publish — a failed persist publishes nothing (CodeRabbit M7).
   * Without STORE_FILE this is fully SYNCHRONOUS (returns undefined): callers that checked a
   * precondition publish with no await in between, so no other caller can interleave.
   */
  private apply(changes: Change[]): Promise<void> | undefined {
    if (!STORE_FILE) { this.publish(changes); return undefined }
    return this.persistWith(changes).then(() => this.publish(changes))
  }

  async set<T extends object = DocData>(collection: string, id: string | null, data: T): Promise<string> {
    await this.ensureLoaded()
    const docId = id || genId()
    await this.exclusive(async () => { await this.apply([{ collection, id: docId, doc: { ...copy(data as DocData), id: docId } }]) })
    return docId
  }

  async create<T extends object = DocData>(collection: string, id: string, data: T): Promise<boolean> {
    await this.ensureLoaded()
    return this.exclusive(async () => {
      if (this.col(collection).has(id)) return false
      const p = this.apply([{ collection, id, doc: { ...copy(data as DocData), id } }]) // sync in memory mode
      if (p) await p
      return true
    })
  }

  async update<T extends object = DocData>(collection: string, id: string, patch: Partial<T>): Promise<void> {
    await this.ensureLoaded()
    await this.exclusive(async () => {
      const existing = this.col(collection).get(id) ?? { id }
      const p = this.apply([{ collection, id, doc: { ...copy(existing), ...copy(patch as DocData) } }])
      if (p) await p
    })
  }

  async get<T extends object = DocData>(collection: string, id: string): Promise<StoredDoc<T> | null> {
    await this.ensureLoaded()
    const data = this.col(collection).get(id)
    return data ? { id, data: copy(data) as unknown as T } : null // a copy (CodeRabbit O2)
  }

  async query<T extends object = DocData>(collection: string, opts: QueryOptions = {}): Promise<StoredDoc<T>[]> {
    await this.ensureLoaded()
    const rows: StoredDoc<T>[] = [...this.col(collection).entries()].map(
      ([id, data]) => ({ id, data: data as unknown as T }),
    )
    return applyQuery(rows, opts).map((r) => ({ id: r.id, data: copy(r.data) })) // copies (O2)
  }

  async delete(collection: string, id: string): Promise<void> {
    await this.ensureLoaded()
    await this.exclusive(async () => { await this.apply([{ collection, id, doc: null }]) })
  }

  async increment(collection: string, id: string, field: string, by: number): Promise<number> {
    await this.ensureLoaded()
    return this.exclusive(async () => {
      const existing = this.col(collection).get(id) ?? { id }
      const next = ((existing[field] as number) || 0) + by
      const p = this.apply([{ collection, id, doc: { ...copy(existing), [field]: next } }])
      if (p) await p
      return next
    })
  }

  async getVersioned<T extends object = DocData>(collection: string, id: string): Promise<Versioned<T> | null> {
    await this.ensureLoaded()
    const data = this.col(collection).get(id)
    return data ? { id, data: copy(data) as unknown as T, version: this.versionOf(collection, id) } : null
  }

  async commitAtomic(writes: AtomicWrite[]): Promise<boolean> {
    await this.ensureLoaded()
    return this.exclusive(async () => {
      // 1. every precondition (no await between this check and the in-memory publish below,
      //    except the file write in file mode — which is serialised with every other mutation)
      for (const w of writes) {
        const exists = this.col(w.collection).has(w.id)
        const p = w.precondition
        if ('exists' in p) { if (exists) return false } else if (!exists || this.versionOf(w.collection, w.id) !== p.version) return false
      }
      // 2. PREPARE every write (validation errors, e.g. an invalid mask, throw HERE — before
      //    anything is published: CodeRabbit M8)
      const changes: Change[] = writes.map((w) => {
        const data = copy(w.data)
        const doc = w.mask ? { ...copy(this.col(w.collection).get(w.id) ?? { id: w.id }), ...pickMasked(data, w.mask) } : { ...data, id: w.id }
        return { collection: w.collection, id: w.id, doc }
      })
      // 3. publish all at once — synchronously in memory mode; persist-then-publish in file mode
      const p = this.apply(changes)
      if (p) await p
      return true
    })
  }
}
