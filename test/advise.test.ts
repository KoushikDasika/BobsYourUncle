import { describe, expect, it } from 'vitest'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { Args } from '../src/cli/args.js'
import { parseAbArgs } from '../src/cli/abargs.js'
import { defaultConfig, parseConfig } from '../src/core/config.js'
import type { RunnerKind } from '../src/core/model.js'
import { CLASS_AXES, STRATEGIES, instruction, strategyIdiom } from '../src/core/strategies.js'
import { advise, assertAdviseReports, formatAdvise, similarRuns, suiteLang, type Advice, type AdviseInput, type AdviseReport } from '../src/engine/advise.js'
import { buildLedger, type LedgerTest } from '../src/engine/ledger.js'
import { IDIOMS } from '../src/rules/idioms.js'
import { Store } from '../src/store/db.js'
import { findingId } from '../src/core/findings.js'
import { saveProbe, upsertMeasured } from '../src/probes/common.js'
import type { TestStatus } from '../src/core/model.js'

const PILOT = path.join(import.meta.dirname, 'fixtures/pilot')

async function advised(root: string, ...argv: string[]): Promise<AdviseReport[]> {
  const r = await bbyu(root, 'advise', ...argv, '--json')
  expect(r.stderr).toBe('')
  expect(r.code).toBe(0)
  const v: unknown = JSON.parse(r.stdout)
  assertAdviseReports(v)
  return v
}

async function ingested(file: string, suite: string, format: string): Promise<string> {
  const root = tempDir()
  expect((await bbyu(root, 'ingest', path.join(PILOT, file), '--suite', suite, '--format', format)).code).toBe(0)
  return root
}

/** Split a printed command the way a POSIX shell would for the quoting `abCommand` uses. */
function shellWords(cmd: string): string[] {
  return [...cmd.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]!))
}

/** Every item's command parses with bbyu ab's own option reader, and its axes are the class's plus K. */
function checkProof(items: Advice[]): void {
  for (const a of items) {
    const words = shellWords(a.command)
    expect(words.slice(0, 2)).toEqual(['bbyu', 'ab'])
    const o = parseAbArgs(new Args(words.slice(2)))
    expect(o.suite).toBe(a.suite)
    expect(o.a && o.b).toBeTruthy()
    for (const axis of CLASS_AXES[a.class]) expect(a.axes).toContain(axis)
    if (a.class !== 3) expect(a.axes).toContain('K')
  }
}

const noSaving = (text: string) => expect(text.split('\n').filter((l) => /\bsaved?\b|\bsaving/i.test(l))).toEqual([])

