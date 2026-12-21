import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { findConfigFile, type BbyuConfig } from '../core/config.js'
import { defaultBase } from '../core/git.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { autoloadsOf, buildIndex, followable, importedNames, resPath, type GodotProject } from '../lang/index.js'
import { foreignTestLanguage, freeFile, isTestPath, languageOf, mapFiles, parseSource, releaseNodes } from '../lang/source.js'
import { grammarDigest, hasSyntaxError, walk as walkTree } from '../lang/treesitter.js'
import { noteGap } from '../core/gaps.js'
import { isToolRunner } from '../core/model.js'
import { allows } from '../rules/suppress.js'
import { byPosition, lintParsed, settingsFor } from '../rules/engine.js'
import { IDIOMS, RULE_NEED } from '../rules/idioms.js'
import { META } from '../rules/registry.js'
import { nativeSummary, switchedOff, type NativeResult } from '../ingest/lint.js'
import type { LintResult } from '../rules/format.js'
import type { Diagnostic, ParsedFile } from '../rules/types.js'
import { listFiles } from '../mutate/generate.js'
import { collectQuarantines, isoDay, quarantineDiagnostics, type Quarantine } from './quarantine.js'

/**
 * `bbyu lint` and `bbyu finding scan`: find the files, read and parse them, build the
 * project index, and run the pure engine. Needs no store and writes nothing;
 * what it cannot handle it notes as a gap (src/core/gaps.ts) for the CLI to record.
 */

export class LintError extends Error {}

export interface LintOptions {
  /** Files or directories, relative to the root. Empty: every test file the config or the defaults name. */
  paths?: string[]
  /** Only files changed against the merge-base with the default branch. */
  changed?: boolean
  /** Lint this text as the file `filename` instead of reading the disk. */
  stdin?: { text: string; filename: string }
  /** Lint these files with these texts instead of what is on disk: `bbyu change diff` lints the base version this way. */
  sources?: Map<string, string>
  /** Parsed files to reuse across calls (`bbyu gap selftest` lints one changed file many times). Files in `sources` are always parsed afresh. */
  cache?: Map<string, ParsedFile | null>
  /** Native linter diagnostics (`collectNative`): mapped ones join the result, and switch bbyu's own rule off where their tool covered the file. */
  native?: NativeResult
  /** Today as `YYYY-MM-DD`, for the `quarantine` rule's expiry check; the clock's date when omitted. */
  today?: string
}

const SKIP_DIRS = new Set(['node_modules', 'deps', '_build', '.git', '.bbyu', 'addons', '.godot'])

function walk(root: string, dir: string, out: string[]): void {
  for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, dir ? `${dir}/${e.name}` : e.name, out)
    } else if (e.isFile()) out.push(dir ? `${dir}/${e.name}` : e.name)
  }
}

/** Every file in the project, from git when it is a repository, else from the disk. */
export function projectFiles(root: string): string[] {
  const listed = listFiles(root)
  if (listed.length) return listed
  const out: string[] = []
  walk(root, '', out)
  return out.sort()
}

