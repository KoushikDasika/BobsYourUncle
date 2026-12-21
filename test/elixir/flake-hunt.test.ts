import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { bbyu } from '../helpers/cli.js'
import { tempDir } from '../helpers/tmp.js'

/** A Mix project whose test fails the second time it runs in one VM. */
function mixProject(): string {
  const root = tempDir('bbyu-mix-hunt-')
  const app = path.join(root, 'app')
  mkdirSync(path.join(app, 'test'), { recursive: true })
  writeFileSync(path.join(app, 'mix.exs'), 'defmodule Hunt.MixProject do\n  use Mix.Project\n\n  def project, do: [app: :hunt, version: "0.1.0", elixir: ">= 1.17.0", deps: []]\nend\n')
  writeFileSync(path.join(app, 'test/test_helper.exs'), 'ExUnit.start()\n')
  writeFileSync(
    path.join(app, 'test/memo_test.exs'),
    `defmodule MemoTest do
  use ExUnit.Case, async: true

  test "remembers" do
    refute :persistent_term.get(:hunt_seen, false)
    :persistent_term.put(:hunt_seen, true)
  end
end
`,
  )
  writeFileSync(path.join(root, '.gitignore'), '/app/_build/\n/.bbyu/\n')
  writeFileSync(
    path.join(root, 'bbyu.config.yaml'),
    'suites:\n  unit:\n    runner: exunit\n    cwd: app\n    timeout: 240\nab: { max_load: 1000 }\nflake: { reps: 2, wrappers: { one-core: "{cmd}", cpu-quota: "{cmd}", stress: "{cmd}", clock: "{cmd}", hermetic: "{cmd}" } }\n',
  )
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'test@example.invalid')
  g('config', 'user.name', 'bbyu test')
  g('config', 'commit.gpgsign', 'false')
  g('add', '-A')
  g('commit', '-q', '-m', 'hunt')
  return root
}

describe('flake hunt on ExUnit', () => {
  it('classes a test that fails on its second run in one VM as self-pollution, through --repeat-until-failure', async () => {
    const root = mixProject()
    expect((await bbyu(root, 'run', 'unit')).code).toBe(0)
    const r = await bbyu(root, 'flake', 'hunt', '--tests', 'test/memo_test.exs:test remembers', '--json')
    expect(r.stderr).toBe('')
    const x = JSON.parse(r.stdout).results[0]
    expect(x).toMatchObject({ class: 'self-pollution', perturbation: 'twice', baseline: { k: 0, n: 2 }, tally: { k: 2, n: 2 } })
    expect(x.repro).toContain('--repeat-until-failure 2')
    expect(x.fix).toContain('on_exit')
  })
})
