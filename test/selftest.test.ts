import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { parseSource } from '../src/lang/source.js'
import { inject, INJECTED_RULES } from '../src/selftest/inject.js'
import { formatSelftest, parseLabels, PRECISION_FLOOR, scoreJudge, selftest, SelftestError } from '../src/selftest/score.js'
import { inputHash, recordNomination } from '../src/claims/nominations.js'
import { Store } from '../src/store/db.js'

const FIXTURES = path.join(import.meta.dirname, 'fixtures/selftest')
const CLEAN = path.join(FIXTURES, 'clean')

/** Path to a sha256 of every file under `root`. */
function hashes(root: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) Object.assign(out, hashes(root, r))
    else out[r] = createHash('sha256').update(readFileSync(path.join(root, r))).digest('hex')
  }
  return out
}

/** The clean fixture plus one ExUnit file that really sleeps: a planted false positive for `sleep`. */
function planted(): string {
  const root = tempDir('bbyu-selftest-target-')
  cpSync(CLEAN, root, { recursive: true })
  copyFileSync(path.join(FIXTURES, 'planted/test/my_app/debounce_test.exs'), path.join(root, 'test/my_app/debounce_test.exs'))
  return root
}

describe('bbyu selftest: injected smells', () => {
  it('scores every tier-0 rule at precision 1 and recall 1 on the clean fixture', async () => {
    const r = await selftest(CLEAN)
    expect(r.files).toBe(3)
    expect(r.sampled).toBe(3)
    expect(r.rules.map((s) => s.rule)).toEqual(INJECTED_RULES)
    for (const s of r.rules) expect({ rule: s.rule, precision: s.precision, recall: s.recall, fp: s.fp, fn: s.fn }).toEqual({ rule: s.rule, precision: 1, recall: 1, fp: 0, fn: 0 })
    // Every rule gets a fault in every language it can be planted in: 3 files, 16 rules.
    expect(r.injections).toBe(48)
  })

  it('lowers precision for a planted false positive and names its file and line', async () => {
    const root = planted()
    const r = await selftest(root)
    const sleep = r.rules.find((s) => s.rule === 'sleep')!
    expect(sleep.falsePositives).toEqual([{ file: 'test/my_app/debounce_test.exs', line: 8, message: expect.stringContaining('sleep') }])
    expect(sleep.tp).toBe(4)
    expect(sleep.precision).toBeCloseTo(4 / 5)
    expect(sleep.advisory).toBe(4 / 5 < PRECISION_FLOOR)
    for (const s of r.rules.filter((x) => x.rule !== 'sleep')) expect([s.rule, s.precision, s.recall]).toEqual([s.rule, 1, 1])
  })

  it('leaves the target byte-identical', async () => {
    const root = planted()
    const before = hashes(root)
    const cleanBefore = hashes(CLEAN)
    expect((await bbyu(root, 'selftest', '--target', '.')).code).toBe(0)
    await selftest(CLEAN)
    expect(hashes(root)).toEqual(before)
    expect(hashes(CLEAN)).toEqual(cleanBefore)
  })

  it('prints the table, the false positives and the advisory rules', async () => {
    const root = planted()
    const r = await bbyu(root, 'selftest', '--target', '.')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('selftest on .: 4 test files, faults planted in 4, 64 injections')
    expect(r.stdout).toMatch(/^sleep\s+4\s+0\s+1\s+0\.80\s+1\.00 {2}advisory$/m)
    expect(r.stdout).toMatch(/^no-assert\s+4\s+0\s+0\s+1\.00\s+1\.00$/m)
    for (const rule of ['float-equality', 'unordered-assert', 'fixed-port', 'tight-timeout', 'racy-assert']) expect(r.stdout).toMatch(new RegExp(`^${rule}\\s+4\\s+0\\s+0\\s+1\\.00\\s+1\\.00$`, 'm'))
    expect(r.stdout).toContain('false positives (diagnostics on the untouched copy):\n  sleep test/my_app/debounce_test.exs:8 ')
    expect(r.stdout).toContain('below precision 0.90, advisory: sleep\n')
    const json = JSON.parse((await bbyu(root, 'selftest', '--target', '.', '--rules', 'sleep,network', '--json')).stdout)
    expect(json.rules.map((s: { rule: string; tp: number; fp: number }) => [s.rule, s.tp, s.fp])).toEqual([
      ['sleep', 4, 1],
      ['network', 4, 0],
    ])
  })

  it('lists a planted fault the rule missed, with its file and line', async () => {
    // A reasoned allow on the line above the first statement silences the sleep planted there.
    const root = tempDir('bbyu-selftest-target-')
    cpSync(CLEAN, root, { recursive: true })
    const test = path.join(root, 'test/my_app/cart_test.exs')
    writeFileSync(test, readFileSync(test, 'utf8').replace('  test "adds an item" do\n', '  test "adds an item" do\n    # bbyu:allow sleep the cart debounce is real time\n'))
    mkdirSync(path.join(root, '.bbyu'))
    writeFileSync(path.join(root, '.bbyu/config.yaml'), 'rules:\n  sleep: off\n')
    const r = await selftest(root, { rules: ['sleep'] })
    const sleep = r.rules[0]!
    expect([sleep.tp, sleep.fn, sleep.fp, sleep.recall]).toEqual([2, 1, 0, 2 / 3])
    expect(sleep.misses).toEqual([{ file: 'test/my_app/cart_test.exs', line: 8, what: 'Process.sleep(10)' }])
    expect(formatSelftest(r)).toContain('missed faults:\n  sleep test/my_app/cart_test.exs:8 Process.sleep(10)\n')
  })

  it('samples at most --max-files files', async () => {
    const r = await selftest(CLEAN, { maxFiles: 1, rules: ['sleep'] })
    expect([r.files, r.sampled, r.injections]).toEqual([3, 1, 1])
  })

  it('refuses unknown rules, a missing target and bad flags', async () => {
    await expect(selftest(CLEAN, { rules: ['change-detector'] })).rejects.toThrow(/no injector for change-detector/)
    await expect(selftest(path.join(FIXTURES, 'nope'))).rejects.toBeInstanceOf(SelftestError)
    const root = tempDir()
    expect((await bbyu(root, 'selftest')).code).toBe(2)
    expect((await bbyu(root, 'selftest', '--target', CLEAN, '--max-files', '0')).code).toBe(2)
    expect((await bbyu(root, 'selftest', '--target', CLEAN, '--labels', 'x')).code).toBe(2)
    expect((await bbyu(root, 'selftest', 'frob')).code).toBe(2)
    const missing = await bbyu(root, 'selftest', '--target', 'nope')
    expect([missing.code, missing.stderr]).toEqual([1, expect.stringMatching(/no directory \S*\/nope\n/)])
  })
})

