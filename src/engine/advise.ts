/**
 * `bbyu suite advise` (PLAN 13): map the ledger's hot spots and the open findings to
 * the strategy that fits, and print the A/B experiment that would prove it.
 * Detectors read only stored measurements and findings; no model is asked.
 * Advice is a hypothesis: it names the seconds at stake (the time in the
 * affected tests), never a saving, and never proposes removing a test.
 */
import type { AdviseConfig, BbyuConfig } from '../core/config.js'
import { findingId } from '../core/findings.js'
import { matchGlob } from '../core/glob.js'
import type { RunnerKind } from '../core/model.js'
import { median } from '../core/stats.js'
import { CLASS_AXES, CLASS_NAMES, instruction, strategy, strategyIdiom, type ProofAxis, type RiskClass } from '../core/strategies.js'
import { languageOf } from '../lang/source.js'
import type { Lang } from '../rules/types.js'
import { latestMatrix } from '../mutate/matrix.js'
import type { Store } from '../store/db.js'
import { analyzeFlakes, openHunts, verifiedAt } from './flakes.js'
import { suiteTestChanges } from './code.js'
import { buildLedger, loadLedgerTests, titleGroupMembers, type LedgerReport, type LedgerTest } from './ledger.js'
import { countCases } from './replay.js'

export interface AdviceTest {
  file: string
  case: string
  project: string
  seconds: number
}

export interface Advice {
  strategy: string
  class: RiskClass
  title: string
  suite: string
  /** The stack the instruction is written for; null when the suite's files name none. */
  lang: Lang | null
  tests: AdviceTest[]
  /** Time in the affected tests (or, for shard-by-time, wall time over plan); null when bbyu has not measured it. */
  secondsAtStake: number | null
  /** secondsAtStake over the suite's measured time. */
  share: number | null
  evidence: string
  instruction: string
  /** The native construct the instruction names for the suite's runner. */
  construct: string | null
  /** The axes `bbyu ab` must measure: the risk class's (PLAN 13.1) plus those bbyu ab always requires. */
  axes: ProofAxis[]
  notMeasurable: { axis: ProofAxis; reason: string }[]
  command: string
  /** A proposal for a person; an agent does not act on it. */
  forPerson: boolean
  /** fix-flake: the command that reproduces the failure (or hunts for it when no hunt has named a class). */
  repro?: string
}

/** One test of a flake group, with what the latest hunt said about it. */
export interface AdviseFlakeTest {
  test: string
  file: string
  /** The `flaky` finding id: `bbyu flake repro` and `verify` take it. */
  finding: string
  secondsLost: number
  /** The hunt's class and fix, when a hunt named one. */
  class: string | null
  fix: string | null
  /** An open `load-sensitive` finding: its failures go with host load. */
  loadSensitive?: boolean
}

/** A flake cluster (tests failing in the same runs) or fingerprint group from the flake record. */
export interface AdviseFlake {
  kind: 'cluster' | 'fingerprint'
  fingerprint: string | null
  runs: number
  secondsLost: number
  tests: AdviseFlakeTest[]
}

export interface AdviseReport {
  suite: string
  runs: number[]
  tests: number
  seconds: number
  items: Advice[]
}

export interface AdviseFinding {
  rule: string
  /** Relative to the suite's directory. */
  file: string
  line: number | null
  message: string
}

export interface AdviseInput {
  suite: string
  runner: RunnerKind | null
  tests: LedgerTest[]
  ledger: LedgerReport
  layers: Record<string, string>
  budgets: BbyuConfig['budgets']
  advise: AdviseConfig
  /** Open, confirmed findings in the suite's directory. */
  findings: AdviseFinding[]
  /** Variants with a recorded run ('' for none). */
  variants: string[]
  headlessVariant: string
  /** The latest run's wall time against its summed test time, when the run was timed. */
  wall: { run: number; seconds: number; summed: number; workers: number } | null
  /** Whether bbyu can measure K (a frozen mutant set exists) and R (replay cases are recorded). */
  measurable: { K: boolean; R: boolean }
  /** Tests that add nothing to the greedy kill cover; null when no kill matrix exists. */
  deadWeight: { file: string; case: string; project: string; seconds: number }[] | null
  /** The sampled mutant set behind deadWeight. */
  matrix: { setId: number; mutants: number } | null
  /** Flake groups with their seconds lost; tests verified fixed are left out. */
  flakes?: AdviseFlake[]
}