describe('bbyu advise on the pilot fixtures', () => {
  it('ranks compute-once first on Overdrive, with the backup_test.gd cases', async () => {
    const root = await ingested('overdrive/shard_times.txt', 'unit', 'shard-times')
    const [r] = await advised(root, '--suite', 'unit', '--top', '5')
    expect(r!.items).toHaveLength(5)
    const first = r!.items[0]!
    expect(first).toMatchObject({ strategy: 'compute-once', class: 2, lang: 'gdscript', construct: 'before()', secondsAtStake: 335.4 })
    expect(first.tests).toHaveLength(10)
    expect(first.tests.every((t) => t.file === 'tests/unit/backup_test.gd')).toBe(true)
    expect(first.tests[0]).toEqual({ file: 'tests/unit/backup_test.gd', case: 'test_two_strikes_keep_the_boss_fight_lengths_on_crown', project: '', seconds: 57.6 })
    expect(first.instruction).toContain('`before()`')
    checkProof(r!.items)
    const text = (await bbyu(root, 'advise', '--suite', 'unit', '--top', '5')).stdout
    expect(text).toContain('1. compute-once (class 2: same claims, fewer executions) · 335.4 s at stake (18.0% of the suite)')
    expect(text).toContain('   prove: bbyu ab --suite unit --a HEAD --b WORKTREE\n   axes: K, R, O, F, P (not measurable yet: K, R, P)')
    noSaving(text)
  })

  it('names lean-process for a GdUnit4 suite with no headless run, last, with its stake unmeasured', async () => {
    const root = await ingested('overdrive/shard_times.txt', 'unit', 'shard-times')
    const items = (await advised(root, '--suite', 'unit', '--top', '100'))[0]!.items
    const lean = items.at(-1)!
    expect(lean).toMatchObject({ strategy: 'lean-process', class: 1, secondsAtStake: null, share: null, construct: '--headless', command: 'bbyu ab --suite unit --a WORKTREE --b WORKTREE@headless' })
    expect(lean.axes).toEqual(['K', 'O', 'F', 'P'])
    expect(items.filter((a) => a.strategy === 'compute-once').length).toBeGreaterThan(5)
  })

  it('reports collapse-matrix for the harness theme by page family with its share of suite time', async () => {
    const root = await ingested('harness/e2e.list.log', 'e2e', 'playwright-list')
    const [r] = await advised(root)
    const theme = r!.items[0]!
    expect(theme).toMatchObject({ strategy: 'collapse-matrix', class: 2, lang: 'javascript', construct: 'projects', secondsAtStake: 184.435, share: 0.4323 })
    expect(theme.evidence).toBe('tests/pages/theme.spec.js: 240 tests (240 titles) of one generated family `* * passes color contrast`, 43.2% of suite time')
    expect(theme.tests).toHaveLength(240)
    const layout = r!.items.find((a) => a.evidence.includes('projects ('))!
    expect(layout).toMatchObject({ strategy: 'collapse-matrix', share: 0.2262 })
    expect(layout.evidence).toBe('32 titles in 7 files each run in 5 projects (iphone18promax, laptop15, laptop17, mbp13, ultrawide34), 22.6% of suite time')
    checkProof(r!.items)
    const text = (await bbyu(root, 'advise')).stdout
    expect(text).toContain('1. collapse-matrix (class 2: same claims, fewer executions) · 184.4 s at stake (43.2% of the suite)')
    expect(text).toContain('     … 235 more (--json)')
    noSaving(text)
  })
})

/** A ledger of `tests` and the input around it, with nothing else found. */
function input(tests: Omit<LedgerTest, 'id' | 'status' | 'project'>[], over: Partial<AdviseInput> = {}): AdviseInput {
  const all = tests.map((t, i) => ({ id: i + 1, status: 'passed' as const, project: '', ...t }))
  const config = defaultConfig()
  return {
    suite: 'unit',
    runner: null,
    tests: all,
    ledger: buildLedger(all, { suite: 'unit', runs: [1], budgets: config.budgets, layers: over.layers ?? {}, top: 10 }),
    layers: {},
    budgets: config.budgets,
    advise: config.advise,
    findings: [],
    variants: [''],
    headlessVariant: 'headless',
    wall: null,
    measurable: { K: true, R: true },
    deadWeight: null,
    matrix: null,
    ...over,
  }
}

const RIDES = [
  { file: 'a_test', case: 'rides crown', seconds: 30 },
  { file: 'a_test', case: 'rides spire', seconds: 28 },
  { file: 'a_test', case: 'checks the menu', seconds: 0.01 },
]
const withExt = (ext: string) => RIDES.map((t) => ({ ...t, file: `${t.file}${ext}` }))

