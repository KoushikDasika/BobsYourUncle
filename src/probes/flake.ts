/**
 * `bbyu flake hunt` and `bbyu flake repro` (docs/FLAKINESS.md sections 3 to 5):
 * run a flaky test under the conditions that provoke each cause class, name
 * the class from the condition that separates failing from passing, and keep
 * one command that reproduces the failure.
 *
 * Per test file: baseline repetitions, then each perturbation in turn. A
 * condition stops as soon as every target still open has failed twice under
 * it. A target is classed by the first perturbation that separates: a fail
 * rate whose 95% Wilson interval sits above the baseline's, or two failures
 * against a clean baseline. The hunt stops at the budget and says what it did
 * not try.
 */
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BbyuConfig, SuiteConfig } from '../core/config.js'
import { findingId } from '../core/findings.js'
import { fileHash } from '../core/hash.js'
import { defaultBase, git } from '../core/git.js'
import { matchGlob } from '../core/glob.js'
import type { TestStatus } from '../core/model.js'
import { detectionFloor, wilson } from '../core/stats.js'
import { analyzeFlakes } from '../engine/flakes.js'
import type { Need } from '../rules/idioms.js'
import { holdSuite } from '../runners/hold.js'
import { pinnedConfig, profileCommand, resolveCommand, runSuite, shellQuote } from '../runners/run.js'
import type { Store } from '../store/db.js'
import { failedStatus, label, probeFix, ProbeError, saveProbe, upsertMeasured, type MeasuredFinding } from './common.js'
import { readOnlyNote } from './hermetic.js'
import { bisect } from './order.js'
import { changedPaths, snapshot } from './pollution.js'
import { baselineCondition, CLASS_OF, conditionsFor, DIRECTION, MAKES_LOAD, PERTURBATIONS, runOptions, withQuota, type CauseClass, type Condition, type PerturbName, type Unavailable } from './perturb.js'

export interface HuntTarget {
  /** The test as reports name it, or the file itself for a file no run has reported yet. */
  test: string
  file: string
  /** True when the target is every test of the file. */
  whole: boolean
  /** The `flaky` finding id: the handle `bbyu flake repro` takes. */
  finding: string
}

export interface Tally {
  k: number
  n: number
}

export interface HuntResult {
  test: string
  file: string
  finding: string
  class: CauseClass
  /** Seen only under a perturbation, never as a flip in history: reported one severity lower. */
  provoked: boolean
  /** The perturbation that separated, and the condition the repro runs. Null when nothing separated. */
  perturbation: PerturbName | null
  condition: Condition | null
  /** Failures under the repro condition. */
  tally: Tally | null
  rate: number | null
  interval: { low: number; high: number } | null
  baseline: Tally
  /** Mean host load (1-minute average) before the runs that classed it. */
  load: number | null
  /** Order: the file (and test) it depends on; brittle when it fails alone and passes after it. */
  dependsOn?: { file: string; test: string | null; kind: 'victim' | 'brittle'; resources: string[] }
  /** CPU: the highest quota at which it still failed. */
  quota?: number
  fix: string | null
  /** The shell command that reruns the condition; `bbyu flake repro <finding>` runs it. */
  repro: string | null
  /** Runs of this hunt that reported the target, whichever file was being hunted, and how many it failed. */
  observed: Tally
  /** Runs that observed the target, and the fail rate they rule out when nothing failed. */
  observations: number
  floor: number
  /** Why a target that failed under a condition is not classed: it fails in the whole suite whatever the order. */
  note?: string
  /** `sweep`: classed by `bbyu probe hardware`, not by a hunt; its finding's message goes with it. */
  source?: 'sweep'
  message?: string
  evidence: { fail: string | null; pass: string | null }
  /** The test file's content hash when it was hunted: `bbyu change diff` counts the hunt only for that version. */
  hash?: string | null
}

export interface HuntReport {
  suite: string
  budget: number
  /** Seconds of test runs spent. */
  spent: number
  /** Host load when the hunt started, and the limit it was held to. */
  load: { start: number; max: number }
  runs: number[]
  results: HuntResult[]
  /** Per file: perturbations that could not run here. */
  skipped: (Unavailable & { file: string })[]
  /** Per file: perturbations not tried, and why (budget, or every target already classed). */
  notTried: { file: string; perturbation: PerturbName; reason: string }[]
  /** Tests that are not targets but failed in the hunt's runs: how often, where, and one message. */
  alsoFailed: AlsoFailed[]
}

export interface AlsoFailed {
  test: string
  file: string
  /** Runs it failed in, of the runs that reported it. */
  tally: Tally
  runs: number[]
  message: string | null
}

export interface HuntOptions {
  /** `file` or `file:name`, relative to the suite's cwd. */
  tests?: string[]
  changed?: boolean
  budget?: number
  reps?: number
  /** Run only these perturbations (a nominated class's); the rest are reported as not tried. */
  only?: readonly PerturbName[]
}

export interface HuntDeps {
  /** The 1-minute load average; injected by tests. */
  load?: () => number
  /** Finds a tool on PATH; injected by tests. */
  which?: (tool: string) => string | null
}

/** The need each class's fix answers (PLAN 13.7). */
const CLASS_NEED: Record<Exclude<CauseClass, 'unknown'>, Need | null> = {
  'self-pollution': 'teardown',
  order: 'teardown',
  'async-wait': 'wait',
  concurrency: 'data',
  time: 'time',
  random: 'seed',
  external: 'fake',
  'memory-pressure': 'memory',
  'gpu-contention': 'ticks',
  oversubscribed: 'cores',
  // The image, not the test: the same fix in every stack.
  environment: null,
}

