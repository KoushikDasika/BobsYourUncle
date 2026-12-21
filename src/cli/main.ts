import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import path from 'node:path'
import { ConfigError, loadConfig } from '../core/config.js'
import { findRoot } from '../engine/project.js'
import { initProject } from '../engine/init.js'
import { doctor } from '../report/doctor.js'
import { Store } from '../store/db.js'
import { Args, UsageError } from './args.js'
import { readFileSync as readText } from 'node:fs'
import { REPORT_FORMATS, type ReportFormat } from '../core/model.js'
import { parseReport, ParseError } from '../ingest/index.js'
import { runSuite, RunError } from '../runners/run.js'
import { AbError, defaultBaseRef, formatExperiment, lastExperiment, parseArm, runExperiment } from '../engine/ab.js'
import { WorktreeError } from '../runners/worktree.js'
import { MUTATION_FORMATS, parseMuex, parseStryker, storeImported, type MutationFormat } from '../ingest/mutation.js'
import { formatMutate, mutateSuite } from '../mutate/report.js'
import { MutateError } from '../mutate/generate.js'
import { buildLedger, formatLedger, loadLedgerTests, runParallel } from '../engine/ledger.js'
import { formatMatrix, formatValue } from '../engine/matrix.js'
import { latestMatrix, matrixSuite } from '../mutate/matrix.js'
import { LINT_COMMANDS, LINT_USAGE } from './lint.js'
import { probeCommand, PROBE_USAGE } from './probe.js'
import { replayCommand, REPLAY_USAGE } from './replay.js'
import { claimsCommand, CLAIMS_USAGE } from './claims.js'
import { selftestCommand, SELFTEST_USAGE } from './selftest.js'
import { SelftestError } from '../selftest/score.js'
import { ClaimsError } from '../claims/store.js'
import { ReplayError } from '../engine/replay.js'
import { ProbeError } from '../probes/common.js'
import { LintError } from '../engine/lint.js'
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
  status                     one-line summary
  ingest <report> --suite S --format junit|playwright-json|playwright-list|shard-times [--variant V]
                             store one run and its results
  ingest <report> --suite S --format stryker|muex
                             import a mutation report: mutants, outcomes and killing tests
  run <suite> [--variant V] [--reps N] [--timeout S]
                             run a suite, record its conditions and ingest its report
  ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--seed N]
     [--speed-only] [--allow-code-diff] [--keep] [--timeout S] [--json]
                             A/B experiment: speed-up with a 95% CI and the quality axes.
                             A defaults to the merge-base with the default branch, B to the
                             working tree. Exit 0 only for same-quality-faster.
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
  diff [ref] [--json]        verdict on a change against ref (default: the merge base): seconds added,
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
                             bbyu_ack, bbyu_ledger, bbyu_diff, bbyu_ab_last)
