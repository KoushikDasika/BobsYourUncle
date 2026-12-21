import { describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gdscriptMutants, gdscriptParses, isMutable } from '../src/mutate/gdscript.js'
import { applyMutant, offsetOf } from '../src/mutate/model.js'
import { freezeSet, sampleMutants, listMutants } from '../src/mutate/generate.js'
import { gdscriptTestMap, buildTestMap } from '../src/mutate/map.js'
import { runOverhead } from '../src/mutate/run.js'
import { substituteFiles } from '../src/runners/run.js'
import { parseConfig } from '../src/core/config.js'
import { Store } from '../src/store/db.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

const GD = fileURLToPath(new URL('./fixtures/gd', import.meta.url))

describe('GDScript mutator', () => {
  for (const name of ['calc.gd', 'rider.gd']) {
    it(`generates the stored mutants for ${name}, each of which parses`, async () => {
      const text = readFileSync(path.join(GD, name), 'utf8')
      const mutants = await gdscriptMutants(name, text)
      const summary = mutants.map((m) => ({ id: m.id, line: m.line, operator: m.operator, original: m.original.length > 30 ? `${m.original.slice(0, 27)}...` : m.original, replacement: m.replacement }))
      await expect(JSON.stringify(summary, null, 2) + '\n').toMatchFileSnapshot(`./fixtures/gd/${name.replace('.gd', '.mutants.json')}`)
      expect(mutants.length).toBeGreaterThan(10)
      for (const m of mutants) {
        const applied = applyMutant(text, m)
        expect(applied.ok).toBe(true)
        if (applied.ok) expect(await gdscriptParses(applied.text), `${m.id} ${m.description}`).toBe(true)
      }
    })
  }

  it('puts extreme mutants first, with the default for each return annotation', async () => {
    const ms = await gdscriptMutants('calc.gd', readFileSync(path.join(GD, 'calc.gd'), 'utf8'))
    const extreme = ms.filter((m) => m.extreme)
    expect(ms.slice(0, extreme.length).every((m) => m.extreme)).toBe(true)
    expect(extreme.map((m) => m.replacement)).toEqual(['return 0.0', 'return []', 'return ""', 'return false', 'return Vector2()'])
  })

  it('uses pass for an untyped function with no value and return null when it returns one', async () => {
    const ms = await gdscriptMutants('rider.gd', readFileSync(path.join(GD, 'rider.gd'), 'utf8'))
    expect(ms.filter((m) => m.extreme).map((m) => m.description)).toEqual([
      '_ready(): body replaced by pass',
      'accelerate(): body replaced by return null',
      'grade(): body replaced by return ""',
      'stats(): body replaced by return {}',
    ])
  })

  it('does not mutate annotation arguments', async () => {
    const ms = await gdscriptMutants('rider.gd', readFileSync(path.join(GD, 'rider.gd'), 'utf8'))
    expect(ms.some((m) => m.line === 6 && (m.original === '0' || m.original === '100'))).toBe(false)
  })

  it('never mutates tests or addons', () => {
    expect(isMutable('scripts/core/balance.gd')).toBe(true)
    expect(isMutable('tests/unit/balance_test.gd')).toBe(false)
    expect(isMutable('addons/gdUnit4/plugin.gd')).toBe(false)
    expect(isMutable('game/test/support/helper.gd')).toBe(false)
  })

  it('detects GDScript that does not parse', async () => {
    expect(await gdscriptParses('func f():\n\treturn 1\n')).toBe(true)
    expect(await gdscriptParses('func f(:\n\treturn\n')).toBe(false)
  })
})

describe('frozen mutant sets', () => {
  it('give the same mutant ids for the same code hash, seed and cap', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'calc.gd'), readFileSync(path.join(GD, 'calc.gd')))
    writeFileSync(path.join(root, 'rider.gd'), readFileSync(path.join(GD, 'rider.gd')))
    const suite = parseConfig('suites:\n  s: { runner: gdunit4, run: x, report: y, code: ["*.gd"] }\n').suites.s
    const files = ['calc.gd', 'rider.gd']
    const s1 = new Store(tempDir())
    const s2 = new Store(tempDir())
    const a = await freezeSet(s1, 's', root, suite, { cap: 12, seed: 3, since: files })
    const b = await freezeSet(s2, 's', root, suite, { cap: 12, seed: 3, since: files })
    expect(a.mutants.map((m) => m.id)).toEqual(b.mutants.map((m) => m.id))
    expect(a.treeHash).toBe(b.treeHash)
    const again = await freezeSet(s1, 's', root, suite, { cap: 12, seed: 3, since: files })
    expect(again.reused).toBe(true)
    expect(again.id).toBe(a.id)
    s1.close()
    s2.close()
  })

  it('samples stratified by file, extreme mutants first, deterministically', async () => {
    const calc = await gdscriptMutants('calc.gd', readFileSync(path.join(GD, 'calc.gd'), 'utf8'))
    const rider = await gdscriptMutants('rider.gd', readFileSync(path.join(GD, 'rider.gd'), 'utf8'))
    const pick = sampleMutants([...rider, ...calc], 6, 1)
    // One from each file per round, the files in a seeded order.
    for (let i = 0; i < 6; i += 2) expect(new Set(pick.slice(i, i + 2).map((m) => m.file))).toEqual(new Set(['calc.gd', 'rider.gd']))
    expect(pick.every((m) => m.extreme)).toBe(true)
    expect(sampleMutants([...calc, ...rider], 6, 1)).toEqual(pick)
    expect(sampleMutants([...calc, ...rider], 1000, 1)).toHaveLength(calc.length + rider.length)
  })

  it('spreads a sample smaller than the file count over files in seeded order, not path order', async () => {
    const calc = await gdscriptMutants('calc.gd', readFileSync(path.join(GD, 'calc.gd'), 'utf8'))
    const files = Array.from({ length: 20 }, (_, i) => `core/f${String(i).padStart(2, '0')}.gd`)
    const one = files.map((file) => ({ ...calc[0]!, file }))
    const first5 = files.slice(0, 5).join()
    const picks = [1, 2, 3, 4, 5].map((seed) => sampleMutants(one, 5, seed).map((m) => m.file))
    for (const p of picks) expect(new Set(p).size).toBe(5)
    expect(picks.some((p) => [...p].sort().join() !== first5)).toBe(true)
    expect(new Set(picks.flat()).size).toBeGreaterThan(5)
  })

  it('reads an explicit list with 1-based ranges', () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'a.txt'), 'hello\nworld\n')
    writeFileSync(path.join(root, 'm.json'), JSON.stringify([{ file: 'a.txt', start: { line: 2, column: 1 }, end: { line: 2, column: 6 }, replacement: 'there' }, { file: 'a.txt', start: { line: 9, column: 1 }, end: { line: 9, column: 2 }, replacement: 'x' }]))
    const [ok, outside] = listMutants(root, 'm.json')
    expect(ok).toMatchObject({ file: 'a.txt', original: 'world', replacement: 'there', line: 2, start: 6, end: 11 })
    expect(outside.start).toBe(-1)
    expect(offsetOf('ab\ncd', 2, 2)).toBe(4)
  })
})

