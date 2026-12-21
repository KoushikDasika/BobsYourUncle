/**
 * Perturbations for the flake hunt (docs/FLAKINESS.md section 4): named run
 * modifiers, each the condition that makes one cause class fail on demand.
 * A condition is plain data, so a hunt can store it and `bbyu flake repro`
 * can run it again exactly. A tool that is missing skips its perturbation; it
 * never fails the hunt.
 */
import { accessSync, constants } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig, SuiteConfig } from '../core/config.js'
import { prng, shuffled } from '../core/stats.js'
import { canRunFiles, shellQuote, type RunOptions } from '../runners/run.js'
import { sandboxArgv } from './hermetic.js'

export const PERTURBATIONS = ['twice', 'alone', 'shuffle', 'one-core', 'cpu-quota', 'stress', 'parallel-copies', 'workers-1', 'tz', 'clock', 'seed', 'hermetic'] as const
export type PerturbName = (typeof PERTURBATIONS)[number]

export const CAUSE_CLASSES = ['self-pollution', 'order', 'async-wait', 'concurrency', 'time', 'random', 'external', 'unknown'] as const
export type CauseClass = (typeof CAUSE_CLASSES)[number]

/** The class a perturbation proves when it separates failing from passing. */
export const CLASS_OF: Record<PerturbName, Exclude<CauseClass, 'unknown'>> = {
  twice: 'self-pollution',
  alone: 'order',
  shuffle: 'order',
  'one-core': 'async-wait',
  'cpu-quota': 'async-wait',
  stress: 'async-wait',
  'parallel-copies': 'concurrency',
  'workers-1': 'concurrency',
  tz: 'time',
  clock: 'time',
  seed: 'random',
  hermetic: 'external',
}

/**
 * How a perturbation separates. `provokes`: the test fails more under it than
 * in the baseline. `cures`: it passes more (one worker for a concurrency
 * flake). `either`: the whole suite against the file alone, for a victim or a
 * brittle test.
 */
export const DIRECTION: Record<PerturbName, 'provokes' | 'cures' | 'either'> = Object.fromEntries(PERTURBATIONS.map((p) => [p, p === 'workers-1' ? 'cures' : p === 'alone' ? 'either' : 'provokes'])) as Record<PerturbName, 'provokes' | 'cures' | 'either'>

/** Perturbations that make their own load, so a busy host does not hold them back. */
export const MAKES_LOAD: ReadonlySet<PerturbName> = new Set(['stress', 'parallel-copies'])

/** Wrapper templates; `flake.wrappers` replaces any of them. `{cmd}` is the run as `/bin/sh -c '...'`. */
export const DEFAULT_WRAPPERS: Partial<Record<PerturbName, string>> = {
  'one-core': 'taskset -c 0 {cmd}',
  'cpu-quota': 'systemd-run --user --scope --quiet -p CPUQuota={quota}% -- {cmd}',
  stress: 'stress-ng --cpu 0 --quiet & s=$!; {cmd}; r=$?; kill $s 2>/dev/null; wait $s 2>/dev/null; exit $r',
  clock: "faketime '{time}' {cmd}",
}

/** Far east and far west: 26 hours apart, so a date computed in one is wrong in the other. */
export const ZONES = ['Pacific/Kiritimati', 'Etc/GMT+12'] as const
/** Just before midnight on the last day of a year and of a short month, and just before a DST change. */
export const CLOCKS: readonly { time: string; tz?: string; label: string }[] = [
  { time: '2026-12-31 23:59:58', label: 'clock 2026-12-31 23:59:58 (year end)' },
  { time: '2027-02-28 23:59:58', label: 'clock 2027-02-28 23:59:58 (month end)' },
  { time: '2027-03-14 01:59:58', tz: 'America/New_York', label: 'clock 2027-03-14 01:59:58 America/New_York (DST starts)' },
]

/** One condition of one perturbation: plain data, stored with a hunt result and replayed by `flake repro`. */
export interface Condition {
  perturbation: PerturbName | 'baseline'
  /** What differs, for a person: `TZ=Etc/GMT+12`, `seed 3`, `CPUQuota=25%`. */
  label: string
  /** `files`: only the target's file. `suite`: every file, in `order` when given. */
  scope: 'files' | 'suite'
  order?: string[]
  env?: Record<string, string>
  /** A wrapper with its placeholders filled, except `{cmd}`. */
  wrapper?: string
  /** A run template (run_repeat, run_copies, run_seed) with `{n}` or `{seed}` filled; `{files}` is left. */
  template?: string
  /** Flags appended to the runner's own command. */
  append?: string
  seed?: number
  /** Run under bubblewrap with no network (the hermetic probe's sandbox). */
  sandbox?: boolean
  /** The CPU quota, when the condition has one (for minimising). */
  quota?: number
}

