/**
 * Every bbyu command, declared once (PLAN 15). Dispatch, every help text, the
 * "did you mean" hint, the old spellings and README's command table are all
 * generated from TABLE; no other module declares a command.
 */
import { GAP_KINDS } from '../core/gaps.js'
import { abCommand, diffCommand, doctorCommand, flakesCommand, historyCommand, hookCommand, ingestCommand, initCommand, installCommand, ledgerCommand, mcpCommand, mutateCommand, primeCommand, runCommand, statusCommand, uninstallCommand } from './handlers.js'
import { ackCommand, baselineCommand, checkCommand, explainCommand, findingsCommand, lintCommand, scanCommand } from './lint.js'
import { gapAddCommand, gapDismissCommand, gapsCommand } from './gaps.js'
import { triageCommand } from './triage.js'
import { reportCommand } from './report.js'
import { sampleCli } from './sample.js'
import { adviseCommand } from './advise.js'
import { flakeCommand, PROBE_KINDS, probeCommand } from './probe.js'
import { replayCommand } from './replay.js'
import { claimsCommand } from './claims.js'
import { selftestCommand } from './selftest.js'
import { installedChecks } from './install.js'
import type { Handler } from './ctx.js'

/** The nine groups, each with the question it answers. */
export const GROUPS = [
  { name: 'repo', question: 'What is here, and is bbyu set up?' },
  { name: 'change', question: 'Is this change good?' },
  { name: 'suite', question: 'What does the suite cost, and what next?' },
  { name: 'quality', question: 'What do the tests catch?' },
  { name: 'flake', question: 'Which tests flip, and why?' },
  { name: 'probe', question: 'What does the suite depend on?' },
  { name: 'finding', question: 'What is wrong in the test code?' },
  { name: 'gap', question: 'Where does bbyu fall short here?' },
  { name: 'harness', question: 'How do agents reach bbyu?' },
] as const

export type Group = (typeof GROUPS)[number]['name']

/** One way to call a command: the arguments after its name, and what it does (lines joined by \n). */
export type Form = readonly [synopsis: string, text: string]

export interface Command {
  group: Group
  name: string
  /** Spellings from before the groups (one word each); they keep working until 1.0 at the earliest. */
  old: readonly string[]
  /** Typed every day: `bbyu <name>` stays for good and prints no note. */
  shortcut: boolean
  /** A harness reads its streams: an old spelling prints no note either. */
  quiet: boolean
  /** It sets bbyu up here, so a gap it meets makes the `.bbyu` it goes in. */
  setsUp: boolean
  summary: string
  usage: readonly Form[]
  run: Handler
}

interface More {
  old?: string
  shortcut?: true
  quiet?: true
  setsUp?: true
}

const c = (group: Group, name: string, summary: string, usage: readonly Form[], run: Handler, more: More = {}): Command => ({
  group,
  name,
  old: more.old ? [more.old] : [],
  shortcut: !!more.shortcut,
  quiet: !!more.quiet,
  setsUp: !!more.setsUp,
  summary,
  usage,
  run,
})

/** The runtime probes: a summary and a form each (docs/PROBES.md). Their findings are measured. */
const PROBE_TEXT: Record<(typeof PROBE_KINDS)[number], [summary: string, form: Form]> = {
  hermetic: ['the tests that need the network or disk outside the suite', ['[--suite S] [--json]', 'run the suite with no network and no disk outside it (bwrap): the tests\nthat need either. Findings are measured (docs/PROBES.md)']],
  order: ['shuffled order: order-dependent tests with victim and polluter', ['[--suite S] [--seeds K] [--json]', 'shuffled order, K seeds: each order-dependent test with its victim and polluter']],
  pollution: ['the state each test leaves behind', ['[--suite S] [--json]', 'the state each test leaves behind for the next']],
  display: ['which suites pass headless', ['[--suite S] [--alone] [--json]', 'which suites pass headless; --alone runs each file alone headless.\nResumes from earlier runs of the same clean commit']],
  memo: ['results the cases recompute', ['[--suite S] [--json]', 'results the cases recompute (probe.memo)']],
}

