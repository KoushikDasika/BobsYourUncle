import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { git } from '../core/git.js'
import { findConfigFile } from '../core/config.js'
import { detectFrameworks, noteUnsupported, suitesOf, type DetectedSuite } from '../core/detect.js'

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
  const frameworks = detectFrameworks(root)
  const suites = suitesOf(frameworks)
  noteUnsupported(frameworks, 'init')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, starterConfig(suites))
  return { file, written: true, suites, exclude }
}
