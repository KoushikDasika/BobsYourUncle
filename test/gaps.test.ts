import { afterEach, describe, expect, it, vi } from 'vitest'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { gapFingerprint, makeGap, noteCrash, ownFrames, safeKey, takeGaps } from '../src/core/gaps.js'
import { parseArm, runExperiment, type RepRunner } from '../src/engine/ab.js'
import { countOpenGaps, listGaps, recordGaps, type GapRow } from '../src/store/gaps.js'
import { Store } from '../src/store/db.js'
import { AGENTS_SECTION } from '../src/cli/install.js'
import { TOOLS } from '../src/mcp/server.js'

/** A directory bbyu was set up in: it has a `.bbyu`, so gaps are kept. */
function project(files: Record<string, string> = {}): string {
  const root = tempDir('bbyu-gaps-')
  mkdirSync(path.join(root, '.bbyu'))
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), text)
  }
  return root
}

async function gaps(root: string, ...flags: string[]): Promise<GapRow[]> {
  const r = await bbyu(root, 'gaps', '--json', ...flags)
  expect(r.code).toBe(0)
  return JSON.parse(r.stdout)
}

const byKind = (rows: GapRow[], kind: string) => rows.filter((g) => g.kind === kind)

const BROKEN_EXS = 'defmodule BrokenTest do\n  use ExUnit.Case\n\n  test "adds" do\n    assert 1 + 1 == 2\n'

const sleepyExs = (allow: string) => `defmodule CartTest do
  use ExUnit.Case

  test "adds an item" do
    ${allow}
    Process.sleep(100)
    assert Cart.count() == 1
  end
end
`

const GD_SLEEP = 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tawait get_tree().create_timer(0.5).timeout\n\tassert_bool(Door.is_open()).is_true()\n'

afterEach(() => {
  takeGaps()
})