export const TABLE: readonly Command[] = [
  // repo
  c('repo', 'triage', 'first contact: what bbyu finds here, what it can do, what to run next', [['[--run] [--selftest] [--json] [--out <file>]', 'first contact: what bbyu finds here, what it can do, where the time\nand risk probably are, what to run next, and what it could not do.\nNeeds no config, starts no test without --run, writes only .bbyu/']], (x) => triageCommand(x), { shortcut: true, setsUp: true }),
  c('repo', 'init', 'write a starter config and exclude .bbyu/ from git', [['[--local] [--force]', 'write a starter config and exclude .bbyu/ from git']], initCommand, { old: 'init', setsUp: true }),
  c(
    'repo',
    'doctor',
    "check Node, config, store, each suite's cwd and the installed files",
    [
      ['', "check Node, config, store and each suite's cwd, and name each installed file\nthat still holds an old spelling, with the command that rewrites it"],
      ['--profile P [--suite S] [--probe]', 'the command profile P resolves to; --probe starts the image under it\nand prints the limits and core counts as the container sees them'],
    ],
    (x) => doctorCommand(x, (root) => installedChecks(root, staleSpellings, currentSpelling)),
    { old: 'doctor' },
  ),
  c('repo', 'status', 'one-line summary, with the open gap count', [['', 'one-line summary, with the open gap count']], statusCommand, { old: 'status' }),
  // change
  c(
    'change',
    'check',
    'exit 1 on high or medium findings a branch adds: the command for a gate',
    [['[--base <ref> [--weakened]] [--new] [--json]', 'the gate. --base <ref>: exit 1 on high or medium findings the branch added or\nmade worse since its merge base with the ref; needs no store, so it works in a\nfresh clone, a worktree and CI; exit 2 when it cannot compare. --weakened makes\nweakened tests fail it too. --new: new since the stored baseline (the default\nbranch where there is none). Neither: every open finding']],
    checkCommand,
    { shortcut: true },
  ),
  c('change', 'diff', 'verdict on a change: seconds added, new findings, weakened tests', [['[ref] [--json]', 'verdict on a change against ref (default: the merge base): seconds added,\nnew findings, weakened tests, and what new tests kill']], diffCommand, { old: 'diff' }),
  c(
    'change',
    'ab',
    'A/B experiment: speed-up with a 95% CI and the quality axes',
    [
      [
        '--suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--flake-reps N] [--seed N]\n     [--speed-only] [--allow-code-diff] [--keep] [--timeout S] [--profile P] [--image I] [--json]',
        'A/B experiment: speed-up with a 95% CI and the quality axes.\nA defaults to the merge-base with the default branch, B to the\nworking tree. Exit 0 only for same-quality-faster.\nUnder the container backend both arms run in one image id;\n--image pins it when the two trees would build different ones.',
      ],
      ['--last [--suite S] [--json]', 'print the last finished experiment'],
    ],
    abCommand,
    { shortcut: true },
  ),
  // suite
  c('suite', 'run', 'run a suite, record its conditions and ingest its report', [['<suite> [--variant V] [--reps N] [--timeout S] [--profile P]', 'run a suite, record its conditions and ingest its report;\n--profile runs it on reduced hardware (bbyu repo doctor lists them)']], runCommand, { old: 'run' }),
  c(
    'suite',
    'ingest',
    'store a report as a run, or import a mutation report',
    [
      [
        '<report>... --suite S --format junit|playwright-json|playwright-list|shard-times [--variant V] [--commit SHA] [--samples FILE]',
        'store one run and its results; several reports (one per shard) make one run;\n--samples attaches the load `bbyu suite sample` recorded around it',
      ],
      ['<report> --suite S --format stryker|muex', 'import a mutation report: mutants, outcomes and killing tests'],
    ],
    ingestCommand,
    { old: 'ingest' },
  ),
  c(
    'suite',
    'sample',
    "sample the host's load around any command, for CI",
    [['--out <file> [--every MS] -- <command> [args...]', "run a command and sample the host's load around it (CPU, pressure, memory,\nGPU; own and foreign) into <file>; exits with the command's code.\n`bbyu suite ingest <report> --samples <file>` attaches it to the ingested run"]],
    ({ args, root, io }) => sampleCli(args, root, io),
    { old: 'sample' },
  ),
  c(
    'suite',
    'ledger',
    'measured cost: concentration, slowest tests and files, layers',
    [['[--suite S] [--top N] [--last N] [--value] [--json]', 'measured cost: concentration, slowest, layers, sizes, generated groups;\n--value adds what each test is worth from the last kill matrix']],
    ledgerCommand,
    { old: 'ledger' },
  ),
  c(
    'suite',
    'history',
    'suite time over time and the cuts bbyu ab proved',
    [['[--suite S] [--all] [--runs-per-day N] [--import] [--json]', "this repository's whole-suite runs over time, the time saved by week against\nthe first week, and the cuts bbyu ab proved, from the history bbyu keeps in\nyour data directory, outside every repository. --all shows every repository's;\n--runs-per-day says what the saving is at your CI's rate; --import brings in\nwhat this repository's .bbyu store already holds"]],
    historyCommand,
  ),
  c(
    'suite',
    'advise',
    'hot spots mapped to strategies, slowest stake first',
    [['[--suite S] [--top N] [--last N] [--json]', 'hot spots mapped to strategies (PLAN 13), slowest stake first, each with\nthe native construct to use and the bbyu ab command that would prove it']],
    (x) => adviseCommand(x),
    { old: 'advise' },
  ),
  // quality
  c(
    'quality',
    'mutate',
    'the frozen mutant set and its kills; --matrix for the kill matrix',
    [
      ['[--suite S] [--since ref] [--cap N] [--json]', "build or reuse the frozen mutant set and measure the working tree's kills"],
      ['--matrix [--suite S] [--sample N] [--cap N] [--json]', 'kill matrix: every test on each sampled mutant, no early stop; per test\nkills, unique kills per second, greedy order, budget curve, dead weight'],
    ],
    mutateCommand,
    { old: 'mutate' },
  ),
  c(
    'quality',
    'replay',
    'past fixes reverted: does the suite catch each bug again?',
    [
      ['add <fix-commit> [--suite S] [--paths p ...]', 'record a past fix: the reverse patch of its non-test part'],
      ['list [--suite S] [--json]', 'the recorded cases and their last outcome'],
      ['suggest [--limit N] [--json]', 'candidate fix commits for a person to confirm; records nothing'],
      ['run [--suite S] [--timeout S] [--json]', 'revert each fix in a scratch worktree and run the tests it maps to:\ncaught, missed or stale; exit 1 when a case is missed'],
    ],
    (x) => replayCommand(x),
    { old: 'replay' },
  ),
  c(
    'quality',
    'claims',
    'semantic nominations the agent writes and bbyu convicts',
    [
      [
        'pending|set|pairs|judge|convict|weak-oracle|nominations [--suite S] [--json]',
        'semantic nominations (needs `inference: on`): the agent writes one claim per\ntest (pending, set --data JSON), judges similar pairs (pairs [--cross-layer]\n[--threshold T], judge --data JSON) and proposes bugs a test should catch\n(weak-oracle --data JSON). convict [--id N ...] runs the experiment; only a\nconfirmed nomination becomes a finding a gate sees',
      ],
    ],
    (x) => claimsCommand(x),
    { old: 'claims' },
  ),
  // flake
  c(
    'flake',
    'list',
    'the flake record: flip rates, seconds lost, clusters, conditions',
    [
      [
        '[--suite S] [--load] [--json]',
        "flake record from stored runs: tests that passed and failed on the same\ncode tree (or on a retry), flip rates with 95% intervals, seconds lost,\nco-failure clusters, conditions, and the detection floor; --load adds\neach flaky test's and cluster's association with the load sampled\nduring its runs (AUC, terciles, verdict) and the suite's rate by load",
      ],
    ],
    flakesCommand,
    { old: 'flakes' },
  ),
  c(
    'flake',
    'hunt',
    'rerun flaky tests under the conditions that provoke each cause class',
    [['[--suite S] [--tests <file[:name]>...] [--changed] [--budget SECONDS] [--reps N] [--json]', 'run flaky tests under the conditions that provoke each cause class\n(twice, order, CPU, parallel copies, zone and clock, seed, sandbox);\nname the class and keep a repro. Targets default to open flaky findings']],
    (x) => flakeCommand(x, 'hunt'),
  ),
  c('flake', 'repro', "rerun a hunt's repro condition and print its shell command", [['<id> [--reps N] [--json]', "rerun a hunt's repro condition and print its shell command"]], (x) => flakeCommand(x, 'repro')),
  c(
    'flake',
    'verify',
    'after a fix: rerun the repro until it rules out the recorded fail rate',
    [['<id> [--json]', 'rerun the repro on the working tree until it rules out the recorded\nfail rate (twice for an always-failing repro; flake.verify_max at most);\nrefuses a change that only hides the flake (retry, timeout, sleep, skip,\nloosened assertion, serial module). Closes the finding on success']],
    (x) => flakeCommand(x, 'verify'),
  ),
  c(
    'flake',
    'nominate',
    'nominate a cause class for a flake no hunt classed',
    [['<id> --class C --model M [--critique TEXT] [--json]', "(needs `inference: on`) nominate a cause class for a flake no hunt classed;\nbbyu runs that class's perturbations and shows the class only when they\nreproduce the failure. Exit 1 when they do not: the nomination stays hidden"]],
    (x) => flakeCommand(x, 'nominate'),
  ),
  // probe
  c(
    'probe',
    'hardware',
    'the whole suite under each hardware profile, most hardware first',
    [['[--suite S] [--profiles a,b,c] [--reps N] [--json]', 'run the whole suite under each hardware profile, most hardware first\n(N runs each, default 2); per test the fail rate per profile, and the\nweakest profile it survived. A failure at or above ci_profile is a\nflaky finding; below it, headroom. Stops descending past flake.sweep_stop']],
    (x) => probeCommand(x, 'hardware'),
  ),
  ...PROBE_KINDS.map((kind) => c('probe', kind, PROBE_TEXT[kind][0], [PROBE_TEXT[kind][1]], (x) => probeCommand(x, kind))),
  // finding
  c(
    'finding',
    'lint',
    'static rules on test files; no store, no prior run',
    [
      [
        '[paths] [--changed] [--stdin --stdin-filename F] [--format text|json|sarif|github]\n     [--with-native] [--lint-report <tool>=<file> ...]',
        "static rules on test files; no store, no prior run. Exit 1 on an error.\n--with-native adds Credo, ESLint or Biome diagnostics under bbyu rule ids: it\nruns the configured lint_sources, or --lint-report reads a report; a mapped\nnative rule replaces bbyu's own where the tool covered the file",
      ],
      ['--print-docs', 'print docs/RULES.md'],
    ],
    lintCommand,
    { shortcut: true },
  ),
  c('finding', 'scan', 'lint with every configured lint source and record findings', [['[--lint-report <tool>=<file> ...]', 'lint (with every configured lint source) and record findings']], scanCommand, { old: 'scan' }),
  c(
    'finding',
    'list',
    'open findings (scans first); --new for new or worse since the baseline',
    [['[--new] [--unconfirmed] [--json]', 'open findings (scans first); --new: new or worse since the baseline;\n--unconfirmed adds nominations no experiment confirmed, at low severity']],
    findingsCommand,
    { old: 'findings' },
  ),
  c('finding', 'explain', 'a finding, its rule, its idiom and each place it occurs', [['<id>', 'a finding, its rule, its idiom and each place it occurs']], explainCommand, { old: 'explain' }),
  c(
    'finding',
    'ack',
    'hide a finding until it gets worse',
    [['<id> [--false-positive] <reason>', 'hide a finding until it gets worse; --false-positive also records\nit as a rule-false-positive gap (bbyu gap list)']],
    ackCommand,
    { old: 'ack' },
  ),
  c('finding', 'baseline', 'record every open finding as known', [['', 'record every open finding as known']], baselineCommand, { old: 'baseline' }),
  // gap
  c('gap', 'list', 'what bbyu could not handle here, by kind', [['[--all] [--json]', 'what bbyu could not handle here, by kind, with counts and dates;\n--all adds dismissed ones. Fingerprints hold nothing from the project']], gapsCommand, { old: 'gaps' }),
  c('gap', 'add', 'record a gap by hand', [['<kind> [--rule R] [--lang L] <text>', `record one by hand: ${GAP_KINDS.join(', ')}`]], (x) => gapAddCommand(x)),
  c('gap', 'dismiss', 'close a gap for this repository', [['<fingerprint> <reason>', 'close a gap for this repository']], (x) => gapDismissCommand(x)),
  c(
    'gap',
    'report',
    'a gap as a redacted GitHub issue; sends nothing unless you send it',
    [
      [
        '[<fingerprint>...] [--all] [--print | --open | --send] [--yes] [--include-snippet <finding id>...] [--note <text>] [--json]',
        'a gap as a redacted GitHub issue. --print (the default) prints the\ntitle, body and a pre-filled link, and sends nothing; --open opens the\nlink; --send files it with gh. Both ask first (--yes without a terminal).\n--include-snippet adds the lines a finding flagged (at most 30)',
      ],
    ],
    (x) => reportCommand(x),
    { old: 'report' },
  ),
  c(
    'gap',
    'selftest',
    "bbyu's own precision and recall on a repository's tests",
    [
      ['--target <repo> [--rules a,b] [--max-files N] [--json]', "plant one smell at a time in a temp copy of the repo's tests: precision\nand recall per static rule; the target is only read"],
      ['judge [--labels <file>] [--json]', 'stored nominations against hand labels (eval/labels/pairs.jsonl):\ntrue-positive and true-negative rates per rule, model and prompt'],
    ],
    (x) => selftestCommand(x),
    { old: 'selftest' },
  ),
  // harness
  c(
    'harness',
    'prime',
    'start-of-task brief: suite cost, budgets, rules, top findings',
    [['[--files a b ...]', 'start-of-task brief: suite cost, budgets, rules, top findings,\nand the tests that already reach the named files']],
    primeCommand,
    { old: 'prime' },
  ),
  c(
    'harness',
    'hook',
    "read a harness's hook JSON on stdin and print its envelope",
    [['<session-start|post-tool|prompt-submit|turn-end> --harness claude|codex|opencode|grok|hooray', "read the harness's hook JSON on stdin, print its envelope; never blocks"]],
    hookCommand,
    { old: 'hook', quiet: true },
  ),
  c(
    'harness',
    'install',
    'wire bbyu into a harness',
    [['<harness> [--shared] [--write]', 'wire bbyu into a harness (local by default: files go into .git/info/exclude);\n--write lets the hooray install add the gate line (`bbyu check --base <ref>`) to hooray.json and\nrewrite its old spellings']],
    (x) => installCommand(x, currentSpelling),
    { old: 'install' },
  ),
  c('harness', 'uninstall', 'take out what install wrote', [['<harness>', 'take out what install wrote']], uninstallCommand, { old: 'uninstall' }),
  c(
    'harness',
    'mcp',
    'MCP server over stdio',
    [['', 'MCP server over stdio (bbyu_prime, bbyu_status, bbyu_findings, bbyu_explain,\nbbyu_ack, bbyu_ledger, bbyu_flakes, bbyu_diff, bbyu_ab_last, bbyu_advise, …)']],
    mcpCommand,
    { old: 'mcp', quiet: true },
  ),
]

