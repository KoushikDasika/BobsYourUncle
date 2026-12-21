import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RunInfo, TestResult, TestStatus } from '../src/core/model.js'
import { Store } from '../src/store/db.js'
import { analyzeFlakes, conditions, formatFlakes, jaccard, recordFlakes, singleLinkage } from '../src/engine/flakes.js'
import { fingerprint, firstFrame, normalizeMessage } from '../src/core/fingerprint.js'
import { commitTreeHash, gitTreeHash } from '../src/core/git.js'
import { bbyu } from './helpers/cli.js'
import { tempDir, tempRepo } from './helpers/tmp.js'

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'flakes')
const opts = { clusterDistance: 0.5 }

/** One run on `tree`: each test's attempts as statuses, first attempt first. */
function run(store: Store, tree: string | null, tests: Record<string, TestStatus[]>, extra: Partial<RunInfo> = {}): number {
  const results: TestResult[] = Object.entries(tests).flatMap(([name, atts]) =>
    atts.map((status, i) => ({ suite: 'unit', file: 'test/a_test.exs', case: name, status, seconds: 1, attempt: i + 1, ...(status === 'failed' ? { message: `${name} failed` } : {}) })),
  )
  return store.recordRun({ suite: 'unit', startedAt: 1_000 + store.countRuns(), status: 'failed', treeHash: tree, wallSeconds: 10, ...extra }, results)
}

const T = (name: string) => `test/a_test.exs › ${name}`

/** Load config with the defaults, for the load statistics. */
const LOAD = { sample_ms: 1000, keep_runs: 200, min_effect: 0.15, min_obs: 3, arm_gap: 0.2 }
/** Ten runs of one tree: `a` fails in the four that started under a load average of 8 or more. */
const LOADED = [
  [1, 'passed'],
  [8, 'failed'],
  [2, 'passed'],
  [9, 'failed'],
  [1.5, 'passed'],
  [8.5, 'failed'],
  [2.5, 'passed'],
  [9.5, 'failed'],
  [1, 'passed'],
  [3, 'passed'],
] as const

describe('flip rates from history', () => {
  it('matches hand-computed flip rates and Wilson intervals', () => {
    const store = new Store(tempDir())
    // Tree t1, ten runs: `a` fails the first attempt in two, `b` always passes.
    for (let i = 0; i < 10; i++) run(store, 't1', { a: [i === 2 || i === 5 ? 'failed' : 'passed'], b: ['passed'] })
    // Tree t2: `a` fails in one of four runs; `c` fails in every run of t2 (broken there, not flaky).
    for (let i = 0; i < 4; i++) run(store, 't2', { a: [i === 0 ? 'failed' : 'passed'], c: ['failed'] })
    const r = analyzeFlakes(store, 'unit', opts)
    expect(r.flaky.map((t) => t.test)).toEqual([T('a')])
    const a = r.flaky[0]!
    // 3 flips over 14 runs on trees where `a` passed: p = 0.2143.
    expect(a.flips).toBe(3)
    expect(a.observations).toBe(14)
    expect(a.rate).toBeCloseTo(3 / 14, 10)
    expect(a.interval.low).toBeCloseTo(0.0757, 4)
    expect(a.interval.high).toBeCloseTo(0.4759, 4)
    expect(r.runs).toBe(14)
    expect(r.repeatRuns).toBe(14)
    expect(r.flakyRuns).toBe(3)
    expect(r.flakyRunRate).toBeCloseTo(3 / 14, 10)
    // Runs 2 and 5 of t1 failed only because of `a`: their wall time is lost. Run 0 of t2 also failed for `c`, so only a's attempt counts.
    expect(r.secondsLost).toBe(21)
    store.close()
  })

  it('finds no flaky test in two runs on different trees with different outcomes', () => {
    const store = new Store(tempDir())
    run(store, 'x', { e: ['passed'] })
    run(store, 'y', { e: ['failed'] })
    run(store, null, { e: ['passed'] })
    run(store, null, { e: ['failed'] })
    const r = analyzeFlakes(store, 'unit', opts)
    expect(r.flaky).toEqual([])
    expect(r.repeatRuns).toBe(0)
    expect(r.floor).toBe(1)
    store.close()
  })

  it('keeps one variant apart from another on the same tree, and leaves out mutant, probe and replay runs', () => {
    const store = new Store(tempDir())
    run(store, 't', { a: ['passed'] })
    run(store, 't', { a: ['failed'] }, { variant: 'fast' })
    for (const purpose of ['mutant', 'probe', 'replay'] as const) run(store, 't', { a: ['failed'] }, { purpose })
    expect(analyzeFlakes(store, 'unit', opts).flaky).toEqual([])
    run(store, 't', { a: ['failed'] }, { purpose: 'experiment' })
    expect(analyzeFlakes(store, 'unit', opts).flaky.map((t) => t.flips)).toEqual([1])
    store.close()
  })

  it('counts a pass on a retry inside one run as a flip', () => {
    const store = new Store(tempDir())
    run(store, null, { a: ['failed', 'passed'], b: ['passed'] })
    const r = analyzeFlakes(store, 'unit', opts)
    expect(r.flaky).toMatchObject([{ test: T('a'), flips: 1, observations: 1, retryPasses: 1 }])
    expect(r.unknownTree).toBe(1)
    store.close()
  })
})

