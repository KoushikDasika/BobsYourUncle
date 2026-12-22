/**
 * The handlers of the commands that have no module of their own. The table in
 * commands.ts declares each one (PLAN 15); nothing here dispatches.
 */
import { existsSync, readFileSync as readText } from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../core/config.js'
import { commitTreeHash } from '../core/git.js'
import { commitTime, historyFile, recordHistory, repoName } from '../core/history.js'
import { importStore } from '../engine/history-import.js'
import { buildHistory, formatHistory } from '../engine/history.js'
import { withProgress } from '../core/progress.js'
import { REPORT_FORMATS, type ReportFormat } from '../core/model.js'
import { initProject } from '../engine/init.js'
import { doctor, type Check } from '../report/doctor.js'
import { Store } from '../store/db.js'
import { countOpenGaps } from '../store/gaps.js'
import { parseReports } from '../ingest/index.js'
import { environmentLines, runSuite } from '../runners/run.js'
import { describeCreate, probeContainer } from '../runners/container.js'
import { checkStarts, loadLine } from '../runners/sampler.js'
import { describeProfile, hostMachine, resolveProfile, type AppliedProfile } from '../runners/profile.js'
import { whichOnPath } from '../probes/perturb.js'
import { defaultBaseRef, formatExperiment, lastExperiment, runExperiment } from '../engine/ab.js'
import { MUTATION_FORMATS, parseMuex, parseStryker, storeImported, type MutationFormat } from '../ingest/mutation.js'
import { formatMutate, mutateSuite } from '../mutate/report.js'
import { buildLedger, formatLedger, loadLedgerTests, runParallel } from '../engine/ledger.js'
import { analyzeFlakes, flakeSummary, formatFlakes, recordFlakes } from '../engine/flakes.js'
import { formatLoad } from '../engine/loadstats.js'
import { formatMatrix, formatValue } from '../engine/matrix.js'
import { latestMatrix, matrixSuite } from '../mutate/matrix.js'
import { diffReport, formatDiff } from '../engine/diff.js'
import { serve } from '../mcp/server.js'
import { UsageError } from './args.js'
import { parseAbArgs } from './abargs.js'
import { HARNESSES, runHook, type Harness } from './hook.js'
import { install, uninstall } from './install.js'
import { prime } from './prime.js'
import { readSamples } from './sample.js'
import { reportHint } from './report.js'
import { line, type Ctx, type Io } from './ctx.js'

/** The arguments of `suite ingest`, checked. */
function ingestArgs(args: Ctx['args']) {
  const suite = args.opt('--suite')
  const format = args.opt('--format')
  const variant = args.opt('--variant')
  const commit = args.opt('--commit')
  const samplesFile = args.opt('--samples')
  const reports = args.positionals()
  if (!reports.length) throw new UsageError('ingest needs a report file')
  if (commit !== undefined && !/^[0-9a-f]{7,64}$/i.test(commit)) throw new UsageError('--commit takes a commit id (hex)')
  if (!suite) throw new UsageError('ingest needs --suite')
  if (!format || ![...REPORT_FORMATS, ...MUTATION_FORMATS].includes(format as ReportFormat)) throw new UsageError(`--format must be one of: ${[...REPORT_FORMATS, ...MUTATION_FORMATS].join(', ')}`)
  return { suite, format, variant, commit, samplesFile, reports }
}

