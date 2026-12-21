/**
 * `bbyu flake verify <id>` (docs/FLAKINESS.md 6): proof that a fix removed a
 * flake, not that it hid it. First the change since the hunt is read for
 * weakenings that only hide a flake (a retry, a raised timeout, a sleep, a
 * skip, a loosened assertion, a module turned serial); any one refuses. Then
 * the hunt's repro runs on the working tree until it has passed enough times
 * in a row to rule out the recorded fail rate: twice for a repro that always
 * failed, else ceil(ln 0.05 / ln(1 − p)) times, up to `flake.verify_max`.
 */
import type { BbyuConfig } from '../core/config.js'
import { git } from '../core/git.js'
import { runsToConfirm, wilson } from '../core/stats.js'
import { guard } from '../engine/diff.js'
import type { WeakenedEvent } from '../rules/weakened.js'
import { runSuite } from '../runners/run.js'
import type { Store } from '../store/db.js'
import { ProbeError, saveProbe } from './common.js'
import { huntResult, reproCommand, verdict, type HuntTarget, type Tally } from './flake.js'
import { runOptions } from './perturb.js'

export type VerifyStatus = 'confirmed' | 'failed' | 'not-confirmed' | 'weakened'

export interface VerifyReport {
  finding: string
  suite: string
  test: string
  condition: string
  /** The fail rate the hunt recorded under the repro. */
  recorded: Tally & { rate: number }
  /** Passes in a row that rule the recorded rate out with 95% confidence. */
  needed: number
  cap: number
  status: VerifyStatus
  /** The commit the change is read from: the hunt's, else HEAD. */
  since: string | null
  weakened: WeakenedEvent[]
  runs: number[]
  /** Failures in the verification runs. */
  tally: Tally
  rate: number | null
  interval: { low: number; high: number } | null
  command: string
}

/** True when a weakening concerns the flaky test's file, or is file-wide anywhere (a config that turned retries on, a polluter made serial). */
function hides(e: WeakenedEvent, file: string): boolean {
  if (!e.test) return true
  return e.file === file || e.file.endsWith(`/${file}`)
}

/** The commit the hunt ran on, from its runs; HEAD when none was recorded. */
function huntCommit(root: string, store: Store, runs: number[]): string | null {
  const recorded = runs.length
    ? (store.db.prepare(`SELECT commit_sha FROM runs WHERE commit_sha IS NOT NULL AND id IN (${runs.map(() => '?').join(',')}) ORDER BY id LIMIT 1`).get(...runs) as { commit_sha: string } | undefined)
    : undefined
  return recorded?.commit_sha ?? git(root, ['rev-parse', 'HEAD'])
}

export async function verifyFlake(root: string, store: Store, config: BbyuConfig, id: string): Promise<VerifyReport> {
  const hit = huntResult(store, id)
  if (!hit) throw new ProbeError(`no hunt result with a repro for ${id}; run bbyu flake hunt first`)
  const { suite, result } = hit
  const cond = result.condition!
  const tally = result.tally ?? { k: 0, n: 0 }
  const recorded = { ...tally, rate: tally.n ? tally.k / tally.n : 0 }
  const needed = tally.n > 0 && tally.k === tally.n ? 2 : runsToConfirm(recorded.rate)
  const since = huntCommit(root, store, hit.runs)
  const base: VerifyReport = {
    finding: id,
    suite,
    test: result.test,
    condition: cond.label,
    recorded,
    needed,
    cap: config.flake.verify_max,
    status: 'not-confirmed',
    since,
    weakened: [],
    runs: [],
    tally: { k: 0, n: 0 },
    rate: null,
    interval: null,
    command: reproCommand(root, config, suite, cond, result.file, id),
  }
  if (since) {
    const weakened = (await guard(root, config, since, { hiding: true })).weakened.filter((e) => hides(e, result.file))
    if (weakened.length) return keep(store, { ...base, status: 'weakened', weakened })
  }
  if (!(needed <= base.cap)) return keep(store, base)

  const t: HuntTarget = { test: result.test, file: result.file, whole: result.test === result.file, finding: id }
  const runs: number[] = []
  let k = 0
  // After a failure, run on to the hunt's own count, so the rate now compares with the recorded one.
  for (let i = 0; i < needed && !(k > 0 && i >= Math.max(tally.n, 2)); i++) {
    const r = await runSuite(root, config, suite, store, runOptions(cond, { root, config, files: [result.file] }))
    runs.push(r.runId)
    if (verdict(store, r.runId, t) !== 'passed') k++
  }
  const n = runs.length
  const done = { ...base, runs, tally: { k, n }, rate: k / n, interval: wilson(k, n), status: (k ? 'failed' : 'confirmed') as VerifyStatus }
  if (!k) close(store, done)
  return keep(store, done)
}

/** Close the finding, with the passing runs as its record. */
function close(store: Store, r: VerifyReport) {
  const note = `; verified fixed: passed ${r.tally.n} runs in a row under ${r.condition} (runs ${r.runs.join(', ')}), ruling out the recorded ${pct(r.recorded.rate)}`
  store.db.prepare("UPDATE findings SET status='fixed', last_seen=?, message = message || ? WHERE id=?").run(Date.now(), note, r.finding)
}

function keep(store: Store, r: VerifyReport): VerifyReport {
  saveProbe(store, 'flake-verify', r.suite, { ...r, confirmed: r.status === 'confirmed' })
  return r
}

const pct = (x: number) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`

export function formatVerify(r: VerifyReport): string {
  const head = `${r.test}: recorded ${r.recorded.k}/${r.recorded.n} (${pct(r.recorded.rate)}) under ${r.condition}`
  const L = [head]
  if (r.status === 'weakened') {
    L.push(`  refused: the change since ${r.since?.slice(0, 7) ?? 'the hunt'} hides the flake instead of fixing it`)
    for (const e of r.weakened) L.push(`    ${e.kind} ${e.file}:${e.line}: ${e.message}`, `      fix: ${e.fix}`)
  } else if (r.status === 'not-confirmed' && !r.runs.length) {
    L.push(`  not confirmed: needs ${Number.isFinite(r.needed) ? r.needed : 'unboundedly many'} runs to rule out ${pct(r.recorded.rate)}, above flake.verify_max ${r.cap}`)
  } else if (r.status === 'failed') {
    L.push(`  not fixed: failed ${r.tally.k} of ${r.tally.n} runs now (${pct(r.rate!)}, 95% CI ${pct(r.interval!.low)}–${pct(r.interval!.high)})`, `  repro: ${r.command}`)
  } else {
    L.push(`  confirmed fixed: passed ${r.tally.n} runs in a row (${r.needed} needed to rule out ${pct(r.recorded.rate)}); finding ${r.finding} closed`)
  }
  return L.join('\n') + '\n'
}
