import { historyFile, readHistory, type ExperimentEvent, type HistoryEvent, type RunEvent } from '../core/history.js'
import { span } from '../core/progress.js'
import { median } from '../core/stats.js'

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
  /** Runs left out of the figures as partial: fewer than half the tests of the suite's largest run (one shard's report, a filtered run). */
  partial: number
  /** From the first run to the latest, where both hold the figure; null with fewer than two runs. */
  change: { days: number; wall: number | null; testSeconds: number; tests: number } | null
  /** Experiments that ended same-quality-faster, oldest first. */
  cuts: ExperimentEvent[]
  /** Seconds a run the proven cuts take off together, if every one of them landed. */
  cutSeconds: number
  /** Every other finished experiment, by verdict. */
  otherVerdicts: Record<string, number>
  /** Time saved against the first week of runs; null until whole runs fall in two different weeks. */
  impact: Impact | null
}

export interface WeekImpact {
  /** The week's Monday, or the day, as a local date. */
  week: string
  runs: number
  /** The median run of the week, in seconds. */
  median: number
  /** Seconds a run takes less than in the first week; below 0 when it takes more. */
  perRun: number
  /** `perRun` over the week's runs. */
  saved: number
}

export interface Impact {
  /** Wall time where the runs were timed; the tests' own time for reports that were read in. */
  metric: 'wall time' | 'test time'
  /** Weeks, once the runs span two; days until then. */
  period: 'week' | 'day'
  /** The first period's median: what every later one is compared with. */
  baseline: number
  weeks: WeekImpact[]
  /** The latest week against the first. */
  perRunNow: number
  percent: number
  /** Over every recorded run after the first week. */
  saved: number
  runs: number
  /** What `perRunNow` is worth at a given number of runs a day (`--runs-per-day`). */
  projected: { runsPerDay: number; perDay: number; perWeek: number } | null
}

export interface HistoryReport {
  file: string | null
  suites: SuiteHistory[]
}

/** The Monday of the week a time falls in, as a local date. */
function weekOf(at: number): string {
  const d = new Date(at)
  return day(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime())
}

/**
 * Weekly medians against the first week's. A median per week, because one run
 * on a busy machine says little; the first week as the baseline, because it is
 * what the suite cost when bbyu first saw it.
 */
export function impactOf(runs: readonly RunEvent[], runsPerDay?: number): Impact | null {
  const pick = (metric: Impact['metric'], period: Impact['period']) => {
    const of = period === 'week' ? weekOf : day
    const weeks = new Map<string, number[]>()
    for (const r of runs) {
      const x = metric === 'wall time' ? r.wall : r.testSeconds
      if (x !== null) weeks.set(of(r.at), [...(weeks.get(of(r.at)) ?? []), x])
    }
    return { metric, period, weeks: [...weeks].sort(([a], [b]) => (a < b ? -1 : 1)) }
  }
  // Wall time before the tests' own time, weeks before days: the first that has two periods to compare.
  const tries = [pick('wall time', 'week'), pick('test time', 'week'), pick('wall time', 'day'), pick('test time', 'day')]
  const found = tries.find((t) => t.weeks.length >= 2)
  if (!found) return null
  const { metric, period, weeks } = found
  const baseline = median(weeks[0]![1])
  const rows = weeks.map(([week, xs], i) => {
    const perRun = i === 0 ? 0 : baseline - median(xs)
    return { week, runs: xs.length, median: median(xs), perRun, saved: perRun * xs.length }
  })
  const perRunNow = rows.at(-1)!.perRun
  return {
    metric,
    period,
    baseline,
    weeks: rows,
    perRunNow,
    percent: baseline > 0 ? (perRunNow / baseline) * 100 : 0,
    saved: rows.reduce((s, w) => s + w.saved, 0),
    runs: rows.slice(1).reduce((n, w) => n + w.runs, 0),
    projected: runsPerDay ? { runsPerDay, perDay: perRunNow * runsPerDay, perWeek: perRunNow * runsPerDay * 7 } : null,
  }
}

const saved = (e: ExperimentEvent) => (e.wallA !== null && e.wallB !== null ? e.wallA - e.wallB : 0)

function suiteHistory(repo: string, suite: string, events: HistoryEvent[], runsPerDay?: number): SuiteHistory {
  // A run of a tree with uncommitted changes is a try, not the suite as it stands.
  const runs = events.filter((e): e is RunEvent => e.kind === 'run' && !e.dirty && (e.status === 'passed' || e.status === 'failed' || e.status === 'ingested'))
  const experiments = events.filter((e): e is ExperimentEvent => e.kind === 'experiment')
  const cuts = experiments.filter((e) => e.verdict === 'same-quality-faster')
  const otherVerdicts: Record<string, number> = {}
  for (const e of experiments) if (e.verdict !== 'same-quality-faster') otherVerdicts[e.verdict] = (otherVerdicts[e.verdict] ?? 0) + 1
  // A report of one shard, or a filtered run, is not what the suite costs: comparing it with a whole run says nothing.
  const most = Math.max(0, ...runs.map((r) => r.tests))
  const whole = runs.filter((r) => r.tests * 2 >= most)
  const first = whole[0]
  const last = whole.at(-1)
  const change =
    first && last && first !== last
      ? { days: Math.round((last.at - first.at) / 86_400_000), wall: first.wall !== null && last.wall !== null ? last.wall - first.wall : null, testSeconds: last.testSeconds - first.testSeconds, tests: last.tests - first.tests }
      : null
  return { repo, suite, runs: whole, partial: runs.length - whole.length, change, cuts, cutSeconds: cuts.reduce((s, e) => s + saved(e), 0), otherVerdicts, impact: impactOf(whole, runsPerDay) }
}

