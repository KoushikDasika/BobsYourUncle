import { recordHistory, repoName, type ExperimentEvent } from '../core/history.js'
import { note, timeLeft } from '../core/progress.js'
import { noteGap } from '../core/gaps.js'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { findConfigFile, loadConfig, type BbyuConfig, type LintSourceConfig, type SuiteConfig } from '../core/config.js'
import { git } from '../core/git.js'
import type { RunStatus, TestStatus } from '../core/model.js'
import { bootstrapRatioOfMedians, median, MIN_PAIRS, type RatioEstimate } from '../core/stats.js'
import { normalizePath } from '../core/glob.js'
import { freeFiles, parseSource } from '../lang/source.js'
import type { ParsedFile } from '../rules/types.js'
import { defaultProfile, runSuite, type RunOptions } from '../runners/run.js'
import type { AppliedProfile } from '../runners/profile.js'
import { buildTag, ensureImage, imageId } from '../runners/container.js'
import { environmentKey } from './flakes.js'
import { gpuUtilNow } from '../runners/sampler.js'
import { applyWorkingChanges, createWorktree, removeWorktree, untrackedFiles } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { measureKillAxis } from '../mutate/kaxis.js'
import { testIdsOf } from '../mutate/run.js'
import { MutateError } from '../mutate/generate.js'
import type { Exec } from '../ingest/lint.js'
import { codeChanges, suiteTestChanges } from './code.js'
import { isSupportFile } from './diff.js'
import { measureLintAxis } from './laxis.js'
import { countCases, formatOrderScore, measureReplayAxis, ReplayError, type OrderScore } from './replay.js'
import { flakesAxis, outcomesAxis, testKey, unmeasuredAxis, UNPROVEN, type ArmObservation, type Axis, type AxisResult, type Outcomes } from './axes.js'
import { flakyOn } from './flakes.js'
import { lintTargets } from './lint.js'
import { collectQuarantines, isoDay, quarantinedKeys, suiteOfFile, type Quarantine } from './quarantine.js'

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
  /** Tests that failed and then passed on a retry in this repetition. */
  retried?: string[]
  /** Mean foreign CPU busy and GPU utilisation (fractions) sampled during the repetition; null when not measured. */
  foreign?: { cpu: number | null; gpu: number | null }
}

export interface PreparedArm {
  spec: ArmSpec
  tree: string
  commit: string | null
  config: BbyuConfig
}

export interface RepInfo {
  /** Which run of the experiment this is, for the person watching. */
  label?: string
  cold: boolean
  rep: number
  experimentId: number
  /** An untimed repetition for quality only (`--flake-reps`). */
  flake?: boolean
  /** The order seed a flake repetition runs with, where the runner takes one. */
  orderSeed?: number
}

export type RepRunner = (arm: PreparedArm, info: RepInfo) => Promise<RepResult>

export interface RepRecord {
  arm: ArmLabel
  rep: number
  cold: boolean
  flake?: boolean
  orderSeed?: number
  skipped: boolean
  load: number
  /** GPU utilisation (percent) when the repetition was due to start, where ab.max_gpu_util is set. */
  gpu?: number | null
  reason?: string
  result?: RepResult
}

export interface SpeedReport {
  A: ArmSpeed
  B: ArmSpeed
  /** median(A wall) / median(B wall) over paired warm repetitions; above 1 means B is faster. */
  estimate: RatioEstimate | null
  threshold: number
  /** True only with at least `MIN_PAIRS` usable pairs: fewer cannot carry a 95% interval. */
  faster: boolean
  /** Usable pairs: both arms ran the repetition and each took a positive time. */
  pairs: number
  /** Mean foreign load per arm over the warm repetitions (fractions; null when not measured). */
  foreign?: Record<ArmLabel, { cpu: number | null; gpu: number | null }>
  /** Why the speed result is noisy: the arms ran under foreign loads further apart than load.arm_gap. */
  noisy?: string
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
  protocol: { reps: number; flakeReps: number; maxLoad: number; maxGpu?: number | null; minGain: number; seed: number; maxRetries: number; skipped: number; allowCodeDiff: boolean; codeChanges: string[] }
  conditions: { cores: number; loads: number[] }
  speed: SpeedReport
  axes: AxisResult[]
  /** Quarantined and known-flaky tests: never killers on K or catchers on R, in either arm. */
  unreliable: string[]
  verdict: Verdict
  reason: string
  exitCode: number
  /** The hardware profile both arms' repetitions ran under (docs/FLAKINESS.md 14.3); absent on full hardware. */
  profile?: { name: string; applied: string[]; image?: string }
  reps: { arm: ArmLabel; rep: number; cold: boolean; flake?: boolean; orderSeed?: number; skipped: boolean; load: number; gpu?: number | null; foreign?: { cpu: number | null; gpu: number | null }; runId: number | null; wall: number | null; status: string | null; reason?: string }[]
}