/** Test files a suite names: its `tests` globs under its `cwd`, and a Playwright suite's config. */
function suiteFiles(files: string[], config: BbyuConfig): string[] | null {
  // A suite of a runner bbyu has no rules for says nothing about which files to lint.
  const suites = Object.values(config.suites).filter((s) => !isToolRunner(s.runner))
  if (!suites.length) return null
  const out = new Set<string>()
  for (const s of suites) {
    const prefix = s.cwd === '.' || s.cwd === '' ? '' : `${normalizePath(s.cwd).replace(/\/$/, '')}/`
    for (const f of files) {
      if (prefix && !f.startsWith(prefix)) continue
      const rel = f.slice(prefix.length)
      if (!languageOf(f)) continue
      if ((s.tests.length && matchAny(s.tests, rel)) || (!s.tests.length && isTestPath(rel)) || (s.runner === 'playwright' && /playwright\.config\.[cm]?[jt]s$/.test(rel))) out.add(f)
      else if (isTestPath(rel) && /(^|\/)(support|helpers?)\//.test(rel)) out.add(f)
    }
  }
  return [...out].sort()
}

/** The test files among `files`: the suites' `tests` globs, else the conventional test paths. */
export function testFiles(files: string[], config: BbyuConfig): string[] {
  return suiteFiles(files, config) ?? files.filter((f) => isTestPath(f))
}

function changedSinceBase(root: string): string[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const base = defaultBase(root)
  if (!base) throw new LintError('--changed needs a git repository with a main or master branch')
  const tracked = git(['diff', '--name-only', base]).split('\n').filter(Boolean)
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  return [...new Set([...tracked, ...untracked])].filter((f) => existsSync(path.join(root, f))).sort()
}

/** The files to lint, relative to the root. */
export function lintTargets(root: string, config: BbyuConfig, opts: LintOptions): string[] {
  if (opts.changed) return changedSinceBase(root).filter((f) => isTestPath(f))
  if (opts.paths?.length) {
    const out = new Set<string>()
    for (const p of opts.paths) {
      const abs = path.resolve(root, p)
      if (!existsSync(abs)) throw new LintError(`no such file or directory: ${p}`)
      const rel = normalizePath(path.relative(root, abs))
      if (statSync(abs).isDirectory()) {
        const inside = (f: string) => rel === '' || f.startsWith(`${rel}/`)
        let found = listFiles(root).filter(inside)
        if (!found.length) {
          found = []
          walk(root, rel, found)
        }
        for (const f of found) if (isTestPath(f)) out.add(f)
      } else if (languageOf(rel)) out.add(rel)
    }
    return [...out].sort()
  }
  return testFiles(projectFiles(root), config)
}

/** Godot projects (directories with `project.godot`) above the GDScript files, with their autoloads. */
function godotProjects(root: string, files: string[]): GodotProject[] {
  const out = new Map<string, GodotProject>()
  for (const f of files.filter((x) => x.endsWith('.gd'))) {
    for (let dir = path.posix.dirname(f); ; dir = path.posix.dirname(dir)) {
      const d = dir === '.' ? '' : dir
      if (out.has(d)) break
      const p = path.join(root, d, 'project.godot')
      if (existsSync(p)) {
        out.set(d, { root: d, autoloads: autoloadsOf(readFileSync(p, 'utf8')) })
        break
      }
      if (dir === '.' || dir === '/') break
    }
  }
  return [...out.values()]
}

/** The layer a file sits in, from the suites' `layers` globs. */
export function layerOf(file: string, config: BbyuConfig): string | undefined {
  for (const s of Object.values(config.suites)) {
    const prefix = s.cwd === '.' || s.cwd === '' ? '' : `${normalizePath(s.cwd).replace(/\/$/, '')}/`
    if (prefix && !file.startsWith(prefix)) continue
    const rel = file.slice(prefix.length)
    for (const [layer, glob] of Object.entries(s.layers)) if (matchAny([glob], rel)) return layer
  }
  return undefined
}

const JS_EXT = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '/index.js', '/index.ts']

async function readParsed(root: string, file: string, config: BbyuConfig, cache: Map<string, ParsedFile | null>, sources?: Map<string, string>): Promise<ParsedFile | null> {
  if (cache.has(file)) return cache.get(file)!
  const text = sources?.get(file) ?? readFileSync(path.join(root, file), 'utf8')
  const parsed = await parseSource(file, text, layerOf(file, config))
  cache.set(file, parsed)
  if (parsed && hasSyntaxError(parsed.root)) {
    noteParseError(parsed)
    releaseNodes(parsed)
  }
  return parsed
}

/** A file the shipped grammar could not parse cleanly: rules still ran, but on a tree with error nodes. */
function noteParseError(file: ParsedFile): void {
  const grammar = languageOf(file.path)?.grammar
  if (!grammar) return
  let first = ''
  walkTree(file.root, (n) => {
    if (first) return false
    if (n.isError || n.isMissing) first = n.parent?.type ?? 'root'
    return undefined
  })
  noteGap('parse-error', [file.lang, grammar], file.lang, `grammar tree-sitter-${grammar} ${grammarDigest(grammar)}; first error under ${first || 'unknown'}`)
}

/** Suppressions marked `fp:` are false positives from the field (PLAN 14.2); the reason stays in the file. */
function noteFalsePositives(parsed: readonly ParsedFile[]): void {
  for (const f of parsed) {
    // Most files hold no suppression: do not walk them for it.
    if (!f.text.includes('bbyu:allow')) continue
    for (const a of allows(f)) if (META.has(a.rule) && /^fp:/i.test(a.reason)) noteGap('rule-false-positive', [a.rule, f.lang], f.lang, 'suppression marked fp:')
    releaseNodes(f)
  }
}

/** Test files in languages bbyu has no rules for, counted per language. */
export function noteForeignTests(root: string, files = projectFiles(root)): void {
  const counts = new Map<string, number>()
  for (const f of files) {
    const lang = foreignTestLanguage(f)
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1)
  }
  for (const [lang, n] of counts) noteGap('unsupported-language', [lang], lang, `${n} test file${n === 1 ? '' : 's'} not linted`)
}