const RUNNER_LANG: Partial<Record<RunnerKind, Lang>> = { exunit: 'elixir', gdunit4: 'gdscript', playwright: 'javascript' }

/** The suite's stack: from its runner, else the language most of its test files are in. */
export function suiteLang(runner: RunnerKind | null, files: string[]): Lang | null {
  const fromRunner = runner ? RUNNER_LANG[runner] : undefined
  if (fromRunner) return fromRunner
  const counts = new Map<Lang, number>()
  for (const f of files) {
    const l = languageOf(f)?.lang
    if (l) counts.set(l, (counts.get(l) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null
}

const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d
const sum = (ts: { seconds: number }[]) => round(ts.reduce((s, t) => s + t.seconds, 0))
const quote = (s: string) => (/^[\w./@:-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)
const asTest = (t: LedgerTest): AdviceTest => ({ file: t.file, case: t.case, project: t.project, seconds: round(t.seconds) })
const bySlowest = (a: AdviceTest, b: AdviceTest) => b.seconds - a.seconds || a.file.localeCompare(b.file) || a.case.localeCompare(b.case)

/** A hot spot a detector found, before the strategy's text and proof are added. */
interface Hit {
  strategy: string
  tests: AdviceTest[]
  secondsAtStake: number | null
  evidence: string
  /** Arm B, when it is not the working tree: `@variant`. */
  bArm?: string
  /** fix-flake: its own instruction, proof command, repro and axes. */
  flake?: { instruction: string; command: string; repro: string; axes: ProofAxis[] }
}

type Detector = (input: AdviseInput, ctx: { ran: LedgerTest[]; total: number; lang: Lang | null }) => Hit[]

/** Group items by a key, keeping the first-seen order of keys. */
function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const t of items) out.set(key(t), [...(out.get(key(t)) ?? []), t])
  return out
}

/**
 * Runs of cases (slowest first) whose times are each within 20% of each
 * other: the slowest in a run is at most 1.25 times the fastest. Runs of one
 * are dropped.
 */
export function similarRuns<T extends { seconds: number }>(slowFirst: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < slowFirst.length; ) {
    let j = i + 1
    while (j < slowFirst.length && slowFirst[j]!.seconds >= 0.8 * slowFirst[i]!.seconds) j++
    if (j - i >= 2) out.push(slowFirst.slice(i, j))
    i = j
  }
  return out
}

const s1 = (x: number) => `${x.toFixed(1)} s`

const computeOnce: Detector = ({ budgets }, { ran }) => {
  const limit = budgets.medium_ms / 1000
  const hits: Hit[] = []
  for (const [file, ts] of groupBy(ran, (t) => t.file)) {
    const runs = similarRuns(ts.filter((t) => t.seconds > limit).sort((a, b) => b.seconds - a.seconds))
    if (!runs.length) continue
    const tests = runs.flat().map(asTest).sort(bySlowest)
    const shape = runs.map((r) => `${r.length} at ${s1(r.at(-1)!.seconds)}–${s1(r[0]!.seconds)}`).join(', ')
    hits.push({ strategy: 'compute-once', tests, secondsAtStake: sum(tests), evidence: `${file}: ${tests.length} cases over the medium limit (${budgets.medium_ms} ms) in ${runs.length} group${runs.length === 1 ? '' : 's'} of near-equal time (${shape}): likely one expensive computation repeated per case` })
  }
  return hits
}

const collapseMatrix: Detector = ({ advise }, { ran, total }) => {
  if (!total) return []
  const hits: Hit[] = []
  for (const g of titleGroupMembers(ran)) {
    if (g.seconds / total < advise.matrix_share) continue
    const tests = g.members.map(asTest).sort(bySlowest)
    hits.push({ strategy: 'collapse-matrix', tests, secondsAtStake: g.seconds, evidence: `${g.file}: ${g.tests} tests (${g.titles} titles) of one generated family \`${g.pattern}\`, ${pct(g.seconds / total)} of suite time` })
  }
  // The same titles repeated across Playwright projects, summed over the suite.
  const repeated = [...groupBy(ran, (t) => `${t.file}\0${t.case}`).values()].filter((ts) => new Set(ts.map((t) => t.project)).size >= 2)
  const seconds = sum(repeated.flat())
  if (repeated.length && seconds / total >= advise.matrix_share) {
    const projects = new Set(repeated.flat().map((t) => t.project))
    const files = new Set(repeated.map((ts) => ts[0]!.file))
    hits.push({ strategy: 'collapse-matrix', tests: repeated.flat().map(asTest).sort(bySlowest), secondsAtStake: seconds, evidence: `${repeated.length} titles in ${files.size} files each run in ${projects.size} projects (${[...projects].sort().join(', ')}), ${pct(seconds / total)} of suite time` })
  }
  return hits
}

const pushDown: Detector = ({ layers, budgets }, { ran }) => {
  const unit = layers.unit
  if (!unit) return []
  const limit = budgets.medium_ms / 1000
  const hits: Hit[] = []
  for (const [file, ts] of groupBy(ran, (t) => t.file)) {
    if (!matchGlob(unit, file)) continue
    const m = median(ts.map((t) => t.seconds))
    if (m <= limit) continue
    const tests = ts.map(asTest).sort(bySlowest)
    hits.push({ strategy: 'push-down', tests, secondsAtStake: sum(tests), evidence: `${file} is declared unit, but its median case takes ${m.toFixed(2)} s, over the medium limit (${budgets.medium_ms} ms)` })
  }
  return hits
}

/** Tests in the files the findings of `rule` name; a finding outside every test file stands for the whole suite. */
function findingHit(input: AdviseInput, ran: LedgerTest[], rule: string, id: string, what: string): Hit[] {
  const fs = input.findings.filter((f) => f.rule === rule)
  if (!fs.length) return []
  const files = new Set(ran.map((t) => t.file))
  const whole = fs.some((f) => !files.has(f.file))
  const named = new Set(fs.map((f) => f.file))
  const tests = ran.filter((t) => whole || named.has(t.file)).map(asTest).sort(bySlowest)
  const where = fs.slice(0, 3).map((f) => `${f.file}${f.line ? `:${f.line}` : ''}`)
  const more = fs.length > 3 ? ` and ${fs.length - 3} more` : ''
  return [{ strategy: id, tests, secondsAtStake: sum(tests), evidence: `${fs.length} \`${rule}\` finding${fs.length === 1 ? '' : 's'} ${what}: ${where.join(', ')}${more}${whole ? ' (a suite-wide setting, so the whole suite is at stake)' : ''}` }]
}

const isolateParallel: Detector = (input, { ran }) => findingHit(input, ran, 'serial-only', 'isolate-parallel', 'keep tests from running in parallel')
const noWait: Detector = (input, { ran }) => findingHit(input, ran, 'sleep', 'no-wait', 'wait a fixed time')

const leanProcess: Detector = ({ runner, variants, headlessVariant }, { lang }) => {
  const gdunit = runner === 'gdunit4' || ((runner === null || runner === 'command') && lang === 'gdscript')
  if (!gdunit || variants.includes(headlessVariant)) return []
  return [
    {
      strategy: 'lean-process',
      tests: [],
      secondsAtStake: null,
      evidence: `a GdUnit4 suite with no run of the \`${headlessVariant}\` variant recorded, so every run starts a display. Add a \`${headlessVariant}\` variant that runs Godot with \`--headless\`; \`bbyu probe display\` measures which files pass without a display`,
      bArm: `WORKTREE@${headlessVariant}`,
    },
  ]
}

const shardByTime: Detector = ({ wall, advise }) => {
  if (!wall || wall.workers < 1 || wall.summed <= 0) return []
  const planned = wall.summed / wall.workers
  if (wall.seconds <= advise.shard_factor * planned) return []
  return [
    {
      strategy: 'shard-by-time',
      tests: [],
      secondsAtStake: round(wall.seconds - planned),
      evidence: `run #${wall.run} took ${s1(wall.seconds)} wall against ${s1(planned)} planned (${s1(wall.summed)} of test time over ${wall.workers} worker${wall.workers === 1 ? '' : 's'}), ${(wall.seconds / planned).toFixed(2)}× the plan: untimed cases, uneven shards or contention`,
    },
  ]
}

const dropDeadWeight: Detector = ({ deadWeight, matrix }) => {
  if (!deadWeight?.length || !matrix) return []
  const tests = deadWeight.map((t) => ({ ...t, seconds: round(t.seconds) })).sort(bySlowest)
  return [{ strategy: 'drop-dead-weight', tests, secondsAtStake: sum(tests), evidence: `${tests.length} test${tests.length === 1 ? '' : 's'} add no kill to the greedy cover of mutant set #${matrix.setId} (${matrix.mutants} sampled mutants)` }]
}

/** The test's case and project, from its `file › case [project]` label. */
function caseOf(t: AdviseFlakeTest): { case: string; project: string } {
  const rest = t.test.startsWith(`${t.file} › `) ? t.test.slice(t.file.length + 3) : t.test
  const m = /^(.*) \[([^\]]+)\]$/.exec(rest)
  return m ? { case: m[1]!, project: m[2]! } : { case: rest, project: '' }
}

