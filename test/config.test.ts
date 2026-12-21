import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, defaultConfig, loadConfig, parseConfig } from '../src/core/config.js'
import { tempDir } from './helpers/tmp.js'

const PLAN_EXAMPLE = `
suites:
  unit:
    runner: gdunit4
    cwd: games/overdrive/game
    run: "tests/run_parallel.sh -r {report_dir}"
    report: "{report_dir}/results.xml"
    format: junit
    tests: ["tests/unit/**/*_test.gd", "tests/integration/**/*_test.gd"]
    code: ["scripts/**/*.gd"]
    layers: { unit: "tests/unit/**", integration: "tests/integration/**" }
    variants:
      headless: { run: "tests/run_parallel.sh --headless -r {report_dir}" }
  e2e:
    runner: playwright
    cwd: games/overdrive/game
    run: "npx playwright test --config e2e/playwright.config.js --reporter=json"
    format: playwright-json
budgets: { small_ms: 100, medium_ms: 2000, top_percent: 1, slow_factor: 3 }
ab: { reps: 5, max_load: 4.0, min_gain: 0.10 }
mutate: { cap: 200, seed: 1 }
embeddings: { url: "http://127.0.0.1:8080/v1/embeddings", model: "nomic" }
`

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn()
  } catch (e) {
    if (e instanceof ConfigError) return e
    throw e
  }
  throw new Error('expected a ConfigError')
}

describe('parseConfig', () => {
  it('reads the PLAN 7.3 example and fills defaults', () => {
    const c = parseConfig(PLAN_EXAMPLE)
    expect(Object.keys(c.suites)).toEqual(['unit', 'e2e'])
    expect(c.suites.unit.layers).toEqual({ unit: 'tests/unit/**', integration: 'tests/integration/**' })
    expect(c.suites.unit.variants.headless.run).toContain('--headless')
    expect(c.suites.e2e.tests).toEqual([])
    expect(c.suites.e2e.timeout).toBe(3600)
    expect(c.ab).toEqual({ reps: 5, max_load: 4, min_gain: 0.1, max_retries: 10, seed: 1, max_gpu_util: null })
    expect(c.load).toEqual({ sample_ms: 1000, keep_runs: 200, min_effect: 0.15, min_obs: 3, arm_gap: 0.2 })
    expect(c.embeddings).toEqual({ url: 'http://127.0.0.1:8080/v1/embeddings', model: 'nomic' })
    expect(c.inference).toBe('off')
  })

  it('returns defaults for an empty file', () => {
    expect(parseConfig('')).toEqual(defaultConfig())
  })

  it('names an unknown suite key and the file', () => {
    const e = errorOf(() => parseConfig('suites:\n  unit:\n    runner: exunit\n    reprot: x\n', 'bbyu.config.yaml'))
    expect(e.key).toBe('suites.unit.reprot')
    expect(e.message).toMatch(/^bbyu\.config\.yaml: suites\.unit\.reprot: unknown key/)
  })

  it('names an unknown top-level key', () => {
    expect(errorOf(() => parseConfig('budget: {}')).key).toBe('budget')
  })

  it('names an unknown variant key', () => {
    expect(errorOf(() => parseConfig('suites:\n  u:\n    runner: command\n    variants:\n      fast: { cmd: x }\n')).key).toBe('suites.u.variants.fast.cmd')
  })

  it('rejects a bad runner, format and number', () => {
    expect(errorOf(() => parseConfig('suites:\n  u:\n    runner: mocha\n')).key).toBe('suites.u.runner')
    expect(errorOf(() => parseConfig('suites:\n  u:\n    runner: command\n    format: tap\n')).key).toBe('suites.u.format')
    expect(errorOf(() => parseConfig('ab: { reps: 0 }')).key).toBe('ab.reps')
    expect(errorOf(() => parseConfig('ab: { reps: 2.5 }')).key).toBe('ab.reps')
    expect(errorOf(() => parseConfig('budgets: { small_ms: 500, medium_ms: 100 }')).key).toBe('budgets.medium_ms')
    expect(errorOf(() => parseConfig('load: { sample_ms: 50 }')).message).toMatch(/load\.sample_ms: must be 0 \(off\) or at least 100/)
    expect(errorOf(() => parseConfig('load: { min_obs: 1 }')).key).toBe('load.min_obs')
    expect(errorOf(() => parseConfig('load: { keep_runs: 0 }')).key).toBe('load.keep_runs')
    expect(errorOf(() => parseConfig('load: { arm_gap: 2 }')).key).toBe('load.arm_gap')
    expect(errorOf(() => parseConfig('load: { min_effect: 0.7 }')).key).toBe('load.min_effect')
    expect(errorOf(() => parseConfig('ab: { max_gpu_util: 120 }')).key).toBe('ab.max_gpu_util')
    expect(parseConfig('load: { sample_ms: 0 }\nab: { max_gpu_util: 60 }')).toMatchObject({ load: { sample_ms: 0 }, ab: { max_gpu_util: 60 } })
  })

  it('requires a runner', () => {
    expect(errorOf(() => parseConfig('suites:\n  u:\n    cwd: .\n')).key).toBe('suites.u.runner')
  })

  it('reads rules in the ESLint shape', () => {
    const c = parseConfig('rules:\n  sleep: error\n  wall-clock: [warn, { allow: ["test/support/**"] }]\noverrides:\n  - files: ["e2e/**"]\n    rules: { sleep: off }\n')
    expect(c.rules).toEqual({ sleep: 'error', 'wall-clock': ['warn', { allow: ['test/support/**'] }] })
    expect(c.overrides).toEqual([{ files: ['e2e/**'], rules: { sleep: 'off' } }])
    expect(errorOf(() => parseConfig('rules: { sleep: loud }')).key).toBe('rules.sleep')
  })

  it('reports YAML syntax errors against the file', () => {
    expect(errorOf(() => parseConfig('suites: [', 'x.yaml')).message).toMatch(/^x\.yaml: \(document\): not valid YAML/)
  })
})

describe('loadConfig', () => {
  it('prefers bbyu.config.yaml over .bbyu/config.yaml', () => {
    const root = tempDir()
    mkdirSync(path.join(root, '.bbyu'))
    writeFileSync(path.join(root, '.bbyu/config.yaml'), 'mutate: { cap: 5 }\n')
    expect(loadConfig(root).config.mutate.cap).toBe(5)
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'mutate: { cap: 7 }\n')
    const l = loadConfig(root)
    expect(l.config.mutate.cap).toBe(7)
    expect(l.file).toBe(path.join(root, 'bbyu.config.yaml'))
  })

  it('uses defaults with no file', () => {
    expect(loadConfig(tempDir())).toEqual({ config: defaultConfig(), file: null })
  })

  it('names the file in errors', () => {
    const root = tempDir()
    mkdirSync(path.join(root, '.bbyu'))
    writeFileSync(path.join(root, '.bbyu/config.yaml'), 'suites:\n  a: { runner: exunit, bogus: 1 }\n')
    expect(errorOf(() => loadConfig(root)).message).toMatch(/^\.bbyu\/config\.yaml: suites\.a\.bogus: unknown key/)
  })

  it('calls a change faster from 5% by default', () => {
    expect(parseConfig('{}').ab.min_gain).toBe(0.05)
  })
})
