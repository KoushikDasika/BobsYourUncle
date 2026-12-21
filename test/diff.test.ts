import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { parseSource } from '../src/lang/source.js'
import { defaultLimit, weakened, type CodeMap, type TestFileChange } from '../src/rules/weakened.js'
import type { Lang } from '../src/rules/types.js'
import { Store } from '../src/store/db.js'
import { fileHash } from '../src/core/hash.js'
import { saveProbe } from '../src/probes/common.js'
import { bbyu } from './helpers/cli.js'
import { tempRepo } from './helpers/tmp.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const DIFFS = path.join(REPO, 'test/fixtures/diffs')

interface Fixture {
  name: string
  lang: Lang
  label?: string
  codeChanged?: boolean
  codeDeleted?: boolean
  expect: [string, number][]
}

const table = JSON.parse(readFileSync(path.join(DIFFS, 'cases.json'), 'utf8')) as { files: Record<Lang, { ext: string; test: string; code: string }>; cases: Fixture[] }

function fixture(lang: Lang, name: string): string {
  return readFileSync(path.join(DIFFS, lang, `${name}.${table.files[lang].ext}`), 'utf8')
}

async function change(file: string, before: string | null, after: string | null, code: CodeMap): Promise<TestFileChange> {
  return { before: before === null ? null : await parseSource(file, before), after: after === null ? null : await parseSource(file, after), code }
}

const kinds = (events: { kind: string; line: number }[]) => events.map((e) => [e.kind, e.line])

describe('the weakened-test guard on diff fixtures', () => {
  for (const f of table.cases) {
    const { test: file, code, ext } = table.files[f.lang]
    it(`${f.lang} ${f.label ?? f.name}: ${f.expect.length ? f.expect.map((e) => e[0]).join(', ') : 'silent'}`, async () => {
      const beforeName = existsSync(path.join(DIFFS, f.lang, `${f.name}-before.${ext}`)) ? `${f.name}-before` : 'base'
      const map: CodeMap = { mapped: [code], remaining: f.codeDeleted ? [] : [code], changed: f.codeChanged || f.codeDeleted ? [code] : [] }
      const events = weakened([await change(file, fixture(f.lang, beforeName), fixture(f.lang, f.name), map)])
      expect(kinds(events)).toEqual(f.expect)
      for (const e of events) {
        expect(e.fix.length).toBeGreaterThan(0)
        expect(e.file).toBe(file)
      }
    })
  }

  it('every weakening pattern fires in every language, and every refactor stays silent in every language', () => {
    for (const lang of ['elixir', 'gdscript', 'javascript'] as const) {
      const fired = new Set(table.cases.filter((c) => c.lang === lang).flatMap((c) => c.expect.map((e) => e[0])))
      expect([...fired].sort()).toEqual(['assert-removed', 'expected-changed', 'matcher-loosened', 'skip-added', 'test-deleted', 'timeout-raised'])
      const silent = new Set(table.cases.filter((c) => c.lang === lang && !c.expect.length).map((c) => c.name))
      for (const refactor of ['moved', 'renamed', 'stricter', 'helper']) expect(silent.has(refactor), `${lang} ${refactor}`).toBe(true)
    }
  })

  it('stays silent when a case moves to another file, and reports the case that only left', async () => {
    const { test: file, code } = table.files.javascript
    const map: CodeMap = { mapped: [code], remaining: [code], changed: [] }
    const base = fixture('javascript', 'base')
    const gone = fixture('javascript', 'test-deleted')
    const moved = "const { test, expect } = require('@playwright/test');\n\ntest.describe('cart', () => {\n  test('rejects a negative quantity', async ({ page }) => {\n    await page.goto('/cart?items=tea:-1');\n    await expect(page.getByRole('alert')).toHaveText(\n      'Quantity must be positive',\n    );\n  });\n});\n"
    expect(weakened([await change(file, base, gone, map), await change('e2e/cart-errors.spec.js', null, moved, map)])).toEqual([])
    expect(kinds(weakened([await change(file, base, gone, map)]))).toEqual([['test-deleted', 10]])
  })

  it('reports an ExUnit tag the run excludes, and an exclusion added to test_helper.exs', async () => {
    const map: CodeMap = { mapped: [], remaining: [], changed: [] }
    const tagged = fixture('elixir', 'base').replace('  test "rejects', '  @tag :integration\n  test "rejects')
    const file = table.files.elixir.test
    expect(kinds(weakened([await change(file, fixture('elixir', 'base'), tagged, map)], new Set(['integration'])))).toEqual([['skip-added', 13]])
    expect(weakened([await change(file, fixture('elixir', 'base'), tagged, map)])).toEqual([])
    const helper = await change('test/test_helper.exs', 'ExUnit.start()\n', 'ExUnit.start(exclude: [:integration])\n', map)
    const both = weakened([helper, await change(file, fixture('elixir', 'base'), tagged, map)])
    expect(both.map((e) => [e.file, e.kind, e.line])).toEqual([
      ['test/my_app/cart_test.exs', 'skip-added', 13],
      ['test/test_helper.exs', 'skip-added', 1],
    ])
  })

  it('reports Playwright retries raised, a testIgnore added and a file-wide skip, but not a timeout under the default', async () => {
    const map: CodeMap = { mapped: [], remaining: [], changed: [] }
    const config = (body: string) => `const { defineConfig } = require('@playwright/test');\n\nmodule.exports = defineConfig({\n${body}});\n`
    const events = weakened([await change('playwright.config.js', config("  retries: 0,\n  timeout: 10_000,\n"), config("  retries: 2,\n  timeout: 10_000,\n  testIgnore: ['**/slow/**'],\n"), map)])
    expect(events.map((e) => [e.kind, e.line, e.message])).toEqual([
      ['timeout-raised', 4, 'The file raised retries from 0 to 2. A flaky test now passes on a later attempt.'],
      ['skip-added', 6, "The run now excludes `testIgnore:'**/slow/**'`, so the tests it matches stop running."],
    ])
    const spec = fixture('javascript', 'base')
    expect(kinds(weakened([await change('e2e/cart.spec.js', spec, spec.replace("test.describe('cart', () => {\n", "test.describe('cart', () => {\n  test.skip(({ browserName }) => browserName === 'webkit');\n"), map)]))).toEqual([
      ['skip-added', 5],
      ['skip-added', 11],
    ])
    const shorter = spec.replace("toHaveText('7')", "toHaveText('7', { timeout: 2000 })")
    expect(weakened([await change('e2e/cart.spec.js', spec, shorter, map)])).toEqual([])
  })
})

