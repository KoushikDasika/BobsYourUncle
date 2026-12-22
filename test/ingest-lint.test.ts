import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { bbyu } from './helpers/cli.js'
import { tempDir, tempRepo } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { ConfigError, parseConfig } from '../src/core/config.js'
import { collectNative, mapRule, parseBiome, parseCredo, parseEslint, parseGitlab, parseSarif, shellExec, type Exec } from '../src/ingest/lint.js'
import { lintLines } from '../src/engine/init.js'
import { lintProject, projectFiles } from '../src/engine/lint.js'
import { measureLintAxis, newItems } from '../src/engine/laxis.js'
import { parseArm, runExperiment, type RepRunner } from '../src/engine/ab.js'
import { diffReport } from '../src/engine/diff.js'
import { Store } from '../src/store/db.js'
import type { Axis } from '../src/engine/axes.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const fixture = (name: string) => readFileSync(path.join(REPO, 'test/fixtures/lint', name), 'utf8')
const E2E = 'test/fixtures/rules/e2e'

/** A stand-in for `eslint -f json <files>` that flags each `waitForTimeout` line. It reads files and spawns nothing. */
function fakeEslint(calls: string[] = []): Exec {
  return (command, cwd) => {
    calls.push(command)
    const files = command.split(' ').slice(3)
    const report = files.map((f) => ({
      filePath: path.join(cwd, f),
      messages: readFileSync(path.join(cwd, f), 'utf8')
        .split('\n')
        .flatMap((l, i) => (l.includes('waitForTimeout') ? [{ ruleId: 'playwright/no-wait-for-timeout', line: i + 1, column: l.indexOf('waitForTimeout') + 1, message: 'Unexpected use of page.waitForTimeout().', severity: 1 }] : [])),
    }))
    return { stdout: JSON.stringify(report), stderr: '', status: report.some((r) => r.messages.length) ? 1 : 0 }
  }
}

const ESLINT_SOURCE = 'lint_sources:\n  - { tool: eslint, run: "eslint -f json {files}" }\n'

describe('native report parsers', () => {
  it('reads a real Credo report, keeping each check name, with paths relative to the source cwd', () => {
    const p = parseCredo(fixture('credo.json'), REPO, 'test/fixtures/lint')
    expect(p.files).toEqual(['test/fixtures/lint/test/my_app/sleepy_test.exs'])
    expect(p.diagnostics.map((d) => `${d.start.line} ${d.rule}`).sort()).toEqual([
      '2 Credo.Check.Refactor.PassAsyncInTestCases',
      '2 HoorayHarness.Infra.Credo.TestAsyncCheck',
      '5 HoorayHarness.Infra.Credo.NoApplicationPutEnvInTests',
      '6 LexCredo.Check.Warning.NoProcessSleepInTests',
      '8 Credo.Check.Warning.IoInspect',
      '9 HoorayHarness.Infra.Credo.TestMapKeyAssertionCheck',
    ])
    expect(p.diagnostics.every((d) => d.tool === 'credo')).toBe(true)
  })

  it('reads a real ESLint report, naming every linted file, clean ones included', () => {
    const p = parseEslint(fixture('eslint.json'), REPO)
    expect(p.files).toEqual([`${E2E}/clean.spec.js`, `${E2E}/notes.spec.js`, `${E2E}/skipped.spec.js`])
    expect(p.diagnostics.map((d) => `${path.basename(d.file)}:${d.start.line} ${d.rule}`)).toEqual(['notes.spec.js:9 playwright/no-wait-for-timeout', 'notes.spec.js:9 no-magic-numbers', 'skipped.spec.js:4 playwright/no-skipped-test'])
  })

  it('reads the Biome JSON shape and skips a diagnostic with no file', () => {
    const p = parseBiome(fixture('biome.json'), REPO)
    expect(p.diagnostics.map((d) => `${path.basename(d.file)}:${d.start.line}:${d.start.column} ${d.rule}`)).toEqual(['skipped.spec.js:4:6 lint/suspicious/noSkippedTests', 'notes.spec.js:9:29 lint/style/noMagicNumbers'])
    expect(mapRule({ noSkippedTests: 'skipped' }, 'biome', 'lint/suspicious/noSkippedTests')).toBe('skipped')
    expect(mapRule({ noSkippedTests: 'skipped' }, 'eslint', 'lint/suspicious/noSkippedTests')).toBeUndefined()
  })

  it('keeps what a linter prints when it exits non-zero, as linters do when they find something', () => {
    expect(shellExec(`node -e "process.stdout.write('[]')"`, REPO)).toEqual({ stdout: '[]', stderr: '', status: 0 })
    expect(shellExec(`node -e "process.stdout.write('[1]'); process.stderr.write('found 1'); process.exit(1)"`, REPO)).toEqual({ stdout: '[1]', stderr: 'found 1', status: 1 })
  })

  it('finds the report after the lines a tool prints first, brackets in log lines included', () => {
    const noisy = `Compiling 663 files (.ex)\n\n15:45:04.374 [debug] system prompt assembly: input=7108 characters\nGenerated hooray_harness app\n${fixture('credo.json')}`
    expect(parseCredo(noisy, REPO, 'test/fixtures/lint').diagnostics).toHaveLength(6)
  })

  it('names the tool when its output is not a report', () => {
    expect(() => parseEslint('Segmentation fault', REPO)).toThrow(/^eslint printed no JSON report$/)
    expect(() => parseCredo('{"issues": [', REPO)).toThrow(/^credo printed output that is not a JSON report/)
    expect(() => parseBiome('{"summary": {}}', REPO)).toThrow('biome: the report has no `diagnostics` list')
  })
})

