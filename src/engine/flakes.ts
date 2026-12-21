/**
 * The flake record (docs/FLAKINESS.md sections 3, 5 and 9), built from runs the
 * store already holds. A test is flaky on a code tree when that tree saw it both
 * fail and pass, in two runs or in one run's retries. Nothing here runs a test.
 */
import type { TestStatus } from '../core/model.js'
import { detectionFloor, wilson } from '../core/stats.js'
import { createHash } from 'node:crypto'
import type { Store } from '../store/db.js'
import { label, recordMeasured, type MeasuredFinding } from '../probes/common.js'
import type { LoadConfig } from '../core/config.js'
import { dominates, type Rank } from '../runners/profile.js'
import { analyzeLoad, associationText, LOAD_METRICS, type LoadReport, type LoadSubject } from './loadstats.js'

/**
 * Runs that ran the code as it is. Mutant, probe and replay runs change the code
 * or the conditions on purpose, so they are left out. A/B repetitions are kept:
 * each carries the tree its arm checked out, and only runs of one tree meet. A
 * flake hunt's unperturbed runs (`hunt`) are kept too: a flip there is a flip.
 */
export const FLAKE_PURPOSES = ['suite', 'experiment', 'baseline', 'hunt'] as const

export interface FlakeOptions {
  /** Single-linkage threshold on Jaccard distance between tests' failing runs. */
  clusterDistance: number
  /** Test each flaky test and cluster against the load sampled during its runs (docs/FLAKINESS.md 14.2). */
  load?: LoadConfig
}

export interface Condition {
  /** A load metric (cpu_foreign, gpu_util_foreign, ...), cores, variant or start. */
  name: string
  /** One sentence, worded as an association. */
  text: string
}

export interface FlakyTest {
  test: string
  file: string
  /** First attempts that failed on a tree where the test also passed. */
  flips: number
  /** Runs on trees where the test passed at least once. */
  observations: number
  rate: number
  interval: { low: number; high: number }
  /** Runs in which a failed attempt was followed by a passing retry. */
  retryPasses: number
  /** Failure fingerprints, most frequent first. */
  fingerprints: string[]
  /** A message of one of its failures, for a person to read. */
  message: string | null
  conditions: Condition[]
  /** When the latest flip's run started (ms). */
  lastFlip: number
  /** Seconds of its failed attempts and passing retries. */
  secondsLost: number
  /** The runs whose first attempt flipped, and those whose first attempt passed, on its flaky trees. */
  failRuns: number[]
  passRuns: number[]
}

export interface FlakeGroup {
  /** `cluster`: tests that fail in the same runs. `fingerprint`: the rest, by failure. */
  kind: 'cluster' | 'fingerprint'
  /** The fingerprint the group's failures share most, or null when none was recorded. */
  fingerprint: string | null
  /** Unique within the suite; the measured finding's subject. */
  key: string
  tests: FlakyTest[]
  /** The runs in which any of its tests flipped. */
  runs: number
  /** Seconds lost to its flips, counted as for the suite. */
  secondsLost: number
}

export interface FlakeReport {
  suite: string
  /** Runs considered. */
  runs: number
  /** Of those, runs on a (variant, tree) that was run more than once: the ones that can show a flip between runs. */
  repeatRuns: number
  /** Runs with no tree recorded: only a retry inside the run can show a flip. */
  unknownTree: number
  trees: number
  tests: number
  /** Runs in which at least one test flipped. */
  flakyRuns: number
  flakyRunRate: number
  secondsLost: number
  /** A flip rate above this would have shown with 95% probability over the repeat runs; 1 when no tree was run twice. */
  floor: number
  flaky: FlakyTest[]
  groups: FlakeGroup[]
  /** Load against flakes, when asked for (FlakeOptions.load). */
  load?: LoadReport
  /** The weakest hardware the suite stayed green on, from the last two `bbyu probe hardware` sweeps; absent before any sweep. */
  headroom?: Headroom
  /** Where the runs ran (`host`, or `container <image id>`); a flip is counted only between runs of the same one. */
  environments: string[]
}

export interface HeadroomPoint {
  level: string | null
  rank: Rank | null
  at: number
}

export interface Headroom extends HeadroomPoint {
  previous: HeadroomPoint | null
  /** How it moved since the sweep before, for a person; null for the first sweep. */
  change: string | null
}