describe('static GDScript test map', () => {
  const project = path.join(GD, 'project')
  const suite = parseConfig('suites:\n  s: { runner: gdunit4, run: x, report: y, tests: ["tests/**/*_test.gd"], code: ["scripts/**/*.gd"] }\n').suites.s

  it('follows class_name, preload and tests/support, and ignores comments', () => {
    const map = gdscriptTestMap(project, suite)
    expect(map.get('scripts/score.gd')).toEqual(['tests/unit/score_test.gd', 'tests/unit/speed_test.gd'])
    expect(map.get('scripts/speed.gd')).toEqual(['tests/unit/speed_test.gd'])
    expect(map.get('scripts/lonely.gd')).toBeUndefined()
  })

  it('lets mutate.map override it, and runs the whole suite for files it cannot map', () => {
    const cfg = parseConfig('mutate:\n  map:\n    "scripts/lonely.gd": ["tests/unit/score_test.gd"]\n')
    const map = buildTestMap(project, suite, cfg)
    expect(map('scripts/lonely.gd')).toEqual(['tests/unit/score_test.gd'])
    expect(map('scripts/speed.gd')).toEqual(['tests/unit/speed_test.gd'])
    expect(map('data/table.json')).toBeNull()
  })
})

describe('a mutant run’s timeout', () => {
  it('leaves the start-up of a parallel run as overhead, not the summed test seconds', () => {
    // Four workers: 120 s of tests between 60 s and 90 s into a 100 s run.
    const timed = [0, 1, 2, 3].map((w) => ({ seconds: 30, start_ms: 1_000_000 + 60_000 + w }))
    expect(runOverhead(100, timed, 4)).toBeCloseTo(70, 1)
    // Without start times, the summed seconds over the workers.
    expect(runOverhead(100, timed.map((r) => ({ ...r, start_ms: null })), 4)).toBe(70)
    // A serial run, and a run with no results: all of its wall time is overhead.
    expect(runOverhead(100, [{ seconds: 40, start_ms: null }], 1)).toBe(60)
    expect(runOverhead(100, [], 4)).toBe(100)
    // Never below zero.
    expect(runOverhead(10, [{ seconds: 40, start_ms: null }], 1)).toBe(0)
  })
})

describe('bbyu mutate on the toy project', () => {
  it('kills a known-killed mutant, keeps a surviving one, and drops an invalid one', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'mutate', '--json')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const report = JSON.parse(r.stdout)
    expect(report).toMatchObject({ mutants: 2, killed: 1, survived: 1, invalid: 1, timeout: 0, score: 0.5 })
    expect(report.kills).toEqual([{ id: expect.stringMatching(/^m[0-9a-f]{11}$/), file: 'src/sum.txt', line: 1, description: 'sum 4 becomes 5', by: ['tests/math.tests › adds'] }])
    expect(report.survivors).toEqual([{ file: 'src/unused.txt', mutants: [{ id: expect.any(String), line: 1, description: 'unused 7 becomes 8' }] }])
    const s = new Store(root)
    expect(s.db.prepare('SELECT invalid_reason FROM mutants WHERE file=?').get('src/config.json')).toEqual({ invalid_reason: 'does not parse' })
    expect(readFileSync(path.join(root, 'src/sum.txt'), 'utf8')).toBe('4\n')
    s.close()
  })

  it('reuses stored kills for an unchanged tree', async () => {
    const root = toyProject()
    await bbyu(root, 'mutate')
    const s = new Store(root)
    const runs = s.countRuns()
    s.close()
    const again = await bbyu(root, 'mutate')
    expect(again.stdout).toContain('1 killed, 0 timed out, 1 survived, 1 invalid (dropped); score 50.0%')
    const s2 = new Store(root)
    expect(s2.countRuns()).toBe(runs)
    s2.close()
  })

  it('substitutes {files} and {files:<fmt>}', () => {
    expect(substituteFiles('run --only {files}', ['a b.tests', 'c.tests'])).toBe("run --only 'a b.tests' c.tests")
    expect(substituteFiles('runtest.sh {files:-a res://%}', ['tests/x_test.gd'])).toBe('runtest.sh -a res://tests/x_test.gd')
  })
})