/** The history of one repository's suites, or of every repository's. */
export function buildHistory(o: { repo: string | null; suite?: string; file?: string | null; runsPerDay?: number }): HistoryReport {
  const file = o.file === undefined ? historyFile() : o.file
  const groups = new Map<string, HistoryEvent[]>()
  for (const e of readHistory(file)) {
    if ((o.repo !== null && e.repo !== o.repo) || (o.suite && e.suite !== o.suite)) continue
    const key = `${e.repo}\0${e.suite}`
    groups.set(key, [...(groups.get(key) ?? []), e])
  }
  const suites = [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, events]) => suiteHistory(key.split('\0')[0]!, key.split('\0')[1]!, events, o.runsPerDay))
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
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : 'no commit')

/** A row per run; with many, the first, the latest, and those where the test count changed by a tenth or more. */
function shownRuns(runs: RunEvent[], max: number): RunEvent[] {
  if (runs.length <= max) return runs
  const steps = runs.filter((r, i) => i > 0 && i < runs.length - 1 && Math.abs(r.tests - runs[i - 1]!.tests) >= Math.max(1, runs[i - 1]!.tests * 0.1))
  return [runs[0]!, ...steps.slice(-(max - 2)), runs.at(-1)!]
}

/** `4.2 s less a run`, or more when the suite got slower. */
const perRun = (x: number) => `${span(Math.abs(x))} ${x < 0 ? 'more' : 'less'} a run`
const total = (x: number) => `${span(Math.abs(x))} ${x < 0 ? 'more spent' : 'saved'}`

function impactLines(s: SuiteHistory, max: number): string[] {
  const i = s.impact
  if (!i) return s.runs.length ? ['  impact: not yet: it needs whole runs on two different days (the first is what later ones are compared with)'] : []
  const L = [`  impact (${i.metric} of a run, by ${i.period}, against the first ${i.period})`]
  const shown = i.weeks.length <= max ? i.weeks : [i.weeks[0]!, ...i.weeks.slice(-(max - 1))]
  for (const w of shown) {
    const base = `    ${i.period === 'week' ? 'week of ' : ''}${w.week}  ${String(w.runs).padStart(4)} run${w.runs === 1 ? ' ' : 's'}  median ${secs(w.median).padStart(9)}`
    L.push(w === i.weeks[0] ? base : `${base}  ${perRun(w.perRun).padStart(18)}  ${total(w.saved)}`)
  }
  L.push(`    now ${perRun(i.perRunNow)} than the first ${i.period} (${Math.abs(i.percent).toFixed(0)}%); ${total(i.saved)} over the ${i.runs} run${i.runs === 1 ? '' : 's'} recorded since`)
  const p = i.projected
  if (p) L.push(`    at ${p.runsPerDay} runs a day: ${total(p.perDay)} a day, ${span(Math.abs(p.perWeek))} a week`)
  else L.push('    bbyu counts the runs it recorded; --runs-per-day N says what that is at your CI\'s rate')
  return L
}

function suiteLines(s: SuiteHistory, withRepo: boolean, max: number): string[] {
  const L = [`${withRepo ? `${s.repo}, ` : ''}${s.suite}`]
  if (!s.runs.length) L.push('  runs: none recorded yet (bbyu suite run, or bbyu suite ingest for a CI report)')
  else {
    const shown = shownRuns(s.runs, max)
    L.push(`  runs of the whole suite: ${s.runs.length}${shown.length < s.runs.length ? `, ${shown.length} shown` : ''}${s.partial ? ` (${s.partial} left out as partial: fewer than half the tests of the largest run)` : ''}`)
    for (const r of shown) L.push(`    ${day(r.at)}  ${short(r.commit)}  ${String(r.tests).padStart(5)} tests  ${secs(r.wall).padStart(9)} wall  ${secs(r.testSeconds).padStart(9)} of tests`)
    // One first and one last run say little about time (the weekly medians below say it): they do say what the tests are.
    const c = s.change
    if (c) L.push(`    ${c.days === 0 ? 'within a day' : `over ${c.days} day${c.days === 1 ? '' : 's'}`}: ${c.wall === null || s.impact ? '' : `wall ${signed(c.wall, ' s')}, `}test time ${signed(c.testSeconds, ' s')}, ${signed(c.tests, ' tests')}`)
  }
  if (s.cuts.length) {
    L.push(`  cuts bbyu ab proved (same quality): ${s.cuts.length}`)
    for (const e of s.cuts) {
      const range = e.low !== null && e.high !== null ? ` (${e.low.toFixed(2)} to ${e.high.toFixed(2)})` : ''
      L.push(`    ${day(e.at)}  ${short(e.commitA)}  ${e.speedup?.toFixed(2) ?? '?'}×${range}  ${secs(e.wallA)} → ${secs(e.wallB)}  ${span(saved(e))} off a run${e.removed ? `, ${e.removed} tests removed` : ''}`)
    }
    L.push(`    together: ${span(s.cutSeconds)} off a run, if each of them landed`)
  } else L.push('  cuts bbyu ab proved: none yet')
  L.push(...impactLines(s, max))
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
