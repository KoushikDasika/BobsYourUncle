/**
 * `bbyu probe order` (PLAN 6.2): run the suite in several shuffled orders. A
 * test whose outcome changes is rerun alone, then the test files that ran
 * before it are bisected to name the one it depends on, as iFixFlakies does:
 * a victim fails after a polluter and passes alone; a brittle test fails alone
 * and passes only after a state-setter.
 *
 * Every runner gets a seeded shuffled file order through `run_files`; ExUnit
 * also gets the same `--seed`, which shuffles the tests within each module
 * (it does not reorder modules: they run in the order their files loaded).
 * Bisection runs files in the order given. ExUnit loads test files in
 * parallel, so that order is only roughly the command line's: its candidates
 * are every other file, and each bisection step runs with up to three seeds
 * (the one that exposed the change first) and counts if any run reproduces it.
 * The polluter is named at file level, and as a test when its file holds one.
 */
import type { BbyuConfig } from '../core/config.js'
import { prng, shuffled } from '../core/stats.js'
import { canRunFiles, runSuite } from '../runners/run.js'
import type { Store } from '../store/db.js'
import { failedStatus, filesOf, outcomes, probeFix, ProbeError, recordMeasured, saveProbe, type MeasuredFinding, type Outcome } from './common.js'

export interface OrderFinding {
  test: string
  kind: 'victim' | 'brittle'
  /** The file whose tests it depends on, and the test when that file holds one. */
  dependsOn: { file: string; test: string | null }
  finding: string
}

export interface OrderReport {
  suite: string
  mode: 'seed-and-file-order' | 'file-order'
  seeds: number[]
  runs: number[]
  /** Tests whose outcome changed between orders. */
  changed: string[]
  findings: OrderFinding[]
  /** Changed tests the probe could not pin on one file, and why. */
  notes: { test: string; note: string }[]
}

/** Victims examined per probe: each costs a run alone plus a bisection. */
const MAX_SUSPECTS = 10

interface OrderedRun {
  order: string[] | null
  /** ExUnit: the seed the run used; undefined for its default random seed. */
  seed?: number
  out: Map<string, Outcome>
}

/** Seeds an ExUnit bisection step tries: the one that exposed the change, then two more. */
const exunitSeeds = (seed: number | undefined) => [...new Set([seed ?? 0, 0, (seed ?? 0) + 7919])].slice(0, 3)

/**
 * Narrow `files` to the one for which `holds` stays true. Null when no single
 * file does (the effect needs files from both halves).
 */
export async function bisect(files: string[], holds: (subset: string[]) => Promise<boolean>): Promise<string | null> {
  let c = files
  while (c.length > 1) {
    const half = c.slice(0, Math.ceil(c.length / 2))
    const rest = c.slice(half.length)
    if (await holds(half)) c = half
    else if (await holds(rest)) c = rest
    else return null
  }
  return c[0] ?? null
}

/** Files that ran before `file` in a run; with no known order, every other file. */
const before = (r: OrderedRun, file: string, all: string[]) => (r.order ? r.order.slice(0, r.order.indexOf(file)) : all.filter((f) => f !== file))

type Pinned = MeasuredFinding & { kind: OrderFinding['kind']; dependsOn: OrderFinding['dependsOn'] }

interface PinCtx {
  ordered: OrderedRun[]
  all: string[]
  inOrder: (files: string[], seed?: number) => Promise<Map<string, Outcome>>
  mode: OrderReport['mode']
  testsIn: (file: string) => Outcome[]
  sc: BbyuConfig['suites'][string]
}

/** Rerun a changed test alone, then bisect the files before it to the one it depends on. */
async function pin(test: string, c: PinCtx): Promise<Pinned | { note: string }> {
  const file = c.ordered.flatMap((r) => [...r.out.values()]).find((o) => o.label === test)!.file
  const failing = c.ordered.find((r) => failedStatus(r.out.get(test)?.status))!
  const passing = c.ordered.find((r) => r.out.get(test)?.status === 'passed')!
  const alone = (await c.inOrder([file])).get(test)?.status
  if (alone !== 'passed' && !failedStatus(alone)) return { note: 'did not run when its file ran alone' }
  const kind: OrderFinding['kind'] = alone === 'passed' ? 'victim' : 'brittle'
  // A victim fails again after the files before it; a brittle test passes again after them.
  const exposing = kind === 'victim' ? failing : passing
  const seeds = c.mode === 'seed-and-file-order' ? exunitSeeds(exposing.seed) : [undefined]
  const holds = async (subset: string[]) => {
    for (const seed of seeds) {
      const s = (await c.inOrder([...subset, file], seed)).get(test)?.status
      if (kind === 'victim' ? failedStatus(s) : s === 'passed') return true
    }
    return false
  }
  const candidates = before(exposing, file, c.all)
  if (!candidates.length || !(await holds(candidates))) {
    return { note: kind === 'victim' ? 'passes alone, and did not fail again after the files that ran before it (flaky, or its polluter is in its own file)' : 'fails alone, and did not pass again after the files that ran before it' }
  }
  const dep = await bisect(candidates, holds)
  if (!dep) return { note: 'depends on more than one file before it' }
  const one = c.testsIn(dep)
  const dependsOn = { file: dep, test: one.length === 1 ? one[0]!.label : null }
  const who = dependsOn.test ? `\`${dependsOn.test}\`` : `a test in ${dep}`
  return {
    rule: 'order-dependent',
    subject: test,
    file,
    kind,
    dependsOn,
    message: kind === 'victim' ? `\`${test}\` fails when ${who} runs before it, and passes alone (polluter: ${dependsOn.test ?? dep})` : `\`${test}\` fails alone, and passes only when ${who} runs before it (state-setter: ${dependsOn.test ?? dep})`,
    fix: kind === 'victim' ? probeFix(c.sc, 'restore', 'The polluter undoes what it changes, and the victim sets up the state it needs') : probeFix(c.sc, 'data', 'The test builds the state it needs itself, instead of relying on a test before it'),
  }
}

