import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { findConfigFile, loadConfig, type BbyuConfig, type LintSourceConfig, type SuiteConfig } from '../core/config.js'
import { git } from '../core/git.js'
import type { RunStatus, TestStatus } from '../core/model.js'
import { bootstrapRatioOfMedians, median, type RatioEstimate } from '../core/stats.js'
import { runSuite } from '../runners/run.js'
import { applyWorkingChanges, createWorktree, removeWorktree, untrackedFiles } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { measureKillAxis } from '../mutate/kaxis.js'
import { MutateError } from '../mutate/generate.js'
import type { Exec } from '../ingest/lint.js'
import { codeChanges, suiteTestChanges } from './code.js'
import { isSupportFile } from './diff.js'
import { measureLintAxis } from './laxis.js'
import { countCases, formatOrderScore, measureReplayAxis, ReplayError, type OrderScore } from './replay.js'
import { flakesAxis, outcomesAxis, testKey, unmeasuredAxis, type Axis, type AxisResult, type Outcomes } from './axes.js'

export class AbError extends Error {
  override name = 'AbError'
}

export type ArmLabel = 'A' | 'B'

export interface ArmSpec {
  label: ArmLabel
  /** A git ref, or null for the working tree (HEAD plus uncommitted changes). */
  ref: string | null
  variant: string | null
}

/** `ref[@variant]`; an empty ref (`@slow`) means the working tree. */
export function parseArm(label: ArmLabel, spec: string): ArmSpec {
  const at = spec.lastIndexOf('@')
  const ref = at >= 0 ? spec.slice(0, at) : spec
  const variant = at >= 0 ? spec.slice(at + 1) : ''
  return { label, ref: ref === '' || ref === 'WORKTREE' ? null : ref, variant: variant || null }
}

export function describeArm(a: ArmSpec, commit: string | null): string {
  const where = a.ref === null ? 'working tree' : /^[0-9a-f]{40}$/.test(a.ref) ? a.ref.slice(0, 7) : a.ref
  const sha = commit && where !== commit.slice(0, 7) ? ` (${commit.slice(0, 7)})` : ''
  return `${where}${sha}${a.variant ? `@${a.variant}` : ''}`
}

/** The default branch: origin's HEAD if known, else main, else master. */
export function defaultBranch(root: string): string | null {
  const remote = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (remote) return remote
  for (const b of ['main', 'master']) if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return b
  return null
}

/** Arm A's default: the merge-base of HEAD with the default branch. */
export function defaultBaseRef(root: string): string {
  const branch = defaultBranch(root)
  const base = branch ? git(root, ['merge-base', 'HEAD', branch]) : null
  if (!base) throw new AbError('cannot find a merge-base with the default branch; pass --a <ref>')
  return base
}

/** Files that differ between the two arms, relative to the repo root. */
export function changedFiles(root: string, a: ArmSpec, b: ArmSpec): string[] {
  const out = new Set<string>()
  const diff = (args: string[]) => {
    const s = execFileSync('git', ['diff', '--name-only', '-z', ...args], { cwd: root, encoding: 'utf8' })
    for (const f of s.split('\0').filter(Boolean)) out.add(f)
  }
  if (a.ref !== null && b.ref !== null) diff([a.ref, b.ref])
  else if (a.ref !== null || b.ref !== null) {
    diff([(a.ref ?? b.ref)!])
    for (const f of untrackedFiles(root)) out.add(f)
  }
  return [...out].sort()
}

/** What one repetition produced. */
export interface RepResult {
  runId: number | null
  status: RunStatus
  wallSeconds: number
  cpuSeconds: number | null
  /** Sum of per-test seconds. */
  testSeconds: number
  outcomes: Outcomes
}

export interface PreparedArm {
  spec: ArmSpec
  tree: string
  commit: string | null
  config: BbyuConfig
}

export type RepRunner = (arm: PreparedArm, info: { cold: boolean; rep: number; experimentId: number }) => Promise<RepResult>

export interface RepRecord {
  arm: ArmLabel
  rep: number
  cold: boolean
  skipped: boolean
  load: number
  reason?: string
  result?: RepResult
}

export interface SpeedReport {
  A: ArmSpeed
  B: ArmSpeed
  /** median(A wall) / median(B wall) over paired warm repetitions; above 1 means B is faster. */
  estimate: RatioEstimate | null
  threshold: number
  faster: boolean
}

