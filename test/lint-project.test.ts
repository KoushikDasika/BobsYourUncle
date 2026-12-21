import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

interface Diag {
  rule: string
  file: string
  start: { line: number }
  message: string
}

function write(root: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), text)
  }
}

/** A Godot project in `game/`, with an autoload, a shared assert helper and a world script that loads a scene. */
function godotProject(): string {
  const root = tempDir()
  write(root, {
    'bbyu.config.yaml': 'suites:\n  unit:\n    runner: gdunit4\n    cwd: game\n    layers:\n      unit: "tests/unit/**"\nrules:\n  layer-import: [warn, { layers: { unit: ["res://scenes/**"] } }]\n',
    'game/project.godot': '[application]\nconfig/name="Ride"\n\n[autoload]\n\nGameState="*res://scripts/game_state.gd"\n',
    'game/scripts/game_state.gd': 'extends Node\n\nvar score := 0\n',
    'game/tests/support/checks.gd': 'class_name Checks\n\n\nstatic func score_is(suite, value: int) -> void:\n\tsuite.assert_int(GameState.score).is_equal(value)\n',
    'game/tests/support/world.gd': 'extends Node\n\nconst Level = preload("res://scenes/level.tscn")\n',
    'game/tests/unit/score_test.gd':
      'extends GdUnitTestSuite\n\nconst World = preload("res://tests/support/world.gd")\nconst Checks = preload("res://tests/support/checks.gd")\n\n\nfunc test_bonus_adds_up() -> void:\n\tGameState.score = 5\n\tChecks.score_is(self, 5)\n',
  })
  return root
}