describe('injectors', () => {
  const parse = async (file: string, code: string) => (await parseSource(file, code))!

  it('plants nothing in a JavaScript file another runner owns', async () => {
    const f = await parse('e2e/serve.spec.js', "const { test } = require('node:test');\nconst assert = require('node:assert');\n\ntest('serves', async () => {\n  assert.equal(1, 1);\n});\n")
    expect(inject(f, INJECTED_RULES)).toEqual([])
  })

  it('removes assertions only from a case that then checks nothing', async () => {
    const elixir = await parse(
      'test/a_test.exs',
      'defmodule ATest do\n  use ExUnit.Case\n\n  test "matches" do\n    {:ok, n} = MyApp.parse("1")\n    assert n == 1\n  end\n\n  test "plain" do\n    assert MyApp.one() == 1\n  end\nend\n',
    )
    const [noAssert] = inject(elixir, ['no-assert'])
    expect(noAssert).toMatchObject({ rule: 'no-assert', testCase: 'plain', line: 10 })
    expect(noAssert!.text).toContain('  test "plain" do\n    :ok\n  end')

    const helper = await parse('e2e/a.spec.js', "const { test, expect } = require('@playwright/test');\nconst { connected } = require('../support/test');\n\ntest('opens', async ({ page }) => {\n  await connected(page);\n  await expect(page).toHaveTitle('A');\n});\n")
    expect(inject(helper, ['no-assert'])).toEqual([])
    expect(inject(helper, ['no-assert'], { asserting: new Set() })).toEqual([])
    const asserting = await parse('test/b_test.exs', 'defmodule BTest do\n  use ExUnit.Case\n\n  test "via helper" do\n    check_one()\n    assert MyApp.one() == 1\n  end\nend\n')
    expect(inject(asserting, ['no-assert'], { asserting: new Set(['check_one']) })).toEqual([])
  })

  it('leaves a case alone when one of its assertions cannot be rewritten', async () => {
    const f = await parse('test/a_test.exs', 'defmodule ATest do\n  use ExUnit.Case\n\n  test "fails" do\n    assert MyApp.one() == 1\n    flunk("never")\n  end\nend\n')
    expect(inject(f, ['no-assert', 'weak-assert'])).toEqual([])
  })

  it('wraps a compound subject when loosening an Elixir assertion', async () => {
    const f = await parse('test/a_test.exs', 'defmodule ATest do\n  use ExUnit.Case\n\n  test "adds" do\n    assert {:ok, 2} = MyApp.add(1, 1)\n    assert 1 + 1 == 2\n  end\nend\n')
    const [weak] = inject(f, ['weak-assert'])
    expect(weak!.text).toContain('    assert MyApp.add(1, 1) != nil\n    assert (1 + 1) != nil\n')
  })

  it('skips the line a rule already reports', async () => {
    const f = await parse('test/a_test.exs', 'defmodule ATest do\n  use ExUnit.Case\n\n  test "plain" do\n    assert MyApp.one() == 1\n  end\nend\n')
    expect(inject(f, ['weak-assert'], { avoid: (rule, line) => rule === 'weak-assert' && line === 4 })).toEqual([])
  })
})

