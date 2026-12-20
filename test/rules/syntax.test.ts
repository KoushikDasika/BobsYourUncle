import { describe, expect, it } from 'vitest'
import { parseSource } from '../../src/lang/source.js'
import { calls, functions, imports, stringValue } from '../../src/rules/syntax.js'

const parse = async (file: string, code: string) => (await parseSource(file, code))!

describe('syntax helpers', () => {
  it('reads Elixir strings, sigils, heredocs and charlists', async () => {
    const f = await parse('test/a_test.exs', `x("a")\nx(~s"b")\nx("""\nc\n""")\nx('d')\nx(:e)\n`)
    const values = calls(f.root, 'elixir').map((c) => stringValue(c.args[0]))
    expect(values).toEqual(['a', null, '\nc\n', 'd', null])
  })

  it('gives no call for an anonymous function call', async () => {
    const f = await parse('test/a_test.exs', 'f = fn -> 1 end\nf.()\n')
    expect(calls(f.root, 'elixir')).toEqual([])
  })

  it('collects ESM imports and require calls in JavaScript', async () => {
    const f = await parse('tests/a.spec.js', "import { test } from '@playwright/test';\nconst h = require('./helpers');\n")
    expect([...imports(f)].sort()).toEqual(['./helpers', '@playwright/test'])
  })

  it('finds JavaScript functions, arrow constants and methods with their bodies', async () => {
    const f = await parse('tests/a.js', 'function a() {}\nconst b = () => 1;\nconst n = 2;\nclass C {\n  m() {}\n}\n')
    expect(functions(f).map((x) => x.name)).toEqual(['a', 'b', 'm'])
  })

  it('finds Elixir defs with a guard and a keyword body', async () => {
    const f = await parse('test/support/h.ex', 'defmodule H do\n  def a(x) when x > 0, do: x\n  defp b(y) do\n    y\n  end\nend\n')
    expect(functions(f).map((x) => x.name)).toEqual(['a', 'b'])
  })
})
