/**
 * Native linters as sources (PLAN 6.0): read Credo, ESLint and Biome JSON,
 * map each native rule name to a bbyu rule id, and keep the name. A mapped
 * rule switches bbyu's own rule for that id off in the files the tool
 * covered, so nothing is reported twice. A source that fails to run or
 * prints what does not parse is one warning, and bbyu's own rules stay on.
 */
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig, LintFormat, LintSourceConfig, LintTool } from '../core/config.js'
import { LINT_TOOLS } from '../core/config.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { note } from '../core/progress.js'
import { languageOf } from '../lang/source.js'
import type { Lang, Position } from '../rules/types.js'

export class LintSourceError extends Error {}

/** One diagnostic as the native tool reported it, its path relative to the project root. */
export interface NativeDiagnostic {
  tool: string
  /** The native rule name: Credo's check module, ESLint's ruleId, Biome's category. */
  rule: string
  file: string
  start: Position
  end: Position
  message: string
}

/** A native diagnostic under a bbyu rule id. */
export interface MappedDiagnostic extends NativeDiagnostic {
  id: string
}

export const TOOL_LANG: Record<LintTool, Lang> = { credo: 'elixir', eslint: 'javascript', biome: 'javascript' }

/** The language a tool lints, where its name says; a tool read by its format alone covers the files it reports and its `files` globs. */
const toolLang = (tool: string): Lang | undefined => (TOOL_LANG as Record<string, Lang | undefined>)[tool]
const defaultMap = (tool: string): Record<string, string> => (DEFAULT_MAPS as Record<string, Record<string, string> | undefined>)[tool] ?? {}

/**
 * Default maps, under each source's own `map`. Credo: the hooray-harness
 * checks for tests (priv/practices/elixir/credo) and the plugins it enables.
 * ESLint: eslint-plugin-playwright. Biome: its test rules.
 */
export const DEFAULT_MAPS: Record<LintTool, Record<string, string>> = {
  credo: {
    'HoorayHarness.Infra.Credo.TestAsyncCheck': 'serial-only',
    'Credo.Check.Refactor.PassAsyncInTestCases': 'serial-only',
    'HoorayHarness.Infra.Credo.NoApplicationPutEnvInTests': 'global-state',
    'HoorayHarness.Infra.Credo.NoGlobalStateInTests': 'global-state',
    'LexCredo.Check.Warning.NoProcessSleepInTests': 'sleep',
    'HoorayHarness.Infra.Credo.RamDirCheck': 'fs-outside-tmp',
    'HoorayHarness.Infra.Credo.RamWriteCheck': 'fs-outside-tmp',
    'HoorayHarness.Infra.Credo.TestMapKeyAssertionCheck': 'weak-assert',
  },
  eslint: {
    'playwright/no-wait-for-timeout': 'sleep',
    'playwright/expect-expect': 'no-assert',
    'playwright/no-skipped-test': 'skipped',
    'playwright/no-focused-test': 'skipped',
    'playwright/prefer-web-first-assertions': 'racy-assert',
    'playwright/missing-playwright-await': 'racy-assert',
    'playwright/no-networkidle': 'racy-assert',
    'playwright/no-force-option': 'racy-assert',
  },
  biome: {
    'lint/suspicious/noFocusedTests': 'skipped',
    'lint/suspicious/noSkippedTests': 'skipped',
  },
}

const pos = (line: unknown, column: unknown): Position => ({ line: Number(line) || 1, column: Number(column) || 1 })

/** A report path, absolute or relative to `base` (the source's cwd), as a path relative to the root. */
function rootPath(root: string, base: string, p: string): string {
  const abs = path.isAbsolute(p) ? p : path.resolve(root, base, p)
  return normalizePath(path.relative(root, abs))
}

/**
 * The JSON report in a tool's output. Tools print other lines first (`mix`
 * compiles and logs, `npx` warns), and a log line can hold a bracket
 * (`[debug]`), so the report is the first line starting with `{` or `[` from
 * which the rest of the output parses.
 */