describe('bbyu lint with native sources', () => {
  it('reports one sleep for one waitForTimeout under the ESLint name, and counts what it dropped', async () => {
    const r = await bbyu(REPO, 'lint', E2E, '--lint-report', 'eslint=test/fixtures/lint/eslint.json', '--format', 'json')
    const out = JSON.parse(r.stdout) as { diagnostics: { rule: string; file: string; start: { line: number }; source?: string; native?: string }[]; native: string[] }
    const notes = out.diagnostics.filter((d) => d.file.endsWith('notes.spec.js') && d.rule === 'sleep')
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ start: { line: 9 }, source: 'eslint', native: 'playwright/no-wait-for-timeout' })
    expect(out.diagnostics.filter((d) => d.rule === 'skipped')).toMatchObject([{ file: `${E2E}/skipped.spec.js`, source: 'eslint', native: 'playwright/no-skipped-test' }])
    expect(out.diagnostics.some((d) => d.rule === 'no-magic-numbers' || d.native === 'no-magic-numbers')).toBe(false)
    expect(out.native).toEqual(['eslint: 2 diagnostics mapped to bbyu rules, 1 unmapped and dropped'])

    const text = await bbyu(REPO, 'lint', E2E, '--lint-report', 'eslint=test/fixtures/lint/eslint.json')
    expect(text.stdout).toContain('notes.spec.js:9:9  error  sleep  Unexpected use of page.waitForTimeout().  [eslint playwright/no-wait-for-timeout]')
    expect(text.stdout.trimEnd().split('\n').at(-1)).toBe('eslint: 2 diagnostics mapped to bbyu rules, 1 unmapped and dropped')
  })

  it("keeps bbyu's own sleep and warns once, naming ESLint, when the report is missing", async () => {
    const r = await bbyu(REPO, 'lint', E2E, '--lint-report', 'eslint=test/fixtures/lint/none.json')
    expect(r.stdout.match(/ sleep /g)).toHaveLength(1)
    expect(r.stdout).toContain('notes.spec.js:9:9  error  sleep  `page.waitForTimeout` waits a fixed time')
    expect(r.stdout).not.toContain('[eslint')
    expect(r.stdout.match(/^warning: /gm)).toEqual(['warning: '])
    expect(r.stdout).toContain("warning: eslint: no report file test/fixtures/lint/none.json; bbyu's own rules stay on")
  })

  it("keeps bbyu's own rules when the configured command fails or prints no report", async () => {
    const config = parseConfig(ESLINT_SOURCE)
    const files = projectFiles(REPO)
    for (const [exec, warning] of [
      [() => ({ stdout: '', stderr: 'eslint: command not found\n', status: 127 }), 'eslint: `eslint -f json {files}` exited 127 and printed no report: eslint: command not found'],
      [() => ({ stdout: 'Oops! Something went wrong', stderr: '', status: 2 }), 'eslint printed no JSON report'],
    ] as [Exec, string][]) {
      const native = collectNative(REPO, config, { run: true, exec, files })
      const r = await lintProject(REPO, config, { paths: [E2E], native })
      const sleeps = r.diagnostics.filter((d) => d.rule === 'sleep')
      expect(sleeps).toHaveLength(1)
      expect(sleeps[0]!.source).toBeUndefined()
      expect(r.native).toEqual([`warning: ${warning}; bbyu's own rules stay on`])
    }
  })

  it('fills {files} with the project files a source covers, relative to its cwd', () => {
    const config = parseConfig('lint_sources:\n  - { tool: eslint, cwd: test/fixtures/rules, run: "eslint -f json {files}", files: ["e2e/**/*.spec.js"] }\n')
    const calls: string[] = []
    collectNative(REPO, config, { run: true, exec: (command) => (calls.push(command), { stdout: '[]', stderr: '', status: 0 }), files: projectFiles(REPO) })
    expect(calls).toEqual(['eslint -f json e2e/clean.spec.js e2e/notes.spec.js e2e/skipped.spec.js'])
  })

  it('runs a configured Credo source and replaces the overlapping bbyu rules for the files it covered', async () => {
    const config = parseConfig('lint_sources:\n  - { tool: credo, run: "mix credo --format json", cwd: test/fixtures/lint }\n')
    const calls: { command: string; cwd: string }[] = []
    const exec: Exec = (command, cwd) => {
      calls.push({ command, cwd })
      return { stdout: fixture('credo.json'), stderr: '', status: 30 }
    }
    const native = collectNative(REPO, config, { run: true, exec, files: projectFiles(REPO) })
    expect(calls).toEqual([{ command: 'mix credo --format json', cwd: path.join(REPO, 'test/fixtures/lint') }])
    const r = await lintProject(REPO, config, { paths: ['test/fixtures/lint/test/my_app/sleepy_test.exs'], native })
    expect(r.diagnostics.map((d) => `${d.start.line} ${d.rule} ${d.source ?? 'bbyu'} ${d.native ?? ''}`.trim())).toEqual([
      '2 serial-only credo HoorayHarness.Infra.Credo.TestAsyncCheck',
      '2 serial-only credo Credo.Check.Refactor.PassAsyncInTestCases',
      '5 global-state credo HoorayHarness.Infra.Credo.NoApplicationPutEnvInTests',
      '6 sleep credo LexCredo.Check.Warning.NoProcessSleepInTests',
      '9 weak-assert credo HoorayHarness.Infra.Credo.TestMapKeyAssertionCheck',
    ])
    expect(r.native).toEqual(['credo: 5 diagnostics mapped to bbyu rules, 1 unmapped and dropped'])
  })

  it('reports one racy-assert for one networkidle wait when ESLint maps playwright/no-networkidle', async () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, 'e2e'))
    writeFileSync(path.join(dir, 'e2e/load.spec.js'), "const { test, expect } = require('@playwright/test');\n\ntest('loads', async ({ page }) => {\n  await page.goto('/');\n  await page.waitForLoadState('networkidle');\n  await expect(page.getByRole('heading')).toHaveText('Home');\n});\n")
    const config = parseConfig(ESLINT_SOURCE)
    const exec: Exec = (_command, cwd) => ({
      stdout: JSON.stringify([{ filePath: path.join(cwd, 'e2e/load.spec.js'), messages: [{ ruleId: 'playwright/no-networkidle', line: 5, column: 34, message: 'Unexpected use of networkidle.', severity: 2 }] }]),
      stderr: '',
      status: 1,
    })
    const bare = await lintProject(dir, config, { paths: ['e2e'] })
    expect(bare.diagnostics.filter((d) => d.rule === 'racy-assert').map((d) => `${d.start.line} ${d.source ?? 'bbyu'}`)).toEqual(['5 bbyu'])
    const native = collectNative(dir, config, { run: true, exec, files: projectFiles(dir) })
    const r = await lintProject(dir, config, { paths: ['e2e'], native })
    expect(r.diagnostics.filter((d) => d.rule === 'racy-assert').map((d) => `${d.start.line} ${d.source ?? 'bbyu'} ${d.native ?? ''}`.trim())).toEqual(['5 eslint playwright/no-networkidle'])
  })

  it('adds the skipped rule for ExUnit and GdUnit4 as well as Playwright', async () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, 'test'), { recursive: true })
    mkdirSync(path.join(dir, 'tests'), { recursive: true })
    writeFileSync(path.join(dir, 'test/skip_test.exs'), 'defmodule SkipTest do\n  use ExUnit.Case, async: true\n\n  @tag :skip\n  test "later" do\n    assert 1 + 1 == 2\n  end\nend\n')
    writeFileSync(path.join(dir, 'tests/skip_test.gd'), 'extends GdUnitTestSuite\n\nfunc skip_test_later() -> void:\n\tassert_int(1 + 1).is_equal(2)\n')
    const r = await bbyu(dir, 'lint', '--format', 'json')
    const out = JSON.parse(r.stdout) as { diagnostics: { rule: string; file: string; start: { line: number } }[] }
    expect(out.diagnostics.filter((d) => d.rule === 'skipped').map((d) => `${d.file}:${d.start.line}`)).toEqual(['test/skip_test.exs:4', 'tests/skip_test.gd:3'])
  })
})

