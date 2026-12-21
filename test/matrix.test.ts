import { readFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyseMatrix, formatMatrix, subsumingClasses, type MatrixMutant, type MatrixTest } from '../src/engine/matrix.js'
import type { Mutant } from '../src/mutate/model.js'
import { mutatedText } from '../src/mutate/run.js'
import { Store } from '../src/store/db.js'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'

interface Known {
  tests: MatrixTest[]
  mutants: Omit<MatrixMutant, 'ran'>[]
  expected: Record<string, unknown>
}

const known = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/matrix/known.json'), 'utf8')) as Known
const everyTestRan = (k: Known): MatrixMutant[] => k.mutants.map((m) => ({ ...m, ran: k.tests.map((t) => t.id) }))

describe('analyseMatrix on a known answer', () => {
  const r = analyseMatrix(known.tests, everyTestRan(known))

  it('finds the subsuming mutants and scores on them alone', () => {
    expect(r.subsuming).toEqual(known.expected.subsuming)
    expect(r.score).toBeCloseTo(known.expected.score as number, 12)
    expect(r.subsuming.score).not.toBeCloseTo(r.score, 3)
    expect({ killed: r.killed, survived: r.survived, uncredited: r.uncredited }).toEqual({ killed: 8, survived: 1, uncredited: 1 })
  })

  it('gives each test its kills, unique kills and unique kills per second, in greedy order', () => {
    expect(r.tests.map(({ label, kills, unique, uniquePerSecond, marginal, rank }) => ({ label, kills, unique, uniquePerSecond, marginal, rank }))).toEqual(known.expected.tests)
  })

  it('gives zero marginal kills to a test whose kills a cheaper test already makes', () => {
    const t5 = r.tests.find((t) => t.label === 't5')!
    expect(t5).toMatchObject({ kills: 1, marginal: 0, rank: null })
  })

  it('prints the budget curve and the dead-weight seconds', () => {
    expect(r.curve).toEqual(known.expected.curve)
    expect(r.deadWeight).toEqual(known.expected.deadWeight)
  })

  it('breaks a tie in kills per second by more new kills', () => {
    // t3 (2 new kills, 4 s) and t2 (1 new kill, 2 s) tie at 0.5 kills per second once t4 and t1 are in.
    expect(r.tests.findIndex((t) => t.label === 't3')).toBeLessThan(r.tests.findIndex((t) => t.label === 't2'))
  })

  it('never words dead weight as removal', () => {
    const text = formatMatrix(r, 'known: matrix') + JSON.stringify(r)
    expect(text).toContain('dead weight: 2 tests, 5.00 s')
    expect(text).toContain('adds no kill in the sampled mutant set')
    expect(text.toLowerCase()).not.toMatch(/delet|remov/)
  })
})

describe('analyseMatrix edge cases', () => {
  it('leaves out tests that never ran, and kills it credits to them', () => {
    const tests = [
      { id: 1, label: 'a', seconds: 1 },
      { id: 2, label: 'b', seconds: 1 },
    ]
    const r = analyseMatrix(tests, [{ key: 'm', killed: true, killers: [1, 2], ran: [1] }])
    expect(r.tests.map((t) => [t.label, t.kills, t.unique])).toEqual([['a', 1, 1]])
  })

  it('reports no kept share when nothing was killed', () => {
    const r = analyseMatrix([{ id: 1, label: 'a', seconds: 1 }], [{ key: 'm', killed: false, killers: [], ran: [1] }])
    expect(r.curve.every((p) => p.kept === null)).toBe(true)
    expect(r.deadWeight).toEqual({ tests: 1, seconds: 1 })
    expect(formatMatrix(r, 'h')).toContain('kills none of the sampled mutants')
  })

  it('does not divide by zero for a test reported at 0 s', () => {
    const r = analyseMatrix([{ id: 1, label: 'a', seconds: 0 }], [{ key: 'm', killed: true, killers: [1], ran: [1] }])
    expect(Number.isFinite(r.tests[0]!.uniquePerSecond)).toBe(true)
    expect(r.curve.map((p) => p.kept)).toEqual([1, 1, 1])
  })

  it('keeps every class of a chain of strict subsets only at its bottom', () => {
    const classes = subsumingClasses([
      { key: 'x', killers: new Set([1, 2, 3]) },
      { key: 'y', killers: new Set([1, 2]) },
      { key: 'z', killers: new Set([1]) },
      { key: 'w', killers: new Set([4]) },
    ])
    expect(classes).toEqual([['w'], ['z']])
  })
})

describe('mutatedText', () => {
  it('says why a mutant cannot run', async () => {
    const root = toyProject()
    const at = { start: 0, end: 1, original: '4', replacement: '5' }
    expect(await mutatedText(root, { ...at, file: 'src/gone.txt' } as Mutant)).toEqual({ ok: false, reason: 'file not found' })
    expect(await mutatedText(root, { ...at, file: 'src/sum.txt' } as Mutant)).toEqual({ ok: true, original: '4\n', text: '5\n' })
    expect(await mutatedText(root, { ...at, file: 'src/sum.txt', original: '9' } as Mutant)).toMatchObject({ ok: false })
  })
})

