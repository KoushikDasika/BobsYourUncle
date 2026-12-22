import { historyFile, readHistory, type ExperimentEvent, type HistoryEvent, type RunEvent } from '../core/history.js'
import { span } from '../core/progress.js'

/**
 * `bbyu suite history`: a suite's time over time from its whole runs, and the
 * cuts `bbyu ab` proved. The two are told apart on purpose: an experiment
 * says what a change would save, a later run says what the suite costs now.
 */

export interface SuiteHistory {
  repo: string
  suite: string
  /** Whole runs, oldest first. */
  runs: RunEvent[]
  /** From the first run to the latest, where both hold the figure; null with fewer than two runs. */
  change: { days: number; wall: number | null; testSeconds: number; tests: number } | null
  /** Experiments that ended same-quality-faster, oldest first. */
  cuts: ExperimentEvent[]
  /** Seconds a run the proven cuts take off together, if every one of them landed. */
  cutSeconds: number
  /** Every other finished experiment, by verdict. */
  otherVerdicts: Record<string, number>
}

export interface HistoryReport {
  file: string | null
  suites: SuiteHistory[]
}

const saved = (e: ExperimentEvent) => (e.wallA !== null && e.wallB !== null ? e.wallA - e.wallB : 0)

function suiteHistory(repo: string, suite: string, events: HistoryEvent[]): SuiteHistory {
  // A run of a tree with uncommitted changes is a try, not the suite as it stands.
  const runs = events.filter((e): e is RunEvent => e.kind === 'run' && !e.dirty && (e.status === 'passed' || e.status === 'failed' || e.status === 'ingested'))
  const experiments = events.filter((e): e is ExperimentEvent => e.kind === 'experiment')
  const cuts = experiments.filter((e) => e.verdict === 'same-quality-faster')
  const otherVerdicts: Record<string, number> = {}
  for (const e of experiments) if (e.verdict !== 'same-quality-faster') otherVerdicts[e.verdict] = (otherVerdicts[e.verdict] ?? 0) + 1
  const first = runs[0]
  const last = runs.at(-1)
  const change =
    first && last && first !== last
      ? { days: Math.round((last.at - first.at) / 86_400_000), wall: first.wall !== null && last.wall !== null ? last.wall - first.wall : null, testSeconds: last.testSeconds - first.testSeconds, tests: last.tests - first.tests }
      : null
  return { repo, suite, runs, change, cuts, cutSeconds: cuts.reduce((s, e) => s + saved(e), 0), otherVerdicts }
}

/** The history of one repository's suites, or of every repository's. */
export function buildHistory(o: { repo: string | null; suite?: string; file?: string | null }): HistoryReport {
  const file = o.file === undefined ? historyFile() : o.file
  const groups = new Map<string, HistoryEvent[]>()
  for (const e of readHistory(file)) {
    if ((o.repo !== null && e.repo !== o.repo) || (o.suite && e.suite !== o.suite)) continue
    const key = `${e.repo}\0${e.suite}`
    groups.set(key, [...(groups.get(key) ?? []), e])
  }
  const suites = [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, events]) => suiteHistory(key.split('\0')[0]!, key.split('\0')[1]!, events))
  return { file, suites }
}

/** The local date, as the person reading saw it. */
function day(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const secs = (s: number | null) => (s === null ? 'not timed' : `${s.toFixed(1)} s`)
/** A change with its sign; one that rounds to nothing has none. */
function signed(n: number, unit: string): string {
  const text = Math.abs(n).toFixed(unit === ' s' ? 1 : 0)
  return `${Number(text) === 0 ? '' : n > 0 ? '+' : '−'}${text}${unit}`
}
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : 'working tree')

/** A row per run; with many, the first, the latest, and those where the test count changed by a tenth or more. */
function shownRuns(runs: RunEvent[], max: number): RunEvent[] {
  if (runs.length <= max) return runs
  const steps = runs.filter((r, i) => i > 0 && i < runs.length - 1 && Math.abs(r.tests - runs[i - 1]!.tests) >= Math.max(1, runs[i - 1]!.tests * 0.1))
  return [runs[0]!, ...steps.slice(-(max - 2)), runs.at(-1)!]
}

function suiteLines(s: SuiteHistory, withRepo: boolean, max: number): string[] {
  const L = [`${withRepo ? `${s.repo}, ` : ''}${s.suite}`]
  if (!s.runs.length) L.push('  runs: none recorded yet (bbyu suite run, or bbyu suite ingest for a CI report)')
  else {
    const shown = shownRuns(s.runs, max)
    L.push(`  runs of the whole suite: ${s.runs.length}${shown.length < s.runs.length ? `, ${shown.length} shown` : ''}`)
    for (const r of shown) L.push(`    ${day(r.at)}  ${short(r.commit)}  ${String(r.tests).padStart(5)} tests  ${secs(r.wall).padStart(9)} wall  ${secs(r.testSeconds).padStart(9)} of tests`)
    const c = s.change
    if (c) L.push(`    ${c.days === 0 ? 'within a day' : `over ${c.days} day${c.days === 1 ? '' : 's'}`}: ${c.wall === null ? '' : `wall ${signed(c.wall, ' s')}, `}test time ${signed(c.testSeconds, ' s')}, ${signed(c.tests, ' tests')}`)
  }
  if (s.cuts.length) {
    L.push(`  cuts bbyu ab proved (same quality): ${s.cuts.length}`)
    for (const e of s.cuts) {
      const range = e.low !== null && e.high !== null ? ` (${e.low.toFixed(2)} to ${e.high.toFixed(2)})` : ''
      L.push(`    ${day(e.at)}  ${short(e.commitA)}  ${e.speedup?.toFixed(2) ?? '?'}×${range}  ${secs(e.wallA)} → ${secs(e.wallB)}  ${span(saved(e))} off a run${e.removed ? `, ${e.removed} tests removed` : ''}`)
    }
    L.push(`    together: ${span(s.cutSeconds)} off a run, if each of them landed`)
  } else L.push('  cuts bbyu ab proved: none yet')
  const others = Object.entries(s.otherVerdicts).sort()
  if (others.length) L.push(`  other experiments: ${others.map(([v, n]) => `${n} ${v}`).join(', ')}`)
  return L
}

export function formatHistory(r: HistoryReport, o: { all: boolean; max?: number }): string {
  if (!r.file) return 'bbyu keeps no history: BBYU_HISTORY is off\n'
  const L = [`bbyu history (kept in ${r.file}; nothing in it is sent anywhere)`]
  if (!r.suites.length) L.push(`  nothing recorded yet${o.all ? '' : ' for this repository'}: bbyu suite run and bbyu ab add to it`)
  for (const s of r.suites) L.push('', ...suiteLines(s, o.all, o.max ?? 8))
  return L.join('\n') + '\n'
}