export interface ArmSpeed {
  cold: number | null
  walls: number[]
  medianWall: number | null
  medianTestSeconds: number | null
  medianCpu: number | null
}

export type Verdict = 'same-quality-faster' | 'same-quality-not-faster' | 'quality-lost' | 'inconclusive' | 'speed-only'

export interface ExperimentRecord {
  id: number
  suite: string
  arms: Record<ArmLabel, { spec: string; ref: string | null; variant: string | null; commit: string | null }>
  protocol: { reps: number; maxLoad: number; minGain: number; seed: number; maxRetries: number; skipped: number; allowCodeDiff: boolean; codeChanges: string[] }
  conditions: { cores: number; loads: number[] }
  speed: SpeedReport
  axes: AxisResult[]
  verdict: Verdict
  reason: string
  exitCode: number
  reps: { arm: ArmLabel; rep: number; cold: boolean; skipped: boolean; load: number; runId: number | null; wall: number | null; status: string | null; reason?: string }[]
}

export interface AbOptions {
  suite: string
  a: ArmSpec
  b: ArmSpec
  reps?: number
  seed?: number
  speedOnly?: boolean
  allowCodeDiff?: boolean
  keepWorktrees?: boolean
  timeoutSeconds?: number
  /** Injected for tests; defaults read the real machine. */
  load?: () => number
  sleep?: (ms: number) => Promise<void>
  runRep?: RepRunner
  /** Axes supplied by the caller (tests, or R from replay). A supplied K replaces the mutant run. */
  axes?: Axis[]
  /** Measure K by running the frozen mutant set (default true; off with --speed-only). */
  kills?: boolean
  /** Measure R by replaying the recorded fixes in each arm (default true, when any case is recorded). */
  replay?: boolean
  /** Runs the lint sources for L; injected for tests. */
  exec?: Exec
}

/** The default repetition runner: `runSuite` in the arm's worktree. */
export function suiteRepRunner(root: string, suite: string, store: Store, timeoutSeconds?: number): RepRunner {
  return async (arm, info) => {
    const r = await runSuite(root, arm.config, suite, store, { tree: arm.tree, variant: arm.spec.variant ?? undefined, experimentId: info.experimentId, timeoutSeconds })
    return { runId: r.runId, status: r.status, wallSeconds: r.wallSeconds, cpuSeconds: r.cpuSeconds, ...observedOutcomes(store, r.runId) }
  }
}

/** A run's outcome per test (final attempt) and its summed test time. */
export function observedOutcomes(store: Store, runId: number): { outcomes: Outcomes; testSeconds: number } {
  const rows = store.db
    .prepare('SELECT t.file, t.name, t.project, r.status, r.seconds FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id = ? ORDER BY r.test_id, r.attempt')
    .all(runId) as { file: string; name: string; project: string; status: TestStatus; seconds: number }[]
  const outcomes: Outcomes = new Map()
  let testSeconds = 0
  for (const r of rows) {
    outcomes.set(testKey(r.file, r.name, r.project), r.status)
    testSeconds += r.seconds
  }
  return { outcomes, testSeconds }
}

/** The ABBA order: pair i runs A then B when i is even, B then A when odd. */
export function interleave(reps: number): { arm: ArmLabel; rep: number }[] {
  const out: { arm: ArmLabel; rep: number }[] = []
  for (let i = 1; i <= reps; i++) {
    const pair: ArmLabel[] = i % 2 === 1 ? ['A', 'B'] : ['B', 'A']
    for (const arm of pair) out.push({ arm, rep: i })
  }
  return out
}

function armConfig(root: string, tree: string): BbyuConfig {
  return findConfigFile(tree) ? loadConfig(tree).config : loadConfig(root).config
}

interface Setup {
  suite: SuiteConfig
  reps: number
  seed: number
  maxLoad: number
  minGain: number
  maxRetries: number
  commits: Record<ArmLabel, string | null>
  code: string[]
  /** Test files that differ between the arms: what L lints. */
  tests: string[]
  lintSources: LintSourceConfig[]
}

