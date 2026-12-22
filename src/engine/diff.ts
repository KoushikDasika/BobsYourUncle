import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig, SuiteConfig } from '../core/config.js'
import { defaultBase, git } from '../core/git.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { fileHash } from '../core/hash.js'
import { freeFile, freeFiles, isTestPath, languageOf, parseSource } from '../lang/source.js'
import { listFiles } from '../mutate/generate.js'
import { godotRoot, gdscriptRefs } from '../mutate/map.js'
import { assertingHelpers } from '../rules/common.js'
import { elixirIsAssert } from '../rules/elixir.js'
import { gdscriptIsAssert } from '../rules/gdscript.js'
import { playwrightIsAssert } from '../rules/playwright.js'
import { fileView, type TestView } from '../rules/testview.js'
import type { Diagnostic, ParsedFile } from '../rules/types.js'
import { weakened, type CodeMap, type TestFileChange, type WeakenedEvent } from '../rules/weakened.js'
import { createWorktree, removeWorktree } from '../runners/worktree.js'
import { Store } from '../store/db.js'
import type { Exec } from '../ingest/lint.js'
import type { AxisResult } from './axes.js'
import { measureLintAxis } from './laxis.js'
import { lintProject, testFiles } from './lint.js'

/**
 * `bbyu change diff [ref]`: the verdict on a change. The tree as it is now (working
 * tree, uncommitted edits included) against `ref`, by default the merge base
 * with the default branch.
 */

export class DiffError extends Error {}

export interface SuiteSeconds {
  suite: string
  /** Seconds the change adds to one run of the suite: new tests, plus changed tests' growth, minus deleted tests. */
  seconds: number
  new: { tests: number; measured: number; seconds: number }
  changed: { tests: number; measured: number; seconds: number }
  deleted: { tests: number; measured: number; seconds: number }
}

export interface DiffFinding {
  rule: string
  file: string
  line: number
  column: number
  level: string
  severity: string
  message: string
  fix: string
}

export interface NewTestKills {
  suite: string
  file: string
  test: string
  /** Mutants on the changed lines this test kills. */
  kills: number
  /** Of those, the ones no other test kills. */
  unique: number
}

export interface DiffReport {
  version: 1
  /** The ref as given, or `merge-base`. */
  base: string
  /** The commit compared against. */
  commit: string
  tests: string[]
  code: string[]
  seconds: SuiteSeconds[]
  findings: DiffFinding[]
  weakened: WeakenedEvent[]
  /** Null when no mutant set covers the changed code. */
  kills: NewTestKills[] | null
  /** L: new diagnostics from the configured lint sources on the changed test files. */
  lint: AxisResult
  /** Per new or changed test: the latest flake hunt of this version of its file, or null when none ran. */
  flakes: DiffFlake[]
}

export interface DiffFlake {
  suite: string
  file: string
  test: string
  hunt: {
    class: string
    finding: string
    provoked: boolean
    /** Failures under the repro condition, when a class was named. */
    tally: { k: number; n: number } | null
    condition: string | null
    observations: number
    /** The fail rate a clean hunt rules out. */
    floor: number
    /** Failures in the hunt's baseline runs. */
    baseline: { k: number; n: number }
  } | null
}

interface Entry {
  status: 'A' | 'M' | 'D'
  before: string | null
  after: string | null
}

const IS_ASSERT = { elixir: elixirIsAssert, gdscript: gdscriptIsAssert, javascript: playwrightIsAssert }

function gitOrThrow(root: string, args: string[]): string {
  const out = git(root, args)
  if (out === null) throw new DiffError(`git ${args[0]} failed`)
  return out
}