export function ingestCommand({ args, root, io }: Ctx): number {
  const { suite, format, variant, commit, samplesFile, reports } = ingestArgs(args)
  const { config } = loadConfig(root)
  const files = reports.map((r) => path.resolve(root, r))
  if (MUTATION_FORMATS.includes(format as MutationFormat)) return ingestMutation(io, root, path.resolve(root, config.suites[suite]?.cwd ?? '.'), suite, format as MutationFormat, files)
  const results = parseReports(
    files.map((f) => readText(f, 'utf8')),
    format as ReportFormat,
    suite,
    reports,
    path.resolve(root, config.suites[suite]?.cwd ?? '.'),
  )
  const sampled = samplesFile ? readSamples(path.resolve(root, samplesFile)) : null
  const store = new Store(root)
  try {
    const now = Date.now()
    const checked = sampled ? checkStarts(results, sampled.started_at, sampled.finished_at) : { results, dropped: 0 }
    const id = store.recordRun(
      {
        suite,
        variant: variant ?? null,
        startedAt: sampled?.started_at ?? now,
        finishedAt: sampled?.finished_at ?? now,
        status: 'ingested',
        source: files.map((f) => path.relative(root, f)).join(' '),
        format: format as ReportFormat,
        ...(commit ? { commit, treeHash: commitTreeHash(root, commit) } : {}),
      },
      checked.results,
    )
    // A CI report read in is a run of the suite too: its tests' time counts, its wall time is not known.
    recordHistory({ kind: 'run', at: sampled?.started_at ?? commitTime(root, commit) ?? now, repo: repoName(root), suite: variant ? `${suite}@${variant}` : suite, commit: commit ?? null, dirty: false, tests: new Set(results.map((r) => `${r.file}\0${r.case}\0${r.project ?? ''}`)).size, wall: null, testSeconds: results.reduce((s, r) => s + r.seconds, 0), status: 'ingested' })
    const from = files.length > 1 ? ` from ${files.length} reports` : ''
    line(io, `run #${id}: ${results.length} results${from} into suite ${suite} (${store.countTests(suite)} tests known)`)
    if (sampled) {
      line(io, `  ${loadLine(store.recordSamples(id, sampled.sample_ms, sampled.samples, config.load.keep_runs))}`)
      if (checked.dropped) line(io, `  ${checked.dropped} test start time(s) fall outside the sampled window (another clock or time zone): tests use the run's load`)
    }
  } finally {
    store.close()
  }
  return 0
}

/** `ingest --format stryker|muex`: one mutation report into the store. */
function ingestMutation(io: Io, root: string, cwd: string, suite: string, format: MutationFormat, files: string[]): number {
  if (files.length > 1) throw new UsageError(`--format ${format} takes exactly one report file`)
  const text = readText(files[0]!, 'utf8')
  const set = format === 'stryker' ? parseStryker(text) : parseMuex(text, cwd)
  const store = new Store(root)
  try {
    const r = storeImported(store, suite, cwd, set, text)
    line(io, `mutant set #${r.setId} (${format}): ${r.mutants} mutants, ${r.kills} killed, ${r.linked} kill(s) linked to a test`)
  } finally {
    store.close()
  }
  return 0
}

export async function runCommand({ args, root, io, live }: Ctx): Promise<number> {
  const variant = args.opt('--variant')
  const profileName = args.opt('--profile')
  const reps = args.int('--reps', 1, 1)
  const timeout = args.opt('--timeout')
  const [suite, ...extra] = args.positionals()
  if (!suite || extra.length) throw new UsageError('run takes exactly one suite name')
  const timeoutSeconds = timeout === undefined ? undefined : Number(timeout)
  if (timeoutSeconds !== undefined && !(timeoutSeconds > 0)) throw new UsageError('--timeout expects seconds above 0')
  const { config } = loadConfig(root)
  const profile = profileName === undefined ? undefined : cliProfile(profileName, config, root, suite)
  if (profile) line(io, describeProfile(profile))
  const store = new Store(root)
  let worst = 0
  try {
    for (let i = 1; i <= reps; i++) {
      // The tests' output is what this command is for: on stdout, whoever reads it.
      const r = await withProgress(live?.onStdout ?? null, () => runSuite(root, config, suite, store, { variant, timeoutSeconds, ...(profile ? { profile } : {}), label: `repetition ${i} of ${reps}` }))
      const label = `${suite}${variant ? `@${variant}` : ''}${profile ? ` on ${profile.name}` : ''} rep ${i}/${reps}`
      for (const l of runLines(r, label, root)) line(io, l)
      if (r.status !== 'passed') worst = 1
    }
  } finally {
    store.close()
  }
  return worst
}

