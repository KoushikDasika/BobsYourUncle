import { ownFile } from '../core/own.js'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONTAINER_FULL, type BbyuConfig, type SuiteConfig, type VariantConfig } from '../core/config.js'
import { recordHistory, repoName } from '../core/history.js'
import { followOutput, note, span } from '../core/progress.js'
import { gitDirty, gitHead, gitTreeHash } from '../core/git.js'
import { isToolRunner, type ReportFormat, type RunEnvironment, type RunPurpose, type RunStatus, type ToolRunner } from '../core/model.js'
import { parseReport } from '../ingest/index.js'
import type { Store } from '../store/db.js'
import { holdSuite } from './hold.js'
import { createArgs, engineVersion, ensureImage, execContainer, type ContainerExec, type ContainerRun } from './container.js'
import { hostMachine, resolveProfile, type AppliedProfile } from './profile.js'
import { checkStarts, containerCgroup, procReader, startSampling, type CgroupTotals, type LoadSummary, type Sample, type SamplerOptions } from './sampler.js'
import { onInterrupt } from './interrupt.js'
import { shellQuote } from './quote.js'
import { inContainer, MIX_WRAPPER, TOOLS, takingArgs, withFlags, type Tool } from './tools.js'

export class RunError extends Error {
  override name = 'RunError'
}

/** The ExUnit formatter shim, shipped with bbyu and loaded from outside the project. */
export const EXUNIT_SHIM = ownFile('src/runners/exunit_formatter.exs')

export interface ResolvedCommand {
  /** Shell command with `{report_dir}` substituted. */
  command: string
  /** Report file to read afterwards. */
  report: string
  format: ReportFormat
  env: Record<string, string>
}

const sub = (s: string, reportDir: string) => s.split('{report_dir}').join(reportDir)

export { shellQuote }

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
    default:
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
  return !!(variant && suite.variants[variant]?.run_files) || !!suite.run_files || suite.runner === 'exunit' || suite.runner === 'playwright' || isToolRunner(suite.runner)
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
    run = substituteFiles(merged.run_files ?? `${takingArgs(merged.run ?? (suite.runner === 'exunit' ? 'mix test' : 'npx playwright test'))} {files}`, files)
  }
  if (except?.length) {
    if (files) throw new RunError(`suite ${name}: a run without some tests runs the whole suite, not single files`)
    run = exceptCommand(name, suite, { ...merged, run }, except)
  }
  return run
}

const MIX_TEST = /(^|\s)mix test(\s|$)/

type RunParts = { files?: string[]; seed?: number; except?: readonly ExceptTest[]; template?: string }
type Merged = SuiteConfig & VariantConfig

const subEnv = (env: Record<string, string>, reportDir: string) => Object.fromEntries(Object.entries(env).map(([k, x]) => [k, sub(x, reportDir)]))

function oneSelection(name: string, o: RunParts): void {
  if (o.except?.length && o.template !== undefined) throw new RunError(`suite ${name}: a command template cannot also leave tests out`)
  if (o.except?.length && o.files) throw new RunError(`suite ${name}: a run without some tests runs the whole suite, not single files`)
}

/** The suite's own template for this run, if it has one: with its files or tests filled in, and none left to add. */
function ownTemplate(merged: Merged, o: RunParts): string | undefined {
  if (o.template !== undefined) return o.template
  if (o.files) return merged.run_files
  return o.except?.length ? merged.run_except : undefined
}

/**
 * A runner bbyu knows the report flags of. A command that names the tool gets
 * them at its end. One that does not (`just test`) gets them through the
 * tool's own environment variable when it has one, else at its end too, and
 * the recipe has to pass them on.
 */
