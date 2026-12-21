import { describe, expect, it } from 'vitest'
import { parseSource } from '../../src/lang/source.js'
import { calls, functions, imports, stringValue } from '../../src/rules/syntax.js'
import { distinctive, literalKey, nameWords } from '../../src/rules/common.js'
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