/** What `suite run` prints for one repetition. */
function runLines(r: Awaited<ReturnType<typeof runSuite>>, label: string, root: string): string[] {
  const cpu = r.cpuSeconds === null ? '' : `, cpu ${r.cpuSeconds.toFixed(1)} s`
  const L = [`run #${r.runId} ${label}: ${r.status}, ${r.results} results, ${r.wallSeconds.toFixed(2)} s wall${cpu}, load ${r.loadBefore.toFixed(2)}`, ...environmentLines(r).map((l) => `  ${l}`)]
  if (r.load) L.push(`  ${loadLine(r.load)}`)
  if (r.unreached) L.push(`  discarded: condition not reached: ${r.unreached}`)
  else if (r.reportError) L.push(`  report: ${r.reportError} (output in ${path.relative(root, r.reportDir)}/output.log)`)
  return L
}

/** `bbyu suite history`: suite time over time and the cuts bbyu ab proved, from the history kept outside the repository. */
export function historyCommand({ args, root, io }: Ctx): number {
  const suite = args.opt('--suite')
  const all = args.flag('--all')
  const json = args.flag('--json')
  const bring = args.flag('--import')
  const rate = args.opt('--runs-per-day')
  args.done()
  const runsPerDay = rate === undefined ? undefined : Number(rate)
  if (runsPerDay !== undefined && !(runsPerDay > 0)) throw new UsageError('--runs-per-day expects a number above 0')
  if (bring) {
    if (!historyFile()) throw new UsageError('BBYU_HISTORY is off: there is no history to import into')
    if (!existsSync(path.join(root, '.bbyu', 'bbyu.db'))) line(io, 'nothing to import: this repository has no .bbyu store')
    else {
      const store = new Store(root)
      try {
        const n = importStore(root, store)
        line(io, `imported ${n.runs} run${n.runs === 1 ? '' : 's'} and ${n.experiments} experiment${n.experiments === 1 ? '' : 's'} from .bbyu/bbyu.db${n.known ? ` (${n.known} already there)` : ''}`)
      } finally {
        store.close()
      }
    }
  }
  const report = buildHistory({ repo: all ? null : repoName(root), ...(suite ? { suite } : {}), ...(runsPerDay ? { runsPerDay } : {}) })
  io.out(json ? JSON.stringify(report, null, 2) + '\n' : formatHistory(report, { all }))
  return 0
}

export async function abCommand({ args, root, io }: Ctx): Promise<number> {
  const o = parseAbArgs(args)
  const store = new Store(root)
  try {
    if (o.last) {
      const record = lastExperiment(store, o.suite)
      if (!record) line(io, `no finished experiment${o.suite ? ` for suite ${o.suite}` : ''} yet; run bbyu ab`)
      else io.out(o.json ? JSON.stringify(record, null, 2) + '\n' : formatExperiment(record))
      return 0
    }
    const record = await runExperiment(root, store, {
      suite: o.suite!,
      a: o.a ?? { label: 'A', ref: defaultBaseRef(root), variant: null },
      b: o.b ?? { label: 'B', ref: null, variant: null },
      reps: o.reps,
      ...(o.flakeReps ? { flakeReps: o.flakeReps } : {}),
      seed: o.seed,
      speedOnly: o.speedOnly,
      allowCodeDiff: o.allowCodeDiff,
      keepWorktrees: o.keepWorktrees,
      timeoutSeconds: o.timeoutSeconds,
      ...(o.profile ? { profile: cliProfile(o.profile, loadConfig(root).config, root, o.suite!) } : {}),
      ...(o.image ? { image: o.image } : {}),
    })
    io.out(o.json ? JSON.stringify(record, null, 2) + '\n' : formatExperiment(record))
    return record.exitCode
  } finally {
    store.close()
  }
}