function toolCommand(name: string, runner: ToolRunner, merged: Merged, reportDir: string, o: RunParts): ResolvedCommand {
  oneSelection(name, o)
  const tool = TOOLS[runner]
  if (merged.format && merged.format !== tool.format) throw new RunError(`suite ${name}: ${runner} writes its own report; remove format`)
  const own = ownTemplate(merged, o)
  const base = own ?? merged.run ?? tool.run
  const contained = inContainer(base)
  const report = merged.report ? sub(merged.report, reportDir) : contained ? `${TREE_REPORTS}/${tool.file}` : path.join(reportDir, tool.file)
  const env = subEnv(merged.env, reportDir)
  const fill = (t: string) => sub(substituteTests(substituteFiles(t, o.files ?? []), o.except ?? []), reportDir)
  const flags = tool.flags(report)
  const chosen = own === undefined ? selection(name, tool, o) : ''
  const done = (command: string, extra: Record<string, string> = {}): ResolvedCommand => ({ command, report, format: tool.format, env: { ...env, ...extra } })
  if (!tool.argsEnv || contained) return done(`${fill(withFlags(base, flags))}${chosen && ` ${chosen}`}`)
  const named = tool.word.test(base)
  const args = [env[tool.argsEnv] ?? process.env[tool.argsEnv], flags, named ? '' : chosen]
  return done(named && chosen ? `${takingArgs(fill(base))} ${chosen}` : fill(base), { [tool.argsEnv]: args.filter(Boolean).join(' ') })
}

/** Where a run in a container writes its report: in the suite's directory, which the container mounts, and out of git's sight. */
const TREE_REPORTS = '.bbyu/run'

/** The arguments that pick this run's files, or leave its tests out. */
function selection(name: string, tool: Tool, o: RunParts): string {
  if (o.files) return o.files.map(shellQuote).join(' ')
  if (!o.except?.length) return ''
  if (!tool.except) throw new RunError(`suite ${name}: needs run_except to run the suite without a test ({tests:<fmt>} with %n, %f or %t)`)
  return tool.except(o.except)
}

/**
 * An ExUnit command that reaches `mix test` through a recipe or a script: the
 * `mix` first on its PATH adds the formatter and the arguments, so the recipe
 * passes nothing on.
 */
function wrappedMix(name: string, merged: Merged, reportDir: string, o: RunParts): ResolvedCommand {
  oneSelection(name, o)
  if (inContainer(merged.run!)) throw new RunError(`suite ${name}: bbyu cannot add its formatter to \`mix test\` inside a container; set runner: command and the report the command writes (docs/COMMANDS.md, Your own test command)`)
  const report = merged.report ? sub(merged.report, reportDir) : path.join(reportDir, 'exunit.xml')
  const own = ownTemplate(merged, o)
  const args = [
    own === undefined && o.files ? o.files.map(shellQuote).join(' ') : '',
    own === undefined && o.except?.length ? exceptFlags(merged, o.except)! : '',
    o.seed === undefined ? '' : `--seed ${o.seed}`,
  ]
  return {
    command: sub(substituteTests(substituteFiles(own ?? merged.run!, o.files ?? []), o.except ?? []), reportDir),
    report,
    format: 'junit',
    env: {
      ...subEnv(merged.env, reportDir),
      BBYU_JUNIT_OUT: report,
      BBYU_EXUNIT_FORMATTER: EXUNIT_SHIM,
      BBYU_MIX_TEST_ARGS: args.filter(Boolean).join(' '),
      PATH: `${MIX_WRAPPER}:${merged.env.PATH ?? process.env.PATH ?? ''}`,
    },
  }
}

