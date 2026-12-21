import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'
import { loadConfig, parseConfig, type BbyuConfig } from '../src/core/config.js'
import { findingId } from '../src/core/findings.js'
import { analyzeFlakes, formatFlakes, headroomChange } from '../src/engine/flakes.js'
import { holdSuite } from '../src/runners/hold.js'
import type { Machine } from '../src/runners/profile.js'
import { formatSweep, sweepHardware, sweepLevels, type SweepLevel, type SweepRunner } from '../src/probes/sweep.js'
import { Store } from '../src/store/db.js'

const STAND_INS = path.join(import.meta.dirname, 'fixtures', 'profile', 'bin')

/** 20 cores, every tool and every controller. */
const MACHINE: Machine = { cores: 20, controllers: new Set(['cpu', 'memory', 'io', 'pids']), which: (t) => `/usr/bin/${t}`, ioDevice: () => '/dev/nvme0n1' }

/**
 * A runner that never runs anything: each test fails at the levels listed for
 * it, and passes at every other.
 */
function injected(failsAt: Record<string, string[]>, opts: { unreached?: string[] } = {}): { run: SweepRunner; calls: string[] } {
  const calls: string[] = []
  let id = 0
  const run: SweepRunner = async (level: SweepLevel, rep: number) => {
    calls.push(`${level.name}#${rep}`)
    if (opts.unreached?.includes(level.name)) return { runId: ++id, unreached: 'foreign GPU utilisation averaged 3%, below flake.gpu_busy_min 50%', results: [] }
    return { runId: ++id, results: Object.entries(failsAt).map(([test, at]) => ({ test, file: test.split(' › ')[0]!, failed: at.includes(level.name) })) }
  }
  return { run, calls }
}

const T = (name: string) => `tests/a.tests › ${name}`
/** Tests that pass everywhere, so one failure stays under the stop share (20%). */
const steady = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [T(`steady${i + 1}`), []]))

function project(yaml: string): { root: string; config: BbyuConfig } {
  const root = toyProject()
  appendFileSync(path.join(root, 'bbyu.config.yaml'), yaml)
  return { root, config: loadConfig(root).config }
}

const PROFILES = 'profiles:\n  mem: { memory: 512M }\n  gpu-busy: { gpu: busy }\n'