/** Headroom from the last two sweeps of a suite. */
export function headroom(store: Store, suite: string): Headroom | null {
  const rows = store.db.prepare("SELECT at, record FROM probes WHERE kind='hardware' AND suite=? ORDER BY id DESC LIMIT 2").all(suite) as { at: number; record: string }[]
  const [now, before] = rows.map((r) => {
    const rec = JSON.parse(r.record) as { headroom: { level: string | null; rank: Rank | null }; backend?: string; image?: string | null }
    return { ...rec.headroom, at: Number(r.at), env: environmentKey(rec.backend ?? 'host', rec.image ?? null) }
  })
  if (!now) return null
  const point = (x: typeof now) => ({ level: x.level, rank: x.rank, at: x.at })
  // A headroom found on another backend or in another image says nothing about this one.
  if (before && before.env !== now.env) return { ...point(now), previous: null, change: `not compared with the sweep before (${before.env}, now ${now.env})` }
  return { ...point(now), previous: before ? point(before) : null, change: before ? headroomChange(now, before) : null }
}

/**
 * How the headroom moved since the sweep before. It SHRANK when the suite now
 * needs more hardware to stay green: the early warning. Profiles that trade
 * one resource for another move it sideways.
 */
export function headroomChange(now: { level: string | null; rank: Rank | null }, before: HeadroomPoint): string {
  const when = new Date(before.at).toISOString().slice(0, 10)
  if (now.level === before.level) return `unchanged since ${when}`
  const shrank = !now.rank || (before.rank && dominates(now.rank, before.rank))
  const grew = !before.rank || (now.rank && dominates(before.rank, now.rank))
  return `${shrank ? 'SHRANK' : grew ? 'grew' : 'moved'} from ${before.level ?? 'none'} (${when})`
}

interface RunRec {
  id: number
  variant: string | null
  tree: string | null
  startedAt: number
  wall: number
  load: number | null
  cores: number | null
  status: string
  cold: boolean
  /** `host`, or `container <image id>`. */
  env: string
}

interface Attempt {
  attempt: number
  status: TestStatus
  seconds: number
  message: string | null
  fingerprint: string | null
}

const failed = (s: TestStatus) => s === 'failed' || s === 'error'

/**
 * The (variant, tree, environment) a run belongs to; a run with no tree is a
 * group of its own. Runs of another backend or image are never compared
 * (docs/FLAKINESS.md 14.5): a test that passes on the host and fails in the
 * image is not flaky, it depends on the environment.
 */
const groupOf = (r: RunRec) => (r.tree === null ? `run:${r.id}` : `${r.variant ?? ''}\u0000${r.tree}\u0000${r.env}`)

/** Where a run ran, as the flake record compares runs. */
export const environmentKey = (backend: string | null, image: string | null) => (backend === 'container' ? `container ${image ?? '?'}` : 'host')

function loadRuns(store: Store, suite: string): RunRec[] {
  const rows = store.db
    .prepare(
      `SELECT r.id, r.variant, r.tree_hash, r.started_at, r.wall_s, r.load_before, r.cores, r.status, r.backend, r.image_id, MAX(COALESCE(e.cold, 0)) cold
       FROM runs r LEFT JOIN experiment_reps e ON e.run_id = r.id
       WHERE r.suite = ? AND r.purpose IN (${FLAKE_PURPOSES.map(() => '?').join(',')})
       GROUP BY r.id ORDER BY r.started_at, r.id`,
    )
    .all(suite, ...FLAKE_PURPOSES) as { id: number; variant: string | null; tree_hash: string | null; started_at: number; wall_s: number | null; load_before: number | null; cores: number | null; status: string; backend: string | null; image_id: string | null; cold: number }[]
  const seen = new Set<string>()
  return rows.map((r) => {
    const rec: RunRec = { id: Number(r.id), variant: r.variant, tree: r.tree_hash, startedAt: Number(r.started_at), wall: r.wall_s ?? 0, load: r.load_before, cores: r.cores, status: r.status, cold: false, env: environmentKey(r.backend, r.image_id) }
    // Cold: the experiment said so, or it is the first run of its tree (nothing built or cached for it yet).
    const g = groupOf(rec)
    rec.cold = Number(r.cold) === 1 || (rec.tree !== null && !seen.has(g))
    seen.add(g)
    return rec
  })
}