describe('advise detectors', () => {
  it('names the native compute-once construct for each runner', () => {
    const cases: [RunnerKind, string, string][] = [
      ['exunit', '.exs', 'setup_all'],
      ['gdunit4', '.gd', 'before()'],
      ['playwright', '.spec.js', 'worker-scoped fixture'],
    ]
    for (const [runner, ext, construct] of cases) {
      const [item] = advise(input(withExt(ext), { runner })).items
      expect(item).toMatchObject({ strategy: 'compute-once', construct, secondsAtStake: 58 })
      expect(item!.instruction).toContain(construct === 'worker-scoped fixture' ? 'a worker-scoped fixture' : `\`${construct}\``)
    }
  })

  it('writes every strategy in the idiom of each stack', () => {
    for (const s of STRATEGIES)
      for (const lang of ['elixir', 'gdscript', 'javascript'] as const) {
        const idiom = strategyIdiom(s, lang)
        const text = instruction(s, lang)
        if (idiom) expect(text.toLowerCase()).toContain(idiom.construct.toLowerCase())
        expect(text).not.toMatch(/\bsaved\b/i)
        // Nothing from another stack's row of the same need.
        if (s.need) for (const other of (['elixir', 'gdscript', 'javascript'] as const).filter((l) => l !== lang)) if (!IDIOMS[s.need][lang].form.includes(IDIOMS[s.need][other].construct)) expect(text).not.toContain(IDIOMS[s.need][other].construct)
      }
  })

  it('groups only cases within 20% of each other', () => {
    expect(similarRuns([{ seconds: 10 }, { seconds: 8 }, { seconds: 7.9 }, { seconds: 7 }, { seconds: 1 }]).map((r) => r.map((t) => t.seconds))).toEqual([[10, 8], [7.9, 7]])
    expect(advise(input([{ file: 'a.gd', case: 'one', seconds: 30 }, { file: 'a.gd', case: 'two', seconds: 10 }], { variants: ['headless'] })).items).toEqual([])
  })

  it('pushes down a unit file whose median case is large', () => {
    const tests = [
      { file: 'tests/unit/sim_test.gd', case: 'a', seconds: 3 },
      { file: 'tests/unit/sim_test.gd', case: 'b', seconds: 9 },
      { file: 'tests/unit/sim_test.gd', case: 'c', seconds: 0.1 },
      { file: 'tests/unit/fast_test.gd', case: 'd', seconds: 0.1 },
    ]
    const items = advise(input(tests, { layers: { unit: 'tests/unit/**' }, variants: ['headless'] })).items
    expect(items.map((a) => [a.strategy, a.secondsAtStake, a.construct])).toEqual([['push-down', 12.1, 'tests/integration']])
    expect(items[0]!.evidence).toBe('tests/unit/sim_test.gd is declared unit, but its median case takes 3.00 s, over the medium limit (2000 ms)')
  })

  it('turns serial-only and sleep findings into isolate-parallel and no-wait over the files they name', () => {
    const tests = [
      { file: 'e2e/a.spec.js', case: 'a', seconds: 1 },
      { file: 'e2e/b.spec.js', case: 'b', seconds: 2 },
    ]
    const findings = [
      { rule: 'sleep', file: 'e2e/b.spec.js', line: 4, message: 'waits' },
      { rule: 'serial-only', file: 'playwright.config.js', line: 8, message: '`workers: 1`' },
      { rule: 'no-assert', file: 'e2e/a.spec.js', line: 2, message: 'checks nothing' },
    ]
    const items = advise(input(tests, { runner: 'playwright', findings })).items
    expect(items.map((a) => [a.strategy, a.class, a.secondsAtStake, a.construct, a.tests.length])).toEqual([
      ['isolate-parallel', 1, 3, 'fullyParallel', 2],
      ['no-wait', 1, 2, 'web-first assertion', 1],
    ])
    expect(items[0]!.evidence).toBe('1 `serial-only` finding keep tests from running in parallel: playwright.config.js:8 (a suite-wide setting, so the whole suite is at stake)')
    expect(items[1]!.evidence).toBe('1 `sleep` finding wait a fixed time: e2e/b.spec.js:4')
    // Replay cases are recorded here, so bbyu ab requires R even for class 1.
    expect(items[0]!.axes).toEqual(['K', 'R', 'O', 'F', 'P'])
    expect(advise(input(tests, { runner: 'playwright', findings, measurable: { K: true, R: false } })).items[0]!.axes).toEqual(['K', 'O', 'F', 'P'])
  })

  it('flags a timed run far over its planned shard time', () => {
    const tests = [{ file: 'a.exs', case: 'a', seconds: 100 }]
    const over = advise(input(tests, { runner: 'exunit', wall: { run: 3, seconds: 80, summed: 100, workers: 2 } })).items
    expect(over.map((a) => [a.strategy, a.secondsAtStake, a.construct])).toEqual([['shard-by-time', 30, '--partitions']])
    expect(over[0]!.evidence).toBe('run #3 took 80.0 s wall against 50.0 s planned (100.0 s of test time over 2 workers), 1.60× the plan: untimed cases, uneven shards or contention')
    expect(advise(input(tests, { runner: 'exunit', wall: { run: 3, seconds: 60, summed: 100, workers: 2 } })).items).toEqual([])
  })

  it('proposes dead weight to a person only when a kill matrix exists', () => {
    const tests = [{ file: 'a.exs', case: 'a', seconds: 1 }]
    expect(advise(input(tests, { runner: 'exunit' })).items).toEqual([])
    const [item] = advise(input(tests, { runner: 'exunit', deadWeight: [{ file: 'a.exs', case: 'a', project: '', seconds: 1 }], matrix: { setId: 4, mutants: 30 } })).items
    expect(item).toMatchObject({ strategy: 'drop-dead-weight', forPerson: true, secondsAtStake: 1, evidence: '1 test add no kill to the greedy cover of mutant set #4 (30 sampled mutants)' })
    expect(item!.instruction).toMatch(/^For a person to decide/)
    expect(item!.instruction).toContain('bbyu never removes a test')
    expect(formatAdvise([advise(input(tests, { runner: 'exunit', deadWeight: [{ file: 'a.exs', case: 'a', project: '', seconds: 1 }], matrix: { setId: 4, mutants: 30 } }))])).toContain('· for a person to decide')
  })

  it('says which of K and R cannot be measured yet', () => {
    const [item] = advise(input(withExt('.exs'), { runner: 'exunit', measurable: { K: false, R: false } })).items
    expect(item!.axes).toEqual(['K', 'R', 'O', 'F', 'P'])
    expect(item!.notMeasurable.map((n) => n.axis)).toEqual(['K', 'R', 'P'])
    expect(item!.notMeasurable[0]!.reason).toContain('bbyu quality mutate --suite unit')
    const text = formatAdvise([advise(input(withExt('.exs'), { runner: 'exunit', measurable: { K: false, R: false } }))])
    expect(text).toContain('not measurable yet:\n  K: no frozen mutant set for suite unit yet')
  })

  it('quotes a suite name the shell would split, and still parses', () => {
    const [item] = advise(input(withExt('.exs'), { suite: "it's slow", runner: 'exunit' })).items
    expect(item!.command).toBe("bbyu ab --suite 'it'\\''s slow' --a HEAD --b WORKTREE")
    checkProof([item!])
  })

  it('falls back to the files for the stack, and to a plain title when they name none', () => {
    expect(suiteLang('command', ['a.gd', 'b.gd', 'c.exs'])).toBe('gdscript')
    expect(suiteLang(null, ['tests/math.tests'])).toBeNull()
    const [item] = advise(input(RIDES.map((t) => ({ ...t, file: 'tests/a.tests' })))).items
    expect(item).toMatchObject({ lang: null, construct: null, instruction: 'Compute an expensive deterministic result once.' })
  })

  it('rejects JSON that is not an advise report', () => {
    expect(() => assertAdviseReports({})).toThrow('$: expected an array')
    expect(() => assertAdviseReports([{ suite: 'u', runs: [1], tests: 1, seconds: 1, items: [{ strategy: 'x' }] }])).toThrow(/^\$\[0\]\.items\[0\]\.class: unexpected value/)
  })
})

