/**
 * `bbyu probe hardware` (docs/FLAKINESS.md 14.3): run the whole suite under
 * each hardware profile, from most hardware to least, and find the level at
 * which each test starts to fail.
 *
 * Full hardware runs first: a test that fails there is not about hardware and
 * is left out. Descent along a resource stops once more than
 * `flake.sweep_stop` of the suite fails, because below that a single test's
 * failure says nothing about the test. A failure at or above `ci_profile` is
 * a measured `flaky` finding with the profile as its repro; one only below it
 * is `provoked`, reported as headroom and never as a finding.
 */
import os from 'node:os'
import path from 'node:path'
import { CONTAINER_FULL, type BbyuConfig, type ProfileConfig } from '../core/config.js'
import { ensureImage } from '../runners/container.js'
import { findingId } from '../core/findings.js'
import { detectionFloor, wilson } from '../core/stats.js'
import type { Store } from '../store/db.js'
import { holdSuite, suiteHolder } from '../runners/hold.js'
import { headroomChange } from '../engine/flakes.js'
import { allProfiles, applyProfile, dominates, hardwareRank, hostMachine, profileResource, type AppliedProfile, type Machine, type Rank } from '../runners/profile.js'
import { runSuite } from '../runners/run.js'
import { failedStatus, outcomes, ProbeError, saveProbe, upsertMeasured, type MeasuredFinding } from './common.js'
import { classFix, reproCommand, separates, type HuntResult } from './flake.js'
import { whichOnPath, type CauseClass, type Condition } from './perturb.js'

/** The level name of the suite on the machine as it is. */
export const FULL = 'full'
/** Under the container backend: the host on full hardware, run beside the ladder only to find tests that depend on the image. */
export const HOST_REFERENCE = 'host-full'

/** The top of the ladder: full hardware, on the host or in the image (`container-full`). */
export const isTop = (level: string) => level === FULL || level === CONTAINER_FULL

/** One level of the sweep: full hardware, or a profile put into effect. */
export interface SweepLevel {
  name: string
  profile: AppliedProfile | null
  rank: Rank
  /** The host reference: not a level of the ladder. */
  reference?: boolean
}

/** What one run of the suite reported, test by test. */
export interface SweepRun {
  runId: number | null
  /** The profile's condition was not seen (a GPU that was not busy): the run is discarded. */
  unreached?: string | null
  /** The run timed out or left no report. */
  error?: string | null
  results: { test: string; file: string; failed: boolean }[]
}

export type SweepRunner = (level: SweepLevel, rep: number) => Promise<SweepRun>

export interface SweepOptions {
  profiles?: string[]
  reps?: number
}

export interface SweepDeps {
  /** The 1-minute load average; injected by tests. */
  load?: () => number
  runner?: SweepRunner
  machine?: Machine
}

export interface LevelResult {
  level: string
  /** What the profile applied, for a person. */
  applied: string[]
  rank: Rank
  /** `measured`; `stopped`: more than sweep_stop of the suite failed, so its tests are not classed; `skipped` or `not-tried` with the reason. */
  status: 'measured' | 'stopped' | 'skipped' | 'not-tried'
  reason?: string
  /** Runs that count, and those discarded with why. */
  runs: number[]
  discarded: string[]
  /** Tests reported, and those that failed at least once having passed every run on full hardware (on full hardware: those that failed there, which are not about hardware and never count below it). */
  observed: number
  failing: number
  /** The host reference of a container sweep: compared with the top for the environment class, never a level. */
  reference?: boolean
}

export interface TestRate {
  level: string
  k: number
  n: number
  rate: number
  low: number
  high: number
}