/** Every test's attempts per run, by test label. */
function loadAttempts(store: Store, runIds: number[]): Map<string, { file: string; byRun: Map<number, Attempt[]> }> {
  const out = new Map<string, { file: string; byRun: Map<number, Attempt[]> }>()
  if (!runIds.length) return out
  const st = store.db.prepare(
    'SELECT r.run_id, r.attempt, r.status, r.seconds, r.message, r.fingerprint, t.file, t.name, t.project FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id = ? ORDER BY t.file, t.name, t.project, r.attempt',
  )
  for (const id of runIds) {
    for (const row of st.all(id) as { run_id: number; attempt: number; status: TestStatus; seconds: number; message: string | null; fingerprint: string | null; file: string; name: string; project: string }[]) {
      const key = label(row)
      let t = out.get(key)
      if (!t) out.set(key, (t = { file: row.file, byRun: new Map() }))
      const list = t.byRun.get(id) ?? []
      list.push({ attempt: Number(row.attempt), status: row.status, seconds: row.seconds, message: row.message, fingerprint: row.fingerprint })
      t.byRun.set(id, list)
    }
  }
  return out
}

interface TestFacts {
  test: FlakyTest
  /** Runs where the first attempt failed on a tree where it also passed. */
  flipRuns: Set<number>
  /** Runs of those trees where its first attempt passed. */
  passRuns: Set<number>
  /** Seconds of its failed attempts and its passing retries, per flip run. */
  lost: Map<number, number>
}

function facts(key: string, file: string, byRun: Map<number, Attempt[]>, runs: Map<number, RunRec>): TestFacts | null {
  // The trees on which this test passed at least once, in any attempt.
  const passedOn = new Set<string>()
  for (const [id, atts] of byRun) if (atts.some((a) => a.status === 'passed')) passedOn.add(groupOf(runs.get(id)!))
  const flipRuns = new Set<number>()
  const passRuns = new Set<number>()
  const lost = new Map<number, number>()
  const fps = new Map<string, number>()
  let observations = 0
  let retryPasses = 0
  let message: string | null = null
  for (const [id, atts] of [...byRun].sort((a, b) => a[0] - b[0])) {
    const first = atts[0]
    if (!first || first.status === 'skipped' || !passedOn.has(groupOf(runs.get(id)!))) continue
    observations++
    if (!failed(first.status)) {
      passRuns.add(id)
      continue
    }
    flipRuns.add(id)
    if (atts.some((a) => a.attempt > first.attempt && a.status === 'passed')) retryPasses++
    lost.set(id, atts.reduce((s, a) => s + (failed(a.status) || a.attempt > first.attempt ? a.seconds : 0), 0))
    for (const a of atts.filter((x) => failed(x.status))) {
      if (a.fingerprint) fps.set(a.fingerprint, (fps.get(a.fingerprint) ?? 0) + 1)
      message ??= a.message
    }
  }
  if (!flipRuns.size) return null
  const fingerprints = [...fps].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([f]) => f)
  return {
    test: { test: key, file, flips: flipRuns.size, observations, rate: flipRuns.size / observations, interval: wilson(flipRuns.size, observations), retryPasses, fingerprints, message, conditions: [], lastFlip: Math.max(...[...flipRuns].map((id) => runs.get(id)!.startedAt)), secondsLost: round3([...lost.values()].reduce((a, b) => a + b, 0)), failRuns: [...flipRuns], passRuns: [...passRuns] },
    flipRuns,
    passRuns,
    lost,
  }
}

const round3 = (x: number) => Math.round(x * 1000) / 1000
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2))

/**
 * Conditions that separate a test's failing runs from its passing ones without
 * overlap: cores, variant, cold start. Needs two of each; anything less is a
 * coincidence waiting to happen. Load is not here: `loadConditions` tests it
 * with an AUC and a Holm correction (docs/FLAKINESS.md 14.2).
 */