// ---------------------------------------------------------------- spellings

const GROUP_NAMES: ReadonlySet<string> = new Set(GROUPS.map((g) => g.name))
const SHORTCUTS = new Map(TABLE.filter((x) => x.shortcut).map((x) => [x.name, x]))
const OLD = new Map(TABLE.flatMap((x) => x.old.map((o) => [o, x] as const)))

/** The current spelling: `bbyu <group> <name>`. */
export const spelling = (x: Command): string => `bbyu ${x.group} ${x.name}`

export const inGroup = (g: string): Command[] => TABLE.filter((x) => x.group === g)

/** Is `bbyu <words>` how bbyu spells a command today (a group, a command in it, or a shortcut)? */
export function isCurrent(words: readonly string[]): boolean {
  const [a, b] = words
  if (a === undefined) return false
  if (GROUP_NAMES.has(a)) return b === undefined || inGroup(a).some((x) => x.name === b)
  return SHORTCUTS.has(a)
}

/** The old spelling of a command, when `word` is one. */
export const oldSpelling = (word: string): Command | undefined => (GROUP_NAMES.has(word) || SHORTCUTS.has(word) ? undefined : OLD.get(word))

/** `bbyu` (or `bbyu.js`) and the word after it, in a command line or prose. */
const BBYU_WORD = /\bbbyu(\.js)?(['"]?[ \t]+)([a-z][a-z-]*)\b/g

/** Every old spelling `bbyu <word>` in `text`, once each, with its current spelling. */
export function staleSpellings(text: string): { old: string; now: string }[] {
  const out = new Map<string, string>()
  for (const m of text.matchAll(BBYU_WORD)) {
    const x = oldSpelling(m[3]!)
    if (x) out.set(`bbyu ${m[3]}`, spelling(x))
  }
  return [...out].map(([old, now]) => ({ old, now }))
}

/** `text` with each old spelling rewritten to the current one; everything else as it was. */
export function currentSpelling(text: string): string {
  return text.replace(BBYU_WORD, (all, js: string | undefined, gap: string, word: string) => {
    const x = oldSpelling(word)
    return x ? `bbyu${js ?? ''}${gap}${x.group} ${x.name}` : all
  })
}

// ---------------------------------------------------------------- dispatch

export type Resolved =
  | { kind: 'command'; command: Command; via: 'current' | 'shortcut' | 'old'; typed: string; argv: string[] }
  | { kind: 'group'; group: Group; argv: string[] }
  | { kind: 'unknown'; typed: string; nearest: string }
  | { kind: 'none' }

/** Where the arguments of bbyu end and a command line to run (after `--`) begins. */
export const ownArgs = (argv: readonly string[]): readonly string[] => (argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv)

/** The command an argv names, and the argv without the command words. */
export function resolve(argv: readonly string[]): Resolved {
  const own = ownArgs(argv)
  // The first word that is not an option, as Args.shift reads it.
  const i = own.findIndex((a) => !a.startsWith('--'))
  if (i < 0) return { kind: 'none' }
  const word = own[i]!
  const drop = (...at: number[]) => argv.filter((_, k) => !at.includes(k))
  if (GROUP_NAMES.has(word)) return resolveGroup(word as Group, own, i, drop)
  const shortcut = SHORTCUTS.get(word)
  if (shortcut) return { kind: 'command', command: shortcut, via: 'shortcut', typed: word, argv: drop(i) }
  const old = OLD.get(word)
  if (old) return { kind: 'command', command: old, via: 'old', typed: word, argv: drop(i) }
  const next = own[i + 1]
  return unknown(next !== undefined && !next.startsWith('-') ? [word, next] : [word])
}

function resolveGroup(group: Group, own: readonly string[], i: number, drop: (...at: number[]) => string[]): Resolved {
  const subs = inGroup(group)
  const next = own[i + 1]
  const found = (command: Command, at: number[]): Resolved => ({ kind: 'command', command, via: 'current', typed: `${group}${at.length > 1 ? ` ${command.name}` : ''}`, argv: drop(...at) })
  if (next !== undefined && !next.startsWith('-')) {
    const sub = subs.find((x) => x.name === next)
    return sub ? found(sub, [i, i + 1]) : unknown([group, next])
  }
  // Options before the subcommand read as they always have: `bbyu gap --rule R add …`.
  const j = own.findIndex((a, k) => k > i && subs.some((x) => x.name === a))
  if (j >= 0) return found(subs.find((x) => x.name === own[j])!, [i, j])
  const list = subs.find((x) => x.name === 'list')
  if (list) return found(list, [i])
  return { kind: 'group', group, argv: drop(i) }
}

function unknown(words: string[]): Resolved {
  return { kind: 'unknown', typed: words.join(' '), nearest: nearest(words) }
}

/** Optimal string alignment distance: edits, with a swap of two neighbours as one. */
export function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1)
    }
  return d[a.length]![b.length]!
}

