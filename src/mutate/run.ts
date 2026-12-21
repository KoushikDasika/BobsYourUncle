import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { note, timeLeft } from '../core/progress.js'
import type { BbyuConfig } from '../core/config.js'
import type { TestStatus } from '../core/model.js'
import { canRunFiles, runSuite, unfinished, unfinishedText, type ExceptTest, type RunOutcome } from '../runners/run.js'
import { applyWorkingChanges, createWorktree, removeWorktree } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { listFiles, codeHash, markInvalid, MutateError, stillParses } from './generate.js'
import { buildTestMap } from './map.js'
import { applyMutant, type Mutant } from './model.js'

export type KillOutcome = 'killed' | 'survived' | 'timeout' | 'invalid'

export interface KillResult {
  mutant: Mutant
  outcome: KillOutcome
  /** Test ids that passed on the unmutated tree and failed on the mutant. */
  killers: number[]
  /** Exhaustive runs only: test ids that ran against the mutant (and passed on the unmutated tree). */
  ran?: number[]
  detail?: string
}

/** Killed or timed out: both count as a kill (PLAN 4.6). */
export const isKill = (o: KillOutcome) => o === 'killed' || o === 'timeout'

export interface KillRunOptions {
  suite: string
  config: BbyuConfig
  /** The tree to mutate: a git ref, or null for the working tree. */
  ref: string | null
  variant?: string | null
  setId: number
  mutants: Mutant[]
  /** Where the kills are stored, e.g. `tree:<hash>@-` or `exp:3:B`. */
  context: string
  workers?: number
  /** Floor for a per-mutant timeout, in seconds. */
  minTimeout?: number
  /** Kill matrix: run every mapped test in one go, with no early stop, and record which ran. */
  exhaustive?: boolean
  /** Leave these tests out of every run, baseline included (a claim's conviction switches one test off). Runs the whole suite. */
  except?: readonly ExceptTest[]
  /** Test ids that run but never count as killers: quarantined and known-flaky tests (docs/FLAKINESS.md 7). */
  unreliable?: ReadonlySet<number>
}

interface Baseline {
  passing: Set<number>
  /** Every test the unmutated run reported. */
  known: Set<number>
  fileSeconds: Map<string, number>
  overhead: number
}

/** Content hash of everything in the suite's directory: identifies the tree kills were measured on. */
export function suiteTreeHash(tree: string, cwd: string): string {
  const dir = path.resolve(tree, cwd)
  return codeHash(dir, listFiles(dir))
}

/** A kill context for a tree and variant. */
export function treeContext(tree: string, cwd: string, variant: string | null | undefined): string {
  return `tree:${suiteTreeHash(tree, cwd)}@${variant ?? '-'}`
}

function statuses(store: Store, runId: number): Map<number, TestStatus> {
  const rows = store.db.prepare('SELECT test_id, status FROM results WHERE run_id=? ORDER BY test_id, attempt').all(runId) as { test_id: number; status: TestStatus }[]
  return new Map(rows.map((r) => [Number(r.test_id), r.status]))
}

async function baseline(root: string, store: Store, o: KillRunOptions, tree: string): Promise<Baseline> {
  const run = await runSuite(root, o.config, o.suite, store, { tree, variant: o.variant ?? undefined, purpose: 'baseline', ...(o.except ? { except: o.except } : {}) })
  if (unfinished(run.status)) throw new MutateError(`the unmutated suite run ${unfinishedText(run)}; cannot measure kills`)
  const rows = store.db
    .prepare('SELECT t.file, r.test_id, r.status, r.seconds, r.start_ms FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id=?')
    .all(run.runId) as { file: string; test_id: number; status: TestStatus; seconds: number; start_ms: number | null }[]
  const fileSeconds = new Map<string, number>()
  for (const r of rows) fileSeconds.set(r.file, (fileSeconds.get(r.file) ?? 0) + r.seconds)
  const passing = new Set([...statuses(store, run.runId)].filter(([, s]) => s === 'passed').map(([id]) => id))
  return { passing, known: new Set(rows.map((r) => Number(r.test_id))), fileSeconds, overhead: runOverhead(run.wallSeconds, rows, o.config.suites[o.suite].workers) }
}

