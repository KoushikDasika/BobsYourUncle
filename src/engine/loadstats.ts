/**
 * Load against flakes (docs/FLAKINESS.md 14.2): did a test fail when the host
 * was busier? Per flaky test and per co-failure cluster, per metric: the AUC
 * of its failing observations' load against its passing ones', a seeded
 * bootstrap interval, a Holm correction over the metrics tested, the fail rate
 * by load tercile, and the threshold that best separates them.
 *
 * Everything here is an association. The verdict comes from foreign load (what
 * the run itself did not cause) and memory; a test that fails only when its
 * own run saturates the CPU is not associated with foreign load. Nothing here
 * runs a test.
 */
import type { LoadConfig } from '../core/config.js'
import { auc, holm, quantile, wilson } from '../core/stats.js'
import type { Store } from '../store/db.js'
import type { LoadSummary, Metric, Sample } from '../runners/sampler.js'

export type LoadKind = 'cpu' | 'gpu' | 'memory'
export type LoadVerdict = 'cpu-associated' | 'gpu-associated' | 'memory-associated' | 'not associated' | 'not measured'

/** A metric bbyu tests for association. `load_before` is the run's load average before it started. */
export interface LoadMetric {
  key: Metric | 'load_before'
  kind: LoadKind
  /** `foreign`: what the run itself did not cause. `total`: everything on the host. `limit`: the run's own cgroup against its own limit. */
  scope: 'foreign' | 'total' | 'limit'
  label: string
  /** Lower is busier (available memory): tested on the negated value. */
  invert?: boolean
  /** How to print a value. */
  unit: 'pct' | 'mb' | 'num'
}

export const LOAD_METRICS: readonly LoadMetric[] = [
  { key: 'cpu_foreign', kind: 'cpu', scope: 'foreign', label: 'foreign CPU busy', unit: 'pct' },
  { key: 'load_before', kind: 'cpu', scope: 'foreign', label: 'load average before the run', unit: 'num' },
  { key: 'gpu_util_foreign', kind: 'gpu', scope: 'foreign', label: 'foreign GPU utilisation', unit: 'pct' },
  { key: 'gpu_mem_foreign_mb', kind: 'gpu', scope: 'foreign', label: 'foreign GPU memory', unit: 'mb' },
  // Memory is host-wide: its pressure cannot be split into own and foreign.
  { key: 'psi_mem', kind: 'memory', scope: 'total', label: 'memory pressure (host)', unit: 'pct' },
  { key: 'mem_avail_mb', kind: 'memory', scope: 'total', label: 'available memory (host, lower is busier)', invert: true, unit: 'mb' },
  // The run's own cgroup (a container, or a host run's own scope): its CPU quota and its memory limit (docs/FLAKINESS.md 14.5).
  { key: 'throttled', kind: 'cpu', scope: 'limit', label: 'throttled share (CPU periods its quota throttled)', unit: 'pct' },
  { key: 'cg_mem_frac', kind: 'memory', scope: 'limit', label: 'memory in use over its limit', unit: 'pct' },
  { key: 'cpu_busy', kind: 'cpu', scope: 'total', label: 'total CPU busy', unit: 'pct' },
  { key: 'psi_cpu', kind: 'cpu', scope: 'total', label: 'CPU pressure (host)', unit: 'pct' },
  { key: 'gpu_util', kind: 'gpu', scope: 'total', label: 'total GPU utilisation', unit: 'pct' },
  { key: 'gpu_mem_mb', kind: 'gpu', scope: 'total', label: 'total GPU memory', unit: 'mb' },
]

/** Metrics a verdict may rest on: foreign load, the run's own limits, and memory, which is only measured host-wide. */
const decides = (m: LoadMetric) => m.scope === 'foreign' || m.scope === 'limit' || m.kind === 'memory'

/** What is tested: a flaky test, or a cluster as a whole. */
export interface LoadSubject {
  /** The test label, or the cluster's key. */
  key: string
  kind: 'test' | 'cluster'
  /** Member test labels (one for a test). */
  tests: string[]
  failRuns: readonly number[]
  passRuns: readonly number[]
}

