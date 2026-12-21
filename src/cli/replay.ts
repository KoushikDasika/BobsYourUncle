/** `bbyu replay add|list|suggest|run` (PLAN 4.1, axis R). */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { addCase, formatCases, formatReplay, formatSuggestions, lastOutcomes, listCases, replaySuite, suggestCases } from '../engine/replay.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

export const REPLAY_USAGE = `  replay add <fix-commit> [--suite S] [--paths p ...]
                             record a past fix: the reverse patch of its non-test part
  replay list [--suite S] [--json]
  replay suggest [--limit N] [--json]
                             candidate fix commits for a person to confirm; records nothing
  replay run [--suite S] [--timeout S] [--json]
                             revert each fix in a scratch worktree and run the tests it maps to:
                             caught, missed or stale; exit 1 when a case is missed
`

const pickSuite = (config: BbyuConfig, only: string | undefined, what: string) => {
  const names = Object.keys(config.suites)
  const suite = only ?? (names.length === 1 ? names[0] : undefined)
  if (!suite) throw new UsageError(`replay ${what} needs --suite (have: ${names.join(', ') || 'none'})`)
  if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  return suite
}

const withStore = async <T>(root: string, fn: (s: Store) => T | Promise<T>): Promise<T> => {
  const store = new Store(root)
  try {
    return await fn(store)
  } finally {
    store.close()
  }
}

export async function replayCommand({ args, root, io }: { args: Args; root: string; io: { out: (s: string) => void } }): Promise<number> {
  const only = args.opt('--suite')
  const json = args.flag('--json')
  const pathsFlag = args.flag('--paths')
  const limitOpt = args.opt('--limit')
  const timeout = args.opt('--timeout')
  const [sub, ...rest] = args.positionals()
  const none = (...given: [string, unknown][]) => {
    const bad = given.find(([, v]) => v !== undefined && v !== false)
    if (bad) throw new UsageError(`${bad[0]} does not go with replay ${sub}`)
    if (sub !== 'add' && rest.length) throw new UsageError(`unexpected argument ${rest[0]}`)
  }
  const out = (report: unknown, text: string) => io.out(json ? JSON.stringify(report, null, 2) + '\n' : text)
  const { config } = loadConfig(root)
  switch (sub) {
    case 'add': {
      none(['--limit', limitOpt], ['--timeout', timeout])
      const [commit, ...paths] = rest
      if (!commit) throw new UsageError('replay add needs a fix commit')
      if (paths.length && !pathsFlag) throw new UsageError('replay add takes one commit; give paths after --paths')
      const suite = pickSuite(config, only, 'add')
      return withStore(root, (store) => {
        const r = addCase(root, store, config, suite, commit, paths)
        out(r, `${r.added ? 'recorded' : 'updated'} replay case #${r.case.id} ${r.case.commit.slice(0, 7)} ${r.case.subject} for ${suite}: reverts ${r.case.files.join(', ')}\n`)
        return 0
      })
    }
    case 'list': {
      none(['--paths', pathsFlag], ['--limit', limitOpt], ['--timeout', timeout])
      const suite = pickSuite(config, only, 'list')
      return withStore(root, (store) => {
        const cases = listCases(store, suite)
        const last = lastOutcomes(store, suite)
        out(
          cases.map((c) => ({ id: c.id, commit: c.commit, subject: c.subject, files: c.files, last: last.get(c.id) ?? null })),
          formatCases(cases, last),
        )
        return 0
      })
    }
    case 'suggest': {
      none(['--paths', pathsFlag], ['--timeout', timeout], ['--suite', only])
      const limit = limitOpt === undefined ? 20 : Number(limitOpt)
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit expects a whole number of at least 1')
      // Read the store only if it exists: suggesting records nothing and creates nothing.
      const recorded = new Set<string>()
      if (existsSync(path.join(root, '.bbyu', 'bbyu.db'))) {
        await withStore(root, (store) => {
          for (const r of store.db.prepare('SELECT suite, fix_commit FROM replay_cases').all() as { suite: string; fix_commit: string }[]) recorded.add(`${r.suite}:${r.fix_commit}`)
        })
      }
      const s = suggestCases(root, config, recorded, limit)
      out(s, formatSuggestions(s))
      return 0
    }
    case 'run': {
      none(['--paths', pathsFlag], ['--limit', limitOpt])
      const timeoutSeconds = timeout === undefined ? undefined : Number(timeout)
      if (timeoutSeconds !== undefined && !(timeoutSeconds > 0)) throw new UsageError('--timeout expects seconds above 0')
      const suite = pickSuite(config, only, 'run')
      return withStore(root, async (store) => {
        const r = await replaySuite(root, store, config, suite, timeoutSeconds ? { timeoutSeconds } : {})
        out(r, formatReplay(r))
        return r.counts.missed ? 1 : 0
      })
    }
    default:
      throw new UsageError('replay takes one of: add, list, suggest, run')
  }
}