/**
 * The part of a run's wall time its tests do not account for: start-up (an app
 * to boot, a build) and teardown. The tests' busy time is the span they ran
 * over, from their recorded start times; without those, their summed seconds
 * over the suite's workers. Summed seconds alone would exceed the wall time of
 * a parallel run and leave no time for start-up at all.
 */
export function runOverhead(wallSeconds: number, rows: readonly { seconds: number; start_ms: number | null }[], workers: number): number {
  if (!rows.length) return wallSeconds
  let busy: number
  if (rows.every((r) => r.start_ms !== null)) {
    let first = Infinity
    let last = -Infinity
    for (const r of rows) {
      first = Math.min(first, r.start_ms!)
      last = Math.max(last, r.start_ms! + r.seconds * 1000)
    }
    busy = (last - first) / 1000
  } else busy = rows.reduce((s, r) => s + r.seconds, 0) / Math.max(1, workers)
  return Math.max(0, wallSeconds - busy)
}

/** The file's text with the mutant applied, or why the mutant is invalid: the file is gone, the original text moved, or it no longer parses. */
export async function mutatedText(dir: string, m: Mutant): Promise<{ ok: true; original: string; text: string } | { ok: false; reason: string }> {
  let original: string
  try {
    original = readFileSync(path.join(dir, m.file), 'utf8')
  } catch {
    return { ok: false, reason: 'file not found' }
  }
  const applied = applyMutant(original, m)
  if (!applied.ok) return applied
  if (!(await stillParses(m.file, applied.text))) return { ok: false, reason: 'does not parse' }
  return { ok: true, original, text: applied.text }
}

/**
 * The test-file groups to run a mutant against: undefined is the whole suite.
 * Early stop runs one file at a time, cheapest first; the matrix runs every mapped file at once.
 */
function fileGroups(o: KillRunOptions, mapped: string[] | null, base: Baseline): (string[] | undefined)[] {
  if (!mapped || o.except?.length || !canRunFiles(o.config.suites[o.suite], o.variant ?? undefined)) return [undefined]
  const sorted = [...mapped].sort((a, b) => (base.fileSeconds.get(a) ?? 0) - (base.fileSeconds.get(b) ?? 0) || a.localeCompare(b))
  return o.exhaustive ? [sorted] : sorted.map((f) => [f])
}

/** Apply one mutant in `tree`, run its mapped tests cheapest first, stop at the first kill (or, for the matrix, run them all), restore the file. */
/** The failing tests among those seen, and those that count as killers: every one not unreliable. */
function killersIn(seen: [number, TestStatus][], unreliable?: ReadonlySet<number>): { failing: number; killers: number[] } {
  const failing = seen.filter(([, st]) => st === 'failed' || st === 'error').map(([id]) => id)
  return { failing: failing.length, killers: failing.filter((id) => !unreliable?.has(id)) }
}

/**
 * A mutant run stopped before its tests answered: past its timeout, or killed
 * for memory (the unmutated suite finished under the same limits, so the
 * mutant made it run out). Null for a run that finished.
 */
function stoppedRun(run: RunOutcome, timeoutSeconds: number): [KillOutcome, number[], string] | null {
  if (run.status === 'timeout') return ['timeout', [], `over ${timeoutSeconds.toFixed(1)} s`]
  if (run.status === 'out-of-memory') return ['killed', [], 'the run was killed for memory']
  return null
}

