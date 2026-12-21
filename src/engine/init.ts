import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { git } from '../core/git.js'
import { findConfigFile } from '../core/config.js'
import { detectFrameworks, detectStarters, noteUnsupported, suitesOf, type DetectedSuite, type Framework, type Starter } from '../core/detect.js'

export { detectSuites, type DetectedSuite } from '../core/detect.js'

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

/** A suite `init` writes for a framework with no backend of its own: a command that writes JUnit XML with what the framework ships. */
export interface CommandSuite {
  name: string
  framework: string
  cwd: string
}

const REPORT = '{report_dir}/junit.xml'
const NODE_TEST = `node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${REPORT}`

/** Test commands that need nothing the project does not have; pytest's default JUnit family leaves out each test's file. */
const COMMANDS: Readonly<Record<string, string>> = {
  pytest: `pytest -o junit_family=xunit1 --junitxml=${REPORT}`,
  vitest: `npx vitest run --reporter=default --reporter=junit --outputFile.junit=${REPORT}`,
  'node-test': NODE_TEST,
}

/** One command suite per framework in COMMANDS and directory. */
export function commandSuites(frameworks: readonly Framework[]): CommandSuite[] {
  return frameworks
    .filter((f) => !f.supported && COMMANDS[f.name])
    .map((f) => ({ name: `${f.cwd === '.' ? '' : `${f.cwd.replace(/[^A-Za-z0-9]+/g, '-')}-`}${f.name}`, framework: f.name, cwd: f.cwd }))
}

function commandYaml(s: CommandSuite): string {
  const run = COMMANDS[s.framework]!
  return `  ${s.name}:\n    runner: command\n    cwd: ${s.cwd}\n    run: "${run}"\n    run_files: "${run} {files}"\n    report: "${REPORT}"\n    format: junit\n`
}

const STARTERS_SHOWN = 8

/** The project's own test commands as comments: which of them bbyu should run is a person's choice. */
function starterLines(starters: readonly Starter[]): string[] {
  const seen = new Map<string, string>()
  for (const s of starters) if (!seen.has(s.command)) seen.set(s.command, `${s.file}${s.line ? `:${s.line}` : ''}`)
  if (!seen.size) return []
  const all = [...seen]
  return [
    '# This project also starts tests with the commands below. To use one with bbyu,',
    '# make it write a JUnit report and give it a suite with `runner: command`',
    '# (docs/COMMANDS.md, "Your own test command").',
    ...all.slice(0, STARTERS_SHOWN).map(([c, at]) => `#   ${c}   (${at})`),
    ...(all.length > STARTERS_SHOWN ? [`#   and ${all.length - STARTERS_SHOWN} more`] : []),
  ]
}

export function starterConfig(suites: DetectedSuite[], commands: CommandSuite[] = [], starters: readonly Starter[] = []): string {
  const any = suites.length + commands.length > 0
  const body = any
    ? [...suites.map(suiteYaml), ...commands.map(commandYaml)].join('')
    : '  # example:\n  #   runner: command   # exunit | gdunit4 | playwright | command\n  #   cwd: .\n  #   run: "./run-tests.sh --junit {report_dir}/results.xml"\n  #   report: "{report_dir}/results.xml"\n  #   format: junit\n'
  return [
    '# bbyu config. Reference: docs/PLAN.md section 7.3.',
    ...starterLines(starters),
    any ? 'suites:' : 'suites: {}',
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
  /** Suites written with `runner: command`. */
  commands: CommandSuite[]
  exclude: string | null
}

export function initProject(root: string, opts: { local?: boolean; force?: boolean } = {}): InitResult {
  const existing = findConfigFile(root)
  const exclude = excludeLocally(root)
  if (existing && !opts.force) return { file: existing, written: false, suites: [], commands: [], exclude }
  const file = path.join(root, opts.local ? '.bbyu/config.yaml' : 'bbyu.config.yaml')
  const frameworks = detectFrameworks(root)
  const suites = suitesOf(frameworks)
  const commands = commandSuites(frameworks)
  noteUnsupported(frameworks, 'init')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, starterConfig(suites, commands, detectStarters(root)))
  return { file, written: true, suites, commands, exclude }
}