describe('the weakened-test guard on edge cases', () => {
  const map: CodeMap = { mapped: [], remaining: [], changed: [] }
  const spec = fixture('javascript', 'base')
  const show = (events: { file: string; kind: string; line: number; test: string; message: string }[]) => events.map((e) => [e.file, e.kind, e.line, e.test, e.message])

  it('follows a case renamed to a similar title that kept one of its checks, and reports the check it loosened', async () => {
    const renamed = spec.replace("test('totals the items'", "test('totals all the items in the cart'").replace('toHaveCount(2)', 'toBeVisible()')
    expect(show(weakened([await change('e2e/cart.spec.js', spec, renamed, map)]))).toEqual([
      ['e2e/cart.spec.js', 'matcher-loosened', 7, 'cart › totals all the items in the cart', "In test `cart › totals all the items in the cart`, `expect(page.getByRole('listitem')).toHaveCount(2)` became `expect(page.getByRole('listitem')).toBeVisible()`, which passes on more wrong answers."],
    ])
  })

  it('compares a removed check with a weaker check on the same subject in another case', async () => {
    const shifted = spec
      .replace("    await expect(page.getByTestId('total')).toHaveText('7');\n", '')
      .replace("await page.goto('/cart?items=tea:-1');\n", "await page.goto('/cart?items=tea:-1');\n    await expect(page.getByTestId('total')).toBeVisible();\n")
    expect(show(weakened([await change('e2e/cart.spec.js', spec, shifted, map)]))).toEqual([
      ['e2e/cart.spec.js', 'matcher-loosened', 11, 'cart › totals the items', "In test `cart › totals the items`, `expect(page.getByTestId('total')).toHaveText('7')` became `expect(page.getByTestId('total')).toBeVisible()`, which passes on more wrong answers."],
    ])
  })

  it('stays silent when a case moves to another file and gains a check on the way', async () => {
    const moved = "const { test, expect } = require('@playwright/test');\n\ntest.describe('cart', () => {\n  test('rejects a negative quantity', async ({ page }) => {\n    await page.goto('/cart?items=tea:-1&lang=en');\n    await expect(page.getByRole('alert')).toHaveText(\n      'Quantity must be positive',\n    );\n    await expect(page.getByRole('alert')).toBeVisible();\n  });\n});\n"
    expect(weakened([await change('e2e/cart.spec.js', spec, fixture('javascript', 'test-deleted'), map), await change('e2e/errors.spec.js', null, moved, map)])).toEqual([])
  })

  it('reports a module-wide skip once per case, and a file-wide GdUnit skip once for the file', async () => {
    const ex = fixture('elixir', 'base')
    const skipped = ex.replace('  use ExUnit.Case, async: true\n', '  use ExUnit.Case, async: true\n\n  @moduletag :skip\n')
    expect(show(weakened([await change('test/my_app/cart_test.exs', ex, skipped, map)]))).toEqual([
      ['test/my_app/cart_test.exs', 'skip-added', 8, 'test totals the items', 'Test `test totals the items` is now skipped.'],
      ['test/my_app/cart_test.exs', 'skip-added', 14, 'test rejects a negative quantity', 'Test `test rejects a negative quantity` is now skipped.'],
    ])
    const gd = 'extends GdUnitTestSuite\n\n\nfunc test_a() -> void:\n\tassert_int(1).is_equal(1)\n'
    const gdSkipped = gd.replace('\n\n\nfunc test_a', '\n\n\nfunc before(do_skip := true) -> void:\n\tpass\n\n\nfunc test_a')
    expect(show(weakened([await change('tests/a_test.gd', gd, gdSkipped, map)]))).toEqual([['tests/a_test.gd', 'skip-added', 4, '', 'Every test in the file is now skipped.']])
  })

  it('knows each framework default limit, and none for a limit it does not know', () => {
    const d = (lang: Lang, kind: 'timeout' | 'retries' | 'slow', where: string) => defaultLimit(lang, { kind, where })
    expect([d('elixir', 'timeout', '@tag timeout'), d('elixir', 'timeout', 'assert_receive'), d('elixir', 'timeout', 'Task.await')]).toEqual([60_000, 100, null])
    expect([d('gdscript', 'timeout', 'timeout'), d('gdscript', 'timeout', 'wait_until'), d('gdscript', 'timeout', 'await_signal_on')]).toEqual([300_000, 2000, null])
    expect([d('javascript', 'timeout', 'test.setTimeout'), d('javascript', 'timeout', 'toBeVisible.timeout'), d('javascript', 'timeout', 'waitForTimeout'), d('javascript', 'retries', 'retries')]).toEqual([30_000, 5000, null, 0])
  })

  it('reports an assertion timeout set above the 5 s expect default', async () => {
    const slow = spec.replace("toHaveText('7')", "toHaveText('7', { timeout: 10_000 })")
    expect(show(weakened([await change('e2e/cart.spec.js', spec, slow, map)]))).toEqual([
      ['e2e/cart.spec.js', 'timeout-raised', 6, 'cart › totals the items', 'Test `cart › totals the items` set `toHaveText.timeout` to 10000, above the default of 5000.'],
    ])
  })
})