async function killOne(root: string, store: Store, o: KillRunOptions, tree: string, m: Mutant, base: Baseline, map: ReturnType<typeof buildTestMap>, which: string, left: string): Promise<KillResult> {
  const suite = o.config.suites[o.suite]
  const file = path.join(tree, suite.cwd, m.file)
  const checked = await mutatedText(path.join(tree, suite.cwd), m)
  if (!checked.ok) return { mutant: m, outcome: 'invalid', killers: [], detail: checked.reason }
  const { original, text } = checked
  const mapped = map(m.file)
  if (mapped && mapped.length === 0) return { mutant: m, outcome: 'survived', killers: [], detail: 'no test reaches this file' }

  const groups = fileGroups(o, mapped, base)
  const ran = o.exhaustive ? ([] as number[]) : undefined
  const done = (outcome: KillOutcome, killers: number[], detail?: string): KillResult => ({ mutant: m, outcome, killers, ...(ran ? { ran } : {}), ...(detail ? { detail } : {}) })
  writeFileSync(file, text)
  try {
    for (const files of groups) {
      const recorded = files ? files.reduce((s, f) => s + (base.fileSeconds.get(f) ?? 0), 0) : [...base.fileSeconds.values()].reduce((s, x) => s + x, 0)
      const timeoutSeconds = Math.max(o.minTimeout ?? 5, 3 * (recorded + base.overhead))
      const run: RunOutcome = await runSuite(root, o.config, o.suite, store, { tree, variant: o.variant ?? undefined, files, purpose: 'mutant', timeoutSeconds, label: `${which}, ${m.file}:${m.line}${files ? `, ${files.length === 1 ? files[0] : `${files.length} test files`}` : ''}${left}`, ...(o.except ? { except: o.except } : {}) })
      const stopped = stoppedRun(run, timeoutSeconds)
      if (stopped) return done(...stopped)
      const all = [...statuses(store, run.runId)]
      const seen = all.filter(([id]) => base.passing.has(id))
      ran?.push(...seen.map(([id]) => id))
      const { failing, killers } = killersIn(seen, o.unreliable)
      if (killers.length) return done('killed', killers)
      if (!failing && run.status === 'error' && run.exitCode !== 0) return done('killed', [], 'the suite failed without a report')
      // pytest, Jest and Vitest report a file that does not import as an error of its own, and none of its tests.
      if (!failing && all.some(([id, st]) => st === 'error' && !base.known.has(id))) return done('killed', [], 'a test file did not load')
    }
    return done('survived', [])
  } finally {
    writeFileSync(file, original)
  }
}

/**
 * Kill run (PLAN 4.6): a baseline run on the unmutated tree, then each mutant in
 * a scratch worktree. Workers each get their own worktree. Invalid mutants are
 * dropped from the set. Results are stored under `context`.
 */
export async function runKills(root: string, store: Store, o: KillRunOptions): Promise<KillResult[]> {
  const workers = Math.max(1, Math.min(o.workers ?? o.config.mutate.workers, o.mutants.length || 1))
  const tag = o.context.replace(/[^A-Za-z0-9]+/g, '').slice(-10)
  const trees: string[] = []
  try {
    for (let i = 0; i < workers; i++) {
      const dir = createWorktree(root, o.ref ?? 'HEAD', `mut-${o.setId}-${tag}-${i}`)
      trees.push(dir)
      if (o.ref === null) applyWorkingChanges(root, dir)
    }
    const suite = o.config.suites[o.suite]
    const base = await baseline(root, store, o, trees[0])
    const map = buildTestMap(path.join(trees[0], suite.cwd), suite, o.config)
    const queue = [...o.mutants]
    const results: KillResult[] = []
    const seconds: number[] = []
    await Promise.all(
      trees.map(async (tree) => {
        for (let m = queue.shift(); m; m = queue.shift()) {
          const which = `mutant ${o.mutants.length - queue.length} of ${o.mutants.length}`
          const left = timeLeft(seconds, (queue.length + 1) / workers)
          const from = Date.now()
          const r = await killOne(root, store, o, tree, m, base, map, which, left)
          seconds.push((Date.now() - from) / 1000)
          results.push(r)
          note(`${m.file}:${m.line} ${r.outcome}${r.detail ? ` (${r.detail})` : ''}`)
        }
      }),
    )
    const order = new Map(o.mutants.map((m, i) => [m.id, i]))
    results.sort((a, b) => order.get(a.mutant.id)! - order.get(b.mutant.id)!)
    saveKills(store, o, results)
    return results
  } finally {
    for (const t of trees) removeWorktree(root, t)
  }
}