const fixFlake: Detector = ({ flakes, suite }) =>
  (flakes ?? []).map((g) => {
    const lead = g.tests[0]!
    const classes = [...new Set(g.tests.map((t) => t.class).filter((c): c is string => !!c))]
    const head = g.kind === 'cluster' ? `${g.tests.length} tests failing in the same runs` : g.tests.length === 1 ? `${lead.test}` : `${g.tests.length} tests with the same failure`
    const cls = classes.length ? `class ${classes.join(', ')}` : 'no class named yet'
    const files = [...new Set(g.tests.map((t) => t.file))].sort()
    const repro = lead.class ? `bbyu flake repro ${lead.finding}` : `bbyu flake hunt --suite ${quote(suite)} --tests ${files.map(quote).join(' ')}`
    // A flake no hunt classed, or one that goes with load, may be about hardware: the sweep finds the resource and the level.
    const sweep = !classes.length || g.tests.some((t) => t.loadSensitive) ? `; bbyu probe hardware --suite ${quote(suite)} runs the suite on less hardware to find the resource it needs` : ''
    return {
      strategy: 'fix-flake',
      tests: g.tests.map((t) => ({ file: t.file, ...caseOf(t), seconds: t.secondsLost })).sort(bySlowest),
      secondsAtStake: g.secondsLost,
      evidence: `${head} (${cls}), ${s1(g.secondsLost)} lost to failed attempts and reruns over ${g.runs} run${g.runs === 1 ? '' : 's'}${g.fingerprint ? `; failure ${g.fingerprint}` : ''}${sweep}`,
      flake: {
        instruction: `${lead.fix ? `${lead.fix}. ` : 'Run the repro command first: it names the cause class and keeps a failing and a passing log. '}${strategy('fix-flake').instruction('elixir', null)}`,
        command: `bbyu flake verify ${lead.finding}`,
        repro,
        axes: ['F'],
      },
    }
  })

