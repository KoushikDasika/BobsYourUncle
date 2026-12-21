import { loadConfig, type BbyuConfig } from '../core/config.js'
import { blocking } from '../core/findings.js'
import { ack, FindingError, formatFindings, isNew, scan, storedFindings, visible, writeBaseline } from '../engine/baseline.js'
import { lintProject, LintError } from '../engine/lint.js'
import { unknownRules } from '../rules/engine.js'
import { formatLint, LINT_FORMATS, type LintFormat } from '../rules/format.js'
import { idiom } from '../rules/idioms.js'
import { ENGINE_RULES, INFERENTIAL_META, META } from '../rules/registry.js'
import { PROBE_META } from '../probes/common.js'
import { rulesMarkdown } from '../rules/tester.js'
import { languageOf } from '../lang/source.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

/** `bbyu lint`, `scan`, `findings`, `explain`, `ack`, `baseline`, `check`. */

export interface LintCtx {
  args: Args
  root: string
  io: { out(s: string): void; err(s: string): void }
  stdin: () => Promise<string>
  version: string
}

function config(root: string): BbyuConfig {
  const { config: c } = loadConfig(root)
  const unknown = unknownRules(c)
  if (unknown.length) throw new LintError(`config names unknown rules: ${unknown.join(', ')}`)
  return c
}

function withStore<T>(root: string, fn: (s: Store) => T): T {
  const store = new Store(root)
  try {
    return fn(store)
  } finally {
    store.close()
  }
}