/** The caller's parse cache without the files `sources` replaces; a fresh one when there is none. */
function sharedCache(shared: Map<string, ParsedFile | null> | undefined, sources: Map<string, string> | undefined): Map<string, ParsedFile | null> {
  if (!shared) return new Map()
  if (!sources) return shared
  const out = new Map(shared)
  for (const f of sources.keys()) out.delete(f)
  return out
}

/** Lint the project, or the given files. Same tree and config, same result. */
export async function lintProject(root: string, config: BbyuConfig, opts: LintOptions = {}): Promise<LintResult> {
  const stdinFile = opts.stdin ? normalizePath(path.relative(root, path.resolve(root, opts.stdin.filename))) : null
  const sources = opts.sources ?? (opts.stdin ? new Map([[stdinFile!, opts.stdin.text]]) : undefined)
  const targets = sources ? [...sources.keys()].sort() : lintTargets(root, config, opts)
  const cache = sharedCache(opts.cache, sources)
  try {
    return await lintWith(root, config, opts, sources, targets, cache)
  } finally {
    // The caller's cache keeps its trees; the ones parsed for this call alone go.
    for (const [f, p] of cache) if (p && opts.cache?.get(f) !== p) freeFile(p)
  }
}

async function lintWith(root: string, config: BbyuConfig, opts: LintOptions, sources: Map<string, string> | undefined, targets: string[], cache: Map<string, ParsedFile | null>): Promise<LintResult> {
  const godot = godotProjects(root, targets)
  const parsed: ParsedFile[] = []
  for (const t of targets) {
    const p = await readParsed(root, t, config, cache, sources)
    if (p) parsed.push(p)
  }
  const indexed = await indexFiles(root, config, parsed, godot, cache, sources)
  const code = await codeFiles(root, config, indexed, godot, cache, sources)
  const index = buildIndex(indexed, godot, code)
  const today = opts.today ?? isoDay(Date.now())
  const own = mapFiles(parsed, (f) => lintParsed(f, { ...config, today }, index)).flat()
  noteFalsePositives(parsed)
  // Quarantine budgets and config entries need the whole project.
  const whole = !sources && !opts.paths?.length && !opts.changed
  if (whole) noteForeignTests(root)
  const q = whole ? projectQuarantines(root, config, parsed, today) : null
  if (q) own.push(...q.diagnostics)
  const extra = q ? { quarantines: q.list } : {}
  if (!opts.native) return { files: parsed.length, diagnostics: own.sort(byPosition), ...extra }
  const native = opts.native
  const kept = own.filter((d) => !switchedOff(native, d.file, d.rule))
  const diagnostics = [...kept, ...nativeDiagnostics(native, new Set(parsed.map((f) => f.path)), config)].sort(byPosition)
  return { files: parsed.length, diagnostics, native: nativeSummary(native), ...extra }
}

function projectQuarantines(root: string, config: BbyuConfig, parsed: ParsedFile[], today: string): { list: Quarantine[]; diagnostics: Diagnostic[] } {
  const file = findConfigFile(root)
  const rel = file ? normalizePath(path.relative(root, file)) : 'bbyu.config.yaml'
  const list = collectQuarantines(parsed, config, today, rel)
  return { list, diagnostics: quarantineDiagnostics(list, config, rel, file ? readFileSync(file, 'utf8') : '') }
}

/** Mapped native diagnostics on the linted files, as bbyu diagnostics at the level the config gives their bbyu rule. */
function nativeDiagnostics(native: NativeResult, files: Set<string>, config: BbyuConfig): Diagnostic[] {
  const out: Diagnostic[] = []
  const seen = new Map<string, number>()
  for (const d of native.diagnostics) {
    const lang = languageOf(d.file)?.lang
    if (!files.has(d.file) || !lang) continue
    const s = settingsFor(d.file, config).get(d.id)
    if (!s || s.level === 'off') continue
    const need = RULE_NEED[d.id]?.[lang]
    const base = `${d.id}|${d.file}|${d.tool}:${d.rule}|${d.message.replace(/\s+/g, ' ').slice(0, 80)}`
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    out.push({
      rule: d.id,
      file: d.file,
      start: d.start,
      end: d.end,
      message: d.message,
      fix: need ? `Do what ${d.tool}'s \`${d.rule}\` asks, in this stack's form: ${IDIOMS[need][lang].form}.` : `Do what ${d.tool}'s \`${d.rule}\` asks.`,
      level: s.level,
      severity: META.get(d.id)!.severity,
      subject: n ? `${base}#${n}` : base,
      value: 1,
      source: d.tool,
      native: d.rule,
    })
  }
  return out
}