/** The current spelling nearest to what was typed: two words against `group command`, the first against groups, shortcuts and old spellings. */
export function nearest(words: readonly string[]): string {
  const two = words.length > 1 ? TABLE.map((x) => ({ d: distance(words.slice(0, 2).join(' '), `${x.group} ${x.name}`), to: spelling(x) })) : []
  // A group spelled right with a command it lacks: the nearest command in that group.
  if (two.length && GROUP_NAMES.has(words[0]!)) return two.filter((x) => x.to.startsWith(`bbyu ${words[0]} `)).reduce((best, x) => (x.d < best.d ? x : best)).to
  const one = [
    ...GROUPS.map((g) => ({ word: g.name, to: `bbyu ${g.name}` })),
    ...[...SHORTCUTS.keys()].map((s) => ({ word: s, to: `bbyu ${s}` })),
    ...[...OLD].map(([o, x]) => ({ word: o, to: spelling(x) })),
  ].map((w) => ({ d: distance(words[0]!, w.word), to: w.to }))
  // Two words win a tie: `flaek list` is `flake list`, not the flake group.
  return [...two, ...one].reduce((best, x) => (x.d < best.d ? x : best)).to
}

// ---------------------------------------------------------------- help

const HEAD = 'bbyu: test-suite evaluator (prove a suite got faster at the same quality)'
const FOOT = ['Global options: --root <dir>; --quiet shows no progress, --verbose shows the tests\' output too. Exit codes: 0 ok, 1 a check or gate failed, 2 usage error.']
const indent = (text: string, pad: string) => text.split('\n').map((l) => pad + l)