export interface AbOptions {
  suite: string
  a: ArmSpec
  b: ArmSpec
  reps?: number
  /** Untimed repetitions per arm for quality only, each with its own order seed where the runner takes one. */
  flakeReps?: number
  seed?: number
  speedOnly?: boolean
  allowCodeDiff?: boolean
  keepWorktrees?: boolean
  timeoutSeconds?: number
  /** Run both arms' repetitions under this hardware profile; every part of it must apply here. */
  profile?: AppliedProfile
  /** Under the container backend: the image both arms run in, when the two trees would build different ones. */
  image?: string
  /** Injected for tests; defaults read the real machine. */
  load?: () => number
  /** GPU utilisation now, in percent; null without a GPU. Read only when ab.max_gpu_util is set. */
  gpu?: () => number | null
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
export function suiteRepRunner(root: string, suite: string, store: Store, timeoutSeconds?: number, profile?: AppliedProfile): RepRunner {
  return async (arm, info) => {
    const seeded = info.orderSeed === undefined ? {} : seedOptions(arm.config.suites[suite]!, arm.spec.variant, info.orderSeed)
    const r = await runSuite(root, arm.config, suite, store, { tree: arm.tree, variant: arm.spec.variant ?? undefined, experimentId: info.experimentId, timeoutSeconds, ...seeded, ...(profile ? { profile } : {}), ...(info.label ? { label: info.label } : {}) })
    const m = r.load?.metrics
    return { runId: r.runId, status: r.status, wallSeconds: r.wallSeconds, cpuSeconds: r.cpuSeconds, ...observedOutcomes(store, r.runId), ...(r.load ? { foreign: { cpu: m?.cpu_foreign?.mean ?? null, gpu: m?.gpu_util_foreign?.mean ?? null } } : {}) }
  }
}

/**
 * Run options for an order seed, where the runner takes one: ExUnit's `--seed`,
 * else the suite's `run_seed` command. A variant's own command wins: no seed.
 */
export function seedOptions(suite: SuiteConfig, variant: string | null, seed: number): Pick<RunOptions, 'seed' | 'template'> {
  if (variant) return {}
  if (suite.runner === 'exunit') return { seed }
  return suite.run_seed ? { template: suite.run_seed.split('{seed}').join(String(seed)) } : {}
}

/** A run's outcome per test (final attempt), its summed test time, and the tests that passed on a retry. */
export function observedOutcomes(store: Store, runId: number): { outcomes: Outcomes; testSeconds: number; retried: string[] } {
  const rows = store.db
    .prepare('SELECT t.file, t.name, t.project, r.status, r.seconds FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id = ? ORDER BY r.test_id, r.attempt')
    .all(runId) as { file: string; name: string; project: string; status: TestStatus; seconds: number }[]
  const outcomes: Outcomes = new Map()
  const failedOnce = new Set<string>()
  let testSeconds = 0
  for (const r of rows) {
    const k = testKey(r.file, r.name, r.project)
    if (r.status === 'failed' || r.status === 'error') failedOnce.add(k)
    outcomes.set(k, r.status)
    testSeconds += r.seconds
  }
  return { outcomes, testSeconds, retried: [...failedOnce].filter((k) => outcomes.get(k) === 'passed').sort() }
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
  flakeReps: number
  seed: number
  maxLoad: number
  /** ab.max_gpu_util, percent; null for no GPU gate. */
  maxGpu: number | null
  /** load.arm_gap: the most the arms' mean foreign load may differ by before the speed result is noisy. */
  armGap: number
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
  // A verdict that names hardware it did not run on would be false: every part of the profile must apply.
  if (opts.profile?.skipped.length) throw new AbError(`profile ${opts.profile.name} cannot be applied in full here: ${opts.profile.skipped.map((s) => `${s.part} (${s.reason})`).join('; ')}`)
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
  return { suite, reps: opts.reps ?? cfg.ab.reps, flakeReps: opts.flakeReps ?? 0, seed: opts.seed ?? cfg.ab.seed, maxLoad, maxGpu: cfg.ab.max_gpu_util, armGap: cfg.load.arm_gap, minGain, maxRetries, commits, code, tests: [...new Set([...suiteTestChanges(changed, suite), ...changed.filter((f) => isSupportFile(f, cfg))])].sort(), lintSources: cfg.lint_sources }
}

/** Cold run per arm, then the interleaved repetitions, each behind the load gate. */
async function execute(
  arms: Record<ArmLabel, PreparedArm>,
  st: Setup,
  expId: number,
  run: RepRunner,
  load: () => number,
  gpu: () => number | null,
  sleep: (ms: number) => Promise<void>,
): Promise<{ records: RepRecord[]; skipped: number; noise: string | null }> {
  const records: RepRecord[] = []
  let skipped = 0
  const schedule: { arm: ArmLabel; rep: number; cold: boolean; flake?: boolean; orderSeed?: number }[] = [
    { arm: 'A', rep: 0, cold: true },
    { arm: 'B', rep: 0, cold: true },
    ...interleave(st.reps).map((x) => ({ ...x, cold: false })),
    // Untimed, for quality only; each pair runs with its own order seed, so they double as an order probe.
    ...interleave(st.flakeReps).map((x) => ({ arm: x.arm, rep: st.reps + x.rep, cold: false, flake: true, orderSeed: st.seed + x.rep })),
  ]
  const readGpu = () => (st.maxGpu === null ? null : gpu())
  // Why a repetition may not start now: the load average, or the GPU, above its gate.
  const busy = (l: number, g: number | null) =>
    l > st.maxLoad ? `load ${l.toFixed(2)} above ab.max_load ${st.maxLoad}` : st.maxGpu !== null && g !== null && g > st.maxGpu ? `GPU ${Math.round(g)}% above ab.max_gpu_util ${st.maxGpu}%` : null
  const walls: number[] = []
  for (const [i, step] of schedule.entries()) {
    let l = load()
    let g = readGpu()
    for (let why = busy(l, g); why; why = busy(l, g)) {
      records.push({ ...step, skipped: true, load: l, ...(g === null ? {} : { gpu: g }), reason: why })
      skipped++
      if (skipped > st.maxRetries) return { records, skipped, noise: `${skipped} repetitions started above ab.max_load ${st.maxLoad}${st.maxGpu === null ? '' : ` or ab.max_gpu_util ${st.maxGpu}%`}; gave up after ab.max_retries ${st.maxRetries}` }
      note(`waiting: ${why} (${skipped} of at most ${st.maxRetries} waits)`)
      await sleep(Math.min(60_000, 2_000 * skipped))
      l = load()
      g = readGpu()
    }
    const label = `run ${i + 1} of ${schedule.length}, arm ${step.arm}, ${step.cold ? 'cold (not counted)' : step.flake ? 'for flakes (not timed)' : `repetition ${step.rep}`}${timeLeft(walls, schedule.length - i)}`
    const info: RepInfo = { cold: step.cold, rep: step.rep, experimentId: expId, label, ...(step.flake ? { flake: true, orderSeed: step.orderSeed } : {}) }
    records.push({ ...step, skipped: false, load: l, ...(g === null ? {} : { gpu: g }), result: await run(arms[step.arm], info) })
    const wall = records.at(-1)!.result!.wallSeconds
    if (!step.cold && wall !== null) walls.push(wall)
  }
  return { records, skipped, noise: null }
}

/** Why the speed cannot be trusted: the load gate gave up, a repetition had no usable report, or the arms ran under different foreign load. */
function noiseOf(gate: string | null, broken: RepRecord[], speed: SpeedReport, env: string | null = null): string | null {
  if (gate) return gate
  if (env) return env
  if (broken.length) return `${broken.length} repetition(s) produced no usable report (${broken.map((r) => `${r.arm}${r.rep}: ${r.result!.status}`).join(', ')})`
  return speed.noisy ?? null
}

const unusable = (r: RepRecord) => r.result!.status === 'error' || r.result!.status === 'timeout' || r.result!.status === 'out-of-memory'

/**
 * The container both arms run in, pinned to one image id (docs/FLAKINESS.md
 * 14.5): `--image`, or the image both trees build or name. Trees that would
 * build different images stop the experiment. Undefined on the host.
 */
export function pinContainer(root: string, opts: AbOptions, arms: Record<ArmLabel, PreparedArm>): AppliedProfile | undefined {
  const cfg = arms.A.config
  const base = opts.profile ?? defaultProfile(root, cfg, path.resolve(arms.A.tree, cfg.suites[opts.suite]?.cwd ?? '.'))
  if (!base?.container) {
    if (opts.image) throw new AbError('--image pins the image of the container backend; this experiment runs on the host')
    return opts.profile
  }
  const plan = base.container
  let id: string
  if (opts.image) {
    const found = imageId(plan.engine, opts.image)
    if (!found) throw new AbError(`--image ${opts.image}: ${plan.engine} has no such image`)
    id = found
  } else if (plan.build) {
    const tags = { A: buildTag(arms.A.tree, plan.build), B: buildTag(arms.B.tree, plan.build) }
    if (tags.A !== tags.B) throw new AbError(`the two trees would build different images (A: ${tags.A}, B: ${tags.B}: ${plan.build.dockerfile} or its context differs), so the arms would not run in the same environment; pin one image for both with --image <image>`)
    id = ensureImage({ ...plan, image: tags.A }, arms.A.tree)
  } else id = ensureImage(plan, root)
  return { ...base, container: { ...plan, imageId: id } }
}

/** Why the repetitions cannot be compared: they ran on different backends or in different images. */
function environmentNoise(store: Store, done: RepRecord[]): string | null {
  const ids = done.map((r) => r.result!.runId).filter((x): x is number => x !== null)
  const envs = new Map<string, string[]>()
  for (const id of ids) {
    const row = store.getRun(id)
    if (!row) continue
    const k = environmentKey(row.backend, row.image_id)
    envs.set(k, [...(envs.get(k) ?? []), String(id)])
  }
  if (envs.size < 2) return null
  const keys = [...envs.keys()]
  const what = keys.some((k) => k === 'host') ? 'backend' : 'image id'
  return `the repetitions ran in different environments (${keys.map((k) => `${k}: runs ${envs.get(k)!.join(', ')}`).join('; ')}): speed is never compared across a different ${what}`
}

/** K is always required; R once a replay case is recorded; then O, F, L (required once a lint source is configured) and any extra axes. */
function axesFor(store: Store, suite: string, lintSources: LintSourceConfig[], extra: Axis[] = []): Axis[] {
  const replayCases = countCases(store, suite)
  const byId = new Map(extra.map((ax) => [ax.id, ax]))
  const k = byId.get('K') ?? unmeasuredAxis('K', true, 'not measured: no frozen mutant set was run for this experiment', 'not-run')
  const r = replayCases > 0 || byId.has('R') ? [byId.get('R') ?? unmeasuredAxis('R', true, `not measured: ${replayCases} replay case(s) are recorded but were not run`, 'not-run')] : []
  const l = byId.get('L') ?? (lintSources.length ? unmeasuredAxis('L', true, 'not measured: the lint sources were not run for this experiment', 'not-run') : unmeasuredAxis('L', false, 'not measured: no lint_sources configured'))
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
  let held: Record<ArmLabel, Quarantine[]> = { A: [], B: [] }
  let unreliable: string[] = []
  let profile: AppliedProfile | undefined
  try {
    const arms = { A: prepare(opts.a), B: prepare(opts.b) }
    profile = pinContainer(root, opts, arms)
    run = await execute(arms, st, expId, opts.runRep ?? suiteRepRunner(root, opts.suite, store, opts.timeoutSeconds, profile), opts.load ?? (() => os.loadavg()[0]), opts.gpu ?? (() => gpuUtilNow()), opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))
    held = { A: await treeQuarantines(arms.A.tree, arms.A.config, opts.suite), B: await treeQuarantines(arms.B.tree, arms.B.config, opts.suite) }
    unreliable = unreliableTests(store, opts.suite, run.records, held)
    if (!opts.speedOnly && !run.noise) measured = await measureAxes(root, store, opts, expId, arms, st, testIdsOf(store, opts.suite, unreliable))
  } finally {
    if (!opts.keepWorktrees) for (const t of trees) removeWorktree(root, t)
  }