const NEUTRAL_FIX: Record<Exclude<CauseClass, 'unknown'>, string> = {
  'self-pollution': 'Restore what the test changes in its teardown, so a second run in the same process starts clean',
  order: 'The test builds the state it needs and restores what it changes',
  'async-wait': 'Wait for the event itself, with a generous deadline; a deadline is not a wait',
  concurrency: 'Give each test its own data, and ports from the OS or the worker index',
  time: 'Inject or control the clock and the zone',
  random: "Take the seed from the run, never a fixed one, and print it on failure",
  external: 'Fake the network or disk at the boundary',
  'memory-pressure': 'Free what the test allocates and keep its data small',
  'gpu-contention': 'Assert on state and count game ticks, not frames, pixels or wall time',
  oversubscribed: 'Size worker pools from the CPU the process may use (the quota), not from the host\'s core count',
  environment: 'Give the image what the test takes from the host (the tool, its version, a file or a variable), or make the test say what it needs',
}

/** The fix for a cause class, in the suite's idiom. */
export function classFix(sc: BbyuConfig['suites'][string], cls: Exclude<CauseClass, 'unknown'>): string {
  const need = CLASS_NEED[cls]
  return need ? probeFix(sc, need, NEUTRAL_FIX[cls]) : NEUTRAL_FIX[cls]
}

class BudgetSpent extends Error {}

/** Tests the suite has reported, by label. */
function knownTests(store: Store, suite: string): { label: string; file: string; name: string }[] {
  const rows = store.db.prepare('SELECT file, name, project FROM tests WHERE suite=? ORDER BY file, name, project').all(suite) as { file: string; name: string; project: string }[]
  return rows.map((r) => ({ label: label(r), file: r.file, name: r.name }))
}

const target = (suite: string, test: string, file: string, whole: boolean): HuntTarget => ({ test, file, whole, finding: findingId('flaky', `${suite}:${test}`) })

