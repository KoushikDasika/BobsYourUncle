/**
 * `bbyu triage` (PLAN 14.1): the first-contact report for a repository bbyu
 * has never seen. Reads the files, lints the detected test files in memory,
 * ingests reports already on disk, and with `run` runs each suite once. It
 * needs no config, uses no network and no model, and writes only to `.bbyu/`.
 */
import os from 'node:os'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { findConfigFile, loadConfig, parseConfig, type BbyuConfig, type SuiteConfig } from '../core/config.js'
import { detectFrameworks, detectReports, detectStacks, detectStarters, detectTools, noteUnsupported, suitesOf, type DetectedSuite, type Evidence, type Framework, type FoundReport, type Stack, type Starter, type Tool } from '../core/detect.js'
import { gapFingerprint, noteGap, peekGaps } from '../core/gaps.js'
import { note } from '../core/progress.js'
import { matchAny } from '../core/glob.js'
import { isToolRunner, type ReportFormat } from '../core/model.js'
import { ParseError, parseReports } from '../ingest/index.js'
import { freeFiles, mapFiles } from '../lang/source.js'
import { hasSyntaxError } from '../lang/treesitter.js'
import { whichOnPath } from '../probes/perturb.js'
import { META } from '../rules/registry.js'
import { testCases } from '../rules/syntax.js'
import type { Diagnostic, ParsedFile } from '../rules/types.js'
import { runSuite as realRunSuite, unfinished } from '../runners/run.js'
import { noteRuleMisses, selftest } from '../selftest/score.js'
import { Store } from '../store/db.js'
import { listGaps } from '../store/gaps.js'
import { advise, loadAdviseInput } from './advise.js'
import { starterConfig } from './init.js'
import { buildLedger, loadLedgerTests } from './ledger.js'
import { lintProject, noteForeignTests, projectFiles, testFiles } from './lint.js'

export type Label = 'static' | 'measured' | 'not measured'
export const CAPABILITIES = ['run', 'ingest', 'rules', 'lint', 'mutation', 'flakes', 'ab'] as const
export type Capability = (typeof CAPABILITIES)[number]
export type Level = 'yes' | 'partial' | 'no'

export interface TriageSuite extends DetectedSuite {
  evidence: Evidence
  testFiles: number
  /** Null for a runner whose tests bbyu cannot read. */
  cases: number | null
}

export interface Cell {
  level: Level
  why: string
}

export interface MatrixRow {
  suite: string
  cells: Record<Capability, Cell>
}

export interface StaticPass {
  label: Label
  files: number
  findings: number
  byCategory: Record<string, number>
  byRule: Record<string, number>
  topFiles: { file: string; findings: number }[]
  parseErrors: string[]
  /** Why the pass stopped short, when it did. */
  cut: string | null
  seconds: number
}

export interface TimeFacts {
  suite: string
  label: Label
  /** Where the numbers come from: a report found on disk, a `--run`, or runs already in the store. */
  source: 'report' | 'run' | 'store' | null
  reports: string[]
  tests: number | null
  seconds: number | null
  top1Share: number | null
  slowestFiles: { file: string; seconds: number }[]
  /** Why it is not measured, and the command that would measure it. */
  why: string | null
  next: string | null
}

export interface Advice {
  suite: string
  strategy: string
  secondsAtStake: number | null
  command: string
}

export interface Rung {
  step: number
  command: string
  does: string
  cost: string
  label: Label
}

export interface TriageReport {
  root: string
  config: string | null
  found: { stacks: Stack[]; frameworks: Framework[]; suites: TriageSuite[]; starters: Starter[]; reports: FoundReport[]; tools: Tool[] }
  matrix: MatrixRow[]
  time: TimeFacts[]
  static: StaticPass
  advice: Advice[]
  selftest: { rule: string; precision: number | null; recall: number | null }[] | null
  ladder: Rung[]
  gaps: { fingerprint: string; kind: string; detail: string; count: number; state: string }[]
}