export interface SweepTest {
  test: string
  file: string
  rates: TestRate[]
  /** The fail rate never falls as hardware falls, and ends above the full-hardware rate. */
  rises: boolean
  /** The weakest level it passed every time, walking down from full hardware without a failure. */
  survived: string | null
  /** The first level, from the top, at which it failed. */
  firstFail: string | null
  class: CauseClass | null
  /** `flaky`: fails at or above ci_profile (a finding); `provoked`: only below it (headroom); `fails-on-full`: not about hardware; `environment`: its outcome on the host differs from the image's (a finding). */
  kind: 'flaky' | 'provoked' | 'fails-on-full' | 'environment'
  finding?: string
  /** For a finding: the level its repro runs, the strongest it failed at at or above ci_profile. */
  at?: string
  repro?: string
}

export interface SweepReport {
  suite: string
  ci: string | null
  reps: number
  levels: LevelResult[]
  /** Tests that failed anywhere; every other test passed at every level it ran. */
  tests: SweepTest[]
  steady: number
  /** The levels at which descent stopped, with the share that failed. */
  stops: string[]
  /** The weakest level at which the suite stayed green with every level above it green too; tests that fail on full hardware do not count. Null when nothing ran. */
  headroom: { level: string | null; rank: Rank | null }
  previous: { level: string | null; rank: Rank | null; at: number } | null
  /** Why the sweep before is not compared: it ran on another backend or in another image. */
  notCompared?: string
  runs: number[]
  /** Where the ladder ran: the host, or the container and its image id. */
  backend: 'host' | 'container'
  image: string | null
}

const FULL_RANK: Rank = [1, Number.MAX_SAFE_INTEGER, 2]

/** The levels of a sweep, most hardware first; a profile this machine cannot apply in full is kept with why. */
export function sweepLevels(config: BbyuConfig, m: Machine, names?: string[], dir = '.', root = '.'): { levels: SweepLevel[]; skipped: LevelResult[] } {
  const all = allProfiles(config)
  const wanted = (names ?? Object.keys(all)).filter((n) => n !== CONTAINER_FULL)
  for (const n of wanted) if (!all[n]) throw new ProbeError(`no profile ${n} (has: ${Object.keys(all).join(', ')})`)
  const container = config.hardware.backend === 'container'
  // Under the container backend the top is the same image with no limit, never a host run: a container changes more than the limit.
  const levels: SweepLevel[] = [container ? { name: CONTAINER_FULL, profile: applyProfile(CONTAINER_FULL, all[CONTAINER_FULL]!, config, m, dir, root), rank: FULL_RANK } : { name: FULL, profile: null, rank: FULL_RANK }]
  const skipped: LevelResult[] = []
  for (const name of wanted) {
    const spec = all[name]!
    const rank = hardwareRank(spec, m.cores)
    const a = applyProfile(name, spec, config, m, dir, root)
    if (a.skipped.length) skipped.push({ ...emptyLevel(name, a.applied, rank), status: 'skipped', reason: a.skipped.map((s) => `${s.part}: ${s.reason}`).join('; ') })
    else levels.push({ name, profile: a, rank })
  }
  const order = (x: Rank, y: Rank) => y[0] - x[0] || (y[1] === x[1] ? 0 : y[1] > x[1] ? 1 : -1) || y[2] - x[2]
  levels.sort((x, y) => (isTop(x.name) ? -1 : isTop(y.name) ? 1 : order(x.rank, y.rank)))
  return { levels, skipped }
}

const emptyLevel = (level: string, applied: string[], rank: Rank): LevelResult => ({ level, applied, rank, status: 'measured', runs: [], discarded: [], observed: 0, failing: 0 })

/** The default runner: the whole suite under the level's profile, as a probe run. */
function suiteRunner(root: string, config: BbyuConfig, suite: string, store: Store): SweepRunner {
  return async (level) => {
    const r = await runSuite(root, config, suite, store, { purpose: 'probe', ...(level.profile ? { profile: level.profile } : {}), ...(level.reference ? { onHost: true } : {}) })
    const results = [...outcomes(store, r.runId).values()].filter((o) => o.status !== 'skipped').map((o) => ({ test: o.label, file: o.file, failed: failedStatus(o.status) }))
    const error = r.status === 'timeout' ? 'timed out' : r.status === 'error' && !r.unreached ? (r.reportError ?? 'no report') : null
    return { runId: r.runId, unreached: r.unreached ?? null, error, results }
  }
}