/** Resolve refs and variants, and refuse arms whose non-test code differs. */
function setup(root: string, opts: AbOptions): Setup {
  const cfg = loadConfig(root).config
  const suite = cfg.suites[opts.suite]
  if (!suite) throw new AbError(`no suite ${opts.suite} in config`)
  const resolve = (spec: ArmSpec) => (spec.ref === null ? git(root, ['rev-parse', 'HEAD']) : git(root, ['rev-parse', '--verify', `${spec.ref}^{commit}`]))
  const commits = { A: resolve(opts.a), B: resolve(opts.b) }
  for (const sp of [opts.a, opts.b]) {
    if (sp.ref !== null && !commits[sp.label]) throw new AbError(`arm ${sp.label}: unknown ref ${sp.ref}`)
    if (sp.variant && !suite.variants[sp.variant]) throw new AbError(`arm ${sp.label}: suite ${opts.suite} has no variant ${sp.variant}`)
  }
  const changed = changedFiles(root, opts.a, opts.b)
  const code = codeChanges(changed, suite)
  if (code.length && !opts.allowCodeDiff) {
    throw new AbError(
      `the arms differ in non-test files, so the experiment would not isolate the suite (PLAN 4.5):\n${code.map((f) => `  ${f}`).join('\n')}\n` +
        `Set the suite's code globs if these are test support, or pass --allow-code-diff.`,
    )
  }
  const { max_load: maxLoad, min_gain: minGain, max_retries: maxRetries } = cfg.ab
  return { suite, reps: opts.reps ?? cfg.ab.reps, seed: opts.seed ?? cfg.ab.seed, maxLoad, minGain, maxRetries, commits, code, tests: [...new Set([...suiteTestChanges(changed, suite), ...changed.filter((f) => isSupportFile(f, cfg))])].sort(), lintSources: cfg.lint_sources }
}