/** Turn a suite (and optional variant) into the command bbyu runs, optionally for some test files only. */
export function resolveCommand(name: string, suite: SuiteConfig, variant: string | undefined, reportDir: string, files?: string[], seed?: number, except?: readonly ExceptTest[], template?: string): ResolvedCommand {
  let v = {}
  if (variant) {
    if (!suite.variants[variant]) throw new RunError(`suite ${name} has no variant ${variant} (has: ${Object.keys(suite.variants).join(', ') || 'none'})`)
    v = suite.variants[variant]
  }
  const merged = { ...suite, ...v, env: { ...suite.env, ...(v as { env?: Record<string, string> }).env } }
  if (isToolRunner(suite.runner)) return toolCommand(name, suite.runner, merged, reportDir, { files, except, template })
  if (suite.runner === 'exunit' && merged.run !== undefined && !MIX_TEST.test(merged.run)) return wrappedMix(name, merged, reportDir, { files, seed, except, template })
  merged.run = runFor(name, suite, variant, merged, files, except, template)
  const env: Record<string, string> = {}
  for (const [k, x] of Object.entries(merged.env)) env[k] = sub(x, reportDir)

  switch (suite.runner) {
    case 'exunit': {
      const run = merged.run ?? 'mix test'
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
        command: namesJson ? run : `${takingArgs(run)} --reporter=list,json`,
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
/** From asking an interrupted run to end to ending it. */
const INTERRUPT_MS = 1000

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
    // Every process the run started, taken while they still hang under it: a
    // runner's servers may sit in process groups of their own, and once the
    // runner dies they belong to init and cannot be found from the run.
    const tree = new Set<number>()
    const stopTree = (sig: NodeJS.Signals) => {
      if (child.pid) for (const p of descendants(child.pid)) tree.add(p)
      killGroup(child.pid, sig)
      for (const p of tree) signal(p, sig)
    }
    const settled = onInterrupt(async () => {
      stopTree('SIGTERM')
      await new Promise((r) => setTimeout(r, INTERRUPT_MS))
      stopTree('SIGKILL')
    })
    const timer = setTimeout(() => {
      timedOut = true
      stopTree('SIGTERM')
      setTimeout(() => stopTree('SIGKILL'), 2000).unref()
    }, opts.timeoutSeconds * 1000)
    child.on('error', (e) => {
      settled()
      clearTimeout(timer)
      closeSync(fd)
      reject(e)
    })
    child.on('close', (code, signal) => {
      settled()
      clearTimeout(timer)
      if (timedOut) stopTree('SIGKILL')
      closeSync(fd)
      const wallSeconds = Number(process.hrtime.bigint() - started) / 1e9
      resolve({ exitCode: code, signal, timedOut, wallSeconds, cpuSeconds: useTime && !timedOut ? readCpu(timeFile) : null })
    })
  })
}

function signal(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(pid, sig)
  } catch {
    /* already gone */
  }
}

/** The processes under `pid`, whatever their process group or session, from a `ps` listing (pid, parent pid). */
export function descendants(pid: number, table: readonly [number, number][] = processTable()): number[] {
  const kids = new Map<number, number[]>()
  for (const [p, parent] of table) kids.set(parent, [...(kids.get(parent) ?? []), p])
  const out: number[] = []
  const stack = [pid]
  while (stack.length) {
    for (const c of kids.get(stack.pop()!) ?? []) {
      out.push(c)
      stack.push(c)
    }
  }
  return out
}

function processTable(): [number, number][] {
  try {
    return execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split('\n')
      .map((l) => l.trim().split(/\s+/).map(Number) as [number, number])
      .filter(([p, parent]) => Number.isInteger(p) && Number.isInteger(parent))
  } catch {
    return []
  }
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
  /** What this run is, for the person watching (`arm A, repetition 2`); its purpose by default. */
  label?: string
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
  /** On the host even under the container backend: the sweep's reference for the environment class (docs/FLAKINESS.md 14.5). */
  onHost?: boolean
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
  /** Where it ran, and what its own cgroup showed. */
  environment: RunEnvironment
  /** Tests the suite has reported before that this run did not reach (an out-of-memory kill): not run, never failed. */
  notRun?: number
  /** Said once per run: what the limits do not cover. */
  notes: string[]
}

let seq = 0

/** The profile's wrapper around the whole command, which runs as `/bin/sh -c '...'` (in the container, for the container backend). */
function withProfile(command: string, profile: AppliedProfile | undefined): string {
  return profile?.wrapper ? profile.wrapper.split('{cmd}').join(`/bin/sh -c ${shellQuote(command)}`) : command
}

/** A container run: `<engine> run --rm` with the flags bbyu's create would use, so a person can repeat it. */
function containerCommand(command: string, profile: AppliedProfile, at: Omit<ContainerRun, 'command' | 'label' | 'env'> & { env: Record<string, string> }): string {
  const plan = profile.container!
  const args = createArgs(plan, plan.imageId ?? plan.image, { ...at, label: 'repro', command: withProfile(command, profile) })
  return [plan.engine, 'run', '--rm', ...args.slice(1)].map(shellQuote).join(' ')
}

/**
 * The command a person runs to repeat a run under a profile: the wrapper, and
 * the stressor in the background, it and its children stopped when the run
 * ends. (`set -m` would give it a group of its own, but sh refuses job control
 * without a terminal.)
 */
