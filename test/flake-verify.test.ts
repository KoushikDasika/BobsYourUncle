import { describe, expect, it } from 'vitest'
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bbyu } from './helpers/cli.js'
import { tempRepo } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { findingId } from '../src/core/findings.js'
import { runsToConfirm } from '../src/core/stats.js'
import { saveProbe } from '../src/probes/common.js'
import { Store } from '../src/store/db.js'

/** The toy with only these test files; every perturbation wrapper is a no-op. */
function toy(files: Record<string, string>, extra = ''): string {
  const root = toyProject()
  const dir = path.join(root, 'tests')
  for (const f of readdirSync(dir)) rmSync(path.join(dir, f))
  for (const [f, body] of Object.entries(files)) writeFileSync(path.join(dir, f), body)
  const wrappers = ['one-core', 'cpu-quota', 'stress', 'clock', 'hermetic', 'memory-cap', 'gpu-busy'].map((p) => `    ${p}: "{cmd}"\n`).join('')
  appendFileSync(path.join(root, 'bbyu.config.yaml'), `flake:\n  reps: 3\n${extra}  wrappers:\n${wrappers}probe: { seeds: 3 }\n`)
  return root
}

/** A stored hunt result, for a recorded rate the toy cannot produce on demand. */
function fakeHunt(root: string, test: string, file: string, tally: { k: number; n: number }, runs: number[] = []) {
  const id = findingId('flaky', `toy:${test}`)
  const s = new Store(root)
  saveProbe(s, 'flake', 'toy', {
    suite: 'toy',
    runs,
    results: [
      {
        test,
        file,
        finding: id,
        class: 'async-wait',
        provoked: false,
        perturbation: 'stress',
        condition: { perturbation: 'stress', label: 'the file under stress', scope: 'files' },
        tally,
        rate: tally.k / tally.n,
        interval: null,
        baseline: { k: 0, n: 3 },
        load: null,
        fix: 'wait for it',
        repro: 'x',
        observations: tally.n,
        floor: 0,
        evidence: { fail: null, pass: null },
      },
    ],
  })
  s.db
    .prepare("INSERT INTO findings (id, rule, kind, subject, file, line, value, severity, message, fix, status, confirmed, first_seen, last_seen) VALUES (?, 'flaky', 'measured', ?, ?, 1, ?, 'medium', 'async-wait', 'f', 'open', 1, 0, 0)")
    .run(id, `toy:${test}`, file, tally.k / tally.n)
  s.close()
  return id
}

const findingStatus = (root: string, id: string) => {
  const s = new Store(root)
  const row = s.db.prepare('SELECT status, message FROM findings WHERE id=?').get(id) as { status: string; message: string }
  s.close()
  return row
}