export async function mutateCommand({ args, root, io }: Ctx): Promise<number> {
  const only = args.opt('--suite')
  const since = args.opt('--since')
  const capOpt = args.opt('--cap')
  const matrix = args.flag('--matrix')
  const sampleOpt = args.opt('--sample')
  const json = args.flag('--json')
  args.done()
  const sample = matrixSample(sampleOpt, matrix, since)
  const { config } = loadConfig(root)
  const suite = mutateSuiteName(config, only)
  const cap = capOpt === undefined ? config.mutate.cap : Number(capOpt)
  if (!Number.isInteger(cap) || cap < 1) throw new UsageError('--cap expects a whole number of at least 1')
  const store = new Store(root)
  try {
    if (matrix) {
      const m = await matrixSuite(root, store, config, suite, { cap, seed: config.mutate.seed, ...(sample !== undefined ? { sample } : {}) })
      io.out(json ? JSON.stringify(m, null, 2) + '\n' : formatMatrix(m, `${suite}: kill matrix, mutant set #${m.setId}, ${m.mutants} mutants, every test run on each`))
      return 0
    }
    const r = await mutateSuite(root, store, config, suite, { cap, seed: config.mutate.seed, ...(since ? { since } : {}) })
    io.out(json ? JSON.stringify(r, null, 2) + '\n' : formatMutate(r))
    return 0
  } finally {
    store.close()
  }
}

/** `--sample N`, which goes with --matrix only. */
function matrixSample(sampleOpt: string | undefined, matrix: boolean, since: string | undefined): number | undefined {
  if (sampleOpt !== undefined && !matrix) throw new UsageError('--sample goes with --matrix')
  if (matrix && since) throw new UsageError('--matrix samples the whole frozen set; it does not take --since')
  const sample = sampleOpt === undefined ? undefined : Number(sampleOpt)
  if (sample !== undefined && (!Number.isInteger(sample) || sample < 1)) throw new UsageError('--sample expects a whole number of at least 1')
  return sample
}

/** The suite named, or the only one there is. */
function mutateSuiteName(config: ReturnType<typeof loadConfig>['config'], only: string | undefined): string {
  const names = Object.keys(config.suites)
  const suite = only ?? (names.length === 1 ? names[0] : undefined)
  if (!suite) throw new UsageError(`mutate needs --suite (have: ${names.join(', ') || 'none'})`)
  if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  return suite
}

export async function diffCommand({ args, root, io }: Ctx): Promise<number> {
  const json = args.flag('--json')
  const [ref, ...extra] = args.positionals()
  if (extra.length) throw new UsageError('diff takes at most one ref')
  const { config } = loadConfig(root)
  const r = await diffReport(root, config, ref)
  io.out(json ? JSON.stringify(r, null, 2) + '\n' : formatDiff(r))
  return 0
}

export async function primeCommand({ args, root, io }: Ctx): Promise<number> {
  const withFiles = args.flag('--files')
  const files = args.positionals()
  if (files.length && !withFiles) throw new UsageError('name the files after --files')
  const { config } = loadConfig(root)
  io.out(await prime(root, config, { files }))
  return 0
}

export async function hookCommand({ args, root, io, stdin }: Ctx): Promise<number> {
  // Report only: whatever goes wrong, the hook prints nothing and exits 0.
  try {
    const event = args.shift() ?? ''
    const harness = (args.opt('--harness') ?? 'claude') as Harness
    if (!HARNESSES.includes(harness)) return 0
    // Grok also runs Claude-format hooks; when grok has its own bbyu hooks, the Claude copy stands down.
    if (harness === 'claude' && process.env.GROK_HOOK_EVENT && existsSync(path.join(root, '.grok', 'hooks', 'bbyu.json'))) return 0
    const raw = event === 'guard' || event === 'hunt' ? '' : await stdin().catch(() => '')
    io.out(await runHook(root, event, harness, raw))
  } catch {
    /* never block the agent */
  }
  return 0
}

/** `current` rewrites a command line to the current spellings (commands.ts). */
export function installCommand({ args, root, io }: Ctx, current: (command: string) => string): number {
  const shared = args.flag('--shared')
  const write = args.flag('--write')
  const [harness, ...extra] = args.positionals()
  if (!harness || extra.length || !HARNESSES.includes(harness as Harness)) throw new UsageError(`install takes one harness: ${HARNESSES.join(', ')}`)
  for (const l of install(root, harness as Harness, { shared, write, current }).lines) line(io, l)
  return 0
}

