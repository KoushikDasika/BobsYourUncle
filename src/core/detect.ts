/**
 * What a repository holds, read from its files without running anything
 * (PLAN 14.1): the test frameworks, supported or not, with the evidence for
 * each; the suites bbyu would configure; how tests are started today; reports
 * already on disk; the native linters and mutation tools set up. `bbyu repo init`
 * and `bbyu triage` both read it, so they agree on the suites.
 */
import { type Dirent, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import type { ReportFormat, ToolRunner } from './model.js'
import { noteGap } from './gaps.js'

export type SupportedRunner = 'exunit' | 'gdunit4' | 'playwright' | ToolRunner

export interface DetectedSuite {
  name: string
  runner: SupportedRunner
  cwd: string
}

/** Where a fact came from: a file, relative to the root, and what in it. */
export interface Evidence {
  file: string
  what: string
}

export interface Framework {
  name: string
  supported: boolean
  /** The directory it was found in, relative to the root (`.` for the root). */
  cwd: string
  evidence: Evidence
}

export interface Starter {
  kind: 'ci' | 'just' | 'make' | 'npm' | 'script' | 'harness'
  file: string
  line: number | null
  command: string
}

export interface FoundReport {
  file: string
  format: ReportFormat
  bytes: number
  mtimeMs: number
}

export interface Tool {
  name: string
  kind: 'linter' | 'mutation'
  /** bbyu reads its output: `lint_sources` for a linter, `ingest --format` for a mutation tool. */
  ingested: boolean
  evidence: Evidence
}

export const DETECT_DEPTH = 5

// Fixtures and templates hold projects a test builds on, not suites of this repository.
const SKIP = new Set(['node_modules', '.git', '_build', 'deps', '.bbyu', '.bmu', 'dist', 'build', '.godot', 'vendor', 'test-results', 'playwright-report', '.elixir_ls', 'cover', 'coverage', 'tmp', 'fixtures', 'fixture', 'testdata', 'template', 'templates'])
const PW_CONFIGS = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']

const relOf = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/') || '.'
const join = (rel: string, name: string) => (rel === '.' ? name : `${rel}/${name}`)

/** Visit each directory up to `depth` down, skipping build output and dependencies, in name order. */
export function eachDir(root: string, depth: number, visit: (dir: string, names: string[], rel: string) => void): void {
  const walk = (dir: string, d: number) => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    visit(dir, entries.map((e) => e.name), relOf(root, dir))
    if (d >= depth) return
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), d + 1)
    }
  }
  walk(root, 0)
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function jsonOf<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

function packageDeps(dir: string): Set<string> {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { dependencies?: object; devDependencies?: object }
    return new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }))
  } catch {
    return new Set()
  }
}

/** JavaScript test runners bbyu has no runner for, by package name. */
const JS_RUNNERS = ['mocha', 'ava', 'cypress', 'jasmine', 'tap', 'uvu']

interface RunnerFile {
  name: string
  file: string
  has?: RegExp
}