export interface TriageOptions {
  run?: boolean
  selftest?: boolean
  /** Tests inject these: the suite runner, the load reading and the tool lookup. */
  runSuite?: typeof realRunSuite
  load?: () => number
  which?: (tool: string) => string | null
  /** Lint at most this many test files; the rest are left for `bbyu lint`. */
  maxStaticFiles?: number
}

const MAX_STATIC_FILES = 4000

const REPORT_RUNNERS: Record<ReportFormat, readonly string[]> = { junit: ['exunit', 'gdunit4', 'pytest', 'phpunit', 'node-test'], 'jest-json': ['jest', 'vitest'], 'playwright-json': ['playwright'], 'playwright-list': ['playwright'], 'shard-times': ['gdunit4'] }
const RUNNER_TOOL: Record<string, string> = { exunit: 'mix', gdunit4: 'godot', playwright: 'npx', pytest: 'pytest', vitest: 'npx', jest: 'npx', phpunit: 'php', 'node-test': 'node' }
/** Other names a runner's tool goes by: Godot is often `godot4`, or named by `$GODOT_BIN`. */
const TOOL_ALIASES: Record<string, readonly string[]> = { godot: ['godot4'] }

function toolFound(tool: string, which: (t: string) => string | null): boolean {
  if (tool === 'godot' && process.env.GODOT_BIN) return true
  return [tool, ...(TOOL_ALIASES[tool] ?? [])].some((t) => !!which(t))
}
const RUNNER_LANG: Record<string, string> = { exunit: 'Elixir', gdunit4: 'GDScript', playwright: 'JavaScript', pytest: 'Python', vitest: 'JavaScript', jest: 'JavaScript', phpunit: 'PHP', 'node-test': 'JavaScript' }
const RUNNER_LINTERS: Record<string, readonly string[]> = { exunit: ['credo'], gdunit4: ['gdlint'], playwright: ['eslint', 'biome'], vitest: ['eslint', 'biome'], jest: ['eslint', 'biome'], 'node-test': ['eslint', 'biome'] }
const RUNNER_MUTATOR: Record<string, string> = { exunit: 'muex', playwright: 'stryker', vitest: 'stryker', jest: 'stryker' }

const under = (cwd: string, file: string) => cwd === '.' || file === cwd || file.startsWith(`${cwd}/`)
const dirOf = (file: string) => path.posix.dirname(file)

/** The config triage reasons with: the starter config `bbyu repo init` would write for the detected suites, on the recommended rules. */
export function triageConfig(suites: readonly DetectedSuite[]): BbyuConfig {
  return parseConfig(starterConfig([...suites]), 'triage')
}

async function staticPass(root: string, config: BbyuConfig, files: string[], max: number): Promise<{ pass: StaticPass; cache: Map<string, ParsedFile | null> }> {
  const started = Date.now()
  const targets = testFiles(files, config)
  const cut = targets.length > max ? `linted the first ${max} of ${targets.length} test files; bbyu lint reads them all` : null
  const cache = new Map<string, ParsedFile | null>()
  note(`reading ${Math.min(targets.length, max)} test files`)
  const r = await lintProject(root, config, { ...(cut ? { paths: targets.slice(0, max) } : {}), cache })
  noteForeignTests(root, files)
  const parsed = [...cache.values()].filter((p): p is ParsedFile => !!p)
  return {
    cache,
    pass: {
      label: 'static',
      files: r.files,
      findings: r.diagnostics.length,
      byCategory: tally(r.diagnostics, (d) => META.get(d.rule)?.category ?? 'other'),
      byRule: tally(r.diagnostics, (d) => d.rule),
      topFiles: Object.entries(tally(r.diagnostics, (d) => d.file))
        .map(([file, findings]) => ({ file, findings }))
        .sort((a, b) => b.findings - a.findings || a.file.localeCompare(b.file))
        .slice(0, 10),
      parseErrors: parsed.filter((p) => hasSyntaxError(p.root)).map((p) => p.path).sort(),
      cut,
      seconds: (Date.now() - started) / 1000,
    },
  }
}

