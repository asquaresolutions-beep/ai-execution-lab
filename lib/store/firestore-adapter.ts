// ─────────────────────────────────────────────────────────────────
// lib/store/firestore-adapter.ts
// Production DocumentStore backed by Cloud Firestore over the REST API
// (no firebase npm dependency). Activates when FIREBASE_PROJECT_ID and
// FIREBASE_API_KEY are set.
//
// This adapter implements the full DocumentStore contract. Firestore's
// REST `runQuery` (structuredQuery) covers where/orderBy/limit; complex
// composite filters that Firestore cannot index are evaluated in-process
// via applyQuery as a safety net.
//
// NOTE: For server-to-server use, prefer a service-account bearer token
// (FIREBASE_ACCESS_TOKEN) over the API key. Both paths are supported.
// ─────────────────────────────────────────────────────────────────

import {
  type DocumentStore,
  type DocData,
  type StoredDoc,
  type QueryOptions,
  applyQuery,
  genId,
} from './adapter'
import { getAccessToken, hasVertexAuth } from '@/lib/ai/vertex-auth'
import { type AtomicWrite, type Versioned, RetryableStoreError, classifyStoreFailure } from './conditional-commit'

const PROJECT = process.env.FIREBASE_PROJECT_ID || ''
const API_KEY = process.env.FIREBASE_API_KEY || ''
const ACCESS_TOKEN = process.env.FIREBASE_ACCESS_TOKEN || ''
const DB = process.env.FIREBASE_DATABASE_ID || '(default)'
// (PR #138 F2) Storage-level validation against the LOCAL Firestore emulator only: honoured outside
// production, for a localhost host:port, and only with an emulator-only `demo-` project id. Production
// (NODE_ENV=production) always uses firestore.googleapis.com; the variable is ignored there.
export function firestoreEmulatorHost(env: Record<string, string | undefined> = process.env): string | null {
  const h = env.FIRESTORE_EMULATOR_HOST
  if (env.NODE_ENV === 'production' || !h) return null
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d{2,5}$/.test(h)) return null
  if (!/^demo-[a-z0-9-]{1,40}$/.test(env.FIREBASE_PROJECT_ID ?? '')) return null
  return h
}
const EMULATOR = firestoreEmulatorHost()
const ROOT = EMULATOR
  ? `http://${EMULATOR}/v1/projects/${PROJECT}/databases/${DB}/documents`
  : `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/${DB}/documents`

export class FirestoreStore implements DocumentStore {
  readonly name = 'firestore'
  /** Opt-in (lib/store/conditional-commit.ts): getVersioned / commitAtomic below are real conditional commits. */
  readonly conditionalCommits = true as const

  // Auth precedence: explicit FIREBASE_ACCESS_TOKEN → service-account/ADC token
  // (admin-level, BYPASSES security rules → credits persist with locked rules)
  // → API key (rules-governed fallback). Tokens are cached by getAccessToken().
  private async bearer(): Promise<string> {
    if (EMULATOR) return 'owner' // the emulator's documented admin token (no real credential)
    if (ACCESS_TOKEN) return ACCESS_TOKEN
    if (hasVertexAuth()) { try { return await getAccessToken() } catch { return '' } }
    return ''
  }
  private async auth(): Promise<{ qs: string; headers: Record<string, string> }> {
    const t = await this.bearer()
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (t) { headers.authorization = `Bearer ${t}`; return { qs: '', headers } }
    return { qs: `?key=${API_KEY}`, headers }
  }

  async set<T extends object = DocData>(collection: string, id: string | null, data: T): Promise<string> {
    const docId = id || genId()
    const { qs, headers } = await this.auth()
    const url = `${ROOT}/${collection}/${docId}${qs}`
    const res = await fetch(url, {
      method: 'PATCH', // PATCH on a named doc = create-or-replace
      headers,
      body: JSON.stringify({ fields: toFirestoreFields({ ...data, id: docId }) }),
    })
    if (!res.ok) throw new Error(`Firestore set ${res.status}: ${await res.text()}`)
    return docId
  }

