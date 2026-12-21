import type { Quarantine } from '../rules/quarantine.js'
import type { BbyuConfig } from '../core/config.js'
import { toFindings, type Finding } from '../core/findings.js'
import type { Store } from '../store/db.js'
import type { NativeResult } from '../ingest/lint.js'
import { lintProject } from './lint.js'

/**
 * `bbyu finding scan`, `findings`, `ack`, `baseline`, `check`: the lint diagnostics
 * as findings in the store, with a baseline and acks, so an agent sees what
 * got worse and not the debt it inherited.
 */

export interface StoredFinding extends Finding {
  status: 'open' | 'fixed'
  baseline: number | null
  ack: { reason: string; value: number } | null
}

export interface ScanResult {
  findings: StoredFinding[]
  fixed: number
  /** Native source lines (mapped, dropped, failed), when sources were read. */
  native?: string[]
  /** Every quarantine in the project, valid or not. */
  quarantines: Quarantine[]
}

/** Lint the project and write the result to the store: new and changed findings open, vanished ones fixed. */
export async function scan(root: string, store: Store, config: BbyuConfig, now = Date.now(), opts: { unconfirmed?: boolean; native?: NativeResult } = {}): Promise<ScanResult> {
  const result = await lintProject(root, config, opts.native ? { native: opts.native } : {})
  const current = toFindings(result.diagnostics)
  const seen = new Set(current.map((f) => f.id))
  let fixed = 0
  store.tx(() => {
    const upsert = store.db.prepare(`
      INSERT INTO findings (id, rule, kind, subject, file, line, value, severity, message, fix, status, confirmed, first_seen, last_seen)
      VALUES (?, ?, 'static', ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET line = excluded.line, value = excluded.value, severity = excluded.severity,
        message = excluded.message, fix = excluded.fix, status = 'open', last_seen = excluded.last_seen`)
    for (const f of current) upsert.run(f.id, f.rule, f.subject, f.file, f.line, f.value, f.severity, f.message, f.fix, now, now)
    const open = store.db.prepare("SELECT id FROM findings WHERE status = 'open' AND kind = 'static'").all() as { id: string }[]
    const close = store.db.prepare("UPDATE findings SET status = 'fixed', last_seen = ? WHERE id = ?")
    for (const { id } of open) {
      if (seen.has(id)) continue
      close.run(now, id)
      fixed++
    }
  })
  // Measured findings come from the probes, not the lint: they stay as the last probe left them.
  // Unconfirmed nominations only with --unconfirmed: they never reach a gate.
  const shown = (f: StoredFinding) => seen.has(f.id) || (f.kind === 'measured' && f.status === 'open') || (!!opts.unconfirmed && f.kind === 'inferential' && f.status === 'open')
  return { findings: storedFindings(store, opts).filter(shown), fixed, quarantines: result.quarantines ?? [], ...(result.native ? { native: result.native } : {}) }
}

interface Row {
  id: string
  rule: string
  kind: Finding['kind']
  subject: string
  file: string
  line: number
  value: number
  severity: Finding['severity']
  message: string
  fix: string
  status: 'open' | 'fixed'
  base: number | null
  ack_reason: string | null
  ack_value: number | null
}

/** Every static and measured finding in the store, with its baseline value and ack. */
export function storedFindings(store: Store, opts: { unconfirmed?: boolean } = {}): StoredFinding[] {
  const rows = store.db
    .prepare(
      `SELECT f.id, f.rule, f.kind, f.subject, f.file, f.line, f.value, f.severity, f.message, f.fix, f.status,
              b.value AS base, a.reason AS ack_reason, a.value AS ack_value
       FROM findings f LEFT JOIN baselines b ON b.finding_id = f.id LEFT JOIN acks a ON a.finding_id = f.id
       WHERE f.kind IN ('static', 'measured'${opts.unconfirmed ? ", 'inferential'" : ''}) ORDER BY f.id`,
    )
    .all() as unknown as Row[]
  return rows.map((r) => ({
    id: r.id,
    rule: r.rule,
    kind: r.kind,
    subject: r.subject,
    file: r.file,
    line: r.line,
    value: r.value,
    severity: r.severity,
    message: r.message,
    fix: r.fix ?? '',
    status: r.status,
    baseline: r.base,
    ack: r.ack_reason === null ? null : { reason: r.ack_reason, value: r.ack_value ?? 0 },
  }))
}

/** Hidden by an ack, until its value rises above the acked value. */
export const acked = (f: StoredFinding) => f.ack !== null && f.value <= f.ack.value

/** New since the baseline: not in it, or worse than it. */
export const isNew = (f: StoredFinding) => f.baseline === null || f.value > f.baseline

/** Open findings an agent should see: not acked, and (with `onlyNew`) new since the baseline. */
export function visible(findings: StoredFinding[], onlyNew: boolean): StoredFinding[] {
  return findings.filter((f) => f.status === 'open' && !acked(f) && (!onlyNew || isNew(f)))
}

/** Record every open finding at its current value as the baseline. */
export function writeBaseline(store: Store, now = Date.now()): number {
  let n = 0
  store.tx(() => {
    store.db.exec('DELETE FROM baselines')
    const ins = store.db.prepare('INSERT INTO baselines (finding_id, value, at) VALUES (?, ?, ?)')
    for (const f of storedFindings(store)) {
      if (f.status !== 'open') continue
      ins.run(f.id, f.value, now)
      n++
    }
  })
  return n
}

export class FindingError extends Error {}

/** Hide a finding at its current value, with the reason recorded. */
export function ack(store: Store, id: string, reason: string, now = Date.now()): StoredFinding {
  const f = storedFindings(store).find((x) => x.id === id)
  if (!f) throw new FindingError(`no finding ${id}; run bbyu finding scan first`)
  if (!reason.trim()) throw new FindingError('ack needs a reason')
  store.db.prepare('INSERT INTO acks (finding_id, reason, value, at) VALUES (?, ?, ?, ?) ON CONFLICT (finding_id) DO UPDATE SET reason = excluded.reason, value = excluded.value, at = excluded.at').run(id, reason.trim(), f.value, now)
  return { ...f, ack: { reason: reason.trim(), value: f.value } }
}

export function formatFindings(list: StoredFinding[]): string {
  if (!list.length) return 'no findings\n'
  return list.map((f) => `${f.id} ${f.severity.toUpperCase()} ${f.rule} ${f.file}:${f.line} ${f.message}${f.value > 1 ? ` [value ${f.value}]` : ''}`).join('\n') + '\n'
}
