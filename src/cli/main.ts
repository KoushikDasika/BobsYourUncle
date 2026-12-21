import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import path from 'node:path'
import { ConfigError, loadConfig } from '../core/config.js'
import { findRoot } from '../engine/project.js'
import { commitTreeHash } from '../core/git.js'
import { initProject } from '../engine/init.js'
import { doctor } from '../report/doctor.js'
import { Store } from '../store/db.js'
import { Args, UsageError } from './args.js'
import { gapCommand, GapError, gapsCommand, GAPS_USAGE } from './gaps.js'
import { triageCommand, TRIAGE_USAGE } from './triage.js'
import { reportCommand, ReportError, reportHint, REPORT_USAGE } from './report.js'
import { noteCrash, takeGaps } from '../core/gaps.js'
import { countOpenGaps, recordGaps } from '../store/gaps.js'
import { readFileSync as readText } from 'node:fs'
import { REPORT_FORMATS, type ReportFormat } from '../core/model.js'
import { parseReports, ParseError } from '../ingest/index.js'
import { environmentLines, runSuite, RunError } from '../runners/run.js'
import { ContainerError, describeCreate, probeContainer } from '../runners/container.js'
import { checkStarts, loadLine } from '../runners/sampler.js'
import { describeProfile, hostMachine, ProfileError, resolveProfile, type AppliedProfile } from '../runners/profile.js'
import { whichOnPath } from '../probes/perturb.js'
import { readSamples, sampleCli, SAMPLE_USAGE, SamplesError } from './sample.js'
import { AbError, defaultBaseRef, formatExperiment, lastExperiment, runExperiment } from '../engine/ab.js'
import { parseAbArgs } from './abargs.js'
import { adviseCommand, ADVISE_USAGE } from './advise.js'
import { WorktreeError } from '../runners/worktree.js'
import { MUTATION_FORMATS, parseMuex, parseStryker, storeImported, type MutationFormat } from '../ingest/mutation.js'
import { formatMutate, mutateSuite } from '../mutate/report.js'
import { MutateError } from '../mutate/generate.js'
import { buildLedger, formatLedger, loadLedgerTests, runParallel } from '../engine/ledger.js'
import { analyzeFlakes, flakeSummary, formatFlakes, recordFlakes } from '../engine/flakes.js'
import { formatLoad } from '../engine/loadstats.js'
import { formatMatrix, formatValue } from '../engine/matrix.js'
import { latestMatrix, matrixSuite } from '../mutate/matrix.js'
import { LINT_COMMANDS, LINT_USAGE } from './lint.js'
import { flakeCommand, FLAKE_USAGE, probeCommand, PROBE_USAGE } from './probe.js'
import { replayCommand, REPLAY_USAGE } from './replay.js'
import { claimsCommand, CLAIMS_USAGE } from './claims.js'
import { selftestCommand, SELFTEST_USAGE } from './selftest.js'
import { SelftestError } from '../selftest/score.js'
import { ClaimsError } from '../claims/store.js'
import { ReplayError } from '../engine/replay.js'
import { ProbeError } from '../probes/common.js'
import { LintError } from '../engine/lint.js'
import { LintSourceError } from '../ingest/lint.js'
import { FindingError } from '../engine/baseline.js'
import { diffReport, DiffError, formatDiff } from '../engine/diff.js'
import { existsSync } from 'node:fs'
import { HARNESSES, runHook, type Harness } from './hook.js'
import { install, uninstall } from './install.js'
import { prime } from './prime.js'
import { serve } from '../mcp/server.js'

