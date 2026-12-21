import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseConfig } from '../src/core/config.js'
import { treeQuarantines } from '../src/engine/ab.js'
import { upsertMeasured } from '../src/probes/common.js'
import { coversTest, isDate, parseQuarantine, quarantineProblem } from '../src/rules/quarantine.js'
import { Store } from '../src/store/db.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

const PAST = '2020-01-31'
const FUTURE = '2099-12-31'

const exunit = (tags: string[]) =>
  `defmodule MyApp.SyncTest do\n  use ExUnit.Case, async: true\n${tags
    .map((t, i) => `\n  ${t}\n  test "syncs ${i}" do\n    assert Sync.run(${i}) == :ok\n  end\n`)
    .join('')}end\n`

const playwright = (details: string[]) =>
  `const { test, expect } = require('@playwright/test');\n${details
    .map((d, i) => `\ntest('syncs ${i}', ${d}, async ({ page }) => {\n  await page.goto('/sync/${i}');\n  await expect(page.getByRole('status')).toHaveText('Synced');\n});\n`)
    .join('')}`

const pwDetails = (desc: string | null) => (desc === null ? "{ tag: '@quarantine' }" : `{ tag: '@quarantine', annotation: { type: 'quarantine', description: '${desc}' } }`)

function project(files: Record<string, string>, config = ''): string {
  const root = tempDir()
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), text)
  }
  if (config) writeFileSync(path.join(root, 'bbyu.config.yaml'), config)
  return root
}

async function check(root: string) {
  const r = await bbyu(root, 'check', '--json')
  return { code: r.code, out: JSON.parse(r.stdout) as { ok: boolean; findings: { rule: string; message: string; file: string }[]; quarantined: { tests: string[]; ticket: string; until: string }[] } }
}

describe('quarantine marks', () => {
  it('reads the ticket and the date from `<ticket> until YYYY-MM-DD`', () => {
    expect(parseQuarantine('APP-1 until 2027-01-15')).toEqual({ ticket: 'APP-1', until: '2027-01-15' })
    expect(parseQuarantine('APP-1')).toEqual({ ticket: 'APP-1', until: null })
    expect(parseQuarantine('until 2027-01-15')).toEqual({ ticket: null, until: '2027-01-15' })
    expect(parseQuarantine('')).toEqual({ ticket: null, until: null })
    expect(isDate('2028-02-29')).toBe(true)
    expect(isDate('2027-02-29')).toBe(false)
    expect(isDate('2027-13-01')).toBe(false)
    expect(quarantineProblem({ ticket: 'A', until: '2027-01-15' }, '2027-01-15')).toBeNull()
    expect(quarantineProblem({ ticket: 'A', until: '2027-01-15' }, '2027-01-16')).toBe('expired')
    expect(quarantineProblem({ ticket: 'A', until: 'soon' })).toBe('bad-date')
  })

  it('matches report names by path suffix and test name', () => {
    const m = { form: 'exunit' as const, file: 'apps/web/test/sync_test.exs', tests: ['test syncs 0'] }
    expect(coversTest(m, 'test/sync_test.exs › test syncs 0')).toBe(true)
    expect(coversTest(m, 'test/sync_test.exs › test syncs 1')).toBe(false)
    expect(coversTest(m, 'test/other_test.exs › test syncs 0')).toBe(false)
    const c = { form: 'config' as const, file: 'bbyu.config.yaml', tests: ['tests/a_test.gd › test_jump'] }
    expect(coversTest(c, 'tests/a_test.gd › test_jump')).toBe(true)
    expect(coversTest({ ...c, tests: ['test_jump'] }, 'tests/a_test.gd › test_jump')).toBe(true)
  })
})