const DETECTORS: Detector[] = [computeOnce, collapseMatrix, pushDown, isolateParallel, noWait, leanProcess, shardByTime, dropDeadWeight, fixFlake]

const pct = (x: number) => `${(x * 100).toFixed(1)}%`

/** The axes the class needs plus what `bbyu ab` always requires (K, and R once replay cases exist), in PLAN order. */
function proof(cls: RiskClass, measurable: AdviseInput['measurable'], suite: string): Pick<Advice, 'axes' | 'notMeasurable'> {
  const want = new Set<ProofAxis>(CLASS_AXES[cls])
  if (cls !== 3) want.add('K')
  if (cls !== 3 && measurable.R) want.add('R')
  const axes = (['K', 'R', 'O', 'F', 'P', 'miss'] as ProofAxis[]).filter((a) => want.has(a))
  const notMeasurable: Advice['notMeasurable'] = []
  if (want.has('K') && !measurable.K) notMeasurable.push({ axis: 'K', reason: `no frozen mutant set for suite ${suite} yet (bbyu quality mutate --suite ${quote(suite)}); bbyu ab gives no same-quality verdict without K` })
  if (want.has('R') && !measurable.R) notMeasurable.push({ axis: 'R', reason: `no replay case recorded for suite ${suite} (bbyu quality replay suggest, then bbyu quality replay add <fix-commit>)` })
  if (want.has('P')) notMeasurable.push({ axis: 'P', reason: 'bbyu ab has no pollution axis yet: run bbyu probe pollution on each arm' })
  if (want.has('miss')) notMeasurable.push({ axis: 'miss', reason: 'bbyu ab does not measure a selection miss rate: keep the full run at merge and count its misses' })
  return { axes, notMeasurable }
}