describe('bbyu selftest judge', () => {
  const LABELS = path.join(FIXTURES, 'labels.jsonl')
  const key = (name: string) => `test/a_test.exs › ${name}`

  /**
   * Hand count for labels.jsonl:
   * - duplicate-claim m1/p1: adds≈adds again yes (TP), totals≈sums no (FN),
   *   empty≈full no (TN), tea≈cake yes (FP), one≈two never judged.
   *   TPR 1/2, TNR 1/2, unjudged 1.
   * - duplicate-claim m2/p1: totals≈sums yes (TP), the other four unjudged. TPR 1/1, TNR none.
   * - weak-oracle m1/p1: a proposed bug for adds (weak: TP); totals and empty
   *   have claims and no proposal (strong: FN, TN); tea has no claim (unjudged).
   *   TPR 1/2, TNR 1/1, unjudged 1.
   */
  function seed(root: string): void {
    const store = new Store(root)
    try {
      const nominate = (rule: string, subject: string, answer: boolean, model = 'm1') =>
        recordNomination(store, { rule, suite: 'unit', subject, inputHash: inputHash(rule, subject, model), model, promptVersion: 'p1', answer, critique: null, data: {}, file: 'test/a_test.exs', message: 'm', fix: 'f' })
      nominate('duplicate-claim', `${key('adds again')} | ${key('adds')}`, true)
      nominate('duplicate-claim', `${key('totals')} | ${key('sums')}`, false)
      nominate('duplicate-claim', `${key('empty')} | ${key('full')}`, false)
      nominate('duplicate-claim', `${key('tea')} | ${key('cake')}`, true)
      nominate('duplicate-claim', `${key('sums')} | ${key('totals')}`, true, 'm2')
      nominate('weak-oracle', `${key('adds')} | lib/my_app/cart.ex:3:5`, true)
      const now = Date.now()
      for (const name of ['totals', 'empty']) {
        const { lastInsertRowid } = store.db.prepare('INSERT INTO tests (suite, file, name, first_seen) VALUES (?,?,?,?)').run('unit', 'test/a_test.exs', name, now)
        store.db.prepare('INSERT INTO claims (test_id, source_hash, text, created_at) VALUES (?,?,?,?)').run(lastInsertRowid, 'h', 'claim', now)
      }
    } finally {
      store.close()
    }
  }

  it('prints the hand-computed rates', async () => {
    const root = tempDir()
    seed(root)
    const r = await bbyu(root, 'gap', 'selftest', 'judge', '--labels', LABELS)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(
      [
        'judge calibration: 5 pair labels, 4 oracle labels',
        '  duplicate-claim m1 p1: TPR 0.50 (1/2), TNR 0.50 (1/2), unjudged 1',
        '  duplicate-claim m2 p1: TPR 1.00 (1/1), TNR - (0/0), unjudged 4',
        '  weak-oracle m1 p1: TPR 0.50 (1/2), TNR 1.00 (1/1), unjudged 1',
        '',
      ].join('\n'),
    )
    const json = JSON.parse((await bbyu(root, 'selftest', 'judge', '--labels', LABELS, '--json')).stdout)
    expect(json.scores[2]).toEqual({ rule: 'weak-oracle', model: 'm1', promptVersion: 'p1', tp: 1, fn: 1, tn: 1, fp: 0, tpr: 0.5, tnr: 1, unjudged: 1 })
  })

  it('says so when no nomination answers a label, and reads eval/labels/pairs.jsonl by default', async () => {
    const root = tempDir()
    expect((await bbyu(root, 'selftest', 'judge')).stderr).toContain('no label file eval/labels/pairs.jsonl')
    writeFileSync(path.join(root, 'labels.jsonl'), readFileSync(LABELS))
    const r = await bbyu(root, 'selftest', 'judge', '--labels', 'labels.jsonl')
    expect(r.stdout).toBe('judge calibration: 5 pair labels, 4 oracle labels\n  no stored nomination answers a label\n')
    expect((await bbyu(root, 'selftest', 'judge', '--target', '.')).code).toBe(2)
  })

  it('rejects a malformed label with its line number', () => {
    expect(() => parseLabels('# header\n\n{"kind":"pair","a":"x"}\n', 'l.jsonl')).toThrow('l.jsonl:3: expected')
    expect(() => parseLabels('{nope\n', 'l.jsonl')).toThrow(/^l\.jsonl:1: not JSON/)
    expect(parseLabels('{"kind":"oracle","test":"t","label":"weak"}\n')).toEqual([{ kind: 'oracle', test: 't', label: 'weak' }])
  })

  it('ignores nominations of other rules', () => {
    const n = { id: 1, rule: 'serial-only', suite: 's', subject: 'a | b', inputHash: 'h', model: 'm', promptVersion: 'p', answer: true, critique: null, data: {}, status: 'nominated' as const, convictionId: null }
    expect(scoreJudge([n], new Set(), [{ kind: 'pair', a: 'a', b: 'b', label: 'duplicate' }]).scores).toEqual([])
  })
})