/** How a test's load was read in one run. */
export type WindowSource = 'window' | 'coarse' | 'run'

export interface TercileRow {
  /** Upper bound of the bin, null for the top bin. */
  upTo: number | null
  fails: number
  n: number
  interval: { low: number; high: number }
}

export interface MetricResult {
  metric: LoadMetric['key']
  label: string
  kind: LoadKind
  scope: LoadMetric['scope']
  fail: number
  pass: number
  /** Null when too few observations had this metric. */
  auc: number | null
  low: number | null
  high: number | null
  /** Holm-corrected one-sided p over the metrics tested for this subject. */
  p: number | null
  associated: boolean
  /** The cut that best separates (Youden), printed only when associated: fails at or above it. */
  threshold: { at: number; failsAbove: number; passesAbove: number } | null
  terciles: TercileRow[]
}

export interface SubjectLoad {
  subject: string
  kind: 'test' | 'cluster'
  /** Null with too few observations: no verdict. */
  verdict: LoadVerdict | null
  /** The metric the verdict rests on. */
  metric: LoadMetric['key'] | null
  metrics: MetricResult[]
  /** Kinds with no value in any observation. */
  notMeasured: LoadKind[]
  /** Observations read per source: a per-test window, the nearest sample (coarse), or the run's summary. */
  sources: Record<WindowSource, number>
  /** Set when no metric reached min_obs: the most failing and passing observations any metric had. */
  tooFew: { fail: number; pass: number; needs: number } | null
  /** Associated with total load only, not foreign: the run's own load. */
  ownOnly: string[]
  confirm: string | null
}

export interface SuiteTercile {
  metric: LoadMetric['key']
  label: string
  unit: LoadMetric['unit']
  rows: TercileRow[]
}

export interface LoadReport {
  suite: string
  minObs: number
  minEffect: number
  subjects: SubjectLoad[]
  /** The suite's flaky run rate by load tercile, per metric measured in enough runs. */
  suite_terciles: SuiteTercile[]
}

export interface RunLoad {
  id: number
  startedAt: number
  sampleMs: number | null
  loadBefore: number | null
  summary: LoadSummary | null
  samples: Sample[]
}

/** The run data loadstats reads, cached per call. */
class Runs {
  private readonly cache = new Map<number, RunLoad | null>()
  private readonly starts = new Map<number, Map<string, { start: number | null; seconds: number }>>()

  constructor(private readonly store: Store) {}

  get(id: number): RunLoad | null {
    if (this.cache.has(id)) return this.cache.get(id)!
    const row = this.store.db.prepare('SELECT id, started_at, sample_ms, load_before, load_summary FROM runs WHERE id=?').get(id) as
      | { id: number; started_at: number; sample_ms: number | null; load_before: number | null; load_summary: string | null }
      | undefined
    const run = row
      ? {
          id,
          startedAt: Number(row.started_at),
          sampleMs: row.sample_ms === null ? null : Number(row.sample_ms),
          loadBefore: row.load_before,
          summary: row.load_summary ? (JSON.parse(row.load_summary) as LoadSummary) : null,
          samples: row.sample_ms === null ? [] : this.store.samples(id),
        }
      : null
    this.cache.set(id, run)
    return run
  }