export async function probeOrder(root: string, store: Store, config: BbyuConfig, suite: string, opts: { seeds?: number } = {}): Promise<OrderReport> {
  const sc = config.suites[suite]
  const mode = sc.runner === 'exunit' ? 'seed-and-file-order' : 'file-order'
  if (!canRunFiles(sc)) throw new ProbeError(`suite ${suite}: the order probe needs a run_files command to shuffle the file order. Nothing was measured.`)
  const runs: number[] = []
  const run = async (o: { files?: string[]; seed?: number }) => {
    const r = await runSuite(root, config, suite, store, { purpose: 'probe', ...o })
    runs.push(r.runId)
    if (r.status === 'timeout' || r.status === 'error') throw new ProbeError(`a probe run ${r.status === 'timeout' ? 'timed out' : `produced no report (${r.reportError})`}; see ${r.reportDir}/output.log`)
    return outcomes(store, r.runId)
  }

  const base = await run({})
  const all = filesOf(base)
  const seeds = Array.from({ length: opts.seeds ?? config.probe.seeds }, (_, i) => config.probe.seed + i)
  const exunit = mode === 'seed-and-file-order'
  // ExUnit's load order only roughly follows the command line: no order is relied on.
  const ordered: OrderedRun[] = [{ order: exunit ? null : all, out: base }]
  for (const seed of seeds) {
    const order = shuffled(all, prng(seed))
    ordered.push(exunit ? { order: null, seed, out: await run({ files: order, seed }) } : { order, out: await run({ files: order }) })
  }

  const labels = [...new Set(ordered.flatMap((r) => [...r.out.keys()]))].sort()
  const changed = labels.filter((l) => ordered.some((r) => r.out.get(l)?.status === 'passed') && ordered.some((r) => failedStatus(r.out.get(l)?.status)))
  const cache = new Map<string, Map<string, Outcome>>()
  const inOrder = async (files: string[], seed?: number) => {
    const key = `${seed ?? ''}\0${files.join('\0')}`
    if (!cache.has(key)) cache.set(key, await run(exunit ? { files, seed: seed ?? 0 } : { files }))
    return cache.get(key)!
  }
  const testsIn = (file: string) => [...base.values()].filter((o) => o.file === file)

  const found: Pinned[] = []
  const notes: OrderReport['notes'] = []
  for (const test of changed.slice(0, MAX_SUSPECTS)) {
    const r = await pin(test, { ordered, all, inOrder, testsIn, sc, mode })
    if ('note' in r) notes.push({ test, note: r.note })
    else found.push(r)
  }
  for (const test of changed.slice(MAX_SUSPECTS)) notes.push({ test, note: `not examined: over ${MAX_SUSPECTS} changed tests in one probe` })

  const stored = recordMeasured(store, suite, ['order-dependent'], found)
  const report: OrderReport = {
    suite,
    mode,
    seeds,
    runs,
    changed,
    findings: found.map((f, i) => ({ test: f.subject, kind: f.kind, dependsOn: f.dependsOn, finding: stored[i]!.id })),
    notes,
  }
  saveProbe(store, 'order', suite, report)
  return report
}

export function formatOrder(r: OrderReport): string {
  const how = `shuffled file order${r.mode === 'seed-and-file-order' ? ' and --seed' : ''}, seeds ${r.seeds.join(', ')}`
  const L = [`${r.suite}: order probe (${how}): ${r.runs.length} runs, ${r.changed.length} test${r.changed.length === 1 ? '' : 's'} changed outcome`]
  for (const f of r.findings) {
    const dep = f.dependsOn.test ?? `a test in ${f.dependsOn.file}`
    L.push(`  ${f.finding} order-dependent ${f.test}: ${f.kind === 'victim' ? `victim of ${dep} (polluter)` : `brittle, needs ${dep} first (state-setter)`}`)
  }
  for (const n of r.notes) L.push(`  not pinned: ${n.test}: ${n.note}`)
  return L.join('\n') + '\n'
}
