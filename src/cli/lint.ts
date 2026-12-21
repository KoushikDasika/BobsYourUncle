import { loadConfig, type BbyuConfig } from '../core/config.js'
import { blocking } from '../core/findings.js'
import { ack, FindingError, formatFindings, isNew, scan, storedFindings, visible, writeBaseline } from '../engine/baseline.js'
import { lintProject, LintError, projectFiles } from '../engine/lint.js'
import { formatQuarantines, quarantinedFinding } from '../engine/quarantine.js'
import { collectNative, parseReportArgs, type NativeResult } from '../ingest/lint.js'
import { unknownRules } from '../rules/engine.js'
import { formatLint, LINT_FORMATS, type LintFormat } from '../rules/format.js'
import { idiom } from '../rules/idioms.js'
import { ENGINE_RULES, INFERENTIAL_META, META } from '../rules/registry.js'
import { PROBE_META } from '../probes/common.js'
import { rulesMarkdown } from '../rules/tester.js'
import { languageOf } from '../lang/source.js'
import { Store } from '../store/db.js'
import { noteGap } from '../core/gaps.js'
import { UsageError, type Args } from './args.js'

/** `bbyu finding lint|scan|list|explain|ack|baseline` and `bbyu change check` (the table in commands.ts declares them). */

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

export async function lintCommand({ args, root, io, stdin, version }: LintCtx): Promise<number> {
  if (args.flag('--print-docs')) {
    args.done()
    io.out(rulesMarkdown())
    return 0
  }
  const withNative = args.flag('--with-native')
  const reports = parseReportArgs(args.opts('--lint-report'))
  const changed = args.flag('--changed')
  const fromStdin = args.flag('--stdin')
  const filename = args.opt('--stdin-filename')
  const format = (args.opt('--format') ?? 'text') as LintFormat
  if (!LINT_FORMATS.includes(format)) throw new UsageError(`--format must be one of: ${LINT_FORMATS.join(', ')}`)
  const paths = args.positionals()
  lintTarget(fromStdin, filename, changed, paths)
  const c = config(root)
  const native = withNative || reports.size ? collectNative(root, c, { reports, run: withNative, files: projectFiles(root) }) : undefined
  const target = fromStdin ? { stdin: { text: await stdin(), filename: filename! } } : changed ? { changed } : { paths }
  const result = await lintProject(root, c, { ...target, ...(native ? { native } : {}) })
  io.out(formatLint(result, format, version))
  if (format === 'text') io.out(formatQuarantines(result.quarantines ?? []))
  return result.diagnostics.some((d) => d.level === 'error') ? 1 : 0
}

/** One of: --stdin with its filename, --changed, or paths. */
function lintTarget(fromStdin: boolean, filename: string | undefined, changed: boolean, paths: string[]): void {
  if (fromStdin && !filename) throw new UsageError('--stdin needs --stdin-filename')
  if (fromStdin && (paths.length || changed)) throw new UsageError('--stdin lints one file: no paths and no --changed')
  if (changed && paths.length) throw new UsageError('--changed takes no paths')
}

export async function scanCommand({ args, root, io }: LintCtx): Promise<number> {
  const native = nativeFor(args, root)
  args.done()
  const c = config(root)
  const r = await withStoreAsync(root, (s) => scan(root, s, c, Date.now(), { native: native(c) }))
  const sev = (x: string) => r.findings.filter((f) => f.severity === x).length
  io.out(`${r.findings.length} findings (${sev('high')} high, ${sev('medium')} medium, ${sev('low')} low); ${visible(r.findings, true).length} new since baseline; ${r.fixed} fixed\n`)
  for (const l of r.native ?? []) io.out(l + '\n')
  return 0
}

export async function findingsCommand({ args, root, io }: LintCtx): Promise<number> {
  const onlyNew = args.flag('--new')
  const json = args.flag('--json')
  const unconfirmed = args.flag('--unconfirmed')
  const native = nativeFor(args, root)
  args.done()
  const c = config(root)
  const r = await withStoreAsync(root, (s) => scan(root, s, c, Date.now(), { unconfirmed, native: native(c) }))
  warnings(io, r.native)
  const list = visible(r.findings, onlyNew)
  io.out(json ? JSON.stringify(list, null, 2) + '\n' : formatFindings(list))
  return 0
}