interface Tallies {
  /** Per level, per test: failures and runs. */
  by: Map<string, Map<string, { k: number; n: number; file: string }>>
}

/** Run one level `reps` times; a discarded run is noted and not counted. */
async function runLevel(level: SweepLevel, reps: number, run: SweepRunner, t: Tallies, out: SweepReport, onFull: Set<string>): Promise<LevelResult> {
  const r: LevelResult = { ...emptyLevel(level.name, level.profile?.applied ?? [], level.rank), ...(level.reference ? { reference: true } : {}) }
  const tally = new Map<string, { k: number; n: number; file: string }>()
  t.by.set(level.name, tally)
  for (let i = 1; i <= reps; i++) {
    const x = await run(level, i)
    if (x.runId !== null) out.runs.push(x.runId)
    if (x.unreached) {
      r.discarded.push(`run ${i}: condition not reached: ${x.unreached}`)
      continue
    }
    if (x.runId !== null) r.runs.push(x.runId)
    if (x.error) r.discarded.push(`run ${i}: ${x.error}`)
    for (const res of x.results) {
      const c = tally.get(res.test) ?? { k: 0, n: 0, file: res.file }
      c.n++
      if (res.failed) c.k++
      tally.set(res.test, c)
    }
  }
  r.observed = tally.size
  const failed = [...tally].filter(([, c]) => c.k > 0).map(([test]) => test)
  if (level.reference) {
    r.failing = failed.length
    return r
  }
  if (isTop(level.name)) for (const test of failed) onFull.add(test)
  r.failing = isTop(level.name) ? failed.length : failed.filter((test) => !onFull.has(test)).length
  return r
}

/** Why a level stops descent, or null: more than the stop share failed, or nothing reported. */
function stopReason(r: LevelResult, stop: number): string | null {
  if (isTop(r.level) || r.reference) return null
  if (!r.observed) return r.discarded.length ? `no test reported (${r.discarded[0]})` : 'no run counted'
  const share = r.failing / r.observed
  return share > stop ? `${r.failing} of ${r.observed} tests failed (${Math.round(share * 100)}%, above flake.sweep_stop ${Math.round(stop * 100)}%)` : null
}

const CLASS_OF_RESOURCE: Record<string, CauseClass> = { cpu: 'async-wait', io: 'async-wait', memory: 'memory-pressure', gpu: 'gpu-contention' }

/** Rates per level, the trend, the level it survived and where it first failed. */
function testRates(test: string, levels: LevelResult[], t: Tallies): Pick<SweepTest, 'rates' | 'rises' | 'survived' | 'firstFail'> {
  const rates: TestRate[] = []
  for (const l of levels) {
    const c = t.by.get(l.level)?.get(test)
    if (!c?.n) continue
    const w = wilson(c.k, c.n)
    rates.push({ level: l.level, k: c.k, n: c.n, rate: c.k / c.n, low: w.low, high: w.high })
  }
  const rises = rates.length > 1 && rates.every((r, i) => i === 0 || r.rate >= rates[i - 1]!.rate) && rates.at(-1)!.rate > rates[0]!.rate
  let survived: string | null = null
  for (const r of rates) {
    if (r.k) break
    survived = r.level
  }
  return { rates, rises, survived, firstFail: rates.find((r) => r.k > 0)?.level ?? null }
}

/**
 * Class a test that passed on full hardware: the resource of the first profile
 * it failed under. A finding when it failed at or above ci_profile, else provoked.
 */