/** Cold run per arm, then the interleaved repetitions, each behind the load gate. */
async function execute(
  arms: Record<ArmLabel, PreparedArm>,
  st: Setup,
  expId: number,
  run: RepRunner,
  load: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<{ records: RepRecord[]; skipped: number; noise: string | null }> {
  const records: RepRecord[] = []
  let skipped = 0
  const schedule = [{ arm: 'A' as ArmLabel, rep: 0, cold: true }, { arm: 'B' as ArmLabel, rep: 0, cold: true }, ...interleave(st.reps).map((x) => ({ ...x, cold: false }))]
  for (const step of schedule) {
    let l = load()
    while (l > st.maxLoad) {
      records.push({ ...step, skipped: true, load: l, reason: `load ${l.toFixed(2)} above ab.max_load ${st.maxLoad}` })
      skipped++
      if (skipped > st.maxRetries) return { records, skipped, noise: `${skipped} repetitions started above ab.max_load ${st.maxLoad}; gave up after ab.max_retries ${st.maxRetries}` }
      await sleep(Math.min(60_000, 2_000 * skipped))
      l = load()
    }
    records.push({ ...step, skipped: false, load: l, result: await run(arms[step.arm], { cold: step.cold, rep: step.rep, experimentId: expId }) })
  }
  return { records, skipped, noise: null }
}

const unusable = (r: RepRecord) => r.result!.status === 'error' || r.result!.status === 'timeout'

/** K is always required; R once a replay case is recorded; then O, F, L (required once a lint source is configured) and any extra axes. */
function axesFor(store: Store, suite: string, lintSources: LintSourceConfig[], extra: Axis[] = []): Axis[] {
  const replayCases = countCases(store, suite)
  const byId = new Map(extra.map((ax) => [ax.id, ax]))
  const k = byId.get('K') ?? unmeasuredAxis('K', true, 'not measured: no frozen mutant set was run for this experiment')
  const r = replayCases > 0 || byId.has('R') ? [byId.get('R') ?? unmeasuredAxis('R', true, `not measured: ${replayCases} replay case(s) are recorded but were not run`)] : []
  const l = byId.get('L') ?? (lintSources.length ? unmeasuredAxis('L', true, 'not measured: the lint sources were not run for this experiment') : unmeasuredAxis('L', false, 'not measured: no lint_sources configured'))
  return [k, ...r, outcomesAxis, flakesAxis, l, ...extra.filter((ax) => !['K', 'R', 'L'].includes(ax.id))]
}

/** Run the experiment (PLAN 4.3), evaluate the axes (4.2) and give the verdict (4.4). */
export async function runExperiment(root: string, store: Store, opts: AbOptions): Promise<ExperimentRecord> {
  const st = setup(root, opts)
  const expId = Number(
    store.db
      .prepare('INSERT INTO experiments(suite, arm_a, arm_b, started_at) VALUES(?,?,?,?)')
      .run(opts.suite, JSON.stringify({ ...opts.a, commit: st.commits.A }), JSON.stringify({ ...opts.b, commit: st.commits.B }), Date.now()).lastInsertRowid,
  )
  const trees: string[] = []
  const prepare = (spec: ArmSpec): PreparedArm => {
    const dir = createWorktree(root, spec.ref ?? 'HEAD', `exp-${expId}-${spec.label.toLowerCase()}`)
    trees.push(dir)
    if (spec.ref === null) applyWorkingChanges(root, dir)
    return { spec, tree: dir, commit: st.commits[spec.label], config: armConfig(root, dir) }
  }
  let run: Awaited<ReturnType<typeof execute>>
  let measured: Axis[] = []
  try {
    const arms = { A: prepare(opts.a), B: prepare(opts.b) }
    run = await execute(arms, st, expId, opts.runRep ?? suiteRepRunner(root, opts.suite, store, opts.timeoutSeconds), opts.load ?? (() => os.loadavg()[0]), opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))
    if (!opts.speedOnly && !run.noise) measured = await measureAxes(root, store, opts, expId, arms, st)
  } finally {
    if (!opts.keepWorktrees) for (const t of trees) removeWorktree(root, t)
  }

  const done = run.records.filter((r) => !r.skipped && r.result)
  const broken = done.filter(unusable)
  const noise = run.noise ?? (broken.length ? `${broken.length} repetition(s) produced no usable report (${broken.map((r) => `${r.arm}${r.rep}: ${r.result!.status}`).join(', ')})` : null)
  const speed = speedReport(done, st.minGain, st.seed)
  const observe = (label: ArmLabel) => ({ reps: done.filter((r) => r.arm === label && !unusable(r)).map((r) => r.result!.outcomes) })
  const results = axesFor(store, opts.suite, st.lintSources, [...measured, ...(opts.axes ?? [])]).map((ax) => ax.evaluate({ suite: opts.suite, a: observe('A'), b: observe('B') }))
  const { verdict, reason } = decide(results, speed, noise, !!opts.speedOnly)
  const record: ExperimentRecord = {
    id: expId,
    suite: opts.suite,
    arms: {
      A: { spec: describeArm(opts.a, st.commits.A), ref: opts.a.ref, variant: opts.a.variant, commit: st.commits.A },
      B: { spec: describeArm(opts.b, st.commits.B), ref: opts.b.ref, variant: opts.b.variant, commit: st.commits.B },
    },
    protocol: { reps: st.reps, maxLoad: st.maxLoad, minGain: st.minGain, seed: st.seed, maxRetries: st.maxRetries, skipped: run.skipped, allowCodeDiff: !!opts.allowCodeDiff, codeChanges: st.code },
    conditions: { cores: os.availableParallelism(), loads: run.records.map((r) => r.load) },
    speed,
    axes: results,
    verdict,
    reason,
    exitCode: verdict === 'same-quality-faster' ? 0 : verdict === 'speed-only' && speed.faster ? 3 : 1,
    reps: run.records.map((r) => ({
      arm: r.arm,
      rep: r.rep,
      cold: r.cold,
      skipped: r.skipped,
      load: r.load,
      runId: r.result?.runId ?? null,
      wall: r.result?.wallSeconds ?? null,
      status: r.result?.status ?? null,
      ...(r.reason ? { reason: r.reason } : {}),
    })),
  }
  saveRecord(store, record)
  return record
}

/** The axes that need runs of their own: K (mutants), R (replay cases) and L (lint sources), unless the caller supplied them. */
async function measureAxes(root: string, store: Store, opts: AbOptions, expId: number, arms: Record<ArmLabel, PreparedArm>, st: Setup): Promise<Axis[]> {
  const given = new Set((opts.axes ?? []).map((ax) => ax.id))
  const out: Axis[] = []
  if (opts.kills !== false && !given.has('K')) out.push(await killAxis(root, store, opts.suite, expId, arms, st))
  if (opts.replay !== false && !given.has('R') && countCases(store, opts.suite)) out.push(await replayAxis(root, store, opts.suite, expId, arms, opts.timeoutSeconds))
  if (!given.has('L')) out.push(measureLintAxis(st.lintSources, { dir: arms.A.tree, files: st.tests }, { dir: arms.B.tree, files: st.tests }, opts.exec))
  return out
}

