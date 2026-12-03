// eval/fixtures/memory-store-file-mode.mjs — child-process scenarios for eval/store-robustness.test.mjs.
// STORE_FILE is read when lib/store/memory-store.ts loads, so file-mode behaviour is exercised in
// a fresh process. Prints one JSON line. Synthetic data only.
import { pathToFileURL } from 'node:url'
import nodeFs from 'node:fs'
const B = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '')
// count reads of the store file (the module calls fs.promises.readFile at call time)
let fileReads = 0
const realRead = nodeFs.promises.readFile
nodeFs.promises.readFile = async (...a) => { if (String(a[0]) === process.env.STORE_FILE) fileReads++; return realRead.apply(nodeFs.promises, a) }
const { MemoryStore } = await import(pathToFileURL(B + 'lib/store/memory-store.ts').href)

const out = {}
if (process.env.SCENARIO === 'cold-load-race') {
  // O3: a commit and a read start loading the file concurrently; the commit must survive.
  const ms = new MemoryStore()
  const pCommit = ms.commitAtomic([{ collection: 'c', id: 'w', data: { v: 1 }, precondition: { exists: false } }])
  const pRead = ms.getVersioned('c', 'seed')
  const [committed] = await Promise.all([pCommit, pRead])
  const after = await ms.getVersioned('c', 'w')
  out.committed = committed
  out.visible = !!after && after.data.v === 1
  out.seedLoaded = !!(await ms.get('c', 'seed'))
} else if (process.env.SCENARIO === 'single-load') {
  // O3 (deterministic): however many callers, concurrent or not, the file is loaded ONCE — a
  // second load can never replace collections over a write that was already published.
  const ms = new MemoryStore()
  await Promise.all([ms.get('c', 'seed'), ms.getVersioned('c', 'seed'), ms.query('c'), ms.commitAtomic([{ collection: 'c', id: 'w', data: { v: 1 }, precondition: { exists: false } }])])
  await ms.get('c', 'w'); await ms.set('c', 'x', { v: 2 }); await ms.getVersioned('c', 'x')
  out.fileReads = fileReads
  out.visible = !!(await ms.get('c', 'w')) && !!(await ms.get('c', 'x'))
} else if (process.env.SCENARIO === 'persist-failure') {
  // M7: the file cannot be written → the commit rejects and NOTHING is published in memory.
  const ms = new MemoryStore()
  let rejected = false
  try { await ms.commitAtomic([{ collection: 'ts_billing_events', id: 'e1', data: { processed: true }, precondition: { exists: false } }]) } catch { rejected = true }
  out.rejected = rejected
  out.visible = !!(await ms.get('ts_billing_events', 'e1'))
  out.version = (await ms.getVersioned('ts_billing_events', 'e1'))?.version ?? null
}
console.log(JSON.stringify(out))