/** Turn `file[:name]` specs, changed files or open `flaky` findings into targets. */
export function resolveTargets(root: string, store: Store, config: BbyuConfig, suite: string, opts: HuntOptions): HuntTarget[] {
  const known = knownTests(store, suite)
  const sc = config.suites[suite]!
  const forFile = (file: string) => {
    const tests = known.filter((t) => t.file === file)
    return tests.length ? tests.map((t) => target(suite, t.label, file, false)) : [target(suite, file, file, true)]
  }
  if (opts.tests?.length) {
    return opts.tests.flatMap((spec) => {
      const cut = spec.indexOf(':')
      if (cut < 0) return forFile(spec)
      const [file, name] = [spec.slice(0, cut), spec.slice(cut + 1)]
      const hits = known.filter((t) => t.file === file && t.name === name)
      if (!hits.length) throw new ProbeError(`no test ${name} in ${file} for suite ${suite}; run the suite once first, or name the file alone`)
      return hits.map((t) => target(suite, t.label, file, false))
    })
  }
  if (opts.changed) {
    const cwd = path.resolve(root, sc.cwd)
    const base = defaultBase(cwd)
    const changed = [...(git(cwd, ['diff', '--name-only', '--relative', ...(base ? [base] : []), '--', '.']) ?? '').split('\n'), ...(git(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.']) ?? '').split('\n')].filter(Boolean)
    const files = [...new Set(changed.filter((f) => sc.tests.some((g) => matchGlob(g, f))))].sort()
    return files.flatMap(forFile)
  }
  const open = store.db.prepare("SELECT subject FROM findings WHERE rule='flaky' AND status='open' AND subject LIKE ? ORDER BY subject").all(`${suite}:%`) as { subject: string }[]
  return open.flatMap(({ subject }) => {
    const l = subject.slice(suite.length + 1)
    const t = known.find((x) => x.label === l)
    return t ? [target(suite, l, t.file, false)] : []
  })
}

/** Whether a target failed, passed or did not run, in one run's results (any attempt failing counts). */
/** Whether the target failed or passed in a run; null when the run did not report it. */
export function verdict(store: Store, runId: number, t: HuntTarget): 'failed' | 'passed' | null {
  const rows = store.db.prepare('SELECT r.status, t.file, t.name, t.project FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id=?').all(runId) as { status: TestStatus; file: string; name: string; project: string }[]
  const mine = rows.filter((r) => (t.whole ? r.file === t.file : label(r) === t.test))
  if (mine.some((r) => failedStatus(r.status))) return 'failed'
  return mine.some((r) => r.status === 'passed') ? 'passed' : null
}

/** A provoking condition separates when its fail rate sits clear of the baseline's. */
export function separates(direction: 'provokes' | 'cures' | 'either', c: Tally, b: Tally): 'fails' | 'passes' | null {
  const above = (x: Tally, y: Tally) => x.n > 0 && ((y.k === 0 && x.k >= 2) || (y.n > 0 && wilson(x.k, x.n).low > wilson(y.k, y.n).high))
  const passes = (t: Tally): Tally => ({ k: t.n - t.k, n: t.n })
  if (direction !== 'cures' && above(c, b)) return 'fails'
  if (direction !== 'provokes' && above(passes(c), passes(b))) return 'passes'
  return null
}

interface Ctx {
  root: string
  store: Store
  config: BbyuConfig
  suite: string
  reps: number
  budget: number
  report: HuntReport
  maxWall: number
  deps: HuntDeps
  only?: readonly PerturbName[]
  /** Whole-suite runs per condition: one run serves every file's targets. */
  suiteRuns: Map<string, RunRec[]>
}

interface RunRec {
  runId: number
  reportDir: string
  load: number
  /** The share of CPU periods its own cgroup was throttled in, when it had one. */
  throttled: number | null
}

/**
 * A condition that changes nothing about how the suite normally runs: the
 * test's file alone, or the whole suite in its usual order. Its runs are
 * history (`hunt`), so a flip in them reaches `bbyu flake list`. ExUnit draws a
 * random seed on every run, so a whole-suite ExUnit run with a given seed is
 * an ordinary run too. A bisection step runs part of the suite: a probe.
 */
export function unperturbed(cond: Condition, sc: SuiteConfig): boolean {
  if (cond.label === 'bisect') return false
  if (cond.perturbation === 'baseline') return true
  if (cond.perturbation === 'alone') return !cond.order
  return cond.perturbation === 'shuffle' && sc.runner === 'exunit'
}

const condKey = (x: Condition) => JSON.stringify([x.perturbation, x.label, x.order ?? null, x.seed ?? null, x.env ?? null, x.wrapper ?? null, x.append ?? null, x.template ?? null, x.sandbox ?? false, x.profile?.name ?? null, x.profile?.spec ?? null])

/** Run one condition once for a file's targets; throws BudgetSpent when the next run would pass the budget. */
async function runOnce(c: Ctx, cond: Condition, files: string[]): Promise<RunRec> {
  if (c.report.spent + c.maxWall > c.budget) throw new BudgetSpent()
  const sc = c.config.suites[c.suite]!
  const r = await runSuite(c.root, c.config, c.suite, c.store, { ...runOptions(cond, { root: c.root, config: c.config, files }), purpose: unperturbed(cond, sc) ? 'hunt' : 'probe', label: `${cond.label} (${Math.round(c.report.spent)} s of a budget of ${c.budget} s used)` })
  c.report.runs.push(r.runId)
  c.report.spent += r.wallSeconds
  c.maxWall = Math.max(c.maxWall, r.wallSeconds)
  // A run whose condition the sampler did not see (a GPU that was not busy) is discarded: it is not a pass.
  if (r.unreached) throw new ProbeError(`a hunt run under "${cond.label}" was discarded: condition not reached: ${r.unreached}; see ${path.relative(c.root, r.reportDir)}/beside.log`)
  if (r.status === 'timeout' || r.status === 'error') throw new ProbeError(`a hunt run under "${cond.label}" ${r.status === 'timeout' ? 'timed out' : `produced no report (${r.reportError})`}; see ${path.relative(c.root, r.reportDir)}/output.log${cond.sandbox || cond.perturbation === 'hermetic' ? readOnlyNote(r.reportDir) : ''}`)
  return { runId: r.runId, reportDir: r.reportDir, load: r.loadBefore, throttled: r.environment.throttledShare ?? null }
}

interface Obs {
  tally: Map<string, Tally>
  failRun: Map<string, RunRec>
  passRun: Map<string, RunRec>
  loads: number[]
  /** Throttled shares of the runs that had a cgroup of their own. */
  throttled: number[]
}

const newObs = (): Obs => ({ tally: new Map(), failRun: new Map(), passRun: new Map(), loads: [], throttled: [] })

function record(c: Ctx, obs: Obs, run: RunRec, targets: HuntTarget[], seen: Map<string, number>) {
  obs.loads.push(run.load)
  if (run.throttled !== null) obs.throttled.push(run.throttled)
  for (const t of targets) {
    const v = verdict(c.store, run.runId, t)
    if (!v) continue
    seen.set(t.test, (seen.get(t.test) ?? 0) + 1)
    const x = obs.tally.get(t.test) ?? { k: 0, n: 0 }
    obs.tally.set(t.test, { k: x.k + (v === 'failed' ? 1 : 0), n: x.n + 1 })
    if (v === 'failed' && !obs.failRun.has(t.test)) obs.failRun.set(t.test, run)
    if (v === 'passed' && !obs.passRun.has(t.test)) obs.passRun.set(t.test, run)
  }
}

/**
 * Run a condition up to `reps` times; stop early once every target has failed
 * twice under it. A whole-suite condition reuses the runs an earlier file's
 * hunt made under it: those runs reported this file's targets too.
 */
async function measure(c: Ctx, cond: Condition, file: string, targets: HuntTarget[], seen: Map<string, number>): Promise<Obs> {
  const obs = newObs()
  const shared = cond.scope === 'suite' ? (c.suiteRuns.get(condKey(cond)) ?? []) : null
  if (shared) c.suiteRuns.set(condKey(cond), shared)
  for (let i = 0; i < c.reps; i++) {
    let run: RunRec
    if (shared && i < shared.length) run = shared[i]!
    else {
      run = await runOnce(c, cond, [file])
      shared?.push(run)
    }
    record(c, obs, run, targets, seen)
    if (DIRECTION[cond.perturbation as PerturbName] !== 'cures' && targets.every((t) => (obs.tally.get(t.test)?.k ?? 0) >= 2)) break
  }
  return obs
}

/** What pinning an order dependency found: the file, or why there is none. */
type Pinned = { dependsOn: NonNullable<HuntResult['dependsOn']> } | { none: string }

/**
 * Order: bisect the files before the target to the one it depends on, then
 * look for what that file leaves behind. A victim must also pass with that
 * file run after it: one that fails either way fails in company, whatever the
 * order (CPU or concurrency inside the suite), and is not an order flake.
 */
async function pinOrder(c: Ctx, t: HuntTarget, cond: Condition, kind: 'victim' | 'brittle', allFiles: string[], seen: Map<string, number>): Promise<Pinned> {
  const order = kind === 'victim' ? (cond.order ?? allFiles) : allFiles
  const candidates = order.slice(0, order.indexOf(t.file)).filter((f) => f !== t.file)
  if (!candidates.length) return { none: 'no file runs before it' }
  const once = async (o: string[]) => {
    const x = newObs()
    record(c, x, await runOnce(c, { perturbation: cond.perturbation, label: 'bisect', scope: 'suite', order: o, ...(cond.seed !== undefined ? { seed: cond.seed } : {}) }, []), [t], seen)
    return x.tally.get(t.test) ?? { k: 0, n: 0 }
  }
  const holds = async (subset: string[]) => {
    const x = await once([...subset, t.file])
    return kind === 'victim' ? x.k > 0 : x.k === 0 && x.n > 0
  }
  if (!(await holds(candidates))) return { none: 'running the files before it, then it, did not fail it again' }
  const dep = await bisect(candidates, holds)
  if (!dep) return { none: 'no single file before it fails it' }
  if (kind === 'victim') {
    for (let i = 0; i < 2; i++) if ((await once([t.file, dep])).k > 0) return { none: `it also failed with ${dep} run after it` }
  }
  const tests = knownTests(c.store, c.suite).filter((x) => x.file === dep)
  return { dependsOn: { file: dep, test: tests.length === 1 ? tests[0]!.label : null, kind, resources: await leftBehind(c, dep, t.file) } }
}

/** Files the dependency leaves behind that running the target's own file does not: the pollution snapshot. */
async function leftBehind(c: Ctx, dep: string, own: string): Promise<string[]> {
  const cwd = path.resolve(c.root, c.config.suites[c.suite]!.cwd)
  const diff = async (file: string) => {
    let before
    try {
      before = snapshot(cwd)
    } catch {
      return null
    }
    await runOnce(c, { perturbation: 'baseline', label: 'snapshot', scope: 'files' }, [file])
    return changedPaths(before, snapshot(cwd))
  }
  const control = await diff(own)
  const after = await diff(dep)
  if (!control || !after) return []
  return after.filter((p) => !control.includes(p))
}

/** CPU: the highest quota at which the target still fails, by binary search between the failing quota and 100%. */
async function minimiseQuota(c: Ctx, t: HuntTarget, cond: Condition, seen: Map<string, number>): Promise<number> {
  let lo = cond.quota ?? c.config.flake.cpu_quota
  let hi = 100
  while (hi - lo > 5) {
    const mid = Math.round((lo + hi) / 2)
    const o = newObs()
    for (let i = 0; i < 2 && !(o.tally.get(t.test)?.k ?? 0); i++) record(c, o, await runOnce(c, withQuota(cond, mid, c.config), [t.file]), [t], seen)
    if ((o.tally.get(t.test)?.k ?? 0) > 0) lo = mid
    else hi = mid
  }
  return lo
}

/** The shell command that reruns a condition, as `bbyu flake repro` would. */
export function reproCommand(root: string, config: BbyuConfig, suite: string, cond: Condition, file: string, id: string): string {
  const sc = config.suites[suite]!
  const reportDir = path.join(root, '.bbyu', 'flakes', id, 'repro')
  const o = runOptions(cond, { root, config, files: [file] })
  const cmd = resolveCommand(suite, sc, undefined, reportDir, o.files, o.seed, undefined, o.template)
  const cwd = path.resolve(root, sc.cwd)
  const vars = { ...cmd.env, ...o.profile?.env, ...o.env }
  const command = profileCommand(o.wrap ? o.wrap(cmd.command, { cwd, reportDir }) : cmd.command, o.profile, { root, tree: root, cwd, reportDir, env: vars })
  const env = Object.entries(vars)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ')
  return `cd ${shellQuote(sc.cwd)} && ${env ? env + ' ' : ''}${command}`
}

function keepEvidence(root: string, id: string, fail: RunRec | undefined, pass: RunRec | undefined): HuntResult['evidence'] {
  const dir = path.join(root, '.bbyu', 'flakes', id)
  const keep = (r: RunRec | undefined, name: string) => {
    if (!r) return null
    const to = path.join(dir, name)
    rmSync(to, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    cpSync(r.reportDir, to, { recursive: true })
    return path.relative(root, to)
  }
  return { fail: keep(fail, 'fail'), pass: keep(pass, 'pass') }
}

const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null)

/** The conditions a perturbation runs for this file, or null after noting why it does not run. */
function conditionsHere(c: Ctx, p: PerturbName, file: string, allFiles: string[], loadGated: boolean): Condition[] | null {
  if (c.only && !c.only.includes(p)) {
    c.report.notTried.push({ file, perturbation: p, reason: 'not asked for' })
    return null
  }
  if (loadGated && !MAKES_LOAD.has(p)) {
    c.report.skipped.push({ file, perturbation: p, reason: `host load ${c.report.load.start.toFixed(1)} is above ab.max_load ${c.report.load.max}` })
    return null
  }
  const conds = conditionsFor(p, { suite: c.config.suites[c.suite]!, config: c.config, allFiles, ...(c.deps.which ? { which: c.deps.which } : {}) })
  if (Array.isArray(conds)) return conds
  c.report.skipped.push({ ...conds, file })
  return null
}

/** Hunt one file's targets through the perturbations. */
async function huntFile(c: Ctx, file: string, targets: HuntTarget[], allFiles: string[], loadGated: boolean): Promise<HuntResult[]> {
  const sc = c.config.suites[c.suite]!
  const seen = new Map<string, number>()
  const base = baselineCondition(sc)
  const results = new Map<string, HuntResult>()
  let baseObs = newObs()
  const unknown = (t: HuntTarget): HuntResult => {
    const b = baseObs.tally.get(t.test) ?? { k: 0, n: 0 }
    const n = seen.get(t.test) ?? 0
    return { test: t.test, file, finding: t.finding, class: 'unknown', provoked: false, perturbation: null, condition: null, tally: null, rate: null, interval: null, baseline: b, load: mean(baseObs.loads), fix: null, repro: null, observed: { k: 0, n: 0 }, observations: n, floor: detectionFloor(n), evidence: { fail: null, pass: null } }
  }
  const remaining = (i: number, reason: string) => PERTURBATIONS.slice(i).forEach((p) => c.report.notTried.push({ file, perturbation: p, reason }))
  try {
    baseObs = await measure(c, base, file, targets, seen)
  } catch (e) {
    if (!(e instanceof BudgetSpent)) throw e
    remaining(0, 'budget spent before the baseline finished')
    return targets.map(unknown)
  }
  let pending = [...targets]
  const inSuite = { obs: null as Obs | null }
  for (let i = 0; i < PERTURBATIONS.length; i++) {
    const p = PERTURBATIONS[i]!
    if (!pending.length) {
      remaining(i, 'every target already classed')
      break
    }
    const conds = conditionsHere(c, p, file, allFiles, loadGated)
    if (!conds) continue
    try {
      pending = await perturb(c, { p, conds, file, pending, baseObs, inSuite, allFiles, seen, results })
    } catch (e) {
      // A run with no report or past its timeout loses this perturbation, not the hunt.
      if (e instanceof ProbeError) {
        c.report.skipped.push({ file, perturbation: p, reason: e.message })
        continue
      }
      if (!(e instanceof BudgetSpent)) throw e
      remaining(i, 'budget spent')
      break
    }
  }
  return targets.map((t) => results.get(t.test) ?? unknown(t))
}

interface Perturb {
  p: PerturbName
  conds: Condition[]
  file: string
  pending: HuntTarget[]
  baseObs: Obs
  /** The whole suite in its usual order, once measured for this file: what a shuffled order is compared with. */
  inSuite: { obs: Obs | null }
  allFiles: string[]
  seen: Map<string, number>
  results: Map<string, HuntResult>
}

/**
 * Run one perturbation's conditions on the targets still open; class those it
 * separates. Returns the rest. A shuffled order is compared with the whole
 * suite in its usual order, not with the file alone: a test that fails only in
 * company fails in both, and that is not order.
 */
async function perturb(c: Ctx, x: Perturb): Promise<HuntTarget[]> {
  if (x.p === 'quota-vs-cores') return quotaVsCores(c, x)
  let pending = x.pending
  for (const cond of x.conds) {
    const obs = await measure(c, cond, x.file, pending, x.seen)
    if (x.p === 'alone') x.inSuite.obs = obs
    for (const t of [...pending]) {
      const tally = obs.tally.get(t.test) ?? { k: 0, n: 0 }
      const inSuite = x.p === 'shuffle' ? x.inSuite.obs?.tally.get(t.test) : undefined
      const b = inSuite?.n ? inSuite : (x.baseObs.tally.get(t.test) ?? { k: 0, n: 0 })
      const how = separates(DIRECTION[x.p], tally, b)
      if (!how) continue
      pending = pending.filter((y) => y !== t)
      x.results.set(t.test, await classify(c, { t, p: x.p, cond, how, tally, b, obs, baseObs: x.baseObs, allFiles: x.allFiles, seen: x.seen }))
    }
    if (!pending.length) break
  }
  return pending
}

/**
 * The quota against the same number of whole cores. Failing under the quota
 * (clear of the baseline, or at all while throttled in more than
 * flake.oversub_min of its periods) and not under the cores is
 * `oversubscribed`: something sizes itself from the host's core count. Failing
 * under the cores too is `async-wait`: too little CPU, however it is given.
 */
async function quotaVsCores(c: Ctx, x: Perturb): Promise<HuntTarget[]> {
  const quota = x.conds.find((q) => q.pair === 'quota')!
  const cores = x.conds.find((q) => q.pair === 'cores')!
  const q = await measure(c, quota, x.file, x.pending, x.seen)
  const k = await measure(c, cores, x.file, x.pending, x.seen)
  const throttled = q.throttled.length ? q.throttled.reduce((a, b) => a + b, 0) / q.throttled.length : 0
  let pending = x.pending
  for (const t of x.pending) {
    const v = pairVerdict(c, t, x.baseObs, { cond: quota, obs: q }, { cond: cores, obs: k }, throttled)
    if (!v) continue
    pending = pending.filter((y) => y !== t)
    x.results.set(t.test, await classify(c, { t, p: x.p, how: 'fails', baseObs: x.baseObs, allFiles: x.allFiles, seen: x.seen, ...v }))
  }
  return pending
}

/** One target's verdict from the pair: the class, the condition that reproduces it, and its tallies; null when neither separated. */
function pairVerdict(c: Ctx, t: HuntTarget, baseObs: Obs, quota: { cond: Condition; obs: Obs }, cores: { cond: Condition; obs: Obs }, throttled: number) {
  const b = baseObs.tally.get(t.test) ?? { k: 0, n: 0 }
  const qt = quota.obs.tally.get(t.test) ?? { k: 0, n: 0 }
  const kt = cores.obs.tally.get(t.test) ?? { k: 0, n: 0 }
  const underQuota = separates('provokes', qt, b) === 'fails' || (qt.k > 0 && throttled * 100 > c.config.flake.oversub_min)
  const underCores = separates('provokes', kt, b) === 'fails'
  if (!underQuota && !underCores) return null
  const at = underQuota ? { ...quota, tally: qt } : { ...cores, tally: kt }
  if (underCores) return { cls: 'async-wait' as const, cond: at.cond, tally: at.tally, obs: at.obs, b }
  const note = `fails ${qt.k}/${qt.n} under ${quota.cond.label} (throttled in ${Math.round(throttled * 100)}% of CPU periods) and ${kt.k}/${kt.n} on ${cores.cond.label}`
  return { cls: 'oversubscribed' as const, cond: at.cond, tally: at.tally, obs: at.obs, b, note }
}

interface Classify {
  /** The class, when the perturbation's own (CLASS_OF) is not the answer. */
  cls?: Exclude<CauseClass, 'unknown'>
  /** Said with the class. */
  note?: string
  t: HuntTarget
  p: PerturbName
  cond: Condition
  how: 'fails' | 'passes'
  tally: Tally
  b: Tally
  obs: Obs
  baseObs: Obs
  allFiles: string[]
  seen: Map<string, number>
}

/** What classing found beyond the class: an order dependency, a quota, or why a victim is not order. */
interface Pinning {
  out: Partial<HuntResult>
  repro: Condition
  notOrder: string | null
}

/** Order: pin the file a victim or brittle test depends on. CPU: the highest quota it still fails at. */
async function pin(c: Ctx, x: Classify, repro: Condition): Promise<Pinning> {
  const { t, p, how } = x
  const r: Pinning = { out: {}, repro, notOrder: null }
  try {
    if (CLASS_OF[p] === 'order') {
      const kind = how === 'fails' ? 'victim' : 'brittle'
      const pinned = await pinOrder(c, t, x.cond, kind, x.allFiles, x.seen)
      if ('dependsOn' in pinned) {
        r.out.dependsOn = pinned.dependsOn
        if (kind === 'victim') r.repro = { ...x.cond, label: `${pinned.dependsOn.file} then ${t.file}`, order: [pinned.dependsOn.file, t.file] }
      } else if (kind === 'victim') r.notOrder = pinned.none
    }
    if (p === 'cpu-quota' && how === 'fails') {
      r.out.quota = await minimiseQuota(c, t, x.cond, x.seen)
      r.repro = withQuota(x.cond, r.out.quota, c.config)
    }
  } catch (e) {
    if (!(e instanceof BudgetSpent)) throw e
    if (CLASS_OF[p] === 'order' && how === 'fails' && !r.out.dependsOn) r.notOrder = 'the budget ran out before a file was pinned'
  }
  return r
}

/**
 * Name the class, minimise where cheap, and pick the condition the repro runs.
 * A victim no file pins fails in company, not after anything: it stays
 * unknown, with a note and the condition it failed under.
 */
async function classify(c: Ctx, x: Classify): Promise<HuntResult> {
  const { t, p, how } = x
  const cls = x.cls ?? CLASS_OF[p]
  // A condition that cures the failure leaves the baseline as the one that reproduces it.
  const tally = how === 'fails' ? x.tally : x.b
  const fail = how === 'fails' ? x.obs.failRun.get(t.test) : x.baseObs.failRun.get(t.test)
  const pass = how === 'fails' ? x.baseObs.passRun.get(t.test) : x.obs.passRun.get(t.test)
  const loads = how === 'fails' ? x.obs.loads : x.baseObs.loads
  const { out, repro, notOrder } = await pin(c, x, how === 'fails' ? x.cond : baselineCondition(c.config.suites[c.suite]!))
  const sc = c.config.suites[c.suite]!
  const n = x.seen.get(t.test) ?? 0
  const common = {
    test: t.test,
    file: t.file,
    finding: t.finding,
    provoked: false,
    perturbation: p,
    condition: repro,
    tally,
    rate: tally.n ? tally.k / tally.n : null,
    interval: tally.n ? wilson(tally.k, tally.n) : null,
    baseline: x.b,
    load: mean(loads),
    repro: reproCommand(c.root, c.config, c.suite, repro, t.file, t.finding),
    observed: { k: 0, n: 0 },
    observations: n,
    floor: detectionFloor(n),
    evidence: keepEvidence(c.root, t.finding, fail, pass),
  }
  if (notOrder) {
    const against = p === 'shuffle' ? 'in its usual order' : 'alone'
    return { ...common, class: 'unknown', fix: null, note: `fails in the whole suite (${tally.k}/${tally.n}) against ${x.b.k}/${x.b.n} ${against}; ${notOrder}: CPU or concurrency inside the suite, not order` }
  }
  const need = out.dependsOn?.kind === 'brittle' ? 'data' : CLASS_NEED[cls]
  return { ...common, ...out, class: cls, fix: need ? probeFix(sc, need, NEUTRAL_FIX[cls]) : NEUTRAL_FIX[cls], ...(x.note ? { note: x.note } : {}) }
}

/** Hunt the targets of one suite. */
export async function huntFlakes(root: string, store: Store, given: BbyuConfig, suite: string, opts: HuntOptions = {}, deps: HuntDeps = {}): Promise<HuntReport> {
  if (!given.suites[suite]) throw new ProbeError(`no suite ${suite} in config`)
  // Every run of the hunt, and every repro, in one image (docs/FLAKINESS.md 14.5).
  const config = pinnedConfig(root, given)
  const targets = resolveTargets(root, store, config, suite, opts)
  const load = (deps.load ?? (() => os.loadavg()[0]!))()
  const report: HuntReport = { suite, budget: opts.budget ?? config.flake.budget, spent: 0, load: { start: Math.round(load * 100) / 100, max: config.ab.max_load }, runs: [], results: [], skipped: [], notTried: [], alsoFailed: [] }
  const c: Ctx = { root, store, config, suite, reps: opts.reps ?? config.flake.reps, budget: report.budget, report, maxWall: 0, deps, suiteRuns: new Map(), ...(opts.only ? { only: opts.only } : {}) }
  const release = holdSuite(root, suite)
  try {
    await huntAll(c, targets, load)
  } finally {
    release()
  }
  storeHunt(store, report)
  return report
}

async function huntAll(c: Ctx, targets: HuntTarget[], load: number): Promise<void> {
  const { root, store, config, suite, report } = c
  const sc = config.suites[suite]!
  const allFiles = [...new Set(knownTests(store, suite).map((t) => t.file))].sort()
  const byFile = new Map<string, HuntTarget[]>()
  for (const t of targets) byFile.set(t.file, [...(byFile.get(t.file) ?? []), t])
  const found: HuntResult[] = []
  for (const [file, ts] of [...byFile].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const files = allFiles.includes(file) ? allFiles : [...allFiles, file].sort()
    found.push(...(await huntFile(c, file, ts, files, load > config.ab.max_load)))
  }
  // The hunt's unperturbed runs are history now: a flip in them is not provoked.
  const history = new Set(analyzeFlakes(store, suite, { clusterDistance: config.flake.cluster_distance }).flaky.map((f) => f.test))
  const seen = observeAll(store, report, targets)
  for (const r of found) {
    const inHistory = history.has(r.test) || (r.test === r.file && [...history].some((h) => h.startsWith(`${r.file} › `)))
    const observed = seen.get(r.test) ?? { k: 0, n: 0 }
    report.results.push({ ...r, provoked: r.class !== 'unknown' && !inHistory, observed, observations: observed.n, floor: detectionFloor(observed.n), hash: fileHash(path.resolve(root, sc.cwd, r.file)) })
  }
}

interface Seen {
  status: TestStatus
  file: string
  message: string | null
}

type RunSeen = { runId: number; m: Map<string, Seen> }

/** Each run's results by test label; any attempt failing counts, as in verdict(). */
function readRuns(store: Store, runs: number[]): RunSeen[] {
  const q = store.db.prepare('SELECT r.status, r.message, t.file, t.name, t.project FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id=?')
  return runs.map((runId) => {
    const m = new Map<string, Seen>()
    for (const row of q.all(runId) as { status: TestStatus; message: string | null; file: string; name: string; project: string }[]) {
      const prev = m.get(label(row))
      if (!prev || (failedStatus(row.status) && !failedStatus(prev.status))) m.set(label(row), { status: row.status, file: row.file, message: row.message })
    }
    return { runId, m }
  })
}

const reported = (s: TestStatus) => failedStatus(s) || s === 'passed'

/** Tests that are not targets but failed in the hunt's runs. */
function alsoFailed(perRun: RunSeen[], isTarget: (l: string, file: string) => boolean): AlsoFailed[] {
  const also = new Map<string, AlsoFailed>()
  for (const { runId, m } of perRun) {
    for (const [l, v] of m) {
      if (isTarget(l, v.file) || !reported(v.status)) continue
      const a = also.get(l) ?? { test: l, file: v.file, tally: { k: 0, n: 0 }, runs: [], message: null }
      a.tally.n++
      if (failedStatus(v.status)) {
        a.tally.k++
        a.runs.push(runId)
        a.message ??= v.message
      }
      also.set(l, a)
    }
  }
  return [...also.values()].filter((a) => a.tally.k > 0).sort((a, b) => b.tally.k - a.tally.k || (a.test < b.test ? -1 : 1))
}

/**
 * Read every run of the hunt once: each target's tally over all of them,
 * whichever file was being hunted, and the tests that are not targets but
 * failed (report.alsoFailed).
 */
function observeAll(store: Store, report: HuntReport, targets: HuntTarget[]): Map<string, Tally> {
  const perRun = readRuns(store, report.runs)
  const mineOf = (t: HuntTarget) => (l: string, v: Seen) => (t.whole ? v.file === t.file : l === t.test)
  const tally = new Map<string, Tally>()
  for (const t of targets) {
    const x = { k: 0, n: 0 }
    const mine = mineOf(t)
    for (const { m } of perRun) {
      const st = [...m].filter(([l, v]) => mine(l, v)).map(([, v]) => v.status)
      if (st.some(failedStatus)) x.k++
      if (st.some(reported)) x.n++
    }
    tally.set(t.test, x)
  }
  report.alsoFailed = alsoFailed(perRun, (l, file) => targets.some((t) => mineOf(t)(l, { status: 'passed', file, message: null })))
  return tally
}

/** Keep the hunt as a probe record and as the `flaky` finding of each classed test. */
function storeHunt(store: Store, r: HuntReport) {
  saveProbe(store, 'flake', r.suite, r)
  const found: MeasuredFinding[] = r.results
    .filter((x) => x.class !== 'unknown')
    .map((x) => ({
      rule: 'flaky',
      subject: x.test,
      file: x.file,
      value: Math.round((x.rate ?? 0) * 1000) / 1000,
      severity: x.provoked ? 'low' : 'medium',
      message: `${x.class}${x.provoked ? ' (provoked: seen only under a perturbation, never as a flip in history)' : ''}: fails ${x.tally!.k}/${x.tally!.n} under ${x.condition!.label}, against ${x.baseline.k}/${x.baseline.n} in the baseline; bbyu flake repro ${x.finding}`,
      fix: x.fix ?? '',
    }))
  upsertMeasured(store, r.suite, found)
}

const pct = (x: number) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`

const firstLine = (m: string) => {
  const l = m.split('\n').find((x) => x.trim()) ?? ''
  return l.length > 160 ? `${l.slice(0, 157)}...` : l.trim()
}

function formatUnknown(x: HuntResult): string[] {
  if (!x.observations) return [`  ${x.test}: not run: the budget was spent before any run reached it`]
  if (x.note) return [`  ${x.test}: unknown, ${x.note}`, `    repro: bbyu flake repro ${x.finding}`, `           ${x.repro}`]
  const what = x.observed.k
    ? `failed ${x.observed.k} of ${x.observed.n} runs of this hunt, and no condition separated it`
    : 'no flake reproduced'
  return [`  ${x.test}: unknown, ${what}; over ${x.observations} runs a fail rate above ${pct(x.floor)} would have shown with 95% probability`]
}

function formatClassed(x: HuntResult): string[] {
  const L = [`  ${x.test}: ${x.class}${x.provoked ? ' (provoked)' : ''}, fails ${x.tally!.k}/${x.tally!.n} [${pct(x.interval!.low)}–${pct(x.interval!.high)}] under ${x.condition!.label}; baseline ${x.baseline.k}/${x.baseline.n}; load ${x.load ?? '?'}`]
  if (x.dependsOn) {
    const who = x.dependsOn.test ?? `a test in ${x.dependsOn.file}`
    L.push(`    ${x.dependsOn.kind === 'victim' ? `polluter: ${who}` : `state-setter: ${who} (fails alone)`}; ${x.dependsOn.resources.length ? `leaves behind: ${x.dependsOn.resources.join(', ')}` : 'leaves no file behind (the shared state is in memory)'}`)
  }
  if (x.quota !== undefined) L.push(`    fails at CPUQuota=${x.quota}% and below`)
  if (x.note) L.push(`    ${x.note}`)
  L.push(`    fix: ${x.fix}`, `    repro: bbyu flake repro ${x.finding}`, `           ${x.repro}`)
  return L
}

export function formatHunt(r: HuntReport): string {
  const L = [`${r.suite}: flake hunt, ${r.runs.length} runs, ${r.spent.toFixed(1)} s of a ${r.budget} s budget, host load ${r.load.start}`]
  if (!r.results.length) L.push('  no targets: no open flaky finding, and no --tests or --changed')
  for (const x of r.results) L.push(...(x.class === 'unknown' ? formatUnknown(x) : formatClassed(x)))
  for (const a of r.alsoFailed) L.push(`  also failed (not a target): ${a.test}: ${a.tally.k} of ${a.tally.n} runs (runs ${a.runs.map((n) => `#${n}`).join(', ')})${a.message ? `: ${firstLine(a.message)}` : ''}`)
  const byReason = new Map<string, string[]>()
  for (const s of r.skipped) byReason.set(`skipped: ${s.reason}`, [...new Set([...(byReason.get(`skipped: ${s.reason}`) ?? []), s.perturbation])])
  for (const n of r.notTried) byReason.set(`not tried (${n.reason})`, [...new Set([...(byReason.get(`not tried (${n.reason})`) ?? []), n.perturbation])])
  for (const [why, ps] of byReason) L.push(`  ${why}: ${ps.join(', ')}`)
  return L.join('\n') + '\n'
}

/** The latest hunt result for a finding id. */
export function huntResult(store: Store, id: string): { suite: string; result: HuntResult; runs: number[]; at: number } | null {
  const rows = store.db.prepare("SELECT suite, at, record FROM probes WHERE kind='flake' ORDER BY id DESC").all() as { suite: string; at: number; record: string }[]
  for (const row of rows) {
    const report = JSON.parse(row.record) as HuntReport
    const hit = report.results.find((x) => x.finding === id && x.condition)
    if (hit) return { suite: row.suite, result: hit, runs: report.runs, at: Number(row.at) }
  }
  return null
}

export interface ReproReport {
  finding: string
  test: string
  class: CauseClass
  condition: Condition
  command: string
  runs: number[]
  tally: Tally
  rate: number
  interval: { low: number; high: number }
}

/** Rerun a hunt's repro condition `reps` times. */
export async function reproFlake(root: string, store: Store, given: BbyuConfig, id: string, reps: number): Promise<ReproReport> {
  const hit = huntResult(store, id)
  if (!hit) throw new ProbeError(`no hunt result with a repro for ${id}; run bbyu flake hunt first`)
  const config = pinnedConfig(root, given)
  const { suite, result } = hit
  const cond = result.condition!
  const t: HuntTarget = { test: result.test, file: result.file, whole: result.test === result.file, finding: id }
  const runs: number[] = []
  let k = 0
  let n = 0
  for (let i = 0; i < reps; i++) {
    const r = await runSuite(root, config, suite, store, runOptions(cond, { root, config, files: [result.file] }))
    runs.push(r.runId)
    const v = verdict(store, r.runId, t)
    if (v) n++
    if (v === 'failed') k++
  }
  return { finding: id, test: result.test, class: result.class, condition: cond, command: reproCommand(root, config, suite, cond, result.file, id), runs, tally: { k, n }, rate: n ? k / n : 0, interval: wilson(k, n) }
}

export function formatRepro(r: ReproReport): string {
  return [`${r.test}: ${r.class} under ${r.condition.label}`, `  failed ${r.tally.k} of ${r.tally.n} runs (${pct(r.rate)}, 95% CI ${pct(r.interval.low)}–${pct(r.interval.high)})`, `  ${r.command}`].join('\n') + '\n'
}