/** One command's usage: each form, then what it does. */
export function commandUsage(x: Command): string {
  const L: string[] = []
  for (const [synopsis, text] of x.usage) L.push(`  ${spelling(x)}${synopsis ? ' ' + synopsis : ''}`, ...indent(text, '      '))
  if (x.shortcut) L.push(`      shortcut: bbyu ${x.name}`)
  return L.join('\n') + '\n'
}

/** `bbyu` and `bbyu help`: the shortcuts and the nine groups, a line each. */
export function mainHelp(): string {
  const shortcuts = [...SHORTCUTS.values()].map((x) => `  bbyu ${x.name.padEnd(7)} ${x.summary}`)
  const groups = GROUPS.map((g) => `  ${g.name.padEnd(8)} ${g.question.padEnd(41)} ${inGroup(g.name).map((x) => x.name).join(', ')}`)
  return [HEAD, '', 'Usage: bbyu <group> <command> [options], or a shortcut', '', 'Shortcuts:', ...shortcuts, '', 'Groups:', ...groups, '', 'bbyu help <group> shows its commands; bbyu help --all shows every command.', ...FOOT].join('\n') + '\n'
}

/** `bbyu help <group>`: its commands with their usage, and the old spellings that reach them. */
export function groupHelp(g: Group): string {
  const question = GROUPS.find((x) => x.name === g)!.question
  const cmds = inGroup(g)
  const old = cmds.flatMap((x) => x.old.map((o) => `bbyu ${o} is ${spelling(x)}`))
  return [`bbyu ${g}: ${question}`, '', ...cmds.map((x) => commandUsage(x).trimEnd()), ...(old.length ? ['', `Old spellings (they work until 1.0): ${old.join('; ')}`] : [])].join('\n') + '\n'
}