describe('failure fingerprints', () => {
  it('ignores pids, ports, paths and durations, and tells assertions apart', () => {
    const a = 'Assertion failed: got {:error, :timeout} from #PID<0.412.0> on localhost:4001 after 30ms reading /tmp/run-8f3a/cart.db'
    const b = 'Assertion failed: got {:error, :timeout} from #PID<0.977.0> on localhost:53412 after 112ms reading /var/folders/x1/run-02c7/cart.db'
    expect(normalizeMessage(a)).toBe(normalizeMessage(b))
    expect(fingerprint(a)).toBe(fingerprint(b))
    expect(fingerprint('Assertion failed: expected 3, got 4')).not.toBe(fingerprint(a))
    expect(fingerprint('')).toBeNull()
    expect(normalizeMessage('GET http://api.example.com:8080/x id 3f2a9c1d-0000-4b4b-8c8c-123456789abc')).toBe('GET http://api.example.com:<port>/x id <uuid>')
  })

  it('takes the first stack frame outside the test framework, without line numbers that move', () => {
    const stack = 'Error: boom\n    at /home/u/proj/node_modules/playwright/lib/x.js:1:2\n    at /home/u/proj/e2e/notes.spec.js:12:5'
    expect(firstFrame(stack)).toBe('at e2e/notes.spec.js:<n>:<n>')
    expect(firstFrame('** (MatchError)\n     (ex_unit 1.18.0) lib/ex_unit/assertions.ex:120: x\n     test/my_app/cart_test.exs:9: (test)')).toBe('test/my_app/cart_test.exs:<n>: (test)')
    // The same message thrown from two places is two failures.
    expect(fingerprint('Error: boom', stack)).not.toBe(fingerprint('Error: boom', stack.replace('notes.spec.js', 'login.spec.js')))
  })
})

describe('co-failure clusters', () => {
  it('measures Jaccard distance and links within the threshold', () => {
    expect(jaccard(new Set([1, 2]), new Set([1, 2]))).toBe(0)
    expect(jaccard(new Set([1, 2]), new Set([3]))).toBe(1)
    expect(jaccard(new Set([1, 2, 3]), new Set([2, 3, 4]))).toBe(0.5)
    expect(singleLinkage([new Set([1]), new Set([1, 2]), new Set([9])], 0.5)).toEqual([[0, 1], [2]])
  })

  it('puts three tests that fail in the same runs in one cluster, and leaves out a fourth that fails in others', () => {
    const store = new Store(tempDir())
    const fails = { p: [1, 4, 7], q: [1, 4, 7], r: [1, 4], s: [2, 5, 9] }
    for (let i = 0; i < 10; i++) run(store, 't', Object.fromEntries(Object.entries(fails).map(([k, v]) => [k, [v.includes(i) ? 'failed' : 'passed'] as TestStatus[]])))
    const r = analyzeFlakes(store, 'unit', opts)
    expect(r.groups.map((g) => [g.kind, g.tests.map((t) => t.test).sort()])).toEqual([
      ['cluster', [T('p'), T('q'), T('r')]],
      ['fingerprint', [T('s')]],
    ])
    expect(r.groups[0]!.runs).toBe(3)
    store.close()
  })
})

