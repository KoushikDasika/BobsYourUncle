import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

/**
 * `bbyu check --base <ref>` as a pull request gate: the same answer in a fresh
 * clone, a linked worktree and a sandbox with a scratch home, where there is
 * no `.bbyu` store and so no stored baseline.
 */

const SLEEPY = (name: string) => `defmodule ${name}Test do\n  use ExUnit.Case, async: true\n\n  test "waits" do\n    Process.sleep(100)\n    assert Worker.done?()\n  end\nend\n`
const CLEAN = (name: string) => `defmodule ${name}Test do\n  use ExUnit.Case, async: true\n\n  test "adds" do\n    assert Calc.add(1, 2) == 3\n  end\nend\n`

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim()
}

function write(root: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  writeFileSync(path.join(root, file), text)
}

/** An origin with a backlog (two old sleeps on main) and a fresh clone of it, on a branch of its own. */
function freshClone(): string {
  const origin = path.join(tempDir('bbyu-gate-origin-'), 'origin')
  mkdirSync(origin)
  git(origin, 'init', '-q', '-b', 'main')
  write(origin, 'mix.exs', 'defmodule App.MixProject do\n  use Mix.Project\nend\n')
  write(origin, 'test/old_a_test.exs', SLEEPY('OldA'))
  write(origin, 'test/old_b_test.exs', SLEEPY('OldB'))
  write(origin, 'test/calc_test.exs', CLEAN('Calc'))
  git(origin, 'add', '-A')
  git(origin, 'commit', '-qm', 'a backlog')
  const clone = path.join(tempDir('bbyu-gate-clone-'), 'clone')
  git(path.dirname(clone), 'clone', '-q', origin, clone)
  git(clone, 'checkout', '-q', '-b', 'feature')
  return clone
}

const commit = (root: string, message: string) => {
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', message)
}