  const done = run.records.filter((r) => !r.skipped && r.result)
  const broken = done.filter(unusable)
  const speed = speedReport(done.filter((r) => !r.flake), st.minGain, st.seed, st.armGap)
  const noise = noiseOf(run.noise, broken, speed, environmentNoise(store, done))
  const observe = (label: ArmLabel) => observation(store, opts.suite, label === 'A' ? opts.a : opts.b, done.filter((r) => r.arm === label && !unusable(r)), held[label])
  const results = axesFor(store, opts.suite, st.lintSources, [...measured, ...(opts.axes ?? [])])
    .map((ax) => ax.evaluate({ suite: opts.suite, a: observe('A'), b: observe('B') }))
    .map((r) => withUnreliable(r, unreliable))
  const { verdict, reason } = decide(results, speed, noise, !!opts.speedOnly)
  noteUnmeasured(verdict, noise, results, st.suite.runner)
  const record: ExperimentRecord = {
    id: expId,
    suite: opts.suite,
    arms: {
      A: { spec: describeArm(opts.a, st.commits.A), ref: opts.a.ref, variant: opts.a.variant, commit: st.commits.A },
      B: { spec: describeArm(opts.b, st.commits.B), ref: opts.b.ref, variant: opts.b.variant, commit: st.commits.B },
    },
    protocol: { reps: st.reps, flakeReps: st.flakeReps, maxLoad: st.maxLoad, maxGpu: st.maxGpu, minGain: st.minGain, seed: st.seed, maxRetries: st.maxRetries, skipped: run.skipped, allowCodeDiff: !!opts.allowCodeDiff, codeChanges: st.code },
    conditions: { cores: os.availableParallelism(), loads: run.records.map((r) => r.load) },
    speed,
    axes: results,
    unreliable,
    verdict,
    reason,
    exitCode: verdict === 'same-quality-faster' ? 0 : verdict === 'speed-only' && speed.faster ? 3 : 1,
    ...profileEntry(profile),
    reps: run.records.map(repEntry),
  }
  saveRecord(store, record)
  recordHistory(historyEvent(root, record, Date.now()))
  return record
}

