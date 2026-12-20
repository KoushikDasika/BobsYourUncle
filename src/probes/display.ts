/**
 * `bbyu probe display` (PLAN 6.2, `needs-display`): run the suite normally and
 * under its headless variant, and keep which test files pass the same way
 * without a display. A shard whose files all do could drop Xvfb. It only
 * measures: how gates run does not change.
 */
import type { BbyuConfig } from '../core/config.js'
import { matchGlob } from '../core/glob.js'
import { canRunFiles, runSuite } from '../runners/run.js'
import type { Store } from '../store/db.js'
import { filesOf, outcomes, ProbeError, saveProbe, type Outcome } from './common.js'

export type HeadlessResult = 'same' | 'differs' | 'fails-normally'

export interface DisplayReport {
  suite: string
  variant: string
  runs: number[]
  files: { file: string; tests: number; headless: HeadlessResult }[]
  shards: { name: string; files: number; dropXvfb: boolean }[]
}

/** A file passes headless when every test in it passed normally and passed headless too. */
export function compareFile(file: string, normal: Map<string, Outcome>, headless: Map<string, Outcome>): HeadlessResult {
  const tests = [...normal.values()].filter((o) => o.file === file && o.status !== 'skipped')
  if (tests.some((o) => o.status !== 'passed')) return 'fails-normally'
  return tests.every((o) => headless.get(o.label)?.status === 'passed') ? 'same' : 'differs'
}

/** Shards from config globs, or one shard per test file. A shard can drop Xvfb when every file in it passes headless. */
export function shards(files: DisplayReport['files'], globs: Record<string, string[]>): DisplayReport['shards'] {
  const groups = Object.keys(globs).length ? Object.entries(globs).map(([name, gs]) => ({ name, members: files.filter((f) => gs.some((g) => matchGlob(g, f.file))) })) : files.map((f) => ({ name: f.file, members: [f] }))
  return groups.map((g) => ({ name: g.name, files: g.members.length, dropXvfb: g.members.length > 0 && g.members.every((f) => f.headless === 'same') }))
}

export async function probeDisplay(root: string, store: Store, config: BbyuConfig, suite: string): Promise<DisplayReport> {
  const sc = config.suites[suite]
  const variant = config.probe.headless_variant
  if (!sc.variants[variant]) throw new ProbeError(`suite ${suite} has no variant "${variant}": add one whose run command starts Godot with --headless (see docs/PROBES.md), or set probe.headless_variant`)
  const runs: number[] = []
  const run = async (o: { variant?: string; files?: string[] }) => {
    const r = await runSuite(root, config, suite, store, { purpose: 'probe', ...o })
    runs.push(r.runId)
    return r.status === 'timeout' || r.status === 'error' ? null : outcomes(store, r.runId)
  }
  const normal = await run({})
  if (!normal) throw new ProbeError(`the normal run of ${suite} produced no report; nothing to compare`)
  const headless = (await run({ variant })) ?? new Map<string, Outcome>()
  const files = filesOf(normal).map((file) => ({ file, tests: [...normal.values()].filter((o) => o.file === file).length, headless: compareFile(file, normal, headless) }))
  // A crash in one file can sink a whole headless run: rerun each differing file alone.
  if (canRunFiles(sc, variant)) {
    for (const f of files.filter((x) => x.headless === 'differs')) {
      const alone = await run({ variant, files: [f.file] })
      if (alone && compareFile(f.file, normal, alone) === 'same') f.headless = 'same'
    }
  }
  const report: DisplayReport = { suite, variant, runs, files, shards: shards(files, config.probe.shards) }
  saveProbe(store, 'display', suite, report)
  return report
}

export function formatDisplay(r: DisplayReport): string {
  const same = r.files.filter((f) => f.headless === 'same').length
  const drop = r.shards.filter((s) => s.dropXvfb).length
  const L = [`${r.suite}: display probe (variant ${r.variant}): ${same} of ${r.files.length} test files pass the same under --headless; ${drop} of ${r.shards.length} shards could drop Xvfb`]
  for (const f of r.files.filter((x) => x.headless !== 'same')) L.push(`  needs a display: ${f.file}${f.headless === 'fails-normally' ? ' (fails in the normal run too; not judged)' : ''}`)
  L.push('  measured only: gates keep running as they do')
  return L.join('\n') + '\n'
}