describe('lint_sources config', () => {
  it('rejects a formatter without a command and a linter bbyu cannot read', () => {
    expect(() => parseConfig('lint_sources:\n  - { tool: prettier, kind: format }\n')).toThrow(ConfigError)
    expect(() => parseConfig('lint_sources:\n  - { tool: prettier, kind: format }\n')).toThrow(/lint_sources\[0\]\.run.*a formatter needs the check command/)
    expect(() => parseConfig('lint_sources:\n  - { tool: rubocop }\n')).toThrow(/lint_sources\[0\]\.format: needed for rubocop: one of sarif, gitlab/)
    expect(() => parseConfig('lint_sources:\n  - { tool: lint, kind: check }\n')).toThrow(/a check needs its command/)
    expect(parseConfig('lint_sources:\n  - { tool: ruff, format: sarif, run: "ruff check" }\n').lint_sources[0]).toMatchObject({ tool: 'ruff', kind: 'lint', format: 'sarif' })
    expect(parseConfig('lint_sources:\n  - { tool: prettier, kind: format, run: "prettier --check" }\n').lint_sources).toEqual([{ tool: 'prettier', kind: 'format', run: 'prettier --check', cwd: '.', map: {}, files: [] }])
  })

  it('refuses a map onto a rule id bbyu does not have', async () => {
    const dir = tempDir()
    writeFileSync(path.join(dir, 'bbyu.config.yaml'), 'lint_sources:\n  - { tool: eslint, map: { "playwright/no-nested-step": nested-step } }\n')
    const r = await bbyu(dir, 'lint')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('config names unknown rules: nested-step')
  })
})