describe('bbyu lint on a Godot project', () => {
  it('reads autoloads from project.godot, follows preloads into helpers, and reports a layer reached through them', async () => {
    const root = godotProject()
    const r = await bbyu(root, 'lint', '--format', 'json')
    const diags = (JSON.parse(r.stdout) as { diagnostics: Diag[] }).diagnostics.map((d) => ({ rule: d.rule, file: d.file, line: d.start.line, message: d.message }))
    expect(diags).toEqual([
      { rule: 'global-state', file: 'game/tests/unit/score_test.gd', line: 8, message: expect.stringContaining('`GameState`') },
      { rule: 'layer-import', file: 'game/tests/unit/score_test.gd', line: 3, message: 'This unit suite reaches `res://scenes/level.tscn`, which the unit layer may not use (through `res://tests/support/world.gd`).' },
    ].sort((a, b) => a.line - b.line))
    expect(r.code).toBe(1)
  })

  it('reads a preloaded script\'s constants: exact arithmetic on them is not float-equality, inexact arithmetic is', async () => {
    const root = godotProject()
    write(root, {
      'game/scripts/core/lob.gd': 'extends Node\n\nconst KIND := "lob"\nconst HP := 30.0 * 110.0 / 24.0\nconst SPLIT := HP / 3.0\n',
      'game/tests/unit/hull_test.gd':
        'extends GdUnitTestSuite\n\nconst Lob = preload("res://scripts/core/lob.gd")\n\n\nfunc test_elite_hull() -> void:\n\tvar hull = auto_free(Hull.new())\n\tassert_float(hull.elite(Lob.HP)).is_equal(Lob.HP * 1.5)\n\tassert_float(hull.elite(Lob.HP)).is_equal(Lob.HP * 1.1)\n\tassert_float(hull.third(Lob.HP)).is_equal(Lob.SPLIT * 1.5)\n',
    })
    const r = await bbyu(root, 'lint', '--format', 'json', 'game/tests/unit/hull_test.gd')
    const diags = (JSON.parse(r.stdout) as { diagnostics: Diag[] }).diagnostics.filter((d) => d.rule === 'float-equality').map((d) => d.start.line)
    // 137.5 * 1.5 is exact; 1.1 is rounded when read, and SPLIT (137.5 / 3) rounds, so it is not folded.
    expect(diags).toEqual([9, 10])
  })

  it('prints SARIF and GitHub lines for the same diagnostics, including suppression rules', async () => {
    const root = godotProject()
    write(root, { 'game/tests/unit/wait_test.gd': 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\t# bbyu:allow sleep\n\tawait get_tree().create_timer(0.5).timeout\n\tassert_bool(Door.is_open()).is_true()\n' })
    const sarif = JSON.parse((await bbyu(root, 'lint', '--format', 'sarif')).stdout)
    const rules = sarif.runs[0].tool.driver.rules as { id: string; helpUri?: string }[]
    expect(rules.find((x) => x.id === 'allow-reason')).toMatchObject({ id: 'allow-reason' })
    expect(rules.find((x) => x.id === 'allow-reason')?.helpUri).toBeUndefined()
    expect(sarif.runs[0].results.map((x: { ruleId: string }) => x.ruleId).sort()).toEqual(['allow-reason', 'global-state', 'layer-import', 'sleep'])
    const github = (await bbyu(root, 'lint', '--format', 'github')).stdout.trim().split('\n')
    expect(github).toHaveLength(4)
    expect(github.filter((l) => l.startsWith('::error ')).length + github.filter((l) => l.startsWith('::warning ')).length).toBe(4)
  })
})

describe('scan', () => {
  it('marks a finding fixed when its file is gone, and leaves it out of the next baseline', async () => {
    const root = godotProject()
    expect((await bbyu(root, 'scan')).stdout).toContain('; 0 fixed')
    expect((await bbyu(root, 'baseline')).stdout).toBe('baseline: 2 findings recorded\n')
    write(root, { 'game/tests/unit/score_test.gd': 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n' })
    expect((await bbyu(root, 'scan')).stdout).toContain('; 2 fixed')
    expect((await bbyu(root, 'baseline')).stdout).toBe('baseline: 0 findings recorded\n')
  })
})

describe('change-detector reaches the code under test by convention', () => {
  it('follows an Elixir module to lib/ and a GDScript class_name to its script, and compares their numeric constants, not their strings', async () => {
    const root = tempDir()
    write(root, {
      'bbyu.config.yaml': 'suites:\n  core:\n    runner: exunit\n  game:\n    runner: gdunit4\n    cwd: game\n',
      'lib/my_app/http_client.ex': 'defmodule MyApp.HTTPClient do\n  @moduledoc "Talks to the API."\n  @retries 30\n  @user_agent "ride-bot"\n\n  def retries, do: @retries\n  def user_agent, do: @user_agent\nend\n',
      'test/my_app/http_client_test.exs':
        'defmodule MyApp.HTTPClientTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.HTTPClient\n\n  test "retries" do\n    assert HTTPClient.retries() == 30\n    assert HTTPClient.retries() < 31\n    assert HTTPClient.user_agent() == "ride-bot"\n    assert "Talks to the API." == "Talks to the API."\n  end\nend\n',
      'game/project.godot': '[application]\nconfig/name="Ride"\n',
      'game/scripts/car.gd': 'class_name Car\nextends Node\n\nconst MAX_SPEED := 240\nconst GEARS := 6\n',
      'game/addons/x/car_copy.gd': 'class_name Car\n\nconst MAX_SPEED := 999\n',
      'game/tests/unit/car_test.gd': 'extends GdUnitTestSuite\n\n\nfunc test_top_speed() -> void:\n\tvar car: Car = auto_free(Car.new())\n\tassert_int(car.top_speed()).is_equal(240)\n\tassert_int(car.gears()).is_equal(6)\n\tassert_int(car.price()).is_equal(240)\n',
    })
    const r = await bbyu(root, 'lint', '--format', 'json')
    const diags = (JSON.parse(r.stdout) as { diagnostics: Diag[] }).diagnostics.filter((d) => d.rule === 'change-detector').map((d) => [d.file, d.start.line, d.message])
    expect(diags).toEqual([
      ['game/tests/unit/car_test.gd', 6, '`240` copies `MAX_SPEED` from `game/scripts/car.gd`: tuning that constant breaks this test though nothing is wrong.'],
      ['test/my_app/http_client_test.exs', 7, '`30` copies `@retries` from `lib/my_app/http_client.ex`: tuning that constant breaks this test though nothing is wrong.'],
    ])
  })
})
