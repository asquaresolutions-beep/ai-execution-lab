// scripts/lib/billing-test-store.mjs  (billing-safety CR-3 test support)
// In-memory DocumentStore for the billing test suites that ENFORCES the production
// concurrency contract: per-document versions bumped by every mutation, and an
// all-or-nothing `commitAtomic` whose preconditions are checked and applied with NO
// await in between (atomic in single-threaded JS). Every async method can be made to
// yield to other tasks, and tests can install hooks (barriers) so two operations
// provably interleave — e.g. both read version v1 before either commits.
// Synthetic data only; no network, no Firestore.

const clone = (v) => (v == null ? v : structuredClone(v))

/** A promise-based barrier: resolves for everyone once `n` parties have arrived. */
export function barrier(n) {
  let arrived = 0
  let release
  const all = new Promise((r) => { release = r })
  return async () => { arrived += 1; if (arrived >= n) release(); await all }
}

/** Yield to the event loop `n` times (lets other pending operations run). */
export async function yieldTicks(n = 1) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}

export function makeFakeStore(opts = {}) {
  const m = new Map()
  const ver = new Map()
  let seq = 0
  let writes = 0
  const stats = { commits: 0, conflicts: 0, reads: 0 }
  const k = (c, id) => `${c}/${id}`
  const bump = (key) => ver.set(key, String(++seq))
  const jitter = typeof opts.jitter === 'function' ? opts.jitter : () => opts.jitter ?? 0
  const hooks = { afterRead: null, beforeCommit: null, failCommit: null }

  const store = {
    name: 'fake-versioned',
    hooks,
    stats,
    _dump: () => m,
    _set: (c, id, d) => { m.set(k(c, id), clone(d)); bump(k(c, id)) },
    writes: () => writes,
    version: (c, id) => ver.get(k(c, id)) ?? (m.has(k(c, id)) ? '0' : null),
    async get(c, id) { await yieldTicks(jitter()); const v = m.get(k(c, id)); return v ? { id, data: clone(v) } : null },
    async set(c, id, d) { await yieldTicks(jitter()); writes++; m.set(k(c, id), clone(d)); bump(k(c, id)); return id },
    async create(c, id, d) { if (m.has(k(c, id))) return false; writes++; m.set(k(c, id), { ...clone(d), id }); bump(k(c, id)); return true },
    async update(c, id, p) { await yieldTicks(jitter()); writes++; m.set(k(c, id), { ...(m.get(k(c, id)) || {}), ...clone(p) }); bump(k(c, id)) },
    async delete(c, id) { writes++; m.delete(k(c, id)); bump(k(c, id)) },
    async query(c, q = {}) {
      await yieldTicks(jitter())
      let rows = [...m.entries()].filter(([key]) => key.startsWith(c + '/')).map(([key, data]) => ({ id: key.slice(c.length + 1), data: clone(data) }))
      // `__name__` addresses the document id (Firestore semantics); ops as in lib/store/adapter.ts
      const val = (r, field) => (field === '__name__' ? r.id : r.data[field])
      const cmp = (v, op, w) => op === '>' ? v > w : op === '>=' ? v >= w : op === '<' ? v < w : op === '<=' ? v <= w : op === '!=' ? v !== w : v === w
      for (const f of q.where || []) rows = rows.filter((r) => cmp(val(r, f.field), f.op ?? '==', f.value))
      if (q.orderBy) rows.sort((a, b) => { const x = val(a, q.orderBy.field), y = val(b, q.orderBy.field); return (x === y ? 0 : x < y ? -1 : 1) * (q.orderBy.dir === 'desc' ? -1 : 1) })
      return q.limit ? rows.slice(0, q.limit) : rows
    },
    // Not used by any billing path; fail loudly instead of pretending (CodeRabbit A1 hardening).
    async increment() { throw new Error('fake billing store: increment is not supported') },
    async getVersioned(c, id) {
      await yieldTicks(jitter())
      stats.reads++
      const key = k(c, id)
      const v = m.get(key)
      const out = v ? { id, data: clone(v), version: ver.get(key) ?? '0' } : null
      if (hooks.afterRead) await hooks.afterRead({ collection: c, id })
      return out
    },
    async commitAtomic(ws) {
      await yieldTicks(jitter())
      if (hooks.beforeCommit) await hooks.beforeCommit(ws)
      if (hooks.failCommit) { const e = hooks.failCommit(ws); if (e) throw e }
      // --- atomic section: no await below this line ---
      for (const w of ws) {
        const key = k(w.collection, w.id)
        const exists = m.has(key)
        const p = w.precondition
        const okPre = 'exists' in p ? exists === p.exists : exists && (ver.get(key) ?? '0') === p.version
        if (!okPre) { stats.conflicts++; return false }
      }
      // PREPARE every write first (CodeRabbit A2/M8): a preparation error (uncloneable data,
      // a mask field absent from the data — same contract as lib/store/conditional-commit.ts)
      // throws before ANY document, version or counter changes.
      const prepared = ws.map((w) => {
        const key = k(w.collection, w.id)
        const data = clone(w.data)
        if (!w.mask) return [key, { ...data, id: w.id }]
        const picked = {}
        for (const f of w.mask) {
          // same contract as lib/store/conditional-commit.ts pickMasked (CodeRabbit R2-15)
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(f)) throw new Error(`unsupported mask field "${f}"`)
          if (!Object.prototype.hasOwnProperty.call(data, f)) throw new Error(`mask field "${f}" is not present in the write data`)
          picked[f] = data[f]
        }
        return [key, { ...(m.get(key) || { id: w.id }), ...picked }]
      })
      for (const [key, doc] of prepared) { m.set(key, doc); bump(key); writes++ }
      stats.commits++
      return true
    },
  }
  return store
}