  /** A test's first attempt in a run: when it started and how long it took. */
  start(runId: number, test: string): { start: number | null; seconds: number } | null {
    let m = this.starts.get(runId)
    if (!m) {
      m = new Map()
      const rows = this.store.db
        .prepare('SELECT t.file, t.name, t.project, r.start_ms, r.seconds FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id = ? ORDER BY r.attempt DESC')
        .all(runId) as { file: string; name: string; project: string; start_ms: number | null; seconds: number }[]
      // Descending attempts: the first attempt is written last and wins.
      for (const r of rows) m.set(`${r.file} › ${r.name}${r.project ? ` [${r.project}]` : ''}`, { start: r.start_ms === null ? null : Number(r.start_ms), seconds: Number(r.seconds) || 0 })
      this.starts.set(runId, m)
    }
    return m.get(test) ?? null
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

/**
 * A test's load in one run: the mean of the samples in its window, padded by a
 * period each side; the nearest sample for a test shorter than two periods
 * (coarse); the run's summary when the test has no start time. Null when the
 * metric was not measured, or no sample lies within three periods.
 */
export function windowValue(run: RunLoad, metric: Metric, at: { start: number | null; seconds: number } | null): { value: number | null; source: WindowSource } {
  const period = run.sampleMs ?? 0
  const fromSummary = (): { value: number | null; source: WindowSource } => ({ value: run.summary?.metrics[metric]?.mean ?? null, source: 'run' })
  if (!run.samples.length || !period || !at || at.start === null) return fromSummary()
  const begin = at.start - run.startedAt
  const durMs = at.seconds * 1000
  const valued = run.samples.filter((s) => s[metric] !== null)
  if (!valued.length) return { value: null, source: 'window' }
  if (durMs < 2 * period) {
    const mid = begin + durMs / 2
    const near = valued.reduce((a, b) => (Math.abs(b.offset_ms - mid) < Math.abs(a.offset_ms - mid) ? b : a))
    return { value: Math.abs(near.offset_ms - mid) <= 3 * period ? near[metric] : null, source: 'coarse' }
  }
  const inside = valued.filter((s) => s.offset_ms >= begin - period && s.offset_ms <= begin + durMs + period)
  if (!inside.length) return { value: null, source: 'window' }
  // A gap of more than three periods inside the window: the sampler stalled or died there.
  const edges = [begin - period, ...inside.map((s) => s.offset_ms), begin + durMs + period]
  for (let i = 1; i < edges.length; i++) if (edges[i]! - edges[i - 1]! > 3 * period) return { value: null, source: 'window' }
  return { value: mean(inside.map((s) => s[metric] as number)), source: 'window' }
}

/** One observation's value for a metric: per test (window), or per run (summary) for a cluster. */
function observe(runs: Runs, runId: number, m: LoadMetric, test: string | null): number | null {
  const run = runs.get(runId)
  if (!run) return null
  if (m.key === 'load_before') return run.loadBefore
  return test ? windowValue(run, m.key, runs.start(runId, test)).value : (run.summary?.metrics[m.key]?.mean ?? null)
}

/** How each of a test's observations reads its load; runs with no samples and no summary count nowhere. */
function countSources(runs: Runs, test: string, ids: readonly number[]): Record<WindowSource, number> {
  const out: Record<WindowSource, number> = { window: 0, coarse: 0, run: 0 }
  for (const id of ids) {
    const run = runs.get(id)
    if (!run || (!run.samples.length && !run.summary)) continue
    const at = runs.start(id, test)
    if (!run.samples.length || !run.sampleMs || !at || at.start === null) out.run++
    else out[at.seconds * 1000 < 2 * run.sampleMs ? 'coarse' : 'window']++
  }
  return out
}

/** Fail rate in each third of the observed load. */
export function terciles(fail: readonly number[], pass: readonly number[]): TercileRow[] {
  const all = [...fail, ...pass].sort((a, b) => a - b)
  if (all.length < 3) return []
  const cuts = [quantile(all, 1 / 3), quantile(all, 2 / 3)]
  const bin = (v: number) => (v <= cuts[0]! ? 0 : v <= cuts[1]! ? 1 : 2)
  const rows = [0, 1, 2].map((i) => ({ upTo: i < 2 ? cuts[i]! : null, fails: 0, n: 0 }))
  for (const v of fail) {
    rows[bin(v)]!.fails++
    rows[bin(v)]!.n++
  }
  for (const v of pass) rows[bin(v)]!.n++
  return rows.map((r) => ({ ...r, interval: wilson(r.fails, r.n) }))
}

/** The cut that maximises (failures caught) − (passes caught): Youden's J, failing at or above it. */
export function youden(fail: readonly number[], pass: readonly number[]): { at: number; failsAbove: number; passesAbove: number } {
  let best = { at: Math.min(...fail), failsAbove: fail.length, passesAbove: pass.filter((v) => v >= Math.min(...fail)).length, j: -Infinity }
  for (const c of [...new Set(fail)].sort((a, b) => a - b)) {
    const fa = fail.filter((v) => v >= c).length
    const pa = pass.filter((v) => v >= c).length
    const j = fa / fail.length - pa / pass.length
    if (j > best.j) best = { at: c, failsAbove: fa, passesAbove: pa, j }
  }
  return { at: best.at, failsAbove: best.failsAbove, passesAbove: best.passesAbove }
}

/** A stable seed per subject and metric, so a report is the same on every call. */
function seedOf(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

const VERDICT: Record<LoadKind, LoadVerdict> = { cpu: 'cpu-associated', gpu: 'gpu-associated', memory: 'memory-associated' }

/** The command that would confirm an association by provoking it. */
export function confirmCommand(suite: string, kind: LoadKind, subject: LoadSubject, files: ReadonlyMap<string, string>): string {
  const target = subject.tests
    .map((t) => {
      const file = files.get(t) ?? t.split(' › ')[0]!
      const name = t.slice(file.length + 3).replace(/ \[[^\]]*\]$/, '')
      return `'${(name ? `${file}:${name}` : file).replace(/'/g, `'\\''`)}'`
    })
    .join(' ')
  if (kind === 'cpu') return `bbyu flake hunt --suite ${suite} --tests ${target} (its stress, cpu-quota and one-core runs load the CPU)`
  return `a reduced-hardware sweep (${kind === 'gpu' ? 'a busy GPU' : 'a memory cap'}) of ${target}, which byu-2ef.32 adds`
}

interface Observed {
  m: LoadMetric
  fail: number[]
  pass: number[]
}

/** Each metric's failing and passing values for a subject: a test reads its own window, a cluster each run's summary. */
function observeAll(runs: Runs, subject: LoadSubject): Observed[] {
  return LOAD_METRICS.map((m) => {
    const value = (id: number) => {
      const v = observe(runs, id, m, subject.kind === 'test' ? subject.tests[0]! : null)
      return v === null ? null : m.invert ? -v : v
    }
    return { m, fail: subject.failRuns.map(value).filter((v): v is number => v !== null), pass: subject.passRuns.map(value).filter((v): v is number => v !== null) }
  })
}

const blank = (o: Observed): MetricResult => ({ metric: o.m.key, label: o.m.label, kind: o.m.kind, scope: o.m.scope, fail: o.fail.length, pass: o.pass.length, auc: null, low: null, high: null, p: null, associated: false, threshold: null, terciles: [] })

/** AUC, Holm-corrected p, association, threshold and terciles of the metrics with enough observations. */
function testMetrics(key: string, tested: Observed[], cfg: LoadConfig): MetricResult[] {
  const est = tested.map((t) => auc(t.fail, t.pass, { seed: seedOf(`${key}\u0000${t.m.key}`), resamples: 1000 }))
  const adjusted = holm(est.map((e) => e.p))
  return tested.map((t, i) => {
    const e = est[i]!
    const associated = adjusted[i]! < 0.05 && e.low > 0.5 + cfg.min_effect
    const sign = t.m.invert ? -1 : 1
    const thr = associated ? youden(t.fail, t.pass) : null
    return {
      ...blank(t),
      auc: round(e.auc),
      low: round(e.low),
      high: round(e.high),
      p: round(adjusted[i]!),
      associated,
      threshold: thr && { ...thr, at: round4(sign * thr.at) },
      terciles: terciles(t.fail, t.pass).map((r) => ({ ...r, upTo: r.upTo === null ? null : round4(sign * r.upTo) })),
    }
  })
}

/** The most failing and passing observations any one metric had, for "too few observations". */
function mostObserved(all: Observed[]): { fail: number; pass: number } {
  return all.reduce((most, o) => (Math.min(o.fail.length, o.pass.length) > Math.min(most.fail, most.pass) ? { fail: o.fail.length, pass: o.pass.length } : most), { fail: 0, pass: 0 })
}

/** Association statistics for one subject. */
export function subjectLoad(store: Store, suite: string, subject: LoadSubject, cfg: LoadConfig, files: ReadonlyMap<string, string> = new Map(), runs: Runs = new Runs(store)): SubjectLoad {
  const all = observeAll(runs, subject)
  const enough = (o: Observed) => o.fail.length >= cfg.min_obs && o.pass.length >= cfg.min_obs
  const results = testMetrics(subject.key, all.filter(enough), cfg)
  const measuredKinds = new Set(all.filter((o) => o.fail.length + o.pass.length).map((o) => o.m.kind))
  const byKey = new Map(LOAD_METRICS.map((m) => [m.key, m]))
  const deciding = results.filter((r) => r.associated && decides(byKey.get(r.metric)!)).sort((a, b) => b.low! - a.low! || (a.metric < b.metric ? -1 : 1))
  const best = deciding[0]
  const verdict: LoadVerdict | null = best ? VERDICT[best.kind] : results.length ? 'not associated' : measuredKinds.size ? null : 'not measured'
  return {
    subject: subject.key,
    kind: subject.kind,
    verdict,
    metric: best?.metric ?? null,
    metrics: [...results, ...all.filter((o) => !enough(o) && o.fail.length + o.pass.length > 0).map(blank)],
    notMeasured: (['cpu', 'gpu', 'memory'] as const).filter((k) => !measuredKinds.has(k)),
    sources: subject.kind === 'test' ? countSources(runs, subject.tests[0]!, [...subject.failRuns, ...subject.passRuns]) : { window: 0, coarse: 0, run: 0 },
    tooFew: verdict === null ? { ...mostObserved(all), needs: cfg.min_obs } : null,
    ownOnly: results.filter((r) => r.associated && !decides(byKey.get(r.metric)!)).map((r) => r.label),
    confirm: best ? confirmCommand(suite, best.kind, subject, files) : null,
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000
const round4 = (x: number) => Math.round(x * 10_000) / 10_000

/** The suite's flaky run rate by load tercile, per run-level metric measured in at least three runs. */
export function suiteTerciles(store: Store, runIds: readonly number[], flakyRuns: ReadonlySet<number>): SuiteTercile[] {
  const runs = new Runs(store)
  const out: SuiteTercile[] = []
  for (const m of LOAD_METRICS.filter((x) => x.scope === 'foreign' || x.key === 'psi_cpu')) {
    const fail: number[] = []
    const pass: number[] = []
    for (const id of runIds) {
      const v = observe(runs, id, m, null)
      if (v !== null) (flakyRuns.has(id) ? fail : pass).push(v)
    }
    const rows = terciles(fail, pass)
    if (rows.length) out.push({ metric: m.key, label: m.label, unit: m.unit, rows })
  }
  return out
}

/** Load statistics for every subject of a suite. */
export function analyzeLoad(store: Store, suite: string, subjects: readonly LoadSubject[], runIds: readonly number[], cfg: LoadConfig, files: ReadonlyMap<string, string> = new Map()): LoadReport {
  const runs = new Runs(store)
  const flaky = new Set(subjects.filter((s) => s.kind === 'test').flatMap((s) => s.failRuns))
  return {
    suite,
    minObs: cfg.min_obs,
    minEffect: cfg.min_effect,
    subjects: subjects.map((s) => subjectLoad(store, suite, s, cfg, files, runs)),
    suite_terciles: suiteTerciles(store, runIds, flaky),
  }
}

const UNIT: Record<LoadMetric['unit'], (x: number) => string> = {
  pct: (x) => `${Math.round(x * 100)}%`,
  mb: (x) => `${Math.round(x)} MB`,
  num: (x) => (Math.round(x * 100) / 100).toString(),
}
const pct = (x: number) => `${Math.round(x * 100)}%`
const unitOf = (key: LoadMetric['key']) => UNIT[LOAD_METRICS.find((m) => m.key === key)!.unit]

/** `≤ 20%: 0/5 (0% [0–43%])` per tercile. */
export function tercileLine(rows: readonly TercileRow[], fmt: (x: number) => string): string {
  return rows.map((r, i) => `${r.upTo === null ? `> ${fmt(rows[i - 1]!.upTo!)}` : `≤ ${fmt(r.upTo)}`}: ${r.fails}/${r.n} (${pct(r.n ? r.fails / r.n : 0)} [${pct(r.interval.low)}–${pct(r.interval.high)}])`).join(' · ')
}

/** The association line of one metric: always the word "association". */
export function associationText(r: MetricResult, fmt: (x: number) => string): string {
  const at = r.threshold ? `; fails mostly at ${r.metric === 'mem_avail_mb' ? '≤' : '≥'} ${fmt(r.threshold.at)} (${r.threshold.failsAbove} of ${r.fail} failures, ${r.threshold.passesAbove} of ${r.pass} passes)` : ''
  return `${r.label}: AUC ${r.auc!.toFixed(2)} [${r.low!.toFixed(2)}–${r.high!.toFixed(2)}], Holm p ${r.p! < 0.001 ? '< 0.001' : r.p!.toFixed(3)} over ${r.fail} failing and ${r.pass} passing observations: an association, not a proven cause${at}`
}

/** One subject's lines in `bbyu flake list --load`. */
function subjectLines(s: SubjectLoad): string[] {
  const L = [`  ${s.kind === 'cluster' ? 'cluster ' : ''}${s.subject}: ${s.verdict ?? 'no verdict'}`]
  if (s.tooFew) L.push(`    too few observations: has ${s.tooFew.fail} failing and ${s.tooFew.pass} passing with samples, needs ${s.tooFew.needs} of each`)
  for (const m of s.metrics.filter((x) => x.associated)) L.push(`    ${associationText(m, unitOf(m.metric))}`, `      by tercile: ${tercileLine(m.terciles, unitOf(m.metric))}`)
  if (s.ownOnly.length) L.push(`    associated with ${s.ownOnly.join(', ')} only: load the run makes itself, not foreign load, so no verdict rests on it`)
  if (s.confirm) L.push(`    confirm the association: ${s.confirm}`)
  const src = sourcesLine(s)
  if (src) L.push(`    ${src}`)
  for (const k of s.notMeasured) L.push(`    ${k === 'cpu' ? 'CPU' : k === 'gpu' ? 'GPU' : 'memory'}: not measured`)
  return L
}

/** How a test's observations read their load, when not all from its own window. */
function sourcesLine(s: SubjectLoad): string | null {
  if (s.kind !== 'test') return null
  const { window, coarse, run } = s.sources
  if (run) return `${run} observation(s) had no test start time and used the run's mean load${window + coarse ? `; ${window} used the test's window, ${coarse} the nearest sample (coarse: shorter than two periods)` : ''}`
  return coarse ? `${coarse} observation(s) coarse (the test is shorter than two sample periods: the nearest sample)` : null
}

export function formatLoad(r: LoadReport): string {
  const L = [`${r.suite}: load against flakes (associations, not proven causes; a verdict needs ${r.minObs} failing and ${r.minObs} passing observations with samples, and an AUC whose interval clears ${(0.5 + r.minEffect).toFixed(2)} after a Holm correction)`]
  for (const t of r.suite_terciles) L.push(`  suite flaky run rate by ${t.label}: ${tercileLine(t.rows, UNIT[t.unit])}`)
  if (!r.subjects.length) L.push('  no flaky test to test against load')
  for (const s of r.subjects) L.push('', ...subjectLines(s))
  return L.join('\n') + '\n'
}
