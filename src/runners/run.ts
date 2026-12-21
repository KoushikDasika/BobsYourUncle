import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BbyuConfig, SuiteConfig, VariantConfig } from '../core/config.js'
import { gitDirty, gitHead, gitTreeHash } from '../core/git.js'
import type { ReportFormat, RunPurpose, RunStatus } from '../core/model.js'
import { parseReport } from '../ingest/index.js'
import type { Store } from '../store/db.js'
import { holdSuite } from './hold.js'
import type { AppliedProfile } from './profile.js'
import { checkStarts, startSampling, type LoadSummary, type Sample, type SamplerOptions } from './sampler.js'

export class RunError extends Error {
  override name = 'RunError'
}

/** The ExUnit formatter shim, shipped with bbyu and loaded from outside the project. */
export const EXUNIT_SHIM = fileURLToPath(new URL('../../src/runners/exunit_formatter.exs', import.meta.url))

export interface ResolvedCommand {
  /** Shell command with `{report_dir}` substituted. */
  command: string
  /** Report file to read afterwards. */
  report: string
  format: ReportFormat
  env: Record<string, string>
}

const sub = (s: string, reportDir: string) => s.split('{report_dir}').join(reportDir)

/** Quote for /bin/sh. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

/** Substitute `{files}` and `{files:<fmt>}` in a run_files template. */
export function substituteFiles(template: string, files: string[]): string {
  return template.replace(/\{files(?::([^}]*))?\}/g, (_, fmt: string | undefined) => files.map((f) => (fmt === undefined ? shellQuote(f) : fmt.split('%').join(shellQuote(f)))).join(' '))
}

/** A test to leave out of a run, as the report names it. */
export interface ExceptTest {
  /** Relative to the suite's cwd. */
  file: string
  name: string
}

/** `{tests:<fmt>}`: <fmt> per test, `%t` → `file:name`, `%f` → file, `%n` → name, each shell-quoted. */
export function substituteTests(template: string, tests: readonly ExceptTest[]): string {
  return template.replace(/\{tests(?::([^}]*))?\}/g, (_, fmt: string | undefined) =>
    tests.map((t) => (fmt ?? '%n').replace(/%[tfn]/g, (p) => shellQuote(p === '%t' ? `${t.file}:${t.name}` : p === '%f' ? t.file : t.name))).join(' '),
  )
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/**
 * The flags that leave tests out, per runner, when the suite sets no `run_except`:
 * ExUnit matches its `:test` tag by name, Playwright's grep runs over the title
 * path joined by spaces (tags after it), GdUnit4's `-i` takes `file:test`.
 */
function exceptFlags(suite: SuiteConfig, tests: readonly ExceptTest[]): string | null {
  switch (suite.runner) {
    case 'exunit':
      return tests.map((t) => `--exclude ${shellQuote(`test:${t.name}`)}`).join(' ')
    case 'playwright': {
      // The report names a test `describe › title`; the grep title joins the same parts with spaces.
      const alts = tests.map((t) => `(^| )${t.name.split(' › ').map(escapeRegex).join(' ')}( @\\S+)*$`)
      return `--grep-invert ${shellQuote(alts.join('|'))}`
    }
    case 'gdunit4':
      return tests.map((t) => `-i ${shellQuote(`${t.file}:${t.name}`)}`).join(' ')
    case 'command':
      return null
  }
}

function exceptCommand(name: string, suite: SuiteConfig, merged: VariantConfig, except: readonly ExceptTest[]): string {
  if (merged.run_except) return substituteTests(merged.run_except, except)
  const flags = exceptFlags(suite, except)
  if (flags === null) throw new RunError(`suite ${name}: needs run_except to run the suite without a test ({tests:<fmt>} with %n, %f or %t)`)
  return `${merged.run ?? (suite.runner === 'exunit' ? 'mix test' : 'npx playwright test')} ${flags}`
}

/** Whether a suite can run a subset of its test files. */
export function canRunFiles(suite: SuiteConfig, variant?: string): boolean {
  return !!(variant && suite.variants[variant]?.run_files) || !!suite.run_files || suite.runner === 'exunit' || suite.runner === 'playwright'
}

/** The run command for a subset of files, a run without some tests, or a caller's template; `merged.run` otherwise. */
function runFor(name: string, suite: SuiteConfig, variant: string | undefined, merged: SuiteConfig & VariantConfig, files?: string[], except?: readonly ExceptTest[], template?: string): string | undefined {
  if (template !== undefined) {
    // A whole command from the caller (a perturbation's run_repeat, say); `{files}` empty means the whole suite.
    if (except?.length) throw new RunError(`suite ${name}: a command template cannot also leave tests out`)
    return substituteFiles(template, files ?? [])
  }
  let run = merged.run
  if (files) {
    if (!canRunFiles(suite, variant)) throw new RunError(`suite ${name}: needs run_files to run single test files`)
    run = substituteFiles(merged.run_files ?? `${merged.run ?? (suite.runner === 'exunit' ? 'mix test' : 'npx playwright test')} {files}`, files)
  }
  if (except?.length) {
    if (files) throw new RunError(`suite ${name}: a run without some tests runs the whole suite, not single files`)
    run = exceptCommand(name, suite, { ...merged, run }, except)
  }
  return run
}

