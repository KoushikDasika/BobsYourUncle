/** `bbyu advise [--suite S] [--top N] [--last N] [--json]` (PLAN 13). */
import { loadConfig } from '../core/config.js'
import { advise, formatAdvise, loadAdviseInput } from '../engine/advise.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

export const ADVISE_USAGE = `  advise [--suite S] [--top N] [--last N] [--json]
                             hot spots mapped to strategies (PLAN 13), slowest stake first, each with
                             the native construct to use and the bbyu ab command that would prove it
`

export function adviseCommand({ args, root, io }: { args: Args; root: string; io: { out: (s: string) => void } }): number {
  const only = args.opt('--suite')
  const top = args.int('--top', 10, 1)
  const last = args.int('--last', 1, 1)
  const json = args.flag('--json')
  args.done()
  const { config } = loadConfig(root)
  const store = new Store(root)
  try {
    const suites = only ? [only] : [...new Set(store.runs(undefined, 'suite').map((r) => r.suite))].sort()
    const reports = suites.map((suite) => {
      const input = loadAdviseInput(store, config, suite, last)
      if (!input) throw new UsageError(`no runs for suite ${suite}; use bbyu ingest or bbyu run first`)
      return advise(input, top)
    })
    if (json) io.out(JSON.stringify(reports, null, 2) + '\n')
    else io.out(reports.length ? formatAdvise(reports) : 'no runs yet; use bbyu ingest or bbyu run\n')
  } finally {
    store.close()
  }
  return 0
}