/** Files that differ between `commit` and the working tree, renames paired, untracked files included. */
/** Files changed from `commit` to the working tree, or to commit `to` (a snapshot of it). */
function changedFiles(root: string, commit: string, to?: string): Entry[] {
  const raw = gitOrThrow(root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', commit, ...(to ? [to] : []), '--']).split('\0')
  const out: Entry[] = []
  for (let i = 0; i < raw.length && raw[i]; ) {
    const st = raw[i++]!
    if (st.startsWith('R') || st.startsWith('C')) {
      const [from, to] = [raw[i++]!, raw[i++]!]
      out.push({ status: 'M', before: st.startsWith('R') ? from : null, after: to })
      if (st.startsWith('C')) out[out.length - 1]!.status = 'A'
      continue
    }
    const f = raw[i++]!
    out.push(st === 'A' ? { status: 'A', before: null, after: f } : st === 'D' ? { status: 'D', before: f, after: null } : { status: 'M', before: f, after: f })
  }
  if (!to) for (const f of (git(root, ['ls-files', '--others', '--exclude-standard', '-z']) ?? '').split('\0').filter(Boolean)) out.push({ status: 'A', before: null, after: f })
  // bbyu's own state is never part of the change.
  return out.filter((e) => !/^\.bbyu\//.test((e.after ?? e.before)!))
}

function showAt(root: string, commit: string, file: string): string | null {
  return git(root, ['show', `${commit}:${file}`])
}

/** The suite a test file belongs to: its `cwd` holds it and its `tests` globs (or the test-path convention) match. */
function suiteOf(file: string, config: BbyuConfig): string | null {
  for (const [name, s] of Object.entries(config.suites)) {
    const rel = relToSuite(file, s)
    if (rel !== null && (s.tests.length ? matchAny(s.tests, rel) : isTestPath(rel))) return name
  }
  return null
}

function relToSuite(file: string, s: SuiteConfig): string | null {
  const prefix = s.cwd === '.' || s.cwd === '' ? '' : `${normalizePath(s.cwd).replace(/\/$/, '')}/`
  return !prefix || file.startsWith(prefix) ? file.slice(prefix.length) : null
}

// ---------------------------------------------------------------- mapping tests to code

const stripElixir = (src: string) => src.replace(/"(?:[^"\\\n]|\\.)*"|#[^\n]*/g, (m) => (m.startsWith('#') ? '' : '""'))

/** Elixir modules a test refers to, `alias` expanded. */
function elixirModules(src: string): string[] {
  const code = stripElixir(src)
  const aliases = new Map<string, string>()
  for (const m of code.matchAll(/\balias\s+([A-Z][\w.]*)(?:\.\{([^}]*)\})?(?:\s*,\s*as:\s*([A-Z]\w*))?/g)) {
    if (m[2]) for (const part of m[2].split(',').map((x) => x.trim()).filter(Boolean)) aliases.set(part.split('.').pop()!, `${m[1]}.${part}`)
    else aliases.set(m[3] ?? m[1]!.split('.').pop()!, m[1]!)
  }
  const out = new Set<string>()
  for (const m of code.matchAll(/(?<![\w.])([A-Z]\w*(?:\.[A-Z]\w*)*)/g)) {
    const [head, ...rest] = m[1]!.split('.')
    const full = aliases.has(head!) ? [aliases.get(head!)!, ...rest].join('.') : m[1]!
    out.add(full)
  }
  return [...out]
}

/** Vendored and generated trees: never the code a test maps to. */
const SKIP = /(^|\/)(addons|node_modules|deps|_build|\.godot)\//

const JS_EXT = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '/index.js', '/index.ts']

class CodeIndex {
  private modules: Map<string, string> | null = null
  private classes = new Map<string, Map<string, string>>()
  constructor(
    private readonly root: string,
    private readonly files: Set<string>,
    private readonly text: (f: string) => string | null,
    private readonly isTest: (f: string) => boolean,
  ) {}

  private elixir(): Map<string, string> {
    if (this.modules) return this.modules
    this.modules = new Map()
    for (const f of [...this.files].filter((x) => /\.exs?$/.test(x) && !this.isTest(x) && !SKIP.test(x)).sort()) {
      for (const m of stripElixir(this.text(f) ?? '').matchAll(/\bdefmodule\s+([A-Z][\w.]*)/g)) if (!this.modules.has(m[1]!)) this.modules.set(m[1]!, f)
    }
    return this.modules
  }

  /** `class_name` to file, for the scripts of one Godot project (its `addons/` left out). */
  private gdClasses(res: string): Map<string, string> {
    const hit = this.classes.get(res)
    if (hit) return hit
    const out = new Map<string, string>()
    const under = (f: string) => res === '' || f.startsWith(`${res}/`)
    for (const f of [...this.files].filter((x) => x.endsWith('.gd') && under(x) && !SKIP.test(x.slice(res ? res.length + 1 : 0))).sort()) {
      const m = /^\s*class_name\s+([A-Za-z_]\w*)/m.exec(this.text(f) ?? '')
      if (m && !out.has(m[1]!)) out.set(m[1]!, f)
    }
    this.classes.set(res, out)
    return out
  }