describe('bbyu mutate --matrix on the toy project', () => {
  it('runs every test against each mutant, stores every kill, and values the tests', async () => {
    const root = toyProject()
    // A slower copy of `adds`: it kills only what `adds` kills.
    appendFileSync(path.join(root, 'tests/math.tests'), 'adds_again 60 check:src/sum.txt=4\n')
    const r = await bbyu(root, 'mutate', '--matrix', '--json')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const report = JSON.parse(r.stdout)
    expect(report).toMatchObject({ mutants: 2, killed: 1, survived: 1, uncredited: 0, score: 0.5 })
    const byLabel = Object.fromEntries(report.tests.map((t: { label: string }) => [t.label, t]))
    expect(byLabel['tests/math.tests › adds']).toMatchObject({ kills: 1, unique: 0, marginal: 1, rank: 1 })
    expect(byLabel['tests/math.tests › adds_again']).toMatchObject({ kills: 1, unique: 0, marginal: 0, rank: null })
    expect(report.tests).toHaveLength(6)
    expect(report.deadWeight.tests).toBe(5)

    const s = new Store(root)
    // No early stop: a row for every test that ran, on each valid mutant.
    const rows = s.db.prepare("SELECT COUNT(*) n, SUM(k.killed) k FROM kills k JOIN mutants m ON m.id = k.mutant_id WHERE k.context LIKE 'matrix:%' AND m.invalid_reason IS NULL").get() as { n: number; k: number }
    expect({ n: Number(rows.n), k: Number(rows.k) }).toEqual({ n: 12, k: 2 })
    const runs = s.countRuns()
    s.close()

    const again = await bbyu(root, 'mutate', '--matrix')
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('subsuming mutants: 1 class of 1 credited kills')
    expect(again.stdout.toLowerCase()).not.toContain('delete')
    const s2 = new Store(root)
    expect(s2.countRuns()).toBe(runs)
    s2.close()
  })

  it('runs all mapped test files of a mutant in one run, and only those', async () => {
    const root = toyProject()
    appendFileSync(path.join(root, 'bbyu.config.yaml'), 'mutate:\n  map:\n    "src/sum.txt": ["tests/math.tests"]\n    "src/unused.txt": ["tests/math.tests", "tests/text.tests"]\n')
    const r = await bbyu(root, 'mutate', '--matrix', '--json')
    expect(r.code).toBe(0)
    const s = new Store(root)
    const rows = s.db
      .prepare("SELECT m.file, COUNT(*) n FROM kills k JOIN mutants m ON m.id = k.mutant_id WHERE k.context LIKE 'matrix:%' AND m.invalid_reason IS NULL GROUP BY m.file ORDER BY m.file")
      .all() as { file: string; n: number }[]
    expect(rows.map((x) => [x.file, Number(x.n)])).toEqual([
      ['src/sum.txt', 3],
      ['src/unused.txt', 5],
    ])
    expect(s.runs('toy', 'mutant')).toHaveLength(2)
    s.close()
  })

  it('samples N mutants from the frozen set with --sample', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'mutate', '--matrix', '--sample', '1', '--json')
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).mutants).toBe(1)
    const s = new Store(root)
    // The invalid mutant was dropped before sampling, not drawn as the one sample.
    expect(s.db.prepare('SELECT invalid_reason FROM mutants WHERE file=?').get('src/config.json')).toEqual({ invalid_reason: 'does not parse' })
    s.close()
    expect((await bbyu(root, 'mutate', '--sample', '1')).code).toBe(2)
    expect((await bbyu(root, 'mutate', '--matrix', '--sample', '0')).code).toBe(2)
  })

  it('adds the value columns to bbyu ledger --value', async () => {
    const root = toyProject()
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    const before = await bbyu(root, 'ledger', '--value')
    expect(before.code).toBe(0)
    expect(before.stdout).toContain('no kill matrix yet (bbyu quality mutate --matrix)')
    await bbyu(root, 'mutate', '--matrix')
    const text = await bbyu(root, 'ledger', '--value')
    expect(text.stdout).toMatch(/value \(kill matrix, set #\d+, 2 mutants\)/)
    expect(text.stdout).toContain('budget curve:')
    expect(text.stdout).toContain('dead-weight (advisory):')
    expect(text.stdout.toLowerCase()).not.toContain('delete')
    const json = JSON.parse((await bbyu(root, 'ledger', '--suite', 'toy', '--value', '--json')).stdout)
    expect(json.value.tests.find((t: { label: string }) => t.label === 'tests/math.tests › adds')).toMatchObject({ kills: 1, unique: 1, marginal: 1 })
    expect(json.value.deadWeight.tests).toBe(4)
    const plain = JSON.parse((await bbyu(root, 'ledger', '--suite', 'toy', '--json')).stdout)
    expect(plain.value).toBeUndefined()
  })
})