// ---------------------------------------------------------------- bbyu diff on a repository

const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()

function write(root: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), text)
  }
}

const CART = 'defmodule MyApp.Cart do\n  def new, do: []\n  def add(cart, item, n), do: [{item, n} | cart]\n  def total(cart), do: Enum.sum(for {_, n} <- cart, do: n)\n  def count(cart), do: length(cart)\nend\n'

/** An Elixir project at its base commit: the cart, its test and a second module with its own test. */
function project(): { root: string; base: string } {
  const root = tempRepo()
  write(root, {
    'bbyu.config.yaml': 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n',
    'lib/my_app/cart.ex': CART,
    'lib/my_app/tax.ex': 'defmodule MyApp.Tax do\n  def rate, do: 0.2\nend\n',
    'test/test_helper.exs': 'ExUnit.start()\n',
    'test/my_app/cart_test.exs': fixture('elixir', 'base'),
    'test/my_app/tax_test.exs': 'defmodule MyApp.TaxTest do\n  use ExUnit.Case, async: true\n\n  test "the rate is a fifth" do\n    assert MyApp.Tax.rate() == 0.2\n  end\nend\n',
  })
  g(root, 'add', '-A')
  g(root, 'commit', '-qm', 'base')
  return { root, base: g(root, 'rev-parse', 'HEAD') }
}