  /** Files a test file refers to directly. */
  refs(file: string, src: string): string[] {
    const lang = languageOf(file)?.lang
    if (lang === 'elixir') {
      const mods = this.elixir()
      return elixirModules(src).flatMap((m) => (mods.has(m) ? [mods.get(m)!] : []))
    }
    if (lang === 'gdscript') {
      const res = normalizePath(path.relative(this.root, godotRoot(path.join(this.root, path.dirname(file)))))
      return gdscriptRefs(src, this.gdClasses(res), (r) => normalizePath(path.posix.join(res === '' ? '' : res, r)))
    }
    if (lang === 'javascript') {
      const out: string[] = []
      for (const m of src.matchAll(/(?:from\s+|require\(\s*|import\(\s*)['"](\.[^'"]+)['"]/g)) {
        const base = normalizePath(path.posix.join(path.posix.dirname(file), m[1]!))
        const hit = JS_EXT.map((e) => base + e).find((c) => this.files.has(c))
        if (hit) out.push(hit)
      }
      return out
    }
    return []
  }

  /** Non-test files a test file reaches, following references through test support files. */
  map(file: string, src: string): string[] {
    const out = new Set<string>()
    const seen = new Set([file])
    const queue: [string, string][] = [[file, src]]
    while (queue.length) {
      const [f, s] = queue.shift()!
      for (const r of this.refs(f, s)) {
        if (seen.has(r)) continue
        seen.add(r)
        if (!this.isTest(r)) out.add(r)
        else {
          const t = this.text(r)
          if (t !== null) queue.push([r, t])
        }
      }
    }
    return [...out].sort()
  }
}

// ---------------------------------------------------------------- the report

function resolveCommit(root: string, ref?: string): string {
  if (git(root, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new DiffError('bbyu change diff needs a git repository')
  const commit = ref ? git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) : defaultBase(root)
  if (!commit) throw new DiffError(ref ? `no such commit: ${ref}` : 'no base commit: name a ref')
  return commit
}

const pathOf = (e: Entry) => (e.after ?? e.before)!

/** The change split into test files and code, with the index that maps one to the other. */
interface Split {
  tests: Entry[]
  code: Entry[]
  working: Set<string>
  changedCode: Set<string>
  index: CodeIndex
}

export const isTestFile = (f: string, config: BbyuConfig) => testFiles([f], config).length > 0 || isTestPath(f)

/** A test file, or a helper beside the specs (`e2e/serve.js`): it supports the tests and is not the code under test. */
export const isSupportFile = (f: string, config: BbyuConfig) => isTestFile(f, config) || (languageOf(f)?.lang === 'javascript' && /(^|\/)(e2e|tests?|__tests__)\//.test(f))

function split(root: string, config: BbyuConfig, commit: string, to?: string): Split {
  const entries = changedFiles(root, commit, to)
  const isTest = (f: string) => isTestFile(f, config)
  const isSupport = (f: string) => isSupportFile(f, config)
  const tests = entries.filter((e) => isTest(pathOf(e)) && languageOf(pathOf(e)))
  const code = entries.filter((e) => !isTest(pathOf(e)))
  const working = new Set(listFiles(root))
  const oldText = new Map<string, string | null>()
  const textOf = (f: string) => {
    if (working.has(f) && existsSync(path.join(root, f))) return readFileSync(path.join(root, f), 'utf8')
    if (!oldText.has(f)) oldText.set(f, showAt(root, commit, f))
    return oldText.get(f)!
  }
  const deleted = code.filter((e) => e.status === 'D').map((e) => e.before!)
  const index = new CodeIndex(root, new Set([...working, ...deleted]), textOf, isSupport)
  return { tests, code, working, changedCode: new Set(code.flatMap((e) => [e.before, e.after]).filter((x): x is string => !!x)), index }
}

/** Each changed test file at both ends, with the code it maps to. */
async function testChanges(root: string, commit: string, s: Split, due: () => void = () => {}): Promise<TestFileChange[]> {
  const out: TestFileChange[] = []
  for (const e of s.tests) {
    due()
    const beforeText = e.before ? showAt(root, commit, e.before) : null
    const afterText = e.after ? readFileSync(path.join(root, e.after), 'utf8') : null
    const before = beforeText !== null ? await parseSource(e.before!, beforeText) : null
    const after = afterText !== null ? await parseSource(e.after!, afterText) : null
    const mapped = s.index.map(e.before ?? e.after!, beforeText ?? afterText ?? '')
    const code: CodeMap = { mapped, remaining: mapped.filter((f) => s.working.has(f) && existsSync(path.join(root, f))), changed: mapped.filter((f) => s.changedCode.has(f)) }
    out.push({ before, after, code, assertingHelpers: helpersFor(after) })
  }
  return out
}

/** L between `commit` (in a worktree of its own, made only when a source is configured) and the working tree. */
function lintAxis(root: string, config: BbyuConfig, commit: string, s: Split, exec?: Exec): AxisResult {
  const before = s.tests.map((e) => e.before).filter((f): f is string => !!f)
  const after = s.tests.map((e) => e.after).filter((f): f is string => !!f)
  const evaluate = (dir: string) => measureLintAxis(config.lint_sources, { dir, files: before }, { dir: root, files: after }, exec).evaluate({ suite: '', a: { reps: [] }, b: { reps: [] } })
  if (!config.lint_sources.length || !s.tests.length) return evaluate(root)
  const dir = createWorktree(root, commit, `diff-${process.pid}`)
  try {
    return evaluate(dir)
  } finally {
    removeWorktree(root, dir)
  }
}

export async function diffReport(root: string, config: BbyuConfig, ref?: string, opts: { exec?: Exec } = {}): Promise<DiffReport> {
  const commit = resolveCommit(root, ref)
  const s = split(root, config, commit)
  const changes = await testChanges(root, commit, s)
  const events = weakened(changes, await suiteExcludes(root, config))
  const findings = await newFindings(root, config, changes)
  const store = existsSync(path.join(root, '.bbyu', 'bbyu.db')) ? new Store(root) : null
  try {
    const views = changes.map((c) => ({ file: (c.after ?? c.before)!.path, suite: suiteOf((c.after ?? c.before)!.path, config), before: c.before ? fileView(c.before).cases : [], after: c.after ? fileView(c.after).cases : [] }))
    return {
      version: 1,
      base: ref ?? 'merge-base',
      commit,
      tests: s.tests.map(pathOf).sort(),
      code: s.code.map(pathOf).sort(),
      seconds: store ? suiteSeconds(store, config, commit, views) : [],
      findings,
      weakened: events,
      kills: store ? newTestKills(root, store, config, commit, views, [...s.changedCode].filter((f) => s.working.has(f))) : null,
      lint: lintAxis(root, config, commit, s, opts.exec),
      flakes: diffFlakes(root, store, config, views),
    }
  } finally {
    store?.close()
    freeChanges(changes)
  }
}

export interface GuardResult {
  findings: DiffFinding[]
  weakened: WeakenedEvent[]
}

/**
 * The part of the verdict an agent needs after each edit: new tier-0 findings
 * and weakened tests from `commit` to the working tree, whose snapshot `to`
 * is when given. Throws GuardTimeout at the next step once `deadline` passes.
 */
export async function guard(root: string, config: BbyuConfig, commit: string, opts: { to?: string; deadline?: number; hiding?: boolean } = {}): Promise<GuardResult> {
  const { to, deadline } = opts
  const due = () => {
    if (deadline !== undefined && Date.now() >= deadline) throw new GuardTimeout()
  }
  due()
  const s = split(root, config, commit, to)
  const changes = await testChanges(root, commit, s, due)
  try {
    due()
    const events = weakened(changes, await suiteExcludes(root, config), { hiding: !!opts.hiding })
    due()
    return { findings: await newFindings(root, config, changes), weakened: events }
  } finally {
    freeChanges(changes)
  }
}

const freeChanges = (changes: TestFileChange[]) => freeFiles(changes.flatMap((c) => [c.before, c.after]))

/** The guard ran past its deadline; the caller hands it to the background. */
export class GuardTimeout extends Error {}

/** For each of `files`, the test files in the working tree that reach it. */
export function testsFor(root: string, config: BbyuConfig, files: string[]): Map<string, string[]> {
  const working = new Set(listFiles(root))
  const read = (f: string) => (working.has(f) ? readFileSync(path.join(root, f), 'utf8') : null)
  const index = new CodeIndex(root, working, read, (f) => isSupportFile(f, config))
  const wanted = new Set(files.map(normalizePath))
  const out = new Map([...wanted].map((f) => [f, [] as string[]]))
  for (const t of [...working].filter((f) => isTestFile(f, config) && languageOf(f)).sort()) {
    for (const hit of index.map(t, read(t) ?? '')) out.get(hit)?.push(t)
  }
  return out
}

function helpersFor(file: ParsedFile | null): Set<string> {
  return file ? assertingHelpers(file, IS_ASSERT[file.lang]) : new Set()
}

/** Tags each Elixir suite's `test_helper.exs` already excludes. */
async function suiteExcludes(root: string, config: BbyuConfig): Promise<Set<string>> {
  const out = new Set<string>()
  const dirs = new Set(['', ...Object.values(config.suites).map((s) => (s.cwd === '.' ? '' : normalizePath(s.cwd)))])
  for (const d of dirs) {
    const f = path.posix.join(d, 'test/test_helper.exs')
    if (!existsSync(path.join(root, f))) continue
    const parsed = await parseSource(f, readFileSync(path.join(root, f), 'utf8'))
    if (!parsed) continue
    for (const k of fileView(parsed).excludes.keys()) out.add(k)
    freeFile(parsed)
  }
  return out
}

/** Diagnostics on the changed test files, each with the value the base version had for it; null when the base had none. */
async function changedDiagnostics(root: string, config: BbyuConfig, changes: TestFileChange[]): Promise<{ d: Diagnostic; was: number | null }[]> {
  const after = new Map(changes.filter((c) => c.after).map((c) => [c.after!.path, c.after!.text]))
  const before = new Map(changes.filter((c) => c.before).map((c) => [c.before!.path, c.before!.text]))
  if (!after.size) return []
  const renamed = new Map(changes.filter((c) => c.before && c.after).map((c) => [c.before!.path, c.after!.path]))
  const subject = (d: Diagnostic, file: string) => d.subject.replace(`|${d.file}|`, `|${file}|`)
  const old = before.size ? (await lintProject(root, config, { sources: before })).diagnostics : []
  const known = new Map<string, number>()
  for (const d of old) known.set(subject(d, renamed.get(d.file) ?? d.file), d.value)
  return (await lintProject(root, config, { sources: after })).diagnostics.map((d) => ({ d, was: known.get(d.subject) ?? null }))
}

const diffFinding = (d: Diagnostic): DiffFinding => ({ rule: d.rule, file: d.file, line: d.start.line, column: d.start.column, level: d.level, severity: d.severity, message: d.message, fix: d.fix })

/** Diagnostics on the changed test files that the base version did not have. */
async function newFindings(root: string, config: BbyuConfig, changes: TestFileChange[]): Promise<DiffFinding[]> {
  return (await changedDiagnostics(root, config, changes)).filter((x) => x.was === null).map((x) => diffFinding(x.d))
}

/** A finding the change added, or one it made worse: `was` is the value it had at the base. */
export interface GateFinding extends DiffFinding {
  value: number
  was: number | null
}

export interface GateResult {
  /** The test files the change touched. */
  tests: string[]
  findings: GateFinding[]
  weakened: WeakenedEvent[]
}

/**
 * What a gate asks of a change, from `commit` to the working tree, with no
 * store: the tier-0 findings it added or made worse on the test files it
 * touched, and the tests it weakened. Findings the base already had are not
 * the change's, however many there are.
 */
export async function gate(root: string, config: BbyuConfig, commit: string): Promise<GateResult> {
  const s = split(root, config, commit)
  const changes = await testChanges(root, commit, s)
  try {
    const events = weakened(changes, await suiteExcludes(root, config))
    const found = (await changedDiagnostics(root, config, changes)).filter((x) => x.was === null || x.d.value > x.was)
    return { tests: s.tests.map(pathOf).sort(), findings: found.map((x) => ({ ...diffFinding(x.d), value: x.d.value, was: x.was })), weakened: events }
  } finally {
    freeChanges(changes)
  }
}

// ---------------------------------------------------------------- the ledger and the kill matrix

interface CaseViews {
  file: string
  suite: string | null
  before: TestView[]
  after: TestView[]
}

interface Measured {
  id: number
  file: string
  name: string
  seconds: number
}

/** The file a ledger row names matches a repository path when one ends with the other at a path boundary. */
function sameFile(repoPath: string, ledgerFile: string): boolean {
  const a = normalizePath(repoPath)
  const b = normalizePath(ledgerFile)
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

/** Seconds per test, summed over projects, from the suite's latest runs (or the runs at `commit`). */
function measured(store: Store, suite: string, commit: string | null): Measured[] {
  const runs = commit
    ? (store.db.prepare("SELECT id FROM runs WHERE suite = ? AND commit_sha = ? AND purpose = 'suite' ORDER BY id DESC LIMIT 3").all(suite, commit) as { id: number }[])
    : (store.db.prepare("SELECT id FROM runs WHERE suite = ? AND purpose = 'suite' ORDER BY id DESC LIMIT 3").all(suite) as { id: number }[])
  if (!runs.length) return []
  const rows = store.db
    .prepare(`SELECT t.id, t.file, t.name, r.run_id, SUM(r.seconds) AS seconds FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id IN (${runs.map(() => '?').join(',')}) GROUP BY t.id, r.run_id`)
    .all(...runs.map((r) => r.id)) as { id: number; file: string; name: string; run_id: number; seconds: number }[]
  const per = new Map<string, { id: number; file: string; name: string; byRun: Map<number, number> }>()
  for (const r of rows) {
    const key = `${r.file}\0${r.name}`
    const e = per.get(key) ?? { id: Number(r.id), file: r.file, name: r.name, byRun: new Map() }
    e.byRun.set(r.run_id, (e.byRun.get(r.run_id) ?? 0) + r.seconds)
    per.set(key, e)
  }
  return [...per.values()].map((e) => ({ id: e.id, file: e.file, name: e.name, seconds: median([...e.byRun.values()]) }))
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

const secondsOf = (rows: Measured[], file: string, name: string) => {
  const hits = rows.filter((r) => r.name === name && sameFile(file, r.file))
  return hits.length ? hits.reduce((a, r) => a + r.seconds, 0) : null
}

const round = (x: number) => Math.round(x * 1000) / 1000

function suiteSeconds(store: Store, config: BbyuConfig, commit: string, views: CaseViews[]): SuiteSeconds[] {
  const out: SuiteSeconds[] = []
  for (const suite of Object.keys(config.suites).sort()) {
    const mine = views.filter((v) => v.suite === suite)
    if (!mine.length) continue
    const now = measured(store, suite, null)
    const then = measured(store, suite, commit)
    const s: SuiteSeconds = { suite, seconds: 0, new: { tests: 0, measured: 0, seconds: 0 }, changed: { tests: 0, measured: 0, seconds: 0 }, deleted: { tests: 0, measured: 0, seconds: 0 } }
    for (const v of mine) {
      for (const a of v.after) {
        const b = v.before.find((x) => x.name === a.name)
        if (!b) {
          s.new.tests++
          const t = secondsOf(now, v.file, a.name)
          if (t !== null) {
            s.new.measured++
            s.new.seconds += t
          }
        } else if (b.text !== a.text) {
          s.changed.tests++
          const [t1, t0] = [secondsOf(now, v.file, a.name), secondsOf(then, v.file, b.name)]
          if (t1 !== null && t0 !== null) {
            s.changed.measured++
            s.changed.seconds += t1 - t0
          }
        }
      }
      for (const b of v.before.filter((x) => !v.after.some((a) => a.name === x.name))) {
        s.deleted.tests++
        const t = secondsOf(then.length ? then : now, v.file, b.name)
        if (t !== null) {
          s.deleted.measured++
          s.deleted.seconds -= t
        }
      }
    }
    for (const k of ['new', 'changed', 'deleted'] as const) s[k].seconds = round(s[k].seconds)
    s.seconds = round(s.new.seconds + s.changed.seconds + s.deleted.seconds)
    out.push(s)
  }
  return out
}

/** New-side line ranges `git diff -U0` reports for a file. */
function changedLines(root: string, commit: string, file: string): [number, number][] {
  const out: [number, number][] = []
  for (const m of (git(root, ['diff', '-U0', '--no-ext-diff', commit, '--', file]) ?? '').matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1])
    const n = m[2] === undefined ? 1 : Number(m[2])
    if (n > 0) out.push([start, start + n - 1])
  }
  // An untracked file is all new.
  if (!out.length && git(root, ['ls-files', '--error-unmatch', '--', file]) === null) out.push([1, Number.MAX_SAFE_INTEGER])
  return out
}

function newTestKills(root: string, store: Store, config: BbyuConfig, commit: string, views: CaseViews[], changedCode: string[]): NewTestKills[] | null {
  const out: NewTestKills[] = []
  let covered = false
  for (const suite of Object.keys(config.suites).sort()) {
    const s = config.suites[suite]!
    const sets = store.db.prepare('SELECT id FROM mutant_sets WHERE suite = ? ORDER BY id DESC').all(suite) as { id: number }[]
    if (!sets.length) continue
    // Mutant files are relative to the suite's cwd.
    const lines = new Map(changedCode.flatMap((f) => (relToSuite(f, s) === null ? [] : [[relToSuite(f, s)!, changedLines(root, commit, f)] as const])))
    const mutants = store.db
      .prepare(`SELECT m.id, m.file, m.line FROM mutants m WHERE m.set_id IN (${sets.map(() => '?').join(',')}) AND m.waived_reason IS NULL`)
      .all(...sets.map((x) => x.id)) as { id: number; file: string; line: number | null }[]
    const onChange = new Set(mutants.filter((m) => lines.get(m.file)?.some(([a, b]) => m.line === null || (m.line >= a && m.line <= b))).map((m) => Number(m.id)))
    if (!onChange.size) continue
    covered = true
    const kills = store.db.prepare('SELECT mutant_id, test_id FROM kills WHERE killed = 1 AND test_id IS NOT NULL').all() as { mutant_id: number; test_id: number }[]
    const killers = new Map<number, Set<number>>()
    for (const k of kills) if (onChange.has(Number(k.mutant_id))) killers.set(Number(k.mutant_id), (killers.get(Number(k.mutant_id)) ?? new Set()).add(Number(k.test_id)))
    const tests = store.db.prepare('SELECT id, file, name FROM tests WHERE suite = ?').all(suite) as { id: number; file: string; name: string }[]
    for (const v of views.filter((x) => x.suite === suite)) {
      for (const a of v.after.filter((c) => !v.before.some((b) => b.name === c.name))) {
        const ids = new Set(tests.filter((t) => t.name === a.name && sameFile(v.file, t.file)).map((t) => Number(t.id)))
        if (!ids.size) continue
        let mine = 0
        let unique = 0
        for (const ks of killers.values()) {
          if (![...ks].some((k) => ids.has(k))) continue
          mine++
          if ([...ks].every((k) => ids.has(k))) unique++
        }
        out.push({ suite, file: v.file, test: a.name, kills: mine, unique })
      }
    }
  }
  return covered ? out : null
}

/** A hunt result as the probe record keeps it: only the fields the diff reads. */
interface HuntRecord {
  test: string
  file: string
  finding: string
  class: string
  provoked: boolean
  tally: { k: number; n: number } | null
  condition: { label: string } | null
  observations: number
  floor: number
  baseline: { k: number; n: number }
  hash?: string | null
}

/** For each new or changed test, the latest hunt of its file as it is now. */
function diffFlakes(root: string, store: Store | null, config: BbyuConfig, views: CaseViews[]): DiffFlake[] {
  const out: DiffFlake[] = []
  const records = new Map<string, HuntRecord[]>()
  const huntsOf = (suite: string) => {
    if (!records.has(suite)) {
      const rows = store ? (store.db.prepare("SELECT record FROM probes WHERE kind='flake' AND suite=? ORDER BY id DESC").all(suite) as { record: string }[]) : []
      records.set(suite, rows.flatMap((r) => (JSON.parse(r.record) as { results: HuntRecord[] }).results))
    }
    return records.get(suite)!
  }
  for (const v of views) {
    const sc = v.suite ? config.suites[v.suite] : undefined
    const rel = sc ? relToSuite(v.file, sc) : null
    if (!v.suite || rel === null) continue
    const hash = fileHash(path.join(root, v.file))
    for (const a of v.after.filter((c) => v.before.find((b) => b.name === c.name)?.text !== c.text)) {
      const h = huntsOf(v.suite).find((r) => r.file === rel && r.hash === hash && (r.test === r.file || r.test === `${rel} › ${a.name}` || r.test.startsWith(`${rel} › ${a.name} [`)))
      out.push({
        suite: v.suite,
        file: v.file,
        test: a.name,
        hunt: h ? { class: h.class, finding: h.finding, provoked: h.provoked, tally: h.tally, condition: h.condition?.label ?? null, observations: h.observations, floor: h.floor, baseline: h.baseline } : null,
      })
    }
  }
  return out
}

// ---------------------------------------------------------------- text

const signed = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)} s`

export function formatDiff(r: DiffReport): string {
  const out: string[] = [`bbyu change diff against ${r.base === 'merge-base' ? 'the merge base' : r.base} (${r.commit.slice(0, 7)}): ${r.tests.length} test file${r.tests.length === 1 ? '' : 's'}, ${r.code.length} code file${r.code.length === 1 ? '' : 's'} changed`]
  for (const s of r.seconds) {
    const parts = [`${s.new.tests} new (${s.new.measured} measured)`, `${s.changed.tests} changed (${s.changed.measured} measured at both ends)`, `${s.deleted.tests} deleted`]
    out.push(`seconds: ${s.suite} ${signed(s.seconds)} per run; ${parts.join(', ')}`)
  }
  if (!r.seconds.length) out.push('seconds: no ledger for the changed tests (run `bbyu suite run`)')
  out.push(`new findings: ${r.findings.length}`)
  for (const f of r.findings) out.push(`  ${f.file}:${f.line}  ${f.severity}  ${f.rule}  ${f.message}`, `    fix: ${f.fix}`)
  out.push(`weakened: ${r.weakened.length}`)
  for (const w of r.weakened) out.push(`  ${w.file}:${w.line}  ${w.severity}  ${w.kind}  ${w.message}`, `    fix: ${w.fix}`)
  if (r.kills === null) out.push('new tests against mutants: no mutant set covers the changed code (run `bbyu quality mutate`)')
  else {
    out.push(`new tests against mutants: ${r.kills.length}`)
    for (const k of r.kills) out.push(`  ${k.file} ${k.test}: ${k.unique ? `kills ${k.unique} mutant${k.unique === 1 ? '' : 's'} on the changed lines that no other test kills` : k.kills ? `kills ${k.kills} mutant${k.kills === 1 ? '' : 's'} on the changed lines, all killed by other tests too` : 'kills no mutant on the changed lines'}`)
  }
  out.push(...lintLines(r.lint), ...flakeLines(r.flakes))
  return out.join('\n') + '\n'
}

const pct = (x: number) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`

function flakeVerdict(h: DiffFlake['hunt']): string {
  if (!h || !h.observations) return `not hunted${h ? ": the hunt's budget ran out first" : ''} (bbyu flake hunt --changed)`
  if (h.class !== 'unknown') return `${h.class}${h.provoked ? ' (provoked)' : ''}, fails ${h.tally?.k ?? 0}/${h.tally?.n ?? 0} under ${h.condition}; bbyu flake repro ${h.finding}`
  if (h.baseline.k) return `hunted: failed ${h.baseline.k}/${h.baseline.n} in the baseline, and no perturbation separated it`
  return `hunted, no flake in ${h.observations} runs (a fail rate above ${pct(h.floor)} would have shown)`
}

function flakeLines(fs: DiffFlake[]): string[] {
  if (!fs.length) return []
  return [
    `flake hunt: ${fs.length} new or changed test${fs.length === 1 ? '' : 's'}`,
    ...fs.map((f) => `  ${f.file} › ${f.test}: ${flakeVerdict(f.hunt)}`),
  ]
}

function lintLines(l: AxisResult): string[] {
  const state = !l.measured ? l.summary : l.ok ? `ok, ${l.summary}` : `LOST, ${l.summary}`
  return [`lint (L): ${state}`, ...l.items.map((it) => `  ${it}`)]
}