const profileEntry = (p: AppliedProfile | undefined): Pick<ExperimentRecord, 'profile'> => (p ? { profile: { name: p.name, applied: p.applied, ...(p.container?.imageId ? { image: p.container.imageId } : {}) } } : {})

function repEntry(r: RepRecord): ExperimentRecord['reps'][number] {
  return {
    arm: r.arm,
    rep: r.rep,
    cold: r.cold,
    ...(r.flake ? { flake: true, orderSeed: r.orderSeed } : {}),
    skipped: r.skipped,
    load: r.load,
    ...(r.gpu === undefined ? {} : { gpu: r.gpu }),
    ...(r.result?.foreign ? { foreign: r.result.foreign } : {}),
    runId: r.result?.runId ?? null,
    wall: r.result?.wallSeconds ?? null,
    status: r.result?.status ?? null,
    ...(r.reason ? { reason: r.reason } : {}),
  }
}

/** The quarantines in an arm's worktree that hold for the suite: valid marks in its test files and its config's entries. */
export async function treeQuarantines(tree: string, config: BbyuConfig, suite: string, today = isoDay(Date.now())): Promise<Quarantine[]> {
  const parsed: ParsedFile[] = []
  for (const f of lintTargets(tree, config, {}).filter((x) => suiteOfFile(x, config) === suite)) {
    const p = await parseSource(f, readFileSync(path.join(tree, f), 'utf8'))
    if (p) parsed.push(p)
  }
  const file = findConfigFile(tree)
  const list = collectQuarantines(parsed, config, today, file ? normalizePath(path.relative(tree, file)) : 'bbyu.config.yaml')
  freeFiles(parsed)
  return list.filter((q) => q.suite === suite && !q.problem)
}

