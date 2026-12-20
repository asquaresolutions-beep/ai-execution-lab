// ─────────────────────────────────────────────────────────────────
// lib/trustseal/timeline.ts  (asq-trustseal-phase3)
// PURE derivation of a public trust timeline from verification-history snapshots.
// No imports → unit-testable under node --experimental-strip-types. The store
// read lives in persistence.readVerificationHistory; this turns those snapshots
// into human events: initial verification, reverifications, trust-level (band)
// changes, score changes, and SSL / DNS signal changes.
// ─────────────────────────────────────────────────────────────────
export interface TimelineRow {
  checkedAt: number
  band: string
  score: number
  signals: { id: string; status: string }[]
}

export type TimelineKind = 'verified' | 'reverified' | 'band' | 'score' | 'ssl' | 'dns'

export interface TimelineEvent {
  at: number
  kind: TimelineKind
  from?: string
  to?: string
}

const sigStatus = (row: TimelineRow, id: string): string | undefined =>
  row.signals.find((s) => s.id === id)?.status

/**
 * Build the timeline (NEWEST-first for display). `verifiedAt` is the ownership
 * confirmation instant; `rows` are history snapshots OLDEST-first.
 */
export function buildTimeline(verifiedAt: number, rows: TimelineRow[]): TimelineEvent[] {
  const events: TimelineEvent[] = [{ at: verifiedAt, kind: 'verified' }]
  let prev: TimelineRow | null = null
  for (const row of rows) {
    if (!prev) {
      // first recorded snapshot — a reverification baseline (skip if it coincides
      // with the ownership instant to avoid a duplicate marker).
      if (Math.abs(row.checkedAt - verifiedAt) > 60_000) events.push({ at: row.checkedAt, kind: 'reverified', to: row.band })
    } else {
      if (row.band !== prev.band) events.push({ at: row.checkedAt, kind: 'band', from: prev.band, to: row.band })
      else if (row.score !== prev.score) events.push({ at: row.checkedAt, kind: 'score', from: String(prev.score), to: String(row.score) })
      const sslNow = sigStatus(row, 'ssl.valid'), sslPrev = sigStatus(prev, 'ssl.valid')
      if (sslNow && sslPrev && sslNow !== sslPrev) events.push({ at: row.checkedAt, kind: 'ssl', from: sslPrev, to: sslNow })
      const dnsNow = sigStatus(row, 'dns.resolves'), dnsPrev = sigStatus(prev, 'dns.resolves')
      if (dnsNow && dnsPrev && dnsNow !== dnsPrev) events.push({ at: row.checkedAt, kind: 'dns', from: dnsPrev, to: dnsNow })
    }
    prev = row
  }
  // newest-first for display
  return events.sort((a, b) => b.at - a.at)
}

/**
 * Text of a timeline event's "from → to" detail (CodeRabbit PR #136 #3, 2026-12-20).
 *  - band: localised labels, so the arrow follows the reading direction (← in RTL).
 *  - score: numbers; in an RTL paragraph the bidi algorithm lays "72 ← 85" out right-to-left,
 *    so the reading-direction arrow is correct there too.
 *  - ssl / dns: statuses are untranslated Latin words ("ok", "error"). In an RTL paragraph both
 *    words and the arrow between them form ONE left-to-right run, so a "←" would point at the
 *    previous status. These are returned with `ltr: true` and "→": the caller renders them in an
 *    isolated LTR run (<bdi dir="ltr">), where "ok → error" reads correctly in every locale.
 */
export function timelineDetail(
  e: TimelineEvent,
  rtl: boolean,
  bandLabel: (band: string) => string,
): { text: string; ltr: boolean } {
  if (e.kind === 'band') return { text: `${e.from ? bandLabel(e.from) : ''} ${rtl ? '←' : '→'} ${e.to ? bandLabel(e.to) : ''}`, ltr: false }
  const ltr = e.kind === 'ssl' || e.kind === 'dns'
  const arrow = rtl && !ltr ? '←' : '→'
  const text = e.from || e.to ? `${e.from ?? ''}${e.from && e.to ? ` ${arrow} ` : ''}${e.to ?? ''}` : ''
  return { text, ltr: ltr && text !== '' }
}