describe('the gap record', () => {
  it('records a syntax error once per fingerprint and raises its count on a second run', async () => {
    const root = project({ 'test/broken_test.exs': BROKEN_EXS })
    await bbyu(root, 'lint')
    const first = byKind(await gaps(root), 'parse-error')
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ fingerprint: 'parse-error:elixir:elixir', stack: 'elixir', count: 1, state: 'open' })
    expect(first[0]!.detail).toMatch(/^grammar tree-sitter-elixir [0-9a-f]{10}; first error under \S+$/)
    await bbyu(root, 'lint')
    const again = byKind(await gaps(root), 'parse-error')
    expect(again).toHaveLength(1)
    expect(again[0]!.count).toBe(2)
    expect(again[0]!.first_seen).toBe(first[0]!.first_seen)
  })

  it('records a report element bbyu does not read, and cases without a time, as ingest loss', async () => {
    const root = project({
      'junit.xml': '<testsuites><testsuite name="s" tests="2"><testcase name="a" classname="Cart" time="0.1"><attachment>shot.png</attachment></testcase><testcase name="b" classname="Cart"/></testsuite></testsuites>',
    })
    expect((await bbyu(root, 'ingest', 'junit.xml', '--suite', 'unit', '--format', 'junit')).code).toBe(0)
    expect((await bbyu(root, 'ingest', 'junit.xml', '--suite', 'unit', '--format', 'junit')).code).toBe(0)
    const loss = byKind(await gaps(root), 'ingest-loss')
    expect(loss.map((g) => [g.key.replace(/:[0-9a-f]{8}$/, ':<hash>'), g.count])).toEqual([
      ['junit:missing-time', 2],
      ['junit:unknown-element:<hash>', 2],
    ])
    const unknown = loss.find((g) => g.key.startsWith('junit:unknown-element:'))!
    expect(unknown.key).toMatch(/^junit:unknown-element:[0-9a-f]{8}$/)
    // The element's name is the report's: only the local note holds it.
    expect(unknown.detail).toBe('an element bbyu does not read')
    expect(unknown.note).toBe('<attachment>')
    expect(loss.find((g) => g.key === 'junit:missing-time')!.detail).toBe('1 case without a time, recorded as 0 s')
  })

  it('records a report that counts tests but yields no case', async () => {
    const root = project({ 'junit.xml': '<testsuites tests="3"><testsuite name="s" tests="3"></testsuite></testsuites>' })
    await bbyu(root, 'ingest', 'junit.xml', '--suite', 'unit', '--format', 'junit')
    expect(byKind(await gaps(root), 'ingest-loss').map((g) => g.key)).toEqual(['junit:no-case'])
  })

  it('reads a Playwright report\'s own count to tell a lost case from an empty run', async () => {
    const root = project({
      'pw.json': JSON.stringify({ suites: [], stats: { expected: 2, unexpected: 0, flaky: 0 } }),
      'empty.json': JSON.stringify({ suites: [], stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 1 } }),
      'pw.log': '\x1b[32m  ✓ 1 [chromium] › e2e/cart.spec.ts › adds\x1b[0m\n\n  2 passed (1.2s)\n',
      'none.log': 'Running 0 tests using 1 worker\n',
      'shard_times.txt': '# no cases yet\n',
    })
    await bbyu(root, 'ingest', 'shard_times.txt', '--suite', 'unit', '--format', 'shard-times')
    await bbyu(root, 'ingest', 'empty.json', '--suite', 'e2e', '--format', 'playwright-json')
    await bbyu(root, 'ingest', 'none.log', '--suite', 'e2e', '--format', 'playwright-list')
    expect(await gaps(root)).toEqual([])
    await bbyu(root, 'ingest', 'pw.json', '--suite', 'e2e', '--format', 'playwright-json')
    await bbyu(root, 'ingest', 'pw.log', '--suite', 'e2e', '--format', 'playwright-list')
    expect(byKind(await gaps(root), 'ingest-loss').map((g) => g.key)).toEqual(['playwright-json:no-case', 'playwright-list:no-case'])
  })

  it('records the axis an inconclusive experiment could not measure, keyed by axis and reason', async () => {
    const root = toyProject()
    takeGaps()
    const store = new Store(root)
    const runRep: RepRunner = async (arm) => {
      const wall = arm.spec.label === 'A' ? 2 : 1
      return { runId: null, status: 'passed', wallSeconds: wall, cpuSeconds: null, testSeconds: wall, outcomes: new Map([['t.tests › x', 'passed' as const]]) }
    }
    try {
      for (let i = 0; i < 2; i++) {
        const r = await runExperiment(root, store, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, runRep, kills: false })
        expect(r.verdict).toBe('inconclusive')
        expect(r.axes.find((a) => a.axis === 'K')).toMatchObject({ measured: false, code: 'not-run' })
        recordGaps(store, takeGaps(), '0.0.0')
      }
      const rows = byKind(listGaps(store), 'axis-not-measured')
      expect(rows.map((g) => [g.fingerprint, g.stack, g.count])).toEqual([['axis-not-measured:K:not-run', 'command', 2]])
      expect(rows[0]!.detail).toBe('K (kills) required, not measured; verdict inconclusive')
    } finally {
      store.close()
    }
  })

  it('records ack --false-positive and an fp: suppression as rule-false-positive; a plain ack or suppression records nothing', async () => {
    const root = project({ 'tests/unit/door_test.gd': GD_SLEEP })
    const listed = JSON.parse((await bbyu(root, 'findings', '--json')).stdout) as { id: string; rule: string }[]
    const f = listed.find((x) => x.rule === 'sleep')!
    expect((await bbyu(root, 'ack', f.id, 'the door animation is real time')).code).toBe(0)
    expect(byKind(await gaps(root), 'rule-false-positive')).toEqual([])
    const acked = await bbyu(root, 'ack', '--false-positive', f.id, 'it awaits a signal, not a timer')
    expect(acked.code).toBe(0)
    expect(acked.stdout).toContain('recorded as a false positive')
    const fp = byKind(await gaps(root), 'rule-false-positive')
    expect(fp.map((g) => [g.fingerprint, g.stack, g.note])).toEqual([['rule-false-positive:sleep:gdscript', 'gdscript', 'it awaits a signal, not a timer']])

    const plain = project({ 'test/cart_test.exs': sleepyExs('# bbyu:allow sleep the cart debounce is real time') })
    await bbyu(plain, 'lint')
    expect(byKind(await gaps(plain), 'rule-false-positive')).toEqual([])
    const marked = project({ 'test/cart_test.exs': sleepyExs('# bbyu:allow sleep fp: it waits on a port, not a clock') })
    await bbyu(marked, 'lint')
    const rows = byKind(await gaps(marked), 'rule-false-positive')
    expect(rows.map((g) => [g.fingerprint, g.detail, g.note])).toEqual([['rule-false-positive:sleep:elixir', 'suppression marked fp:', null]])
  })

  it('counts test files in languages bbyu cannot read', async () => {
    const root = project({ 'py/test_cart.py': '', 'py/cart_test.py': '', 'go/cart_test.go': '', 'test/cart_test.exs': sleepyExs('') })
    await bbyu(root, 'lint')
    expect(byKind(await gaps(root), 'unsupported-language').map((g) => [g.fingerprint, g.detail])).toEqual([
      ['unsupported-language:go', '1 test file not linted'],
      ['unsupported-language:python', '2 test files not linted'],
    ])
  })

  it('records a runner bbyu cannot run when init finds one', async () => {
    const root = tempDir('bbyu-gaps-init-')
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^3', '@playwright/test': '^1' } }))
    writeFileSync(path.join(root, 'pytest.ini'), '[pytest]\n')
    mkdirSync(path.join(root, 'web'))
    writeFileSync(path.join(root, 'web/package.json'), '{ not json')
    expect((await bbyu(root, 'init')).code).toBe(0)
    expect(byKind(await gaps(root), 'unsupported-runner').map((g) => g.fingerprint)).toEqual(['unsupported-runner:pytest', 'unsupported-runner:vitest'])
  })

  it('keeps project text out of every fingerprint and detail (canary repository)', async () => {
    const C = 'zqcanary7731'
    const root = project({
      [`test/${C}/${C}_test.exs`]: BROKEN_EXS.replace('BrokenTest', `${C}Test`).replace('"adds"', `"${C}"`),
      [`test/${C}_cart_test.exs`]: sleepyExs(`# bbyu:allow sleep fp: ${C} waits on a port`).replace('adds an item', C),
      [`${C}/test_${C}.py`]: `def test_${C}(): pass\n`,
      [`${C}.xml`]: `<testsuites><testsuite name="${C}" tests="2"><testcase name="${C}" classname="${C}"><${C}>${C}</${C}></testcase><testcase name="${C}2" classname="${C}" time="1"><failure message="${C}">${C}</failure></testcase></testsuite></testsuites>`,
      'package.json': JSON.stringify({ name: C, devDependencies: { jest: '^29' } }),
    })
    await bbyu(root, 'init')
    await bbyu(root, 'lint')
    await bbyu(root, 'ingest', `${C}.xml`, '--suite', 'unit', '--format', 'junit')
    await bbyu(root, 'gap', 'add', 'other', `${C} broke`)
    const rows = await gaps(root)
    expect(new Set(rows.map((g) => g.kind))).toEqual(new Set(['parse-error', 'rule-false-positive', 'unsupported-language', 'unsupported-runner', 'ingest-loss', 'other']))
    for (const g of rows) {
      expect(g.fingerprint).not.toContain(C)
      expect(g.key).not.toContain(C)
      expect(g.detail).not.toContain(C)
      expect(g.stack ?? '').not.toContain(C)
    }
    // The reporter's own words stay in the local note.
    expect(rows.find((g) => g.kind === 'other')!.note).toBe(`${C} broke`)
  })

  it('lists open gaps as JSON, and a dismissed one only with --all', async () => {
    const root = project()
    expect((await bbyu(root, 'gap', 'add', 'rule-miss', '--rule', 'sleep', '--lang', 'elixir', 'missed a sleep in a helper')).stdout).toBe('recorded rule-miss:sleep:elixir\n')
    expect((await bbyu(root, 'gap', 'add', 'unsupported-language', '--lang', 'python', 'pytest suites')).code).toBe(0)
    expect((await gaps(root)).map((g) => g.fingerprint)).toEqual(['rule-miss:sleep:elixir', 'unsupported-language:python'])
    expect((await bbyu(root, 'gap', 'dismiss', 'unsupported-language:python', 'no plan to support Python')).code).toBe(0)
    expect((await gaps(root)).map((g) => g.fingerprint)).toEqual(['rule-miss:sleep:elixir'])
    const all = await gaps(root, '--all')
    expect(all.map((g) => [g.fingerprint, g.state])).toEqual([
      ['rule-miss:sleep:elixir', 'open'],
      ['unsupported-language:python', 'dismissed'],
    ])
    const text = (await bbyu(root, 'gaps', '--all')).stdout
    expect(text).toContain('1 open gap, 1 dismissed')
    expect(text).toContain('  rule-miss:sleep:elixir  ×1  ')
    expect((await bbyu(root, 'status')).stdout).toContain('· 1 open gaps')
    expect((await bbyu(root, 'doctor')).stdout).toContain('gap rule-miss: 1 open, seen 1 times')
  })

  it('refuses a bad gap add or dismiss', async () => {
    const root = project()
    expect((await bbyu(root, 'gap', 'add', 'nope', 'x')).code).toBe(2)
    expect((await bbyu(root, 'gap', 'add', 'rule-false-positive', 'x')).code).toBe(2)
    expect((await bbyu(root, 'gap', 'add', 'rule-miss', '--rule', 'no-such-rule', 'x')).code).toBe(2)
    expect((await bbyu(root, 'gap', 'add', 'unsupported-language', 'x')).code).toBe(2)
    expect((await bbyu(root, 'gap', 'add', 'other')).code).toBe(2)
    expect((await bbyu(root, 'gap', 'dismiss', 'other:manual:00000000', 'why')).code).toBe(1)
    expect((await bbyu(root, 'gap', 'frob')).code).toBe(2)
    expect(await gaps(root)).toEqual([])
  })

  it('records a selftest rule under feedback.min_recall as rule-miss', async () => {
    const fixtures = path.join(import.meta.dirname, 'fixtures/selftest')
    const root = tempDir('bbyu-gaps-selftest-')
    cpSync(path.join(fixtures, 'clean'), root, { recursive: true })
    const test = path.join(root, 'test/my_app/cart_test.exs')
    // A reasoned allow silences one of the three sleeps selftest plants: recall 2/3.
    writeFileSync(test, readFileSync(test, 'utf8').replace('  test "adds an item" do\n', '  test "adds an item" do\n    # bbyu:allow sleep the cart debounce is real time\n'))
    mkdirSync(path.join(root, '.bbyu'))
    writeFileSync(path.join(root, '.bbyu/config.yaml'), 'rules:\n  sleep: off\n')
    expect((await bbyu(root, 'selftest', '--target', '.', '--rules', 'sleep')).code).toBe(0)
    const miss = byKind(await gaps(root), 'rule-miss')
    expect(miss.map((g) => [g.fingerprint, g.detail])).toEqual([['rule-miss:sleep:elixir', 'selftest recall 0.67 (2 of 3 planted faults), under min_recall 0.8']])

    writeFileSync(path.join(root, '.bbyu/config.yaml'), 'rules:\n  sleep: off\nfeedback:\n  min_recall: 0.5\n')
    expect((await bbyu(root, 'selftest', '--target', '.', '--rules', 'sleep')).code).toBe(0)
    expect(byKind(await gaps(root), 'rule-miss')[0]!.count).toBe(1)
  })

  it('keeps no gap in a directory bbyu was never set up in', async () => {
    const root = tempDir('bbyu-gaps-bare-')
    mkdirSync(path.join(root, 'test'))
    writeFileSync(path.join(root, 'test/broken_test.exs'), BROKEN_EXS)
    await bbyu(root, 'lint')
    expect(existsSync(path.join(root, '.bbyu'))).toBe(false)
    expect(takeGaps()).toEqual([])
  })
})