/** Tests reported in either arm that a quarantine covers, and every test with an open `flaky` finding. */
function unreliableTests(store: Store, suite: string, records: RepRecord[], held: Record<ArmLabel, Quarantine[]>): string[] {
  const keys = (label: ArmLabel) => new Set(records.filter((r) => r.arm === label && r.result).flatMap((r) => [...r.result!.outcomes.keys()]))
  const flaky = (store.db.prepare("SELECT subject FROM findings WHERE rule='flaky' AND status='open' AND subject LIKE ?").all(`${suite}:%`) as { subject: string }[]).map((r) => r.subject.slice(suite.length + 1))
  return [...new Set([...quarantinedKeys(held.A, suite, keys('A')), ...quarantinedKeys(held.B, suite, keys('B')), ...flaky])].sort()
}

/** What the axes see of one arm: every usable repetition, retries, the flake record for its tree, and its quarantined tests. */
function observation(store: Store, suite: string, spec: ArmSpec, reps: RepRecord[], held: Quarantine[]): ArmObservation {
  const runIds = reps.map((r) => r.result!.runId).filter((x): x is number => x !== null)
  const trees = runIds.length ? (store.db.prepare(`SELECT DISTINCT tree_hash FROM runs WHERE tree_hash IS NOT NULL AND id IN (${runIds.map(() => '?').join(',')})`).all(...runIds) as { tree_hash: string }[]).map((r) => r.tree_hash) : []
  const keys = new Set(reps.flatMap((r) => [...r.result!.outcomes.keys()]))
  return {
    reps: reps.map((r) => r.result!.outcomes),
    retried: new Set(reps.flatMap((r) => r.result!.retried ?? [])),
    recorded: trees.length ? flakyOn(store, suite, spec.variant, trees, new Set(runIds)) : new Set(),
    quarantined: quarantinedKeys(held, suite, keys),
  }
}