export async function checkCommand({ args, root, io }: LintCtx): Promise<number> {
  const onlyNew = args.flag('--new')
  const json = args.flag('--json')
  const native = nativeFor(args, root)
  args.done()
  const c = config(root)
  const r = await withStoreAsync(root, (s) => scan(root, s, c, Date.now(), { native: native(c) }))
  warnings(io, r.native)
  const shown = visible(r.findings, onlyNew).filter(blocking)
  // A quarantined test's failures are listed, never blocking.
  const held = shown.filter((f) => quarantinedFinding(f, r.quarantines))
  const failing = shown.filter((f) => !held.includes(f))
  if (json) {
    const quarantined = r.quarantines.filter((q) => !q.problem)
    io.out(JSON.stringify({ ok: !failing.length, new: onlyNew, findings: failing, ...(quarantined.length ? { quarantined } : {}), ...(held.length ? { held } : {}) }, null, 2) + '\n')
    return failing.length ? 1 : 0
  }
  io.out(formatQuarantines(r.quarantines))
  if (held.length) io.out(`held by a quarantine, not blocking:\n${formatFindings(held)}`)
  if (!failing.length) {
    io.out(`bbyu check: ok (${onlyNew ? 'no new' : 'no'} high or medium findings)\n`)
    return 0
  }
  io.out(formatFindings(failing))
  io.out(`bbyu check: ${failing.length} ${onlyNew ? 'new ' : ''}high or medium finding${failing.length === 1 ? '' : 's'}\n`)
  return 1
}

export async function baselineCommand({ args, root, io }: LintCtx): Promise<number> {
  const native = nativeFor(args, root)
  args.done()
  const c = config(root)
  const n = await withStoreAsync(root, async (s) => {
    await scan(root, s, c, Date.now(), { native: native(c) })
    return writeBaseline(s)
  })
  io.out(`baseline: ${n} findings recorded\n`)
  return 0
}

export async function ackCommand({ args, root, io }: LintCtx): Promise<number> {
  const falsePositive = args.flag('--false-positive')
  const [id, ...words] = args.positionals()
  if (!id || !words.length) throw new UsageError('ack takes a finding id and a reason')
  const f = withStore(root, (s) => ack(s, id, words.join(' ')))
  // A false positive is bbyu's shortcoming, so it is a gap; accepting a real finding is not (PLAN 14.2).
  if (falsePositive) {
    const lang = languageOf(f.file)?.lang ?? 'unknown'
    noteGap('rule-false-positive', [f.rule, lang], lang, `${f.kind} finding, severity ${f.severity}`, words.join(' '))
  }
  io.out(`acked ${f.id} at value ${f.value}${falsePositive ? ', recorded as a false positive (bbyu gap list)' : ''}: it returns only if it gets worse\n`)
  return 0
}

export async function explainCommand({ args, root, io }: LintCtx): Promise<number> {
  const [id, ...extra] = args.positionals()
  if (!id || extra.length) throw new UsageError('explain takes one finding id')
  const f = withStore(root, (s) => storedFindings(s, { unconfirmed: true }).find((x) => x.id === id))
  if (!f) throw new FindingError(`no finding ${id}; run bbyu finding scan first`)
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
}

/**
 * The native sources for a scan: every configured lint source is run, and
 * `--lint-report <tool>=<file>` reads a report instead. Scan, findings, check
 * and baseline all read the same, so a finding never closes because one of
 * them skipped a source.
 */
function nativeFor(args: Args, root: string): (c: BbyuConfig) => NativeResult | undefined {
  const reports = parseReportArgs(args.opts('--lint-report'))
  return (c) => (c.lint_sources.some((s) => s.kind === 'lint') || reports.size ? collectNative(root, c, { reports, run: true, files: projectFiles(root) }) : undefined)
}

/** A native source that could not be used, said once on stderr. */
function warnings(io: LintCtx['io'], lines: string[] | undefined): void {
  for (const l of lines ?? []) if (l.startsWith('warning: ')) io.err(`bbyu: ${l}\n`)
}

async function withStoreAsync<T>(root: string, fn: (s: Store) => Promise<T>): Promise<T> {
  const store = new Store(root)
  try {
    return await fn(store)
  } finally {
    store.close()
  }
}
