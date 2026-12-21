import { describe, expect, it } from 'vitest'
import { chmodSync, cpSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { detectFrameworks, detectReports, detectStacks, detectStarters, detectSuites, detectTools, suitesOf } from '../src/core/detect.js'
import { takeGaps } from '../src/core/gaps.js'
import { loadConfig } from '../src/core/config.js'
import { initProject } from '../src/engine/init.js'
import { tempDir } from './helpers/tmp.js'

const FIXTURES = path.join(import.meta.dirname, 'fixtures/triage')

function copy(name: string): string {
  const root = tempDir(`bbyu-detect-${name}-`)
  cpSync(path.join(FIXTURES, name), root, { recursive: true })
  return root
}

describe('detectFrameworks', () => {
  it('names supported and unsupported frameworks with their evidence', () => {
    const f = detectFrameworks(copy('mixed'))
    expect(f.map((x) => [x.name, x.supported, x.cwd, x.evidence])).toEqual([
      ['exunit', true, '.', { file: 'mix.exs', what: 'mix.exs with a test/ directory' }],
      ['playwright', true, 'e2e', { file: 'e2e/playwright.config.js', what: 'Playwright config' }],
      ['pytest', true, 'py', { file: 'py/pytest.ini', what: 'pytest.ini' }],
    ])
  })

  it('finds GdUnit4 and Playwright five levels down, node --test and vitest in package.json, and skips fixtures', () => {
    const root = copy('godot')
    const f = detectFrameworks(root)
    expect(f.map((x) => [x.name, x.supported, x.cwd])).toEqual([
      ['vitest', true, '.'],
      ['node-test', true, '.'],
      ['gdunit4', true, 'game'],
      ['playwright', true, 'game/e2e'],
    ])
    expect(f.find((x) => x.name === 'node-test')!.evidence).toEqual({ file: 'package.json', what: 'script test runs node --test' })
    // tests/fixtures/old_project/mix.exs is a project a test builds on, not a suite.
    expect(detectSuites(root)).toEqual([
      { name: 'vitest', runner: 'vitest', cwd: '.' },
      { name: 'node-test', runner: 'node-test', cwd: '.' },
      { name: 'game-gdunit', runner: 'gdunit4', cwd: 'game' },
      { name: 'game-e2e-e2e', runner: 'playwright', cwd: 'game/e2e' },
    ])
    // Deep enough for a game's e2e directory in a monorepo, not deeper than asked.
    expect(suitesOf(detectFrameworks(root, 1)).map((s) => s.name)).toEqual(['vitest', 'node-test', 'game-gdunit'])
  })

  it('reads the content of manifests that only sometimes mean a runner', () => {
    const root = tempDir('bbyu-detect-content-')
    writeFileSync(path.join(root, 'pyproject.toml'), '[project]\nname = "x"\n')
    writeFileSync(path.join(root, 'Gemfile'), "gem 'rails'\n")
    expect(detectFrameworks(root)).toEqual([])
    writeFileSync(path.join(root, 'pyproject.toml'), '[tool.pytest.ini_options]\naddopts = "-q"\n')
    writeFileSync(path.join(root, 'Gemfile'), "gem 'rspec-rails'\n")
    writeFileSync(path.join(root, 'go.mod'), 'module x\n')
    writeFileSync(path.join(root, 'package.json'), '{ not json')
    expect(detectFrameworks(root).map((x) => [x.name, x.evidence.what])).toEqual([
      ['pytest', 'pyproject.toml names pytest'],
      ['go-test', 'go.mod'],
      ['rspec', 'Gemfile names rspec'],
    ])
  })

  it('is what init configures', () => {
    for (const name of ['mixed', 'godot']) {
      const root = copy(name)
      takeGaps()
      expect(initProject(root).suites).toEqual(detectSuites(root))
      expect(takeGaps()).toEqual([])
    }
  })
})

describe('detectStarters', () => {
  it('reads CI steps, just recipes, make targets, npm scripts, gate scripts and harness config', () => {
    const mixed = copy('mixed')
    writeFileSync(path.join(mixed, 'Makefile'), 'check: build\n\tmix test\n\nbuild:\n\tmix compile\n')
    mkdirSync(path.join(mixed, 'scripts'))
    writeFileSync(path.join(mixed, 'scripts/gate.sh'), 'mix test\n')
    expect(detectStarters(mixed)).toEqual([
      { kind: 'ci', file: '.github/workflows/ci.yml', line: 9, command: 'mix test' },
      { kind: 'ci', file: '.github/workflows/ci.yml', line: 12, command: 'npx playwright test' },
      { kind: 'just', file: 'justfile', line: 2, command: 'just test' },
      { kind: 'just', file: 'justfile', line: 8, command: 'just e2e' },
      { kind: 'make', file: 'Makefile', line: 1, command: 'make check' },
      { kind: 'script', file: 'scripts/gate.sh', line: null, command: 'bash scripts/gate.sh' },
    ])
    expect(detectStarters(copy('godot'))).toEqual([
      { kind: 'npm', file: 'package.json', line: null, command: 'npm run test: node --test server/' },
      { kind: 'harness', file: 'hooray.json', line: null, command: 'mix test {test_files}' },
      { kind: 'harness', file: 'hooray.json', line: null, command: 'bash support/run.sh' },
    ])
  })
})

describe('detectReports', () => {
  it('finds JUnit, Playwright JSON and shard times anywhere but dependencies, newest first', () => {
    const root = copy('mixed')
    mkdirSync(path.join(root, '_build/test'), { recursive: true })
    mkdirSync(path.join(root, 'e2e/test-results'), { recursive: true })
    mkdirSync(path.join(root, 'node_modules/x'), { recursive: true })
    writeFileSync(path.join(root, '_build/test/junit.xml'), '<?xml version="1.0"?>\n<testsuites><testsuite name="a" tests="1"/></testsuites>')
    writeFileSync(path.join(root, 'e2e/test-results/results.json'), JSON.stringify({ config: {}, suites: [] }))
    writeFileSync(path.join(root, 'e2e/test-results/other.json'), JSON.stringify({ suites: [] }))
    writeFileSync(path.join(root, 'e2e/test-results/broken.json'), '{ "config":')
    writeFileSync(path.join(root, 'shard_times.txt'), 'a:b 1\n')
    writeFileSync(path.join(root, 'pom.xml'), '<project/>')
    writeFileSync(path.join(root, 'node_modules/x/junit.xml'), '<testsuite/>')
    const t = Date.now() / 1000
    utimesSync(path.join(root, '_build/test/junit.xml'), t - 30, t - 30)
    utimesSync(path.join(root, 'e2e/test-results/results.json'), t - 20, t - 20)
    utimesSync(path.join(root, 'shard_times.txt'), t - 10, t - 10)
    expect(detectReports(root).map((r) => [r.file, r.format])).toEqual([
      ['shard_times.txt', 'shard-times'],
      ['e2e/test-results/results.json', 'playwright-json'],
      ['_build/test/junit.xml', 'junit'],
    ])
  })
})

describe('unreadable files and directories', () => {
  it('are passed over, never an error', () => {
    const root = copy('mixed')
    mkdirSync(path.join(root, 'locked'))
    writeFileSync(path.join(root, 'locked/junit.xml'), '<testsuites/>')
    mkdirSync(path.join(root, 'py2'))
    writeFileSync(path.join(root, 'py2/pyproject.toml'), '[tool.pytest.ini_options]\n')
    writeFileSync(path.join(root, 'sealed.xml'), '<testsuites/>')
    chmodSync(path.join(root, 'py2/pyproject.toml'), 0)
    chmodSync(path.join(root, 'sealed.xml'), 0)
    chmodSync(path.join(root, 'locked'), 0)
    try {
      expect(detectReports(root)).toEqual([])
      expect(detectFrameworks(root).filter((f) => f.name === 'pytest').map((f) => f.evidence.file)).toEqual(['py/pytest.ini'])
    } finally {
      chmodSync(path.join(root, 'locked'), 0o755)
    }
  })
})

describe('detectTools and detectStacks', () => {
  it('names the linters and mutation tools set up, and whether bbyu reads them', () => {
    const root = copy('mixed')
    writeFileSync(path.join(root, 'e2e/package.json'), JSON.stringify({ devDependencies: { '@stryker-mutator/core': '^8', eslint: '^9' } }))
    writeFileSync(path.join(root, 'gdlintrc'), '')
    expect(detectTools(root).map((t) => [t.name, t.kind, t.ingested, t.evidence.file])).toEqual([
      ['credo', 'linter', true, '.credo.exs'],
      ['gdlint', 'linter', false, 'gdlintrc'],
      ['eslint', 'linter', true, 'e2e/package.json'],
      ['stryker', 'mutation', true, 'e2e/package.json'],
    ])
  })

  it('counts source files per language, and says which have rules', () => {
    expect(detectStacks(['a.ex', 'b.exs', 'c.gd', 'd.py', 'e.d.ts', 'deps/x/y.ex', 'f.tsx', 'g.ts'])).toEqual([
      { lang: 'elixir', files: 2, grammar: true },
      { lang: 'gdscript', files: 1, grammar: true },
      { lang: 'python', files: 1, grammar: false },
      { lang: 'tsx', files: 1, grammar: false },
      { lang: 'typescript', files: 1, grammar: true },
    ])
  })
})

describe('init for runners bbyu starts by name', () => {
  it("names the runner and says nothing of reports, and lists the project's own test commands", () => {
    const root = tempDir()
    for (const d of ['py', 'web', 'node', 'php']) mkdirSync(path.join(root, d))
    writeFileSync(path.join(root, 'justfile'), 'test:\n    pytest\n')
    writeFileSync(path.join(root, 'py/requirements.txt'), 'flask\npytest==9\n')
    writeFileSync(path.join(root, 'web/package.json'), '{"devDependencies":{"vitest":"5"}}')
    writeFileSync(path.join(root, 'node/package.json'), '{"scripts":{"test":"node --test"}}')
    writeFileSync(path.join(root, 'php/composer.json'), '{"require-dev":{"phpunit/phpunit":"^13"}}')
    const r = initProject(root)
    expect(r.suites.map((s) => `${s.name}:${s.runner}`).sort()).toEqual(['node-node-test:node-test', 'php-phpunit:phpunit', 'py-pytest:pytest', 'web-vitest:vitest'])
    const text = readFileSync(r.file, 'utf8')
    expect(text).toContain('#   just test   (justfile:1)')
    expect(text).not.toMatch(/junit|report:|format:/i)
    expect(Object.keys(loadConfig(root).config.suites)).toHaveLength(4)
    expect(takeGaps()).toEqual([])
  })

  it('writes no suite for a runner it cannot start', () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'go.mod'), 'module x\n')
    expect(initProject(root).suites).toEqual([])
    expect(loadConfig(root).config.suites).toEqual({})
    expect(takeGaps().map((g) => g.key)).toEqual(['go-test'])
  })
})