export function uninstallCommand({ args, root, io }: Ctx): number {
  const [harness, ...extra] = args.positionals()
  if (!harness || extra.length || !HARNESSES.includes(harness as Harness)) throw new UsageError(`uninstall takes one harness: ${HARNESSES.join(', ')}`)
  for (const l of uninstall(root, harness as Harness).lines) line(io, l)
  return 0
}

export async function mcpCommand({ args, streams, invoke, version }: Ctx): Promise<number> {
  args.done()
  await serve(streams?.stdin ?? process.stdin, streams?.stdout ?? process.stdout, invoke, version)
  return 0
}

export function ledgerCommand({ args, root, io }: Ctx): number {
  const only = args.opt('--suite')
  const top = args.int('--top', 10, 1)
  const last = args.int('--last', 1, 1)
  const value = args.flag('--value')
  const json = args.flag('--json')
  args.done()
  const { config } = loadConfig(root)
  const store = new Store(root)
  try {
    const suites = only ? [only] : [...new Set(store.runs(undefined, 'suite').map((r) => r.suite))].sort()
    const reports = suites.map((suite) => {
      const { runs, tests } = loadLedgerTests(store, suite, last)
      if (!runs.length) throw new UsageError(`no runs for suite ${suite}; use bbyu suite ingest or bbyu suite run first`)
      const flakes = flakeSummary(analyzeFlakes(store, suite, { clusterDistance: config.flake.cluster_distance }))
      const ledger = { ...buildLedger(tests, { suite, runs, budgets: config.budgets, layers: config.suites[suite]?.layers ?? {}, top }), parallel: runParallel(store, runs.at(-1)!, config.suites[suite]?.workers ?? 1), flakes }
      return value ? { ...ledger, value: latestMatrix(store, suite) } : ledger
    })
    if (json) io.out(JSON.stringify(only ? reports[0] : reports, null, 2) + '\n')
    else io.out(reports.length ? reports.map((r) => formatLedger(r) + ('value' in r ? formatValue(r.value, r.slowest, top) : '')).join('\n') : 'no runs yet; use bbyu suite ingest or bbyu suite run\n')
  } finally {
    store.close()
  }
  return 0
}

export function flakesCommand({ args, root, io }: Ctx): number {
  const only = args.opt('--suite')
  const json = args.flag('--json')
  const withLoad = args.flag('--load')
  args.done()
  const { config } = loadConfig(root)
  const store = new Store(root)
  try {
    const suites = only ? [only] : [...new Set(store.runs().map((r) => r.suite))].sort()
    if (!suites.length) throw new UsageError('no runs yet; use bbyu suite ingest or bbyu suite run first')
    const reports = suites.map((suite) => analyzeFlakes(store, suite, { clusterDistance: config.flake.cluster_distance, load: config.load }))
    for (const r of reports) recordFlakes(store, r)
    if (json) io.out(JSON.stringify((only ? reports[0] : reports), (k, v) => (k === 'load' && !withLoad ? undefined : v), 2) + '\n')
    else io.out(reports.map((r) => formatFlakes(r) + (withLoad && r.load ? '\n' + formatLoad(r.load) : '')).join('\n'))
  } finally {
    store.close()
  }
  return 0
}

export function initCommand({ args, root, io }: Ctx): number {
  const local = args.flag('--local')
  const force = args.flag('--force')
  args.done()
  const r = initProject(root, { local, force })
  const rel = path.relative(root, r.file)
  if (!r.written) {
    line(io, `${rel} already exists (use --force to overwrite)`)
    return 1
  }
  line(io, `wrote ${rel}`)
  for (const s of r.suites) line(io, `  suite ${s.name}: ${s.runner} in ${s.cwd}`)
  if (!r.suites.length) line(io, '  no test framework bbyu can start found; add your own test command (docs/COMMANDS.md, "Your own test command")')
  line(io, r.exclude ? `.bbyu/ excluded in ${path.relative(root, r.exclude)}` : 'not a git repository: add .bbyu/ to your ignore file')
  return 0
}