  async create<T extends object = DocData>(collection: string, id: string, data: T): Promise<boolean> {
    // documents.createDocument. Firestore itself refuses the write when the id is taken
    // (HTTP 409, ALREADY_EXISTS): the existence check and the write are one server-side
    // step, which a GET followed by a PATCH can never be. Anything other than success or
    // that exact refusal throws, so an unexpected answer is never read as "created".
    const { qs, headers } = await this.auth()
    const url = `${ROOT}/${collection}?documentId=${encodeURIComponent(id)}${qs ? `&${qs.slice(1)}` : ''}`
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fields: toFirestoreFields({ ...data, id }) }),
    })
    if (res.ok) return true
    const body = await res.text()
    if (res.status === 409 && body.includes('ALREADY_EXISTS')) return false
    throw new Error(`Firestore create ${res.status}: ${body}`)
  }

  async update<T extends object = DocData>(collection: string, id: string, patch: Partial<T>): Promise<void> {
    const mask = Object.keys(patch).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&')
    const { qs, headers } = await this.auth()
    const url = `${ROOT}/${collection}/${id}?${qs ? `${qs.slice(1)}&` : ''}${mask}`
    const res = await fetch(url, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fields: toFirestoreFields(patch as DocData) }),
    })
    if (!res.ok) throw new Error(`Firestore update ${res.status}: ${await res.text()}`)
  }

  async get<T extends object = DocData>(collection: string, id: string): Promise<StoredDoc<T> | null> {
    const { qs, headers } = await this.auth()
    const res = await fetch(`${ROOT}/${collection}/${id}${qs}`, { headers })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Firestore get ${res.status}`)
    const doc = (await res.json()) as FirestoreDoc
    return { id, data: fromFirestoreFields(doc.fields) as T }
  }

  async query<T extends object = DocData>(collection: string, opts: QueryOptions = {}): Promise<StoredDoc<T>[]> {
    const structured: Record<string, unknown> = { from: [{ collectionId: collection }] }
    if (opts.where?.length) {
      structured.where = {
        compositeFilter: {
          op: 'AND',
          filters: opts.where.map((w) => ({
            fieldFilter: {
              field: { fieldPath: w.field },
              op: FS_OP[w.op],
              value: toFirestoreValue(w.value),
            },
          })),
        },
      }
    }
    if (opts.orderBy) {
      structured.orderBy = [{
        field: { fieldPath: opts.orderBy.field },
        direction: opts.orderBy.dir === 'desc' ? 'DESCENDING' : 'ASCENDING',
      }]
    }
    if (opts.limit != null) structured.limit = opts.limit
    if (opts.offset) structured.offset = opts.offset

    const { qs, headers } = await this.auth()
    const res = await fetch(`${ROOT}:runQuery${qs}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ structuredQuery: structured }),
    })
    if (!res.ok) throw new Error(`Firestore query ${res.status}: ${await res.text()}`)
    const rows = (await res.json()) as Array<{ document?: FirestoreDoc }>
    const docs: StoredDoc<T>[] = rows
      .filter((r) => r.document)
      .map((r) => {
        const name = r.document!.name || ''
        const id = name.split('/').pop() || genId()
        return { id, data: fromFirestoreFields(r.document!.fields) as T }
      })
    // Defensive: re-apply unsupported filters in-process.
    return applyQuery(docs, opts)
  }

  async delete(collection: string, id: string): Promise<void> {
    const { qs, headers } = await this.auth()
    const res = await fetch(`${ROOT}/${collection}/${id}${qs}`, {
      method: 'DELETE',
      headers,
    })
    if (!res.ok && res.status !== 404) throw new Error(`Firestore delete ${res.status}`)
  }

  // ── Conditional atomic commits (2026-12-22, OPT-IN: lib/store/conditional-commit.ts) ──
  // Additive: no existing method changes. Used only by TrustSeal billing writes.

  /** GET the document with its `updateTime` (the version a commit precondition must match, verbatim). */
  async getVersioned<T extends object = DocData>(collection: string, id: string): Promise<Versioned<T> | null> {
    const { qs, headers } = await this.auth()
    let res: Response
    try {
      res = await fetch(`${ROOT}/${collection}/${encodeURIComponent(id)}${qs}`, { headers, cache: 'no-store' })
    } catch (e) {
      throw new RetryableStoreError(`Firestore getVersioned network: ${(e as Error).message}`)
    }
    if (res.status === 404) return null
    const body = await readBody(res, 'getVersioned')
    if (!res.ok) {
      if (classifyStoreFailure(res.status, body) === 'retryable') throw new RetryableStoreError(`Firestore getVersioned ${res.status}`)
      throw new Error(`Firestore getVersioned ${res.status}`)
    }
    const doc = JSON.parse(body) as FirestoreDoc
    if (!doc.updateTime) throw new Error('Firestore getVersioned: response has no updateTime')
    return { id, data: fromFirestoreFields(doc.fields) as T, version: doc.updateTime }
  }

  /**
   * documents:commit — every write applied atomically and in order, each with a currentDocument
   * precondition (`exists: false` or the `updateTime` read). Any failed precondition → nothing written
   * → false. Transient failures throw RetryableStoreError (a retry re-reads first; if the commit did
   * land, its precondition then fails, so retrying never applies a decision twice).
   */
  async commitAtomic(writes: AtomicWrite[]): Promise<boolean> {
    if (!writes.length) return true
    const { qs, headers } = await this.auth()
    const url = `${ROOT}:commit${qs}`
    let res: Response
    try {
      res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ writes: buildCommitWrites(writes) }), cache: 'no-store' })
    } catch (e) {
      throw new RetryableStoreError(`Firestore commit network: ${(e as Error).message}`)
    }
    if (res.ok) return true
    const text = await readBody(res, 'commit')
    const kind = classifyStoreFailure(res.status, text)
    if (kind === 'conflict') return false
    if (kind === 'retryable') throw new RetryableStoreError(`Firestore commit ${res.status}`)
    throw new Error(`Firestore commit ${res.status}`)
  }

  async increment(collection: string, id: string, field: string, by: number): Promise<number> {
    // Firestore supports server-side transforms; use commit with increment.
    const { qs, headers } = await this.auth()
    const url = `${ROOT.replace('/documents', '')}/documents:commit${qs}`
    const docPath = `projects/${PROJECT}/databases/${DB}/documents/${collection}/${id}`
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        writes: [{
          transform: {
            document: docPath,
            fieldTransforms: [{ fieldPath: field, increment: { integerValue: String(by) } }],
          },
        }],
      }),
    })
    if (!res.ok) throw new Error(`Firestore increment ${res.status}: ${await res.text()}`)
    // Read back the new value.
    const doc = await this.get(collection, id)
    return (doc?.data?.[field] as number) ?? by
  }
}

