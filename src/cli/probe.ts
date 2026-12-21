/** `bbyu probe hermetic|order|pollution|display|memo --suite S` (PLAN 6.2, and 6.3 for memo). */
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { formatDisplay, probeDisplay } from '../probes/display.js'
import { formatHermetic, probeHermetic } from '../probes/hermetic.js'
import { formatMemo, probeMemo } from '../probes/memo.js'
import { formatOrder, probeOrder } from '../probes/order.js'
import { formatPollution, probePollution } from '../probes/pollution.js'
import { formatHunt, formatRepro, huntFlakes, reproFlake } from '../probes/flake.js'
import { formatNominate, nominateFlake } from '../probes/nominate.js'
import { formatVerify, verifyFlake } from '../probes/verify.js'
import { formatSweep, sweepHardware } from '../probes/sweep.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

export const PROBE_KINDS = ['hermetic', 'order', 'pollution', 'display', 'memo'] as const

type Probe = (root: string, store: Store, config: BbyuConfig, suite: string, seeds?: number, alone?: boolean) => Promise<{ report: unknown; text: string }>
const both = <T>(fmt: (r: T) => string) => (r: T) => ({ report: r, text: fmt(r) })
const PROBES: Record<(typeof PROBE_KINDS)[number], Probe> = {
  hermetic: (root, store, config, suite) => probeHermetic(root, store, config, suite).then(both(formatHermetic)),
  order: (root, store, config, suite, seeds) => probeOrder(root, store, config, suite, seeds === undefined ? {} : { seeds }).then(both(formatOrder)),
  pollution: (root, store, config, suite) => probePollution(root, store, config, suite).then(both(formatPollution)),
  display: (root, store, config, suite, _seeds, alone) => probeDisplay(root, store, config, suite, { alone }).then(both(formatDisplay)),
  memo: (root, store, config, suite) => probeMemo(root, store, config, suite).then(both(formatMemo)),
}

export const PROBE_USAGE = `  probe hardware [--suite S] [--profiles a,b,c] [--reps N] [--json]
                             run the whole suite under each hardware profile, most hardware first
                             (N runs each, default 2); per test the fail rate per profile, and the
                             weakest profile it survived. A failure at or above ci_profile is a
                             flaky finding; below it, headroom. Stops descending past flake.sweep_stop
  probe hermetic|order|pollution|display|memo [--suite S] [--seeds K] [--alone] [--json]
                             runtime probes: no network or disk (bwrap), shuffled order with
                             victim and polluter, state left behind, which suites pass headless,
                             results cases recompute (probe.memo). Findings are measured (docs/PROBES.md).
                             display --alone runs each file alone headless; display resumes from
                             earlier runs of the same clean commit
`

/** `--seeds` (order only, a whole number) and `--alone` (display only). */
function probeFlags(kind: string, seeds: string | undefined, alone: boolean): number | undefined {
  if (seeds !== undefined && kind !== 'order') throw new UsageError('--seeds goes with probe order')
  if (alone && kind !== 'display') throw new UsageError('--alone goes with probe display')
  const k = seeds === undefined ? undefined : Number(seeds)
  if (k !== undefined && (!Number.isInteger(k) || k < 1)) throw new UsageError('--seeds expects a whole number of at least 1')
  return k
}

/** `probe hardware`: the sweep (docs/FLAKINESS.md 14.3). */
async function hardwareCommand(o: { only: string | undefined; profiles: string | undefined; reps: string | undefined; json: boolean }, root: string, io: { out: (s: string) => void }): Promise<number> {
  const { only, profiles, json } = o
  const reps = o.reps === undefined ? 2 : Number(o.reps)
  if (!Number.isInteger(reps) || reps < 1) throw new UsageError('--reps expects a whole number of at least 1')
  const { config } = loadConfig(root)
  const suite = pickSuite(config, only)
  const store = new Store(root)
  try {
    const r = await sweepHardware(root, store, config, suite, { reps, ...(profiles ? { profiles: profiles.split(',').map((p) => p.trim()).filter(Boolean) } : {}) })
    io.out(json ? JSON.stringify(r, null, 2) + '\n' : formatSweep(r))
    return 0
  } finally {
    store.close()
  }
}

/** The suite named, or the only one there is. */
function pickSuite(config: BbyuConfig, only: string | undefined): string {
  const names = Object.keys(config.suites)
  const suite = only ?? (names.length === 1 ? names[0] : undefined)
  if (!suite) throw new UsageError(`probe needs --suite (have: ${names.join(', ') || 'none'})`)
  if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  return suite
}