export const USAGE = `bbyu: test-suite evaluator (prove a suite got faster at the same quality)

Usage: bbyu <command> [options]

  init [--local] [--force]   write a starter config and exclude .bbyu/ from git
  doctor                     check Node, config, store and each suite's cwd
  doctor --profile P [--suite S] [--probe]
                             the command profile P resolves to; --probe starts the image under it
                             and prints the limits and core counts as the container sees them
  status                     one-line summary, with the open gap count
  ingest <report>... --suite S --format junit|playwright-json|playwright-list|shard-times [--variant V] [--commit SHA]
         [--samples FILE]    store one run and its results; several reports (one per shard) make one run;
                             --samples attaches the load \`bbyu sample\` recorded around it
  ingest <report> --suite S --format stryker|muex
                             import a mutation report: mutants, outcomes and killing tests
  run <suite> [--variant V] [--reps N] [--timeout S] [--profile P]
                             run a suite, record its conditions and ingest its report;
                             --profile runs it on reduced hardware (bbyu doctor lists them)
  ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--flake-reps N] [--seed N]
     [--speed-only] [--allow-code-diff] [--keep] [--timeout S] [--profile P] [--image I] [--json]
                             A/B experiment: speed-up with a 95% CI and the quality axes.
                             A defaults to the merge-base with the default branch, B to the
                             working tree. Exit 0 only for same-quality-faster.
                             Under the container backend both arms run in one image id;
                             --image pins it when the two trees would build different ones.
  ab --last [--suite S] [--json]
                             print the last finished experiment
  mutate [--suite S] [--since ref] [--cap N] [--json]
                             build or reuse the frozen mutant set and measure the working tree's kills
  mutate --matrix [--suite S] [--sample N] [--cap N] [--json]
                             kill matrix: every test on each sampled mutant, no early stop; per test
                             kills, unique kills per second, greedy order, budget curve, dead weight
  ledger [--suite S] [--top N] [--last N] [--value] [--json]
                             measured cost: concentration, slowest, layers, sizes, generated groups;
                             --value adds what each test is worth from the last kill matrix
  flakes [--suite S] [--load] [--json]
                             flake record from stored runs: tests that passed and failed on the same
                             code tree (or on a retry), flip rates with 95% intervals, seconds lost,
                             co-failure clusters, conditions, and the detection floor; --load adds
                             each flaky test's and cluster's association with the load sampled
                             during its runs (AUC, terciles, verdict) and the suite's rate by load
${ADVISE_USAGE}  diff [ref] [--json]        verdict on a change against ref (default: the merge base): seconds added,
                             new findings, weakened tests, and what new tests kill
  prime [--files a b ...]    start-of-task brief: suite cost, budgets, rules, top findings,
                             and the tests that already reach the named files
  hook <session-start|post-tool|prompt-submit|turn-end> --harness claude|codex|opencode|grok|hooray
                             read the harness's hook JSON on stdin, print its envelope; never blocks
  install <harness> [--shared] [--write]
                             wire bbyu into a harness (local by default: files go into .git/info/exclude);
                             --write lets the hooray install add \`bbyu check --new\` to hooray.json
  uninstall <harness>        take out what install wrote
  mcp                        MCP server over stdio (bbyu_prime, bbyu_status, bbyu_findings, bbyu_explain,
                             bbyu_ack, bbyu_ledger, bbyu_flakes, bbyu_diff, bbyu_ab_last, bbyu_advise)
${TRIAGE_USAGE}${GAPS_USAGE}${REPORT_USAGE}${SAMPLE_USAGE}${REPLAY_USAGE}${CLAIMS_USAGE}${PROBE_USAGE}${FLAKE_USAGE}${LINT_USAGE}${SELFTEST_USAGE}  help, --help               this text
  version, --version         print the version

Global options: --root <dir>
Exit codes: 0 ok, 1 a check or gate failed, 2 usage error.
`

export interface Io {
  out(s: string): void
  err(s: string): void
}

export interface Ctx {
  args: Args
  root: string
  io: Io
  stdin: () => Promise<string>
  /** The raw streams `bbyu mcp` serves on; process stdin and stdout by default. */
  streams?: { stdin: Readable; stdout: Writable }
}

type Command = (ctx: Ctx) => Promise<number> | number

const line = (io: Io, s: string) => io.out(s.endsWith('\n') ? s : s + '\n')

function version(): string {
  const pj = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  return pj.version
}