// ── Firestore typed-value (de)serialisation ────────────────────────
const FS_OP: Record<string, string> = {
  '==': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL', 'in': 'IN', 'array-contains': 'ARRAY_CONTAINS',
}

interface FirestoreDoc {
  name?: string
  fields?: Record<string, FirestoreValue>
  updateTime?: string
}

/** A response body; a transport failure while reading it is retryable (a retry re-reads first). */
async function readBody(res: Response, what: string): Promise<string> {
  try {
    return await res.text()
  } catch (e) {
    throw new RetryableStoreError(`Firestore ${what} body read interrupted: ${(e as Error)?.message ?? e}`)
  }
}

/** The `writes` of a documents:commit request (exported for request-shape tests). */
export function buildCommitWrites(writes: AtomicWrite[]): Array<Record<string, unknown>> {
  return writes.map((w) => ({
    update: { name: `projects/${PROJECT}/databases/${DB}/documents/${w.collection}/${w.id}`, fields: toFirestoreFields({ ...w.data, id: w.id } as DocData) },
    currentDocument: 'exists' in w.precondition ? { exists: false } : { updateTime: w.precondition.version },
  }))
}
type FirestoreValue = Record<string, unknown>

function toFirestoreValue(v: unknown): FirestoreValue {
  if (v === null || v === undefined) return { nullValue: null }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
  }
  if (typeof v === 'string') return { stringValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFirestoreValue) } }
  if (typeof v === 'object') return { mapValue: { fields: toFirestoreFields(v as DocData) } }
  return { stringValue: String(v) }
}

function toFirestoreFields(obj: DocData): Record<string, FirestoreValue> {
  const out: Record<string, FirestoreValue> = {}
  for (const [k, v] of Object.entries(obj)) out[k] = toFirestoreValue(v)
  return out
}

function fromFirestoreValue(v: FirestoreValue): unknown {
  if ('nullValue' in v) return null
  if ('booleanValue' in v) return v.booleanValue
  if ('integerValue' in v) return Number(v.integerValue)
  if ('doubleValue' in v) return v.doubleValue
  if ('stringValue' in v) return v.stringValue
  if ('arrayValue' in v) {
    const vals = (v.arrayValue as { values?: FirestoreValue[] })?.values ?? []
    return vals.map(fromFirestoreValue)
  }
  if ('mapValue' in v) {
    const fields = (v.mapValue as { fields?: Record<string, FirestoreValue> })?.fields ?? {}
    return fromFirestoreFields(fields)
  }
  return null
}

function fromFirestoreFields(fields: Record<string, FirestoreValue> = {}): DocData {
  const out: DocData = {}
  for (const [k, v] of Object.entries(fields)) out[k] = fromFirestoreValue(v)
  return out
}