/** Runners bbyu starts by name (src/runners/tools.ts), by the file that announces them; `has` narrows by content. */
const TOOL_FILES: readonly (RunnerFile & { name: ToolRunner })[] = [
  { name: 'pytest', file: 'pytest.ini' },
  { name: 'pytest', file: 'conftest.py' },
  { name: 'pytest', file: 'pyproject.toml', has: /^\[tool\.pytest|["']pytest\b|^pytest\s*=/m },
  { name: 'pytest', file: 'requirements.txt', has: /^pytest\b/m },
  { name: 'pytest', file: 'requirements-dev.txt', has: /^pytest\b/m },
  { name: 'phpunit', file: 'phpunit.xml' },
  { name: 'phpunit', file: 'phpunit.xml.dist' },
  { name: 'phpunit', file: 'composer.json', has: /"(phpunit\/phpunit|pestphp\/pest)"/ },
]

/** The first file per runner that announces it here. */
function filesHere(files: readonly RunnerFile[], dir: string, names: string[], rel: string): Framework[] {
  const out: Framework[] = []
  for (const r of files) {
    if (!names.includes(r.file) || out.some((f) => f.name === r.name)) continue
    if (r.has && !r.has.test(readText(path.join(dir, r.file)))) continue
    out.push({ name: r.name, supported: false, cwd: rel, evidence: { file: join(rel, r.file), what: r.has ? `${r.file} names ${r.name}` : r.file } })
  }
  return out
}

/** Vitest and Jest by dependency, `node --test` by script. */
function jsTools(dir: string, rel: string): Framework[] {
  const file = join(rel, 'package.json')
  const deps = packageDeps(dir)
  const out: Framework[] = (['jest', 'vitest'] as const).filter((r) => deps.has(r)).map((name) => ({ name, supported: true, cwd: rel, evidence: { file, what: `dependency ${name}` } }))
  const scripts = jsonOf<{ scripts?: Record<string, string> }>(path.join(dir, 'package.json'))?.scripts ?? {}
  const nodeTest = Object.entries(scripts).find(([, v]) => /\bnode\s+(?:[^|;&]*\s)?--test\b/.test(v))
  if (nodeTest) out.push({ name: 'node-test', supported: true, cwd: rel, evidence: { file, what: `script ${nodeTest[0]} runs node --test` } })
  return out
}

/** Runners bbyu has no backend for. */
const RUNNER_FILES: readonly RunnerFile[] = [
  { name: 'go-test', file: 'go.mod' },
  { name: 'cargo-test', file: 'Cargo.toml' },
  { name: 'rspec', file: '.rspec' },
  { name: 'rspec', file: 'Gemfile', has: /['"]rspec/ },
  { name: 'maven-surefire', file: 'pom.xml' },
  { name: 'gradle-test', file: 'build.gradle' },
  { name: 'gradle-test', file: 'build.gradle.kts' },
  { name: 'dotnet-test', file: 'Directory.Build.props' },
]

function supportedHere(dir: string, names: string[], rel: string): Framework[] {
  const out: Framework[] = []
  if (names.includes('mix.exs') && existsSync(path.join(dir, 'test'))) out.push({ name: 'exunit', supported: true, cwd: rel, evidence: { file: join(rel, 'mix.exs'), what: 'mix.exs with a test/ directory' } })
  if (names.includes('project.godot') && existsSync(path.join(dir, 'addons', 'gdUnit4'))) out.push({ name: 'gdunit4', supported: true, cwd: rel, evidence: { file: join(rel, 'addons/gdUnit4'), what: 'project.godot with addons/gdUnit4' } })
  const pw = names.find((n) => PW_CONFIGS.includes(n))
  if (pw) out.push({ name: 'playwright', supported: true, cwd: rel, evidence: { file: join(rel, pw), what: 'Playwright config' } })
  for (const f of filesHere(TOOL_FILES, dir, names, rel)) out.push({ ...f, supported: true })
  if (names.includes('package.json')) out.push(...jsTools(dir, rel))
  return out
}

function unsupportedHere(dir: string, names: string[], rel: string): Framework[] {
  const out = filesHere(RUNNER_FILES, dir, names, rel)
  if (names.includes('package.json')) {
    const deps = packageDeps(dir)
    for (const r of JS_RUNNERS) if (deps.has(r)) out.push({ name: r, supported: false, cwd: rel, evidence: { file: join(rel, 'package.json'), what: `dependency ${r}` } })
  }
  if (names.includes('project.godot') && existsSync(path.join(dir, 'addons', 'gut'))) out.push({ name: 'gut', supported: false, cwd: rel, evidence: { file: join(rel, 'addons/gut'), what: 'project.godot with addons/gut' } })
  return out
}

/** Every test framework up to `depth` directories down, supported or not, with the evidence. */
export function detectFrameworks(root: string, depth = DETECT_DEPTH): Framework[] {
  const found: Framework[] = []
  eachDir(root, depth, (dir, names, rel) => found.push(...supportedHere(dir, names, rel), ...unsupportedHere(dir, names, rel)))
  return found
}

const SUFFIX: Record<SupportedRunner, string> = { exunit: 'unit', gdunit4: 'gdunit', playwright: 'e2e', pytest: 'pytest', vitest: 'vitest', jest: 'jest', phpunit: 'phpunit', 'node-test': 'node-test' }

/** The suites bbyu would configure: one per supported framework. */
export function suitesOf(frameworks: readonly Framework[]): DetectedSuite[] {
  return frameworks
    .filter((f) => f.supported)
    .map((f) => {
      const runner = f.name as SupportedRunner
      const base = f.cwd === '.' ? '' : f.cwd.replace(/[^A-Za-z0-9]+/g, '-') + '-'
      return { name: `${base}${SUFFIX[runner]}`, runner, cwd: f.cwd }
    })
}

/** Look for projects with a runner bbyu starts up to `depth` directories down. */
export function detectSuites(root: string, depth = DETECT_DEPTH): DetectedSuite[] {
  return suitesOf(detectFrameworks(root, depth))
}

/** A runner bbyu cannot run is a gap (PLAN 14.2), once per runner name. */
export function noteUnsupported(frameworks: readonly Framework[], by: string): void {
  for (const name of new Set(frameworks.filter((f) => !f.supported).map((f) => f.name))) noteGap('unsupported-runner', [name], name, `found by bbyu ${by}; no runner backend`)
}

/** A command line that runs tests. */
const TEST_COMMAND = /\b(mix test|playwright test|pytest|go test|cargo test|rspec|jest|vitest|npm (run )?test|pnpm (run )?test|yarn test|phpunit|artisan test|pest|GdUnitCmdTool|gdUnit4|runtest\.sh|run\.sh)\b/

function ciStarters(root: string): Starter[] {
  const out: Starter[] = []
  const files: string[] = []
  const wf = path.join(root, '.github', 'workflows')
  if (existsSync(wf)) for (const f of readdirSync(wf).sort()) if (/\.ya?ml$/.test(f)) files.push(`.github/workflows/${f}`)
  if (existsSync(path.join(root, '.gitlab-ci.yml'))) files.push('.gitlab-ci.yml')
  for (const f of files) {
    readText(path.join(root, f))
      .split('\n')
      .forEach((l, i) => {
        // A step's `run:`, a script item, or a line of a `run: |` block; never a step's name.
        const command = l.replace(/^\s*(?:-\s*)?(?:(?:run|script):\s*)?/, '').trim()
        if (!/^(name|uses|with|if):/.test(command) && TEST_COMMAND.test(command)) out.push({ kind: 'ci', file: f, line: i + 1, command })
      })
  }
  return out
}

const RECIPE = /^(?:alias\s+)?([A-Za-z][\w:-]*)(?:\s+[^:=]*)?\s*:(?!=)|^alias\s+([\w-]+)\s*:=/

/** `just` recipes and `make` targets whose name says test, e2e, check or gate. */
function taskStarters(root: string): Starter[] {
  const out: Starter[] = []
  const justFiles = ['justfile', 'Justfile', '.justfile'].filter((f) => existsSync(path.join(root, f)))
  if (existsSync(path.join(root, 'just'))) for (const f of readdirSync(path.join(root, 'just')).sort()) if (f.endsWith('.just')) justFiles.push(`just/${f}`)
  const scan = (file: string, kind: 'just' | 'make') => {
    readText(path.join(root, file))
      .split('\n')
      .forEach((l, i) => {
        const m = RECIPE.exec(l)
        const name = m?.[1] ?? m?.[2]
        if (name && !name.startsWith('_') && /test|e2e|check|gate/i.test(name)) out.push({ kind, file, line: i + 1, command: `${kind} ${name}` })
      })
  }
  for (const f of justFiles) scan(f, 'just')
  if (existsSync(path.join(root, 'Makefile'))) scan('Makefile', 'make')
  return out
}


/** `just` recipes, `make` targets and npm scripts whose name says lint or format: commands a `kind: check` lint source can run. */
export function detectLintCommands(root: string): Starter[] {
  const out: Starter[] = []
  const named = (name: string) => /^(lint|fmt|format)([:_-]|$)/i.test(name)
  const scan = (file: string, kind: 'just' | 'make') => {
    readText(path.join(root, file))
      .split('\n')
      .forEach((l, i) => {
        const m = RECIPE.exec(l)
        const name = m?.[1] ?? m?.[2]
        if (name && named(name)) out.push({ kind, file, line: i + 1, command: `${kind} ${name}` })
      })
  }
  for (const f of ['justfile', 'Justfile', '.justfile']) if (existsSync(path.join(root, f))) scan(f, 'just')
  if (existsSync(path.join(root, 'Makefile'))) scan('Makefile', 'make')
  const scripts = jsonOf<{ scripts?: Record<string, string> }>(path.join(root, 'package.json'))?.scripts ?? {}
  for (const k of Object.keys(scripts)) if (named(k)) out.push({ kind: 'npm', file: 'package.json', line: null, command: `npm run ${k}` })
  return out
}

/** `package.json` test scripts and gate scripts, two directories down. */
function scriptStarters(root: string): Starter[] {
  const out: Starter[] = []
  eachDir(root, 2, (dir, names, rel) => {
    const scripts = names.includes('package.json') ? (jsonOf<{ scripts?: Record<string, string> }>(path.join(dir, 'package.json'))?.scripts ?? {}) : {}
    for (const [k, v] of Object.entries(scripts)) if (/test|e2e/i.test(k)) out.push({ kind: 'npm', file: join(rel, 'package.json'), line: null, command: `npm run ${k}: ${v}` })
    for (const n of names) if (/^(run-tests|test|gates?|.*-gate)\.sh$/.test(n)) out.push({ kind: 'script', file: join(rel, n), line: null, command: `bash ${join(rel, n)}` })
  })
  return out
}

/** HoorayHarness's verify commands (`hooray.json`) that run tests. */
function harnessStarters(root: string): Starter[] {
  const v = jsonOf<{ verify?: { commands?: unknown[]; e2e?: unknown[] } }>(path.join(root, 'hooray.json'))?.verify ?? {}
  return [...(v.commands ?? []), ...(v.e2e ?? [])].filter((c): c is string => typeof c === 'string' && TEST_COMMAND.test(c)).map((command) => ({ kind: 'harness', file: 'hooray.json', line: null, command }))
}

/** How the tests are started today, from CI, task runners, scripts and harness config. */
export function detectStarters(root: string): Starter[] {
  return [...ciStarters(root), ...taskStarters(root), ...scriptStarters(root), ...harnessStarters(root)]
}

const REPORT_SKIP = new Set(['node_modules', '.git', 'deps', '.bbyu', '.bmu', '.godot', 'vendor', '.elixir_ls', 'addons'])
const REPORT_DEPTH = 7
const REPORT_MAX_ENTRIES = 100_000
const REPORT_MAX_BYTES = 64 * 1024 * 1024

function head(file: string, bytes: number): string {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(bytes)
    return buf.subarray(0, readSync(fd, buf, 0, bytes, 0)).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function reportFormat(file: string, rel: string, size: number): ReportFormat | null {
  const name = path.basename(file)
  if (name === 'shard_times.txt') return 'shard-times'
  if (size > REPORT_MAX_BYTES) return null
  if (name.endsWith('.xml')) return /<testsuites?[\s>]/.test(head(file, 4096)) ? 'junit' : null
  if (name.endsWith('.json') && /(test-results|playwright-report|report|result|jest|vitest)/i.test(rel)) {
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8')) as { suites?: unknown; config?: unknown; testResults?: unknown; numTotalTests?: unknown }
      if (Array.isArray(doc.testResults) && doc.numTotalTests !== undefined) return 'jest-json'
      return Array.isArray(doc.suites) && doc.config ? 'playwright-json' : null
    } catch {
      return null
    }
  }
  return null
}

/** Reports in the formats bbyu ingests, tracked or not, newest first. Bounded: a huge tree is read in part. */
export function detectReports(root: string): FoundReport[] {
  const out: FoundReport[] = []
  let seen = 0
  const walk = (dir: string, d: number) => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++seen > REPORT_MAX_ENTRIES) return
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (d < REPORT_DEPTH && !REPORT_SKIP.has(e.name)) walk(p, d + 1)
      } else if (e.isFile() && /\.(xml|json)$|^shard_times\.txt$/.test(e.name)) {
        const st = statSync(p)
        const format = reportFormat(p, relOf(root, p), st.size)
        if (format) out.push({ file: relOf(root, p), format, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) })
      }
    }
  }
  walk(root, 0)
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file))
}