/** `installed` reports the files bbyu installed that still hold an old spelling (commands.ts). */
export function doctorCommand({ args, root, io }: Ctx, installed: (root: string) => Check[]): number {
  const profileName = args.opt('--profile')
  const probe = args.flag('--probe')
  const suite = args.opt('--suite')
  args.done()
  if (profileName !== undefined) return doctorProfile(io, root, profileName, suite, probe)
  if (probe || suite !== undefined) throw new UsageError('--probe and --suite go with --profile')
  const checks = [...doctor(root), ...installed(root)]
  for (const c of checks) line(io, `${!c.ok ? 'FAIL' : c.warn ? 'old ' : 'ok  '} ${c.name}: ${c.detail}`)
  const hint = reportHint(openGapCount(root))
  if (hint) line(io, hint)
  return checks.every((c) => c.ok) ? 0 : 1
}

export function statusCommand({ args, root, io }: Ctx): number {
  args.done()
  const { config, file } = loadConfig(root)
  const store = new Store(root)
  try {
    const suites = Object.keys(config.suites).length
    line(
      io,
      `bbyu: ${suites} suite${suites === 1 ? '' : 's'} · ${store.countTests()} tests · ${store.countRuns()} runs · ${store.countOpenFindings()} open findings · ${countOpenGaps(store)} open gaps` +
        (file ? '' : ' · no config (bbyu repo init)'),
    )
  } finally {
    store.close()
  }
  return 0
}

/** Open gaps in a store that exists; 0 where bbyu was never set up. */
function openGapCount(root: string): number {
  if (!existsSync(path.join(root, '.bbyu', 'bbyu.db'))) return 0
  const store = new Store(root)
  try {
    return countOpenGaps(store)
  } finally {
    store.close()
  }
}

/** `bbyu repo doctor --profile`: the resolved command, and with --probe the limits as the image sees them. */
function doctorProfile(io: Io, root: string, name: string, suite: string | undefined, probe: boolean): number {
  const { config } = loadConfig(root)
  if (suite !== undefined && !config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  const s = suite ?? Object.keys(config.suites)[0] ?? ''
  const p = cliProfile(name, config, root, s)
  line(io, describeProfile(p))
  for (const x of p.skipped) line(io, `  skipped: ${x.part}: ${x.reason}`)
  const sc = config.suites[s]
  const command = sc?.run ?? '<the suite command>'
  if (!p.container) return hostProfileLines(io, p, command, probe)
  const at = { root, tree: root, cwd: path.resolve(root, sc?.cwd ?? '.'), reportDir: path.join(root, '.bbyu', 'reports', s || 'suite', '<run>'), label: '<run>', env: {}, command }
  line(io, `  resolved: ${describeCreate(p.container, p.container.imageId ?? p.container.image, at)}`)
  if (p.beside) line(io, `  beside it, on the host: ${p.beside}`)
  if (!probe) return 0
  const r = probeContainer(p.container, root)
  for (const l of r.text.split('\n')) line(io, `  ${l}`)
  return r.ok ? 0 : 1
}

function hostProfileLines(io: Io, p: AppliedProfile, command: string, probe: boolean): number {
  line(io, `  resolved: ${p.wrapper ? p.wrapper.split('{cmd}').join(`/bin/sh -c ${JSON.stringify(command)}`) : command}${p.beside ? `  (beside it: ${p.beside})` : ''}`)
  if (probe) line(io, '  --probe starts the image of the container backend; this profile runs on the host')
  return 0
}

/** A profile by name, applied on this host in the suite's directory (its disk is the one an IO limit applies to). */
function cliProfile(name: string, config: ReturnType<typeof loadConfig>['config'], root: string, suite: string) {
  const sc = config.suites[suite]
  return resolveProfile(name, config, hostMachine((t) => whichOnPath(t)), path.resolve(root, sc?.cwd ?? '.'), root)
}