describe('a crash', () => {
  afterEach(() => {
    vi.doUnmock('../src/report/doctor.js')
    vi.resetModules()
  })

  it('is recorded with bbyu frames only, and the command still fails with its message', async () => {
    const root = project()
    vi.resetModules()
    vi.doMock('../src/report/doctor.js', async (orig) => ({
      ...(await orig<typeof import('../src/report/doctor.js')>()),
      doctor: () => {
        throw new TypeError(`cannot read ${root}/secret zqcanary7731`)
      },
    }))
    const { main } = await import('../src/cli/main.js')
    const io = { out: () => {}, err: () => {} }
    // Twice from one call site: the same crash, so one fingerprint.
    for (let i = 0; i < 2; i++) await expect(main(['doctor'], { cwd: root, io })).rejects.toThrow(/^cannot read .*zqcanary7731$/)
    const rows = byKind(await gaps(root), 'crash')
    expect(rows).toHaveLength(1)
    const g = rows[0]!
    expect(g.count).toBe(2)
    expect(g.key).toMatch(/^TypeError:[0-9a-f]{10}$/)
    expect(g.detail).toMatch(/^command repo-doctor; /)
    expect(g.detail).not.toContain('zqcanary7731')
    expect(g.detail).not.toContain(root)
    const frames = g.detail.replace(/^command repo-doctor; /, '').split(' < ')
    expect(frames.length).toBeGreaterThan(0)
    for (const f of frames) expect(f).toMatch(/^[\w.$<>[\] -]+@(src|test)\/[\w./-]+:\d+$/)
    expect(frames.some((f) => f.includes('@src/cli/main.ts:'))).toBe(true)
  })

  it('keeps only frames under bbyu and outside node_modules', () => {
    const stack = [
      'TypeError: x',
      '    at doctor (/opt/bbyu/dist/report/doctor.js:10:5)',
      '    at async Object.run (file:///opt/bbyu/dist/cli/main.js:20:7)',
      '    at parse (/opt/bbyu/node_modules/yaml/dist/index.js:1:1)',
      '    at user (/home/me/project/lib/thing.js:3:3)',
      '    at /opt/bbyu/dist/cli/args.js:4:4',
      '    at node:internal/process/task_queues:95:5',
    ].join('\n')
    expect(ownFrames(stack, 8, '/opt/bbyu')).toEqual(['doctor@dist/report/doctor.js:10', 'Object.run@dist/cli/main.js:20', '<anonymous>@dist/cli/args.js:4'])
    expect(ownFrames(stack, 1, '/opt/bbyu')).toEqual(['doctor@dist/report/doctor.js:10'])
    noteCrash('a string', 'lint')
    expect(takeGaps()).toEqual([{ kind: 'crash', key: expect.stringMatching(/^string:[0-9a-f]{10}$/), stack: null, detail: 'command lint; no bbyu frames' }])
  })
})