describe('the L axis', () => {
  it('lists the diagnostics only B has, matching by file, source, rule and message rather than line', () => {
    const at = (line: number, message = 'm') => ({ source: 'eslint', rule: 'r', file: 'a.spec.js', line, message })
    expect(newItems([at(3)], [at(5)])).toEqual([])
    expect(newItems([at(3)], [at(5), at(9)])).toEqual([at(9)])
    expect(newItems([at(3)], [at(3, 'other')])).toEqual([at(3, 'other')])
  })

  it('reads not measured, outside the verdict, with no source configured', () => {
    const r = measureLintAxis([], { dir: REPO, files: ['x'] }, { dir: REPO, files: ['x'] }).evaluate({ suite: '', a: { reps: [] }, b: { reps: [] } })
    expect(r).toMatchObject({ axis: 'L', required: false, measured: false, summary: 'not measured: no lint_sources configured' })
  })

  it('runs a formatter per changed file: exit 1 is a diagnostic, any other failure leaves L unmeasured', () => {
    const a = tempDir()
    const b = tempDir()
    writeFileSync(path.join(a, 'one.spec.js'), 'ok\n')
    writeFileSync(path.join(b, 'one.spec.js'), 'ok  but messy\n')
    const fmt = parseConfig('lint_sources:\n  - { tool: prettier, kind: format, run: "prettier --check" }\n').lint_sources
    const calls: string[] = []
    const exec: Exec = (command, cwd) => {
      calls.push(command)
      return { stdout: '', stderr: '', status: readFileSync(path.join(cwd, 'one.spec.js'), 'utf8').includes('  ') ? 1 : 0 }
    }
    const r = measureLintAxis(fmt, { dir: a, files: ['one.spec.js'] }, { dir: b, files: ['one.spec.js'] }, exec).evaluate({ suite: '', a: { reps: [] }, b: { reps: [] } })
    expect(calls).toEqual(['prettier --check one.spec.js', 'prettier --check one.spec.js'])
    expect(r).toMatchObject({ measured: true, required: true, ok: false, items: ['one.spec.js:1 prettier format: not formatted: `prettier --check one.spec.js` exited 1'] })
    const broken = measureLintAxis(fmt, { dir: a, files: ['one.spec.js'] }, { dir: b, files: ['one.spec.js'] }, () => ({ stdout: '', stderr: '[error] No parser could be inferred', status: 2 })).evaluate({ suite: '', a: { reps: [] }, b: { reps: [] } })
    expect(broken).toMatchObject({ measured: false, required: true, summary: 'not measured: prettier: `prettier --check one.spec.js` exited 2: [error] No parser could be inferred' })
  })

  const passingK: Axis = { id: 'K', evaluate: () => ({ axis: 'K', name: 'kills', required: true, measured: true, ok: true, summary: '1 of 1 kept', items: [] }) }
  const faster: RepRunner = async (arm) => {
    const wall = arm.spec.label === 'A' ? 2 + arm.tree.length * 1e-9 : 1
    return { runId: null, status: 'passed', wallSeconds: wall, cpuSeconds: null, testSeconds: wall, outcomes: new Map([['tests/math.tests › adds', 'passed' as const]]) }
  }

  it('turns a faster B that adds a native lint diagnostic into quality-lost: L, naming the file and rule', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8') + ESLINT_SOURCE)
    execFileSync('git', ['commit', '-qam', 'lint sources'], { cwd: root })
    writeFileSync(path.join(root, 'tests/math.tests'), readFileSync(path.join(root, 'tests/math.tests'), 'utf8') + 'waits 5 page.waitForTimeout(500)\n')
    const calls: string[] = []
    const s = new Store(root)
    const run = () => runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', ''), reps: 5, runRep: faster, axes: [passingK], exec: fakeEslint(calls) })
    const r = await run()
    expect(calls).toEqual(['eslint -f json tests/math.tests', 'eslint -f json tests/math.tests'])
    expect(r.verdict).toBe('quality-lost')
    const l = r.axes.find((a) => a.axis === 'L')!
    expect(l).toMatchObject({ required: true, measured: true, ok: false, summary: '1 new diagnostic from eslint on 1 changed test file' })
    expect(l.items).toEqual([expect.stringMatching(/^tests\/math\.tests:\d+ eslint playwright\/no-wait-for-timeout: Unexpected use of page\.waitForTimeout\(\)\.$/)])
    expect(r.reason).toMatch(/^L \(lint\): tests\/math\.tests:\d+ eslint playwright\/no-wait-for-timeout/)

    // The same pair with no source configured: L is not measured and the verdict stands on the other axes.
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace(ESLINT_SOURCE, ''))
    execFileSync('git', ['commit', '-qm', 'no lint sources', '--', 'bbyu.config.yaml'], { cwd: root })
    const bare = await run()
    s.close()
    expect(bare.axes.find((a) => a.axis === 'L')).toMatchObject({ required: false, measured: false, summary: 'not measured: no lint_sources configured' })
    expect(bare.verdict).toBe('same-quality-faster')
    expect(readdirSync(path.join(root, '.bbyu/worktrees'))).toEqual([])
  })

  it('shows L in bbyu diff, linting the base in a worktree it removes after', async () => {
    const root = tempRepo()
    mkdirSync(path.join(root, 'e2e'))
    const spec = (body: string) => `import { test, expect } from '@playwright/test'\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/')\n${body}  await expect(page.getByText('saved')).toBeVisible()\n})\n`
    writeFileSync(path.join(root, 'e2e/notes.spec.js'), spec(''))
    writeFileSync(path.join(root, 'bbyu.config.yaml'), ESLINT_SOURCE)
    execFileSync('git', ['add', '-A'], { cwd: root })
    execFileSync('git', ['commit', '-qm', 'spec'], { cwd: root })
    writeFileSync(path.join(root, 'e2e/notes.spec.js'), spec('  await page.waitForTimeout(500)\n'))
    const config = parseConfig(ESLINT_SOURCE)
    const r = await diffReport(root, config, 'HEAD', { exec: fakeEslint() })
    expect(r.lint).toMatchObject({ measured: true, ok: false, items: ['e2e/notes.spec.js:5 eslint playwright/no-wait-for-timeout: Unexpected use of page.waitForTimeout().'] })
    expect(existsSync(path.join(root, '.bbyu/worktrees')) ? readdirSync(path.join(root, '.bbyu/worktrees')) : []).toEqual([])
    const bare = await diffReport(root, parseConfig(''), 'HEAD')
    expect(bare.lint).toMatchObject({ measured: false, required: false, summary: 'not measured: no lint_sources configured' })
  })
})