const COMMANDS: Record<string, Command> = {
  sample: ({ args, root, io }) => sampleCli(args, root, io),
  gaps: (ctx) => gapsCommand(ctx),
  triage: (ctx) => triageCommand(ctx),
  gap: (ctx) => gapCommand({ ...ctx, version: version() }),
  report: (ctx) => reportCommand({ ...ctx, version: version() }),
  ingest({ args, root, io }) {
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
    const { config } = loadConfig(root)
    const files = reports.map((r) => path.resolve(root, r))
    if (MUTATION_FORMATS.includes(format as MutationFormat)) {
      if (files.length > 1) throw new UsageError(`--format ${format} takes exactly one report file`)
      const file = files[0]!
      const cwd = path.resolve(root, config.suites[suite]?.cwd ?? '.')
      const text = readText(file, 'utf8')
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
  },

  async run({ args, root, io }) {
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
        const r = await runSuite(root, config, suite, store, { variant, timeoutSeconds, ...(profile ? { profile } : {}) })
        const cpu = r.cpuSeconds === null ? '' : `, cpu ${r.cpuSeconds.toFixed(1)} s`
        line(io, `run #${r.runId} ${suite}${variant ? `@${variant}` : ''}${profile ? ` on ${profile.name}` : ''} rep ${i}/${reps}: ${r.status}, ${r.results} results, ${r.wallSeconds.toFixed(2)} s wall${cpu}, load ${r.loadBefore.toFixed(2)}`)
        for (const l of environmentLines(r)) line(io, `  ${l}`)
        if (r.load) line(io, `  ${loadLine(r.load)}`)
        if (r.unreached) line(io, `  discarded: condition not reached: ${r.unreached}`)
        else if (r.reportError) line(io, `  report: ${r.reportError} (output in ${path.relative(root, r.reportDir)}/output.log)`)
        if (r.status !== 'passed') worst = 1
      }
    } finally {
      store.close()
    }
    return worst
  },

  async ab({ args, root, io }) {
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
  },

  advise: (ctx) => adviseCommand(ctx),

  probe: (ctx) => probeCommand(ctx),
  flake: (ctx) => flakeCommand(ctx),

  replay: (ctx) => replayCommand(ctx),
  selftest: (ctx) => selftestCommand(ctx),

  claims: (ctx) => claimsCommand(ctx),

  async mutate({ args, root, io }) {
    const only = args.opt('--suite')
    const since = args.opt('--since')
    const capOpt = args.opt('--cap')
    const matrix = args.flag('--matrix')
    const sampleOpt = args.opt('--sample')
    const json = args.flag('--json')
    args.done()
    if (sampleOpt !== undefined && !matrix) throw new UsageError('--sample goes with --matrix')
    if (matrix && since) throw new UsageError('--matrix samples the whole frozen set; it does not take --since')
    const sample = sampleOpt === undefined ? undefined : Number(sampleOpt)
    if (sample !== undefined && (!Number.isInteger(sample) || sample < 1)) throw new UsageError('--sample expects a whole number of at least 1')
    const { config } = loadConfig(root)
    const names = Object.keys(config.suites)
    const suite = only ?? (names.length === 1 ? names[0] : undefined)
    if (!suite) throw new UsageError(`mutate needs --suite (have: ${names.join(', ') || 'none'})`)
    if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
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
  },

  async diff({ args, root, io }) {
    const json = args.flag('--json')
    const [ref, ...extra] = args.positionals()
    if (extra.length) throw new UsageError('diff takes at most one ref')
    const { config } = loadConfig(root)
    const r = await diffReport(root, config, ref)
    io.out(json ? JSON.stringify(r, null, 2) + '\n' : formatDiff(r))
    return 0
  },

  async prime({ args, root, io }) {
    const withFiles = args.flag('--files')
    const files = args.positionals()
    if (files.length && !withFiles) throw new UsageError('name the files after --files')
    const { config } = loadConfig(root)
    io.out(await prime(root, config, { files }))
    return 0
  },

  async hook({ args, root, io, stdin }) {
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
  },

  install({ args, root, io }) {
    const shared = args.flag('--shared')
    const write = args.flag('--write')
    const [harness, ...extra] = args.positionals()
    if (!harness || extra.length || !HARNESSES.includes(harness as Harness)) throw new UsageError(`install takes one harness: ${HARNESSES.join(', ')}`)
    for (const l of install(root, harness as Harness, { shared, write }).lines) line(io, l)
    return 0
  },

  uninstall({ args, root, io }) {
    const [harness, ...extra] = args.positionals()
    if (!harness || extra.length || !HARNESSES.includes(harness as Harness)) throw new UsageError(`uninstall takes one harness: ${HARNESSES.join(', ')}`)
    for (const l of uninstall(root, harness as Harness).lines) line(io, l)
    return 0
  },

  async mcp({ args, root, streams }) {
    args.done()
    const run = async (argv: string[]) => {
      let out = ''
      let err = ''
      const code = await main(argv, { cwd: root, io: { out: (s) => (out += s), err: (s) => (err += s) }, stdin: async () => '' })
      return { code, out, err }
    }
    await serve(streams?.stdin ?? process.stdin, streams?.stdout ?? process.stdout, run, version())
    return 0
  },

  ledger({ args, root, io }) {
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
        if (!runs.length) throw new UsageError(`no runs for suite ${suite}; use bbyu ingest or bbyu run first`)
        const flakes = flakeSummary(analyzeFlakes(store, suite, { clusterDistance: config.flake.cluster_distance }))
        const ledger = { ...buildLedger(tests, { suite, runs, budgets: config.budgets, layers: config.suites[suite]?.layers ?? {}, top }), parallel: runParallel(store, runs.at(-1)!, config.suites[suite]?.workers ?? 1), flakes }
        return value ? { ...ledger, value: latestMatrix(store, suite) } : ledger
      })
      if (json) io.out(JSON.stringify(only ? reports[0] : reports, null, 2) + '\n')
      else io.out(reports.length ? reports.map((r) => formatLedger(r) + ('value' in r ? formatValue(r.value, r.slowest, top) : '')).join('\n') : 'no runs yet; use bbyu ingest or bbyu run\n')
    } finally {
      store.close()
    }
    return 0
  },

  flakes({ args, root, io }) {
    const only = args.opt('--suite')
    const json = args.flag('--json')
    const withLoad = args.flag('--load')
    args.done()
    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const suites = only ? [only] : [...new Set(store.runs().map((r) => r.suite))].sort()
      if (!suites.length) throw new UsageError('no runs yet; use bbyu ingest or bbyu run first')
      const reports = suites.map((suite) => analyzeFlakes(store, suite, { clusterDistance: config.flake.cluster_distance, load: config.load }))
      for (const r of reports) recordFlakes(store, r)
      if (json) io.out(JSON.stringify((only ? reports[0] : reports), (k, v) => (k === 'load' && !withLoad ? undefined : v), 2) + '\n')
      else io.out(reports.map((r) => formatFlakes(r) + (withLoad && r.load ? '\n' + formatLoad(r.load) : '')).join('\n'))
    } finally {
      store.close()
    }
    return 0
  },

  init({ args, root, io }) {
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
    if (!r.suites.length) line(io, '  no ExUnit, GdUnit4 or Playwright project found; add suites by hand')
    line(io, r.exclude ? `.bbyu/ excluded in ${path.relative(root, r.exclude)}` : 'not a git repository: add .bbyu/ to your ignore file')
    return 0
  },

  doctor({ args, root, io }) {
    const profileName = args.opt('--profile')
    const probe = args.flag('--probe')
    const suite = args.opt('--suite')
    args.done()
    if (profileName !== undefined) return doctorProfile(io, root, profileName, suite, probe)
    if (probe || suite !== undefined) throw new UsageError('--probe and --suite go with --profile')
    const checks = doctor(root)
    for (const c of checks) line(io, `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`)
    const hint = reportHint(openGapCount(root))
    if (hint) line(io, hint)
    return checks.every((c) => c.ok) ? 0 : 1
  },

  status({ args, root, io }) {
    args.done()
    const { config, file } = loadConfig(root)
    const store = new Store(root)
    try {
      const suites = Object.keys(config.suites).length
      line(
        io,
        `bbyu: ${suites} suite${suites === 1 ? '' : 's'} · ${store.countTests()} tests · ${store.countRuns()} runs · ${store.countOpenFindings()} open findings · ${countOpenGaps(store)} open gaps` +
          (file ? '' : ' · no config (bbyu init)'),
      )
    } finally {
      store.close()
    }
    return 0
  },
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

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** Errors that are the user's to fix: reported in one line with exit 1. */
/** A profile by name, applied on this host in the suite's directory (its disk is the one an IO limit applies to). */
/** `bbyu doctor --profile`: the resolved command, and with --probe the limits as the image sees them. */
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