function classTest(x: SweepTest, classing: Map<string, SweepLevel>, ci: Rank | null): SweepTest {
  const failing = x.rates.filter((r) => r.k > 0 && classing.has(r.level)).map((r) => classing.get(r.level)!)
  if (!failing.length) return x
  const resource = profileResource(failing[0]!.profile!.spec)
  const onCi = ci ? failing.find((l) => dominates(l.rank, ci)) : undefined
  return { ...x, class: resource ? CLASS_OF_RESOURCE[resource]! : 'unknown', kind: onCi ? 'flaky' : 'provoked' }
}

/**
 * The weakest level the suite stayed green at, with every level that has at
 * least its hardware green too. A profile that trades one resource for another
 * (a busy GPU, a memory cap) does not block the CPU levels below full.
 */
function headroomOf(levels: LevelResult[]): SweepReport['headroom'] {
  const ran = levels.filter((l) => l.status === 'measured' || l.status === 'stopped')
  const green = (l: LevelResult) => l.status === 'measured' && l.observed > 0 && (isTop(l.level) || !l.failing)
  const ok = ran.filter((l) => green(l) && ran.every((o) => o === l || !dominates(o.rank, l.rank) || green(o)))
  const h = ok.at(-1)
  return h ? { level: h.level, rank: h.rank } : { level: null, rank: null }
}

/** The sweep before, or why it is not compared: a headroom found on another backend or in another image says nothing about this one. */
function previousHeadroom(store: Store, suite: string, backend: 'host' | 'container', image: string | null): Pick<SweepReport, 'previous' | 'notCompared'> {
  const row = store.db.prepare("SELECT at, record FROM probes WHERE kind='hardware' AND suite=? ORDER BY id DESC LIMIT 1").get(suite) as { at: number; record: string } | undefined
  if (!row) return { previous: null }
  const r = JSON.parse(row.record) as SweepReport
  const why = sweepDiffers({ backend: r.backend ?? 'host', image: r.image ?? null }, { backend, image })
  if (why) return { previous: null, notCompared: why }
  return { previous: { level: r.headroom.level, rank: r.headroom.rank, at: Number(row.at) } }
}

/** Why two sweeps are not compared, or null: their backends or image ids differ. */
export function sweepDiffers(before: { backend: string; image: string | null }, now: { backend: string; image: string | null }): string | null {
  if (before.backend !== now.backend) return `the sweep before ran on the ${before.backend} backend, this one on the ${now.backend} backend: not compared`
  if (before.image !== now.image) return `the sweep before ran in image ${before.image}, this one in ${now.image}: not compared`
  return null
}

export async function sweepHardware(root: string, store: Store, config: BbyuConfig, suite: string, opts: SweepOptions = {}, deps: SweepDeps = {}): Promise<SweepReport> {
  const sc = config.suites[suite]
  if (!sc) throw new ProbeError(`no suite ${suite} in config`)
  const load = (deps.load ?? (() => os.loadavg()[0]))()
  if (load > config.ab.max_load) throw new ProbeError(`host load ${load.toFixed(2)} is above ab.max_load ${config.ab.max_load}; a sweep on a busy host would class the host, not the tests`)
  const holder = suiteHolder(root, suite)
  if (holder !== null) throw new ProbeError(`suite ${suite} is in use by bbyu process ${holder}; a sweep must not overlap another run`)
  const machine = deps.machine ?? hostMachine((t) => whichOnPath(t))
  const { levels, skipped } = sweepLevels(config, machine, opts.profiles, path.resolve(root, sc.cwd), root)
  const image = pinImage(root, levels)
  const backend = image === null ? 'host' : 'container'
  const ci = config.ci_profile
  const ciRank = ci ? hardwareRank(allProfiles(config)[ci]!, machine.cores) : null
  const reps = opts.reps ?? 2
  const out: SweepReport = { suite, ci, reps, levels: [], tests: [], steady: 0, stops: [], headroom: { level: null, rank: null }, ...previousHeadroom(store, suite, backend, image), runs: [], backend, image }
  const t: Tallies = { by: new Map() }
  const run = deps.runner ?? suiteRunner(root, config, suite, store)
  const onFull = new Set<string>()
  const release = holdSuite(root, suite)
  try {
    if (image !== null) out.levels.push(await runLevel({ name: HOST_REFERENCE, profile: null, rank: FULL_RANK, reference: true }, reps, run, t, out, onFull))
    await descend(levels, reps, run, t, out, onFull, config.flake.sweep_stop)
  } finally {
    release()
  }
  out.levels.push(...skipped)
  out.headroom = headroomOf(out.levels.filter((l) => !l.reference && l.status !== 'skipped' && l.status !== 'not-tried'))
  classify(root, config, suite, out, levels, t, ciRank)
  storeSweep(store, config, out, levels)
  return out
}

