import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'
import { tempDir } from './helpers/tmp.js'
import { loadConfig, parseConfig } from '../src/core/config.js'
import { Store } from '../src/store/db.js'
import { huntFlakes, separates } from '../src/probes/flake.js'
import { conditionsFor, PERTURBATIONS, runOptions, toolOf, type Condition } from '../src/probes/perturb.js'
import { numberRepeats } from '../src/ingest/index.js'
import { doctor } from '../src/report/doctor.js'

/**
 * Every wrapper is injected: these tests never run taskset, systemd-run,
 * stress-ng, faketime or bwrap. `{cmd}` alone runs the suite unchanged. A
 * wrapper set to null is left out, so the perturbation runs on its hardware
 * profile, through the stand-in tools of test/fixtures/profile/bin.
 */
const NO_OP_WRAPPERS = { 'one-core': '{cmd}', 'cpu-quota': '{cmd}', stress: '{cmd}', clock: '{cmd}', hermetic: '{cmd}', 'memory-cap': '{cmd}', 'gpu-busy': '{cmd}' }
const STAND_INS = path.join(import.meta.dirname, 'fixtures', 'profile', 'bin')

/** The toy project with only these test files, and a hunt config. */
function toy(files: Record<string, string>, flake: { reps?: number; wrappers?: Record<string, string | null> } = {}, seeds = 3): string {
  const root = toyProject()
  const dir = path.join(root, 'tests')
  for (const f of readdirSync(dir)) rmSync(path.join(dir, f))
  for (const [f, body] of Object.entries(files)) writeFileSync(path.join(dir, f), body)
  const wrappers = Object.fromEntries(Object.entries({ ...NO_OP_WRAPPERS, ...flake.wrappers }).filter(([, v]) => v !== null))
  appendFileSync(path.join(root, 'bbyu.config.yaml'), `flake:\n  reps: ${flake.reps ?? 3}\n  wrappers:\n${Object.entries(wrappers).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}\n`).join('')}probe: { seeds: ${seeds} }\n`)
  return root
}

async function hunt(root: string, ...args: string[]) {
  const r = await bbyu(root, 'flake', 'hunt', '--json', ...args)
  expect(r.stderr).toBe('')
  expect(r.code).toBe(0)
  return JSON.parse(r.stdout)
}

/** Register the toy's tests in the store with one ordinary run. */
async function seen(root: string) {
  expect((await bbyu(root, 'run', 'toy')).code).toBeLessThanOrEqual(1)
}

describe('bbyu flake hunt', () => {
  it('classes a test that fails on its second run in one process as self-pollution', async () => {
    const root = toy({ 'a_self.tests': 'remembers 5 self:seen\nsteady 5\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/a_self.tests:remembers')
    expect(r.results).toHaveLength(1)
    const x = r.results[0]
    expect(x).toMatchObject({ test: 'tests/a_self.tests › remembers', class: 'self-pollution', perturbation: 'twice', provoked: true, baseline: { k: 0, n: 3 }, tally: { k: 2, n: 2 } })
    expect(x.repro).toContain('--repeat 2')
    expect(x.fix).toContain('Restore')
    // The repeat in one process is two attempts in the store, not one overwriting the other.
    const store = new Store(root)
    const attempts = store.db.prepare("SELECT r.attempt, r.status FROM results r JOIN tests t ON t.id = r.test_id WHERE r.run_id = ? AND t.name = 'remembers' ORDER BY r.attempt").all(r.runs[3]) as { attempt: number; status: string }[]
    const finding = store.db.prepare("SELECT severity, status, message FROM findings WHERE rule = 'flaky'").get() as { severity: string; status: string; message: string }
    store.close()
    expect(attempts).toEqual([
      { attempt: 1, status: 'passed' },
      { attempt: 2, status: 'failed' },
    ])
    // Never flipped in history: provoked, one severity lower, and kept open by bbyu flakes.
    expect(finding).toMatchObject({ severity: 'low', status: 'open' })
    expect(finding.message).toMatch(/^self-pollution \(provoked/)
    await bbyu(root, 'flakes')
    const after = new Store(root)
    expect(after.db.prepare("SELECT status, severity FROM findings WHERE rule = 'flaky'").get()).toEqual({ status: 'open', severity: 'low' })
    after.close()
    for (const side of ['fail', 'pass']) expect(existsSync(path.join(root, x.evidence[side], 'output.log'))).toBe(true)
  })

  it('classes a victim as order with its polluter named, and a brittle test with its state-setter', async () => {
    const root = toy(
      {
        'a_setter.tests': 'sets 5 pollute:ready\n',
        'b_victim.tests': 'victim 5 needs-clean:cache\n',
        'c_brittle.tests': 'brittle 5 needs:ready\n',
        'p_polluter.tests': 'pollutes 5 pollute:cache\n',
      },
      { reps: 2 },
    )
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/b_victim.tests', 'tests/c_brittle.tests')
    const by = Object.fromEntries(r.results.map((x: { test: string }) => [x.test, x]))
    expect(by['tests/b_victim.tests › victim']).toMatchObject({
      class: 'order',
      perturbation: 'shuffle',
      dependsOn: { file: 'tests/p_polluter.tests', test: 'tests/p_polluter.tests › pollutes', kind: 'victim', resources: [] },
      condition: { order: ['tests/p_polluter.tests', 'tests/b_victim.tests'] },
    })
    expect(by['tests/c_brittle.tests › brittle']).toMatchObject({ class: 'order', perturbation: 'alone', dependsOn: { file: 'tests/a_setter.tests', kind: 'brittle' } })
    const text = (await bbyu(root, 'flake', 'hunt', '--tests', 'tests/b_victim.tests')).stdout
    expect(text).toContain('polluter: tests/p_polluter.tests › pollutes; leaves no file behind (the shared state is in memory)')
  })

  it('skips a perturbation whose run gives no report, with the reason, and keeps what the others found', async () => {
    const root = toy({ 'a_self.tests': 'remembers 5 self:seen\nsteady 5\n' }, { wrappers: { hermetic: 'true {cmd}' } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/a_self.tests')
    const by = Object.fromEntries(r.results.map((x: { test: string }) => [x.test, x]))
    expect(by['tests/a_self.tests › remembers']).toMatchObject({ class: 'self-pollution' })
    expect(by['tests/a_self.tests › steady']).toMatchObject({ class: 'unknown' })
    expect(r.skipped).toContainEqual({ file: 'tests/a_self.tests', perturbation: 'hermetic', reason: expect.stringMatching(/^a hunt run under "no network, read-only disk" produced no report/) })
    expect(r.skipped.find((s: { perturbation: string }) => s.perturbation === 'hermetic').reason).not.toContain('erofs')
  })

  it('says in the skip reason when a hermetic run with no report hit a read-only file system', async () => {
    const root = toy({ 'f_stable.tests': 'steady 5\n' }, { reps: 1, wrappers: { hermetic: 'echo "{:error, :erofs}"; true {cmd}' } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/f_stable.tests')
    const reason = r.skipped.find((s: { perturbation: string }) => s.perturbation === 'hermetic').reason
    expect(reason).toMatch(/produced no report .*; the log shows a read-only file system error \(erofs\): the sandbox stopped the run, not the test/)
  })

  it('classes a test that fails only under the one-core wrapper as async-wait', async () => {
    const root = toy({ 'c_wait.tests': 'waits 5 cpus\n' }, { wrappers: { 'one-core': 'TOY_CPUS=1 {cmd}' } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/c_wait.tests:waits')
    expect(r.results[0]).toMatchObject({ class: 'async-wait', perturbation: 'one-core', baseline: { k: 0 } })
    expect(r.results[0].repro).toContain("TOY_CPUS=1 /bin/sh -c 'node run-tests.mjs")
    expect(r.notTried.map((n: { perturbation: string }) => n.perturbation)).toContain('seed')
  })

  it('finds the CPU quota at which a test starts to fail', async () => {
    const root = toy({ 'c_quota.tests': 'drains 5 quota-at-most:60\n' }, { reps: 2, wrappers: { 'cpu-quota': 'TOY_QUOTA={quota} {cmd}' } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/c_quota.tests:drains')
    // From 25% (fails) towards 100%: 63 passes, 44, 54 and 59 fail; the search stops within 5 points.
    expect(r.results[0]).toMatchObject({ class: 'async-wait', perturbation: 'cpu-quota', quota: 59, condition: { label: 'CPUQuota=59%' } })
    expect(r.results[0].repro).toContain('TOY_QUOTA=59 /bin/sh -c')
    expect((await bbyu(root, 'flake', 'hunt', '--tests', 'tests/c_quota.tests:drains')).stdout).toContain('fails at CPUQuota=59% and below')
  })

  it('classes a test that fails only under the memory cap as memory-pressure, and one that fails only with the GPU busy as gpu-contention', async () => {
    const root = toy({ 'h_mem.tests': 'loads 5 mem\n', 'h_gpu.tests': 'draws 5 gpu\n' }, { reps: 2, wrappers: { 'memory-cap': 'TOY_MEM=1G {cmd}', 'gpu-busy': 'TOY_GPU=1 {cmd}' } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/h_mem.tests', 'tests/h_gpu.tests')
    const by = new Map(r.results.map((x: { test: string }) => [x.test, x]))
    expect(by.get('tests/h_mem.tests › loads')).toMatchObject({ class: 'memory-pressure', perturbation: 'memory-cap', condition: { label: 'MemoryMax=1G, no swap' }, fix: 'Free what the test allocates and keep its data small' })
    expect(by.get('tests/h_gpu.tests › draws')).toMatchObject({ class: 'gpu-contention', perturbation: 'gpu-busy', condition: { label: 'GPU busy alongside' }, fix: 'Assert on state and count game ticks, not frames, pixels or wall time' })
  })

  it('classes a test that fails only in one zone as time, with the zone in the repro', async () => {
    const root = toy({ 'd_time.tests': 'due 5 tz-west\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/d_time.tests:due')
    expect(r.results[0]).toMatchObject({ class: 'time', perturbation: 'tz', condition: { label: 'TZ=Etc/GMT+12', env: { TZ: 'Etc/GMT+12' } } })
    expect(r.results[0].repro).toMatch(/^cd \. && .*TZ=Etc\/GMT\+12 node run-tests\.mjs/)
  })

  it('classes a test that fails for one seed as random, and its repro fails on every run with that seed', async () => {
    const root = toy({ 'e_seed.tests': 'picks 5 seed-fails:2\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/e_seed.tests:picks')
    const x = r.results[0]
    expect(x).toMatchObject({ class: 'random', perturbation: 'seed', condition: { seed: 2, label: 'seed 2' } })
    const repro = await bbyu(root, 'flake', 'repro', x.finding, '--reps', '3', '--json')
    expect(repro.code).toBe(0)
    expect(JSON.parse(repro.stdout)).toMatchObject({ tally: { k: 3, n: 3 }, rate: 1 })
    const text = (await bbyu(root, 'flake', 'repro', x.finding, '--reps', '1')).stdout
    expect(text).toContain('failed 1 of 1 runs')
    expect(text).toContain('--seed 2')
  })

  it('reports no flake for a stable test, with its detection floor, and skips a perturbation whose tool is missing', async () => {
    const root = toy({ 'f_stable.tests': 'steady 5\n' }, { reps: 2, wrappers: { clock: "faketime-not-installed '{time}' {cmd}" } })
    await seen(root)
    const r = await bbyu(root, 'flake', 'hunt', '--tests', 'tests/f_stable.tests')
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/tests\/f_stable\.tests › steady: unknown, no flake reproduced; over \d+ runs a fail rate above [\d.]+% would have shown with 95% probability/)
    expect(r.stdout).toContain('skipped: faketime-not-installed is not installed: clock')
    const j = await hunt(root, '--tests', 'tests/f_stable.tests')
    expect(j.skipped).toContainEqual({ file: 'tests/f_stable.tests', perturbation: 'clock', reason: 'faketime-not-installed is not installed', tool: 'faketime-not-installed' })
    expect(j.results[0].floor).toBeLessThan(0.3)
  })

  it('stops at the budget and lists the perturbations it did not try', async () => {
    const root = toy({ 'f_stable.tests': 'steady 5\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/f_stable.tests', '--budget', '0.5')
    const walls = r.runs.length
    expect(walls).toBeGreaterThan(0)
    expect(r.notTried.length).toBeGreaterThan(0)
    expect(r.notTried.every((n: { reason: string }) => n.reason.startsWith('budget spent'))).toBe(true)
    expect(r.notTried.map((n: { perturbation: string }) => n.perturbation)).toContain('hermetic')
    // It stops before a run that would pass the budget: at most one run's length over, never more.
    expect(r.spent).toBeLessThan(0.5 + r.spent / walls + 0.5)
    expect((await bbyu(root, 'flake', 'hunt', '--tests', 'tests/f_stable.tests', '--budget', '0.5')).stdout).toMatch(/not tried \(budget spent[^)]*\): .*hermetic/)
  })

  it('holds back perturbations that add no load of their own while the host is busy, and records the load', async () => {
    const root = toy({ 'f_stable.tests': 'steady 5\n' }, { reps: 1 })
    await seen(root)
    const { config } = loadConfig(root)
    const store = new Store(root)
    const r = await huntFlakes(root, store, config, 'toy', { tests: ['tests/f_stable.tests'] }, { load: () => 5000 })
    store.close()
    expect(r.load).toEqual({ start: 5000, max: 1000 })
    const held = r.skipped.filter((s) => s.reason.startsWith('host load 5000.0 is above ab.max_load 1000')).map((s) => s.perturbation)
    expect(held).toContain('twice')
    expect(held).not.toContain('stress')
  })

  it('takes open flaky findings as targets by default, and changed test files with --changed', async () => {
    const root = toy({ 'a_self.tests': 'remembers 5 self:seen\n', 'g_flip.tests': 'flips 5 flaky:2\n' }, { reps: 1 })
    for (let i = 0; i < 3; i++) await bbyu(root, 'run', 'toy')
    await bbyu(root, 'flakes')
    const r = await hunt(root)
    expect(r.results.map((x: { test: string }) => x.test)).toEqual(['tests/g_flip.tests › flips'])
    writeFileSync(path.join(root, 'tests', 'h_new.tests'), 'fresh 5\n')
    const c = await hunt(root, '--changed', '--budget', '0.3')
    expect(c.results.map((x: { test: string }) => x.test)).toContain('tests/h_new.tests')
  })

  it('refuses a test it has never seen by name, and bad arguments', async () => {
    const root = toy({ 'f_stable.tests': 'steady 5\n' })
    await seen(root)
    expect((await bbyu(root, 'flake', 'hunt', '--tests', 'tests/f_stable.tests:nope')).code).toBe(1)
    expect((await bbyu(root, 'flake', 'hunt', '--tests')).code).toBe(2)
    expect((await bbyu(root, 'flake', 'hunt', '--budget', '0')).code).toBe(2)
    expect((await bbyu(root, 'flake', 'nothing')).code).toBe(2)
    expect((await bbyu(root, 'flake', 'repro', 'bbyu-00000')).code).toBe(1)
  })
})

/** Per test label, the runs of a hunt that failed it and that reported it. */
function tallyIn(root: string, runs: number[], test: string): { k: number; n: number } {
  const s = new Store(root)
  const rows = s.db.prepare("SELECT r.run_id, r.status FROM results r JOIN tests t ON t.id = r.test_id WHERE t.file || ' › ' || t.name = ?").all(test) as { run_id: number; status: string }[]
  s.close()
  const mine = rows.filter((r) => runs.includes(Number(r.run_id)))
  return { k: new Set(mine.filter((r) => r.status === 'failed').map((r) => r.run_id)).size, n: new Set(mine.map((r) => r.run_id)).size }
}

describe('bbyu flake hunt keeps what every run saw', () => {
  it('does not class a test that fails in the whole suite in any order as order, and keeps a repro for it', async () => {
    const root = toy({ 'a_other.tests': 'steady 5\n', 'b_crowd.tests': 'c 5 crowd\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/b_crowd.tests:c')
    const x = r.results[0]
    // It fails with a_other before it and with a_other after it: company, not order.
    expect(x).toMatchObject({ class: 'unknown', perturbation: 'alone', tally: { k: 2, n: 2 }, baseline: { k: 0, n: 3 } })
    expect(x.dependsOn).toBeUndefined()
    expect(x.fix).toBeNull()
    expect(x.note).toBe('fails in the whole suite (2/2) against 0/3 alone; it also failed with tests/a_other.tests run after it: CPU or concurrency inside the suite, not order')
    const text = (await bbyu(root, 'flake', 'hunt', '--tests', 'tests/b_crowd.tests:c')).stdout
    expect(text).toContain('tests/b_crowd.tests › c: unknown, fails in the whole suite')
    expect(text).toContain(`repro: bbyu flake repro ${x.finding}`)
    const repro = JSON.parse((await bbyu(root, 'flake', 'repro', x.finding, '--reps', '2', '--json')).stdout)
    expect(repro.tally).toEqual({ k: 2, n: 2 })
    // No classed hunt: no finding from the hunt itself.
    const s = new Store(root)
    expect(s.db.prepare("SELECT COUNT(*) n FROM findings WHERE rule = 'flaky'").get()).toEqual({ n: 0 })
    s.close()
  })

  it('compares a shuffled order with the whole suite in its usual order, not with the file alone', async () => {
    // Run 1 registers the tests; the hunt's baseline is runs 2-4, twice 5-7, the
    // whole suite 8-10 and the first shuffle 11-13. It fails once in the usual
    // order and twice shuffled: as often in either order, so not order.
    const root = toy({ 'a_other.tests': 'steady 5\n', 'b_crowd.tests': 'c 5 crowd-runs:8,11,12\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/b_crowd.tests:c')
    const x = r.results[0]
    expect(x).toMatchObject({ class: 'unknown', perturbation: null, observed: { k: 3 } })
    expect(x.observations).toBe(x.observed.n)
    expect(x.observed.n).toBe(r.runs.length)
  })

  it('counts every run of the hunt for every target, lists failures of tests it was not hunting, and shares whole-suite runs', async () => {
    const root = toy({ 'a_one.tests': 't 5 crowd\n', 'b_two.tests': 'u 5 crowd\n', 'c_noise.tests': 'n 5 crowd\n' })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/a_one.tests:t', 'tests/b_two.tests:u')
    for (const x of r.results) {
      // Every run reporting it counts, whichever file was being hunted.
      expect(x.observed).toEqual(tallyIn(root, r.runs, x.test))
      expect(x.observations).toBe(x.observed.n)
    }
    // b's file was hunted second: the two whole-suite runs a's hunt made served it too, and were not run again.
    const s = new Store(root)
    const whole = s.db.prepare("SELECT COUNT(*) n FROM runs WHERE purpose = 'hunt' AND id IN (" + r.runs.join(',') + ") AND id NOT IN (SELECT run_id FROM results r JOIN tests t ON t.id = r.test_id GROUP BY run_id HAVING COUNT(DISTINCT t.file) = 1)").get() as { n: number }
    s.close()
    expect(whole.n).toBe(2)
    expect(r.alsoFailed).toEqual([{ test: 'tests/c_noise.tests › n', file: 'tests/c_noise.tests', tally: { k: 2, n: 2 }, runs: expect.any(Array), message: 'timed out waiting for the worker (the suite was busy)' }])
    const text = (await bbyu(root, 'flake', 'hunt', '--tests', 'tests/a_one.tests:t', 'tests/b_two.tests:u')).stdout
    expect(text).toMatch(/also failed \(not a target\): tests\/c_noise\.tests › n: 2 of 2 runs \(runs #\d+, #\d+\): timed out waiting for the worker/)
  })

  it('keeps its unperturbed runs as history, so bbyu flakes sees a flip in them, and not its perturbed ones', async () => {
    const root = toy({ 'a_other.tests': 'steady 5\n', 'b_crowd.tests': 'c 5 crowd\n', 'd_self.tests': 'remembers 5 self:seen\n' })
    await seen(root)
    await hunt(root, '--tests', 'tests/b_crowd.tests:c', 'tests/d_self.tests:remembers')
    const flakes = JSON.parse((await bbyu(root, 'flakes', '--suite', 'toy', '--json')).stdout)
    const names = flakes.flaky.map((f: { test: string }) => f.test)
    // b fails in the whole suite and passes alone, both unperturbed: a flip.
    expect(names).toContain('tests/b_crowd.tests › c')
    // d fails only when run twice in one process, a probe: not history.
    expect(names).not.toContain('tests/d_self.tests › remembers')
  })

  it('says a target was not run when the budget ran out before any run reached it', async () => {
    const root = toy({ 'a_one.tests': 'steady 5\n', 'z_last.tests': 'late 5\n' })
    await seen(root)
    const text = (await bbyu(root, 'flake', 'hunt', '--tests', 'tests/a_one.tests', 'tests/z_last.tests', '--budget', '0.2')).stdout
    expect(text).toContain('tests/z_last.tests › late: not run: the budget was spent before any run reached it')
  })
})

describe('perturbations', () => {
  const { config } = loadConfig(path.join(import.meta.dirname, 'fixtures', 'toy'))
  const sc = config.suites.toy!

  it('skip with the tool named when the tool is missing, without running anything', () => {
    const none = () => null
    const missing = ['quota-vs-cores', 'one-core', 'cpu-quota', 'stress', 'clock', 'hermetic', 'memory-cap', 'gpu-busy'].map((p) => conditionsFor(p as (typeof PERTURBATIONS)[number], { suite: sc, config, allFiles: ['a', 'b'], which: none }))
    expect(missing.map((m) => ('tool' in m ? m.tool : m))).toEqual(['systemd-run', 'taskset', 'systemd-run', 'stress-ng', 'faketime', 'bwrap', 'systemd-run', 'stress-ng'])
    // A controller the user's systemd was not delegated makes a perturbation unavailable, with the reason.
    const noMemory = conditionsFor('memory-cap', { suite: sc, config, allFiles: [], which: () => '/usr/bin/x', machine: { cores: 20, controllers: new Set(['cpu']), which: () => '/usr/bin/x', ioDevice: () => null } })
    expect(noMemory).toEqual({ perturbation: 'memory-cap', reason: "the memory controller is not delegated to the user's systemd (delegated: cpu)" })
    expect(toolOf('TOY_CPUS=1 {cmd}')).toBeNull()
    expect(toolOf('A=1 B=2 nice -n 19 {cmd}')).toBe('nice')
  })

  it('are listed by doctor as available or skipped with the missing tool, without failing it', async () => {
    const root = toyProject()
    const checks = doctor(root, () => null).filter((c) => c.name.includes('perturb'))
    expect(checks.map((c) => c.name.trim())).toEqual(PERTURBATIONS.map((p) => `perturb ${p}`))
    expect(checks.every((c) => c.ok)).toBe(true)
    expect(checks.find((c) => c.name.includes('stress'))!.detail).toBe('skipped: stress-ng is not installed')
    expect(checks.find((c) => c.name.includes('tz'))!.detail).toBe('available (TZ=Pacific/Kiritimati; TZ=Etc/GMT+12)')
    expect(checks.find((c) => c.name.includes('twice'))!.detail).toBe('available (twice in one process (run_repeat))')
    expect((await bbyu(root, 'doctor')).code).toBe(0)
  })

  it('use the runner’s own flags for ExUnit and Playwright', () => {
    // The toy's own run_seed and run_repeat are left out: these runners need none.
    const { run_seed: _seed, run_repeat: _repeat, ...plain } = sc
    const labels = (runner: 'exunit' | 'playwright') =>
      PERTURBATIONS.map((p) => conditionsFor(p, { suite: { ...plain, runner }, config, allFiles: ['a', 'b'], which: () => '/bin/true' })).map((c) => (Array.isArray(c) ? c.map((x) => x.append ?? x.seed ?? x.label).join('|') : `skip: ${c.reason}`))
    const ex = labels('exunit')
    expect(ex[0]).toBe('--repeat-until-failure 2')
    expect(ex[8]).toBe('--max-cases 1')
    expect(ex[11]).toBe('1|2|3')
    const pw = labels('playwright')
    expect(pw[0]).toBe('--repeat-each 2 --workers 1')
    expect(pw[7]).toBe('--repeat-each 4 --workers 4')
    expect(pw[11]).toMatch(/^skip: the suite has no run_seed/)
  })

  it('compose appended flags, a wrapper and the sandbox into one command', () => {
    const c: Condition = { perturbation: 'one-core', label: 'x', scope: 'files', append: '--max-cases 1', wrapper: 'taskset -c 0 {cmd}' }
    const o = runOptions(c, { root: '/r', config, files: ['t.exs'] })
    expect(o.files).toEqual(['t.exs'])
    expect(o.wrap!('mix test', { cwd: '/r', reportDir: '/r/rep' })).toBe("taskset -c 0 /bin/sh -c 'mix test --max-cases 1'")
    const sandboxed = runOptions({ perturbation: 'hermetic', label: 'x', scope: 'files', sandbox: true }, { root: '/r', config, files: [] })
    expect(sandboxed.wrap!('true', { cwd: '/r', reportDir: path.join(tempDir(), 'rep') })).toMatch(/^bwrap --unshare-net .* --chdir \/r -- \/bin\/sh -c true$/)
    expect(sandboxed.env).toEqual({ TMPDIR: '/tmp' })
  })

  it('read the flake section and the repeat, copies and seed templates, and reject bad ones', () => {
    const c = parseConfig('suites:\n  s:\n    runner: command\n    run: x\n    run_copies: "x --copies {n}"\nflake: { reps: 5, budget: 60, copies: 3, cpu_quota: 40, memory_cap: 512M, gpu_stress: "glmark2 --run-forever", gpu_busy_min: 70, sweep_stop: 0.3, oversub_min: 40, oversub_cpus: 4, wrappers: { stress: "nice {cmd}" } }\n')
    expect(c.flake).toEqual({ cluster_distance: 0.5, reps: 5, budget: 60, copies: 3, cpu_quota: 40, wrappers: { stress: 'nice {cmd}' }, verify_max: 60, quarantine_max: 5, hook_budget_s: 60, memory_cap: '512M', gpu_stress: 'glmark2 --run-forever', gpu_busy_min: 70, sweep_stop: 0.3, oversub_min: 40, oversub_cpus: 4 })
    expect(() => parseConfig('flake: { memory_cap: lots }\n')).toThrow(/flake.memory_cap/)
    expect(() => parseConfig('flake: { sweep_stop: 2 }\n')).toThrow(/flake.sweep_stop/)
    expect(c.suites.s!.run_copies).toBe('x --copies {n}')
    expect(() => parseConfig('flake: { wrappers: { stress: "nice" } }\n')).toThrow(/flake.wrappers.stress: must contain \{cmd\}/)
    expect(() => parseConfig('flake: { cpu_quota: 0 }\n')).toThrow(/flake.cpu_quota/)
    expect(() => parseConfig('flake: { copies: 1 }\n')).toThrow(/flake.copies/)
    expect(() => parseConfig('flake: { budget: 0 }\n')).toThrow(/flake.budget/)
    expect(() => parseConfig('suites:\n  s:\n    runner: command\n    run_seed: "x"\n')).toThrow(/run_seed: must contain \{seed\}/)
    expect(toolOf('{cmd}')).toBeNull()
  })

  it('separate only when the fail rate sits clear of the baseline', () => {
    expect(separates('provokes', { k: 2, n: 2 }, { k: 0, n: 3 })).toBe('fails')
    expect(separates('provokes', { k: 1, n: 3 }, { k: 0, n: 3 })).toBeNull()
    expect(separates('provokes', { k: 3, n: 10 }, { k: 2, n: 10 })).toBeNull()
    expect(separates('provokes', { k: 20, n: 20 }, { k: 1, n: 20 })).toBe('fails')
    expect(separates('cures', { k: 0, n: 2 }, { k: 3, n: 3 })).toBe('passes')
    expect(separates('either', { k: 0, n: 2 }, { k: 3, n: 3 })).toBe('passes')
    expect(separates('cures', { k: 2, n: 2 }, { k: 0, n: 3 })).toBeNull()
  })

  it('number a test that appears again in one report on from its earlier attempts', () => {
    const r = (attempt: number, status: 'passed' | 'failed') => ({ suite: 's', file: 'f', case: 'c', status, seconds: 0, attempt })
    expect(numberRepeats([r(1, 'failed'), r(2, 'passed'), r(1, 'passed'), r(1, 'failed')]).map((x) => x.attempt)).toEqual([1, 2, 3, 4])
  })
})

describe('the hardware perturbations on profiles', () => {
  const saved = process.env.PATH
  beforeEach(() => {
    process.env.PATH = `${STAND_INS}${path.delimiter}${saved}`
  })
  afterEach(() => {
    process.env.PATH = saved
  })

  it('one-core gives the result its wrapper gave', async () => {
    const root = toy({ 'c_wait.tests': 'waits 5 cpus\n' }, { wrappers: { 'one-core': null } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/c_wait.tests:waits')
    expect(r.results[0]).toMatchObject({ class: 'async-wait', perturbation: 'one-core', baseline: { k: 0 }, condition: { label: 'one core (taskset -c 0)', profile: { name: 'one-core', wrapper: 'taskset -c 0 {cmd}' } } })
    expect(r.results[0].repro).toContain("taskset -c 0 /bin/sh -c 'node run-tests.mjs")
  })

  it('cpu-quota finds the same quota its wrapper found', async () => {
    const root = toy({ 'c_quota.tests': 'drains 5 quota-at-most:60\n' }, { reps: 2, wrappers: { 'cpu-quota': null } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/c_quota.tests:drains')
    expect(r.results[0]).toMatchObject({ class: 'async-wait', perturbation: 'cpu-quota', quota: 59, condition: { label: 'CPUQuota=59%', profile: { spec: { cpu_quota: 59 } } } })
    expect(r.results[0].repro).toContain('systemd-run --user --scope --quiet -p CPUQuota=59% -- /bin/sh -c')
  })

  it('stress runs its stressor beside the suite and stops it after each run', async () => {
    const root = toy({ 'f_stable.tests': 'steady 5\n' }, { reps: 2, wrappers: { stress: null } })
    await seen(root)
    const { config } = loadConfig(root)
    const store = new Store(root)
    const r = await huntFlakes(root, store, config, 'toy', { tests: ['tests/f_stable.tests'], only: ['stress'] })
    store.close()
    expect(r.results[0]!.class).toBe('unknown')
    expect(readFileSync(path.join(root, 'stress.log'), 'utf8')).toBe('stress-ng stand-in --cpu 0 --quiet\n'.repeat(2))
  })

  it('memory-cap applies the cap on its profile', async () => {
    const root = toy({ 'h_mem.tests': 'loads 5 mem\n' }, { reps: 2, wrappers: { 'memory-cap': null } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/h_mem.tests')
    expect(r.results[0]).toMatchObject({ class: 'memory-pressure', perturbation: 'memory-cap', condition: { label: 'MemoryMax=1G, no swap' } })
    expect(r.results[0].repro).toContain('systemd-run --user --scope --quiet -p MemoryMax=1G -p MemorySwapMax=0 -- /bin/sh -c')
  })

  it('gpu-busy discards a run whose GPU the sampler never saw busy, and classes nothing from it', async () => {
    const root = toy({ 'h_gpu.tests': 'draws 5 gpu\n' }, { reps: 2, wrappers: { 'gpu-busy': null } })
    await seen(root)
    const r = await hunt(root, '--tests', 'tests/h_gpu.tests')
    expect(r.results[0].class).toBe('unknown')
    const skip = r.skipped.find((s: { perturbation: string }) => s.perturbation === 'gpu-busy')
    expect(skip.reason).toMatch(/^a hunt run under "GPU busy alongside" was discarded: condition not reached: the sampler measured no foreign GPU utilisation/)
  })
})