/** Turn a suite (and optional variant) into the command bbyu runs, optionally for some test files only. */
export function resolveCommand(name: string, suite: SuiteConfig, variant: string | undefined, reportDir: string, files?: string[], seed?: number, except?: readonly ExceptTest[], template?: string): ResolvedCommand {
  let v = {}
  if (variant) {
    if (!suite.variants[variant]) throw new RunError(`suite ${name} has no variant ${variant} (has: ${Object.keys(suite.variants).join(', ') || 'none'})`)
    v = suite.variants[variant]
  }
  const merged = { ...suite, ...v, env: { ...suite.env, ...(v as { env?: Record<string, string> }).env } }
  merged.run = runFor(name, suite, variant, merged, files, except, template)
  const env: Record<string, string> = {}
  for (const [k, x] of Object.entries(merged.env)) env[k] = sub(x, reportDir)

  switch (suite.runner) {
    case 'exunit': {
      const run = merged.run ?? 'mix test'
      if (!/(^|\s)mix test(\s|$)/.test(run)) throw new RunError(`suite ${name}: an exunit run command must contain "mix test" (got ${JSON.stringify(run)})`)
      const report = merged.report ? sub(merged.report, reportDir) : path.join(reportDir, 'exunit.xml')
      const shim = `elixir -r ${shellQuote(EXUNIT_SHIM)} -S mix test --formatter Bbyu.Formatter --formatter ExUnit.CLIFormatter${seed === undefined ? '' : ` --seed ${seed}`}`
      return { command: sub(run, reportDir).replace(/(^|\s)mix test(?=\s|$)/, `$1${shim}`), report, format: 'junit', env: { ...env, BBYU_JUNIT_OUT: report } }
    }
    case 'playwright': {
      const run = sub(merged.run ?? 'npx playwright test', reportDir)
      const format = merged.format ?? 'playwright-json'
      if (format !== 'playwright-json' || merged.report) return { command: run, report: requireReport(name, merged.report, reportDir), format, env }
      const report = path.join(reportDir, 'playwright.json')
      const namesJson = /--reporter[= ](\S*json\S*)/.test(run)
      return {
        command: namesJson ? run : `${run} --reporter=list,json`,
        report,
        format,
        env: { PLAYWRIGHT_JSON_OUTPUT_NAME: report, ...env },
      }
    }
    case 'gdunit4':
    case 'command': {
      if (!merged.run) throw new RunError(`suite ${name}: needs a run command`)
      return { command: sub(merged.run, reportDir), report: requireReport(name, merged.report, reportDir), format: merged.format ?? 'junit', env }
    }
  }
}

function requireReport(name: string, report: string | undefined, reportDir: string): string {
  if (!report) throw new RunError(`suite ${name}: needs a report path`)
  return sub(report, reportDir)
}

export interface ExecResult {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  wallSeconds: number
  cpuSeconds: number | null
}

const TIME = '/usr/bin/time'

/**
 * Run a shell command in its own process group with a timeout. Output goes to
 * `logFile`. CPU seconds come from /usr/bin/time when it is present.
 */
export function execCommand(command: string, opts: { cwd: string; env: Record<string, string>; timeoutSeconds: number; logFile: string; onSpawn?: (pid: number) => void }): Promise<ExecResult> {
  const timeFile = opts.logFile + '.time'
  const useTime = existsSync(TIME)
  const argv = useTime ? [TIME, '-f', '%U %S', '-o', timeFile, '/bin/sh', '-c', command] : ['/bin/sh', '-c', command]
  const fd = openSync(opts.logFile, 'a')
  const started = process.hrtime.bigint()
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['ignore', fd, fd], detached: true })
    if (child.pid !== undefined) opts.onSpawn?.(child.pid)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child.pid, 'SIGTERM')
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), 2000).unref()
    }, opts.timeoutSeconds * 1000)
    child.on('error', (e) => {
      clearTimeout(timer)
      closeSync(fd)
      reject(e)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) killGroup(child.pid, 'SIGKILL')
      closeSync(fd)
      const wallSeconds = Number(process.hrtime.bigint() - started) / 1e9
      resolve({ exitCode: code, signal, timedOut, wallSeconds, cpuSeconds: useTime && !timedOut ? readCpu(timeFile) : null })
    })
  })
}