/**
 * Pin every level to one image id, so no level is compared with a run in
 * another image. Returns the id; null on the host.
 */
function pinImage(root: string, levels: SweepLevel[]): string | null {
  const top = levels[0]?.profile?.container
  if (!top) return null
  const id = ensureImage(top, root)
  for (const l of levels) if (l.profile?.container) l.profile.container.imageId = id
  return id
}

/** A test whose outcome on the host differs from its outcome in the image, on full hardware both: the environment class. */
function environmentTest(test: string, file: string, out: SweepReport, t: Tallies): SweepTest | null {
  const host = t.by.get(HOST_REFERENCE)?.get(test)
  const top = t.by.get(CONTAINER_FULL)?.get(test)
  if (!host?.n || !top?.n || !separates('either', top, host)) return null
  const rate = (level: string, c: { k: number; n: number }): TestRate => ({ level, k: c.k, n: c.n, rate: c.k / c.n, ...wilson(c.k, c.n) })
  return { test, file, rates: [rate(HOST_REFERENCE, host), rate(CONTAINER_FULL, top)], rises: false, survived: null, firstFail: top.k ? CONTAINER_FULL : HOST_REFERENCE, class: 'environment', kind: 'environment', at: CONTAINER_FULL }
}

/** Each level from the top down; below a level where descent stopped, nothing that has less of its hardware runs. */
async function descend(levels: SweepLevel[], reps: number, run: SweepRunner, t: Tallies, out: SweepReport, onFull: Set<string>, stop: number) {
  const stopped: LevelResult[] = []
  for (const level of levels) {
    const below = stopped.find((s) => dominates(s.rank, level.rank))
    if (below) {
      out.levels.push({ ...emptyLevel(level.name, level.profile?.applied ?? [], level.rank), status: 'not-tried', reason: `descent stopped at ${below.level}` })
      continue
    }
    const r = await runLevel(level, reps, run, t, out, onFull)
    const why = stopReason(r, stop)
    if (why) {
      r.status = 'stopped'
      r.reason = why
      stopped.push(r)
      out.stops.push(`${r.level}: ${why}`)
    }
    out.levels.push(r)
  }
}