const LINTERS: readonly { name: string; files: RegExp; dep?: string; mix?: RegExp; ingested: boolean }[] = [
  { name: 'credo', files: /^\.credo\.exs$/, mix: /:credo\b/, ingested: true },
  { name: 'eslint', files: /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.\w+)?)$/, dep: 'eslint', ingested: true },
  { name: 'biome', files: /^biome\.jsonc?$/, dep: '@biomejs/biome', ingested: true },
  { name: 'gdlint', files: /^\.?gdlintrc$/, ingested: false },
]

const MUTATORS: readonly { name: string; files: RegExp; dep?: string; mix?: RegExp }[] = [
  { name: 'stryker', files: /^stryker\.conf\.(json|[cm]?[jt]s)$/, dep: '@stryker-mutator/core' },
  { name: 'muex', files: /^$/, mix: /:muex\b/ },
]

/** Native linters and mutation tools set up, up to `depth` directories down. */
export function detectTools(root: string, depth = DETECT_DEPTH): Tool[] {
  const out: Tool[] = []
  const add = (t: Tool) => {
    if (!out.some((x) => x.name === t.name && x.evidence.file === t.evidence.file)) out.push(t)
  }
  eachDir(root, depth, (dir, names, rel) => {
    const deps = names.includes('package.json') ? packageDeps(dir) : new Set<string>()
    const mix = names.includes('mix.exs') ? readText(path.join(dir, 'mix.exs')) : ''
    const all = [...LINTERS.map((l) => ({ ...l, kind: 'linter' as const })), ...MUTATORS.map((m) => ({ ...m, kind: 'mutation' as const, ingested: true }))]
    for (const t of all) {
      const file = names.find((n) => t.files.test(n))
      if (file) add({ name: t.name, kind: t.kind, ingested: t.ingested, evidence: { file: join(rel, file), what: 'config file' } })
      else if (t.dep && deps.has(t.dep)) add({ name: t.name, kind: t.kind, ingested: t.ingested, evidence: { file: join(rel, 'package.json'), what: `dependency ${t.dep}` } })
      else if (t.mix && t.mix.test(mix)) add({ name: t.name, kind: t.kind, ingested: t.ingested, evidence: { file: join(rel, 'mix.exs'), what: `dependency ${t.name}` } })
    }
  })
  return out
}