describe('bbyu flake verify', () => {
  it('confirms a deterministic flake fixed after two passes; before the fix it exits 1 and prints the rate', async () => {
    const root = toy({ 'a_self.tests': 'remembers 5 self:seen\nsteady 5\n' })
    expect((await bbyu(root, 'run', 'toy')).code).toBeLessThanOrEqual(1)
    const hunt = JSON.parse((await bbyu(root, 'flake', 'hunt', '--json', '--tests', 'tests/a_self.tests:remembers')).stdout)
    const id = hunt.results[0].finding as string
    expect(hunt.results[0]).toMatchObject({ class: 'self-pollution', tally: { k: 2, n: 2 } })

    const before = await bbyu(root, 'flake', 'verify', id)
    expect(before.code).toBe(1)
    expect(before.stdout).toContain('tests/a_self.tests › remembers: recorded 2/2 (100%) under')
    expect(before.stdout).toMatch(/not fixed: failed 2 of 2 runs now \(100%, 95% CI \d+%–100%\)/)
    expect(findingStatus(root, id).status).toBe('open')

    writeFileSync(path.join(root, 'tests/a_self.tests'), 'remembers 5\nsteady 5\n')
    const after = await bbyu(root, 'flake', 'verify', id)
    expect(after.code).toBe(0)
    expect(after.stdout).toContain(`confirmed fixed: passed 2 runs in a row (2 needed to rule out 100%); finding ${id} closed`)
    const s = new Store(root)
    const v = JSON.parse((s.db.prepare("SELECT record FROM probes WHERE kind='flake-verify' ORDER BY id DESC LIMIT 1").get() as { record: string }).record)
    s.close()
    expect(v).toMatchObject({ status: 'confirmed', confirmed: true, needed: 2, tally: { k: 0, n: 2 } })
    expect(v.runs).toHaveLength(2)
    const f = findingStatus(root, id)
    expect(f.status).toBe('fixed')
    expect(f.message).toContain(`verified fixed: passed 2 runs in a row under`)
    expect(f.message).toContain(`runs ${v.runs.join(', ')}`)
    // bbyu flakes does not reopen it from the hunt that came before the fix.
    await bbyu(root, 'flakes', '--suite', 'toy')
    expect(findingStatus(root, id).status).toBe('fixed')
  })

  it('runs 14 times for a recorded rate of 0.2, and answers "not confirmed: needs 14 runs" above flake.verify_max', async () => {
    expect(runsToConfirm(0.2)).toBe(14)
    const root = toy({ 'a.tests': 'steady 1\n' })
    const id = fakeHunt(root, 'tests/a.tests › steady', 'tests/a.tests', { k: 2, n: 10 })
    const r = await bbyu(root, 'flake', 'verify', id, '--json')
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'confirmed', needed: 14, cap: 60, tally: { k: 0, n: 14 } })

    const capped = toy({ 'a.tests': 'steady 1\n' }, '  verify_max: 10\n')
    const id2 = fakeHunt(capped, 'tests/a.tests › steady', 'tests/a.tests', { k: 2, n: 10 })
    const c = await bbyu(capped, 'flake', 'verify', id2)
    expect(c.code).toBe(1)
    expect(c.stdout).toContain('not confirmed: needs 14 runs to rule out 20%, above flake.verify_max 10')
    const s = new Store(capped)
    expect(s.db.prepare("SELECT COUNT(*) n FROM runs WHERE purpose='suite'").get()).toEqual({ n: 0 })
    s.close()
  })

  it('verifies a flake seen only in history by rerunning the whole suite, and closes it once fixed', async () => {
    const root = toy({ 'g.tests': 'flips 5 flaky:2\n' })
    for (let i = 0; i < 3; i++) await bbyu(root, 'run', 'toy')
    await bbyu(root, 'flakes', '--suite', 'toy')
    const id = findingId('flaky', 'toy:tests/g.tests › flips')
    expect(findingStatus(root, id).status).toBe('open')
    // Not fixed: it flips again on the rerun, and verify stops at the history's own count.
    const before = JSON.parse((await bbyu(root, 'flake', 'verify', id, '--json')).stdout)
    expect(before).toMatchObject({ status: 'failed', condition: 'the whole suite, normal conditions (a flake seen only in history)', recorded: { k: 1, n: 3 }, needed: runsToConfirm(1 / 3), tally: { n: 3 } })
    expect(before.since).toMatch(/^[0-9a-f]{40}$/)
    writeFileSync(path.join(root, 'tests', 'g.tests'), 'flips 5\n')
    const after = await bbyu(root, 'flake', 'verify', id)
    expect(after.code).toBe(0)
    expect(after.stdout).toContain('tests/g.tests › flips: recorded 1/3 (33%) under the whole suite, normal conditions (a flake seen only in history)')
    expect(after.stdout).toContain(`confirmed fixed: passed ${runsToConfirm(1 / 3)} runs in a row`)
    expect(findingStatus(root, id).status).toBe('fixed')
    expect((await bbyu(root, 'flake', 'verify', 'bbyu-00000')).stderr).toContain('no hunt result with a repro, and no flaky test in history, for bbyu-00000')
  })

  it('rules out the test’s rate in history when it is lower than the repro’s', async () => {
    const root = toy({ 'a.tests': 'wobbles 1 flaky:3\n' })
    for (let i = 0; i < 3; i++) await bbyu(root, 'run', 'toy')
    const id = fakeHunt(root, 'tests/a.tests › wobbles', 'tests/a.tests', { k: 2, n: 3 })
    const v = JSON.parse((await bbyu(root, 'flake', 'verify', id, '--json')).stdout)
    // The repro failed 2 of 3 (3 passes would do); history flipped 1 of 3, which needs 8.
    expect(runsToConfirm(2 / 3)).toBe(3)
    expect(v).toMatchObject({ recorded: { k: 2, n: 3 }, needed: 8 })
    expect(v.ruledOut).toBeCloseTo(1 / 3)
  })

  it('stops at the hunt’s own count after a failure, and prints the rate now', async () => {
    const root = toy({ 'a.tests': 'wobbles 1 flaky:2\n' })
    const id = fakeHunt(root, 'tests/a.tests › wobbles', 'tests/a.tests', { k: 2, n: 10 })
    const r = await bbyu(root, 'flake', 'verify', id, '--json')
    expect(r.code).toBe(1)
    const v = JSON.parse(r.stdout)
    expect(v.status).toBe('failed')
    expect(v.tally.n).toBe(10)
    expect(v.tally.k).toBe(5)
    expect(v.rate).toBe(0.5)
  })

  it('refuses a "fix" that raises a timeout or adds a retry, and names the weakened event', async () => {
    const spec = (body: string) =>
      `const { test, expect } = require('@playwright/test');\n\ntest('syncs', async ({ page }) => {\n${body}  await page.goto('/sync');\n  await expect(page.getByRole('status')).toHaveText('Synced');\n});\n`
    const root = tempRepo()
    mkdirSync(path.join(root, 'e2e'))
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  toy:\n    runner: playwright\n    tests: ["e2e/**/*.spec.js"]\n')
    writeFileSync(path.join(root, 'e2e/sync.spec.js'), spec(''))
    execFileSync('git', ['add', '-A'], { cwd: root })
    execFileSync('git', ['commit', '-qm', 'spec'], { cwd: root })
    const id = fakeHunt(root, 'e2e/sync.spec.js › syncs', 'e2e/sync.spec.js', { k: 3, n: 3 })

    writeFileSync(path.join(root, 'e2e/sync.spec.js'), spec('  test.setTimeout(120000);\n'))
    const timeout = await bbyu(root, 'flake', 'verify', id)
    expect(timeout.code).toBe(1)
    expect(timeout.stdout).toContain('refused: the change since')
    expect(timeout.stdout).toContain('timeout-raised e2e/sync.spec.js:4: Test `syncs` set `test.setTimeout` to 120000, above the default of 30000.')

    writeFileSync(path.join(root, 'e2e/sync.spec.js'), `test.describe.configure({ retries: 2 });\n${spec('')}`)
    const retry = await bbyu(root, 'flake', 'verify', id, '--json')
    expect(retry.code).toBe(1)
    const v = JSON.parse(retry.stdout)
    expect(v.status).toBe('weakened')
    expect(v.weakened.map((e: { kind: string; message: string }) => e.kind)).toContain('timeout-raised')
    expect(v.weakened.find((e: { message: string }) => /retries/.test(e.message)).message).toContain('A flaky test now passes on a later attempt.')
    expect(v.runs).toEqual([])

    writeFileSync(path.join(root, 'e2e/sync.spec.js'), spec('  await page.waitForTimeout(500);\n'))
    const sleep = JSON.parse((await bbyu(root, 'flake', 'verify', id, '--json')).stdout)
    expect(sleep.weakened.map((e: { kind: string }) => e.kind)).toEqual(['sleep-added'])

    writeFileSync(path.join(root, 'e2e/sync.spec.js'), spec('').replace("test('syncs'", "test.describe.serial('sync', () => {});\ntest('syncs'"))
    const serial = JSON.parse((await bbyu(root, 'flake', 'verify', id, '--json')).stdout)
    expect(serial.weakened.map((e: { kind: string }) => e.kind)).toEqual(['serial-made'])
    expect(findingStatus(root, id).status).toBe('open')
  })

  it('refuses an ExUnit module that loses async: true', async () => {
    const mod = (async: string) => `defmodule MyApp.SyncTest do\n  use ExUnit.Case${async}\n\n  test "syncs" do\n    assert Sync.run() == :ok\n  end\nend\n`
    const root = tempRepo()
    mkdirSync(path.join(root, 'test'))
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  toy:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n')
    writeFileSync(path.join(root, 'test/sync_test.exs'), mod(', async: true'))
    execFileSync('git', ['add', '-A'], { cwd: root })
    execFileSync('git', ['commit', '-qm', 'mod'], { cwd: root })
    const id = fakeHunt(root, 'test/sync_test.exs › test syncs', 'test/sync_test.exs', { k: 3, n: 3 })
    writeFileSync(path.join(root, 'test/sync_test.exs'), mod(''))
    const r = await bbyu(root, 'flake', 'verify', id)
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('serial-made test/sync_test.exs:2: The file no longer sets `async: true`, so its tests run one at a time.')
  })
})