/** Targets, the project files they import (transitively), and Elixir test support modules. */
async function indexFiles(root: string, config: BbyuConfig, targets: ParsedFile[], godot: GodotProject[], cache: Map<string, ParsedFile | null>, sources?: Map<string, string>): Promise<ParsedFile[]> {
  const out = new Map(targets.map((t) => [t.path, t]))
  const queue = [...targets]
  const bases = new Set<string>()
  for (const t of targets) {
    const m = t.lang === 'elixir' ? /^((?:.*?\/)?test)\//.exec(t.path) : null
    if (m) bases.add(m[1])
  }
  for (const base of [...bases].sort()) {
    const dir = `${base}/support`
    if (!existsSync(path.join(root, dir))) continue
    const found: string[] = []
    walk(root, dir, found)
    for (const f of found.filter((x) => /\.exs?$/.test(x)).sort()) {
      const p = await readParsed(root, f, config, cache, sources)
      if (p && !out.has(f)) {
        out.set(f, p)
        queue.push(p)
      }
    }
  }
  while (queue.length) {
    const f = queue.shift()!
    for (const next of followable(f, godot)) {
      const hit = (f.lang === 'javascript' ? JS_EXT.map((e) => next + e) : [next]).find((c) => languageOf(c) && (sources?.has(c) || (existsSync(path.join(root, c)) && statSync(path.join(root, c)).isFile())))
      if (!hit || out.has(hit)) continue
      const p = await readParsed(root, hit, config, cache, sources)
      if (p) {
        out.set(hit, p)
        queue.push(p)
      }
    }
  }
  return [...out.values()]
}

/** `MyApp.HTTPClient` to `my_app/http_client`, as `Macro.underscore` and the `lib/` layout convention name it. */
export function underscore(module: string): string {
  return module
    .split('.')
    .map((part) => part.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase())
    .join('/')
}

/** `class_name` declarations in a Godot project's scripts, read by pattern without parsing. */
function godotClasses(root: string, project: GodotProject, files: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const prefix = project.root ? `${project.root}/` : ''
  for (const f of files) {
    if (!f.endsWith('.gd') || !f.startsWith(prefix) || /(^|\/)(addons|\.godot)\//.test(f.slice(prefix.length))) continue
    const m = /^class_name\s+([A-Za-z_]\w*)/m.exec(readFileSync(path.join(root, f), 'utf8'))
    if (m && !out.has(m[1])) out.set(m[1], f)
  }
  return out
}

/**
 * The code under test the indexed files name but do not import by path: an
 * Elixir module at `lib/<underscored name>.ex` under the Mix project, and a
 * GDScript `class_name` anywhere in the Godot project. These feed the
 * constants `change-detector` compares with; they are not walked further.
 */
async function codeFiles(root: string, config: BbyuConfig, indexed: ParsedFile[], godot: GodotProject[], cache: Map<string, ParsedFile | null>, sources?: Map<string, string>): Promise<ParsedFile[]> {
  const have = new Set(indexed.map((f) => f.path))
  const classes = new Map<string, Map<string, string>>()
  const classesOf = (project: GodotProject) => {
    if (!classes.has(project.root)) classes.set(project.root, godotClasses(root, project, projectFiles(root)))
    return classes.get(project.root)!
  }
  const wanted = new Set(indexed.flatMap((f) => namedCode(f, godot, classesOf)))
  const out: ParsedFile[] = []
  for (const f of [...wanted].sort()) {
    if (have.has(f) || !(sources?.has(f) || existsSync(path.join(root, f)))) continue
    const p = await readParsed(root, f, config, cache, sources)
    if (p) out.push(p)
  }
  return out
}

/** Code files one indexed file names by module or class. */
function namedCode(f: ParsedFile, godot: GodotProject[], classesOf: (p: GodotProject) => Map<string, string>): string[] {
  const names = importedNames(f, godot).filter((n) => /^[A-Z]/.test(n))
  if (!names.length) return []
  if (f.lang === 'elixir') {
    const mix = /^((?:.*?\/)?)test\//.exec(f.path)?.[1]
    return mix === undefined ? [] : names.map((n) => `${mix}lib/${underscore(n)}.ex`)
  }
  const project = f.lang === 'gdscript' ? godot.find((g) => resPath(f.path, [g]) !== null) : undefined
  if (!project) return []
  const classes = classesOf(project)
  return names.filter((n) => classes.has(n)).map((n) => classes.get(n)!)
}