/** Per-test rates and classes, for every test that failed anywhere. */
function classify(root: string, config: BbyuConfig, suite: string, out: SweepReport, levels: SweepLevel[], t: Tallies, ciRank: Rank | null) {
  const ran = out.levels.filter((l) => !l.reference && (l.status === 'measured' || l.status === 'stopped'))
  // A stopped level's single-test results say nothing about the test: shown, never classed.
  const classing = new Map(levels.filter((l) => !isTop(l.name) && out.levels.find((r) => r.level === l.name)?.status === 'measured').map((l) => [l.name, l]))
  const names = new Map<string, string>()
  for (const tally of t.by.values()) for (const [test, c] of tally) names.set(test, c.file)
  for (const [test, file] of [...names].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const env = environmentTest(test, file, out, t)
    if (env) {
      env.finding = findingId('flaky', `${suite}:${test}`)
      env.repro = reproCommand(root, config, suite, sweepCondition(levels[0]!), file, env.finding)
      out.tests.push(env)
      continue
    }
    const r = testRates(test, ran, t)
    if (!r.firstFail) {
      out.steady++
      continue
    }
    const full = r.rates.find((x) => isTop(x.level))
    const base: SweepTest = { test, file, ...r, class: null, kind: 'provoked' }
    if (!full || full.k > 0) {
      out.tests.push({ ...base, kind: 'fails-on-full' })
      continue
    }
    const x = classTest(base, classing, ciRank)
    if (x.kind === 'flaky') {
      const level = classing.get(x.rates.find((q) => q.k > 0 && classing.has(q.level) && dominates(classing.get(q.level)!.rank, ciRank!))!.level)!
      x.finding = findingId('flaky', `${suite}:${test}`)
      x.at = level.name
      x.repro = reproCommand(root, config, suite, sweepCondition(level), file, x.finding)
    }
    out.tests.push(x)
  }
}

/** The condition `bbyu flake repro` runs for a sweep finding: the whole suite under the profile. */
export function sweepCondition(level: SweepLevel): Condition {
  return { perturbation: 'profile', label: `profile ${level.name} (${level.profile!.applied.join(', ')})`, scope: 'suite', profile: level.profile! }
}

/**
 * Keep the sweep (kind `hardware`, with its headroom) and, for each finding,
 * a hunt-shaped result (kind `flake`), so `bbyu flake repro` and `bbyu flake list`
 * see it like a hunt's.
 */
function storeSweep(store: Store, config: BbyuConfig, r: SweepReport, levels: SweepLevel[]) {
  saveProbe(store, 'hardware', r.suite, r)
  const flaky = r.tests.filter((x) => x.kind === 'flaky' || x.kind === 'environment')
  if (!flaky.length) return
  const byName = new Map(levels.map((l) => [l.name, l]))
  const results: HuntResult[] = flaky.map((x) => {
    const at = x.rates.find((q) => q.level === x.at)!
    const level = byName.get(at.level)!
    const full = x.rates.find((q) => (x.kind === 'environment' ? q.level === HOST_REFERENCE : isTop(q.level)))!
    return {
      test: x.test,
      file: x.file,
      finding: x.finding!,
      class: x.class!,
      provoked: false,
      source: 'sweep',
      perturbation: null,
      condition: sweepCondition(level),
      tally: { k: at.k, n: at.n },
      rate: at.rate,
      interval: { low: at.low, high: at.high },
      baseline: { k: full.k, n: full.n },
      load: null,
      fix: x.class === 'unknown' ? null : classFix(config.suites[r.suite]!, x.class!),
      repro: x.repro!,
      observed: { k: at.k, n: at.n },
      observations: at.n,
      floor: detectionFloor(at.n),
      evidence: { fail: null, pass: null },
      message: '',
    }
  })
  for (const x of results) x.message = x.class === 'environment' ? environmentMessage(x, r.image) : sweepMessage(x, r.ci)
  saveProbe(store, 'flake', r.suite, { suite: r.suite, source: 'sweep', runs: r.runs, results })
  const found: MeasuredFinding[] = results.map((x) => ({
    rule: 'flaky',
    subject: x.test,
    file: x.file,
    value: Math.round((x.rate ?? 0) * 1000) / 1000,
    severity: 'medium',
    message: x.message!,
    fix: x.fix ?? '',
  }))
  upsertMeasured(store, r.suite, found)
}

/** The message of a sweep's `flaky` finding. */
export function sweepMessage(x: { class: string; tally: { k: number; n: number } | null; condition: { label: string } | null; baseline: { k: number; n: number }; finding: string }, ci: string | null): string {
  return `${x.class}: fails ${x.tally?.k ?? 0}/${x.tally?.n ?? 0} under ${x.condition?.label ?? '?'}, at or above ci_profile ${ci ?? '?'}, against ${x.baseline.k}/${x.baseline.n} on full hardware; bbyu flake repro ${x.finding}`
}