function killGroup(pid: number | undefined, sig: NodeJS.Signals) {
  if (!pid) return
  try {
    process.kill(-pid, sig)
  } catch {
    /* already gone */
  }
}

function readCpu(file: string): number | null {
  try {
    const last = readFileSync(file, 'utf8').trim().split('\n').at(-1) ?? ''
    const m = /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)$/.exec(last)
    return m ? Number(m[1]) + Number(m[2]) : null
  } catch {
    return null
  }
}

export interface RunOptions {
  variant?: string
  /** Run only these test files (relative to the suite's cwd), through run_files. */
  files?: string[]
  purpose?: RunPurpose
  /** Directory standing in for the project root, e.g. a worktree. Defaults to `root`. */
  tree?: string
  experimentId?: number
  timeoutSeconds?: number
  /** Extra environment for the run (probe helpers read theirs from here). */
  env?: Record<string, string>
  /** ExUnit only: the `--seed` to pass (0 runs files in the order given). */
  seed?: number
  /** Leave these tests out (`run_except`, or the runner's own filter flag). Runs the whole suite otherwise. */
  except?: readonly ExceptTest[]
  /** Wrap the resolved shell command, e.g. in a sandbox. */
  wrap?: (command: string, ctx: { cwd: string; reportDir: string }) => string
  /** Run this command template instead of `run` or `run_files` (`{files}` and `{report_dir}` are filled in). */
  template?: string
  /** Readers for the load sampler (tests inject fixtures; docs/FLAKINESS.md 14). */
  sampling?: Partial<SamplerOptions>
  /** Run under a reduced-hardware profile (docs/FLAKINESS.md 14.3): its wrapper outermost, its environment, its stressor beside, its timeout factor. */
  profile?: AppliedProfile
}

export interface RunOutcome {
  runId: number
  status: RunStatus
  exitCode: number | null
  wallSeconds: number
  cpuSeconds: number | null
  results: number
  reportDir: string
  loadBefore: number
  /** Why the report could not be read, when it could not. */
  reportError?: string
  /** The host's load during the run, when it was sampled. */
  load?: LoadSummary
  /** Why a profile's condition was not reached (a busy GPU the sampler did not see busy); the run's results were not kept. */
  unreached?: string
}

let seq = 0

/** The profile's wrapper around the whole command, which runs as `/bin/sh -c '...'`. */
function withProfile(command: string, profile: AppliedProfile | undefined): string {
  return profile?.wrapper ? profile.wrapper.split('{cmd}').join(`/bin/sh -c ${shellQuote(command)}`) : command
}

/**
 * The command a person runs to repeat a run under a profile: the wrapper, and
 * the stressor in the background, it and its children stopped when the run
 * ends. (`set -m` would give it a group of its own, but sh refuses job control
 * without a terminal.)
 */
export function profileCommand(command: string, profile: AppliedProfile | undefined): string {
  const c = withProfile(command, profile)
  return profile?.beside ? `(${profile.beside}) & s=$!; ${c}; r=$?; pkill -P $s 2>/dev/null; kill $s 2>/dev/null; exit $r` : c
}

/**
 * Start a stressor beside the run in its own process group, so the sampler
 * counts its load as foreign. Returns the function that stops it.
 */
export function startBeside(command: string | null, cwd: string, logFile: string): () => void {
  if (!command) return () => {}
  const fd = openSync(logFile, 'a')
  const child = spawn('/bin/sh', ['-c', command], { cwd, stdio: ['ignore', fd, fd], detached: true })
  closeSync(fd)
  child.on('error', () => {})
  child.unref()
  return () => {
    killGroup(child.pid, 'SIGTERM')
    setTimeout(() => killGroup(child.pid, 'SIGKILL'), 2000).unref()
  }
}

/** Why a busy-GPU run does not count: the sampler measured no GPU, or saw too little foreign GPU load. Null when it was busy enough. */
export function gpuNotReached(config: BbyuConfig, samples: readonly Sample[]): string | null {
  if (config.load.sample_ms <= 0) return 'the load sampler is off (load.sample_ms 0), so the busy GPU could not be confirmed'
  const xs = samples.map((s) => s.gpu_util_foreign).filter((x): x is number => x !== null)
  if (!xs.length) return 'the sampler measured no foreign GPU utilisation (no nvidia-smi, or it stopped)'
  const mean = (xs.reduce((a, b) => a + b, 0) / xs.length) * 100
  return mean < config.flake.gpu_busy_min ? `foreign GPU utilisation averaged ${Math.round(mean)}%, below flake.gpu_busy_min ${config.flake.gpu_busy_min}%` : null
}

function readReport(report: string, format: ReportFormat, suite: string, cwd: string): { results: ReturnType<typeof parseReport>; reportError?: string } {
  if (!existsSync(report)) return { results: [], reportError: `no report at ${report}` }
  try {
    return { results: parseReport(readFileSync(report, 'utf8'), format, suite, cwd) }
  } catch (e) {
    return { results: [], reportError: (e as Error).message }
  }
}