describe('any lint command', () => {
  const none = { suite: '', a: { reps: [] }, b: { reps: [] } }
  const sides = () => {
    const a = tempDir()
    const b = tempDir()
    for (const d of [a, b]) {
      mkdirSync(path.join(d, 'tests'))
      writeFileSync(path.join(d, 'tests/test_a.py'), '')
    }
    const side = (dir: string) => ({ dir, files: ['tests/test_a.py'] })
    return [side(a), side(b)] as const
  }

  it('reads SARIF with file URIs and GitLab Code Quality, as Ruff writes them', () => {
    const sarif = JSON.stringify({ runs: [{ results: [{ ruleId: 'F401', message: { text: '`os` imported but unused' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'file:///w/app/tests/test_a.py' }, region: { startLine: 1, startColumn: 8, endLine: 1, endColumn: 10 } } }] }, { ruleId: 'X', message: { text: 'no place' } }] }] })
    expect(parseSarif(sarif, '/w/app', '.', 'ruff')).toEqual({ files: ['tests/test_a.py'], diagnostics: [{ tool: 'ruff', rule: 'F401', file: 'tests/test_a.py', start: { line: 1, column: 8 }, end: { line: 1, column: 10 }, message: '`os` imported but unused' }] })
    const gitlab = JSON.stringify([{ check_name: 'F841', description: 'unused', location: { path: 'tests/test_a.py', positions: { begin: { line: 3, column: 5 } } } }, { check_name: 'phpstan', description: 'x', location: { path: 'src/A.php', lines: { begin: 7 } } }])
    expect(parseGitlab(gitlab, '/w/app', '.', 'ruff').diagnostics.map((d) => [d.rule, d.file, d.start.line])).toEqual([['F841', 'tests/test_a.py', 3], ['phpstan', 'src/A.php', 7]])
    expect(() => parseSarif('{}', '/w', '.', 'ruff')).toThrow(/ruff: the SARIF report has no `runs` list/)
  })

  it('counts a check that passes on A and fails on B as a loss, by its exit code alone', () => {
    const [source] = parseConfig('lint_sources:\n  - { tool: lint, kind: check, run: "just lint" }\n').lint_sources
    const [a, b] = sides()
    const exec = (fail: (cwd: string) => number) => (_c: string, cwd: string) => ({ stdout: '', stderr: '', status: fail(cwd) })
    const lost = measureLintAxis([source!], a, b, exec((cwd) => (cwd === b.dir ? 2 : 0))).evaluate(none)
    expect(lost).toMatchObject({ ok: false, measured: true, items: ['(the whole check):1 lint check: `just lint` failed'] })
    expect(measureLintAxis([source!], a, b, exec(() => 1)).evaluate(none)).toMatchObject({ ok: true, measured: true })
    expect(measureLintAxis([source!], a, b, exec(() => 127)).evaluate(none)).toMatchObject({ measured: false, summary: expect.stringContaining('could not run (exit 127)') })
  })

  it('finds a new diagnostic from a tool read by its format', () => {
    const [source] = parseConfig('lint_sources:\n  - { tool: ruff, format: gitlab, run: "ruff check --output-format gitlab {files}" }\n').lint_sources
    const [a, b] = sides()
    const report = (cwd: string) => (cwd === b.dir ? JSON.stringify([{ check_name: 'F401', description: 'unused import', location: { path: 'tests/test_a.py', lines: { begin: 1 } } }]) : '[]')
    const seen: string[] = []
    const r = measureLintAxis([source!], a, b, (c, cwd) => (seen.push(c), { stdout: report(cwd), stderr: '', status: 0 })).evaluate(none)
    expect(r).toMatchObject({ ok: false, items: ['tests/test_a.py:1 ruff F401: unused import'] })
    expect(seen[0]).toBe('ruff check --output-format gitlab tests/test_a.py')
  })

  it('init lists the linters and lint recipes it finds, commented out', () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'justfile'), 'lint:\n    ruff check\ntest:\n    pytest\n')
    writeFileSync(path.join(root, '.credo.exs'), '')
    expect(lintLines(root).slice(2)).toEqual(['# lint_sources:', '#   - { tool: credo, run: "mix credo --format json" }', '#   - { tool: lint, kind: check, run: "just lint" }'])
    expect(lintLines(tempDir())).toEqual([])
  })
})