/** The experiment that tests one item: today's commit against the working tree with the change applied. */
export function abCommand(suite: string, bArm = 'WORKTREE', aArm = bArm === 'WORKTREE' ? 'HEAD' : 'WORKTREE'): string {
  return `bbyu ab --suite ${quote(suite)} --a ${quote(aArm)} --b ${quote(bArm)}`
}

/** Every item for one suite, slowest stake first; unmeasured stakes last. Pure. */
export function advise(input: AdviseInput, top = Infinity): AdviseReport {
  const ran = input.tests.filter((t) => t.status !== 'skipped')
  const total = input.ledger.seconds
  const lang = suiteLang(input.runner, ran.map((t) => t.file))
  const hits = DETECTORS.flatMap((d) => d(input, { ran, total, lang }))
  const items = hits.map((h): Advice => {
    const s = strategy(h.strategy)
    const idiom = lang ? strategyIdiom(s, lang) : null
    return {
      strategy: s.id,
      class: s.class,
      title: s.title,
      suite: input.suite,
      lang,
      tests: h.tests,
      secondsAtStake: h.secondsAtStake,
      share: h.secondsAtStake !== null && total ? round(h.secondsAtStake / total, 4) : null,
      evidence: h.evidence,
      instruction: h.flake?.instruction ?? (lang ? instruction(s, lang) : `${s.title}.`),
      construct: idiom?.construct ?? null,
      ...(h.flake ? { axes: h.flake.axes, notMeasurable: [] } : proof(s.class, input.measurable, input.suite)),
      command: h.flake?.command ?? abCommand(input.suite, h.bArm),
      forPerson: !!s.forPerson,
      ...(h.flake ? { repro: h.flake.repro } : {}),
    }
  })
  items.sort((a, b) => (b.secondsAtStake ?? -1) - (a.secondsAtStake ?? -1) || a.strategy.localeCompare(b.strategy) || a.evidence.localeCompare(b.evidence))
  return { suite: input.suite, runs: input.ledger.runs, tests: input.ledger.tests, seconds: input.ledger.seconds, items: items.slice(0, top) }
}

type Check = (x: unknown) => boolean

const isStr: Check = (x) => typeof x === 'string'
const isNum: Check = (x) => typeof x === 'number' && Number.isFinite(x)
const orNull = (c: Check): Check => (x) => x === null || c(x)
const arrayOf = (c: Check): Check => (x) => Array.isArray(x) && x.every(c)
const shape = (fields: Record<string, Check>): Check => (x) => typeof x === 'object' && x !== null && Object.entries(fields).every(([k, c]) => c((x as Record<string, unknown>)[k]))
const AXIS_IDS = ['K', 'R', 'O', 'F', 'P', 'L', 'miss']
const isAxis: Check = (x) => AXIS_IDS.includes(x as string)

