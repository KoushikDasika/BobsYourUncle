import { describe, expect, it } from 'vitest'
import { parseSource } from '../../src/lang/source.js'
import { buildIndex } from '../../src/lang/index.js'
import { exact, literal, resolver } from '../../src/rules/exact.js'
import type { Lang } from '../../src/rules/types.js'

/** Whether `expr` folds exactly in a file with these lines before it. */
async function folds(lang: Lang, pre: string, expr: string): Promise<boolean> {
  const [name, code] =
    lang === 'gdscript' ? ['tests/a_test.gd', `${pre}\nfunc f():\n\tvar x = ${expr}\n`] : lang === 'elixir' ? ['test/a_test.exs', `defmodule A do\n${pre}\n  def f, do: ${expr}\nend\n`] : ['e2e/a.spec.js', `${pre}\nconst x = ${expr};\n`]
  const file = (await parseSource(name, code))!
  const index = buildIndex([file])
  const find = (n: import('../../src/lang/treesitter.js').Node): import('../../src/lang/treesitter.js').Node | null => {
    if (n.text === expr && n.type !== 'expression_statement') return n
    for (const c of n.namedChildren) {
      const hit = c && find(c)
      if (hit) return hit
    }
    return null
  }
  return exact(find(file.root), lang, resolver(file, index))
}

describe('exact float arithmetic', () => {
  it('reads decimal literals as exact rationals', () => {
    expect(literal('1.5')).toEqual({ n: 3n, d: 2n, int: false })
    expect(literal('30')).toEqual({ n: 30n, d: 1n, int: true })
    expect(literal('1_000.25')).toEqual({ n: 4001n, d: 4n, int: false })
    expect(literal('2e3')).toEqual({ n: 2000n, d: 1n, int: false })
    expect(literal('.5')).toEqual({ n: 1n, d: 2n, int: false })
    expect(literal('0x10')).toBeNull()
  })

  it('folds dyadic steps and refuses any step that rounds', async () => {
    expect(await folds('gdscript', 'const HP := 30.0 * 110.0 / 24.0', 'HP * 1.5')).toBe(true)
    expect(await folds('gdscript', 'const HP := 30.0 * 110.0 / 24.0', 'HP * 1.1')).toBe(false)
    expect(await folds('gdscript', 'const HP := 14.0 * 150.0 / 18.0', 'HP * 1.5')).toBe(false)
    expect(await folds('gdscript', '', '0.1 + 0.2')).toBe(false)
    expect(await folds('gdscript', '', '-(2.5 - 0.25) * 4.0')).toBe(true)
    // GDScript divides two integers as integers.
    expect(await folds('gdscript', '', '7 / 2 * 1.5')).toBe(false)
    expect(await folds('gdscript', '', '7.0 / 2 * 1.5')).toBe(true)
    // More than 53 significant bits rounds.
    expect(await folds('gdscript', '', '9007199254740993.0 * 1.0')).toBe(false)
    expect(await folds('gdscript', 'const A := B\nconst B := A', 'A * 1.5')).toBe(false)
    expect(await folds('gdscript', '', 'speed * 1.5')).toBe(false)
  })

  it('reads Elixir module attributes and top-level JavaScript constants', async () => {
    expect(await folds('elixir', '  @hp 30.0 * 110.0 / 24.0', '@hp * 1.5')).toBe(true)
    expect(await folds('elixir', '', '10 / 4')).toBe(true)
    expect(await folds('elixir', '', '10 / 3')).toBe(false)
    expect(await folds('javascript', 'const FULL = (30 * 110) / 24;', 'FULL * 1.5')).toBe(true)
    expect(await folds('javascript', 'const FULL = (30 * 110) / 24;', 'FULL * 0.3')).toBe(false)
  })
})
