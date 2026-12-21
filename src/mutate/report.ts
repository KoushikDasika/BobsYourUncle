import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { normalizePath } from '../core/glob.js'
import type { Store } from '../store/db.js'
import { killsForArm } from './kaxis.js'
import { isKill, testLabels } from './run.js'

export interface MutateReport {
  suite: string
  setId: number
  context: string
  mutants: number
  killed: number
  timeout: number
  survived: number
  invalid: number
  /** Kills over valid mutants, 0..1. */
  score: number
  survivors: { file: string; mutants: { id: string; line: number; description: string; detail?: string }[] }[]
  kills: { id: string; file: string; line: number; description: string; by: string[] }[]
}

/** Files changed since `ref` (tracked diff plus untracked), relative to the suite's cwd. */
export function changedSince(root: string, cwd: string, ref: string): string[] {
  const out = execFileSync('git', ['diff', '--name-only', '-z', ref, '--', '.'], { cwd: path.join(root, cwd), encoding: 'utf8' })
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], { cwd: path.join(root, cwd), encoding: 'utf8' })
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' }).trim()
  const fromTop = out.split('\0').filter(Boolean).map((f) => normalizePath(path.relative(path.join(root, cwd), path.join(top, f))))
  return [...new Set([...fromTop, ...untracked.split('\0').filter(Boolean).map(normalizePath)])]
}

/** `bbyu quality mutate`: build or reuse the frozen set for the working tree and measure its kills. */
export async function mutateSuite(root: string, store: Store, config: BbyuConfig, suite: string, opts: { cap: number; seed: number; since?: string }): Promise<MutateReport> {
  const sc = config.suites[suite]
  const since = opts.since ? changedSince(root, sc.cwd, opts.since) : undefined
  const k = await killsForArm(root, store, suite, { label: 'A', ref: null, variant: null, tree: root, config }, { cap: opts.cap, seed: opts.seed, ...(since ? { since } : {}) })
  const results = [...k.results.values()]
  const invalid = Number((store.db.prepare('SELECT COUNT(*) n FROM mutants WHERE set_id=? AND invalid_reason IS NOT NULL').get(k.set.id) as { n: number }).n)
  const count = (o: string) => results.filter((r) => r.outcome === o).length
  const killed = count('killed')
  const timeout = count('timeout')
  const survivedRows = results.filter((r) => r.outcome === 'survived')
  const byFile = new Map<string, MutateReport['survivors'][number]['mutants']>()
  for (const r of survivedRows) byFile.set(r.mutant.file, [...(byFile.get(r.mutant.file) ?? []), { id: r.mutant.id, line: r.mutant.line, description: r.mutant.description, ...(r.detail ? { detail: r.detail } : {}) }])
  const valid = killed + timeout + survivedRows.length
  return {
    suite,
    setId: k.set.id,
    context: k.context,
    mutants: k.set.mutants.length,
    killed,
    timeout,
    survived: survivedRows.length,
    invalid,
    score: valid ? (killed + timeout) / valid : 0,
    survivors: [...byFile].sort(([a], [b]) => a.localeCompare(b)).map(([file, mutants]) => ({ file, mutants: mutants.sort((x, y) => x.line - y.line) })),
    kills: results.filter((r) => isKill(r.outcome)).map((r) => ({ id: r.mutant.id, file: r.mutant.file, line: r.mutant.line, description: r.mutant.description, by: testLabels(store, r.killers) })),
  }
}

export function formatMutate(r: MutateReport): string {
  const L = [
    `${r.suite}: mutant set #${r.setId}, ${r.mutants} mutants: ${r.killed} killed, ${r.timeout} timed out, ${r.survived} survived, ${r.invalid} invalid (dropped); score ${(r.score * 100).toFixed(1)}%`,
  ]
  if (r.survivors.length) {
    L.push('  survivors by file:')
    for (const f of r.survivors) {
      L.push(`    ${f.file} (${f.mutants.length})`)
      for (const m of f.mutants.slice(0, 10)) L.push(`      :${m.line} ${m.description}${m.detail ? ` (${m.detail})` : ''}`)
      if (f.mutants.length > 10) L.push(`      … ${f.mutants.length - 10} more (--json)`)
    }
  }
  return L.join('\n') + '\n'
}