/** The fields of an Advice and what each must hold, for `assertAdviseReports`. */
const ADVICE_FIELDS: Record<keyof Advice, Check> = {
  strategy: isStr,
  class: (x) => x === 1 || x === 2 || x === 3,
  title: isStr,
  suite: isStr,
  lang: orNull((x) => x === 'elixir' || x === 'gdscript' || x === 'javascript'),
  tests: arrayOf(shape({ file: isStr, case: isStr, project: isStr, seconds: isNum })),
  secondsAtStake: orNull(isNum),
  share: orNull(isNum),
  evidence: isStr,
  instruction: isStr,
  construct: orNull(isStr),
  axes: arrayOf(isAxis),
  notMeasurable: arrayOf(shape({ axis: isAxis, reason: isStr })),
  command: isStr,
  forPerson: (x) => typeof x === 'boolean',
  repro: (x) => x === undefined || isStr(x),
}

const REPORT_FIELDS: Record<keyof AdviseReport, Check> = { suite: isStr, runs: arrayOf(isNum), tests: isNum, seconds: isNum, items: Array.isArray }

/** Check that a parsed `--json` value has the shape of AdviseReport[]; throws naming the first field that does not. */
export function assertAdviseReports(v: unknown): asserts v is AdviseReport[] {
  if (!Array.isArray(v)) throw new Error('$: expected an array of reports')
  v.forEach((r, i) => {
    const bad = (fields: Record<string, Check>, o: unknown, at: string) => {
      if (typeof o !== 'object' || o === null) throw new Error(`${at}: expected an object`)
      const k = Object.keys(fields).find((f) => !fields[f]!((o as Record<string, unknown>)[f]))
      if (k) throw new Error(`${at}.${k}: unexpected value ${JSON.stringify((o as Record<string, unknown>)[k])}`)
    }
    bad(REPORT_FIELDS, r, `$[${i}]`)
    ;(r as AdviseReport).items.forEach((a, j) => bad(ADVICE_FIELDS, a, `$[${i}].items[${j}]`))
  })
}

const SHOW_TESTS = 5

export function formatAdvise(reports: AdviseReport[]): string {
  const L: string[] = []
  for (const r of reports) {
    if (L.length) L.push('')
    L.push(`${r.suite}: ${r.tests} tests, ${r.seconds.toFixed(1)} s measured (run ${r.runs.join(', ')}). Each item is a hypothesis: "at stake" is the time in the affected tests; bbyu ab decides.`)
    if (!r.items.length) L.push('  no hot spot matches a strategy')
    r.items.forEach((a, i) => {
      const stake = a.secondsAtStake === null ? 'at stake: not measured' : `${a.secondsAtStake.toFixed(1)} s at stake${a.share !== null ? ` (${pct(a.share)} of the suite)` : ''}`
      L.push('', `${i + 1}. ${a.strategy} (class ${a.class}: ${CLASS_NAMES[a.class]}) · ${stake}${a.forPerson ? ' · for a person to decide' : ''}`)
      L.push(`   why: ${a.evidence}`)
      for (const t of a.tests.slice(0, SHOW_TESTS)) L.push(`     ${t.seconds.toFixed(2).padStart(8)} s  ${t.file} › ${t.case}${t.project ? ` [${t.project}]` : ''}`)
      if (a.tests.length > SHOW_TESTS) L.push(`     … ${a.tests.length - SHOW_TESTS} more (--json)`)
      L.push(`   do: ${a.instruction}`)
      if (a.repro) L.push(`   repro: ${a.repro}`)
      L.push(`   ${a.strategy === 'fix-flake' ? 'verify' : 'prove'}: ${a.command}`)
      const missing = a.notMeasurable.map((n) => n.axis)
      L.push(`   axes: ${a.axes.join(', ')}${missing.length ? ` (not measurable yet: ${missing.join(', ')})` : ''}`)
    })
    const reasons = new Map(r.items.flatMap((a) => a.notMeasurable.map((n) => [n.axis, n.reason] as const)))
    if (reasons.size) L.push('', 'not measurable yet:', ...[...reasons].map(([axis, reason]) => `  ${axis}: ${reason}`))
  }
  return L.join('\n') + '\n'
}