function tally(diags: readonly Diagnostic[], key: (d: Diagnostic) => string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of diags) out[key(d)] = (out[key(d)] ?? 0) + 1
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
}

/** The files a suite's `tests` globs name, in any language. */
function matching(files: string[], s: SuiteConfig): string[] {
  const prefix = s.cwd === '.' ? '' : `${s.cwd}/`
  return files.filter((f) => f.startsWith(prefix) && matchAny(s.tests, f.slice(prefix.length)))
}

function suiteFacts(suites: readonly DetectedSuite[], frameworks: readonly Framework[], config: BbyuConfig, files: string[], cache: Map<string, ParsedFile | null>): TriageSuite[] {
  return suites.map((s) => {
    const own = testFiles(files, { ...config, suites: { [s.name]: config.suites[s.name]! } })
    const parsed = own.map((f) => cache.get(f)).filter((f): f is ParsedFile => !!f)
    // bbyu counts cases in the languages it has rules for.
    const cases = isToolRunner(s.runner) ? null : mapFiles(parsed, (f) => testCases(f).length).reduce((n, c) => n + c, 0)
    const testFilesOf = isToolRunner(s.runner) ? matching(files, config.suites[s.name]!) : own
    const evidence = frameworks.find((f) => f.supported && f.cwd === s.cwd && f.name === s.runner)!.evidence
    return { ...s, evidence, testFiles: testFilesOf.length, cases }
  })
}

/** A tool set up in the suite's directory, above it or below it. */
const nearSuite = (s: TriageSuite, t: Tool) => under(dirOf(t.evidence.file), s.cwd) || under(s.cwd, dirOf(t.evidence.file))

function lintCell(s: TriageSuite, tools: readonly Tool[]): Cell {
  const linters = tools.filter((t) => t.kind === 'linter' && nearSuite(s, t) && (RUNNER_LINTERS[s.runner] ?? []).includes(t.name))
  const read = linters.filter((t) => t.ingested)
  if (read.length) return { level: 'yes', why: `${read.map((t) => t.name).join(', ')} via lint_sources` }
  if (linters.length) return { level: 'no', why: `${linters.map((t) => t.name).join(', ')} output is not read` }
  const readable = RUNNER_LINTERS[s.runner]
  return { level: 'no', why: readable ? `no ${readable.join(' or ')} set up` : `bbyu reads no ${RUNNER_LANG[s.runner]} linter` }
}

function mutationCell(s: TriageSuite, tools: readonly Tool[]): Cell {
  if (s.runner === 'gdunit4') return { level: 'yes', why: 'built-in GDScript mutator' }
  const mutator = RUNNER_MUTATOR[s.runner]
  if (!mutator) return { level: 'partial', why: 'K needs a mutants list' }
  if (tools.some((t) => t.kind === 'mutation' && t.name === mutator && nearSuite(s, t))) return { level: 'yes', why: `${mutator} report via bbyu suite ingest` }
  return { level: 'partial', why: `K needs a ${mutator} report or a mutants list` }
}

function abCell(run: Cell, mutation: Cell, tool: string): Cell {
  if (run.level !== 'yes') return { level: 'partial', why: `needs ${tool} to run both arms` }
  return mutation.level === 'yes' ? { level: 'yes', why: 'every axis can be measured' } : { level: 'partial', why: 'inconclusive until K has mutants' }
}