describe('quarantine config', () => {
  it('reads suite entries loosely, so the rule can report a missing ticket or date, and checks the flake keys', () => {
    const c = parseConfig('suites:\n  s:\n    runner: gdunit4\n    quarantine:\n      - { test: a, ticket: T-1, until: 2027-01-15 }\n      - { test: b }\nflake: { verify_max: 20, quarantine_max: 2 }\n')
    expect(c.suites.s!.quarantine).toEqual([
      { test: 'a', ticket: 'T-1', until: '2027-01-15' },
      { test: 'b', ticket: null, until: null },
    ])
    expect(c.flake).toMatchObject({ verify_max: 20, quarantine_max: 2 })
    expect(parseConfig('').flake).toMatchObject({ verify_max: 60, quarantine_max: 5 })
    expect(() => parseConfig('suites:\n  s:\n    runner: gdunit4\n    quarantine: { test: a }\n')).toThrow(/suites.s.quarantine: expected a list/)
    expect(() => parseConfig('suites:\n  s:\n    runner: gdunit4\n    quarantine: [{ ticket: T }]\n')).toThrow(/suites.s.quarantine\[0\].test/)
    expect(() => parseConfig('flake: { verify_max: 1 }\n')).toThrow(/flake.verify_max/)
  })
})

describe('the quarantine rule in bbyu check', () => {
  it('ExUnit: a mark with no date fires, an expired one fires, a valid one is listed and does not fail', async () => {
    const bad = project({ 'test/sync_test.exs': exunit(['@tag quarantine: "APP-1"', `@tag quarantine: "APP-2 until ${PAST}"`]) })
    const r = await check(bad)
    expect(r.code).toBe(1)
    const msgs = r.out.findings.filter((f) => f.rule === 'quarantine').map((f) => f.message)
    expect(msgs[0]).toContain('has no expiry date')
    expect(msgs[0]).toContain('(and 1 more in this file)')
    const lint = await bbyu(bad, 'lint', 'test/sync_test.exs', '--format', 'json')
    const diags = JSON.parse(lint.stdout).diagnostics.map((d: { message: string }) => d.message)
    expect(diags).toEqual(['The quarantine `@tag quarantine: "APP-1"` has no expiry date, so it never ends.', `The quarantine \`@tag quarantine: "APP-2 until ${PAST}"\` expired on ${PAST}.`])

    const good = project({ 'test/sync_test.exs': exunit([`@tag quarantine: "APP-3 until ${FUTURE}"`]) })
    const ok = await check(good)
    expect(ok.code).toBe(0)
    expect(ok.out.quarantined).toMatchObject([{ tests: ['test syncs 0'], ticket: 'APP-3', until: FUTURE }])
    const text = await bbyu(good, 'check')
    expect(text.stdout).toContain(`quarantined: 1 (still run and recorded; their failures do not fail the gate)\n  -: test syncs 0 (test/sync_test.exs:4) APP-3 until ${FUTURE}\n`)
  })

  it('Playwright: a tag with no annotation fires, an expired one fires, a valid one is listed and does not fail', async () => {
    const bad = project({ 'e2e/sync.spec.js': playwright([pwDetails(null), pwDetails(`APP-2 until ${PAST}`)]) })
    const lint = await bbyu(bad, 'lint', 'e2e/sync.spec.js', '--format', 'json')
    expect(lint.code).toBe(1)
    expect(JSON.parse(lint.stdout).diagnostics.map((d: { message: string }) => d.message)).toEqual([
      "The quarantine `test('syncs 0')` names no ticket, so nobody owns the fix.",
      `The quarantine \`test('syncs 1')\` expired on ${PAST}.`,
    ])
    expect((await check(bad)).code).toBe(1)

    const good = project({ 'e2e/sync.spec.js': playwright([pwDetails(`APP-3 until ${FUTURE}`)]) })
    const ok = await check(good)
    expect(ok.code).toBe(0)
    expect(ok.out.quarantined).toMatchObject([{ tests: ['syncs 0'], ticket: 'APP-3', until: FUTURE }])
  })

  it('config form (GdUnit4): an entry with no date fires, an expired one fires, a valid one is listed and does not fail', async () => {
    const gd = { 'tests/jump_test.gd': 'extends GdUnitTestSuite\n\n\nfunc test_jump() -> void:\n\tassert_int(Jump.height()).is_equal(3)\n' }
    const suite = (entries: string) => `suites:\n  unit:\n    runner: gdunit4\n    tests: ["tests/**/*_test.gd"]\n    quarantine:\n${entries}`
    const bad = project(gd, suite(`      - { test: test_jump, ticket: APP-1 }\n      - { test: test_land, ticket: APP-2, until: ${PAST} }\n`))
    const r = await check(bad)
    expect(r.code).toBe(1)
    const f = r.out.findings.find((x) => x.rule === 'quarantine')!
    expect(f.file).toBe('bbyu.config.yaml')
    expect(f.message).toBe('The quarantine `test: test_jump` has no expiry date, so it never ends. (and 1 more in this file)')

    const good = project(gd, suite(`      - { test: test_jump, ticket: APP-3, until: ${FUTURE} }\n`))
    const ok = await check(good)
    expect(ok.code).toBe(0)
    expect(ok.out.quarantined).toMatchObject([{ tests: ['test_jump'], ticket: 'APP-3', until: FUTURE }])
  })

  it('a sixth open quarantine in a suite fails check with the default budget', async () => {
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `@tag quarantine: "APP-${i} until ${FUTURE}"`)
    const config = 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n'
    const five = await check(project({ 'test/sync_test.exs': exunit(tags(5)) }, config))
    expect(five.code).toBe(0)
    expect(five.out.quarantined).toHaveLength(5)
    const six = await check(project({ 'test/sync_test.exs': exunit(tags(6)) }, config))
    expect(six.code).toBe(1)
    expect(six.out.findings.map((f) => f.message)).toContain('Suite `unit` has 6 open quarantines, over the budget of 5.')
    const raised = await check(project({ 'test/sync_test.exs': exunit(tags(6)) }, `${config}flake: { quarantine_max: 6 }\n`))
    expect(raised.code).toBe(0)
  })

  it('reads the quarantines an A/B arm holds from its tree: valid marks of the suite only', async () => {
    const config = 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n    quarantine:\n      - { test: "test/x_test.exs › test x", ticket: APP-9, until: 2099-01-01 }\n'
    const root = project({ 'test/sync_test.exs': exunit([`@tag quarantine: "APP-3 until ${FUTURE}"`, '@tag quarantine: "APP-4"', '']) }, config)
    const list = await treeQuarantines(root, parseConfig(config), 'unit')
    expect(list.map((q) => [q.form, q.tests, q.ticket])).toEqual([
      ['exunit', ['test syncs 0'], 'APP-3'],
      ['config', ['test/x_test.exs › test x'], 'APP-9'],
    ])
    expect(await treeQuarantines(root, parseConfig(config), 'other')).toEqual([])
  })

  it("a quarantined test's measured failure does not fail check, and is listed", async () => {
    const config = 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n'
    const root = project({ 'test/sync_test.exs': exunit([`@tag quarantine: "APP-3 until ${FUTURE}"`, '']) }, config)
    const store = new Store(root)
    upsertMeasured(store, 'unit', [
      { rule: 'order-dependent', subject: 'test/sync_test.exs › test syncs 0', file: 'test/sync_test.exs', message: 'fails after another test', fix: 'x', severity: 'high' },
    ])
    store.close()
    const held = await bbyu(root, 'check')
    expect(held.code).toBe(0)
    expect(held.stdout).toContain('held by a quarantine, not blocking:')

    const store2 = new Store(root)
    upsertMeasured(store2, 'unit', [
      { rule: 'order-dependent', subject: 'test/sync_test.exs › test syncs 1', file: 'test/sync_test.exs', message: 'fails after another test', fix: 'x', severity: 'high' },
    ])
    store2.close()
    expect((await bbyu(root, 'check')).code).toBe(1)
  })
})
