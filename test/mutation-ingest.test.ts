import { describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { exunitFailure, parseMuex, parseStryker } from '../src/ingest/mutation.js'
import { Store } from '../src/store/db.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

const FIX = fileURLToPath(new URL('./fixtures/mutation', import.meta.url))

describe('Stryker mutation-testing-report-schema', () => {
  it('parses mutants with ranges and resolves killedBy through testFiles', () => {
    const set = parseStryker(readFileSync(path.join(FIX, 'stryker.json'), 'utf8'))
    expect(set.mutants.map((m) => [m.mutant.operator, m.mutant.original, m.outcome, m.killedBy.map((k) => k.name)])).toEqual([
      ['ArithmeticOperator', 'a + b', 'killed', ['math › adds']],
      ['EqualityOperator', 'n > 0', 'survived', []],
      ['BlockStatement', '{\n  return a + b\n}', 'killed', ['math › adds', 'math › signs']],
      ['BooleanLiteral', 'n > 0', 'invalid', []],
      ['StringLiteral', 'e', null, []],
    ])
    expect(set.mutants[0].killedBy[0].file).toBe('test/math.test.js')
  })

  it('imports with its killedBy links into the store', async () => {
    const root = tempDir()
    const r = await bbyu(root, 'suite', 'ingest', path.join(FIX, 'stryker.json'), '--suite', 'js', '--format', 'stryker')
    expect(r.stderr).toBe('')
    expect(r.stdout).toBe('mutant set #1 (stryker): 5 mutants, 2 killed, 3 kill(s) linked to a test\n')
    const s = new Store(root)
    const rows = s.db
      .prepare("SELECT m.operator, t.file, t.name, k.outcome FROM kills k JOIN mutants m ON m.id = k.mutant_id LEFT JOIN tests t ON t.id = k.test_id WHERE k.killed = 1 ORDER BY k.id")
      .all()
    expect(rows).toEqual([
      { operator: 'ArithmeticOperator', file: 'test/math.test.js', name: 'math › adds', outcome: 'killed' },
      { operator: 'BlockStatement', file: 'test/math.test.js', name: 'math › adds', outcome: 'killed' },
      { operator: 'BlockStatement', file: 'test/math.test.js', name: 'math › signs', outcome: 'killed' },
    ])
    expect(s.db.prepare('SELECT engine FROM mutant_sets').all()).toEqual([{ engine: 'stryker' }])
    s.close()
  })

  it('rejects a file that is not the schema', async () => {
    expect(() => parseStryker('{"mutants": []}')).toThrow(/no "files" object/)
  })
})

describe('Muex JSON', () => {
  it('reads the killing test from the ExUnit failure block in error', () => {
    expect(exunitFailure('\n  1) test adds two numbers (CalculatorTest)\n     test/calculator_test.exs:5\n')).toEqual({ file: 'test/calculator_test.exs', name: 'test adds two numbers' })
    expect(exunitFailure('compile error')).toBeNull()
  })

  it('locates patch.before on its line, and keeps test_files', () => {
    const cwd = tempDir()
    mkdirSync(path.join(cwd, 'lib'))
    copyFileSync(path.join(FIX, 'calculator.ex'), path.join(cwd, 'lib/calculator.ex'))
    const set = parseMuex(readFileSync(path.join(FIX, 'muex.json'), 'utf8'), cwd)
    expect(set.mutants.map((m) => [m.mutant.line, m.mutant.original, m.mutant.replacement, m.mutant.start >= 0, m.outcome])).toEqual([
      [3, 'a + b', 'a - b', true, 'killed'],
      [6, 'n > 0', 'n >= 0', true, 'survived'],
      [6, '', '', false, null],
    ])
    expect(set.mutants[0].killedBy).toEqual([{ file: 'test/calculator_test.exs', name: 'test adds two numbers' }])
    expect(set.mutants[1].testFiles).toEqual(['test/calculator_test.exs'])
    expect(set.mutants[2].waived).toBe('equivalent (muex)')
  })

  it('imports through bbyu ingest', async () => {
    const root = tempDir()
    mkdirSync(path.join(root, 'lib'))
    copyFileSync(path.join(FIX, 'calculator.ex'), path.join(root, 'lib/calculator.ex'))
    const r = await bbyu(root, 'ingest', path.join(FIX, 'muex.json'), '--suite', 'unit', '--format', 'muex')
    expect(r.stdout).toBe('mutant set #1 (muex): 3 mutants, 1 killed, 1 kill(s) linked to a test\n')
  })
})