/** K from the frozen mutant set; a failure to measure leaves K unmeasured, with the reason. */
async function killAxis(root: string, store: Store, suite: string, expId: number, arms: Record<ArmLabel, PreparedArm>, st: Setup): Promise<Axis> {
  const src = (p: PreparedArm) => ({ label: p.spec.label, ref: p.spec.ref, variant: p.spec.variant, tree: p.tree, config: p.config })
  const cfg = arms.A.config.mutate
  try {
    return await measureKillAxis(root, store, suite, expId, src(arms.A), src(arms.B), { cap: cfg.cap, seed: cfg.seed })
  } catch (e) {
    if (!(e instanceof MutateError)) throw e
    return unmeasuredAxis('K', true, `not measured: ${e.message}`)
  }
}

/** R from the replay cases; a failure to measure leaves R unmeasured, with the reason. */
async function replayAxis(root: string, store: Store, suite: string, expId: number, arms: Record<ArmLabel, PreparedArm>, timeoutSeconds?: number): Promise<Axis> {
  const src = (p: PreparedArm) => ({ label: p.spec.label, tree: p.tree, config: p.config, variant: p.spec.variant })
  try {
    return await measureReplayAxis(root, store, suite, expId, src(arms.A), src(arms.B), timeoutSeconds)
  } catch (e) {
    if (!(e instanceof ReplayError)) throw e
    return unmeasuredAxis('R', true, `not measured: ${e.message}`)
  }
}

function saveRecord(store: Store, record: ExperimentRecord) {
  store.tx(() => {
    const st = store.db.prepare('INSERT INTO experiment_reps(experiment_id, arm, rep, cold, run_id, wall_s, load, skipped, reason) VALUES(?,?,?,?,?,?,?,?,?)')
    for (const r of record.reps) st.run(record.id, r.arm, r.rep, Number(r.cold), r.runId, r.wall, r.load, Number(r.skipped), r.reason ?? null)
    store.db.prepare('UPDATE experiments SET finished_at=?, verdict=?, record=? WHERE id=?').run(Date.now(), record.verdict, JSON.stringify(record), record.id)
  })
}

function speedReport(done: RepRecord[], minGain: number, seed: number): SpeedReport {
  const arm = (label: ArmLabel): ArmSpeed => {
    const cold = done.find((r) => r.arm === label && r.cold)?.result?.wallSeconds ?? null
    const warm = done.filter((r) => r.arm === label && !r.cold).sort((x, y) => x.rep - y.rep)
    const cpus = warm.map((r) => r.result!.cpuSeconds).filter((x): x is number => x !== null)
    const walls = warm.map((r) => r.result!.wallSeconds)
    return {
      cold,
      walls,
      medianWall: walls.length ? median(walls) : null,
      medianTestSeconds: warm.length ? median(warm.map((r) => r.result!.testSeconds)) : null,
      medianCpu: cpus.length ? median(cpus) : null,
    }
  }
  const A = arm('A')
  const B = arm('B')
  // Pair repetitions by number, so each pair ran under the same conditions.
  const pairs = [...new Set(done.filter((r) => !r.cold).map((r) => r.rep))]
    .sort((x, y) => x - y)
    .map((rep) => [done.find((r) => r.arm === 'A' && !r.cold && r.rep === rep), done.find((r) => r.arm === 'B' && !r.cold && r.rep === rep)])
    .filter(([x, y]) => x && y) as [RepRecord, RepRecord][]
  const estimate = pairs.length
    ? bootstrapRatioOfMedians(
        pairs.map(([x]) => x.result!.wallSeconds),
        pairs.map(([, y]) => y.result!.wallSeconds),
        { seed },
      )
    : null
  const threshold = 1 + minGain
  return { A, B, estimate, threshold, faster: !!estimate && estimate.low > threshold }
}