export async function probeCommand({ args, root, io }: { args: Args; root: string; io: { out: (s: string) => void } }): Promise<number> {
  const only = args.opt('--suite')
  const seeds = args.opt('--seeds')
  const json = args.flag('--json')
  const alone = args.flag('--alone')
  const profiles = args.opt('--profiles')
  const reps = args.opt('--reps')
  const [kind, ...extra] = args.positionals()
  if (kind === 'hardware' && !extra.length && seeds === undefined && !alone) return hardwareCommand({ only, profiles, reps, json }, root, io)
  if (profiles !== undefined || reps !== undefined) throw new UsageError('--profiles and --reps go with probe hardware')
  if (!kind || !(PROBE_KINDS as readonly string[]).includes(kind) || extra.length) throw new UsageError(`probe takes one of: hardware, ${PROBE_KINDS.join(', ')}`)
  const k = probeFlags(kind, seeds, alone)
  const { config } = loadConfig(root)
  const suite = pickSuite(config, only)
  const store = new Store(root)
  try {
    const r = await PROBES[kind as (typeof PROBE_KINDS)[number]](root, store, config, suite, k, alone)
    io.out(json ? JSON.stringify(r.report, null, 2) + '\n' : r.text)
    return 0
  } finally {
    store.close()
  }
}

export const FLAKE_USAGE = `  flake hunt [--suite S] [--tests <file[:name]>...] [--changed] [--budget SECONDS] [--reps N] [--json]
                             run flaky tests under the conditions that provoke each cause class
                             (twice, order, CPU, parallel copies, zone and clock, seed, sandbox);
                             name the class and keep a repro. Targets default to open flaky findings
  flake repro <id> [--reps N] [--json]
                             rerun a hunt's repro condition and print its shell command
  flake verify <id> [--json] rerun the repro on the working tree until it rules out the recorded
                             fail rate (twice for an always-failing repro; flake.verify_max at most);
                             refuses a change that only hides the flake (retry, timeout, sleep, skip,
                             loosened assertion, serial module). Closes the finding on success
  flake nominate <id> --class C --model M [--critique TEXT] [--json]
                             (needs \`inference: on\`) nominate a cause class for a flake no hunt classed;
                             bbyu runs that class's perturbations and shows the class only when they
                             reproduce the failure. Exit 1 when they do not: the nomination stays hidden
`

export async function flakeCommand({ args, root, io }: { args: Args; root: string; io: { out: (s: string) => void } }): Promise<number> {
  const sub = args.shift()
  const json = args.flag('--json')
  const { config } = loadConfig(root)
  const reps = args.int('--reps', config.flake.reps, 1)
  if (sub !== 'hunt' && sub !== 'repro' && sub !== 'verify' && sub !== 'nominate') throw new UsageError('flake takes hunt, repro, verify or nominate')
  if (sub === 'nominate') return nominate(args, root, config, json, io)
  const store = new Store(root)
  try {
    if (sub === 'verify') {
      const [id, ...extra] = args.positionals()
      if (!id || extra.length) throw new UsageError('flake verify takes one finding id')
      const v = await verifyFlake(root, store, config, id)
      io.out(json ? JSON.stringify(v, null, 2) + '\n' : formatVerify(v))
      return v.status === 'confirmed' ? 0 : 1
    }
    const r = sub === 'repro' ? await repro(args, root, store, config, reps) : await hunt(args, root, store, config, reps)
    io.out(json ? JSON.stringify(r.report, null, 2) + '\n' : r.text)
    return 0
  } finally {
    store.close()
  }
}

async function nominate(args: Args, root: string, config: BbyuConfig, json: boolean, io: { out: (s: string) => void }): Promise<number> {
  const cls = args.opt('--class')
  const model = args.opt('--model')
  const critique = args.opt('--critique')
  const [id, ...extra] = args.positionals()
  if (!id || extra.length) throw new UsageError('flake nominate takes one finding id')
  if (!cls || !model) throw new UsageError('flake nominate needs --class and --model')
  const store = new Store(root)
  try {
    const r = await nominateFlake(root, store, config, { finding: id, class: cls, model, ...(critique ? { critique } : {}) })
    io.out(json ? JSON.stringify(r, null, 2) + '\n' : formatNominate(r))
    return r.status === 'hidden' ? 1 : 0
  } finally {
    store.close()
  }
}

async function repro(args: Args, root: string, store: Store, config: BbyuConfig, reps: number) {
  const [id, ...extra] = args.positionals()
  if (!id || extra.length) throw new UsageError('flake repro takes one finding id')
  return both(formatRepro)(await reproFlake(root, store, config, id, reps))
}

async function hunt(args: Args, root: string, store: Store, config: BbyuConfig, reps: number) {
  const only = args.opt('--suite')
  const budgetArg = args.opt('--budget')
  const changed = args.flag('--changed')
  const withTests = args.flag('--tests')
  const tests = args.positionals()
  if (tests.length && !withTests) throw new UsageError(`unexpected argument ${tests[0]}`)
  if (withTests && !tests.length) throw new UsageError('--tests needs at least one file or file:name')
  if (withTests && changed) throw new UsageError('--tests and --changed do not go together')
  const budget = budgetArg === undefined ? undefined : Number(budgetArg)
  if (budget !== undefined && !(budget > 0)) throw new UsageError('--budget expects a number of seconds above 0')
  const names = Object.keys(config.suites)
  const suite = only ?? (names.length === 1 ? names[0] : undefined)
  if (!suite) throw new UsageError(`flake hunt needs --suite (have: ${names.join(', ') || 'none'})`)
  if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  return both(formatHunt)(await huntFlakes(root, store, config, suite, { ...(withTests ? { tests } : {}), changed, ...(budget !== undefined ? { budget } : {}), reps }))
}