/** Languages by source file count, from a list of the project's files. */
const STACKS: readonly [lang: string, ext: RegExp, grammar: boolean][] = [
  ['elixir', /\.exs?$/, true],
  ['gdscript', /\.gd$/, true],
  ['javascript', /\.[cm]?jsx?$/, true],
  ['typescript', /\.[cm]?ts$/, true],
  ['tsx', /\.tsx$/, false],
  ['python', /\.py$/, false],
  ['go', /\.go$/, false],
  ['ruby', /\.rb$/, false],
  ['rust', /\.rs$/, false],
  ['java', /\.java$/, false],
  ['kotlin', /\.kts?$/, false],
  ['csharp', /\.cs$/, false],
  ['swift', /\.swift$/, false],
  ['php', /\.php$/, false],
  ['c-cpp', /\.(c|cc|cpp|h|hpp)$/, false],
]

export interface Stack {
  lang: string
  files: number
  /** bbyu ships a grammar and rules for it. */
  grammar: boolean
}

export function detectStacks(files: readonly string[]): Stack[] {
  const out: Stack[] = []
  const counted = files.filter((f) => !/(^|\/)(node_modules|deps|_build|vendor|addons|\.godot)\//.test(f) && !f.endsWith('.d.ts'))
  for (const [lang, ext, grammar] of STACKS) {
    const n = counted.filter((f) => ext.test(f)).length
    if (n) out.push({ lang, files: n, grammar })
  }
  return out.sort((a, b) => b.files - a.files || a.lang.localeCompare(b.lang))
}