function cliProfile(name: string, config: ReturnType<typeof loadConfig>['config'], root: string, suite: string) {
  const sc = config.suites[suite]
  return resolveProfile(name, config, hostMachine((t) => whichOnPath(t)), path.resolve(root, sc?.cwd ?? '.'), root)
}

const REPORTED = [GapError, ReportError, ParseError, RunError, ProfileError, ContainerError, AbError, WorktreeError, MutateError, LintError, LintSourceError, FindingError, DiffError, ProbeError, ReplayError, ClaimsError, SelftestError, SamplesError]

/** Run the CLI. Returns the exit code; never calls process.exit. */
export async function main(argv: readonly string[], opts: { cwd?: string; io?: Io; stdin?: () => Promise<string>; streams?: Ctx['streams'] } = {}): Promise<number> {
  const io: Io = opts.io ?? { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }
  const args = new Args(argv)
  const cmd = args.shift() ?? (argv.includes('--version') ? 'version' : 'help')
  if (cmd === 'version') {
    line(io, version())
    return 0
  }
  if (cmd === 'help' || argv.includes('--help') || argv.includes('-h')) {
    io.out(USAGE)
    return 0
  }
  const lintCmd = LINT_COMMANDS[cmd]
  const run: Command | undefined = COMMANDS[cmd] ?? (lintCmd ? (ctx: Ctx) => lintCmd({ ...ctx, version: version() }) : undefined)
  if (!run) {
    io.err(`bbyu: unknown command ${JSON.stringify(cmd)}\n\n${USAGE}`)
    return 2
  }
  // Gaps queued outside a command (a library call) are not this command's.
  takeGaps()
  let root: string | null = null
  try {
    const rootOpt = args.opt('--root')
    root = rootOpt ? path.resolve(opts.cwd ?? process.cwd(), rootOpt) : findRoot(opts.cwd ?? process.cwd())
    return await run({ args, root, io, stdin: opts.stdin ?? readStdin, ...(opts.streams ? { streams: opts.streams } : {}) })
  } catch (e) {
    return failed(e, cmd, io)
  } finally {
    flushGaps(root, SETS_UP.has(cmd))
  }
}

