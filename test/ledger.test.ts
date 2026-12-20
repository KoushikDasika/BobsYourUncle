import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { buildLedger, titleGroups, titleTokens, type LedgerReport, type LedgerTest } from '../src/engine/ledger.js'
import { defaultConfig } from '../src/core/config.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

const fixturePath = (p: string) => new URL(`./fixtures/${p}`, import.meta.url).pathname

async function ledgerOf(report: string, format: string, config = ''): Promise<LedgerReport> {
  const root = tempDir()
  if (config) writeFileSync(path.join(root, 'bbyu.config.yaml'), config)
  expect((await bbyu(root, 'ingest', fixturePath(report), '--suite', 's', '--format', format)).code).toBe(0)
  const r = await bbyu(root, 'ledger', '--suite', 's', '--json')
  expect(r.code).toBe(0)
  return JSON.parse(r.stdout)
}

const ODCONFIG = 'suites:\n  s:\n    runner: gdunit4\n    layers: { unit: "tests/unit/**", integration: "tests/integration/**" }\n'

describe('ledger on the Overdrive shard times', () => {
  it('reproduces the PLAN section 2 numbers', async () => {
    const r = await ledgerOf('pilot/overdrive/shard_times.txt', 'shard-times', ODCONFIG)
    expect(r.tests).toBe(895)
    expect(Math.abs(r.seconds - 1865)).toBeLessThan(1)
    expect(r.concentration.n50).toBe(22)
    expect(r.concentration.n80).toBe(61)
    expect(r.sizes.small.tests).toBe(610)
    expect(r.sizes.small.seconds).toBeCloseTo(10, -0.5)
    const layer = Object.fromEntries(r.layers.map((l) => [l.layer, l.mean]))
    expect(layer.unit.toFixed(2)).toBe('2.39')
    expect(layer.integration.toFixed(2)).toBe('1.22')
  })

  it('marks unit tests over the medium limit as misfiled-size', async () => {
    const r = await ledgerOf('pilot/overdrive/shard_times.txt', 'shard-times', ODCONFIG)
    expect(r.misfiled.length).toBeGreaterThan(0)
    expect(r.misfiled.every((t) => t.layer === 'unit' && t.seconds > 2 && t.file.startsWith('tests/unit/'))).toBe(true)
    expect(r.slowestFiles[0]).toMatchObject({ file: 'tests/unit/backup_test.gd', tests: 27 })
    expect(Math.abs(r.slowestFiles[0].seconds - 336)).toBeLessThan(1)
  })

  it('reports no layers and no misfiled tests without layer config', async () => {
    const r = await ledgerOf('pilot/overdrive/shard_times.txt', 'shard-times')
    expect(r.layers).toEqual([{ layer: '(none)', tests: 895, seconds: r.seconds, mean: r.mean }])
    expect(r.misfiled).toEqual([])
  })
})

describe('ledger on the harness Playwright log', () => {
  it('finds the 240-test contrast group and theme.spec.js', async () => {
    const r = await ledgerOf('pilot/harness/e2e.list.log', 'playwright-list')
    expect(r.tests).toBe(458)
    expect(r.skipped).toBe(60)
    expect(Math.abs(r.seconds - 427)).toBeLessThan(2)
    expect(r.slowestFiles[0]).toMatchObject({ file: 'tests/pages/theme.spec.js', tests: 256 })
    const contrast = r.groups.titles[0]
    expect(contrast).toMatchObject({ file: 'tests/pages/theme.spec.js', pattern: '* * passes color contrast', tests: 240 })
    expect(Math.abs(contrast.seconds - 184)).toBeLessThan(2)
  })

  it('groups titles repeated across projects per file', async () => {
    const r = await ledgerOf('pilot/harness/e2e.list.log', 'playwright-list')
    const layout = r.groups.projects.filter((g) => g.file.startsWith('tests/layout/'))
    expect(layout.length).toBeGreaterThan(0)
    expect(layout[0].projects).toEqual(['iphone18promax', 'laptop15', 'laptop17', 'mbp13', 'ultrawide34'])
  })
})

describe('ledger text output', () => {
  it('prints concentration, sizes and layers', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), ODCONFIG.replace('  s:', '  od-unit:'))
    await bbyu(root, 'ingest', fixturePath('pilot/overdrive/shard_times.txt'), '--suite', 'od-unit', '--format', 'shard-times')
    const r = await bbyu(root, 'ledger', '--top', '3')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('od-unit: 895 tests, 1865.2 s')
    expect(r.stdout).toContain('22 tests make 50% of the time, 61 make 80%')
    expect(r.stdout).toContain('unit 658 tests 1575.9 s mean 2.39 s')
    expect(r.stdout).toContain('misfiled-size')
  })

  it('says when a suite has no runs', async () => {
    const r = await bbyu(tempDir(), 'ledger', '--suite', 'x')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('no runs for suite x')
  })
})

describe('buildLedger', () => {
  const t = (id: number, file: string, name: string, seconds: number, extra: Partial<LedgerTest> = {}): LedgerTest => ({ id, file, case: name, project: '', status: 'passed', seconds, ...extra })
  const opts = { suite: 's', budgets: defaultConfig().budgets, layers: {}, top: 5 }

  it('uses the median over runs and ignores skipped tests in time figures', () => {
    const r = buildLedger([t(1, 'a', 'x', 1), t(2, 'a', 'y', 3), t(3, 'a', 'z', 0, { status: 'skipped' }), t(4, 'b', 'w', 0.05, { status: 'failed' })], opts)
    expect(r).toMatchObject({ tests: 3, skipped: 1, failed: 1, seconds: 4.05 })
    expect(r.concentration.n50).toBe(1)
    expect(r.concentration.top1).toEqual({ tests: 1, seconds: 3, share: 0.7407 })
    expect(r.sizes.small.tests).toBe(1)
  })

  it('tokenises describe segments as single tokens', () => {
    expect(titleTokens('cyberpunk by day › board passes color contrast')).toEqual(['cyberpunk by day', 'board', 'passes', 'color', 'contrast'])
  })

  it('does not group titles that differ in more than two tokens, or short titles', () => {
    const g = titleGroups([t(1, 'f', 'alpha beta gamma delta', 1), t(2, 'f', 'one two three delta', 1), t(3, 'f', 'a b', 1), t(4, 'f', 'c d', 1)])
    expect(g).toEqual([])
  })

  it('does not group across files', () => {
    expect(titleGroups([t(1, 'f', 'page one loads fine', 1), t(2, 'g', 'page two loads fine', 1)])).toEqual([])
  })

  it('is deterministic under input order', () => {
    const tests = [t(1, 'f', 'page one loads fine', 1), t(2, 'f', 'page two loads fine', 2), t(3, 'f', 'page three loads fine', 3)]
    expect(titleGroups([...tests].reverse())).toEqual(titleGroups(tests))
    expect(titleGroups(tests)).toEqual([{ file: 'f', pattern: 'page * loads fine', titles: 3, tests: 3, seconds: 6 }])
  })
})