function json(text: string, tool: string): unknown {
  const starts = [...text.matchAll(/^[ \t]*[[{]/gm)].map((m) => m.index! + m[0].length - 1)
  if (!starts.length) throw new LintSourceError(`${tool} printed no JSON report`)
  let first: Error | null = null
  for (const start of starts) {
    try {
      return JSON.parse(text.slice(start))
    } catch (e) {
      first ??= e as Error
    }
  }
  throw new LintSourceError(`${tool} printed output that is not a JSON report (${first!.message})`)
}

/** The files a report names and its diagnostics. */
export interface Parsed {
  files: string[]
  diagnostics: NativeDiagnostic[]
}

/** `mix credo --format json`: `{issues: [{check, filename, line_no, column, column_end, message, ...}]}`. */
export function parseCredo(text: string, root: string, base = '.'): Parsed {
  const v = json(text, 'credo') as { issues?: unknown }
  if (!v || !Array.isArray(v.issues)) throw new LintSourceError('credo: the report has no `issues` list')
  const diagnostics = (v.issues as Record<string, unknown>[]).map((i) => {
    if (typeof i.check !== 'string' || typeof i.filename !== 'string') throw new LintSourceError('credo: an issue lacks `check` or `filename`')
    const start = pos(i.line_no, i.column)
    return { tool: 'credo' as const, rule: i.check, file: rootPath(root, base, i.filename), start, end: i.column_end ? pos(i.line_no, i.column_end) : start, message: String(i.message ?? '') }
  })
  return { files: [...new Set(diagnostics.map((d) => d.file))], diagnostics }
}

/** ESLint `-f json`: one entry per linted file, `{filePath, messages: [{ruleId, line, column, endLine, endColumn, message}]}`. */
export function parseEslint(text: string, root: string, base = '.'): Parsed {
  const v = json(text, 'eslint')
  if (!Array.isArray(v)) throw new LintSourceError('eslint: the report is not a list of files')
  const files: string[] = []
  const diagnostics: NativeDiagnostic[] = []
  for (const f of v as Record<string, unknown>[]) {
    if (typeof f.filePath !== 'string' || !Array.isArray(f.messages)) throw new LintSourceError('eslint: a file entry lacks `filePath` or `messages`')
    const file = rootPath(root, base, f.filePath)
    files.push(file)
    for (const m of f.messages as Record<string, unknown>[]) {
      const start = pos(m.line, m.column)
      // A message with no ruleId is a parse error: it maps to nothing.
      diagnostics.push({ tool: 'eslint', rule: typeof m.ruleId === 'string' ? m.ruleId : '(parse error)', file, start, end: m.endLine ? pos(m.endLine, m.endColumn) : start, message: String(m.message ?? '') })
    }
  }
  return { files, diagnostics }
}

/**
 * Biome `--reporter=json` (experimental in Biome 2): `{diagnostics: [{severity,
 * message, category, location: {path, start: {line, column}, end}}], command}`
 * plus summary members, which are not read.
 */
export function parseBiome(text: string, root: string, base = '.'): Parsed {
  const v = json(text, 'biome') as { diagnostics?: unknown }
  if (!v || !Array.isArray(v.diagnostics)) throw new LintSourceError('biome: the report has no `diagnostics` list')
  const diagnostics: NativeDiagnostic[] = []
  for (const d of v.diagnostics as Record<string, unknown>[]) {
    const loc = d.location as { path?: unknown; start?: { line?: unknown; column?: unknown }; end?: { line?: unknown; column?: unknown } } | undefined
    if (!loc || typeof loc.path !== 'string') continue
    const start = pos(loc.start?.line, loc.start?.column)
    diagnostics.push({ tool: 'biome', rule: typeof d.category === 'string' ? d.category : '(no category)', file: rootPath(root, base, loc.path), start, end: loc.end ? pos(loc.end.line, loc.end.column) : start, message: String(d.message ?? '') })
  }
  return { files: [...new Set(diagnostics.map((d) => d.file))], diagnostics }
}

/** A path or `file://` URI from a report, relative to the root. */
function reportPath(root: string, base: string, uri: string): string {
  const p = uri.startsWith('file://') ? decodeURIComponent(new URL(uri).pathname) : uri
  return rootPath(root, base, p)
}

/**
 * SARIF 2.1.0, which Ruff, Psalm, Semgrep and many more write:
 * `runs[].results[].{ruleId, message.text, locations[0].physicalLocation}`.
 */
export function parseSarif(text: string, root: string, base = '.', tool = 'sarif'): Parsed {
  const v = json(text, tool) as { runs?: unknown }
  if (!v || !Array.isArray(v.runs)) throw new LintSourceError(`${tool}: the SARIF report has no \`runs\` list`)
  const diagnostics: NativeDiagnostic[] = []
  for (const run of v.runs as { results?: Record<string, unknown>[] }[]) {
    for (const res of run.results ?? []) {
      const loc = (res.locations as { physicalLocation?: { artifactLocation?: { uri?: unknown }; region?: Record<string, unknown> } }[] | undefined)?.[0]?.physicalLocation
      if (typeof loc?.artifactLocation?.uri !== 'string') continue
      const g = loc.region ?? {}
      const start = pos(g.startLine, g.startColumn)
      const message = (res.message as { text?: unknown } | undefined)?.text
      diagnostics.push({ tool, rule: typeof res.ruleId === 'string' ? res.ruleId : '(no rule)', file: reportPath(root, base, loc.artifactLocation.uri), start, end: g.endLine ? pos(g.endLine, g.endColumn) : start, message: String(message ?? '') })
    }
  }
  return { files: [...new Set(diagnostics.map((d) => d.file))], diagnostics }
}

/**
 * GitLab Code Quality JSON, which Ruff, PHPStan, golangci-lint and many more
 * write: `[{check_name, description, location: {path, lines: {begin}}}]`.
 */
export function parseGitlab(text: string, root: string, base = '.', tool = 'gitlab'): Parsed {
  const v = json(text, tool)
  if (!Array.isArray(v)) throw new LintSourceError(`${tool}: the Code Quality report is not a list`)
  const diagnostics: NativeDiagnostic[] = []
  for (const d of v as Record<string, unknown>[]) {
    const loc = d.location as { path?: unknown; lines?: { begin?: unknown }; positions?: { begin?: { line?: unknown; column?: unknown } } } | undefined
    if (typeof loc?.path !== 'string') continue
    const start = pos(loc.lines?.begin ?? loc.positions?.begin?.line, loc.positions?.begin?.column)
    diagnostics.push({ tool, rule: typeof d.check_name === 'string' ? d.check_name : '(no rule)', file: reportPath(root, base, loc.path), start, end: start, message: String(d.description ?? '') })
  }
  return { files: [...new Set(diagnostics.map((d) => d.file))], diagnostics }
}

const PARSERS: Record<LintFormat, (text: string, root: string, base?: string, tool?: string) => Parsed> = { credo: parseCredo, eslint: parseEslint, biome: parseBiome, sarif: parseSarif, gitlab: parseGitlab }

/** The report format a lint source is read in: its own, else the one its tool's name gives. */
const formatOf = (s: LintSourceConfig): LintFormat => s.format ?? (s.tool as LintFormat)

/** The bbyu id a native rule maps to: the full name, or for Biome its last segment (`noFocusedTests`). */
export function mapRule(map: Record<string, string>, tool: string, rule: string): string | undefined {
  return map[rule] ?? (tool === 'biome' ? map[rule.split('/').pop()!] : undefined)
}

export interface SourceOutcome {
  tool: string
  ok: boolean
  /** Why it could not be used, when it could not. */
  warning: string | null
  mapped: number
  unmapped: number
  /** Files the tool covered, relative to the root. */
  covered: Set<string>
  /** The bbyu ids its map names: switched off where it covered a file. */
  ids: Set<string>
}

export interface NativeResult {
  diagnostics: MappedDiagnostic[]
  sources: SourceOutcome[]
}

export type Exec = (command: string, cwd: string) => { stdout: string; stderr: string; status: number | null }

/** Run a shell command and keep its output whatever the exit status: linters exit non-zero when they find something. */
export const shellExec: Exec = (command, cwd) => {
  try {
    return { stdout: execSync(command, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }), stderr: '', status: 0 }
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; status?: number | null }
    return { stdout: x.stdout ?? '', stderr: x.stderr ?? String(e), status: x.status ?? null }
  }
}