describe('conditions', () => {
  const rec = (over: object) => ({ id: 0, variant: null, tree: 't', startedAt: 0, wall: 1, load: 1, cores: 8, status: 'passed', cold: false, env: 'host', ...over })

  it('reports a condition only when it separates failing from passing runs, as an association', () => {
    const c = conditions([rec({ cores: 2 }), rec({ cores: 1 })], [rec({ cores: 8 }), rec({ cores: 16 }), rec({ cores: 8 })])
    expect(c.map((x) => x.name)).toEqual(['cores'])
    expect(c[0]!.text).toMatch(/^failed only with cores ≤ 2; passed with cores ≥ 8 \(an association over 2 failing and 3 passing runs, not a proven cause\)$/)
    expect(conditions([rec({ cores: 8 }), rec({ cores: 2 })], [rec({ cores: 1 }), rec({ cores: 3 })])).toEqual([])
    // Load is tested with an AUC by loadstats (docs/FLAKINESS.md 14.2), not by separation here.
    expect(conditions([rec({ load: 8.2 }), rec({ load: 9.1 })], [rec({ load: 1 }), rec({ load: 2.5 }), rec({ load: 3 })])).toEqual([])
    expect(conditions([rec({ cold: true }), rec({ cold: true })], [rec({}), rec({})]).map((x) => x.name)).toEqual(['start'])
    expect(conditions([rec({ variant: 'fast' }), rec({ variant: 'fast' })], [rec({}), rec({ variant: 'fast' })])).toEqual([])
    expect(conditions([rec({ variant: 'fast' }), rec({ variant: 'fast' })], [rec({}), rec({})])[0]!.text).toMatch(/^failed only in variant fast, which no passing run used/)
    expect(conditions([rec({ load: 9 })], [rec({}), rec({})])).toEqual([])
  })

  it('finds the load condition from stored runs, as an association with a confirm command', () => {
    const store = new Store(tempDir())
    for (const [load, status] of LOADED) run(store, 't', { a: [status] }, { loadBefore: load })
    const a = analyzeFlakes(store, 'unit', { ...opts, load: LOAD }).flaky[0]!
    expect(a.conditions.map((c) => c.name)).toEqual(['load_before'])
    expect(a.conditions[0]!.text).toMatch(/^cpu-associated: load average before the run: AUC 1\.00 \[1\.00–1\.00\], Holm p 0\.00\d over 4 failing and 6 passing observations: an association, not a proven cause; fails mostly at ≥ 8 \(4 of 4 failures, 0 of 6 passes\); confirm: bbyu flake hunt --suite unit --tests 'test\/a_test\.exs:a'/)
    // Without the load statistics, load is no condition at all.
    expect(analyzeFlakes(store, 'unit', opts).flaky[0]!.conditions).toEqual([])
    store.close()
  })
})

describe('measured findings', () => {
  it('records flaky with its flip rate and flaky-cluster, and closes them when they stop', () => {
    const store = new Store(tempDir())
    for (let i = 0; i < 4; i++) run(store, 't', { a: [i === 1 ? 'failed' : 'passed'], b: [i === 1 ? 'failed' : 'passed'] })
    expect(recordFlakes(store, analyzeFlakes(store, 'unit', opts))).toBe(3)
    const rows = () => store.db.prepare("SELECT rule, subject, value, status, fix FROM findings ORDER BY rule, subject").all() as { rule: string; subject: string; value: number; status: string; fix: string }[]
    expect(rows().map((r) => [r.rule, r.value, r.status])).toEqual([
      ['flaky', 0.25, 'open'],
      ['flaky', 0.25, 'open'],
      ['flaky-cluster', 2, 'open'],
    ])
    expect(rows()[0]!.fix).toContain('bbyu flake hunt')
    store.db.exec('DELETE FROM results')
    recordFlakes(store, analyzeFlakes(store, 'unit', opts))
    expect(rows().map((r) => r.status)).toEqual(['fixed', 'fixed', 'fixed'])
    store.close()
  })
})

