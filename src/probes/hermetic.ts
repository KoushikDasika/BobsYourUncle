/**
 * `bbyu probe hermetic` (PLAN 6.2): rerun the suite under bubblewrap with no
 * network, a read-only root and a tmpfs for temp. A test that passes normally
 * and fails there, twice, needed the network or the disk: `non-hermetic`.
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { canRunFiles, runSuite, shellQuote, type RunOutcome } from '../runners/run.js'
import type { Store } from '../store/db.js'
import { failedStatus, outcomes, probeFix, ProbeError, recordMeasured, saveProbe, type MeasuredFinding, type Outcome } from './common.js'

export interface HermeticReport {
  suite: string
  runs: { normal: number[]; sandbox: number[] }
  /** Tests that passed normally and were measured in the sandbox. */
  measured: number
  /** Tests that passed normally but did not run in the sandbox at all. */
  unmeasured: number
  nonHermetic: { test: string; file: string; detail: string | null; finding: string }[]
  /** Failed once in the sandbox, then passed there on the rerun: not reported. */
  unconfirmed: string[]
}

/** The first executable `bwrap` on a PATH string, or null. */
export function findBwrap(pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? '').split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, 'bwrap')
    try {
      accessSync(p, constants.X_OK)
      return p
    } catch {
      /* not here */
    }
  }
  return null
}

/** Where a sandboxed run's `$XDG_RUNTIME_DIR` lives: a fresh directory in its report dir. */
export const runtimeDirIn = (reportDir: string) => path.join(reportDir, 'xdg-runtime')

/**
 * The bwrap argv that wraps a command: no network, read-only root, tmpfs
 * temp, the report dir and `writable` bound read-write. `runtimeDir` (the
 * user's `$XDG_RUNTIME_DIR`, when set) is covered by a fresh writable
 * directory, as /tmp is: an app that opens a socket there would otherwise fail
 * on the read-only root, and the probe would measure itself.
 */
export function sandboxArgv(bwrap: string, root: string, reportDir: string, writable: string[], runtimeDir?: string): string[] {
  const rw = writable.map((w) => path.resolve(root, w))
  return [
    bwrap,
    '--unshare-net',
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--tmpfs', '/var/tmp',
    // The project may itself live under /tmp: show it again, read-only, over the tmpfs.
    '--ro-bind', root, root,
    '--bind', reportDir, reportDir,
    ...(runtimeDir ? ['--bind', runtimeDirIn(reportDir), runtimeDir] : []),
    ...rw.flatMap((p) => ['--bind', p, p]),
  ]
}

/** The shell command that runs `command` in the sandbox, with its runtime dir made. */
export function sandboxCommand(bwrap: string, root: string, w: { cwd: string; reportDir: string }, writable: string[], command: string, runtimeDir = process.env.XDG_RUNTIME_DIR): string {
  if (runtimeDir) mkdirSync(runtimeDirIn(w.reportDir), { recursive: true })
  return [...sandboxArgv(bwrap, root, w.reportDir, writable, runtimeDir || undefined), '--chdir', w.cwd, '--', '/bin/sh', '-c', command].map(shellQuote).join(' ')
}

/** For a sandboxed run with no report: whether its log shows the read-only root got in the way. */
export function readOnlyNote(reportDir: string): string {
  const log = path.join(reportDir, 'output.log')
  const text = existsSync(log) ? readFileSync(log, 'utf8') : ''
  return /\berofs\b|read-only file system/i.test(text) ? '; the log shows a read-only file system error (erofs): the sandbox stopped the run, not the test (add the path to probe.writable)' : ''
}

