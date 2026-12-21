import { describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseJunit } from '../src/ingest/junit.js'
import { parsePlaywrightJson, parsePlaywrightList } from '../src/ingest/playwright.js'
import { parseShardTimes } from '../src/ingest/shard-times.js'
import { fingerprint } from '../src/core/fingerprint.js'
import { parseReport, parseReports, ParseError } from '../src/ingest/index.js'
import { Store } from '../src/store/db.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

const fixture = (p: string) => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8')
const fixturePath = (p: string) => new URL(`./fixtures/${p}`, import.meta.url).pathname
const sum = (xs: { seconds: number }[]) => xs.reduce((s, x) => s + x.seconds, 0)

describe('shard-times', () => {
  it('reads the Overdrive pilot file', () => {
    const r = parseShardTimes(fixture('pilot/overdrive/shard_times.txt'), 'od')
    expect(r).toHaveLength(895)
    expect(sum(r)).toBeCloseTo(1865, -0.3)
    expect(r[0]).toEqual({ suite: 'od', file: 'tests/integration/attract_test.gd', case: 'test_60_s_cap_and_no_restart_without_a_fresh_input', project: '', status: 'passed', seconds: 2.5, attempt: 1 })
  })

  it('names the bad line', () => {
    expect(() => parseShardTimes('a.gd:test_x 1.0\nnot a line\n', 'od')).toThrow(/line 2/)
  })
})