describe('bbyu flakes', () => {
  it('prints the observations and the detection floor when nothing is flaky', async () => {
    const root = tempDir()
    const store = new Store(root)
    for (let i = 0; i < 5; i++) run(store, 't', { a: ['passed'], b: ['passed'] }, { status: 'passed' })
    store.close()
    const r = await bbyu(root, 'flakes')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('5 runs of 2 tests, 5 on trees run more than once: a flip rate above 45% would have shown with 95% probability')
    expect(r.stdout.toLowerCase()).not.toContain('no flakes')
    const led = await bbyu(root, 'ledger')
    expect(led.stdout).toContain('flakes: none seen; 5 runs of 2 tests')
  })

  it('gives byte-identical JSON on two calls over the same store', async () => {
    const root = tempDir()
    const store = new Store(root)
    for (let i = 0; i < 6; i++) run(store, 't', { a: [i % 3 === 0 ? 'failed' : 'passed'], b: [i % 3 === 0 ? 'failed' : 'passed'], c: [i === 4 ? 'failed' : 'passed'] }, { loadBefore: i })
    store.close()
    const one = await bbyu(root, 'flakes', '--suite', 'unit', '--json')
    const two = await bbyu(root, 'flakes', '--suite', 'unit', '--json')
    expect(one.code).toBe(0)
    expect(two.stdout).toBe(one.stdout)
    expect(JSON.parse(one.stdout).flaky).toHaveLength(3)
    expect((await bbyu(root, 'flakes')).stdout).toMatch(/cluster of 2 tests failing in the same runs \(2 runs\)/)
    expect((await bbyu(root, 'ledger')).stdout).toContain('flakes: 3 flaky tests in 3 of 6 runs (50%), 30.0 s lost; bbyu flake list for the record')
  })

  it('reads flake.cluster_distance from the config and rejects one outside 0 to 1', async () => {
    const root = tempDir()
    const store = new Store(root)
    for (let i = 0; i < 6; i++) run(store, 't', { a: [[0, 1].includes(i) ? 'failed' : 'passed'], b: [[1, 2].includes(i) ? 'failed' : 'passed'] })
    store.close()
    const kinds = async () => JSON.parse((await bbyu(root, 'flakes', '--suite', 'unit', '--json')).stdout).groups.map((g: { kind: string }) => g.kind)
    // a and b share one of three failing runs: Jaccard distance 2/3.
    expect(await kinds()).toEqual(['fingerprint', 'fingerprint'])
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'flake: { cluster_distance: 0.7 }\n')
    expect(await kinds()).toEqual(['cluster'])
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'flake: { cluster_distance: 2 }\n')
    const bad = await bbyu(root, 'flakes')
    expect(bad.code).not.toBe(0)
    expect(bad.stderr).toContain('flake.cluster_distance')
  })

  it('finds one flaky test in a single Playwright report with a pass on retry', async () => {
    const root = tempDir()
    expect((await bbyu(root, 'ingest', path.join(FIX, 'playwright-retry.json'), '--suite', 'e2e', '--format', 'playwright-json')).code).toBe(0)
    const r = JSON.parse((await bbyu(root, 'flakes', '--suite', 'e2e', '--json')).stdout)
    expect(r.flaky).toHaveLength(1)
    expect(r.flaky[0]).toMatchObject({ test: 'notes.spec.js › saves a note [chromium]', flips: 1, retryPasses: 1 })
    expect(r.flaky[0].fingerprints).toHaveLength(1)
    const text = (await bbyu(root, 'flakes', '--suite', 'e2e')).stdout
    expect(text).toContain('1 passed on retry  notes.spec.js › saves a note [chromium]')
  })

  it('joins CI reports of one commit, and fingerprints JUnit failures that differ only in pid, port, path and duration as one', async () => {
    const root = tempRepo()
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    for (const f of ['junit-fail-a.xml', 'junit-pass.xml', 'junit-fail-b.xml']) expect((await bbyu(root, 'ingest', path.join(FIX, f), '--suite', 'unit', '--format', 'junit', '--commit', head)).code).toBe(0)
    const r = JSON.parse((await bbyu(root, 'flakes', '--suite', 'unit', '--json')).stdout)
    expect(r.flaky).toHaveLength(1)
    expect(r.flaky[0]).toMatchObject({ test: 'test/my_app/cart_test.exs › test adds an item', flips: 2, observations: 3 })
    expect(r.flaky[0].fingerprints).toHaveLength(1)
    const store = new Store(root)
    expect(new Set(store.runs('unit').map((x) => x.tree_hash))).toEqual(new Set([commitTreeHash(root, head)]))
    store.close()
    expect((await bbyu(root, 'ingest', path.join(FIX, 'junit-pass.xml'), '--suite', 'unit', '--format', 'junit', '--commit', 'not-a-sha')).code).toBe(2)
  })
})

describe('tree hash', () => {
  it('is the HEAD tree when clean, and changes with the working diff and untracked files but not with .bbyu', () => {
    const root = tempRepo()
    const g = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim()
    writeFileSync(path.join(root, 'a.txt'), 'one\n')
    g('add', '.')
    g('commit', '-q', '-m', 'a')
    const clean = gitTreeHash(root)
    expect(clean).toBe(g('rev-parse', 'HEAD^{tree}'))
    mkdirSync(path.join(root, '.bbyu'))
    writeFileSync(path.join(root, '.bbyu', 'bbyu.db'), 'x')
    expect(gitTreeHash(root)).toBe(clean)
    writeFileSync(path.join(root, 'a.txt'), 'two\n')
    const dirty = gitTreeHash(root)
    expect(dirty).toMatch(new RegExp(`^${clean}\\+[0-9a-f]{16}$`))
    writeFileSync(path.join(root, 'b.txt'), 'new\n')
    expect(gitTreeHash(root)).not.toBe(dirty)
    expect(gitTreeHash(tempDir())).toBeNull()
    expect(commitTreeHash(root, 'abc1234')).toBe('commit:abc1234')
  })
})

describe('format', () => {
  it('prints one block per group with rates, intervals and conditions', () => {
    const store = new Store(tempDir())
    for (const [load, status] of LOADED) run(store, 't', { a: [status] }, { loadBefore: load })
    const text = formatFlakes(analyzeFlakes(store, 'unit', { ...opts, load: LOAD }))
    expect(text).toContain('flaky run rate 40% (4 of 10 runs)')
    expect(text).toContain('  40% [17%–69%] 4/10  test/a_test.exs › a')
    expect(text).toContain('          cpu-associated: load average before the run: AUC 1.00')
    store.close()
  })
})