export function profileCommand(command: string, profile: AppliedProfile | undefined, at?: Omit<ContainerRun, 'command' | 'label' | 'env'> & { env: Record<string, string> }): string {
  const c = profile?.container && at ? containerCommand(command, profile, at) : withProfile(command, profile)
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

/** A file's identity on disk, null when it is not there: rewriting it, even with the same text, changes this. */
function stampOf(file: string): string | null {
  const s = statSync(file, { throwIfNoEntry: false })
  return s ? `${s.ino}:${s.size}:${s.mtimeMs}` : null
}

/** How long a suite's `stop` command may take. */
const STOP_SECONDS = 60

/**
 * Run the suite's `stop` command after a timeout. bbyu can only signal the
 * processes under the run: a container belongs to its engine's daemon, and
 * outlives the client that started it.
 */
async function stopLeftovers(command: string | null, o: { cwd: string; env: Record<string, string>; reportDir: string }): Promise<string | null> {
  if (!command) return null
  const r = await execCommand(command, { cwd: o.cwd, env: o.env, timeoutSeconds: STOP_SECONDS, logFile: path.join(o.reportDir, 'stop.log') })
  if (!r.timedOut && r.exitCode === 0) return null
  return `the suite's stop command ${r.timedOut ? `did not finish in ${STOP_SECONDS} s` : `failed (exit ${r.exitCode})`}: what the timed-out run started may still be running; see ${path.join(o.reportDir, 'stop.log')}`
}

/**
 * Results of a run in a container name files as the container sees them
 * (`/app/tests/a_test.php`): each becomes the longest end of its path that
 * exists in the suite's directory.
 */
function inTree<T extends { file: string }>(results: T[], cwd: string): T[] {
  const seen = new Map<string, string>()
  const here = (file: string) => {
    const parts = file.split('/').filter(Boolean)
    const at = parts.findIndex((_, i) => existsSync(path.join(cwd, ...parts.slice(i))))
    return at < 0 ? file : parts.slice(at).join('/')
  }
  return results.map((r) => {
    if (!path.posix.isAbsolute(r.file)) return r
    if (!seen.has(r.file)) seen.set(r.file, here(r.file))
    return { ...r, file: seen.get(r.file)! }
  })
}

/** The run's results. `before` is the report's stamp from before the run: a report the run did not write holds another run's results. */
function readReport(report: string, format: ReportFormat, suite: string, cwd: string, before: string | null): { results: ReturnType<typeof parseReport>; reportError?: string } {
  if (!existsSync(report)) return { results: [], reportError: `no report at ${report}` }
  if (before !== null && stampOf(report) === before) return { results: [], reportError: `the run did not write ${report}: the report there is from an earlier run` }
  try {
    return { results: inTree(parseReport(readFileSync(report, 'utf8'), format, suite, cwd), cwd) }
  } catch (e) {
    return { results: [], reportError: (e as Error).message }
  }
}

/** Run the command with the sampler attached and any stressor beside it; the suite is held meanwhile. */
async function execSampled(root: string, config: BbyuConfig, name: string, command: string, o: { cwd: string; stop: string | null; env: Record<string, string>; timeoutSeconds: number; reportDir: string; startedAt: number; opts: RunOptions }) {
  const release = holdSuite(root, name)
  const sampling = startSampling(config.load.sample_ms, o.opts.sampling)
  const stopBeside = startBeside(o.opts.profile?.beside ?? null, o.cwd, path.join(o.reportDir, 'beside.log'))
  const settled = onInterrupt(() => {
    stopBeside()
    return stopLeftovers(o.stop, o)
  })
  try {
    const exec = await execCommand(command, { cwd: o.cwd, env: o.env, timeoutSeconds: o.timeoutSeconds, logFile: path.join(o.reportDir, 'output.log'), onSpawn: (pid) => sampling.attach(pid) })
    const samples = sampling.stop(o.startedAt)
    return { exec, samples, cgroup: sampling.cgroup(), container: null, stopNote: exec.timedOut ? await stopLeftovers(o.stop, o) : null }
  } catch (e) {
    sampling.stop()
    throw e
  } finally {
    settled()
    stopBeside()
    release()
  }
}

/** Run the command in the profile's container with the sampler on the container's cgroup; the suite is held meanwhile. */
async function execInContainer(root: string, config: BbyuConfig, name: string, command: string, o: { tree: string; cwd: string; env: Record<string, string>; timeoutSeconds: number; reportDir: string; startedAt: number; label: string; opts: RunOptions }) {
  const profile = o.opts.profile!
  const release = holdSuite(root, name)
  const sampling = startSampling(config.load.sample_ms, o.opts.sampling)
  const proc = o.opts.sampling?.proc ?? procReader()
  const stopBeside = startBeside(profile.beside, o.cwd, path.join(o.reportDir, 'beside.log'))
  try {
    const c = await execContainer(
      profile.container!,
      { root, tree: o.tree, cwd: o.cwd, reportDir: o.reportDir, label: o.label, env: o.env, command },
      { timeoutSeconds: o.timeoutSeconds, logFile: path.join(o.reportDir, 'output.log'), onStart: (pid, id) => sampling.attach(pid, containerCgroup(proc, pid, profile.container!.engine, id, config.load.sample_ms)) },
    )
    const samples = sampling.stop(o.startedAt)
    const cgroup = sampling.cgroup()
    return { exec: { exitCode: c.exitCode, signal: c.signal, timedOut: c.timedOut, wallSeconds: c.wallSeconds, cpuSeconds: cgroup?.cpuSeconds ?? null }, samples, cgroup, container: c, stopNote: null }
  } catch (e) {
    sampling.stop()
    throw e
  } finally {
    stopBeside()
    release()
  }
}

/**
 * The profile a run without one gets: under the container backend every run
 * goes into the image (`container-full`), so no run of the project is
 * compared across backends.
 */
export function defaultProfile(root: string, config: BbyuConfig, cwd: string): AppliedProfile | undefined {
  return config.hardware.backend === 'container' ? resolveProfile(CONTAINER_FULL, config, hostMachine(() => null), cwd, root) : undefined
}

/**
 * The config with the container backend's image resolved to its id (built
 * first when it is built): every run made from it, and every repro command,
 * names the same image, even if the tag moves meanwhile. Unchanged on the host.
 */
export function pinnedConfig(root: string, config: BbyuConfig): BbyuConfig {
  const base = defaultProfile(root, config, root)
  if (!base?.container) return config
  const id = ensureImage(base.container, root)
  return { ...config, hardware: { ...config.hardware, container: { ...config.hardware.container, image: id, build: null } } }
}

/**
 * The run itself was killed for memory: it died of SIGKILL (exit 137, or no
 * status), and the engine or the cgroup saw a memory kill. A memory kill the
 * runner survived (a test's child process) leaves the run's results standing;
 * the engine's OOMKilled flag alone says only that some process was killed.
 */
export function outOfMemory(exitCode: number | null, memoryKill: boolean): boolean {
  return (exitCode === 137 || exitCode === null) && memoryKill
}

/** Some process in the run was killed for memory: the engine or the cgroup says so. */
const memoryKill = (container: ContainerExec | null, cgroup: CgroupTotals | null) => !!container?.oomKilled || (cgroup?.oomKills ?? 0) > 0

/** Where the run ran, from its profile, its container and its cgroup. */
function environmentOf(profile: AppliedProfile | undefined, container: ContainerExec | null, cgroup: CgroupTotals | null): RunEnvironment {
  const own = { throttledShare: cgroup?.throttledShare ?? null, memPeakMb: cgroup?.memPeakMb ?? null, oomKills: cgroup?.oomKills ?? null }
  if (!profile?.container) return { backend: 'host', ...own }
  const plan = profile.container
  const version = engineVersion(plan.engine)
  return { backend: 'container', engine: `${path.basename(plan.engine)}${version ? ` ${version}` : ''}`, imageId: container?.imageId ?? plan.imageId, limits: plan.limits, containerStartMs: container?.startMs ?? null, ...own }
}

/** Notes said once per run. */
function runNotes(profile: AppliedProfile | undefined, cgroup: CgroupTotals | null, survived: boolean): string[] {
  const notes: string[] = []
  if (survived) notes.push('a process in the run was killed for memory, and the runner went on: its results stand, and a test that failed for it failed under memory pressure')
  const net = profile?.container?.network
  if (net && net !== 'none') notes.push(`the limits cover the test container only: services it reaches over the network (${net}) are not limited`)
  if (cgroup?.via === 'exec') notes.push(`the container's cgroup was not readable on the host: read by exec in the container, at a lower rate`)
  return notes
}

/** A run that did not finish: it timed out, left no report, or was killed for memory. */
export const unfinished = (s: RunStatus) => s === 'timeout' || s === 'error' || s === 'out-of-memory'

/** Why a run did not finish, for a person. */
export function unfinishedText(r: Pick<RunOutcome, 'status' | 'reportError'>): string {
  if (r.status === 'timeout') return 'timed out'
  if (r.status === 'out-of-memory') return 'was killed for memory'
  return `produced no report (${r.reportError})`
}

/** For a person: where a run ran, what its own cgroup showed, what it did not reach, and its notes. */
export function environmentLines(r: Pick<RunOutcome, 'environment' | 'notRun' | 'notes' | 'status'>): string[] {
  const e = r.environment
  const out: string[] = []
  if (e.backend === 'container') {
    const limits = Object.entries(e.limits ?? {}).map(([k, v]) => `${k} ${v}`)
    out.push(`container: ${e.engine ?? '?'}, image ${e.imageId ?? '?'}, ${limits.length ? `limits ${limits.join(', ')}` : 'no limit'}${e.containerStartMs != null ? `, start-up ${e.containerStartMs} ms (not in the wall time)` : ''}`)
  }
  const own: string[] = []
  if (e.throttledShare != null) own.push(`throttled in ${Math.round(e.throttledShare * 100)}% of CPU periods`)
  if (e.memPeakMb != null) own.push(`memory peak ${e.memPeakMb} MB`)
  if (e.oomKills) own.push(`${e.oomKills} out-of-memory kill${e.oomKills === 1 ? '' : 's'}`)
  if (own.length) out.push(`own cgroup: ${own.join(', ')}`)
  if (r.status === 'out-of-memory') out.push(`killed for memory: ${r.notRun ?? 0} known test${r.notRun === 1 ? '' : 's'} not reached, counted as not run (never failed)`)
  out.push(...r.notes)
  return out
}

/** Tests the suite reported before that this run did not. */
function unreachedCount(store: Store, name: string, results: readonly { file: string; case: string; project?: string }[]): number {
  const seen = new Set(results.map((r) => `${r.file}\u0000${r.case}\u0000${r.project ?? ''}`))
  return store.tests(name).filter((t) => !seen.has(`${t.file}\u0000${t.name}\u0000${t.project}`)).length
}

/** The results that count. A busy-GPU run the sampler did not see busy is not a run under that profile: none of its results count. */
function runResults(config: BbyuConfig, profile: AppliedProfile | undefined, samples: Sample[], read: ReturnType<typeof readReport>, startedAt: number, finishedAt: number) {
  const unreached = profile?.gpuBusy ? gpuNotReached(config, samples) : null
  if (unreached) return { results: [], reportError: `condition not reached: ${unreached}`, unreached }
  return { results: checkStarts(read.results, startedAt, finishedAt).results, reportError: read.reportError, unreached: null }
}

/** Where and how a run happens, worked out before it starts. */
interface Prepared {
  tree: string
  cwd: string
  stamp: string
  reportDir: string
  cmd: ResolvedCommand
  profile: AppliedProfile | undefined
  /** The command before the profile's wrapper. */
  inner: string
  command: string
  report: string
  env: Record<string, string>
  timeoutSeconds: number
}

function prepare(root: string, config: BbyuConfig, name: string, opts: RunOptions): Prepared {
  const suite = config.suites[name]
  if (!suite) throw new RunError(`no suite ${name} in config (has: ${Object.keys(config.suites).join(', ') || 'none'})`)
  const tree = opts.tree ?? root
  const cwd = path.resolve(tree, suite.cwd)
  if (!existsSync(cwd)) throw new RunError(`suite ${name}: cwd ${cwd} does not exist`)
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${++seq}`
  const reportDir = path.join(root, '.bbyu', 'reports', name, stamp)
  mkdirSync(reportDir, { recursive: true })
  const cmd = resolveCommand(name, suite, opts.variant, reportDir, opts.files, opts.seed, opts.except, opts.template)
  const profile = opts.profile ?? (opts.onHost ? undefined : defaultProfile(root, config, cwd))
  mkdirSync(path.dirname(path.resolve(cwd, cmd.report)), { recursive: true })
  const inner = opts.wrap ? opts.wrap(cmd.command, { cwd, reportDir }) : cmd.command
  return {
    tree,
    cwd,
    stamp,
    reportDir,
    cmd,
    profile,
    inner,
    command: withProfile(inner, profile),
    report: path.resolve(cwd, cmd.report),
    env: { ...cmd.env, ...profile?.env, ...opts.env },
    timeoutSeconds: (opts.timeoutSeconds ?? suite.timeout) * (profile?.timeoutFactor ?? 1),
  }
}

/** The run's status: a timeout, a kill for memory, no report, or the exit code. */
function statusOf(exec: ExecResult, oom: boolean, reportError: string | undefined): RunStatus {
  if (exec.timedOut) return 'timeout'
  if (oom) return 'out-of-memory'
  if (reportError) return 'error'
  return exec.exitCode === 0 ? 'passed' : 'failed'
}

const PURPOSE_TEXT: Partial<Record<RunPurpose, string>> = { baseline: 'the unchanged suite, to compare with', mutant: 'a mutant', probe: 'a probe run', hunt: 'a run as it is', replay: 'a past bug put back', triage: 'one full run' }

/** What a run is, when its caller does not say. */
function purposeText(opts: RunOptions): string {
  const what = PURPOSE_TEXT[purposeOf(opts)] ?? 'running'
  return opts.files ? `${what}, ${opts.files.length === 1 ? opts.files[0] : `${opts.files.length} test files`}` : what
}

/** How a run ended, in a line. */
function endText(status: RunStatus, results: readonly { status: string }[], wallSeconds: number): string {
  const failed = results.filter((r) => r.status === 'failed' || r.status === 'error').length
  return `${status} in ${span(wallSeconds)}, ${results.length} result${results.length === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}`
}

/** Why the run was made: as asked, else an experiment's arm or a plain suite run. */
const purposeOf = (opts: RunOptions): RunPurpose => opts.purpose ?? (opts.experimentId ? 'experiment' : 'suite')

/** Run the prepared command, in the profile's container or on the host. */
function execute(root: string, config: BbyuConfig, name: string, p: Prepared, opts: RunOptions, startedAt: number) {
  const { tree, cwd, reportDir, profile, command, env, timeoutSeconds } = p
  const o2 = profile === opts.profile ? opts : { ...opts, profile }
  const stop = config.suites[name]!.stop
  if (profile?.container) return execInContainer(root, config, name, command, { tree, cwd, env, timeoutSeconds, reportDir, startedAt, label: p.stamp, opts: o2 })
  return execSampled(root, config, name, command, { cwd, stop: stop ? sub(stop, reportDir) : null, env, timeoutSeconds, reportDir, startedAt, opts: o2 })
}

/** The command a run records: for a container, the `run --rm` form in the image it ran. */
function recordedCommand(root: string, p: Prepared, container: ContainerExec | null): string {
  const { profile, tree, cwd, reportDir, env } = p
  if (!profile?.container) return p.command
  return containerCommand(p.inner, { ...profile, container: { ...profile.container, imageId: container?.imageId ?? null } }, { root, tree, cwd, reportDir, env })
}

/**
 * Run the suite's `setup` in a worktree bbyu made, once: a fresh checkout has
 * none of what git ignores (`vendor/`, `.venv/`). The mark lies in the
 * worktree, so one made again is set up again.
 */
async function setUp(root: string, suite: SuiteConfig, name: string, p: Prepared): Promise<void> {
  if (!suite.setup || path.resolve(p.tree) === path.resolve(root)) return
  const mark = path.join(p.tree, '.bbyu', `setup-${name}`)
  if (existsSync(mark)) return
  const logFile = path.join(p.reportDir, 'setup.log')
  note(`${name}: setup in a new worktree: ${suite.setup}`)
  const unfollow = followOutput(logFile)
  const r = await execCommand(sub(suite.setup, p.reportDir), { cwd: p.cwd, env: p.cmd.env, timeoutSeconds: suite.timeout, logFile }).finally(unfollow)
  if (r.timedOut || r.exitCode !== 0) throw new RunError(`suite ${name}: setup ${r.timedOut ? `did not finish in ${suite.timeout} s` : `failed (exit ${r.exitCode})`} in ${p.tree}; see ${logFile}`)
  mkdirSync(path.dirname(mark), { recursive: true })
  writeFileSync(mark, '')
}

/**
 * A run of the suite as it stands, for the history kept outside the repository:
 * the whole suite, in the project itself, on full hardware. An experiment's
 * arms, a mutant, a probe and a subset of files say nothing about what the
 * suite costs.
 */
function wholeSuite(opts: RunOptions): boolean {
  const purpose = purposeOf(opts)
  return (purpose === 'suite' || purpose === 'triage') && !opts.tree && !opts.files && !opts.except?.length && opts.template === undefined && !opts.profile && !opts.wrap
}

const countTests = (results: readonly { file: string; case: string; project?: string }[]) => new Set(results.map((r) => `${r.file}\0${r.case}\0${r.project ?? ''}`)).size

/** Run one suite once, record the conditions, ingest the report. */
export async function runSuite(root: string, config: BbyuConfig, name: string, store: Store, opts: RunOptions = {}): Promise<RunOutcome> {
  const p = prepare(root, config, name, opts)
  const { tree, cwd, reportDir, cmd, profile } = p
  await setUp(root, config.suites[name]!, name, p)
  const loadBefore = os.loadavg()[0]
  const startedAt = Date.now()
  const before = stampOf(p.report)
  note(`${name}: ${opts.label ?? purposeText(opts)}`)
  const unfollow = followOutput(path.join(reportDir, 'output.log'))
  const { exec, samples, cgroup, container, stopNote } = await execute(root, config, name, p, opts, startedAt).finally(unfollow)
  const loadAfter = os.loadavg()[0]

  const finishedAt = Date.now()
  const { results, reportError, unreached } = runResults(config, profile, samples, readReport(p.report, cmd.format, name, cwd, before), startedAt, finishedAt)
  const killed = memoryKill(container, cgroup)
  const oom = !exec.timedOut && outOfMemory(exec.exitCode, killed)
  const status = statusOf(exec, oom, reportError)
  note(`${name}: ${endText(status, results, exec.wallSeconds)}`)
  const environment = environmentOf(profile, container, cgroup)
  const notRun = oom ? unreachedCount(store, name, results) : 0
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
      source: path.relative(root, p.report),
      format: cmd.format,
      command: recordedCommand(root, p, container),
      cwd: path.relative(root, cwd) || '.',
      experimentId: opts.experimentId ?? null,
      purpose: purposeOf(opts),
      profile: profile?.name ?? null,
      environment,
    },
    results,
  )
  if (wholeSuite(opts)) {
    recordHistory({ kind: 'run', at: startedAt, repo: repoName(root), suite: opts.variant ? `${name}@${opts.variant}` : name, commit: gitHead(tree), dirty: gitDirty(tree) ?? false, tests: countTests(results), wall: exec.wallSeconds, testSeconds: results.reduce((s, r) => s + r.seconds, 0), status })
  }
  const load = config.load.sample_ms > 0 ? store.recordSamples(runId, config.load.sample_ms, samples, config.load.keep_runs) : undefined
  return {
    runId,
    status,
    exitCode: exec.exitCode,
    wallSeconds: exec.wallSeconds,
    cpuSeconds: exec.cpuSeconds,
    results: results.length,
    reportDir,
    loadBefore,
    environment,
    notes: [...runNotes(profile, cgroup, killed && !oom), ...(stopNote ? [stopNote] : [])],
    ...(notRun ? { notRun } : {}),
    ...(reportError && !oom ? { reportError } : {}),
    ...(unreached ? { unreached } : {}),
    ...(load ? { load } : {}),
  }
}