export interface Unavailable {
  perturbation: PerturbName
  reason: string
  /** The missing tool, when that is the reason. */
  tool?: string
}

export interface PerturbCtx {
  suite: SuiteConfig
  config: BbyuConfig
  /** Every test file of the suite, in its normal order. */
  allFiles: string[]
  /** Finds a tool; the default looks on PATH. */
  which?: (tool: string) => string | null
}

/** The first executable on PATH with this name (or the path itself when absolute), or null. */
export function whichOnPath(tool: string, pathEnv = process.env.PATH ?? ''): string | null {
  const candidates = path.isAbsolute(tool) ? [tool] : pathEnv.split(path.delimiter).filter(Boolean).map((d) => path.join(d, tool))
  for (const p of candidates) {
    try {
      accessSync(p, constants.X_OK)
      return p
    } catch {
      /* not here */
    }
  }
  return null
}

/** The tool a wrapper template runs: its first word after any VAR=value pairs. */
export function toolOf(template: string): string | null {
  for (const w of template.trim().split(/\s+/)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue
    return w.startsWith('{') ? null : w.replace(/^['"]|['"]$/g, '')
  }
  return null
}

const wrapperFor = (p: PerturbName, cfg: BbyuConfig) => cfg.flake.wrappers[p] ?? DEFAULT_WRAPPERS[p]

function needTool(p: PerturbName, template: string, which: (t: string) => string | null): Unavailable | null {
  const tool = toolOf(template)
  return tool && !which(tool) ? { perturbation: p, reason: `${tool} is not installed`, tool } : null
}

interface Helpers {
  no: (reason: string) => Unavailable
  wrapped: (labels: { label: string; fill: Record<string, string>; env?: Record<string, string> }[]) => Condition[] | Unavailable
  seeds: number[]
  which: (t: string) => string | null
}

type Builder = (ctx: PerturbCtx, h: Helpers) => Condition[] | Unavailable

const BUILDERS: Record<PerturbName, Builder> = {
  twice: ({ suite: sc }, { no }) => {
    if (sc.runner === 'exunit') return [{ perturbation: 'twice', label: 'twice in one VM (--repeat-until-failure 2)', scope: 'files', append: '--repeat-until-failure 2' }]
    if (sc.runner === 'playwright') return [{ perturbation: 'twice', label: 'twice in one worker (--repeat-each 2 --workers 1)', scope: 'files', append: '--repeat-each 2 --workers 1' }]
    return sc.run_repeat ? [{ perturbation: 'twice', label: 'twice in one process (run_repeat)', scope: 'files', template: sc.run_repeat.split('{n}').join('2') }] : no('the suite has no run_repeat command ({n} repetitions in one process)')
  },
  alone: ({ suite: sc }, { no }) =>
    canRunFiles(sc) ? [{ perturbation: 'alone', label: 'the whole suite in its normal order (the baseline runs the file alone)', scope: 'suite' }] : no('the suite cannot run single files (run_files), so its baseline is already the whole suite'),
  shuffle: ({ suite: sc, allFiles }, { no, seeds }) => {
    if (!canRunFiles(sc)) return no('the suite cannot run files in a given order (run_files)')
    if (!allFiles.length) return no('no test files known yet; run the suite once')
    if (allFiles.length < 2) return no('the suite has one test file')
    return seeds.map((seed) => ({ perturbation: 'shuffle', label: `the whole suite in shuffled file order, seed ${seed}`, scope: 'suite', order: shuffled(allFiles, prng(seed)), ...(sc.runner === 'exunit' ? { seed } : {}) }))
  },
  'one-core': (_, { wrapped }) => wrapped([{ label: 'one core (taskset -c 0)', fill: {} }]),
  'cpu-quota': ({ config }, { wrapped }) => {
    const q = config.flake.cpu_quota
    const r = wrapped([{ label: `CPUQuota=${q}%`, fill: { quota: String(q) } }])
    return Array.isArray(r) ? r.map((c) => ({ ...c, quota: q })) : r
  },
  stress: (_, { wrapped }) => wrapped([{ label: 'CPU stress alongside (stress-ng --cpu 0)', fill: {} }]),
  'parallel-copies': ({ suite: sc, config }, { no }) => {
    const n = config.flake.copies
    if (sc.runner === 'playwright') return [{ perturbation: 'parallel-copies', label: `${n} copies in parallel (--repeat-each ${n} --workers ${n})`, scope: 'files', append: `--repeat-each ${n} --workers ${n}` }]
    return sc.run_copies ? [{ perturbation: 'parallel-copies', label: `${n} copies in parallel (run_copies)`, scope: 'files', template: sc.run_copies.split('{n}').join(String(n)) }] : no('the suite has no run_copies command ({n} copies in parallel)')
  },
  'workers-1': ({ suite: sc }, { no }) => {
    if (sc.runner === 'exunit') return [{ perturbation: 'workers-1', label: 'one case at a time (--max-cases 1)', scope: 'files', append: '--max-cases 1' }]
    if (sc.runner === 'playwright') return [{ perturbation: 'workers-1', label: 'one worker (--workers 1)', scope: 'files', append: '--workers 1' }]
    return no(`${sc.runner} runs have no worker count to lower`)
  },
  tz: () => ZONES.map((z) => ({ perturbation: 'tz', label: `TZ=${z}`, scope: 'files', env: { TZ: z } })),
  clock: (_, { wrapped }) => wrapped(CLOCKS.map((c) => ({ label: c.label, fill: { time: c.time }, ...(c.tz ? { env: { TZ: c.tz } } : {}) }))),
  seed: ({ suite: sc }, { no, seeds }) => {
    if (sc.runner === 'exunit') return seeds.map((seed) => ({ perturbation: 'seed', label: `seed ${seed}`, scope: 'files', seed }))
    const t = sc.run_seed
    return t ? seeds.map((seed) => ({ perturbation: 'seed', label: `seed ${seed}`, scope: 'files', seed, template: t.split('{seed}').join(String(seed)) })) : no('the suite has no run_seed command ({seed})')
  },
  hermetic: ({ config }, { which }) => {
    const override = config.flake.wrappers.hermetic
    if (override) return needTool('hermetic', override, which) ?? [{ perturbation: 'hermetic', label: 'no network, read-only disk', scope: 'files', wrapper: override }]
    return which('bwrap') ? [{ perturbation: 'hermetic', label: 'no network, read-only disk (bwrap)', scope: 'files', sandbox: true }] : { perturbation: 'hermetic', reason: 'bwrap is not installed', tool: 'bwrap' }
  },
}

/** The conditions a perturbation runs on this suite, or why it cannot run here. */
export function conditionsFor(p: PerturbName, ctx: PerturbCtx): Condition[] | Unavailable {
  const which = ctx.which ?? ((t: string) => whichOnPath(t))
  const no = (reason: string): Unavailable => ({ perturbation: p, reason })
  const wrapped: Helpers['wrapped'] = (labels) => {
    const t = wrapperFor(p, ctx.config)!
    const missing = needTool(p, t, which)
    if (missing) return missing
    return labels.map((l) => ({ perturbation: p, label: l.label, scope: 'files', wrapper: Object.entries(l.fill).reduce((s, [k, v]) => s.split(`{${k}}`).join(v), t), ...(l.env ? { env: l.env } : {}) }))
  }
  const seeds = Array.from({ length: ctx.config.probe.seeds }, (_, i) => ctx.config.probe.seed + i)
  return BUILDERS[p](ctx, { no, wrapped, seeds, which })
}

/** The condition every perturbation is measured against. */
export function baselineCondition(sc: SuiteConfig): Condition {
  return canRunFiles(sc) ? { perturbation: 'baseline', label: "the test's file alone, normal conditions", scope: 'files' } : { perturbation: 'baseline', label: 'the whole suite, normal conditions', scope: 'suite' }
}

/** A condition with a lower CPU quota, for minimising. */
export function withQuota(c: Condition, quota: number, cfg: BbyuConfig): Condition {
  const t = wrapperFor('cpu-quota', cfg)!
  return { ...c, label: `CPUQuota=${quota}%`, quota, wrapper: t.split('{quota}').join(String(quota)) }
}

/** The run options that put a condition into effect for a target's files. */
export function runOptions(c: Condition, ctx: { root: string; config: BbyuConfig; files: string[] }): RunOptions {
  const files = c.scope === 'files' ? ctx.files : c.order
  const wrap = (command: string, w: { cwd: string; reportDir: string }) => {
    let cmd = c.append ? `${command} ${c.append}` : command
    if (c.sandbox) cmd = [...sandboxArgv('bwrap', ctx.root, w.reportDir, ctx.config.probe.writable), '--chdir', w.cwd, '--', '/bin/sh', '-c', cmd].map(shellQuote).join(' ')
    if (c.wrapper) cmd = c.wrapper.split('{cmd}').join(`/bin/sh -c ${shellQuote(cmd)}`)
    return cmd
  }
  return {
    purpose: 'probe',
    ...(files ? { files } : {}),
    ...(c.env || c.sandbox ? { env: { ...(c.sandbox ? { TMPDIR: '/tmp' } : {}), ...c.env } } : {}),
    ...(c.seed !== undefined ? { seed: c.seed } : {}),
    ...(c.template !== undefined ? { template: c.template } : {}),
    ...(c.append || c.wrapper || c.sandbox ? { wrap } : {}),
  }
}
