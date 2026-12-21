/** The `gaps` table (PLAN 14.2): one row per fingerprint, a repeat raises its count. */
import { gapFingerprint, type GapKind, type GapNote, type GapState } from '../core/gaps.js'
import type { Store } from './db.js'

export interface GapRow {
  fingerprint: string
  kind: GapKind
  key: string
  stack: string | null
  detail: string
  count: number
  first_seen: number
  last_seen: number
  bbyu_version: string
  state: GapState
  issue_url: string | null
  note: string | null
}

/** Store queued gaps. A known fingerprint keeps its state and first sighting; its count, last sighting, detail and version move on. */
export function recordGaps(store: Store, notes: readonly GapNote[], version: string, now = Date.now()): void {
  const up = store.db.prepare(`
    INSERT INTO gaps (fingerprint, kind, key, stack, detail, count, first_seen, last_seen, bbyu_version, state, note)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'open', ?)
    ON CONFLICT (fingerprint) DO UPDATE SET count = count + 1, last_seen = excluded.last_seen, detail = excluded.detail,
      bbyu_version = excluded.bbyu_version, stack = COALESCE(excluded.stack, stack), note = COALESCE(excluded.note, note)`)
  store.tx(() => {
    for (const n of notes) up.run(gapFingerprint(n.kind, n.key), n.kind, n.key, n.stack, n.detail, now, now, version, n.note ?? null)
  })
}

/** Gaps by kind then fingerprint; open and reported ones unless `all`. */
export function listGaps(store: Store, all = false): GapRow[] {
  const rows = store.db.prepare(`SELECT * FROM gaps ${all ? '' : "WHERE state != 'dismissed'"} ORDER BY kind, fingerprint`).all() as unknown as GapRow[]
  return rows.map((r) => ({ ...r, count: Number(r.count), first_seen: Number(r.first_seen), last_seen: Number(r.last_seen) }))
}

/** Close a gap for this repository, with the reason. False when no gap has that fingerprint. */
export function dismissGap(store: Store, fingerprint: string, reason: string): boolean {
  return Number(store.db.prepare("UPDATE gaps SET state = 'dismissed', note = ? WHERE fingerprint = ?").run(reason, fingerprint).changes) > 0
}

export function countOpenGaps(store: Store): number {
  return Number((store.db.prepare("SELECT COUNT(*) AS n FROM gaps WHERE state = 'open'").get() as { n: number }).n)
}

/** One gap by fingerprint, or null. */
export function getGap(store: Store, fingerprint: string): GapRow | null {
  return listGaps(store, true).find((g) => g.fingerprint === fingerprint) ?? null
}

/** The gap went to an issue: it is `reported`, with the issue's address, and not offered again. */
export function markReported(store: Store, fingerprint: string, url: string): void {
  store.db.prepare("UPDATE gaps SET state = 'reported', issue_url = ? WHERE fingerprint = ?").run(url, fingerprint)
}
