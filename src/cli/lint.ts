import { existsSync } from 'node:fs'
import path from 'node:path'
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { gitHead, mergeBaseWith, upstreamDefault } from '../core/git.js'
import { gate } from '../engine/diff.js'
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

/** True when this repository has a baseline to be new against: `bbyu finding baseline` wrote one to its store. */
function hasBaseline(root: string): boolean {
  if (!existsSync(path.join(root, '.bbyu', 'bbyu.db'))) return false
  const store = new Store(root)
  try {
    return Number((store.db.prepare('SELECT count(*) AS n FROM baselines').get() as { n: number }).n) > 0
  } finally {
    store.close()
  }
}

const isBlocking = (severity: string) => severity === 'high' || severity === 'medium'

/**
 * `bbyu check --base <ref>`: what the branch added since its merge base with
 * the ref. No store is read or written, so it gives the same answer in a fresh
 * clone, a linked worktree and CI. A missing ref or history is exit 2: a gate
 * that cannot compare must not pass.
 */
async function checkBase(root: string, io: LintCtx['io'], ref: string, o: { json: boolean; weakened: boolean; note?: string }): Promise<number> {
  const base = mergeBaseWith(root, ref)
  if ('why' in base) throw new UsageError(`cannot compare with ${ref}: ${base.why}`)
  const r = await gate(root, config(root), base.commit)
  const findings = r.findings.filter((f) => isBlocking(f.severity))
  const weak = r.weakened.filter((e) => isBlocking(e.severity))
  const failing = findings.length + (o.weakened ? weak.length : 0)
  const since = `${ref} (merge base ${base.commit.slice(0, 7)})`
  if (o.json) {
    io.out(JSON.stringify({ ok: !failing, base: ref, commit: base.commit, tests: r.tests, findings, weakened: weak, weakenedBlocks: o.weakened }, null, 2) + '\n')
    return failing ? 1 : 0
  }
  if (o.note) io.out(`${o.note}\n`)
  for (const f of findings) io.out(`${f.file}:${f.line}  ${f.severity}  ${f.rule}  ${f.message}${f.was === null ? '' : ` (worse: ${f.was} before, ${f.value} now)`}\n    fix: ${f.fix}\n`)
  for (const e of weak) io.out(`${e.file}:${e.line}  ${e.severity}  weakened (${e.kind})  ${e.message}\n    fix: ${e.fix}\n`)
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  const listed = weak.length && !o.weakened ? `; ${plural(weak.length, 'weakened test')} listed, not blocking (--weakened makes them)` : ''
  if (!failing) {
    io.out(`bbyu check: ok (nothing high or medium added since ${since}; ${plural(r.tests.length, 'test file')} changed${listed})\n`)
    return 0
  }
  const parts = [...(findings.length ? [plural(findings.length, 'high or medium finding')] : []), ...(o.weakened && weak.length ? [plural(weak.length, 'weakened test')] : [])]
  io.out(`bbyu check: ${parts.join(' and ')} added since ${since}${listed}\n`)
  return 1
}

export async function checkCommand({ args, root, io }: LintCtx): Promise<number> {
  const onlyNew = args.flag('--new')
  const json = args.flag('--json')
  const baseRef = args.opt('--base')
  const weakenedBlocks = args.flag('--weakened')
  const native = nativeFor(args, root)
  args.done()
  if (baseRef !== undefined) return checkBase(root, io, baseRef, { json, weakened: weakenedBlocks })
  if (weakenedBlocks) throw new UsageError('--weakened goes with --base <ref>: a weakened test is a change, and needs something to compare with')
  // "New" needs something to be new against. Without a stored baseline (a fresh clone, a worktree, CI: the store is not in git)
  // the whole backlog would read as new, so the branch is compared with the default branch instead.
  // With no history at all (not a repository, or no commit yet) nothing is old: every finding is new, as before.
  if (onlyNew && !hasBaseline(root) && gitHead(root) !== null) {
    const ref = upstreamDefault(root)
    if (!ref) throw new UsageError('--new has no stored baseline here and no main or master to compare with: name a ref with --base <ref>')
    return checkBase(root, io, ref, { json, weakened: false, note: `bbyu check --new: no stored baseline here (it lives in .bbyu/, which git ignores): comparing with ${ref}` })
  }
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
