import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { bbyu } from '../helpers/cli.js'
import { tempDir } from '../helpers/tmp.js'
import { Store } from '../../src/store/db.js'

/** A three-test Mix project with no dependencies, committed to git. */
function mixProject(): string {
  const root = tempDir('bbyu-mix-')
  const app = path.join(root, 'app')
  mkdirSync(path.join(app, 'test'), { recursive: true })
  mkdirSync(path.join(app, 'lib'), { recursive: true })
  writeFileSync(
    path.join(app, 'mix.exs'),
    `defmodule Sample.MixProject do
  use Mix.Project

  def project do
    [app: :sample, version: "0.1.0", elixir: ">= 1.15.0", deps: []]
  end
end
`,
  )
  writeFileSync(path.join(app, 'lib/sample.ex'), 'defmodule Sample do\n  def add(a, b), do: a + b\nend\n')
  writeFileSync(path.join(app, 'test/test_helper.exs'), 'ExUnit.start()\n')
  writeFileSync(
    path.join(app, 'test/sample_test.exs'),
    `defmodule SampleTest do
  use ExUnit.Case, async: true

  test "adds" do
    assert Sample.add(1, 2) == 3
  end

  test "adds <negatives> & more" do
    assert Sample.add(-1, -2) == -3
  end

  test "waits for a message" do
    send(self(), :ready)
    Process.send_after(self(), :late, 30)
    assert_receive :ready
    assert_receive :late, 1000
  end
end
`,
  )
  writeFileSync(path.join(root, '.gitignore'), '/app/_build/\n/.bbyu/\n')
  writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  unit:\n    runner: exunit\n    cwd: app\n    timeout: 240\n')
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'test@example.invalid')
  g('config', 'user.name', 'bbyu test')
  g('config', 'commit.gpgsign', 'false')
  g('add', '-A')
  g('commit', '-q', '-m', 'sample')
  return root
}

describe('ExUnit formatter shim', () => {
  it('writes three test cases with times and leaves the Mix project unchanged', async () => {
    const root = mixProject()
    const r = await bbyu(root, 'run', 'unit')
    expect(r.stdout).toMatch(/run #1 unit rep 1\/1: passed, 3 results/)
    expect(r.code).toBe(0)

    const s = new Store(root)
    const rows = s.db
      .prepare('SELECT t.file, t.name, r.status, r.seconds FROM results r JOIN tests t ON t.id = r.test_id ORDER BY t.name')
      .all() as { file: string; name: string; status: string; seconds: number }[]
    s.close()
    expect(rows.map((x) => [x.file, x.name, x.status])).toEqual([
      ['test/sample_test.exs', 'test adds', 'passed'],
      ['test/sample_test.exs', 'test adds <negatives> & more', 'passed'],
      ['test/sample_test.exs', 'test waits for a message', 'passed'],
    ])
    // ExUnit times in whole microseconds, so a trivial test can take 0; the waiting one cannot.
    for (const x of rows) expect(x.seconds).toBeGreaterThanOrEqual(0)
    expect(rows[2].seconds).toBeGreaterThanOrEqual(0.03)

    expect(execFileSync('git', ['status', '--porcelain', '--ignored=no'], { cwd: root, encoding: 'utf8' })).toBe('')
  })
})