/** K and R list the tests they did not count. */
function withUnreliable(r: AxisResult, unreliable: string[]): AxisResult {
  if ((r.axis !== 'K' && r.axis !== 'R') || !unreliable.length) return r
  const what = r.axis === 'K' ? 'killers' : 'catchers'
  return { ...r, summary: `${r.summary}; ${unreliable.length} unreliable test(s) not counted as ${what} in either arm: ${unreliable.join(', ')}`, data: { ...r.data, unreliable } }
}

/** The axes that need runs of their own: K (mutants), R (replay cases) and L (lint sources), unless the caller supplied them. */
async function measureAxes(root: string, store: Store, opts: AbOptions, expId: number, arms: Record<ArmLabel, PreparedArm>, st: Setup, unreliable: ReadonlySet<number>): Promise<Axis[]> {
  const given = new Set((opts.axes ?? []).map((ax) => ax.id))
  const out: Axis[] = []
  if (opts.kills !== false && !given.has('K')) out.push(await killAxis(root, store, opts.suite, expId, arms, st, unreliable))
  if (opts.replay !== false && !given.has('R') && countCases(store, opts.suite)) out.push(await replayAxis(root, store, opts.suite, expId, arms, opts.timeoutSeconds, unreliable))
  if (!given.has('L') && st.lintSources.length) note(`lint: ${st.lintSources.map((s) => s.tool).join(', ')} on both arms`)
  if (!given.has('L')) out.push(measureLintAxis(st.lintSources, { dir: arms.A.tree, files: st.tests }, { dir: arms.B.tree, files: st.tests }, opts.exec))
  return out
}

/** K from the frozen mutant set; a failure to measure leaves K unmeasured, with the reason. */
async function killAxis(root: string, store: Store, suite: string, expId: number, arms: Record<ArmLabel, PreparedArm>, st: Setup, unreliable: ReadonlySet<number>): Promise<Axis> {
  const src = (p: PreparedArm) => ({ label: p.spec.label, ref: p.spec.ref, variant: p.spec.variant, tree: p.tree, config: p.config })
  const cfg = arms.A.config.mutate
  try {
    return await measureKillAxis(root, store, suite, expId, src(arms.A), src(arms.B), { cap: cfg.cap, seed: cfg.seed, unreliable })
  } catch (e) {
    if (!(e instanceof MutateError)) throw e
    return unmeasuredAxis('K', true, `not measured: ${e.message}`, 'mutate-error')
  }
}

/** R from the replay cases; a failure to measure leaves R unmeasured, with the reason. */
async function replayAxis(root: string, store: Store, suite: string, expId: number, arms: Record<ArmLabel, PreparedArm>, timeoutSeconds: number | undefined, unreliable: ReadonlySet<number>): Promise<Axis> {
  const src = (p: PreparedArm) => ({ label: p.spec.label, tree: p.tree, config: p.config, variant: p.spec.variant })
  try {
    return await measureReplayAxis(root, store, suite, expId, src(arms.A), src(arms.B), timeoutSeconds, unreliable)
  } catch (e) {
    if (!(e instanceof ReplayError)) throw e
    return unmeasuredAxis('R', true, `not measured: ${e.message}`, 'replay-error')
  }
}

