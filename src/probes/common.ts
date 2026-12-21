/**
 * What the runtime probes (PLAN 6.2) share: test outcomes by label, the probe
 * record, and measured findings with a lifecycle.
 */
import type { SuiteConfig } from '../core/config.js'
import { findingId } from '../core/findings.js'
import type { TestStatus } from '../core/model.js'
import { IDIOMS, type Need } from '../rules/idioms.js'
import type { Category, Lang, Severity } from '../rules/types.js'
import type { Store } from '../store/db.js'

export class ProbeError extends Error {
  override name = 'ProbeError'
}

export type ProbeKind = 'hermetic' | 'order' | 'pollution' | 'display' | 'memo' | 'flake' | 'flake-verify' | 'hardware'

export interface ProbeRule {
  id: string
  category: Category
  severity: Severity
  rationale: string
  /** The PLAN 13.7 need its fix answers; none when the cause is not known yet. */
  need?: Need
}

/** The measured rules the probes report. */
export const PROBE_RULES: readonly ProbeRule[] = [
  { id: 'non-hermetic', category: 'isolation', severity: 'medium', need: 'fake', rationale: 'A test that needs the network or writes outside its sandbox fails on a machine that differs from the one it was written on.' },
  { id: 'order-dependent', category: 'isolation', severity: 'medium', need: 'restore', rationale: "A test whose result depends on the tests before it is another test's flake." },
  { id: 'polluter', category: 'isolation', severity: 'medium', need: 'restore', rationale: 'State a test leaves behind changes what the tests after it see.' },
  { id: 'flaky', category: 'determinism', severity: 'medium', rationale: 'A test that both passed and failed on the same code is a bug with a missing reproduction: it costs reruns and teaches people to ignore red.' },
  { id: 'flaky-cluster', category: 'determinism', severity: 'medium', rationale: 'Flaky tests that fail in the same runs or with the same failure usually share one cause; fix the cause once, not each test.' },
  { id: 'load-sensitive', category: 'determinism', severity: 'low', rationale: 'A flaky test that fails mostly when other work loads the host is an association, not a proven cause: provoke it under load to name the cause before changing the test.' },
]
export const PROBE_META = new Map(PROBE_RULES.map((r) => [r.id, r]))

/** The language a suite's tests are written in, for the idiom a fix names; null for a generic command. */
export function suiteLang(suite: SuiteConfig): Lang | null {
  return suite.runner === 'exunit' ? 'elixir' : suite.runner === 'gdunit4' ? 'gdscript' : suite.runner === 'playwright' ? 'javascript' : null
}

/** A fix sentence in the suite's idiom (PLAN 13.7), or a stack-neutral one for a generic command. */
export function probeFix(suite: SuiteConfig, need: Need, neutral: string): string {
  const lang = suiteLang(suite)
  return lang ? `${IDIOMS[need][lang].form} (${IDIOMS[need][lang].docs})` : neutral
}

export interface Outcome {
  id: number
  label: string
  file: string
  status: TestStatus
  message: string | null
  /** Seconds of its final attempt. */
  seconds?: number
}

/** `file › name [project]`, as every report prints a test. */
export const label = (t: { file: string; name: string; project: string }) => `${t.file} › ${t.name}${t.project ? ` [${t.project}]` : ''}`

/** Each test's final status in a run, by label. */
export function outcomes(store: Store, runId: number): Map<string, Outcome> {
  const rows = store.db
    .prepare('SELECT r.test_id, r.status, r.message, r.seconds, t.file, t.name, t.project FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id=? ORDER BY r.rowid')
    .all(runId) as { test_id: number; status: TestStatus; message: string | null; seconds: number; file: string; name: string; project: string }[]
  const out = new Map<string, Outcome>()
  for (const r of rows) out.set(label(r), { id: Number(r.test_id), label: label(r), file: r.file, status: r.status, message: r.message, seconds: Number(r.seconds) || 0 })
  return out
}

export const failedStatus = (s: TestStatus | undefined) => s === 'failed' || s === 'error'

/** Test files in the order they first appear in a run's results. */
export function filesOf(o: Map<string, Outcome>): string[] {
  return [...new Set([...o.values()].map((x) => x.file))]
}

export interface MeasuredFinding {
  rule: string
  /** What the finding is about, unique within the rule: the test, or the test and resource. */
  subject: string
  file: string
  message: string
  fix: string
  /** Defaults to the probe rule's severity. */
  severity?: Severity
  /** The measured quantity (a flip rate, say); 1 when the finding is only present or absent. */
  value?: number
}

/**
 * Store a probe's findings as `measured` findings. Every finding of `rules` for
 * this suite that the probe did not find again is closed as fixed, so call this
 * only after a probe that measured the whole suite.
 */
export function recordMeasured(store: Store, suite: string, rules: string[], found: MeasuredFinding[], now = Date.now()): { id: string; finding: MeasuredFinding }[] {
  let out: { id: string; finding: MeasuredFinding }[] = []
  store.tx(() => {
    out = upsertMeasured(store, suite, found, now)
    const seen = new Set(out.map((x) => x.id))
    const open = store.db.prepare(`SELECT id FROM findings WHERE kind='measured' AND status='open' AND subject LIKE ? AND rule IN (${rules.map(() => '?').join(',')})`).all(`${suite}:%`, ...rules) as { id: string }[]
    const close = store.db.prepare("UPDATE findings SET status='fixed', last_seen=? WHERE id=?")
    for (const { id } of open) if (!seen.has(id)) close.run(now, id)
  })
  return out
}

/** Store measured findings without closing any: for a probe that measured only some tests. */
export function upsertMeasured(store: Store, suite: string, found: MeasuredFinding[], now = Date.now()): { id: string; finding: MeasuredFinding }[] {
  const out = found.map((f) => ({ id: findingId(f.rule, `${suite}:${f.subject}`), finding: f }))
  const upsert = store.db.prepare(`
    INSERT INTO findings (id, rule, kind, subject, file, line, value, severity, message, fix, status, confirmed, first_seen, last_seen)
    VALUES (?, ?, 'measured', ?, ?, 1, ?, ?, ?, ?, 'open', 1, ?, ?)
    ON CONFLICT (id) DO UPDATE SET value = excluded.value, severity = excluded.severity, message = excluded.message, fix = excluded.fix, status = 'open', last_seen = excluded.last_seen`)
  for (const { id, finding: f } of out) upsert.run(id, f.rule, `${suite}:${f.subject}`, f.file, f.value ?? 1, f.severity ?? PROBE_META.get(f.rule)?.severity ?? 'medium', f.message, f.fix, now, now)
  return out
}

/** Keep a probe's full result, for `bbyu suite advise` and the pilot report. */
export function saveProbe(store: Store, kind: ProbeKind, suite: string, record: unknown, now = Date.now()): number {
  return Number(store.db.prepare('INSERT INTO probes (kind, suite, at, record) VALUES (?,?,?,?)').run(kind, suite, now, JSON.stringify(record)).lastInsertRowid)
}