${REPLAY_USAGE}${CLAIMS_USAGE}${PROBE_USAGE}${LINT_USAGE}${SELFTEST_USAGE}  help, --help               this text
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
  ingest({ args, root, io }) {
    const suite = args.opt('--suite')
    const format = args.opt('--format')
    const variant = args.opt('--variant')
    const [report, ...extra] = args.positionals()
    if (!report || extra.length) throw new UsageError('ingest takes exactly one report file')
    if (!suite) throw new UsageError('ingest needs --suite')
    if (!format || ![...REPORT_FORMATS, ...MUTATION_FORMATS].includes(format as ReportFormat)) throw new UsageError(`--format must be one of: ${[...REPORT_FORMATS, ...MUTATION_FORMATS].join(', ')}`)
    const { config } = loadConfig(root)
    const file = path.resolve(root, report)
    if (MUTATION_FORMATS.includes(format as MutationFormat)) {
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
    const results = parseReport(readText(file, 'utf8'), format as ReportFormat, suite)
    const store = new Store(root)
    try {
      const now = Date.now()
      const id = store.recordRun({ suite, variant: variant ?? null, startedAt: now, finishedAt: now, status: 'ingested', source: path.relative(root, file), format: format as ReportFormat }, results)
      line(io, `run #${id}: ${results.length} results into suite ${suite} (${store.countTests(suite)} tests known)`)
    } finally {
      store.close()
    }
    return 0
  },

  async run({ args, root, io }) {
    const variant = args.opt('--variant')
    const reps = args.int('--reps', 1, 1)
    const timeout = args.opt('--timeout')
    const [suite, ...extra] = args.positionals()
    if (!suite || extra.length) throw new UsageError('run takes exactly one suite name')
    const timeoutSeconds = timeout === undefined ? undefined : Number(timeout)
    if (timeoutSeconds !== undefined && !(timeoutSeconds > 0)) throw new UsageError('--timeout expects seconds above 0')
    const { config } = loadConfig(root)
    const store = new Store(root)
    let worst = 0
    try {
      for (let i = 1; i <= reps; i++) {
        const r = await runSuite(root, config, suite, store, { variant, timeoutSeconds })
        const cpu = r.cpuSeconds === null ? '' : `, cpu ${r.cpuSeconds.toFixed(1)} s`
        line(io, `run #${r.runId} ${suite}${variant ? `@${variant}` : ''} rep ${i}/${reps}: ${r.status}, ${r.results} results, ${r.wallSeconds.toFixed(2)} s wall${cpu}, load ${r.loadBefore.toFixed(2)}`)
        if (r.reportError) line(io, `  report: ${r.reportError} (output in ${path.relative(root, r.reportDir)}/output.log)`)
        if (r.status !== 'passed') worst = 1
      }
    } finally {
      store.close()
    }
    return worst
  },

  async ab({ args, root, io }) {
    const suite = args.opt('--suite')
    const aSpec = args.opt('--a')
    const bSpec = args.opt('--b')
    const repsOpt = args.opt('--reps')
    const seedOpt = args.opt('--seed')
    const timeout = args.opt('--timeout')
    const speedOnly = args.flag('--speed-only')
    const allowCodeDiff = args.flag('--allow-code-diff')
    const keepWorktrees = args.flag('--keep')
    const json = args.flag('--json')
    const last = args.flag('--last')
    args.done()
    if (last) {
      const store = new Store(root)
      try {
        const record = lastExperiment(store, suite)
        if (!record) line(io, `no finished experiment${suite ? ` for suite ${suite}` : ''} yet; run bbyu ab`)
        else io.out(json ? JSON.stringify(record, null, 2) + '\n' : formatExperiment(record))
        return 0
      } finally {
        store.close()
      }
    }
    if (!suite) throw new UsageError('ab needs --suite')
    const whole = (name: string, v: string | undefined, min: number) => {
      if (v === undefined) return undefined
      const n = Number(v)
      if (!Number.isInteger(n) || n < min) throw new UsageError(`${name} expects a whole number of at least ${min}`)
      return n
    }
    const timeoutSeconds = timeout === undefined ? undefined : Number(timeout)
    if (timeoutSeconds !== undefined && !(timeoutSeconds > 0)) throw new UsageError('--timeout expects seconds above 0')
    const store = new Store(root)
    try {
      const record = await runExperiment(root, store, {
        suite,
        a: aSpec !== undefined ? parseArm('A', aSpec) : { label: 'A', ref: defaultBaseRef(root), variant: null },
        b: bSpec !== undefined ? parseArm('B', bSpec) : { label: 'B', ref: null, variant: null },
        reps: whole('--reps', repsOpt, 1),
        seed: whole('--seed', seedOpt, 0),
        speedOnly,
        allowCodeDiff,
        keepWorktrees,
        timeoutSeconds,
      })
      io.out(json ? JSON.stringify(record, null, 2) + '\n' : formatExperiment(record))
      return record.exitCode
    } finally {
      store.close()
    }
  },

  probe: (ctx) => probeCommand(ctx),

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

  prime({ args, root, io }) {
    const withFiles = args.flag('--files')
    const files = args.positionals()
    if (files.length && !withFiles) throw new UsageError('name the files after --files')
    const { config } = loadConfig(root)
    io.out(prime(root, config, { files }))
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
      const raw = event === 'guard' ? '' : await stdin().catch(() => '')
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
        const ledger = { ...buildLedger(tests, { suite, runs, budgets: config.budgets, layers: config.suites[suite]?.layers ?? {}, top }), parallel: runParallel(store, runs.at(-1)!, config.suites[suite]?.workers ?? 1) }
        return value ? { ...ledger, value: latestMatrix(store, suite) } : ledger
      })
      if (json) io.out(JSON.stringify(only ? reports[0] : reports, null, 2) + '\n')
      else io.out(reports.length ? reports.map((r) => formatLedger(r) + ('value' in r ? formatValue(r.value, r.slowest, top) : '')).join('\n') : 'no runs yet; use bbyu ingest or bbyu run\n')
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
    args.done()
    const checks = doctor(root)
    for (const c of checks) line(io, `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`)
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
        `bbyu: ${suites} suite${suites === 1 ? '' : 's'} · ${store.countTests()} tests · ${store.countRuns()} runs · ${store.countOpenFindings()} open findings` +
          (file ? '' : ' · no config (bbyu init)'),
      )
    } finally {
      store.close()
    }
    return 0
  },
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** Errors that are the user's to fix: reported in one line with exit 1. */
const REPORTED = [ParseError, RunError, AbError, WorktreeError, MutateError, LintError, FindingError, DiffError, ProbeError, ReplayError, ClaimsError, SelftestError]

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
  try {
    const rootOpt = args.opt('--root')
    const root = rootOpt ? path.resolve(opts.cwd ?? process.cwd(), rootOpt) : findRoot(opts.cwd ?? process.cwd())
    return await run({ args, root, io, stdin: opts.stdin ?? readStdin, ...(opts.streams ? { streams: opts.streams } : {}) })
  } catch (e) {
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
    throw e
  }
}
