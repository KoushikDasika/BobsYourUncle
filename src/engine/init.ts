import { type Dirent, appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { git } from '../core/git.js'
import { findConfigFile } from '../core/config.js'
import { noteGap } from '../core/gaps.js'

export interface DetectedSuite {
  name: string
  runner: 'exunit' | 'gdunit4' | 'playwright'
  cwd: string
}

const SKIP = new Set(['node_modules', '.git', '_build', 'deps', '.bbyu', '.bmu', 'dist', 'build', '.godot', 'vendor', 'test-results'])
const PW_CONFIGS = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']

/** Visit each directory up to `depth` down, skipping build output and dependencies, in name order. */
function eachDir(root: string, depth: number, visit: (dir: string, names: string[], rel: string) => void): void {
  const walk = (dir: string, d: number) => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    visit(dir, entries.map((e) => e.name), path.relative(root, dir).split(path.sep).join('/') || '.')
    if (d >= depth) return
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), d + 1)
    }
  }
  walk(root, 0)
}

/** Look for ExUnit, GdUnit4 and Playwright projects up to `depth` directories down. */
export function detectSuites(root: string, depth = 3): DetectedSuite[] {
  const found: DetectedSuite[] = []
  eachDir(root, depth, (dir, names, rel) => {
    const base = rel === '.' ? '' : rel.replace(/[^A-Za-z0-9]+/g, '-') + '-'
    if (names.includes('mix.exs') && existsSync(path.join(dir, 'test'))) found.push({ name: `${base}unit`, runner: 'exunit', cwd: rel })
    if (names.includes('project.godot') && existsSync(path.join(dir, 'addons', 'gdUnit4'))) found.push({ name: `${base}gdunit`, runner: 'gdunit4', cwd: rel })
    if (names.some((n) => PW_CONFIGS.includes(n))) found.push({ name: `${base}e2e`, runner: 'playwright', cwd: rel })
  })
  return found
}

/** JavaScript test runners bbyu has no runner for, by package name. */
const JS_RUNNERS = ['jest', 'vitest', 'mocha', 'ava', 'cypress', 'jasmine', 'tap', 'uvu']

/** A runner bbyu has no backend for, by the file that announces it. */
const RUNNER_FILES: readonly [runner: string, file: string][] = [
  ['pytest', 'pytest.ini'],
  ['pytest', 'conftest.py'],
  ['go-test', 'go.mod'],
  ['cargo-test', 'Cargo.toml'],
  ['rspec', '.rspec'],
  ['maven-surefire', 'pom.xml'],
  ['gradle-test', 'build.gradle'],
  ['gradle-test', 'build.gradle.kts'],
  ['dotnet-test', 'Directory.Build.props'],
]

function packageRunners(dir: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { dependencies?: object; devDependencies?: object }
    const deps = new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }))
    return JS_RUNNERS.filter((r) => deps.has(r))
  } catch {
    return []
  }
}

/** Test runners in the project that bbyu cannot run, named only from bbyu's own list (PLAN 14.2). */
export function detectForeignRunners(root: string, depth = 3): string[] {
  const found = new Set<string>()
  eachDir(root, depth, (dir, names) => {
    for (const [runner, file] of RUNNER_FILES) if (names.includes(file)) found.add(runner)
    if (names.includes('package.json')) for (const r of packageRunners(dir)) found.add(r)
    if (names.includes('project.godot') && existsSync(path.join(dir, 'addons', 'gut'))) found.add('gut')
  })
  return [...found].sort()
}

function suiteYaml(s: DetectedSuite): string {
  const head = `  ${s.name}:\n    runner: ${s.runner}\n    cwd: ${s.cwd}\n`
  switch (s.runner) {
    case 'exunit':
      return head + '    tests: ["test/**/*_test.exs"]\n    code: ["lib/**/*.ex"]\n'
    case 'gdunit4':
      return (
        head +
        '    # Check this command: it must write JUnit XML to the report path.\n' +
        '    run: "addons/gdUnit4/runtest.sh -a res://tests -rd {report_dir}"\n' +
        '    report: "{report_dir}/report_1/results.xml"\n' +
        '    format: junit\n' +
        '    tests: ["tests/**/*_test.gd"]\n' +
        '    code: ["scripts/**/*.gd"]\n' +
        '    layers: { unit: "tests/unit/**", integration: "tests/integration/**" }\n'
      )
    case 'playwright':
      return head + '    run: "npx playwright test"\n    format: playwright-json\n    tests: ["**/*.spec.{js,ts}"]\n'
  }
}

export function starterConfig(suites: DetectedSuite[]): string {
  const body = suites.length
    ? suites.map(suiteYaml).join('')
    : '  # example:\n  #   runner: command   # exunit | gdunit4 | playwright | command\n  #   cwd: .\n  #   run: "./run-tests.sh --junit {report_dir}/results.xml"\n  #   report: "{report_dir}/results.xml"\n  #   format: junit\n'
  return [
    '# bbyu config. Reference: docs/PLAN.md section 7.3.',
    suites.length ? 'suites:' : 'suites: {}',
    body.trimEnd(),
    'budgets: { small_ms: 100, medium_ms: 2000, top_percent: 1, slow_factor: 3 }',
    'ab: { reps: 5, max_load: 4.0, min_gain: 0.10 }',
    'mutate: { cap: 200, seed: 1 }',
    '# Off keeps bbyu deterministic: no model is ever asked.',
    'inference: off',
    '',
  ].join('\n')
}

/** Add `.bbyu/` to the repo's local exclude file. Returns the file written, or null outside git. */
export function excludeLocally(root: string, entry = '.bbyu/'): string | null {
  const rel = git(root, ['rev-parse', '--git-path', 'info/exclude'])
  if (!rel) return null
  const file = path.resolve(root, rel)
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (text.split('\n').some((l) => l.trim() === entry)) return file
  mkdirSync(path.dirname(file), { recursive: true })
  appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + entry + '\n')
  return file
}

export interface InitResult {
  file: string
  written: boolean
  suites: DetectedSuite[]
  exclude: string | null
}

export function initProject(root: string, opts: { local?: boolean; force?: boolean } = {}): InitResult {
  const existing = findConfigFile(root)
  const exclude = excludeLocally(root)
  if (existing && !opts.force) return { file: existing, written: false, suites: [], exclude }
  const file = path.join(root, opts.local ? '.bbyu/config.yaml' : 'bbyu.config.yaml')
  const suites = detectSuites(root)
  for (const r of detectForeignRunners(root)) noteGap('unsupported-runner', [r], r, 'found by bbyu init; no runner backend')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, starterConfig(suites))
  return { file, written: true, suites, exclude }
}