function matrixRow(s: TriageSuite, tools: readonly Tool[], which: (t: string) => string | null): MatrixRow {
  const tool = RUNNER_TOOL[s.runner]!
  const run: Cell = toolFound(tool, which) ? { level: 'yes', why: `${s.runner} backend; ${tool} found` } : { level: 'partial', why: `${s.runner} backend; ${tool}${tool === 'godot' ? ' (or $GODOT_BIN)' : ''} is not on PATH here` }
  const mutation = mutationCell(s, tools)
  const lint = lintCell(s, tools)
  const ab = abCell(run, mutation, tool)
  return {
    suite: s.name,
    cells: {
      run,
      ingest: { level: 'yes', why: "the runner's own report" },
      rules: isToolRunner(s.runner) ? { level: 'no', why: `no rules for ${s.runner} tests` } : s.testFiles ? { level: 'yes', why: `${RUNNER_LANG[s.runner]} rules on ${s.testFiles} test files` } : { level: 'partial', why: 'no test file matched the default globs' },
      lint,
      mutation,
      flakes: { level: run.level, why: run.level === 'yes' ? 'reruns the suite under perturbations' : `needs ${tool}` },
      ab,
    },
  }
}

/** The reports on disk that belong to each suite: the newest, with its shards (same directory and format, written within the hour). */
function reportsBySuite(suites: readonly TriageSuite[], reports: readonly FoundReport[]): Map<string, FoundReport[]> {
  const out = new Map<string, FoundReport[]>()
  const owner = (r: FoundReport) =>
    [...suites].sort((a, b) => b.cwd.length - a.cwd.length).find((s) => under(s.cwd, r.file) && REPORT_RUNNERS[r.format].includes(s.runner))
  for (const r of reports) {
    const s = owner(r)
    if (!s) continue
    const have = out.get(s.name)
    if (!have) out.set(s.name, [r])
    else if (dirOf(have[0]!.file) === dirOf(r.file) && have[0]!.format === r.format && have[0]!.mtimeMs - r.mtimeMs < 3_600_000) have.push(r)
  }
  return out
}

/** Ingest a suite's reports as one run with purpose `triage`; the same files at the same time are not read twice. */
function ingestReports(root: string, store: Store, suite: TriageSuite, found: FoundReport[]): string | null {
  const source = found.map((r) => r.file).join(' ')
  const at = Math.max(...found.map((r) => r.mtimeMs))
  if (store.runs(suite.name, 'triage').some((r) => r.source === source && Number(r.started_at) === at)) return null
  try {
    const texts = found.map((r) => readFileSync(path.join(root, r.file), 'utf8'))
    const results = parseReports(texts, found[0]!.format, suite.name, found.map((r) => r.file), path.resolve(root, suite.cwd))
    store.recordRun({ suite: suite.name, startedAt: at, finishedAt: at, status: 'ingested', source, format: found[0]!.format, purpose: 'triage' }, results)
    return null
  } catch (e) {
    if (!(e instanceof ParseError)) throw e
    noteGap('ingest-loss', [found[0]!.format, 'unreadable'], suite.runner, 'a report on disk bbyu could not read')
    return e.message
  }
}

function headline(store: Store, config: BbyuConfig, s: TriageSuite, purpose: 'triage' | 'suite', source: TimeFacts['source']): TimeFacts | null {
  const { runs, tests } = loadLedgerTests(store, s.name, 1, purpose)
  if (!runs.length) return null
  const l = buildLedger(tests, { suite: s.name, runs, budgets: config.budgets, layers: {}, top: 3 })
  const run = store.getRun(runs.at(-1)!)
  return {
    suite: s.name,
    label: 'measured',
    source,
    reports: run?.source ? run.source.split(' ') : [],
    tests: l.tests,
    seconds: l.seconds,
    top1Share: l.concentration.top1.share,
    slowestFiles: l.slowestFiles.slice(0, 3).map((f) => ({ file: f.file, seconds: f.seconds })),
    why: null,
    next: null,
  }
}

function notMeasured(s: TriageSuite, why: string): TimeFacts {
  return { suite: s.name, label: 'not measured', source: null, reports: [], tests: null, seconds: null, top1Share: null, slowestFiles: [], why, next: `bbyu triage --run, or bbyu repo init then bbyu suite run ${s.name}` }
}