export const LINT_COMMANDS: Record<string, (ctx: LintCtx) => Promise<number>> = {
  async lint({ args, root, io, stdin, version }) {
    if (args.flag('--print-docs')) {
      args.done()
      io.out(rulesMarkdown())
      return 0
    }
    const changed = args.flag('--changed')
    const fromStdin = args.flag('--stdin')
    const filename = args.opt('--stdin-filename')
    const format = (args.opt('--format') ?? 'text') as LintFormat
    if (!LINT_FORMATS.includes(format)) throw new UsageError(`--format must be one of: ${LINT_FORMATS.join(', ')}`)
    const paths = args.positionals()
    if (fromStdin && !filename) throw new UsageError('--stdin needs --stdin-filename')
    if (fromStdin && (paths.length || changed)) throw new UsageError('--stdin lints one file: no paths and no --changed')
    if (changed && paths.length) throw new UsageError('--changed takes no paths')
    const c = config(root)
    const result = await lintProject(root, c, fromStdin ? { stdin: { text: await stdin(), filename: filename! } } : changed ? { changed } : { paths })
    io.out(formatLint(result, format, version))
    return result.diagnostics.some((d) => d.level === 'error') ? 1 : 0
  },

  async scan({ args, root, io }) {
    args.done()
    const c = config(root)
    const r = await withStoreAsync(root, (s) => scan(root, s, c))
    const sev = (x: string) => r.findings.filter((f) => f.severity === x).length
    io.out(`${r.findings.length} findings (${sev('high')} high, ${sev('medium')} medium, ${sev('low')} low); ${visible(r.findings, true).length} new since baseline; ${r.fixed} fixed\n`)
    return 0
  },

  async findings({ args, root, io }) {
    const onlyNew = args.flag('--new')
    const json = args.flag('--json')
    const unconfirmed = args.flag('--unconfirmed')
    args.done()
    const c = config(root)
    const r = await withStoreAsync(root, (s) => scan(root, s, c, Date.now(), { unconfirmed }))
    const list = visible(r.findings, onlyNew)
    io.out(json ? JSON.stringify(list, null, 2) + '\n' : formatFindings(list))
    return 0
  },

  async check({ args, root, io }) {
    const onlyNew = args.flag('--new')
    const json = args.flag('--json')
    args.done()
    const c = config(root)
    const r = await withStoreAsync(root, (s) => scan(root, s, c))
    const failing = visible(r.findings, onlyNew).filter(blocking)
    if (json) {
      io.out(JSON.stringify({ ok: !failing.length, new: onlyNew, findings: failing }, null, 2) + '\n')
      return failing.length ? 1 : 0
    }
    if (!failing.length) {
      io.out(`bbyu check: ok (${onlyNew ? 'no new' : 'no'} high or medium findings)\n`)
      return 0
    }
    io.out(formatFindings(failing))
    io.out(`bbyu check: ${failing.length} ${onlyNew ? 'new ' : ''}high or medium finding${failing.length === 1 ? '' : 's'}\n`)
    return 1
  },

  async baseline({ args, root, io }) {
    args.done()
    const c = config(root)
    const n = await withStoreAsync(root, async (s) => {
      await scan(root, s, c)
      return writeBaseline(s)
    })
    io.out(`baseline: ${n} findings recorded\n`)
    return 0
  },

  async ack({ args, root, io }) {
    const [id, ...words] = args.positionals()
    if (!id || !words.length) throw new UsageError('ack takes a finding id and a reason')
    const f = withStore(root, (s) => ack(s, id, words.join(' ')))
    io.out(`acked ${f.id} at value ${f.value}: it returns only if it gets worse\n`)
    return 0
  },

  async explain({ args, root, io }) {
    const [id, ...extra] = args.positionals()
    if (!id || extra.length) throw new UsageError('explain takes one finding id')
    const f = withStore(root, (s) => storedFindings(s, { unconfirmed: true }).find((x) => x.id === id))
    if (!f) throw new FindingError(`no finding ${id}; run bbyu scan first`)
    const meta = META.get(f.rule) ?? PROBE_META.get(f.rule) ?? INFERENTIAL_META.get(f.rule)
    const lines = [`${f.id} ${f.severity.toUpperCase()} ${f.rule} (${meta?.category ?? 'unknown'}) ${f.file}`, `why: ${meta?.rationale ?? ''}`, `status: ${f.status}${f.ack ? `, acked at ${f.ack.value}: ${f.ack.reason}` : ''}${isNew(f) ? ', new since baseline' : ''}`]
    if (f.kind !== 'static') {
      // A probe or a conviction measured it, or a model nominated it: the stored message and fix are the whole story.
      lines.push(`${f.kind}: ${f.message}`, `  fix: ${f.fix}`)
      io.out(lines.join('\n') + '\n')
      return 0
    }
    const lang = languageOf(f.file)?.lang
    if (lang && !ENGINE_RULES.has(f.rule)) {
      const i = idiom(f.rule, lang)
      lines.push(`idiom: ${i.form} (${i.docs})`)
    }
    const r = await lintProject(root, config(root), { paths: [f.file] }).catch(() => null)
    for (const d of r?.diagnostics.filter((x) => x.rule === f.rule) ?? []) lines.push(`  ${d.file}:${d.start.line}:${d.start.column} ${d.message}`, `    fix: ${d.fix}`)
    io.out(lines.join('\n') + '\n')
    return 0
  },
}

async function withStoreAsync<T>(root: string, fn: (s: Store) => Promise<T>): Promise<T> {
  const store = new Store(root)
  try {
    return await fn(store)
  } finally {
    store.close()
  }
}

export const LINT_USAGE = `  lint [paths] [--changed] [--stdin --stdin-filename F] [--format text|json|sarif|github]
                             static rules on test files; no store, no prior run. Exit 1 on an error
  lint --print-docs          print docs/RULES.md
  scan                       lint and record findings in the store
  findings [--new] [--unconfirmed] [--json]
                             open findings (scans first); --new: new or worse since the baseline;
                             --unconfirmed adds nominations no experiment confirmed, at low severity
  explain <id>               a finding, its rule, its idiom and each place it occurs
  ack <id> <reason>          hide a finding until it gets worse
  baseline                   record every open finding as known
  check [--new] [--json]     exit 1 on (new) high or medium findings
`