function saveKills(store: Store, o: KillRunOptions, results: KillResult[]) {
  store.tx(() => {
    const idOf = store.db.prepare('SELECT id FROM mutants WHERE set_id=? AND key=?')
    const del = store.db.prepare('DELETE FROM kills WHERE mutant_id=? AND context=?')
    const ins = store.db.prepare('INSERT INTO kills(mutant_id, test_id, context, killed, outcome, detail, at) VALUES(?,?,?,?,?,?,?)')
    const now = Date.now()
    for (const r of results) {
      const row = idOf.get(o.setId, r.mutant.id) as { id: number } | undefined
      if (!row) continue
      del.run(row.id, o.context)
      if (r.outcome === 'invalid') markInvalid(store, o.setId, r.mutant.id, r.detail ?? 'invalid')
      const killed = isKill(r.outcome) ? 1 : 0
      if (r.ran?.length) {
        // A matrix row per test that ran: killed is 1 for the tests that killed it.
        const by = new Set(r.killers)
        for (const t of r.ran) ins.run(row.id, t, o.context, by.has(t) ? 1 : 0, r.outcome, r.detail ?? null, now)
      } else if (r.killers.length) for (const t of r.killers) ins.run(row.id, t, o.context, killed, r.outcome, r.detail ?? null, now)
      else ins.run(row.id, null, o.context, killed, r.outcome, r.detail ?? null, now)
    }
  })
}

/** Stored kill results for a set in one context, by mutant key. */
export function storedKills(store: Store, setId: number, context: string): Map<string, { outcome: KillOutcome; killers: number[]; detail: string | null }> {
  const rows = store.db
    .prepare('SELECT m.key, k.test_id, k.outcome, k.detail FROM kills k JOIN mutants m ON m.id = k.mutant_id WHERE m.set_id=? AND k.context=? ORDER BY k.id')
    .all(setId, context) as { key: string; test_id: number | null; outcome: KillOutcome; detail: string | null }[]
  const out = new Map<string, { outcome: KillOutcome; killers: number[]; detail: string | null }>()
  for (const r of rows) {
    const e = out.get(r.key) ?? { outcome: r.outcome, killers: [], detail: r.detail }
    if (r.test_id !== null) e.killers.push(Number(r.test_id))
    out.set(r.key, e)
  }
  return out
}

export interface MatrixRow {
  outcome: KillOutcome
  killers: number[]
  ran: number[]
}

/** A kill matrix stored by an exhaustive run, by mutant key. */
export function storedMatrix(store: Store, setId: number, context: string): Map<string, MatrixRow> {
  const rows = store.db
    .prepare('SELECT m.key, k.test_id, k.killed, k.outcome FROM kills k JOIN mutants m ON m.id = k.mutant_id WHERE m.set_id=? AND k.context=? AND m.invalid_reason IS NULL ORDER BY k.id')
    .all(setId, context) as { key: string; test_id: number | null; killed: number; outcome: KillOutcome }[]
  const out = new Map<string, MatrixRow>()
  for (const r of rows) {
    const e = out.get(r.key) ?? { outcome: r.outcome, killers: [], ran: [] }
    if (r.test_id !== null) {
      e.ran.push(Number(r.test_id))
      if (r.killed) e.killers.push(Number(r.test_id))
    }
    out.set(r.key, e)
  }
  return out
}

/** `file › name [project]` for test ids. */
/** The ids of a suite's tests named by label (`file › name [project]`); labels never recorded are left out. */
export function testIdsOf(store: Store, suite: string, labels: Iterable<string>): Set<number> {
  const want = new Set(labels)
  const rows = store.db.prepare('SELECT id, file, name, project FROM tests WHERE suite=?').all(suite) as { id: number; file: string; name: string; project: string }[]
  return new Set(rows.filter((t) => want.has(`${t.file} › ${t.name}${t.project ? ` [${t.project}]` : ''}`)).map((t) => Number(t.id)))
}

export function testLabels(store: Store, ids: number[]): string[] {
  const st = store.db.prepare('SELECT file, name, project FROM tests WHERE id=?')
  return ids.map((id) => {
    const t = st.get(id) as { file: string; name: string; project: string } | undefined
    return t ? `${t.file} › ${t.name}${t.project ? ` [${t.project}]` : ''}` : `test #${id}`
  })
}