export function conditions(fail: RunRec[], pass: RunRec[]): Condition[] {
  if (fail.length < 2 || pass.length < 2) return []
  const out: Condition[] = []
  const numeric = (name: 'cores', get: (r: RunRec) => number | null, what: string) => {
    const f = fail.map(get)
    const p = pass.map(get)
    if (f.some((x) => x === null) || p.some((x) => x === null)) return
    const fv = f as number[]
    const pv = p as number[]
    if (Math.min(...fv) > Math.max(...pv)) out.push({ name, text: `failed only with ${what} ≥ ${fmt(Math.min(...fv))}; passed with ${what} ≤ ${fmt(Math.max(...pv))}` })
    else if (Math.max(...fv) < Math.min(...pv)) out.push({ name, text: `failed only with ${what} ≤ ${fmt(Math.max(...fv))}; passed with ${what} ≥ ${fmt(Math.min(...pv))}` })
  }
  numeric('cores', (r) => r.cores, 'cores')
  const categorical = (name: 'variant' | 'start', get: (r: RunRec) => string, text: (v: string) => string) => {
    const f = new Set(fail.map(get))
    const [v] = f
    if (f.size === 1 && !pass.some((r) => get(r) === v)) out.push({ name, text: text(v!) })
  }
  categorical('variant', (r) => r.variant ?? '(none)', (v) => `failed only in variant ${v}, which no passing run used`)
  categorical('start', (r) => (r.cold ? 'cold' : 'warm'), (v) => (v === 'cold' ? 'failed only on cold runs (the first on their tree, or a cold A/B repetition); passed only on warm ones' : 'failed only on warm runs; passed only on cold ones'))
  return out.map((c) => ({ ...c, text: `${c.text} (an association over ${fail.length} failing and ${pass.length} passing runs, not a proven cause)` }))
}

/** Jaccard distance between two sets of run ids. */
export function jaccard(a: Set<number>, b: Set<number>): number {
  let both = 0
  for (const x of a) if (b.has(x)) both++
  const either = a.size + b.size - both
  return either === 0 ? 0 : 1 - both / either
}

/** Single-linkage clusters: items join when within `threshold` of any member. Returns index groups. */
export function singleLinkage(sets: Set<number>[], threshold: number): number[][] {
  const parent = sets.map((_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)))
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) if (jaccard(sets[i]!, sets[j]!) <= threshold) parent[find(j)] = find(i)
  const groups = new Map<number, number[]>()
  sets.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]))
  return [...groups.values()]
}

function topFingerprint(tests: FlakyTest[]): string | null {
  const n = new Map<string, number>()
  for (const t of tests) t.fingerprints.forEach((f, i) => n.set(f, (n.get(f) ?? 0) + (t.fingerprints.length - i)))
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null
}

/**
 * Seconds lost: a failed run whose every failing test flipped was rerun for
 * nothing, so its whole wall time is lost; in any other run, the flipping
 * tests' failed attempts and retries are.
 */
function secondsLostIn(flipsIn: Map<number, Set<string>>, all: TestFacts[], attempts: Map<string, { byRun: Map<number, Attempt[]> }>, runs: Map<number, RunRec>): number {
  let lost = 0
  for (const [id, flipped] of flipsIn) {
    const finalFailures = [...attempts].filter(([, t]) => {
      const atts = t.byRun.get(id)
      return !!atts?.length && failed(atts.at(-1)!.status)
    })
    const run = runs.get(id)!
    const wasted = run.status === 'failed' && finalFailures.length > 0 && finalFailures.every(([k]) => flipped.has(k))
    lost += wasted ? run.wall : all.reduce((s, f) => s + (f.lost.get(id) ?? 0), 0)
  }
  return lost
}

/** Seconds lost to one group's flips: secondsLostIn over its members alone. */
function groupLoss(members: TestFacts[], attempts: Map<string, { byRun: Map<number, Attempt[]> }>, runs: Map<number, RunRec>): number {
  const mine = new Map<number, Set<string>>()
  for (const f of members) for (const id of f.flipRuns) mine.set(id, (mine.get(id) ?? new Set()).add(f.test.test))
  return round3(secondsLostIn(mine, members, attempts, runs))
}

