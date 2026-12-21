import { describe, expect, it } from 'vitest'
import { parseSource } from '../../src/lang/source.js'
import { calls, functions, imports, stringValue } from '../../src/rules/syntax.js'
import { balanced, bindablePort, distinctive, expandNames, fractionalFloat, halving, literalKey, localPort, nameWords } from '../../src/rules/common.js'
import { underscore } from '../../src/engine/lint.js'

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

describe('literal keys for change-detector', () => {
  it('treats numbers, decimal strings and plain strings as values, and nothing else', () => {
    expect(['240', '-5', '1_000', '1.5', '"50"', "'Warden Two'", '`ok`', '"007"', '"a#{b}"', '`a${b}`', ':ok', 'nil', 'Car.MAX'].map(literalKey)).toEqual(['n:240', 'n:-5', 'n:1000', 'n:1.5', 'n:50', 's:WardenTwo', 's:ok', 's:007', null, null, null, null, null])
    expect(['n:0', 'n:2', 'n:5', 'n:9', 'n:10', 'n:-180', 'n:0.5', 'n:1.5', 'n:0.25', 's:ok', 's:abc'].map(distinctive)).toEqual([false, false, false, false, true, true, false, false, true, false, true])
  })

  it('splits identifiers into the words a subject and a constant can share', () => {
    expect([...nameWords('ride.cruiseSpeed')]).toEqual(['ride', 'cruise', 'speed'])
    expect([...nameWords('@max_speed')]).toEqual(['speed'])
    expect([...nameWords('Timing.report(state).active_ms')]).toEqual(['timing', 'report', 'state', 'active'])
  })

  it('underscores Elixir module names the way the lib/ layout does', () => {
    expect(['MyApp.HTTPClient', 'MyApp.Car', 'Ride.GameState.V2', 'ABC'].map(underscore)).toEqual(['my_app/http_client', 'my_app/car', 'ride/game_state/v2', 'abc'])
  })
})

describe('helpers for the flake-prone rules', () => {
  it('tells a fractional float from a whole one, and a halving from other fractions', () => {
    expect(['0.1', '-2.5', '1.5e-3', '1_000.25'].map(fractionalFloat)).toEqual([true, true, true, true])
    expect(['1.0', '3', '2e3', 'x', '1.5.2'].map(fractionalFloat)).toEqual([false, false, false, false, false])
    expect(['0.5', '0.125', '-0.25'].map(halving)).toEqual([true, true, true])
    expect(['0.1', '1.5', '2.0', '0'].map(halving)).toEqual([false, false, false, false])
  })

  it('names only ports a test could bind', () => {
    expect(localPort('http://localhost:4001/hook')).toBe('localhost:4001')
    expect(localPort('ws://[::1]:9080')).toBe('[::1]:9080')
    expect([localPort('http://127.0.0.1:1'), localPort('http://localhost:0'), localPort('http://localhost/'), localPort('http://example.com:8080')]).toEqual([null, null, null, null])
    expect(['4001', '65_535', '443', '0'].map(bindablePort)).toEqual([true, true, false, false])
  })

  it('reads a subject through the names a case bound, and finds the text inside parentheses', () => {
    const vars = new Map([['q', 'from(i in Item)'], ['ids', 'Repo.all(q)']])
    expect(expandNames('ids |> Enum.map(& &1.id)', vars)).toBe('(Repo.all((from(i in Item)))) |> Enum.map(& &1.id)')
    expect(expandNames('%{ids: x.ids, q: 1}', vars)).toBe('%{ids: x.ids, q: 1}')
    expect(balanced('Repo.all(from(i in Item)) == []', 8)).toBe('from(i in Item)')
    expect(balanced('Repo.all(from(i', 8)).toBeNull()
  })
})