function junit(cases: { name: string; file: string; seconds: number }[]): string {
  return `<?xml version="1.0"?>\n<testsuites><testsuite name="unit" tests="${cases.length}">\n${cases.map((c) => `<testcase name="${c.name}" classname="MyApp" file="${c.file}" time="${c.seconds}"/>`).join('\n')}\n</testsuite></testsuites>\n`
}

function schema(): object {
  const reference = readFileSync(path.join(REPO, 'docs/COMMANDS.md'), 'utf8')
  const section = reference.slice(reference.indexOf('## `bbyu change diff`'))
  return JSON.parse(/```json\n([\s\S]*?)```/.exec(section)![1]!)
}

describe('bbyu diff', () => {
  it('lists the seconds a new test adds once the ledger has it, and validates against the shape in docs/COMMANDS.md', async () => {
    const { root, base } = project()
    const added = fixture('elixir', 'base').replace('\n  test "rejects', '\n  test "counts the items" do\n    assert Cart.count(Cart.new()) == 0\n  end\n\n  test "rejects')
    write(root, { 'test/my_app/cart_test.exs': added, 'report.xml': junit([
      { name: 'test totals the items', file: 'test/my_app/cart_test.exs', seconds: 0.4 },
      { name: 'test counts the items', file: 'test/my_app/cart_test.exs', seconds: 1.25 },
      { name: 'test rejects a negative quantity', file: 'test/my_app/cart_test.exs', seconds: 0.1 },
    ]) })
    expect((await bbyu(root, 'ingest', 'report.xml', '--suite', 'unit', '--format', 'junit')).code).toBe(0)
    rmSync(path.join(root, 'report.xml'))

    const text = await bbyu(root, 'diff')
    expect(text.code).toBe(0)
    expect(text.stdout).toContain('seconds: unit +1.3 s per run; 1 new (1 measured), 0 changed (0 measured at both ends), 0 deleted')
    expect(text.stdout).toContain('weakened: 0')

    const r = await bbyu(root, 'diff', base, '--json')
    const report = JSON.parse(r.stdout)
    expect(report).toMatchObject({ version: 1, base, commit: base, tests: ['test/my_app/cart_test.exs'], code: [], weakened: [], kills: null })
    expect(report.seconds).toEqual([{ suite: 'unit', seconds: 1.25, new: { tests: 1, measured: 1, seconds: 1.25 }, changed: { tests: 0, measured: 0, seconds: 0 }, deleted: { tests: 0, measured: 0, seconds: 0 } }])
    const validate = new Ajv2020({ strict: false }).compile(schema())
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true)
  })

  it('gives each new or changed test its hunt result for the file as it is now, or "not hunted"', async () => {
    const { root } = project()
    const file = 'test/my_app/cart_test.exs'
    const added = fixture('elixir', 'base').replace('\n  test "rejects', '\n  test "counts the items" do\n    assert Cart.count(Cart.new()) == 0\n  end\n\n  test "rejects')
    write(root, { [file]: added })
    const store = new Store(root)
    const result = (test: string, over: object) => ({ test, file, finding: `bbyu-${test.length}`, class: 'unknown', provoked: false, tally: null, condition: null, observations: 6, floor: 0.393, baseline: { k: 0, n: 3 }, hash: fileHash(path.join(root, file)), ...over })
    saveProbe(store, 'flake', 'unit', { results: [result(`${file} › test counts the items`, { class: 'async-wait', tally: { k: 2, n: 2 }, condition: { label: 'one core' }, finding: 'bbyu-abcde' })] })
    store.close()
    const r = JSON.parse((await bbyu(root, 'diff', '--json')).stdout)
    expect(r.flakes).toEqual([{ suite: 'unit', file, test: 'test counts the items', hunt: { class: 'async-wait', finding: 'bbyu-abcde', provoked: false, tally: { k: 2, n: 2 }, condition: 'one core', observations: 6, floor: 0.393, baseline: { k: 0, n: 3 } } }])
    expect((await bbyu(root, 'diff')).stdout).toContain(`flake hunt: 1 new or changed test\n  ${file} › test counts the items: async-wait, fails 2/2 under one core; bbyu flake repro bbyu-abcde\n`)
    // A change to the file after the hunt leaves the test not hunted.
    write(root, { [file]: added.replace('Cart.new()) == 0', 'Cart.new()) === 0') })
    expect((await bbyu(root, 'diff')).stdout).toContain(`  ${file} › test counts the items: not hunted (bbyu flake hunt --changed)\n`)
    // A clean hunt of the whole file says how strong it was.
    const clean = new Store(root)
    saveProbe(clean, 'flake', 'unit', { results: [result(file, {})] })
    clean.close()
    expect((await bbyu(root, 'diff')).stdout).toContain(`  ${file} › test counts the items: hunted, no flake in 6 runs (a fail rate above 39% would have shown)\n`)
  })

  it('reports a deleted test whose code remains, not one deleted with its code, and finds the mapping through aliases', async () => {
    const { root } = project()
    rmSync(path.join(root, 'test/my_app/tax_test.exs'))
    rmSync(path.join(root, 'lib/my_app/tax.ex'))
    write(root, { 'test/my_app/cart_test.exs': fixture('elixir', 'test-deleted') })
    const report = JSON.parse((await bbyu(root, 'diff', '--json')).stdout)
    expect(report.code).toEqual(['lib/my_app/tax.ex'])
    expect(report.weakened.map((w: { kind: string; file: string; message: string }) => [w.kind, w.file, w.message])).toEqual([
      ['test-deleted', 'test/my_app/cart_test.exs', 'Test `test rejects a negative quantity` was deleted, but the code it maps to (`lib/my_app/cart.ex`) remains.'],
    ])
    const validate = new Ajv2020({ strict: false }).compile(schema())
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true)
  })

  it('reports new tier-0 findings only, and an expected value changed with the code', async () => {
    const { root } = project()
    write(root, {
      'lib/my_app/cart.ex': CART.replace('do: length(cart)', 'do: length(cart) + 0'),
      'test/my_app/cart_test.exs': fixture('elixir', 'expected-changed').replace('    assert Cart.count(cart) == 2\n', '    assert Cart.count(cart) == 2\n    Process.sleep(10)\n'),
    })
    const report = JSON.parse((await bbyu(root, 'diff', '--json')).stdout)
    expect(report.findings.map((f: { rule: string; line: number }) => [f.rule, f.line])).toEqual([['sleep', 10]])
    expect(report.weakened.map((w: { kind: string; line: number }) => [w.kind, w.line])).toEqual([['expected-changed', 8]])
  })

  it('says whether a new test kills a mutant on the changed lines that no other test kills', async () => {
    const { root, base } = project()
    write(root, {
      'lib/my_app/cart.ex': CART.replace('  def count(cart), do: length(cart)\n', '  def count(cart), do: length(cart)\n  def empty?(cart), do: cart == []\n'),
      'test/my_app/cart_test.exs': fixture('elixir', 'base').replace('\n  test "rejects', '\n  test "a new cart is empty" do\n    assert Cart.empty?(Cart.new())\n  end\n\n  test "rejects'),
    })
    const store = new Store(root)
    try {
      const id = (name: string) => store.upsertTest({ suite: 'unit', file: 'test/my_app/cart_test.exs', case: name, project: '' })
      const fresh = id('test a new cart is empty')
      const old = id('test totals the items')
      store.db.prepare("INSERT INTO mutant_sets (id, suite, tree_hash, seed, cap, engine, created_at) VALUES (1, 'unit', 'x', 1, 10, 'list', 0)").run()
      const mutant = store.db.prepare("INSERT INTO mutants (set_id, key, file, line, operator) VALUES (1, ?, 'lib/my_app/cart.ex', ?, 'op')")
      mutant.run('m-new', 6)
      mutant.run('m-shared', 6)
      mutant.run('m-elsewhere', 4)
      const kill = store.db.prepare("INSERT INTO kills (mutant_id, test_id, context, killed, at) VALUES ((SELECT id FROM mutants WHERE key = ?), ?, 'ctx', 1, 0)")
      kill.run('m-new', fresh)
      kill.run('m-shared', fresh)
      kill.run('m-shared', old)
      kill.run('m-elsewhere', fresh)
    } finally {
      store.close()
    }
    const r = await bbyu(root, 'diff', base, '--json')
    expect(JSON.parse(r.stdout).kills).toEqual([{ suite: 'unit', file: 'test/my_app/cart_test.exs', test: 'test a new cart is empty', kills: 2, unique: 1 }])
    expect((await bbyu(root, 'diff', base)).stdout).toContain('test a new cart is empty: kills 1 mutant on the changed lines that no other test kills')
  })

  it('maps Godot tests through preload and class_name, ignoring addons, and Playwright specs through support imports', async () => {
    const root = tempRepo()
    const gd = fixture('gdscript', 'base').replace('const Cart = preload("res://scripts/cart.gd")', 'const Cart = preload("res://scripts/cart.gd")\nvar tally := Tally.new()')
    write(root, {
      'bbyu.config.yaml': 'suites:\n  game:\n    runner: gdunit4\n    cwd: game\n  e2e:\n    runner: playwright\n',
      'game/project.godot': 'config_version=5\n',
      'game/scripts/cart.gd': 'extends RefCounted\n',
      'game/scripts/tally.gd': 'class_name Tally\nextends RefCounted\n',
      'game/addons/other/tally.gd': 'class_name Tally\nextends Node\n',
      'game/tests/cart_test.gd': gd,
      'src/cart.js': 'export const total = (xs) => xs.length;\n',
      'e2e/helpers.js': "export { total } from '../src/cart.js';\n",
      'e2e/cart.spec.js': fixture('javascript', 'base').replace("require('@playwright/test');", "require('@playwright/test');\nconst { total } = require('./helpers.js');"),
    })
    g(root, 'add', '-A')
    g(root, 'commit', '-qm', 'base')
    write(root, {
      'game/tests/cart_test.gd': gd.slice(0, gd.indexOf('\n\nfunc test_rejects')) + '\n',
      'e2e/cart.spec.js': readFileSync(path.join(root, 'e2e/cart.spec.js'), 'utf8').replace(/\n\n {2}test\('rejects[\s\S]*?\n {2}\}\);/, ''),
    })
    const report = JSON.parse((await bbyu(root, 'diff', '--json')).stdout)
    expect(report.weakened.map((w: { kind: string; file: string; message: string }) => [w.kind, w.file, w.message])).toEqual([
      ['test-deleted', 'e2e/cart.spec.js', 'Test `cart › rejects a negative quantity` was deleted, but the code it maps to (`src/cart.js`) remains.'],
      ['test-deleted', 'game/tests/cart_test.gd', 'Test `test_rejects_a_negative_quantity` was deleted, but the code it maps to (`game/scripts/cart.gd`, `game/scripts/tally.gd`) remains.'],
    ])
  })

  it('fails cleanly outside a repository and on an unknown ref', async () => {
    const { root } = project()
    const bad = await bbyu(root, 'change', 'diff', 'no-such-ref')
    expect(bad).toMatchObject({ code: 1, stderr: 'bbyu change diff: no such commit: no-such-ref\n' })
    expect((await bbyu(root, 'diff', 'a', 'b')).code).toBe(2)
    rmSync(path.join(root, '.git'), { recursive: true, force: true })
    expect((await bbyu(root, 'change', 'diff')).stderr).toBe('bbyu change diff: bbyu change diff needs a git repository\n')
  })
})