export interface CollectOptions {
  /** Report files by tool (`--lint-report eslint=out.json`), relative to the root. */
  reports?: Map<string, string>
  /** Run the configured sources that have no report. */
  run: boolean
  exec?: Exec
  /** Every project file, relative to the root: the default coverage of a source. */
  files: string[]
}

/** The lint sources in use: the configured ones, and one with defaults for each report of an unconfigured tool. */
function sourcesFor(config: BbyuConfig, reports: Map<string, string>): LintSourceConfig[] {
  const lint = config.lint_sources.filter((s) => s.kind === 'lint')
  const extra = [...reports.keys()].filter((t) => !lint.some((s) => s.tool === t)).map((tool): LintSourceConfig => ({ tool, kind: 'lint', cwd: '.', map: {}, files: [] }))
  return [...lint, ...extra]
}

/** Read every lint source: a report, or the configured command's output. */
export function collectNative(root: string, config: BbyuConfig, opts: CollectOptions): NativeResult {
  const reports = opts.reports ?? new Map<string, string>()
  const known = [...new Set([...LINT_TOOLS, ...config.lint_sources.filter((s) => s.kind === 'lint').map((s) => s.tool)])]
  for (const t of reports.keys()) if (!known.includes(t)) throw new LintSourceError(`--lint-report: unknown tool ${t} (expected one of: ${known.join(', ')})`)
  const out: NativeResult = { diagnostics: [], sources: [] }
  for (const s of sourcesFor(config, reports)) {
    const tool = s.tool
    const report = reports.get(tool)
    if (!report && !opts.run) continue
    const base = normalizePath(s.cwd)
    const map = { ...defaultMap(tool), ...s.map }
    const outcome: SourceOutcome = { tool, ok: false, warning: null, mapped: 0, unmapped: 0, covered: new Set(), ids: new Set(Object.values(map)) }
    out.sources.push(outcome)
    try {
      const text = report ? readReport(root, report, tool) : runSource(root, s, opts.exec ?? shellExec, withFiles(root, s, [...covered([], opts.files, s, base, toolLang(tool))]))
      const parsed = PARSERS[formatOf(s)](text, root, base, tool)
      for (const d of parsed.diagnostics) {
        const id = mapRule(map, tool, d.rule)
        if (id) out.diagnostics.push({ ...d, id })
        id ? outcome.mapped++ : outcome.unmapped++
      }
      outcome.covered = covered(parsed.files, opts.files, s, base, toolLang(tool))
      outcome.ok = true
    } catch (e) {
      if (!(e instanceof LintSourceError)) throw e
      outcome.warning = e.message.startsWith(tool) ? e.message : `${tool}: ${e.message}`
    }
  }
  return out
}

