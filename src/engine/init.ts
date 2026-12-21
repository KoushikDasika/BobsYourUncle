import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { git } from '../core/git.js'
import { findConfigFile } from '../core/config.js'
import { detectFrameworks, detectLintCommands, detectStarters, detectTools, noteUnsupported, suitesOf, type DetectedSuite, type Starter } from '../core/detect.js'
import { RUNNER_KINDS, type ToolRunner } from '../core/model.js'
import { TOOLS } from '../runners/tools.js'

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
    default:
      return `${head}    run: "${TOOLS[s.runner].run}"\n    tests: ${JSON.stringify(TOOL_TESTS[s.runner])}\n`
  }
}

/** Test files each runner collects by default, for the runners bbyu starts by name. */
export const TOOL_TESTS: Readonly<Record<ToolRunner, readonly string[]>> = {
  pytest: ['**/test_*.py', '**/*_test.py'],
  vitest: ['**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}'],
  jest: ['**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}', '**/__tests__/**/*.{js,jsx,ts,tsx}'],
  phpunit: ['tests/**/*Test.php'],
  'node-test': ['**/*.test.{js,mjs,cjs,ts,mts,cts}', '**/test/**/*.{js,mjs,cjs}'],
}

const STARTERS_SHOWN = 8

/** The project's own test commands as comments: which of them bbyu should run is a person's choice. */
function starterLines(starters: readonly Starter[]): string[] {
  const seen = new Map<string, string>()
  for (const s of starters) if (!seen.has(s.command)) seen.set(s.command, `${s.file}${s.line ? `:${s.line}` : ''}`)
  if (!seen.size) return []
  const all = [...seen]
  return [
    "# This project starts tests with the commands below. To use one, make it a suite's",
    '# `run` (docs/COMMANDS.md, "Your own test command").',
    ...all.slice(0, STARTERS_SHOWN).map(([c, at]) => `#   ${c}   (${at})`),
    ...(all.length > STARTERS_SHOWN ? [`#   and ${all.length - STARTERS_SHOWN} more`] : []),
  ]
}

/** How each linter bbyu reads by name prints its report. */
const LINT_RUN: Readonly<Record<string, string>> = { credo: 'mix credo --format json', eslint: 'npx eslint -f json {files}', biome: 'npx biome lint --reporter=json' }

/** The linters and lint commands found, as a commented `lint_sources`: which of them bbyu runs is a person's choice. */
export function lintLines(root: string): string[] {
  const dir = (file: string) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.')
  const tools = detectTools(root).filter((t) => t.kind === 'linter' && LINT_RUN[t.name])
  const entries = [
    ...tools.map((t) => `{ tool: ${t.name}, run: "${LINT_RUN[t.name]}"${dir(t.evidence.file) === '.' ? '' : `, cwd: ${dir(t.evidence.file)}`} }`),
    ...detectLintCommands(root).map((c) => `{ tool: ${c.command.split(' ').pop()!.replace(/[^A-Za-z0-9_-]/g, '-')}, kind: check, run: "${c.command}" }`),
  ]
  if (!entries.length) return []
  return [
    '# Lint commands found here. Uncomment the ones bbyu should run: `bbyu ab` then fails a',
    '# change that adds a lint error (docs/COMMANDS.md, "Native linters as sources").',
    '# lint_sources:',
    ...[...new Set(entries)].slice(0, STARTERS_SHOWN).map((e) => `#   - ${e}`),
  ]
}

export function starterConfig(suites: DetectedSuite[], starters: readonly Starter[] = [], lint: readonly string[] = []): string {
  const any = suites.length > 0
  const body = any
    ? suites.map(suiteYaml).join('')
    : `  # example:\n  # unit:\n  #   runner: pytest   # or ${RUNNER_KINDS.filter((k) => k !== 'pytest').join(', ')}\n  #   cwd: .\n  #   run: "just test"\n`
  return [
    '# bbyu config. Reference: docs/PLAN.md section 7.3.',
    ...starterLines(starters),
    any ? 'suites:' : 'suites: {}',
    body.trimEnd(),
    'budgets: { small_ms: 100, medium_ms: 2000, top_percent: 1, slow_factor: 3 }',
    'ab: { reps: 5, max_load: 4.0, min_gain: 0.05 }',
    'mutate: { cap: 200, seed: 1 }',
    ...lint,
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
  const frameworks = detectFrameworks(root)
  const suites = suitesOf(frameworks)
  noteUnsupported(frameworks, 'init')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, starterConfig(suites, detectStarters(root), lintLines(root)))
  return { file, written: true, suites, exclude }
}