describe('bbyu check --base', () => {
  it('passes a fresh clone that changed nothing, whatever its backlog, and writes no store', async () => {
    const root = freshClone()
    // The backlog is real: the old gate line called it new.
    expect((await bbyu(root, 'lint')).stdout).toMatch(/2 problems \(2 errors/)
    const r = await bbyu(root, 'check', '--base', 'origin/main')
    expect(r.stdout).toMatch(/^bbyu check: ok \(nothing high or medium added since origin\/main \(merge base [0-9a-f]{7}\); 0 test files changed\)\n$/)
    expect(r.code).toBe(0)
    expect(existsSync(path.join(root, '.bbyu'))).toBe(false)
  })

  it('fails once the branch commits one bad test, naming it and none of the backlog', async () => {
    const root = freshClone()
    write(root, 'test/new_test.exs', SLEEPY('New'))
    write(root, 'test/fine_test.exs', CLEAN('Fine'))
    commit(root, 'a sleepy test')
    const r = await bbyu(root, 'check', '--base', 'origin/main')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('test/new_test.exs:5  high  sleep  ')
    expect(r.stdout).not.toContain('old_a_test')
    expect(r.stdout).toMatch(/bbyu check: 1 high or medium finding added since origin\/main \(merge base [0-9a-f]{7}\)\n$/)
    const json = JSON.parse((await bbyu(root, 'check', '--base', 'origin/main', '--json')).stdout) as { ok: boolean; tests: string[]; findings: { rule: string; file: string; was: number | null }[] }
    expect(json).toMatchObject({ ok: false, tests: ['test/fine_test.exs', 'test/new_test.exs'], findings: [{ rule: 'sleep', file: 'test/new_test.exs', was: null }] })
  })

  it('counts what is not committed yet, and a sleep added to a file that already had one', async () => {
    const root = freshClone()
    write(root, 'test/old_a_test.exs', SLEEPY('OldA').replace('    assert Worker.done?()\n', '    Process.sleep(200)\n    assert Worker.done?()\n'))
    const r = await bbyu(root, 'check', '--base', 'origin/main')
    expect(r.code).toBe(1)
    // The sleep main already had is not the branch's: only the one it added.
    expect(r.stdout.match(/  sleep  /g)).toHaveLength(1)
    expect(r.stdout).toContain('test/old_a_test.exs:6  high  sleep  ')
  })

  it('does not blame the branch for what main gained since it forked', async () => {
    const root = freshClone()
    const origin = git(root, 'config', '--get', 'remote.origin.url')
    write(origin, 'test/later_test.exs', SLEEPY('Later'))
    commit(origin, 'main moves on')
    git(root, 'fetch', '-q', 'origin')
    write(root, 'test/fine_test.exs', CLEAN('Fine'))
    commit(root, 'a clean test')
    expect((await bbyu(root, 'check', '--base', 'origin/main')).code).toBe(0)
  })

  it('lists a weakened test without failing, and fails on it with --weakened', async () => {
    const root = freshClone()
    write(root, 'test/calc_test.exs', CLEAN('Calc').replace('    assert Calc.add(1, 2) == 3\n', '    Calc.add(1, 2)\n'))
    commit(root, 'drops the assertion')
    const listed = await bbyu(root, 'check', '--base', 'origin/main')
    expect(listed.stdout).toContain('weakened (assert-removed)')
    // Dropping the assertion also leaves a test with none: a finding of its own, which blocks either way.
    const onlyWeak = listed.stdout.split('\n').filter((l) => /^\S+:\d+  /.test(l) && !l.includes('weakened'))
    expect(listed.code).toBe(onlyWeak.length ? 1 : 0)
    const hard = await bbyu(root, 'check', '--base', 'origin/main', '--weakened')
    expect(hard.code).toBe(1)
    expect(hard.stdout).toMatch(/1 weakened test added since origin\/main/)
    expect((await bbyu(root, 'check', '--weakened')).code).toBe(2)
  })

  it('exits 2, never 0, when it cannot compare: a ref that is not there, or history a shallow clone hides', async () => {
    const root = freshClone()
    const missing = await bbyu(root, 'check', '--base', 'origin/nope')
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('cannot compare with origin/nope: no commit origin/nope in this checkout')
    // A shallow clone of the branch alone: origin/main is there, the common ancestor is not.
    const origin = git(root, 'config', '--get', 'remote.origin.url')
    write(root, 'test/fine_test.exs', CLEAN('Fine'))
    commit(root, 'a clean test')
    git(root, 'push', '-q', 'origin', 'feature')
    write(origin, 'test/later_test.exs', SLEEPY('Later'))
    commit(origin, 'main moves on')
    const shallow = path.join(tempDir('bbyu-gate-shallow-'), 's')
    git(path.dirname(shallow), 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${origin}`, shallow)
    git(shallow, 'checkout', '-q', 'feature')
    const r = await bbyu(shallow, 'check', '--base', 'origin/main')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('share no history here: a shallow clone hides it')
  })
})

describe('bbyu check --new with no stored baseline', () => {
  it('compares with the default branch instead of calling the backlog new', async () => {
    const root = freshClone()
    const clean = await bbyu(root, 'check', '--new')
    expect(clean.code).toBe(0)
    expect(clean.stdout).toContain('bbyu check --new: no stored baseline here (it lives in .bbyu/, which git ignores): comparing with origin/main\n')
    write(root, 'test/new_test.exs', SLEEPY('New'))
    expect((await bbyu(root, 'check', '--new')).code).toBe(1)
  })

  it('keeps using a baseline once one is stored', async () => {
    const root = freshClone()
    await bbyu(root, 'finding', 'baseline')
    write(root, 'test/new_test.exs', SLEEPY('New'))
    const r = await bbyu(root, 'check', '--new')
    expect(r.code).toBe(1)
    expect(r.stdout).not.toContain('no stored baseline')
    expect(r.stdout).toContain('bbyu check: 1 new high or medium finding')
  })
})

describe('behind a sandbox', () => {
  it('gives the same answers in a linked worktree with a scratch home and no way to write its own directory', () => {
    const root = freshClone()
    const tree = path.join(tempDir('bbyu-gate-wt-'), 'run')
    git(root, 'worktree', 'add', '-q', '-b', 'run', tree, 'origin/main')
    const home = tempDir('bbyu-gate-home-')
    const run = (...argv: string[]) =>
      spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/bbyu.js'), ...argv], {
        cwd: tree,
        encoding: 'utf8',
        // A scratch home, no config of the user's, and no network to reach: bbyu asks for none.
        env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' },
      })
    const clean = run('check', '--base', 'origin/main')
    expect(clean.stderr).toBe('')
    expect(clean.status).toBe(0)
    write(tree, 'test/new_test.exs', SLEEPY('New'))
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A'], { cwd: tree })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'a sleepy test'], { cwd: tree })
    const bad = run('check', '--base', 'origin/main')
    expect(bad.status).toBe(1)
    expect(bad.stdout).toContain('test/new_test.exs:5  high  sleep  ')
    expect(existsSync(path.join(tree, '.bbyu'))).toBe(false)
  })
})
