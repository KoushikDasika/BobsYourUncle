/**
 * `bbyu quality mutate --matrix` (PLAN 4.6): every mapped test against each sampled
 * mutant of the frozen set, with no early stop. The analysis is
 * engine/matrix.ts; this file runs the mutants and reads the store.
 */
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { median } from '../core/stats.js'
import { analyseMatrix, type MatrixMutant, type MatrixReport } from '../engine/matrix.js'
import type { Store } from '../store/db.js'
import { freezeSet, loadMutants, markInvalid, sampleMutants } from './generate.js'
import type { Mutant } from './model.js'
import { isKill, mutatedText, runKills, storedMatrix, suiteTreeHash, testLabels } from './run.js'

export interface MatrixRun extends MatrixReport {
  suite: string
  setId: number
  context: string
}

/** Runs whose per-test times a matrix uses: the latest suite and baseline runs. */
const TIMING_RUNS = 3

/** A kill-matrix context for a tree: kept apart from early-stop kills, which record only the first killer. */
export function matrixContext(tree: string, cwd: string, variant: string | null): string {
  return `matrix:${suiteTreeHash(tree, cwd)}@${variant ?? '-'}`
}

/** Seconds per test: the median, over the latest suite and baseline runs it appears in, of its time per run. */
export function testSeconds(store: Store, suite: string, ids: number[]): Map<number, number> {
  const runs = (store.db.prepare("SELECT id FROM runs WHERE suite=? AND purpose IN ('suite','baseline') ORDER BY id DESC LIMIT ?").all(suite, TIMING_RUNS) as { id: number }[]).map((r) => Number(r.id))
  const perTest = new Map<number, Map<number, number>>()
  if (runs.length && ids.length) {
    const rows = store.db
      .prepare(`SELECT run_id, test_id, seconds FROM results WHERE run_id IN (${runs.map(() => '?').join(',')}) AND test_id IN (${ids.map(() => '?').join(',')})`)
      .all(...runs, ...ids) as { run_id: number; test_id: number; seconds: number }[]
    for (const r of rows) {
      const per = perTest.get(Number(r.test_id)) ?? new Map<number, number>()
      per.set(Number(r.run_id), (per.get(Number(r.run_id)) ?? 0) + r.seconds)
      perTest.set(Number(r.test_id), per)
    }
  }
  return new Map(ids.map((id) => [id, perTest.has(id) ? median([...perTest.get(id)!.values()]) : 0]))
}

/** Analyse a stored matrix; `keys` limits it to those mutants. */
export function matrixReport(store: Store, suite: string, setId: number, context: string, keys?: Set<string>): MatrixRun {
  const live = new Set(loadMutants(store, setId).map((m) => m.id))
  const mutants: MatrixMutant[] = [...storedMatrix(store, setId, context)]
    .filter(([key]) => live.has(key) && (!keys || keys.has(key)))
    .map(([key, row]) => ({ key, killed: isKill(row.outcome), killers: row.killers, ran: row.ran }))
  const ids = [...new Set(mutants.flatMap((m) => m.ran))].sort((a, b) => a - b)
  const labels = testLabels(store, ids)
  const seconds = testSeconds(store, suite, ids)
  const tests = ids.map((id, i) => ({ id, label: labels[i]!, seconds: seconds.get(id) ?? 0 }))
  return { suite, setId, context, ...analyseMatrix(tests, mutants) }
}

/** The newest stored kill matrix for a suite, or null. */
export function latestMatrix(store: Store, suite: string): MatrixRun | null {
  const row = store.db
    .prepare("SELECT m.set_id, k.context FROM kills k JOIN mutants m ON m.id = k.mutant_id JOIN mutant_sets s ON s.id = m.set_id WHERE s.suite=? AND k.context LIKE 'matrix:%' ORDER BY k.id DESC LIMIT 1")
    .get(suite) as { set_id: number; context: string } | undefined
  return row ? matrixReport(store, suite, Number(row.set_id), row.context) : null
}

/** Build or reuse the frozen set, sample it, run the mutants not yet in the matrix, and analyse. */
export async function matrixSuite(root: string, store: Store, config: BbyuConfig, suite: string, opts: { cap: number; seed: number; sample?: number }): Promise<MatrixRun> {
  const sc = config.suites[suite]
  const set = await freezeSet(store, suite, path.join(root, sc.cwd), sc, { cap: opts.cap, seed: opts.seed })
  const waived = new Set((store.db.prepare('SELECT key FROM mutants WHERE set_id=? AND waived_reason IS NOT NULL').all(set.id) as { key: string }[]).map((r) => r.key))
  // Drop invalid mutants before sampling, so a sample of N holds N mutants that can run.
  const live: Mutant[] = []
  for (const m of set.mutants.filter((x) => !waived.has(x.id))) {
    const checked = await mutatedText(path.join(root, sc.cwd), m)
    if (checked.ok) live.push(m)
    else markInvalid(store, set.id, m.id, checked.reason)
  }
  const sampled = opts.sample === undefined ? live : sampleMutants(live, opts.sample, opts.seed)
  const context = matrixContext(root, sc.cwd, null)
  const known = storedMatrix(store, set.id, context)
  const todo = sampled.filter((m) => !known.has(m.id))
  if (todo.length) await runKills(root, store, { suite, config, ref: null, variant: null, setId: set.id, mutants: todo, context, exhaustive: true })
  return matrixReport(store, suite, set.id, context, new Set(sampled.map((m) => m.id)))
}