/** The experiment as the history outside the repository keeps it. */
export function historyEvent(root: string, r: ExperimentRecord, at: number): ExperimentEvent {
  const outcomes = r.axes.find((a) => a.axis === 'O')?.data as { added?: unknown[]; removed?: unknown[] } | undefined
  const e = r.speed.estimate
  return {
    kind: 'experiment',
    at,
    repo: repoName(root),
    suite: r.suite,
    verdict: r.verdict,
    speedup: e?.ratio ?? null,
    low: e?.low ?? null,
    high: e?.high ?? null,
    wallA: r.speed.A.medianWall,
    wallB: r.speed.B.medianWall,
    testSecondsA: r.speed.A.medianTestSeconds,
    testSecondsB: r.speed.B.medianTestSeconds,
    removed: outcomes?.removed?.length ?? null,
    added: outcomes?.added?.length ?? null,
    commitA: r.arms.A.commit,
    commitB: r.arms.B.ref === null ? null : r.arms.B.commit,
  }
}

function saveRecord(store: Store, record: ExperimentRecord) {
  store.tx(() => {
    const st = store.db.prepare('INSERT INTO experiment_reps(experiment_id, arm, rep, cold, run_id, wall_s, load, skipped, reason) VALUES(?,?,?,?,?,?,?,?,?)')
    for (const r of record.reps) st.run(record.id, r.arm, r.rep, Number(r.cold), r.runId, r.wall, r.load, Number(r.skipped), r.reason ?? (r.flake ? `flake repetition, untimed${r.orderSeed !== undefined ? `, order seed ${r.orderSeed}` : ''}` : null))
    store.db.prepare('UPDATE experiments SET finished_at=?, verdict=?, record=? WHERE id=?').run(Date.now(), record.verdict, JSON.stringify(record), record.id)
  })
}

/** Mean foreign load of an arm's warm repetitions, per resource; null when no repetition measured it. */
function armForeign(done: RepRecord[], label: ArmLabel): { cpu: number | null; gpu: number | null } {
  const warm = done.filter((r) => r.arm === label && !r.cold)
  const avg = (get: (f: { cpu: number | null; gpu: number | null }) => number | null) => {
    const xs = warm.map((r) => (r.result?.foreign ? get(r.result.foreign) : null)).filter((x): x is number => x !== null)
    return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000 : null
  }
  return { cpu: avg((f) => f.cpu), gpu: avg((f) => f.gpu) }
}

/** Arms whose mean foreign CPU or GPU load differ by more than `gap`: someone else's work, not the change, may explain the speed. */
function foreignGap(foreign: Record<ArmLabel, { cpu: number | null; gpu: number | null }>, gap: number): string | undefined {
  const pct = (x: number) => `${Math.round(x * 100)}%`
  for (const k of ['cpu', 'gpu'] as const) {
    const a = foreign.A[k]
    const b = foreign.B[k]
    if (a !== null && b !== null && Math.abs(a - b) > gap) return `the arms ran under different foreign ${k.toUpperCase()} load (A ${pct(a)}, B ${pct(b)}; more than load.arm_gap ${pct(gap)} apart), so the speed result is noisy`
  }
  return undefined
}

/** The arms' foreign load, when any repetition measured it, and why it makes the speed noisy. */
function foreignLoad(done: RepRecord[], armGap: number): Pick<SpeedReport, 'foreign' | 'noisy'> {
  const foreign = { A: armForeign(done, 'A'), B: armForeign(done, 'B') }
  if (![foreign.A, foreign.B].some((f) => f.cpu !== null || f.gpu !== null)) return {}
  const noisy = foreignGap(foreign, armGap)
  return { foreign, ...(noisy ? { noisy } : {}) }
}

function speedReport(done: RepRecord[], minGain: number, seed: number, armGap = 1): SpeedReport {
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
    .filter(([x, y]) => x && y && x.result!.wallSeconds > 0 && y.result!.wallSeconds > 0) as [RepRecord, RepRecord][]
  const estimate = pairs.length
    ? bootstrapRatioOfMedians(
        pairs.map(([x]) => x.result!.wallSeconds),
        pairs.map(([, y]) => y.result!.wallSeconds),
        { seed },
      )
    : null
  const threshold = 1 + minGain
  return { A, B, estimate, threshold, faster: !!estimate && pairs.length >= MIN_PAIRS && estimate.low > threshold, pairs: pairs.length, ...foreignLoad(done, armGap) }
}