/** `bbyu help --all`: every command in the table. */
export function allHelp(): string {
  return [HEAD, '', 'Usage: bbyu <group> <command> [options], or a shortcut (bbyu triage, check, ab, lint)', '', ...GROUPS.map((g) => groupHelp(g.name)), '  bbyu help [<group> | --all]   this text, or one group', '  bbyu version                  print the version', '', ...FOOT].join('\n') + '\n'
}

/** A Markdown table cell: one line, its pipes escaped. */
const cell = (s: string) => s.replace(/\s+/g, ' ').replace(/\|/g, '\\|')

/** README's overview: the groups, their subcommands and the shortcuts. */
export function groupsMarkdown(): string {
  const L = ['| Group | Subcommands | Answers |', '|---|---|---|']
  for (const g of GROUPS) L.push(`| **${g.name}** | ${inGroup(g.name).map((x) => x.name).join(', ')} | ${g.question} |`)
  L.push('', `Shortcuts: ${TABLE.filter((x) => x.shortcut).map((x) => `\`bbyu ${x.name}\``).join(', ')}.`)
  return L.join('\n') + '\n'
}

/** README's command table: every command with its usage (`bbyu help --markdown`). */
export function commandsMarkdown(): string {
  const L = ['| Command | What it does |', '|---|---|']
  for (const g of GROUPS) {
    L.push(`| **${g.name}** | ${g.question} |`)
    for (const x of inGroup(g.name)) L.push(`| \`${cell(`${spelling(x)} ${x.usage[0]![0]}`.trim())}\`${x.shortcut ? ` (shortcut \`bbyu ${x.name}\`)` : ''} | ${cell(x.summary)} |`)
  }
  return L.join('\n') + '\n'
}