function readReport(root: string, file: string, tool: string): string {
  const abs = path.resolve(root, file)
  if (!existsSync(abs)) throw new LintSourceError(`${tool}: no report file ${file}`)
  return readFileSync(abs, 'utf8')
}

/** A path as one shell word. */
export const shellQuote = (p: string) => (/^[\w./@+=:-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`)

/**
 * Run one lint source in `dir` (an arm's tree) on `files`, relative to `dir`.
 * `{files}` in the command becomes those files relative to the source's cwd;
 * without it the command runs as written and its report is cut to `files`.
 * Every diagnostic is kept, mapped or not.
 */
export function runLintIn(dir: string, s: LintSourceConfig, files: string[], exec: Exec): NativeDiagnostic[] {
  const want = new Set(files)
  return PARSERS[formatOf(s)](runSource(dir, s, exec, withFiles(dir, s, files)), dir, normalizePath(s.cwd), s.tool).diagnostics.filter((d) => want.has(d.file))
}

/** One diagnostic per file a formatter would change: exit 1 means "not formatted", any other non-zero exit is a failure. */
export function runFormatIn(dir: string, s: LintSourceConfig, files: string[], exec: Exec): { file: string; message: string }[] {
  const cwd = path.resolve(dir, normalizePath(s.cwd))
  const out: { file: string; message: string }[] = []
  for (const f of files) {
    const arg = shellQuote(normalizePath(path.relative(cwd, path.resolve(dir, f))))
    const cmd = s.run!.includes('{file}') ? s.run!.replaceAll('{file}', arg) : `${s.run} ${arg}`
    const r = exec(cmd, cwd)
    if (r.status === 0) continue
    if (r.status !== 1) throw new LintSourceError(`${s.tool}: \`${cmd}\` exited ${r.status ?? 'on a signal'}${r.stderr.trim() ? `: ${r.stderr.trim().split('\n')[0]}` : ''}`)
    out.push({ file: f, message: `not formatted: \`${cmd}\` exited 1` })
  }
  return out
}