/** Co-failure clusters of two or more tests, then the rest grouped by their failure fingerprint. */
function buildGroups(all: TestFacts[], threshold: number, lostBy: (members: TestFacts[]) => number): FlakeGroup[] {
  const groups: FlakeGroup[] = []
  const byFp = new Map<string, TestFacts[]>()
  const runsOf = (members: TestFacts[]) => new Set(members.flatMap((m) => [...m.flipRuns])).size
  for (const c of singleLinkage(
    all.map((f) => f.flipRuns),
    threshold,
  )) {
    const members = c.map((i) => all[i]!)
    if (members.length < 2) {
      const fp = members[0]!.test.fingerprints[0] ?? ''
      byFp.set(fp, [...(byFp.get(fp) ?? []), members[0]!])
      continue
    }
    const tests = members.map((m) => m.test)
    const fp = topFingerprint(tests)
    const key = fp ?? 'tests:' + createHash('sha1').update(tests.map((t) => t.test).sort().join('\n')).digest('hex').slice(0, 16)
    groups.push({ kind: 'cluster', fingerprint: fp, key, tests, runs: runsOf(members), secondsLost: lostBy(members) })
  }
  for (const [fp, members] of byFp) groups.push({ kind: 'fingerprint', fingerprint: fp || null, key: fp || 'no-message', tests: members.map((m) => m.test), runs: runsOf(members), secondsLost: lostBy(members) })
  return groups.sort((a, b) => b.tests.length - a.tests.length || b.runs - a.runs || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.key < b.key ? -1 : 1))
}

/** Build the flake record of one suite from the store. Deterministic for a given store. */
export function analyzeFlakes(store: Store, suite: string, opts: FlakeOptions): FlakeReport {
  const runList = loadRuns(store, suite)
  const runs = new Map(runList.map((r) => [r.id, r]))
  const attempts = loadAttempts(store, runList.map((r) => r.id))
  const perGroup = new Map<string, number>()
  for (const r of runList) perGroup.set(groupOf(r), (perGroup.get(groupOf(r)) ?? 0) + 1)

  const all: TestFacts[] = []
  for (const [key, t] of [...attempts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const f = facts(key, t.file, t.byRun, runs)
    if (!f) continue
    f.test.conditions = conditions([...f.flipRuns].map((id) => runs.get(id)!), [...f.passRuns].map((id) => runs.get(id)!))
    all.push(f)
  }
  all.sort((a, b) => b.test.rate - a.test.rate || b.test.flips - a.test.flips || (a.test.test < b.test.test ? -1 : 1))

  const flipsIn = new Map<number, Set<string>>()
  for (const f of all) for (const id of f.flipRuns) flipsIn.set(id, (flipsIn.get(id) ?? new Set()).add(f.test.test))
  const groups = buildGroups(all, opts.clusterDistance, (members) => groupLoss(members, attempts, runs))
  const load = withLoad(store, suite, all, groups, runList, opts.load)

  const repeatRuns = runList.filter((r) => r.tree !== null && perGroup.get(groupOf(r))! > 1).length
  const room = headroom(store, suite)
  return {
    suite,
    runs: runList.length,
    repeatRuns,
    unknownTree: runList.filter((r) => r.tree === null).length,
    trees: new Set(runList.filter((r) => r.tree !== null).map(groupOf)).size,
    tests: attempts.size,
    flakyRuns: flipsIn.size,
    flakyRunRate: runList.length ? flipsIn.size / runList.length : 0,
    secondsLost: Math.round(secondsLostIn(flipsIn, all, attempts, runs) * 1000) / 1000,
    floor: detectionFloor(repeatRuns),
    flaky: all.map((f) => f.test),
    groups,
    environments: [...new Set(runList.map((r) => r.env))],
    ...present({ load, headroom: room }),
  }
}

/** The fields that have a value: optional parts of a report stay absent rather than null. */
function present<T extends Record<string, unknown>>(o: T): Partial<{ [K in keyof T]: NonNullable<T[K]> }> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as Partial<{ [K in keyof T]: NonNullable<T[K]> }>
}

/** The load statistics, when asked for; each test's associations join its conditions. */
function withLoad(store: Store, suite: string, all: TestFacts[], groups: FlakeGroup[], runList: RunRec[], cfg: LoadConfig | undefined): LoadReport | undefined {
  if (!cfg) return undefined
  const load = analyzeLoad(store, suite, loadSubjects(all, groups), runList.map((r) => r.id), cfg, new Map(all.map((f) => [f.test.test, f.test.file])))
  for (const f of all) f.test.conditions.unshift(...loadConditions(load, f.test.test))
  return load
}