interface Measure {
  root: string
  config: BbyuConfig
  store: () => Store
  storeExists: boolean
  opts: TriageOptions
}

/** One suite's measured time: a `--run`, else the reports on disk, else the store's own runs; or why not. */
async function measure(m: Measure, s: TriageSuite, found: FoundReport[] | undefined, ranOk: boolean): Promise<TimeFacts> {
  if (ranOk) return headline(m.store(), m.config, s, 'triage', 'run') ?? notMeasured(s, 'the run left no result')
  if (found?.length) {
    const failed = ingestReports(m.root, m.store(), s, found)
    if (failed) return notMeasured(s, `could not read ${found[0]!.file}: ${failed}`)
    return headline(m.store(), m.config, s, 'triage', 'report') ?? notMeasured(s, 'the report holds no case')
  }
  const stored = m.storeExists ? headline(m.store(), m.config, s, 'suite', 'store') : null
  return stored ?? notMeasured(s, 'no report on disk and no run recorded')
}

/** `--run`: each suite once, one at a time, only while the host's load is under `ab.max_load`. */
async function runOnce(m: Measure, s: TriageSuite, maxLoad: number): Promise<{ ok: boolean; why: string | null }> {
  const load = (m.opts.load ?? (() => os.loadavg()[0]!))()
  if (load > maxLoad) return { ok: false, why: `load ${load.toFixed(1)} is over ab.max_load ${maxLoad}; not run` }
  const r = await (m.opts.runSuite ?? realRunSuite)(m.root, m.config, s.name, m.store(), { purpose: 'triage' })
  return unfinished(r.status) ? { ok: false, why: `the run ended ${r.status}${r.reportError ? `: ${r.reportError}` : ''}` } : { ok: true, why: null }
}

/** Each suite's time, one suite at a time. */
async function measureAll(m: Measure, suites: readonly TriageSuite[], bySuite: Map<string, FoundReport[]>, maxLoad: number): Promise<TimeFacts[]> {
  const time: TimeFacts[] = []
  for (const s of suites) {
    const ran = m.opts.run ? await runOnce(m, s, maxLoad) : null
    const t = await measure(m, s, bySuite.get(s.name), !!ran?.ok)
    time.push(ran && !ran.ok && t.label === 'not measured' ? { ...t, why: ran.why } : t)
  }
  return time
}

function adviceFor(store: Store, config: BbyuConfig, suites: readonly TriageSuite[]): Advice[] {
  const out: Advice[] = []
  for (const s of suites) {
    if (!config.suites[s.name]) continue
    const input = loadAdviseInput(store, config, s.name)
    if (!input) continue
    for (const a of advise(input, 3).items) out.push({ suite: s.name, strategy: a.strategy, secondsAtStake: a.secondsAtStake, command: a.command })
  }
  return out
}