/** The message of an environment finding: the outcome in the image against the host's, naming the image. */
export function environmentMessage(x: { tally: { k: number; n: number } | null; baseline: { k: number; n: number }; finding: string }, image: string | null): string {
  return `environment: fails ${x.tally?.k ?? 0}/${x.tally?.n ?? 0} in image ${image ?? '?'} with no limit (${CONTAINER_FULL}), against ${x.baseline.k}/${x.baseline.n} on the host on full hardware: the image differs from the host, not the hardware; bbyu flake repro ${x.finding}`
}

const pct = (x: number) => `${Math.round(x * 100)}%`

function levelLine(l: LevelResult): string {
  const what = l.applied.length ? ` (${l.applied.join(', ')})` : ''
  if (l.status === 'skipped' || l.status === 'not-tried') return `  ${l.level}${what}: ${l.status}: ${l.reason}`
  if (l.reference) return `  ${l.level} (the host on full hardware, a reference for the image, not a level): ${l.observed} tests, ${l.failing} failed`
  if (isTop(l.level)) return `  ${l.level}${what}: ${l.observed} tests${l.failing ? `, ${l.failing} failed on full hardware (not about hardware: left out below)` : ', all passed'}${l.discarded.length ? `; discarded ${l.discarded.join('; ')}` : ''}`
  return `  ${l.level}${what}: ${l.failing} of ${l.observed} tests failed${l.status === 'stopped' ? `; stopped descending: ${l.reason}` : ''}${l.discarded.length ? `; discarded ${l.discarded.join('; ')}` : ''}`
}

function testLines(x: SweepTest, ci: string | null): string[] {
  const rates = x.rates.map((q) => `${q.level} ${q.k}/${q.n} (${pct(q.rate)}, CI ${pct(q.low)}–${pct(q.high)})`).join(' · ')
  if (x.kind === 'fails-on-full') return [`  ${x.test}: fails on full hardware too, so not about hardware: ${rates}`]
  if (x.kind === 'environment') return [`  ${x.test}: environment: its outcome in the image differs from the host's, both on full hardware: ${rates}`, `    repro: bbyu flake repro ${x.finding}`, `           ${x.repro}`]
  const L = [
    `  ${x.test}: ${x.class}, ${x.kind === 'flaky' ? `flaky at or above ci_profile ${ci}` : 'provoked (below ci_profile; headroom, info only)'}`,
    `    ${rates}`,
    `    ${x.rises ? 'rises as hardware falls' : 'does not rise steadily as hardware falls'}; survived ${x.survived ?? 'nothing'}; first failed at ${x.firstFail}`,
  ]
  if (x.repro) L.push(`    repro: bbyu flake repro ${x.finding}`, `           ${x.repro}`)
  return L
}

export function formatSweep(r: SweepReport): string {
  const L = [`hardware sweep of ${r.suite}: ${r.reps} run${r.reps === 1 ? '' : 's'} per level${r.image ? ` in image ${r.image}` : ''}, ci_profile ${r.ci ?? 'not set (every failure is provoked: set ci_profile to turn failures on CI-like hardware into findings)'}`]
  L.push(...r.levels.map(levelLine))
  L.push(`  headroom: ${r.headroom.level ?? 'none (red on full hardware)'}${r.previous ? `, ${headroomChange(r.headroom, r.previous)}` : r.notCompared ? `; ${r.notCompared}` : ''}`)
  for (const x of r.tests) L.push(...testLines(x, r.ci))
  L.push(`  ${r.steady} test${r.steady === 1 ? '' : 's'} passed at every level ${r.steady === 1 ? 'it' : 'they'} ran`)
  return L.join('\n') + '\n'
}