describe('gap keys and the store', () => {
  it('cleans key parts and joins them', () => {
    expect(safeKey('a b/c')).toBe('a-b-c')
    expect(safeKey('///')).toBe('none')
    expect(safeKey('x'.repeat(80))).toHaveLength(64)
    expect(makeGap('rule-miss', ['sleep', 'elixir'], 'elixir', 'd', 'n')).toEqual({ kind: 'rule-miss', key: 'sleep:elixir', stack: 'elixir', detail: 'd', note: 'n' })
    expect(gapFingerprint('crash', 'TypeError:abc')).toBe('crash:TypeError:abc')
  })

  it('keeps a dismissed gap dismissed when it is met again, and counts only open ones', () => {
    const root = project()
    const store = new Store(root)
    try {
      const g = makeGap('slow', ['hook-post-tool'])
      recordGaps(store, [g], '1.0.0', 1000)
      store.db.prepare("UPDATE gaps SET state = 'dismissed'").run()
      recordGaps(store, [g], '1.1.0', 2000)
      expect(countOpenGaps(store)).toBe(0)
      expect(listGaps(store, true)[0]).toMatchObject({ count: 2, first_seen: 1000, last_seen: 2000, bbyu_version: '1.1.0', state: 'dismissed' })
    } finally {
      store.close()
    }
  })
})

describe('agents can reach the gap record', () => {
  it('has MCP tools to list and add gaps, and the installed instructions name both commands', () => {
    const names = TOOLS.map((t) => t.name)
    expect(names).toContain('bbyu_gaps')
    expect(names).toContain('bbyu_gap_add')
    const add = TOOLS.find((t) => t.name === 'bbyu_gap_add')!
    expect(add.argv({ kind: 'other', text: 'it hung' })).toEqual(['gap', 'add', 'other', 'it hung'])
    expect(TOOLS.find((t) => t.name === 'bbyu_gaps')!.argv({})).toEqual(['gap', 'list', '--json'])
    expect(AGENTS_SECTION).toContain('bbyu finding ack <id> --false-positive')
    expect(AGENTS_SECTION).toContain('bbyu gap add <kind>')
  })
})