/** Run the command with the sampler attached and any stressor beside it; the suite is held meanwhile. */
async function execSampled(root: string, config: BbyuConfig, name: string, command: string, o: { cwd: string; env: Record<string, string>; timeoutSeconds: number; reportDir: string; startedAt: number; opts: RunOptions }) {
  const release = holdSuite(root, name)
  const sampling = startSampling(config.load.sample_ms, o.opts.sampling)
  const stopBeside = startBeside(o.opts.profile?.beside ?? null, o.cwd, path.join(o.reportDir, 'beside.log'))
  try {
    const exec = await execCommand(command, { cwd: o.cwd, env: o.env, timeoutSeconds: o.timeoutSeconds, logFile: path.join(o.reportDir, 'output.log'), onSpawn: (pid) => sampling.attach(pid) })
    return { exec, samples: sampling.stop(o.startedAt) }
  } catch (e) {
    sampling.stop()
    throw e
  } finally {
    stopBeside()
    release()
  }
}

/** The results that count. A busy-GPU run the sampler did not see busy is not a run under that profile: none of its results count. */
function runResults(config: BbyuConfig, profile: AppliedProfile | undefined, samples: Sample[], read: ReturnType<typeof readReport>, startedAt: number, finishedAt: number) {
  const unreached = profile?.gpuBusy ? gpuNotReached(config, samples) : null
  if (unreached) return { results: [], reportError: `condition not reached: ${unreached}`, unreached }
  return { results: checkStarts(read.results, startedAt, finishedAt).results, reportError: read.reportError, unreached: null }
}

/** Run one suite once, record the conditions, ingest the report. */
export async function runSuite(root: string, config: BbyuConfig, name: string, store: Store, opts: RunOptions = {}): Promise<RunOutcome> {
  const suite = config.suites[name]
  if (!suite) throw new RunError(`no suite ${name} in config (has: ${Object.keys(config.suites).join(', ') || 'none'})`)
  const tree = opts.tree ?? root
  const cwd = path.resolve(tree, suite.cwd)
  if (!existsSync(cwd)) throw new RunError(`suite ${name}: cwd ${cwd} does not exist`)
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${++seq}`
  const reportDir = path.join(root, '.bbyu', 'reports', name, stamp)
  mkdirSync(reportDir, { recursive: true })
  const cmd = resolveCommand(name, suite, opts.variant, reportDir, opts.files, opts.seed, opts.except, opts.template)
  const command = withProfile(opts.wrap ? opts.wrap(cmd.command, { cwd, reportDir }) : cmd.command, opts.profile)
  const report = path.resolve(cwd, cmd.report)

  const loadBefore = os.loadavg()[0]
  const startedAt = Date.now()
  const timeoutSeconds = (opts.timeoutSeconds ?? suite.timeout) * (opts.profile?.timeoutFactor ?? 1)
  const { exec, samples } = await execSampled(root, config, name, command, { cwd, env: { ...cmd.env, ...opts.profile?.env, ...opts.env }, timeoutSeconds, reportDir, startedAt, opts })
  const loadAfter = os.loadavg()[0]

  const finishedAt = Date.now()
  const { results, reportError, unreached } = runResults(config, opts.profile, samples, readReport(report, cmd.format, name, cwd), startedAt, finishedAt)
  const status: RunStatus = exec.timedOut ? 'timeout' : reportError ? 'error' : exec.exitCode === 0 ? 'passed' : 'failed'
  const runId = store.recordRun(
    {
      suite: name,
      variant: opts.variant ?? null,
      startedAt,
      finishedAt,
      wallSeconds: exec.wallSeconds,
      cpuSeconds: exec.cpuSeconds,
      exitCode: exec.exitCode,
      status,
      loadBefore,
      loadAfter,
      cores: os.availableParallelism(),
      commit: gitHead(tree),
      dirty: gitDirty(tree),
      treeHash: gitTreeHash(tree),
      source: path.relative(root, report),
      format: cmd.format,
      command,
      cwd: path.relative(root, cwd) || '.',
      experimentId: opts.experimentId ?? null,
      purpose: opts.purpose ?? (opts.experimentId ? 'experiment' : 'suite'),
      profile: opts.profile?.name ?? null,
    },
    results,
  )
  const load = config.load.sample_ms > 0 ? store.recordSamples(runId, config.load.sample_ms, samples, config.load.keep_runs) : undefined
  return { runId, status, exitCode: exec.exitCode, wallSeconds: exec.wallSeconds, cpuSeconds: exec.cpuSeconds, results: results.length, reportDir, loadBefore, ...(reportError ? { reportError } : {}), ...(unreached ? { unreached } : {}), ...(load ? { load } : {}) }
}
