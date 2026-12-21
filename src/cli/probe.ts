/** `bbyu probe hermetic|order|pollution|display|memo --suite S` (PLAN 6.2, and 6.3 for memo). */
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { formatDisplay, probeDisplay } from '../probes/display.js'
import { formatHermetic, probeHermetic } from '../probes/hermetic.js'
import { formatMemo, probeMemo } from '../probes/memo.js'
import { formatOrder, probeOrder } from '../probes/order.js'
import { formatPollution, probePollution } from '../probes/pollution.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

export const PROBE_KINDS = ['hermetic', 'order', 'pollution', 'display', 'memo'] as const

type Probe = (root: string, store: Store, config: BbyuConfig, suite: string, seeds?: number) => Promise<{ report: unknown; text: string }>
const both = <T>(fmt: (r: T) => string) => (r: T) => ({ report: r, text: fmt(r) })
const PROBES: Record<(typeof PROBE_KINDS)[number], Probe> = {
  hermetic: (root, store, config, suite) => probeHermetic(root, store, config, suite).then(both(formatHermetic)),
  order: (root, store, config, suite, seeds) => probeOrder(root, store, config, suite, seeds === undefined ? {} : { seeds }).then(both(formatOrder)),
  pollution: (root, store, config, suite) => probePollution(root, store, config, suite).then(both(formatPollution)),
  display: (root, store, config, suite) => probeDisplay(root, store, config, suite).then(both(formatDisplay)),
  memo: (root, store, config, suite) => probeMemo(root, store, config, suite).then(both(formatMemo)),
}

export const PROBE_USAGE = `  probe hermetic|order|pollution|display|memo [--suite S] [--seeds K] [--json]
                             runtime probes: no network or disk (bwrap), shuffled order with
                             victim and polluter, state left behind, which suites pass headless,
                             results cases recompute (probe.memo). Findings are measured (docs/PROBES.md)
`

export async function probeCommand({ args, root, io }: { args: Args; root: string; io: { out: (s: string) => void } }): Promise<number> {
  const only = args.opt('--suite')
  const seeds = args.opt('--seeds')
  const json = args.flag('--json')
  const [kind, ...extra] = args.positionals()
  if (!kind || !(PROBE_KINDS as readonly string[]).includes(kind) || extra.length) throw new UsageError(`probe takes one of: ${PROBE_KINDS.join(', ')}`)
  if (seeds !== undefined && kind !== 'order') throw new UsageError('--seeds goes with probe order')
  const k = seeds === undefined ? undefined : Number(seeds)
  if (k !== undefined && (!Number.isInteger(k) || k < 1)) throw new UsageError('--seeds expects a whole number of at least 1')
  const { config } = loadConfig(root)
  const names = Object.keys(config.suites)
  const suite = only ?? (names.length === 1 ? names[0] : undefined)
  if (!suite) throw new UsageError(`probe needs --suite (have: ${names.join(', ') || 'none'})`)
  if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  const store = new Store(root)
  try {
    const r = await PROBES[kind as (typeof PROBE_KINDS)[number]](root, store, config, suite, k)
    io.out(json ? JSON.stringify(r.report, null, 2) + '\n' : r.text)
    return 0
  } finally {
    store.close()
  }
}