/** Commands that set bbyu up here, so their gaps make the `.bbyu` they go in. */
const SETS_UP = new Set(['init', 'triage'])

/** Write the gaps this command met to the store. Never fails the command, never prints. */
function flushGaps(root: string | null, create: boolean): void {
  const notes = takeGaps()
  // A directory bbyu was never set up in gets no .bbyu from a gap.
  if (!root || !notes.length || (!create && !existsSync(path.join(root, '.bbyu')))) return
  try {
    const store = new Store(root)
    try {
      recordGaps(store, notes, version())
    } finally {
      store.close()
    }
  } catch {
    /* a gap must never fail the command that met it */
  }
}

/** The exit for an error: usage 2, the user's to fix 1; anything else is a crash, recorded as a gap and thrown on. */
function failed(e: unknown, cmd: string, io: Io): number {
  if (e instanceof UsageError) {
    io.err(`bbyu ${cmd}: ${e.message}\n\n${USAGE}`)
    return 2
  }
  if (e instanceof Error && REPORTED.some((E) => e instanceof E)) {
    io.err(`bbyu ${cmd}: ${e.message}\n`)
    return 1
  }
  if (e instanceof ConfigError) {
    io.err(`bbyu: config error: ${e.message}\n`)
    return 1
  }
  noteCrash(e, cmd)
  throw e
}