describe('bbyu advise from the store', () => {
  it('reads findings, variants, timed runs and the kill matrix of a real project', async () => {
    const root = toyProject()
    appendFileSync(path.join(root, 'tests/math.tests'), 'adds_again 60 check:src/sum.txt=4\n')
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    expect((await bbyu(root, 'mutate', '--matrix')).code).toBe(0)
    const s = new Store(root)
    s.db.prepare("INSERT INTO findings (id, rule, kind, subject, file, line, severity, message, fix, first_seen, last_seen) VALUES ('bbyu-1', 'sleep', 'static', 's', 'tests/math.tests', 3, 'medium', 'waits', 'f', 0, 0)").run()
    s.db.prepare("INSERT INTO findings (id, rule, kind, subject, file, line, severity, message, fix, confirmed, first_seen, last_seen) VALUES ('bbyu-2', 'serial-only', 'inferential', 's', 'tests/math.tests', 1, 'low', 'hidden', 'f', 0, 0, 0)").run()
    s.close()
    const [r] = await advised(root, '--top', '20')
    const ids = r!.items.map((a) => a.strategy)
    expect(ids).toContain('drop-dead-weight')
    expect(ids).toContain('no-wait')
    // A nomination (confirmed = 0) never becomes advice.
    expect(ids).not.toContain('isolate-parallel')
    const dead = r!.items.find((a) => a.strategy === 'drop-dead-weight')!
    expect(dead.tests.map((t) => t.case)).toContain('adds_again')
    expect(dead.notMeasurable.map((n) => n.axis)).toEqual(['R', 'P'])
    for (const a of r!.items) expect(a.axes).toContain('K')
    checkProof(r!.items)
    noSaving((await bbyu(root, 'advise', '--top', '20')).stdout)
  })

  it("leaves another suite's findings out, even when the suites share a cwd", async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('suites:\n', 'suites:\n  other:\n    runner: command\n    run: "true"\n    report: "{report_dir}/r.xml"\n    tests: ["other/**/*.tests"]\n'))
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    const s = new Store(root)
    s.db.prepare("INSERT INTO findings (id, rule, kind, subject, file, line, severity, message, fix, first_seen, last_seen) VALUES ('bbyu-1', 'sleep', 'static', 's', 'other/slow.tests', 3, 'medium', 'waits', 'f', 0, 0)").run()
    s.close()
    const [r] = await advised(root, '--suite', 'toy', '--top', '20')
    expect(r!.items.map((a) => a.strategy)).not.toContain('no-wait')
  })

  it('takes its thresholds from config and refuses a bad one', async () => {
    const root = await ingested('harness/e2e.list.log', 'e2e', 'playwright-list')
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'advise:\n  matrix_share: 0.5\n')
    expect((await advised(root)).flatMap((r) => r.items.map((a) => a.strategy))).not.toContain('collapse-matrix')
    expect(() => parseConfig('advise:\n  shard_factor: 0.5\n')).toThrow('advise.shard_factor')
    expect(parseConfig('advise:\n  shard_factor: 2\n').advise).toEqual({ matrix_share: 0.1, shard_factor: 2 })
  })

  it('says when there is nothing to advise on', async () => {
    const root = tempDir()
    expect((await bbyu(root, 'advise')).stdout).toBe('no runs yet; use bbyu suite ingest or bbyu suite run\n')
    const r = await bbyu(root, 'advise', '--suite', 'nope')
    expect([r.code, r.stderr]).toEqual([2, expect.stringContaining('no runs for suite nope')])
    expect((await bbyu(root, 'advise', '--frob')).code).toBe(2)
    const toy = await ingested('overdrive/shard_times.txt', 'unit', 'shard-times')
    writeFileSync(path.join(toy, 'bbyu.config.yaml'), readFileSync(path.join(import.meta.dirname, 'fixtures/toy/bbyu.config.yaml'), 'utf8').replace('toy:', 'unit:').replace('runner: command', 'runner: gdunit4') + 'budgets: { small_ms: 100, medium_ms: 100000 }\n')
    const quiet = (await advised(toy, '--suite', 'unit'))[0]!
    expect(quiet.items.map((a) => a.strategy)).toEqual(['lean-process'])
    expect(formatAdvise([{ ...quiet, items: [] }])).toContain('  no hot spot matches a strategy')
  })
})