/** An inconclusive verdict for want of a required axis is bbyu's gap, not the suite's (PLAN 14.2). */
function noteUnmeasured(verdict: Verdict, noise: string | null, axes: readonly AxisResult[], runner: string): void {
  if (verdict !== 'inconclusive' || noise) return
  // A flake that more repetitions would settle is the experiment's to rerun, not something bbyu cannot do.
  for (const a of axes) if (a.required && !a.measured && a.code !== UNPROVEN) noteGap('axis-not-measured', [a.axis, a.code ?? 'unspecified'], runner, `${a.axis} (${a.name}) required, not measured; verdict inconclusive`)
}

function decide(axes: AxisResult[], speed: SpeedReport, noise: string | null, speedOnly: boolean): { verdict: Verdict; reason: string } {
  // Too few pairs for an interval that means what it says (stats.ts, MIN_PAIRS): neither faster nor not faster.
  const few = speed.pairs < MIN_PAIRS ? `speed not established: ${speed.pairs} paired repetition${speed.pairs === 1 ? '' : 's'}, and a 95% interval needs ${MIN_PAIRS} (--reps ${MIN_PAIRS})` : null
  if (speedOnly) {
    if (noise) return { verdict: 'speed-only', reason: `speed not established: ${noise}` }
    if (few) return { verdict: 'speed-only', reason: `${few}; quality was not assessed` }
    return { verdict: 'speed-only', reason: speed.faster ? 'B is faster; quality was not assessed' : 'B is not shown to be faster; quality was not assessed' }
  }
  const lost = axes.filter((a) => a.measured && !a.ok)
  if (lost.length) return { verdict: 'quality-lost', reason: lost.map((a) => `${a.axis} (${a.name}): ${a.items.length ? a.items.join('; ') : a.summary}`).join(' | ') }
  if (noise) return { verdict: 'inconclusive', reason: noise }
  const missing = axes.filter((a) => a.required && !a.measured)
  if (missing.length) return { verdict: 'inconclusive', reason: missing.map((a) => (a.code === UNPROVEN ? `${a.axis}: ${a.summary}` : `${a.axis} not measured`)).join(', ') }
  if (few) return { verdict: 'inconclusive', reason: few }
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

/** The load gate's skips and the arms' foreign load. */
function loadLines(r: ExperimentRecord): string[] {
  const L: string[] = []
  const gpu = r.protocol.maxGpu == null ? '' : ` or ab.max_gpu_util ${r.protocol.maxGpu}%`
  if (r.protocol.skipped) L.push(`  load: ${r.protocol.skipped} repetition(s) skipped above ab.max_load ${r.protocol.maxLoad}${gpu}`)
  const f = r.speed.foreign
  const pct = (x: number | null) => (x === null ? 'not measured' : `${Math.round(x * 100)}%`)
  if (f) L.push(`  foreign load (mean over warm reps): CPU A ${pct(f.A.cpu)} · B ${pct(f.B.cpu)}; GPU A ${pct(f.A.gpu)} · B ${pct(f.B.gpu)}${r.speed.noisy ? ': NOISY' : ''}`)
  return L
}

/** `; holds on profile P (what it applied) in image I`, or nothing. */
const profileText = (p: ExperimentRecord['profile']) => (p ? `; holds on profile ${p.name} (${p.applied.join(', ') || 'full hardware'})${p.image ? ` in image ${p.image}` : ''}` : '')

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
        (sp.faster ? `B is faster (lower bound clears ${sp.threshold.toFixed(2)})` : (sp.pairs ?? MIN_PAIRS) < MIN_PAIRS ? `too few pairs to say (${sp.pairs} of the ${MIN_PAIRS} a 95% interval needs)` : `B is not shown faster (lower bound must clear ${sp.threshold.toFixed(2)})`),
    )
  }
  if (r.protocol.flakeReps) L.push(`  flake repetitions: ${r.protocol.flakeReps} per arm, untimed, quality only (each pair with its own order seed where the runner takes one)`)
  L.push(...loadLines(r))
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
  L.push(`  verdict: ${r.verdict}: ${r.reason}${profileText(r.profile)}`)
  return L.join('\n') + '\n'
}