describe('bbyu probe hardware', () => {
  it('orders the levels from most hardware to least, full hardware first', () => {
    const { config } = project(PROFILES)
    const { levels, skipped } = sweepLevels(config, MACHINE)
    expect(levels.map((l) => l.name)).toEqual(['full', 'gpu-busy', 'mem', 'half', 'quarter', '2c', '1c'])
    expect(skipped).toEqual([])
    const bare = sweepLevels(config, { ...MACHINE, which: (t) => (t === 'taskset' ? '/usr/bin/taskset' : null) })
    expect(bare.levels.map((l) => l.name)).toEqual(['full', 'half', 'quarter', '2c', '1c'])
    expect(bare.skipped.map((s) => [s.level, s.status, s.reason])).toEqual([
      ['mem', 'skipped', 'MemoryMax=512M: systemd-run is not installed'],
      ['gpu-busy', 'skipped', 'busy GPU: no GPU stressor: stress-ng is not installed and flake.gpu_stress is not set'],
    ])
    expect(() => sweepLevels(config, MACHINE, ['2c', 'tiny'])).toThrow(/no profile tiny/)
  })

  it('finds a test that fails only under 1c, with its fail rate per profile and the weakest profile it survived', async () => {
    const { root, config } = project('')
    const store = new Store(root)
    const { run, calls } = injected({ ...steady(4), [T('waits')]: ['1c'] })
    const r = await sweepHardware(root, store, config, 'toy', {}, { runner: run, machine: MACHINE, load: () => 0 })
    store.close()
    expect(calls).toEqual(['full#1', 'full#2', 'half#1', 'half#2', 'quarter#1', 'quarter#2', '2c#1', '2c#2', '1c#1', '1c#2'])
    expect(r.steady).toBe(4)
    expect(r.tests).toHaveLength(1)
    const w = r.tests[0]!
    expect(w).toMatchObject({ test: T('waits'), class: 'async-wait', kind: 'provoked', rises: true, survived: '2c', firstFail: '1c' })
    expect(w.rates.map((q) => [q.level, q.k, q.n])).toEqual([
      ['full', 0, 2],
      ['half', 0, 2],
      ['quarter', 0, 2],
      ['2c', 0, 2],
      ['1c', 2, 2],
    ])
    expect(w.rates[4]!.low).toBeCloseTo(0.342, 3)
    const text = formatSweep(r)
    expect(text).toContain('ci_profile not set (every failure is provoked')
    expect(text).toContain('  1c (cores 0 (taskset)): 1 of 5 tests failed')
    expect(text).toContain(`  ${T('waits')}: async-wait, provoked (below ci_profile; headroom, info only)`)
    expect(text).toContain('    full 0/2 (0%, CI 0%–66%) · half 0/2 (0%, CI 0%–66%) · quarter 0/2 (0%, CI 0%–66%) · 2c 0/2 (0%, CI 0%–66%) · 1c 2/2 (100%, CI 34%–100%)')
    expect(text).toContain('    rises as hardware falls; survived 2c; first failed at 1c')
    expect(text).toContain('  headroom: 2c\n')
  })

  it('makes a failure at or above ci_profile a flaky finding with the profile as its repro; below it, provoked at info level', async () => {
    const { root, config } = project('ci_profile: 2c\n')
    const store = new Store(root)
    const { run } = injected({ ...steady(8), [T('at-ci')]: ['2c', '1c'], [T('below-ci')]: ['1c'] })
    const r = await sweepHardware(root, store, config, 'toy', { profiles: ['2c', '1c'] }, { runner: run, machine: MACHINE, load: () => 0 })
    const at = r.tests.find((x) => x.test === T('at-ci'))!
    const below = r.tests.find((x) => x.test === T('below-ci'))!
    expect(at).toMatchObject({ class: 'async-wait', kind: 'flaky', at: '2c', finding: findingId('flaky', `toy:${T('at-ci')}`) })
    expect(at.repro).toMatch(/^cd \. && taskset -c 0-1 \/bin\/sh -c 'node run-tests\.mjs --out /)
    expect(below).toMatchObject({ class: 'async-wait', kind: 'provoked' })
    expect(below.finding).toBeUndefined()
    const findings = store.db.prepare("SELECT subject, severity, message FROM findings WHERE rule='flaky' AND status='open'").all() as { subject: string; severity: string; message: string }[]
    expect(findings).toEqual([{ subject: `toy:${T('at-ci')}`, severity: 'medium', message: `async-wait: fails 2/2 under profile 2c (cores 0-1 (taskset)), at or above ci_profile 2c, against 0/2 on full hardware; bbyu flake repro ${at.finding}` }])
    // bbyu flakes keeps the sweep's finding open: it was measured on CI-like hardware, not seen as a flip.
    store.recordRun({ suite: 'toy', startedAt: 1, status: 'passed', treeHash: 't', wallSeconds: 1 }, [{ suite: 'toy', file: 'tests/a.tests', case: 'steady1', status: 'passed', seconds: 1, attempt: 1 }])
    store.close()
    expect((await bbyu(root, 'flakes', '--suite', 'toy')).code).toBe(0)
    const again = new Store(root)
    expect((again.db.prepare("SELECT status FROM findings WHERE rule='flaky'").get() as { status: string }).status).toBe('open')
    again.close()
    expect(formatSweep(r)).toContain(`    repro: bbyu flake repro ${at.finding}\n`)
  })

  it('classes a failure only under the memory cap as memory-pressure, and only under a busy GPU as gpu-contention', async () => {
    const { root, config } = project(PROFILES + 'ci_profile: 2c\n')
    const store = new Store(root)
    const { run } = injected({ ...steady(7), [T('big')]: ['mem'], [T('frames')]: ['gpu-busy'], [T('broken')]: ['full', 'half', '1c'] })
    const r = await sweepHardware(root, store, config, 'toy', {}, { runner: run, machine: MACHINE, load: () => 0 })
    store.close()
    const by = new Map(r.tests.map((x) => [x.test, x]))
    expect(by.get(T('big'))).toMatchObject({ class: 'memory-pressure', kind: 'provoked', survived: 'gpu-busy', firstFail: 'mem', rises: false })
    expect(by.get(T('frames'))).toMatchObject({ class: 'gpu-contention', kind: 'provoked', survived: 'full', firstFail: 'gpu-busy' })
    // A test that fails on full hardware is not about hardware: shown, never classed, and it does not cost headroom.
    expect(by.get(T('broken'))).toMatchObject({ kind: 'fails-on-full', class: null })
    expect(formatSweep(r)).toContain(`  ${T('broken')}: fails on full hardware too, so not about hardware:`)
    expect(formatSweep(r)).toContain('  full: 10 tests, 1 failed on full hardware (not about hardware: left out below)')
    // The busy GPU and the memory cap each failed one test; the CPU levels below full stayed green.
    expect(r.headroom.level).toBe('1c')
  })

  it('discards a busy-GPU run whose condition was not reached, and counts none of it', async () => {
    const { root, config } = project(PROFILES)
    const store = new Store(root)
    const { run } = injected({ ...steady(4), [T('frames')]: ['gpu-busy'] }, { unreached: ['gpu-busy'] })
    const r = await sweepHardware(root, store, config, 'toy', { profiles: ['gpu-busy'] }, { runner: run, machine: MACHINE, load: () => 0 })
    store.close()
    const gpu = r.levels.find((l) => l.level === 'gpu-busy')!
    expect(gpu).toMatchObject({ status: 'stopped', observed: 0, runs: [] })
    expect(gpu.discarded).toEqual(['run 1: condition not reached: foreign GPU utilisation averaged 3%, below flake.gpu_busy_min 50%', 'run 2: condition not reached: foreign GPU utilisation averaged 3%, below flake.gpu_busy_min 50%'])
    expect(r.tests).toEqual([])
    expect(r.steady).toBe(5)
  })

  it('stops descending once more than the stop share of tests fail, and says so', async () => {
    const { root, config } = project(PROFILES)
    const store = new Store(root)
    // Three of four tests fail at quarter: 75%, above the default 20%.
    const { run, calls } = injected({ [T('a')]: ['quarter', '2c', '1c'], [T('b')]: ['quarter', '2c', '1c'], [T('c')]: ['quarter'], [T('d')]: [] })
    const r = await sweepHardware(root, store, config, 'toy', {}, { runner: run, machine: MACHINE, load: () => 0 })
    store.close()
    expect(calls.filter((c) => c.endsWith('#1'))).toEqual(['full#1', 'gpu-busy#1', 'mem#1', 'half#1', 'quarter#1'])
    expect(r.stops).toEqual(['quarter: 3 of 4 tests failed (75%, above flake.sweep_stop 20%)'])
    expect(r.levels.filter((l) => l.status === 'not-tried').map((l) => [l.level, l.reason])).toEqual([
      ['2c', 'descent stopped at quarter'],
      ['1c', 'descent stopped at quarter'],
    ])
    // The stopped level's single-test failures say nothing about those tests: shown, not classed.
    expect(r.tests.map((x) => [x.test, x.class])).toEqual([
      [T('a'), null],
      [T('b'), null],
      [T('c'), null],
    ])
    expect(r.headroom.level).toBe('half')
    const text = formatSweep(r)
    expect(text).toContain('  quarter (cores 0-4 (taskset)): 3 of 4 tests failed; stopped descending: 3 of 4 tests failed (75%, above flake.sweep_stop 20%)')
    expect(text).toContain('  2c (cores 0-1 (taskset)): not-tried: descent stopped at quarter')
  })

  it('stores headroom per sweep, and bbyu flakes prints how it moved since the last one', async () => {
    const { root, config } = project('')
    const store = new Store(root)
    store.recordRun({ suite: 'toy', startedAt: 1, status: 'passed', treeHash: 't', wallSeconds: 1 }, [{ suite: 'toy', file: 'tests/a.tests', case: 'x', status: 'passed', seconds: 1, attempt: 1 }])
    await sweepHardware(root, store, config, 'toy', {}, { runner: injected({ ...steady(4), [T('x')]: ['1c'] }).run, machine: MACHINE, load: () => 0 })
    expect(analyzeFlakes(store, 'toy', { clusterDistance: 0.5 }).headroom).toMatchObject({ level: '2c', previous: null, change: null })
    const second = await sweepHardware(root, store, config, 'toy', {}, { runner: injected({ ...steady(4), [T('x')]: ['quarter', '2c', '1c'] }).run, machine: MACHINE, load: () => 0 })
    expect(second.previous).toMatchObject({ level: '2c' })
    expect(formatSweep(second)).toMatch(/ {2}headroom: half, SHRANK from 2c \(\d{4}-\d\d-\d\d\)\n/)
    const report = analyzeFlakes(store, 'toy', { clusterDistance: 0.5 })
    store.close()
    expect(report.headroom).toMatchObject({ level: 'half', previous: { level: '2c' } })
    expect(formatFlakes(report)).toMatch(/^toy: .*\n {2}hardware headroom: half, SHRANK from 2c \(\d{4}-\d\d-\d\d\) \(bbyu probe hardware\)\n/)
    const out = (await bbyu(root, 'flakes', '--suite', 'toy')).stdout
    expect(out).toContain('hardware headroom: half, SHRANK from 2c')

    const day = Date.UTC(2026, 11, 1)
    expect(headroomChange({ level: '2c', rank: [0.1, 9, 2] }, { level: 'half', rank: [0.5, 9, 2], at: day })).toBe('grew from half (2026-12-01)')
    expect(headroomChange({ level: 'mem', rank: [1, 5, 2] }, { level: 'half', rank: [0.5, 9, 2], at: day })).toBe('moved from half (2026-12-01)')
    expect(headroomChange({ level: null, rank: null }, { level: 'half', rank: [0.5, 9, 2], at: day })).toBe('SHRANK from half (2026-12-01)')
    expect(headroomChange({ level: 'half', rank: [0.5, 9, 2] }, { level: 'half', rank: [0.5, 9, 2], at: day })).toBe('unchanged since 2026-12-01')
  })

  it('never starts on a busy host or beside another run of the suite', async () => {
    const { root, config } = project('')
    config.ab.max_load = 4
    const store = new Store(root)
    const { run, calls } = injected({})
    await expect(sweepHardware(root, store, config, 'toy', {}, { runner: run, machine: MACHINE, load: () => 9.5 })).rejects.toThrow('host load 9.50 is above ab.max_load 4')
    const release = holdSuite(root, 'toy')
    await expect(sweepHardware(root, store, config, 'toy', {}, { runner: run, machine: MACHINE, load: () => 0 })).rejects.toThrow(`suite toy is in use by bbyu process ${process.pid}`)
    release()
    expect(calls).toEqual([])
    // The sweep holds the suite while it runs, and lets go after.
    const seen: number[] = []
    const holding: SweepRunner = async () => {
      seen.push(readdirSync(path.join(root, '.bbyu', 'holds')).length)
      return { runId: null, results: [] }
    }
    await sweepHardware(root, store, config, 'toy', { profiles: [], reps: 1 }, { runner: holding, machine: MACHINE, load: () => 0 })
    store.close()
    expect(seen).toEqual([1])
    expect(readdirSync(path.join(root, '.bbyu', 'holds'))).toEqual([])
    expect(parseConfig('flake: { sweep_stop: 0.5 }\n').flake.sweep_stop).toBe(0.5)
  })
})

describe('bbyu probe hardware on the toy suite', () => {
  const saved = process.env.PATH
  beforeEach(() => {
    process.env.PATH = `${STAND_INS}${path.delimiter}${saved}`
  })
  afterEach(() => {
    process.env.PATH = saved
  })

  it('runs the suite under each profile, and bbyu flake repro reruns a finding under its profile', async () => {
    const root = toyProject()
    const dir = path.join(root, 'tests')
    for (const f of readdirSync(dir)) rmSync(path.join(dir, f))
    writeFileSync(path.join(dir, 'a.tests'), 'steady 5\nsteady2 5\nsteady3 5\nsteady4 5\nsteady5 5\nwaits 5 cpus\n')
    appendFileSync(path.join(root, 'bbyu.config.yaml'), 'ci_profile: 1c\n')
    const r = await bbyu(root, 'probe', 'hardware', '--suite', 'toy', '--profiles', '2c,1c', '--reps', '1')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('hardware sweep of toy: 1 run per level, ci_profile 1c')
    expect(r.stdout).toContain('  tests/a.tests › waits: async-wait, flaky at or above ci_profile 1c')
    expect(r.stdout).toContain('    full 0/1 (0%, CI 0%–79%) · 2c 0/1 (0%, CI 0%–79%) · 1c 1/1 (100%, CI 21%–100%)')
    expect(r.stdout).toContain('  headroom: 2c')
    const id = findingId('flaky', 'toy:tests/a.tests › waits')
    const store = new Store(root)
    const runs = store.db.prepare('SELECT profile, purpose FROM runs ORDER BY id').all()
    store.close()
    expect(runs).toEqual([
      { profile: null, purpose: 'probe' },
      { profile: '2c', purpose: 'probe' },
      { profile: '1c', purpose: 'probe' },
    ])
    const repro = await bbyu(root, 'flake', 'repro', id, '--reps', '1')
    expect(repro.stdout).toContain('tests/a.tests › waits: async-wait under profile 1c (cores 0 (taskset))')
    expect(repro.stdout).toContain('  failed 1 of 1 runs')
    const json = JSON.parse((await bbyu(root, 'probe', 'hardware', '--suite', 'toy', '--profiles', '1c', '--reps', '1', '--json')).stdout)
    expect(json.previous.level).toBe('2c')
    expect((await bbyu(root, 'probe', 'hardware', '--seeds', '2')).code).toBe(2)
    expect((await bbyu(root, 'probe', 'order', '--reps', '2')).stderr).toContain('--profiles and --reps go with probe hardware')
  })
})