describe('bbyu advise: flake groups', () => {
  /** A store where p, q and r fail together in three runs, s alone in one, and two slow near-equal cases repeat a computation. */
  function flakyStore(): string {
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n')
    const store = new Store(root)
    const fails: Record<string, number[]> = { p: [1, 4, 7], q: [1, 4, 7], r: [1, 4, 7], s: [2] }
    for (let i = 0; i < 10; i++) {
      const flaky = Object.entries(fails).map(([name, at]) => ({ suite: 'unit', file: 'test/a_test.exs', case: name, status: (at.includes(i) ? 'failed' : 'passed') as TestStatus, seconds: 1, attempt: 1 }))
      const heavy = ['heavy one', 'heavy two'].map((name) => ({ suite: 'unit', file: 'test/b_test.exs', case: name, status: 'passed' as TestStatus, seconds: 12, attempt: 1 }))
      store.recordRun({ suite: 'unit', startedAt: 1_000 + i, status: flaky.some((t) => t.status === 'failed') ? 'failed' : 'passed', treeHash: 't', wallSeconds: 10 }, [...flaky, ...heavy])
    }
    const p = 'test/a_test.exs › p'
    saveProbe(store, 'flake', 'unit', { results: [{ test: p, file: 'test/a_test.exs', finding: findingId('flaky', `unit:${p}`), class: 'async-wait', fix: 'Wait for the event itself', provoked: false }] })
    store.close()
    return root
  }

  it('offers the hardware sweep for a classed flake group that goes with host load', async () => {
    const root = flakyStore()
    const store = new Store(root)
    upsertMeasured(store, 'unit', [{ rule: 'load-sensitive', subject: 'test/a_test.exs › q', file: 'test/a_test.exs', value: 0.9, message: 'CPU-load sensitive', fix: 'Confirm first' }])
    store.close()
    const cluster = (await advised(root))[0]!.items[0]!
    expect(cluster.evidence).toMatch(/^3 tests failing in the same runs \(class async-wait\).*; bbyu probe hardware --suite unit runs the suite on less hardware/)
  })

  it('gives one item per flake group, ranked with the rest by seconds lost, with its class, repro and verify commands', async () => {
    const root = flakyStore()
    const [r] = await advised(root)
    expect(r!.items.map((a) => [a.strategy, a.secondsAtStake])).toEqual([
      ['fix-flake', 30],
      ['compute-once', 24],
      ['fix-flake', 10],
    ])
    const [cluster, , single] = r!.items
    const idOf = (name: string) => findingId('flaky', `unit:test/a_test.exs › ${name}`)
    expect(cluster).toMatchObject({ class: 1, axes: ['F'], notMeasurable: [], command: `bbyu flake verify ${idOf('p')}`, repro: `bbyu flake repro ${idOf('p')}` })
    expect(cluster!.evidence).toBe('3 tests failing in the same runs (class async-wait), 30.0 s lost to failed attempts and reruns over 3 runs')
    expect(cluster!.tests.map((t) => t.case).sort()).toEqual(['p', 'q', 'r'])
    expect(cluster!.instruction).toMatch(/^Wait for the event itself\. Read the class .* does not count\.$/)
    expect(single).toMatchObject({ command: `bbyu flake verify ${idOf('s')}`, repro: 'bbyu flake hunt --suite unit --tests test/a_test.exs' })
    expect(single!.evidence).toMatch(/^test\/a_test\.exs › s \(no class named yet\), 10\.0 s lost/)
    // A flake no hunt classed may be about hardware: the sweep is offered. A classed one is not sent there.
    expect(single!.evidence).toMatch(/; bbyu probe hardware --suite unit runs the suite on less hardware to find the resource it needs$/)
    const text = (await bbyu(root, 'advise')).stdout
    expect(text).toContain(`   repro: bbyu flake repro ${idOf('p')}\n   verify: bbyu flake verify ${idOf('p')}\n   axes: F\n`)
    noSaving(text)
  })

  it('leaves out a test verified fixed since its flips', async () => {
    const root = flakyStore()
    const store = new Store(root)
    saveProbe(store, 'flake-verify', 'unit', { test: 'test/a_test.exs › s', confirmed: true })
    store.close()
    const [r] = await advised(root)
    expect(r!.items.map((a) => a.strategy)).toEqual(['fix-flake', 'compute-once'])
  })
})
