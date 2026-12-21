/**
 * `bbyu probe display` (PLAN 6.2, `needs-display`): run the suite normally and
 * under its headless variant, and keep which test files pass the same way
 * without a display. A shard whose files all do could drop Xvfb. It only
 * measures: how gates run does not change.
 */
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { gitDirty, gitHead, gitTreeHash } from '../core/git.js'
import { matchGlob } from '../core/glob.js'
import { canRunFiles, resolveCommand, runSuite } from '../runners/run.js'
import type { Store } from '../store/db.js'
import { filesOf, outcomes, ProbeError, saveProbe, type Outcome } from './common.js'

export type HeadlessResult = 'same' | 'differs' | 'fails-normally'

export interface DisplayReport {
  suite: string
  variant: string
  runs: number[]
  /** Runs taken from earlier probes of the same clean commit instead of run again. */
  reused: number[]
  /** True when the whole-suite headless run was skipped (`--alone`): every file ran alone. */
  alone: boolean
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

export interface DisplayOptions {
  /** Skip the whole-suite headless run and run each file alone: for a runner whose headless run hangs or crashes as a whole. */
  alone?: boolean
}

/** A run's command with its report directory blanked, so two runs of the same command compare equal. */
const normalised = (command: string) => command.replace(/[^\s'"]*\.bbyu\/reports\/[^\s'"/]+\/[^\s'"/]+/g, '{report_dir}')

/**
 * An earlier run that measured the same thing: the same command (report
 * directory aside) on the same code tree (or, for a run from before trees
 * were recorded, a clean tree at the same commit), with a report. It lets
 * a probe that stopped part way resume instead of starting over.
 */
function earlierRun(store: Store, root: string, config: BbyuConfig, suite: string, o: { variant?: string; files?: string[] }): number | null {
  const tree = gitTreeHash(root)
  const head = gitHead(root)
  const clean = gitDirty(root) === false
  const want = normalised(resolveCommand(suite, config.suites[suite]!, o.variant, path.join(root, '.bbyu/reports', suite, 'x'), o.files).command)
  const rows = store.db
    .prepare("SELECT id, command, tree_hash, commit_sha, dirty FROM runs WHERE suite = ? AND variant IS ? AND status IN ('passed', 'failed') AND purpose IN ('suite', 'probe', 'hunt') ORDER BY id DESC")
    .all(suite, o.variant ?? null) as { id: number; command: string | null; tree_hash: string | null; commit_sha: string | null; dirty: number | null }[]
  // The code tree where the run recorded one; for older runs, a clean tree at the same commit.
  const same = (r: (typeof rows)[number]) => (r.tree_hash !== null ? r.tree_hash === tree : clean && r.dirty === 0 && r.commit_sha === head)
  const hit = rows.find((r) => r.command !== null && normalised(r.command) === want && same(r))
  return hit && tree !== null ? Number(hit.id) : null
}

export async function probeDisplay(root: string, store: Store, config: BbyuConfig, suite: string, opts: DisplayOptions = {}): Promise<DisplayReport> {
  const sc = config.suites[suite]
  const variant = config.probe.headless_variant
  if (!sc.variants[variant]) throw new ProbeError(`suite ${suite} has no variant "${variant}": add one whose run command starts Godot with --headless (see docs/PROBES.md), or set probe.headless_variant`)
  if (opts.alone && !canRunFiles(sc, variant)) throw new ProbeError(`--alone needs a run_files command on the ${variant} variant`)
  const runs: number[] = []
  const reused: number[] = []
  const run = async (o: { variant?: string; files?: string[]; timeoutSeconds?: number }) => {
    const earlier = earlierRun(store, root, config, suite, o)
    if (earlier !== null) {
      reused.push(earlier)
      return outcomes(store, earlier)
    }
    const r = await runSuite(root, config, suite, store, { purpose: 'probe', ...o })
    runs.push(r.runId)
    return r.status === 'timeout' || r.status === 'error' ? null : outcomes(store, r.runId)
  }
  const normal = await run({})
  if (!normal) throw new ProbeError(`the normal run of ${suite} produced no report; nothing to compare`)
  const headless = opts.alone ? new Map<string, Outcome>() : ((await run({ variant })) ?? new Map<string, Outcome>())
  const files = filesOf(normal).map((file) => ({ file, tests: [...normal.values()].filter((o) => o.file === file).length, headless: compareFile(file, normal, headless) }))
  // A crash in one file can sink a whole headless run: rerun each differing file alone.
  if (canRunFiles(sc, variant)) for (const f of files.filter((x) => x.headless === 'differs')) f.headless = await rerunAlone(f.file, normal, sc.timeout, (files, timeoutSeconds) => run({ variant, files, timeoutSeconds }))
  const report: DisplayReport = { suite, variant, runs, reused, alone: !!opts.alone, files, shards: shards(files, config.probe.shards) }
  saveProbe(store, 'display', suite, report)
  return report
}

/** One file alone headless, with a limit from its normal time (Godot's start-up plus five times its tests). */
async function rerunAlone(file: string, normal: Map<string, Outcome>, cap: number, run: (files: string[], timeoutSeconds: number) => Promise<Map<string, Outcome> | null>): Promise<HeadlessResult> {
  const seconds = [...normal.values()].filter((o) => o.file === file).reduce((n, o) => n + (o.seconds ?? 0), 0)
  const alone = await run([file], Math.min(cap, Math.ceil(120 + 5 * seconds)))
  return alone && compareFile(file, normal, alone) === 'same' ? 'same' : 'differs'
}

export function formatDisplay(r: DisplayReport): string {
  const same = r.files.filter((f) => f.headless === 'same').length
  const drop = r.shards.filter((s) => s.dropXvfb).length
  const L = [`${r.suite}: display probe (variant ${r.variant}): ${same} of ${r.files.length} test files pass the same under --headless; ${drop} of ${r.shards.length} shards could drop Xvfb`]
  for (const f of r.files.filter((x) => x.headless !== 'same')) L.push(`  needs a display: ${f.file}${f.headless === 'fails-normally' ? ' (fails in the normal run too; not judged)' : ''}`)
  if (r.alone) L.push('  every file ran alone headless (--alone): the whole-suite headless run was skipped')
  if (r.reused?.length) L.push(`  reused ${r.reused.length} run(s) from earlier probes of this clean commit`)
  L.push('  measured only: gates keep running as they do')
  return L.join('\n') + '\n'
}