function ladder(suites: readonly TriageSuite[], time: readonly TimeFacts[], hasConfig: boolean): Rung[] {
  // The suite to start with: the slowest measured one, else the one with the most cases.
  const secs = (x: TriageSuite) => time.find((t) => t.suite === x.name)?.seconds ?? -1
  const s = [...suites].sort((a, b) => secs(b) - secs(a) || (b.cases ?? 0) - (a.cases ?? 0))[0]
  const t = s ? time.find((x) => x.suite === s.name) : undefined
  const secsText = (x: number) => (x < 10 ? x.toFixed(1) : String(Math.round(x)))
  const runCost = t?.seconds != null ? { cost: `one full run, about ${secsText(t.seconds)} s of test time`, label: 'measured' as const } : { cost: 'one full run, not timed yet', label: 'not measured' as const }
  const name = s?.name ?? '<suite>'
  const per = (k: string) => (t?.seconds != null ? `${k} × ${secsText(t.seconds)} s` : `${k} runs`)
  const rungs: Omit<Rung, 'step'>[] = [
    ...(hasConfig ? [] : [{ command: 'bbyu repo init', does: 'write bbyu.config.yaml with the suites above', cost: 'seconds', label: 'static' as const }]),
    { command: `bbyu suite run ${name}`, does: 'record a run with its conditions', ...runCost },
    { command: `bbyu suite ledger --suite ${name}`, does: 'where the time goes, by test, file and layer', cost: 'seconds, from the store', label: 'static' },
    { command: `bbyu flake hunt --suite ${name}`, does: 'rerun under perturbations to find order, time and load flakes', cost: `${per('about 10')}, up to flake.budget`, label: runCost.label },
    { command: `bbyu quality mutate --suite ${name}`, does: 'the kill matrix: which tests catch which mutants', cost: `${per('up to 200')} of the affected tests`, label: runCost.label },
    { command: `bbyu ab --suite ${name} --a HEAD --b WORKTREE`, does: 'prove a change faster at the same quality', cost: per('2 × 5'), label: runCost.label },
  ]
  return rungs.map((r, i) => ({ step: i + 1, ...r }))
}

function gapList(store: Store | null): TriageReport['gaps'] {
  const out = new Map<string, TriageReport['gaps'][number]>()
  for (const g of store ? listGaps(store) : []) out.set(g.fingerprint, { fingerprint: g.fingerprint, kind: g.kind, detail: g.detail, count: g.count, state: g.state })
  for (const g of peekGaps()) {
    const fp = gapFingerprint(g.kind, g.key)
    out.set(fp, { fingerprint: fp, kind: g.kind, detail: g.detail, count: (out.get(fp)?.count ?? 0) + 1, state: out.get(fp)?.state ?? 'open' })
  }
  return [...out.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.fingerprint.localeCompare(b.fingerprint))
}

/** The whole triage. Writes only to `.bbyu/`, and only when there is a report to ingest, a run, or a store already. */
export async function triage(root: string, opts: TriageOptions = {}): Promise<TriageReport> {
  const files = projectFiles(root)
  const frameworks = detectFrameworks(root)
  noteUnsupported(frameworks, 'triage')
  const detected = suitesOf(frameworks)
  const config = triageConfig(detected)
  const configFile = findConfigFile(root)
  const own = configFile ? loadConfig(root).config : null
  const { pass, cache } = await staticPass(root, config, files, opts.maxStaticFiles ?? MAX_STATIC_FILES)
  const suites = suiteFacts(detected, frameworks, config, files, cache)
  freeFiles(cache.values())
  const tools = detectTools(root)
  const reports = detectReports(root)
  const which = opts.which ?? ((t: string) => whichOnPath(t))
  const storeExists = existsSync(path.join(root, '.bbyu', 'bbyu.db'))
  let store: Store | null = storeExists ? new Store(root) : null
  const m: Measure = { root, config, store: () => (store ??= new Store(root)), storeExists, opts }
  try {
    const time = await measureAll(m, suites, reportsBySuite(suites, reports), (own ?? config).ab.max_load)
    const st = opts.selftest ? await selftest(root) : null
    if (st) noteRuleMisses(st.rules, (own ?? config).feedback.min_recall)
    return {
      root,
      config: configFile ? path.relative(root, configFile) : null,
      found: { stacks: detectStacks(files), frameworks, suites, starters: detectStarters(root), reports, tools },
      matrix: suites.map((s) => matrixRow(s, tools, which)),
      time,
      static: pass,
      advice: store && own ? adviceFor(store, own, suites) : [],
      selftest: st ? st.rules.map((r) => ({ rule: r.rule, precision: r.precision, recall: r.recall })) : null,
      ladder: ladder(suites, time, !!configFile),
      gaps: gapList(store),
    }
  } finally {
    ;(store as Store | null)?.close()
  }
}