describe('junit', () => {
  it('reads the GdUnit4 pilot sample: 36 suites, 123 cases', () => {
    const r = parseJunit(fixture('pilot/overdrive/results.sample.xml'), { suite: 'od' })
    expect(r.suites).toBe(36)
    expect(r.results).toHaveLength(123)
    expect(r.results[0]).toMatchObject({ file: 'tests/integration/attract_test.gd', case: 'test_focus_loss_and_hidden_tab_stop_and_prevent_it', seconds: 2.833, status: 'passed' })
  })

  it('reads failures, errors, skips, file attributes and dotted classnames', () => {
    const xml = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="A" file="test/a_test.exs">
    <testcase name="ok &amp; fine" classname="A" time="0.010"/>
    <testcase name="fails" classname="A" time="0.5"><failure message="expected 1">stack</failure></testcase>
    <testcase name="errs" file="test/b_test.exs" time="0.2"><error><![CDATA[boom <here>]]></error></testcase>
    <testcase name="skips" time="0"><skipped/></testcase>
  </testsuite>
  <testsuite name="py"><testcase name="t" classname="tests.test_mod.TestX" time="1"/></testsuite>
</testsuites>`
    const r = parseJunit(xml, { suite: 's' }).results
    expect(r.map((x) => [x.file, x.case, x.status, x.message])).toEqual([
      ['test/a_test.exs', 'ok & fine', 'passed', undefined],
      ['test/a_test.exs', 'fails', 'failed', 'expected 1'],
      ['test/b_test.exs', 'errs', 'error', 'boom <here>'],
      ['test/a_test.exs', 'skips', 'skipped', undefined],
      ['tests/test_mod/TestX', 't', 'passed', undefined],
    ])
  })
})

describe('playwright list', () => {
  it('reads the harness pilot log: 458 run, 427 s, theme.spec.js is 256 tests and 272 s', () => {
    const r = parsePlaywrightList(fixture('pilot/harness/e2e.list.log'), 'e2e')
    const ran = r.filter((x) => x.status !== 'skipped')
    expect(ran).toHaveLength(458)
    expect(r.filter((x) => x.status === 'skipped')).toHaveLength(60)
    expect(Math.abs(sum(ran) - 427)).toBeLessThan(2)
    const theme = ran.filter((x) => x.file === 'tests/pages/theme.spec.js')
    expect(theme).toHaveLength(256)
    expect(Math.abs(sum(theme) - 272)).toBeLessThan(1)
    expect(r[0]).toEqual({ suite: 'e2e', file: 'tests/board/board.spec.js', case: 'epic filter keeps a long title inside its box', project: 'desktop', status: 'passed', seconds: 0.846, attempt: 1 })
  })

  it('strips ANSI codes, reads retries, failures and minutes', () => {
    const log = [
      '\x1b[32m  ✓ \x1b[39m  1 [chromium] › a.spec.ts:3:1 › group › works (1.8m)',
      '  ✘   2 [chromium] › a.spec.ts:9:1 › flaky one (200ms)',
      '  ✓   3 [chromium] › a.spec.ts:9:1 › flaky one (retry #1) (300ms)',
      '[WebServer]   ✓   9 [x] › fake.spec.ts:1:1 › not a test (1s)',
      '  -   4 b.spec.ts:2:1 › skipped without project',
    ].join('\n')
    expect(parsePlaywrightList(log, 's').map((x) => [x.file, x.case, x.project, x.status, x.seconds, x.attempt])).toEqual([
      ['a.spec.ts', 'group › works', 'chromium', 'passed', 108, 1],
      ['a.spec.ts', 'flaky one', 'chromium', 'failed', 0.2, 1],
      ['a.spec.ts', 'flaky one', 'chromium', 'passed', 0.3, 2],
      ['b.spec.ts', 'skipped without project', '', 'skipped', 0, 1],
    ])
  })
})

describe('playwright list failure blocks', () => {
  const log = [
    '  ✘  1 [firefox] › e2e/tests/login.spec.ts:3:1 › logs in (900ms)',
    '  ✓  2 [firefox] › e2e/tests/login.spec.ts:3:1 › logs in (retry #1) (800ms)',
    '  ✓  3 [chromium] › e2e/tests/login.spec.ts:3:1 › logs in (1.2s)',
    '  -  4 [chromium] › e2e/tests/login.spec.ts:9:3 › admin › sees the panel',
    '  ✘  5 [chromium] › e2e/tests/login.spec.ts:12:3 › admin › times out (30.0s)',
    '',
    '',
    '  1) [chromium] › e2e/tests/login.spec.ts:12:3 › admin › times out ────────────────────────',
    '',
    '    Test timeout of 30000ms exceeded.',
    '',
    '    Error: locator.click: Test timeout of 30000ms exceeded.',
    '',
    '      12 |   await page.getByRole("button").click();',
    '        at /repo/e2e/tests/login.spec.ts:12:31',
    '',
    '    attachment #1: trace (application/zip) ────────────────',
    '    test-results/trace.zip',
    '',
    '  2) [firefox] › e2e/tests/login.spec.ts:3:1 › logs in ───────────────────────────────────',
    '',
    '    \x1b[31mError: expect(received).toBe(expected) // Object.is equality\x1b[39m',
    '',
    '    Expected: "Welcome, Ada"',
    '',
    '    Retry #1 ──────────────────────────────────────────────────────────────',
    '',
    '    Error: a later attempt has its own error',
    '',
    '  1 failed',
    '    [chromium] › e2e/tests/login.spec.ts:12:3 › admin › times out ──────────',
    '  1 flaky',
    '  1 skipped',
    '  1 passed (31.0s)',
  ].join('\n')

  it('gives each failed result the error line of its block, the text before the attachments as detail, and a fingerprint', () => {
    const r = parsePlaywrightList(log, 'e2e')
    const failed = r.filter((x) => x.status === 'failed')
    expect(failed.map((x) => [x.case, x.project, x.attempt, x.message])).toEqual([
      ['logs in', 'firefox', 1, 'Error: expect(received).toBe(expected) // Object.is equality'],
      ['admin › times out', 'chromium', 1, 'Error: locator.click: Test timeout of 30000ms exceeded.'],
    ])
    const timeout = failed[1]!
    expect(timeout.detail).toContain('Test timeout of 30000ms exceeded.')
    expect(timeout.detail).toContain('at /repo/e2e/tests/login.spec.ts:12:31')
    expect(timeout.detail).not.toContain('attachment')
    // The retry's own error does not leak into the first attempt.
    expect(failed[0]!.detail).not.toContain('a later attempt')
    expect(r.filter((x) => x.status !== 'failed').every((x) => x.message === undefined)).toBe(true)
    expect(fingerprint(timeout.message, timeout.detail)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('reads the Overdrive gate failure', () => {
    const r = parsePlaywrightList(fixture('pilot/overdrive/web-gate.list.log'), 'od-web')
    expect(r.filter((x) => x.status === 'failed').map((x) => [x.file, x.case, x.message])).toEqual([['e2e/game.spec.js', 'boots, renders the garage and selects a starting loadout', 'Error: a kill between route 5 s and 13 s']])
  })

  it('gives a JSON report and a list log of the same run the same test ids', () => {
    const key = (x: { file: string; case: string; project?: string }) => `${x.file} | ${x.case} | ${x.project}`
    const json = parsePlaywrightJson(fixture('reports/playwright.json'), 'e2e', '/repo')
    expect(new Set(json.map(key))).toEqual(new Set(parsePlaywrightList(log, 'e2e').map(key)))
    expect(json[0]!.file).toBe('e2e/tests/login.spec.ts')
    // A rootDir outside the suite's directory (a report from another machine) keeps the report's paths.
    expect(parsePlaywrightJson(fixture('reports/playwright.json'), 'e2e', '/elsewhere')[0]!.file).toBe('tests/login.spec.ts')
  })
})

describe('playwright json', () => {
  it('reads specs, describe titles, projects and retries', () => {
    const r = parsePlaywrightJson(fixture('reports/playwright.json'), 'e2e')
    expect(r.map((x) => [x.case, x.project, x.status, x.seconds, x.attempt])).toEqual([
      ['logs in', 'chromium', 'passed', 1.2, 1],
      ['logs in', 'firefox', 'failed', 0.9, 1],
      ['logs in', 'firefox', 'passed', 0.8, 2],
      ['admin › sees the panel', 'chromium', 'skipped', 0, 1],
      ['admin › times out', 'chromium', 'failed', 30, 1],
    ])
    expect(r[1].message).toBe('Timed out')
    expect(new Set(r.map((x) => x.file))).toEqual(new Set(['tests/login.spec.ts']))
  })

  it('rejects something that is not the JSON reporter', () => {
    expect(() => parseReport('{"stats":{}}', 'playwright-json', 's')).toThrow(ParseError)
    expect(() => parseReport('nope', 'playwright-json', 's')).toThrow(ParseError)
  })
})

describe('bbyu ingest', () => {
  it('stores a second run and no duplicate tests when the same report is ingested twice', async () => {
    const root = tempDir()
    const report = fixturePath('pilot/overdrive/shard_times.txt')
    const a = await bbyu(root, 'ingest', report, '--suite', 'od-unit', '--format', 'shard-times')
    expect(a.code).toBe(0)
    expect(a.stdout).toBe('run #1: 895 results into suite od-unit (895 tests known)\n')
    const b = await bbyu(root, 'ingest', report, '--suite', 'od-unit', '--format', 'shard-times')
    expect(b.stdout).toBe('run #2: 895 results into suite od-unit (895 tests known)\n')
    const s = new Store(root)
    expect(s.countRuns()).toBe(2)
    expect(s.countTests()).toBe(895)
    expect(s.results(2)).toHaveLength(895)
    expect(s.getRun(2)).toMatchObject({ status: 'ingested', format: 'shard-times', suite: 'od-unit' })
    s.close()
  })

  it('needs --suite and a known --format', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'r.txt'), 'a.gd:test_a 1\n')
    expect((await bbyu(root, 'ingest', 'r.txt', '--format', 'shard-times')).code).toBe(2)
    expect((await bbyu(root, 'ingest', 'r.txt', '--suite', 's', '--format', 'tap')).code).toBe(2)
    expect((await bbyu(root, 'ingest', '--suite', 's', '--format', 'junit')).code).toBe(2)
  })

  it('stores two shard reports of one suite as one run with the sum of their results', async () => {
    const root = tempDir()
    const shard = (name: string, cases: string) => `<?xml version="1.0"?>\n<testsuites>\n  <testsuite name="${name}" file="tests/unit/${name}.gd">\n${cases}  </testsuite>\n</testsuites>\n`
    writeFileSync(path.join(root, 'shard_0.xml'), shard('ride_test', '    <testcase name="test_boost" classname="ride_test" time="1.5"/>\n    <testcase name="test_brake" classname="ride_test" time="0.5"/>\n'))
    writeFileSync(path.join(root, 'shard_1.xml'), shard('garage_test', '    <testcase name="test_buy" classname="garage_test" time="2.0"><failure message="price"/></testcase>\n'))
    const r = await bbyu(root, 'ingest', 'shard_0.xml', 'shard_1.xml', '--suite', 'od-unit', '--format', 'junit')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('run #1: 3 results from 2 reports into suite od-unit (3 tests known)\n')
    const s = new Store(root)
    expect(s.countRuns()).toBe(1)
    expect(s.getRun(1)).toMatchObject({ status: 'ingested', format: 'junit', source: 'shard_0.xml shard_1.xml' })
    expect(s.results(1).map((x) => [x.status, x.seconds])).toEqual([
      ['passed', 1.5],
      ['passed', 0.5],
      ['failed', 2],
    ])
    s.close()
  })

  it('keeps a test that two shards both ran as two attempts, so the duplicate shows', () => {
    const a = 'tests/unit/ride_test.gd:test_boost 1.5\ntests/unit/ride_test.gd:test_brake 0.5\n'
    const b = 'tests/unit/ride_test.gd:test_boost 1.25\n'
    const r = parseReports([a, b], 'shard-times', 'od')
    expect(r).toHaveLength(3)
    expect(r.filter((x) => x.case === 'test_boost').map((x) => [x.attempt, x.seconds])).toEqual([
      [1, 1.5],
      [2, 1.25],
    ])
  })

  it('names the malformed report among several, and takes one mutation report only', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'a.txt'), 'a.gd:test_a 1\n')
    writeFileSync(path.join(root, 'b.txt'), 'garbage\n')
    const r = await bbyu(root, 'ingest', 'a.txt', 'b.txt', '--suite', 's', '--format', 'shard-times')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('b.txt: shard-times line 1')
    const m = await bbyu(root, 'ingest', 'a.txt', 'b.txt', '--suite', 's', '--format', 'stryker')
    expect(m.code).toBe(2)
    expect(m.stderr).toContain('--format stryker takes exactly one report file')
    const s = new Store(root)
    expect(s.countRuns()).toBe(0)
    s.close()
  })

  it('exits 1 on a malformed report and stores nothing', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'r.txt'), 'garbage\n')
    const r = await bbyu(root, 'ingest', 'r.txt', '--suite', 's', '--format', 'shard-times')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('line 1')
    const s = new Store(root)
    expect(s.countRuns()).toBe(0)
    s.close()
  })
})

describe('JUnit from other runners', () => {
  const files = (xml: string, cwd?: string) => parseReport(xml, 'junit', 's', cwd).map((r) => r.file)

  it('keeps a class name that is a path (Vitest)', () => {
    expect(files('<testsuite name="test/a.test.ts"><testcase classname="test/a.test.ts" name="ok" time="0.1"/></testsuite>')).toEqual(['test/a.test.ts'])
  })

  it('names an absolute file from the suite directory, so two worktrees agree (node --test)', () => {
    const xml = (root: string) => `<testsuites><testcase name="ok" time="0.1" classname="test" file="${root}/test/a.test.js"/></testsuites>`
    expect(files(xml('/w/a/app'), '/w/a/app')).toEqual(['test/a.test.js'])
    expect(files(xml('/w/b/app'), '/w/b/app/')).toEqual(['test/a.test.js'])
    expect(files(xml('/w/a/app2'), '/w/a/app')).toEqual(['/w/a/app2/test/a.test.js'])
  })

  it("keeps apart two pytest classes with a test of the same name", () => {
    const tc = (cls: string) => `<testcase classname="${cls}" name="test_x" file="tests/test_a.py" time="0.1"/>`
    const r = parseReport(`<testsuites><testsuite name="pytest">${tc('tests.test_a.TestA')}${tc('tests.test_a.TestB')}${tc('tests.test_a')}</testsuite></testsuites>`, 'junit', 's')
    expect(r.map((x) => [x.case, x.attempt])).toEqual([['TestA::test_x', 1], ['TestB::test_x', 1], ['test_x', 1]])
  })
})

describe('the Jest and Vitest JSON report', () => {
  const doc = (testResults: unknown[]) => JSON.stringify({ numTotalTests: 1, testResults })

  it('reads titles, files, times, statuses and failures', () => {
    const text = doc([{
      name: '/w/app/test/a.test.ts', status: 'failed',
      assertionResults: [
        { ancestorTitles: ['g'], title: 'ok', status: 'passed', duration: 20, startAt: 1000 },
        { ancestorTitles: ['g'], title: 'bad', status: 'failed', duration: 5, failureMessages: ['Error: 1 is not 2\n  at x'] },
        { ancestorTitles: [], title: 'later', status: 'todo', duration: null },
      ],
    }])
    expect(parseReport(text, 'jest-json', 's', '/w/app')).toMatchObject([
      { file: 'test/a.test.ts', case: 'g › ok', status: 'passed', seconds: 0.02, startMs: 1000 },
      { case: 'g › bad', status: 'failed', message: 'Error: 1 is not 2' },
      { case: 'later', status: 'skipped', seconds: 0 },
    ])
  })

  it('reports a file that did not load as an error, not as nothing', () => {
    expect(parseReport(doc([{ name: 'a.test.ts', status: 'failed', message: 'Cannot find module', assertionResults: [] }]), 'jest-json', 's')).toMatchObject([{ file: 'a.test.ts', case: '(file did not load)', status: 'error', message: 'Cannot find module' }])
    expect(() => parseReport('{}', 'jest-json', 's')).toThrow(ParseError)
  })
})