/** Read one suite's advice input from the store. */
export function loadAdviseInput(store: Store, config: BbyuConfig, suite: string, last = 1): AdviseInput | null {
  const { runs, tests } = loadLedgerTests(store, suite, last)
  if (!runs.length) return null
  const sc = config.suites[suite]
  const layers = sc?.layers ?? {}
  const ledger = buildLedger(tests, { suite, runs, budgets: config.budgets, layers, top: 10 })
  const cwd = sc?.cwd && sc.cwd !== '.' ? sc.cwd.replace(/\/+$/, '') + '/' : ''
  const rows = store.db.prepare("SELECT rule, file, line, message FROM findings WHERE status='open' AND confirmed=1 AND file IS NOT NULL ORDER BY file, line").all() as { rule: string; file: string; line: number | null; message: string }[]
  // A finding in a test file of another suite under the same cwd is that suite's, not a suite-wide setting of this one.
  const others = Object.entries(config.suites).filter(([name]) => name !== suite).map(([, o]) => o)
  const elsewhere = (file: string) => !!sc && !suiteTestChanges([file], sc).length && others.some((o) => suiteTestChanges([file], o).length)
  const findings = rows.filter((f) => f.file.startsWith(cwd) && !elsewhere(f.file)).map((f) => ({ rule: f.rule, file: f.file.slice(cwd.length), line: f.line === null ? null : Number(f.line), message: f.message }))
  const variants = (store.db.prepare('SELECT DISTINCT COALESCE(variant, \'\') v FROM runs WHERE suite=?').all(suite) as { v: string }[]).map((r) => r.v)
  const latest = store.getRun(runs.at(-1)!)
  const summed = Number((store.db.prepare('SELECT COALESCE(SUM(seconds), 0) s FROM results WHERE run_id=?').get(latest!.id) as { s: number }).s)
  const wall = latest?.wall_s ? { run: latest.id, seconds: latest.wall_s, summed, workers: sc?.workers ?? 1 } : null
  const K = !!store.db.prepare('SELECT 1 FROM mutant_sets WHERE suite=? LIMIT 1').get(suite)
  const matrix = latestMatrix(store, suite)
  const byId = new Map(tests.map((t) => [t.id, t]))
  const deadWeight = matrix ? matrix.tests.filter((t) => t.rank === null).map((v) => ({ ...(byId.get(v.id) ?? { file: v.label, case: '', project: '' }), seconds: v.seconds })).map((t) => ({ file: t.file, case: t.case, project: t.project, seconds: t.seconds })) : null
  return {
    suite,
    runner: sc?.runner ?? null,
    tests,
    ledger,
    layers,
    budgets: config.budgets,
    advise: config.advise,
    findings,
    variants,
    headlessVariant: config.probe.headless_variant,
    wall,
    measurable: { K, R: countCases(store, suite) > 0 },
    deadWeight,
    matrix: matrix ? { setId: matrix.setId, mutants: matrix.mutants } : null,
    flakes: adviseFlakes(store, config, suite),
  }
}

/** The suite's flake groups for advise: verified-fixed tests left out, each test with its latest hunt. */
export function adviseFlakes(store: Store, config: BbyuConfig, suite: string): AdviseFlake[] {
  const r = analyzeFlakes(store, suite, { clusterDistance: config.flake.cluster_distance })
  const verified = verifiedAt(store, suite)
  const hunts = openHunts(store, suite)
  const loaded = new Set((store.db.prepare("SELECT subject FROM findings WHERE rule='load-sensitive' AND status='open' AND subject LIKE ?").all(`${suite}:%`) as { subject: string }[]).map((r) => r.subject.slice(suite.length + 1)))
  return r.groups.flatMap((g) => {
    const tests = g.tests.filter((t) => t.lastFlip > (verified.get(t.test) ?? -1))
    if (!tests.length) return []
    const kept = tests.length === g.tests.length ? g.secondsLost : round(tests.reduce((s, t) => s + t.secondsLost, 0))
    return [
      {
        kind: g.kind,
        fingerprint: g.fingerprint,
        runs: g.runs,
        secondsLost: kept,
        tests: tests.map((t) => ({ test: t.test, file: t.file, finding: findingId('flaky', `${suite}:${t.test}`), secondsLost: t.secondsLost, class: hunts.get(t.test)?.class ?? null, fix: hunts.get(t.test)?.fix ?? null, ...(loaded.has(t.test) ? { loadSensitive: true } : {}) })),
      },
    ]
  })
}