/**
 * A check judged by its exit code (`just lint`): one diagnostic when it fails.
 * A command that could not start (126, 127) or died on a signal says nothing
 * about the tree, and is an error.
 */
export function runCheckIn(dir: string, s: LintSourceConfig, files: string[], exec: Exec): { message: string }[] {
  const run = withFiles(dir, s, files)!
  note(`lint: ${s.tool}`)
  const r = exec(run, path.resolve(dir, normalizePath(s.cwd)))
  if (r.status === 0) return []
  if (r.status === null || r.status === 126 || r.status === 127) throw new LintSourceError(`${s.tool}: \`${s.run}\` ${r.status === null ? 'died on a signal' : `could not run (exit ${r.status})`}${r.stderr.trim() ? `: ${r.stderr.trim().split('\n')[0]}` : ''}`)
  return [{ message: `\`${s.run}\` failed` }]
}

/** The source with `{files}` in its command replaced by `files` (relative to the root), each relative to the source's cwd. */
function withFiles(root: string, s: LintSourceConfig, files: string[]): string | undefined {
  if (!s.run?.includes('{files}')) return s.run
  const cwd = path.resolve(root, normalizePath(s.cwd))
  const args = files.length ? files.map((f) => shellQuote(normalizePath(path.relative(cwd, path.resolve(root, f))))).join(' ') : '.'
  return s.run.replaceAll('{files}', args)
}

/** Run a source's command (`run`: its configured command with `{files}` filled in) and return what it printed; errors name the configured command. */
function runSource(root: string, s: LintSourceConfig, exec: Exec, run = s.run): string {
  if (!s.run || !run) throw new LintSourceError(`${s.tool}: no run command configured and no --lint-report given`)
  note(`lint: ${s.tool}`)
  const r = exec(run, path.resolve(root, normalizePath(s.cwd)))
  if (!r.stdout.trim()) throw new LintSourceError(`${s.tool}: \`${s.run}\` exited ${r.status ?? 'on a signal'} and printed no report${r.stderr.trim() ? `: ${r.stderr.trim().split('\n')[0]}` : ''}`)
  return r.stdout
}

/** Files a source covered: the ones its report names, and the project files its globs (default: its language) select under its cwd. */
function covered(reported: string[], files: string[], s: LintSourceConfig, base: string, lang: Lang | undefined): Set<string> {
  const prefix = base === '.' || base === '' ? '' : `${base.replace(/\/$/, '')}/`
  const out = new Set(reported)
  for (const f of files) {
    if (prefix && !f.startsWith(prefix)) continue
    const rel = f.slice(prefix.length)
    if (s.files.length ? matchAny(s.files, rel) : lang !== undefined && languageOf(f)?.lang === lang) out.add(f)
  }
  return out
}

/** True when a working source switched bbyu's own `rule` off for `file`. */
export function switchedOff(native: NativeResult, file: string, rule: string): boolean {
  const lang = languageOf(file)?.lang
  return native.sources.some((s) => s.ok && (toolLang(s.tool) ?? lang) === lang && s.ids.has(rule) && s.covered.has(file))
}

/** `--lint-report tool=file`, repeatable. */
export function parseReportArgs(values: string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const v of values) {
    const m = /^([a-z][\w-]*)=(.+)$/.exec(v)
    if (!m) throw new LintSourceError(`--lint-report expects <tool>=<file>, got ${v}`)
    out.set(m[1]!, m[2]!)
  }
  return out
}

/** One line per source for the end of a report: what was mapped, what was dropped, what failed. */
export function nativeSummary(native: NativeResult): string[] {
  return native.sources.map((s) => (s.ok ? `${s.tool}: ${s.mapped} diagnostic${s.mapped === 1 ? '' : 's'} mapped to bbyu rules, ${s.unmapped} unmapped and dropped` : `warning: ${s.warning}; bbyu's own rules stay on`))
}