/** Every flaky test, and every co-failure cluster as a whole: a cluster fails in a run when any member flipped, passes when a member passed and none flipped. */
function loadSubjects(all: TestFacts[], groups: FlakeGroup[]): LoadSubject[] {
  const byTest = new Map(all.map((f) => [f.test.test, f]))
  const clusters = groups
    .filter((g) => g.kind === 'cluster')
    .map((g) => {
      const members = g.tests.map((t) => byTest.get(t.test)!)
      const fail = new Set(members.flatMap((m) => [...m.flipRuns]))
      const pass = new Set(members.flatMap((m) => [...m.passRuns]).filter((id) => !fail.has(id)))
      return { key: g.key, kind: 'cluster' as const, tests: g.tests.map((t) => t.test), failRuns: [...fail].sort((a, b) => a - b), passRuns: [...pass].sort((a, b) => a - b) }
    })
  return [...all.map((f) => ({ key: f.test.test, kind: 'test' as const, tests: [f.test.test], failRuns: f.test.failRuns, passRuns: f.test.passRuns })), ...clusters]
}

/** A test's load associations as conditions, in the words of `bbyu flake list --load`. */
function loadConditions(load: LoadReport, test: string): Condition[] {
  const s = load.subjects.find((x) => x.kind === 'test' && x.subject === test)
  if (!s?.verdict || s.verdict === 'not associated' || s.verdict === 'not measured') return []
  const units = new Map(LOAD_METRICS.map((m) => [m.key, m.unit]))
  return s.metrics
    .filter((m) => m.associated && (m.scope !== 'total' || m.kind === 'memory'))
    .map((m) => ({
      name: m.metric,
      text: `${s.verdict}: ${associationText(m, (x) => (units.get(m.metric) === 'pct' ? `${Math.round(x * 100)}%` : units.get(m.metric) === 'mb' ? `${Math.round(x)} MB` : String(Math.round(x * 100) / 100)))}; confirm: ${s.confirm}`,
    }))
}

/**
 * Tests the flake record has as flaky on one arm: a flip in a run of this
 * variant on one of these trees, leaving out the runs in `exclude` (the
 * experiment's own, which F reads directly). `bbyu ab` reads it for F.
 */
export function flakyOn(store: Store, suite: string, variant: string | null, trees: readonly string[], exclude: ReadonlySet<number> = new Set()): Set<string> {
  const want = (r: RunRec) => (r.variant ?? '') === (variant ?? '') && r.tree !== null && trees.includes(r.tree)
  const runList = loadRuns(store, suite).filter((r) => !exclude.has(r.id))
  const runs = new Map(runList.map((r) => [r.id, r]))
  const out = new Set<string>()
  for (const [key, t] of loadAttempts(store, runList.map((r) => r.id))) {
    const f = facts(key, t.file, t.byRun, runs)
    if (f && [...f.flipRuns].some((id) => want(runs.get(id)!))) out.add(key)
  }
  return out
}

/** When `bbyu flake verify` last confirmed each test fixed (ms): flips and hunts before then are history. */
export function verifiedAt(store: Store, suite: string): Map<string, number> {
  const out = new Map<string, number>()
  const rows = store.db.prepare("SELECT at, record FROM probes WHERE kind='flake-verify' AND suite=? ORDER BY id").all(suite) as { at: number; record: string }[]
  for (const row of rows) {
    const r = JSON.parse(row.record) as { test: string; confirmed: boolean }
    if (r.confirmed) out.set(r.test, Number(row.at))
  }
  return out
}