function decide(axes: AxisResult[], speed: SpeedReport, noise: string | null, speedOnly: boolean): { verdict: Verdict; reason: string } {
  if (speedOnly) {
    if (noise) return { verdict: 'speed-only', reason: `speed not established: ${noise}` }
    return { verdict: 'speed-only', reason: speed.faster ? 'B is faster; quality was not assessed' : 'B is not shown to be faster; quality was not assessed' }
  }
  const lost = axes.filter((a) => a.measured && !a.ok)
  if (lost.length) return { verdict: 'quality-lost', reason: lost.map((a) => `${a.axis} (${a.name}): ${a.items.length ? a.items.join('; ') : a.summary}`).join(' | ') }
  if (noise) return { verdict: 'inconclusive', reason: noise }
  const missing = axes.filter((a) => a.required && !a.measured)
  if (missing.length) return { verdict: 'inconclusive', reason: missing.map((a) => `${a.axis} not measured`).join(', ') }
  if (speed.faster) return { verdict: 'same-quality-faster', reason: `speed-up lower bound ${speed.estimate!.low.toFixed(2)} clears ${speed.threshold.toFixed(2)}` }
  return { verdict: 'same-quality-not-faster', reason: speed.estimate ? `speed-up lower bound ${speed.estimate.low.toFixed(2)} does not clear ${speed.threshold.toFixed(2)}` : 'no paired repetitions' }
}

const s2 = (x: number | null) => (x === null ? 'n/a' : `${x.toFixed(2)} s`)

/** The last finished experiment, for one suite or any. */
export function lastExperiment(store: Store, suite?: string): ExperimentRecord | null {
  const row = (suite
    ? store.db.prepare('SELECT record FROM experiments WHERE record IS NOT NULL AND suite = ? ORDER BY id DESC LIMIT 1').get(suite)
    : store.db.prepare('SELECT record FROM experiments WHERE record IS NOT NULL ORDER BY id DESC LIMIT 1').get()) as { record: string } | undefined
  return row ? (JSON.parse(row.record) as ExperimentRecord) : null
}

export function formatExperiment(r: ExperimentRecord): string {
  const L: string[] = []
  const sp = r.speed
  L.push(`bbyu ab #${r.id} ${r.suite}: A ${r.arms.A.spec} vs B ${r.arms.B.spec}`)
  L.push(`  cold: A ${s2(sp.A.cold)} · B ${s2(sp.B.cold)}`)
  L.push(`  warm (${sp.A.walls.length} and ${sp.B.walls.length} reps, interleaved ABBA): median wall A ${s2(sp.A.medianWall)} · B ${s2(sp.B.medianWall)}`)
  L.push(`  per-test time (median sum): A ${s2(sp.A.medianTestSeconds)} · B ${s2(sp.B.medianTestSeconds)}; cpu: A ${s2(sp.A.medianCpu)} · B ${s2(sp.B.medianCpu)}`)
  if (sp.estimate) {
    const e = sp.estimate
    L.push(
      `  speed-up A/B ${e.ratio.toFixed(2)}× [${Math.round(e.level * 100)}% CI ${e.low.toFixed(2)}–${e.high.toFixed(2)}, ${e.pairs} pairs, seed ${e.seed}]; ` +
        (sp.faster ? `B is faster (lower bound clears ${sp.threshold.toFixed(2)})` : `B is not shown faster (lower bound must clear ${sp.threshold.toFixed(2)})`),
    )
  }
  if (r.protocol.skipped) L.push(`  load: ${r.protocol.skipped} repetition(s) skipped above ab.max_load ${r.protocol.maxLoad}`)
  if (r.protocol.codeChanges.length) L.push(`  non-test files differ (allowed): ${r.protocol.codeChanges.join(', ')}`)
  if (r.verdict !== 'speed-only') {
    for (const a of r.axes) {
      const state = !a.measured ? (a.required ? 'NOT MEASURED' : 'not measured') : a.ok ? 'ok' : 'LOST'
      L.push(`  ${a.axis} ${a.name}: ${state}, ${a.summary}`)
      const order = a.data?.order as Record<ArmLabel, OrderScore> | undefined
      if (order) L.push(`    order on the replay cases: A ${formatOrderScore(order.A)} · B ${formatOrderScore(order.B)}`)
      for (const it of a.items.slice(0, 10)) L.push(`    - ${it}`)
      if (a.items.length > 10) L.push(`    … ${a.items.length - 10} more (--json)`)
    }
  } else L.push('  quality: not assessed (--speed-only)')
  L.push(`  verdict: ${r.verdict}: ${r.reason}`)
  return L.join('\n') + '\n'
}