function checkBwrap(bwrap: string) {
  const r = spawnSync(bwrap, ['--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0) throw new ProbeError(`bwrap is on PATH (${bwrap}) but cannot make a sandbox here: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}. Nothing was measured.`)
}

/** A run's outcomes; a run with no report stops the probe, and a sandboxed one says whether the read-only root was why. */
function outcomesOrThrow(root: string, store: Store, r: RunOutcome, what: string) {
  if (r.status !== 'timeout' && r.status !== 'error') return outcomes(store, r.runId)
  const why = r.status === 'timeout' ? 'timed out' : `produced no report (${r.reportError})`
  throw new ProbeError(`${what} ${why}; see ${path.relative(root, r.reportDir)}/output.log${what.includes('sandbox') ? readOnlyNote(r.reportDir) : ''}. Nothing was measured.`)
}

export async function probeHermetic(root: string, store: Store, config: BbyuConfig, suite: string, env: NodeJS.ProcessEnv = process.env): Promise<HermeticReport> {
  const sc = config.suites[suite]
  const bwrap = findBwrap(env.PATH)
  if (!bwrap) throw new ProbeError('bwrap (bubblewrap) is not on PATH. The hermetic probe runs the suite under `bwrap --unshare-net` and never reports a pass it did not measure: install bubblewrap and run it again.')
  checkBwrap(bwrap)
  const wrap = (command: string, ctx: { cwd: string; reportDir: string }) => sandboxCommand(bwrap, root, ctx, config.probe.writable, command, env.XDG_RUNTIME_DIR)
  const normal = (files?: string[]) => runSuite(root, config, suite, store, { purpose: 'probe', ...(files ? { files } : {}) })
  const sandboxed = (files?: string[]) => runSuite(root, config, suite, store, { purpose: 'probe', wrap, env: { TMPDIR: '/tmp' }, ...(files ? { files } : {}) })
  const reported = (r: RunOutcome, what: string) => outcomesOrThrow(root, store, r, what)

  const runs = { normal: [] as number[], sandbox: [] as number[] }
  const base = await normal()
  runs.normal.push(base.runId)
  const passing = [...reported(base, 'the normal run').values()].filter((o) => o.status === 'passed')
  // bwrap binds only paths that exist: one the normal run did not create becomes an empty directory.
  for (const w of config.probe.writable) if (!existsSync(path.resolve(root, w))) mkdirSync(path.resolve(root, w), { recursive: true })
  const sand = await sandboxed()
  runs.sandbox.push(sand.runId)
  const inSandbox = reported(sand, 'the sandboxed run (no network, read-only disk outside probe.writable)')
  const suspects = passing.filter((o) => failedStatus(inSandbox.get(o.label)?.status))

  // Confirm: a suspect must pass normally and fail in the sandbox again.
  const confirmed: Outcome[] = []
  const unconfirmed: string[] = []
  if (suspects.length) {
    const files = canRunFiles(sc) ? [...new Set(suspects.map((o) => o.file))] : undefined
    const again = await normal(files)
    runs.normal.push(again.runId)
    const again2 = await sandboxed(files)
    runs.sandbox.push(again2.runId)
    const n2 = reported(again, 'the confirming normal run')
    const s2 = reported(again2, 'the confirming sandboxed run')
    for (const o of suspects) {
      if (n2.get(o.label)?.status === 'passed' && failedStatus(s2.get(o.label)?.status)) confirmed.push({ ...o, message: s2.get(o.label)?.message ?? inSandbox.get(o.label)?.message ?? null })
      else unconfirmed.push(o.label)
    }
  }

  const fix = `${probeFix(sc, 'fake', 'Fake the network boundary in the test')}; for files, ${probeFix(sc, 'tmp', 'write only under the temp directory the runner gives the test').replace(/^./, (c) => c.toLowerCase())}`
  const found: MeasuredFinding[] = confirmed.map((o) => ({
    rule: 'non-hermetic',
    subject: o.label,
    file: o.file,
    message: `\`${o.label}\` passes normally and fails with no network and a read-only disk${o.message ? ` (${o.message.split('\n')[0]!.slice(0, 160)})` : ''}`,
    fix,
  }))
  const stored = recordMeasured(store, suite, ['non-hermetic'], found)
  const report: HermeticReport = {
    suite,
    runs,
    measured: passing.filter((o) => inSandbox.has(o.label)).length,
    unmeasured: passing.filter((o) => !inSandbox.has(o.label)).length,
    nonHermetic: confirmed.map((o, i) => ({ test: o.label, file: o.file, detail: o.message, finding: stored[i]!.id })),
    unconfirmed,
  }
  saveProbe(store, 'hermetic', suite, report)
  return report
}

export function formatHermetic(r: HermeticReport): string {
  const L = [`${r.suite}: hermetic probe (no network, read-only root, tmpfs temp): ${r.measured} passing tests measured${r.unmeasured ? `, ${r.unmeasured} did not run in the sandbox` : ''}`]
  if (!r.nonHermetic.length) L.push('  every measured test passes in the sandbox')
  for (const t of r.nonHermetic) L.push(`  ${t.finding} non-hermetic ${t.test}${t.detail ? `: ${t.detail.split('\n')[0]!.slice(0, 120)}` : ''}`)
  if (r.unconfirmed.length) L.push(`  not reported (failed once in the sandbox, passed on the rerun): ${r.unconfirmed.join(', ')}`)
  return L.join('\n') + '\n'
}