const pct = (x: number) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`

/** What a clean result is worth: the observations and the rates they rule out. */
export function floorLine(r: FlakeReport): string {
  const base = `${r.runs} run${r.runs === 1 ? '' : 's'} of ${r.tests} test${r.tests === 1 ? '' : 's'}`
  if (!r.repeatRuns) return `${base}; no code tree was run twice, so no flip rate is ruled out (only retries inside a run can show a flip)`
  return `${base}, ${r.repeatRuns} on trees run more than once: a flip rate above ${pct(r.floor)} would have shown with 95% probability`
}

/** The one line the ledger prints. */
export function flakeSummary(r: FlakeReport): string {
  if (!r.flaky.length) return `flakes: none seen; ${floorLine(r)}`
  return `flakes: ${r.flaky.length} flaky test${r.flaky.length === 1 ? '' : 's'} in ${r.flakyRuns} of ${r.runs} runs (${pct(r.flakyRunRate)}), ${r.secondsLost.toFixed(1)} s lost; bbyu flake list for the record`
}

const headroomLine = (h: Headroom) => `  hardware headroom: ${h.level ?? 'none (red on full hardware)'}${h.change ? `, ${h.change}` : ''} (bbyu probe hardware)`

export function formatFlakes(r: FlakeReport): string {
  const L = [`${r.suite}: ${floorLine(r)}`]
  if (r.headroom) L.push(headroomLine(r.headroom))
  if (r.environments.length > 1) L.push(`  runs in ${r.environments.length} environments (${r.environments.join('; ')}): flips are counted only between runs of the same backend and image, never across them`)
  if (!r.flaky.length) {
    L.push('  no test both passed and failed on the same tree in these runs')
    return L.join('\n') + '\n'
  }
  L.push(`  flaky run rate ${pct(r.flakyRunRate)} (${r.flakyRuns} of ${r.runs} runs) · ${r.flaky.length} tests with flips · ${r.secondsLost.toFixed(1)} s lost to failed attempts and reruns`)
  for (const g of r.groups) {
    const head = g.kind === 'cluster' ? `cluster of ${g.tests.length} tests failing in the same runs (${g.runs} run${g.runs === 1 ? '' : 's'})` : g.fingerprint ? `failure ${g.fingerprint}` : 'failures with no message'
    L.push('', `  ${head}${g.kind === 'cluster' && g.fingerprint ? `, mostly failure ${g.fingerprint}` : ''}`)
    const msg = g.tests.find((t) => t.message)?.message
    if (msg) L.push(`    message: ${msg.length > 160 ? msg.slice(0, 157) + '...' : msg}`)
    for (const t of g.tests) {
      L.push(`    ${pct(t.rate).padStart(5)} [${pct(t.interval.low)}–${pct(t.interval.high)}] ${t.flips}/${t.observations}${t.retryPasses ? `, ${t.retryPasses} passed on retry` : ''}  ${t.test}`)
      for (const c of t.conditions) L.push(`          ${c.text}`)
    }
  }
  return L.join('\n') + '\n'
}

/** What the latest flake hunt found per test (src/probes/flake.ts), read back from its probe record. */
export interface Hunted {
  test: string
  file: string
  finding: string
  class: string
  provoked: boolean
  rate: number | null
  fix: string | null
  tally: { k: number; n: number } | null
  condition: { label: string } | null
  /** `sweep`: from `bbyu probe hardware`, with the finding's message. */
  source?: 'sweep'
  message?: string
}

function latestHunts(store: Store, suite: string, verified: Map<string, number>): Map<string, Hunted> {
  const out = new Map<string, Hunted>()
  const rows = store.db.prepare("SELECT at, record FROM probes WHERE kind='flake' AND suite=? ORDER BY id").all(suite) as { at: number; record: string }[]
  for (const row of rows) {
    for (const h of (JSON.parse(row.record) as { results: Hunted[] }).results) if (h.class !== 'unknown' && !(Number(row.at) <= (verified.get(h.test) ?? -1))) out.set(h.test, h)
  }
  return out
}

/** The cause classes hunts have named in a suite, fixed ones included: tests per class, most first. */
export function causeClasses(store: Store, suite: string): [string, number][] {
  const n = new Map<string, number>()
  for (const h of latestHunts(store, suite, new Map()).values()) n.set(h.class, (n.get(h.class) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
}

/** The latest classed hunt result per test, leaving out tests verified fixed since. */
export function openHunts(store: Store, suite: string): Map<string, Hunted> {
  return latestHunts(store, suite, verifiedAt(store, suite))
}

/** A sweep's failures at or above ci_profile: measured on CI-like hardware, so they stay open at medium without a flip in history. */
function sweepFindings(hunts: Map<string, Hunted>, flaky: Set<string>): MeasuredFinding[] {
  return [...hunts.values()]
    .filter((h) => !flaky.has(h.test) && h.source === 'sweep')
    .sort((a, b) => (a.test < b.test ? -1 : 1))
    .map((h) => ({ rule: 'flaky', subject: h.test, file: h.file, value: Math.round((h.rate ?? 0) * 1000) / 1000, severity: 'medium' as const, message: h.message ?? `${h.class}: bbyu flake repro ${h.finding}`, fix: h.fix ?? '' }))
}

/** Store the record as measured findings: `flaky` per test, `flaky-cluster` per cluster. A hunt's class and repro stay on the finding. */
export function recordFlakes(store: Store, r: FlakeReport): number {
  const fix = 'Find the cause before changing the test: bbyu flake hunt reruns it under the conditions that provoke each cause class'
  const verified = verifiedAt(store, r.suite)
  const hunts = latestHunts(store, r.suite, verified)
  // A verified fix closes the finding; only a flip after it reopens one.
  const current = r.flaky.filter((t) => t.lastFlip > (verified.get(t.test) ?? -1))
  const flaky = new Set(r.flaky.map((t) => t.test))
  const found: MeasuredFinding[] = [
    ...current.map((t) => {
      const h = hunts.get(t.test)
      return {
        rule: 'flaky',
        subject: t.test,
        file: t.file,
        value: Math.round(t.rate * 1000) / 1000,
        message: `flipped in ${t.flips} of ${t.observations} runs on the same code (${pct(t.rate)}, 95% CI ${pct(t.interval.low)}–${pct(t.interval.high)})${t.message ? `: ${t.message}` : ''}${h ? `; ${h.class}: bbyu flake repro ${h.finding}` : ''}`,
        fix: h?.fix ?? fix,
      }
    }),
    // A failure a hunt provoked has no flip in history; it stays open, one severity lower, until a hunt says otherwise.
    ...[...hunts.values()]
      .filter((h) => !flaky.has(h.test) && h.provoked && h.source !== 'sweep')
      .sort((a, b) => (a.test < b.test ? -1 : 1))
      .map((h) => ({
        rule: 'flaky',
        subject: h.test,
        file: h.file,
        value: Math.round((h.rate ?? 0) * 1000) / 1000,
        severity: 'low' as const,
        message: `${h.class} (provoked: seen only under a perturbation, never as a flip in history): fails ${h.tally?.k ?? 0}/${h.tally?.n ?? 0} under ${h.condition?.label ?? '?'}; bbyu flake repro ${h.finding}`,
        fix: h.fix ?? fix,
      })),
    ...sweepFindings(hunts, flaky),
    ...r.groups
      .filter((g) => g.kind === 'cluster')
      .map((g) => ({
        rule: 'flaky-cluster',
        subject: g.key,
        file: g.tests[0]!.file,
        value: g.tests.length,
        message: `${g.tests.length} flaky tests fail in the same runs: ${g.tests.map((t) => t.test).join('; ')}`,
        fix: `${fix}; fix the shared cause once`,
      })),
  ]
  const n = recordMeasured(store, r.suite, ['flaky', 'flaky-cluster'], found).length
  return r.load ? n + recordLoad(store, r) : n
}

/** Measured finding `load-sensitive` per test or cluster with a load association; the metric and its AUC are the value. */
function recordLoad(store: Store, r: FlakeReport): number {
  const files = new Map(r.flaky.map((t) => [t.test, t.file]))
  const clusters = new Map(r.groups.filter((g) => g.kind === 'cluster').map((g) => [g.key, g]))
  const found: MeasuredFinding[] = r
    .load!.subjects.filter((s) => s.metric !== null)
    .map((s) => {
      const m = s.metrics.find((x) => x.metric === s.metric)!
      return {
        rule: 'load-sensitive',
        subject: s.subject,
        file: files.get(s.subject) ?? clusters.get(s.subject)?.tests[0]?.file ?? '',
        value: m.auc!,
        message: `${s.verdict} (${m.label}, AUC ${m.auc!.toFixed(2)} [${m.low!.toFixed(2)}–${m.high!.toFixed(2)}]): an association, not a proven cause${s.kind === 'cluster' ? ` for a cluster of ${clusters.get(s.subject)?.tests.length ?? '?'} tests` : ''}`,
        fix: `Confirm before changing anything: ${s.confirm}`,
      }
    })
  return recordMeasured(store, r.suite, ['load-sensitive'], found).length
}
