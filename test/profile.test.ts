import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { parseArm, runExperiment, formatExperiment } from '../src/engine/ab.js'
import { parseAbArgs } from '../src/cli/abargs.js'
import { Args } from '../src/cli/args.js'
import { defaultConfig, loadConfig, parseConfig, type BbyuConfig } from '../src/core/config.js'
import { applyProfile, blockDevice, BUILTIN_PROFILES, bytes, controls, describeProfile, dominates, hardwareRank, profileResource, resolveProfile, userControllers, type Machine } from '../src/runners/profile.js'
import { gpuNotReached, profileCommand } from '../src/runners/run.js'
import type { Sample } from '../src/runners/sampler.js'
import { Store } from '../src/store/db.js'

/** Stand-ins for taskset, systemd-run and stress-ng: they limit nothing and tell the toy runner what they would have done. */
export const STAND_INS = path.join(import.meta.dirname, 'fixtures', 'profile', 'bin')

/** A machine of 20 cores with every tool, and these controllers delegated. */
function machine(controllers: string[] | null = ['cpu', 'memory', 'io', 'pids'], tools: string[] = ['taskset', 'systemd-run', 'stress-ng']): Machine {
  return { cores: 20, controllers: controllers && new Set(controllers), which: (t) => (tools.includes(t) ? `/usr/bin/${t}` : null), ioDevice: () => '/dev/nvme0n1' }
}

const cfg = (yaml = ''): BbyuConfig => (yaml ? parseConfig(yaml) : defaultConfig())

describe('hardware profiles', () => {
  it('resolve each built-in profile on a machine of 20 cores to its wrapper and timeout factor', () => {
    const got = Object.entries(BUILTIN_PROFILES).map(([name, spec]) => {
      const a = applyProfile(name, spec, cfg(), machine())
      return [name, a.wrapper, a.timeoutFactor, a.skipped]
    })
    expect(got).toEqual([
      ['half', 'taskset -c 0-9 {cmd}', 2, []],
      ['quarter', 'taskset -c 0-4 {cmd}', 4, []],
      ['2c', 'taskset -c 0-1 {cmd}', 10, []],
      ['1c', 'taskset -c 0 {cmd}', 20, []],
    ])
    expect(describeProfile(applyProfile('2c', BUILTIN_PROFILES['2c']!, cfg(), machine()))).toBe('profile 2c: cores 0-1 (taskset); timeout ×10')
  })

  it('compose cores, quota, memory and IO into one systemd-run scope around taskset', () => {
    const spec = { cpus: 2, cpu_quota: 150, memory: '4G', io: '50M' }
    const a = applyProfile('box', spec, cfg(), machine())
    expect(a.wrapper).toBe("systemd-run --user --scope --quiet -p CPUQuota=150% -p MemoryMax=4G -p MemorySwapMax=0 -p 'IOReadBandwidthMax=/dev/nvme0n1 50M' -p 'IOWriteBandwidthMax=/dev/nvme0n1 50M' -- taskset -c 0-1 {cmd}")
    expect(a.applied).toEqual(['cores 0-1 (taskset)', 'CPUQuota=150%', 'MemoryMax=4G MemorySwapMax=0', 'IOReadBandwidthMax=/dev/nvme0n1 50M IOWriteBandwidthMax=/dev/nvme0n1 50M'])
    // The quota leaves 1.5 of 20 cores, less than the two pinned: the timeout follows the smaller share.
    expect(a.timeoutFactor).toBe(13.33)
  })

  it('apply what this machine can, and state the reason for each part it skips', () => {
    const spec = { cpus: 2, cpu_quota: 150, memory: '4G', io: '50M' }
    const noCpuIo = applyProfile('box', spec, cfg(), machine(['memory', 'pids']))
    expect(noCpuIo.wrapper).toBe('systemd-run --user --scope --quiet -p MemoryMax=4G -p MemorySwapMax=0 -- taskset -c 0-1 {cmd}')
    expect(noCpuIo.skipped).toEqual([
      { part: 'CPUQuota=150%', reason: "the cpu controller is not delegated to the user's systemd (delegated: memory pids)" },
      { part: 'IO bandwidth 50M', reason: "the io controller is not delegated to the user's systemd (delegated: memory pids)" },
    ])
    // Without the quota, the two cores set the timeout.
    expect(noCpuIo.timeoutFactor).toBe(10)
    expect(describeProfile(noCpuIo)).toContain('; CPUQuota=150% skipped: the cpu controller is not delegated')

    const bare = applyProfile('box', spec, cfg(), machine(null, []))
    expect(bare.wrapper).toBeNull()
    expect(bare.timeoutFactor).toBe(1)
    expect(bare.skipped.map((s) => [s.part, s.tool ?? null])).toEqual([
      ['2 cores', 'taskset'],
      ['CPUQuota=150%', 'systemd-run'],
      ['MemoryMax=4G', 'systemd-run'],
      ['IO bandwidth 50M', 'systemd-run'],
    ])
    const unreadable = applyProfile('box', { memory: '1G' }, cfg(), machine(null))
    expect(unreadable.skipped).toEqual([{ part: 'MemoryMax=1G', reason: "the user's systemd cgroup.controllers could not be read" }])
    const noDisk = applyProfile('box', { io: '1M' }, cfg(), { ...machine(), ioDevice: () => null })
    expect(noDisk.skipped[0]!.reason).toBe('no block device found for .')
  })

  it('run a stressor beside the suite for a busy GPU or CPU stress, and set software rendering only when asked', () => {
    const busy = applyProfile('gpu-busy', { gpu: 'busy' }, cfg(), machine())
    expect([busy.beside, busy.gpuBusy, busy.wrapper]).toEqual(['stress-ng --gpu 1 --quiet', true, null])
    const own = applyProfile('gpu-busy', { gpu: 'busy', cpu_stress: true }, cfg('flake: { gpu_stress: "glmark2 --run-forever" }\n'), machine([], []))
    expect(own.beside).toBe('glmark2 --run-forever')
    expect(own.skipped).toEqual([{ part: 'CPU stress', reason: 'stress-ng is not installed', tool: 'stress-ng' }])
    const none = applyProfile('gpu-busy', { gpu: 'busy' }, cfg(), machine([], []))
    expect([none.beside, none.gpuBusy, none.skipped[0]!.tool]).toEqual([null, false, 'stress-ng'])
    const sw = applyProfile('sw', { gpu: 'software', env: { MESA_GL_VERSION_OVERRIDE: '4.5' } }, cfg(), machine())
    expect(sw.env).toEqual({ LIBGL_ALWAYS_SOFTWARE: '1', GALLIUM_DRIVER: 'llvmpipe', __GLX_VENDOR_LIBRARY_NAME: 'mesa', MESA_GL_VERSION_OVERRIDE: '4.5' })
    expect(applyProfile('half', BUILTIN_PROFILES.half!, cfg(), machine()).env).toEqual({})
  })

  it('wrap the profile in a configured command and take an explicit timeout factor', () => {
    const a = applyProfile('box', { cpus: 1, wrap: 'nice -n 19 {cmd}', timeout_factor: 3 }, cfg(), machine())
    expect([a.wrapper, a.timeoutFactor]).toEqual(['nice -n 19 taskset -c 0 {cmd}', 3])
    // A core count at or above the machine's pins nothing.
    expect(applyProfile('all', { cpus: 64 }, cfg(), machine()).wrapper).toBeNull()
  })

  it('are read from config, with ci_profile naming one that exists', () => {
    const c = parseConfig('profiles:\n  2c4g: { cpus: 2, memory: 4G }\n  gpu-busy: { gpu: busy }\n  box: { cpus: 0.5, cpu_quota: 50, io: 10M, cpu_stress: true, env: { A: "1" }, wrap: "nice {cmd}", timeout_factor: 2 }\nci_profile: 2c4g\n')
    expect(c.profiles).toEqual({
      '2c4g': { cpus: 2, memory: '4G' },
      'gpu-busy': { gpu: 'busy' },
      box: { cpus: 0.5, cpu_quota: 50, io: '10M', cpu_stress: true, env: { A: '1' }, wrap: 'nice {cmd}', timeout_factor: 2 },
    })
    expect(c.ci_profile).toBe('2c4g')
    expect(parseConfig('ci_profile: 2c\n').ci_profile).toBe('2c')
    expect(() => parseConfig('ci_profile: big\n')).toThrow(/ci_profile: no profile big \(has: half, quarter, 2c, 1c\)/)
    expect(() => parseConfig('profiles: { x: { wrap: "nice" } }\n')).toThrow(/profiles.x.wrap: must contain \{cmd\}/)
    expect(() => parseConfig('profiles: { x: { gpu: fast } }\n')).toThrow(/profiles.x.gpu/)
    expect(() => parseConfig('profiles: { x: { memory: lots } }\n')).toThrow(/profiles.x.memory/)
    expect(() => parseConfig('profiles: { x: { colour: red } }\n')).toThrow(/profiles.x.colour/)
    expect(() => resolveProfile('nope', c, machine())).toThrow(/no profile nope \(has: half, quarter, 2c, 1c, 2c4g, gpu-busy, box\)/)
  })

  it('rank by hardware left, and name the resource each one reduces', () => {
    expect(hardwareRank({ cpus: 2, memory: '4G' }, 20)).toEqual([0.1, 4 * 1024 ** 3, 2])
    expect(hardwareRank({ gpu: 'busy' }, 20)).toEqual([1, Number.MAX_SAFE_INTEGER, 0])
    expect(dominates(hardwareRank({}, 20), hardwareRank({ cpus: 2 }, 20))).toBe(true)
    expect(dominates(hardwareRank({ gpu: 'busy' }, 20), hardwareRank({ cpus: 2 }, 20))).toBe(false)
    expect([bytes('512M'), bytes('1.5K'), bytes('7'), bytes('x')]).toEqual([512 * 1024 ** 2, 1536, 7, NaN])
    expect([{ gpu: 'busy' as const, cpus: 1 }, { memory: '1G', cpus: 1 }, { cpu_quota: 50 }, { cpu_stress: true }, { io: '1M' }, { gpu: 'software' as const }].map(profileResource)).toEqual(['gpu', 'memory', 'cpu', 'cpu', 'io', null])
  })

  it('read the controllers delegated to the user, and the disk under a directory', () => {
    const root = tempDir()
    const dir = path.join(root, 'user.slice', 'user-7.slice', 'user@7.service')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'cgroup.controllers'), 'cpu memory pids\n')
    const saved = process.env.BBYU_CGROUP_CONTROLLERS
    delete process.env.BBYU_CGROUP_CONTROLLERS
    try {
      expect([...userControllers(7, root)!]).toEqual(['cpu', 'memory', 'pids'])
      expect(userControllers(8, root)).toBeNull()
      process.env.BBYU_CGROUP_CONTROLLERS = 'none'
      expect(userControllers(7, root)).toBeNull()
    } finally {
      process.env.BBYU_CGROUP_CONTROLLERS = saved
    }

    // A fake /sys/dev/block: the directory's device is a partition, so the limit goes on its disk.
    const sys = path.join(root, 'sys')
    const dev = statSync(root).dev
    const id = `${Math.floor(dev / 256) & 0xfff}:${(dev & 0xff) | ((dev >> 12) & 0xfff00)}`
    const part = path.join(root, 'devices', 'nvme9n1', 'nvme9n1p2')
    mkdirSync(part, { recursive: true })
    writeFileSync(path.join(part, 'partition'), '2\n')
    mkdirSync(sys)
    symlinkSync(path.relative(sys, part), path.join(sys, id))
    expect(blockDevice(root, sys)).toBe('/dev/nvme9n1')
    rmSync(path.join(part, 'partition'))
    expect(blockDevice(root, sys)).toBe('/dev/nvme9n1p2')
    expect(blockDevice(path.join(root, 'missing'), sys)).toBeNull()
  })

  it('list each control for doctor, available or not with the reason', () => {
    const rows = controls(cfg(), machine(['memory'], ['taskset', 'systemd-run']))
    expect(rows.map((c) => `${c.name}: ${c.available ? 'yes' : 'no'}, ${c.detail}`)).toEqual([
      'cores: yes, taskset, of 20',
      "cpu quota: no, the cpu controller is not delegated to the user's systemd",
      'memory cap: yes, systemd-run MemoryMax, MemorySwapMax=0',
      "io bandwidth: no, the io controller is not delegated to the user's systemd",
      'cpu stress: no, stress-ng is not installed',
      'busy gpu: no, stress-ng is not installed',
      'software rendering: yes, LIBGL_ALWAYS_SOFTWARE, llvmpipe',
    ])
    expect(controls(cfg('flake: { gpu_stress: "glmark2" }\n'), machine(null, [])).find((c) => c.name === 'busy gpu')).toEqual({ name: 'busy gpu', available: true, detail: 'glmark2' })
    expect(controls(cfg(), machine(null)).find((c) => c.name === 'cpu quota')!.detail).toBe("the user's systemd cgroup.controllers could not be read")
  })

  it('print the command a person runs to repeat a profiled run, the stressor stopped when it ends', () => {
    const a = applyProfile('box', { cpus: 1, cpu_stress: true }, cfg(), machine())
    expect(profileCommand("node t.mjs --out 'x y'", a)).toBe(`(stress-ng --cpu 0 --quiet) & s=$!; taskset -c 0 /bin/sh -c 'node t.mjs --out '\\''x y'\\'''; r=$?; pkill -P $s 2>/dev/null; kill $s 2>/dev/null; exit $r`)
    expect(profileCommand('node t.mjs', undefined)).toBe('node t.mjs')
  })
})

describe('a busy-GPU run', () => {
  const s = (foreign: number | null): Sample => ({ gpu_util_foreign: foreign }) as Sample
  const c = (yaml = 'flake: { gpu_busy_min: 50 }\n') => parseConfig(yaml)

  it('counts only when the sampler saw enough foreign GPU load', () => {
    expect(gpuNotReached(c(), [s(0.9), s(0.7)])).toBeNull()
    expect(gpuNotReached(c(), [s(0.3), s(0.5), s(null)])).toBe('foreign GPU utilisation averaged 40%, below flake.gpu_busy_min 50%')
    expect(gpuNotReached(c(), [s(null)])).toBe('the sampler measured no foreign GPU utilisation (no nvidia-smi, or it stopped)')
    expect(gpuNotReached(c('load: { sample_ms: 0 }\n'), [])).toBe('the load sampler is off (load.sample_ms 0), so the busy GPU could not be confirmed')
  })
})

/** Put the stand-in tools first on PATH for a test, so a profile runs without taskset, systemd-run or stress-ng. */
export function withStandIns() {
  const saved = process.env.PATH
  beforeEach(() => {
    process.env.PATH = `${STAND_INS}${path.delimiter}${saved}`
  })
  afterEach(() => {
    process.env.PATH = saved
  })
}

describe('bbyu run --profile', () => {
  withStandIns()

  it('runs the suite under the profile, records it on the run and scales the timeout', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'tests', 'c_wait.tests'), 'waits 5 cpus\n')
    const r = await bbyu(root, 'run', 'toy', '--profile', '1c')
    const cores = os.availableParallelism()
    expect(r.stdout).toContain(cores > 1 ? `profile 1c: cores 0 (taskset); timeout ×${cores}\n` : 'profile 1c: nothing to apply')
    expect(r.stdout).toMatch(/run #1 toy on 1c rep 1\/1: failed/)
    const store = new Store(root)
    const run = store.db.prepare('SELECT profile, command FROM runs').get() as { profile: string; command: string }
    const failed = store.db.prepare("SELECT t.name FROM results r JOIN tests t ON t.id = r.test_id WHERE r.status = 'failed'").all() as { name: string }[]
    store.close()
    expect(run.profile).toBe('1c')
    expect(run.command).toMatch(/^taskset -c 0 \/bin\/sh -c 'node run-tests\.mjs/)
    // The stand-in taskset told the toy it had one core: the wait test failed there and nowhere else.
    expect(failed.map((x) => x.name)).toEqual(['waits'])

    // A hanging run with a 0.1 s timeout is stopped after 0.1 s times the core count, not 0.1 s.
    const t0 = Date.now()
    const hung = await bbyu(root, 'run', 'toy', '--variant', 'hangs', '--timeout', '0.1', '--profile', '1c')
    expect(hung.stdout).toContain(': timeout,')
    expect((Date.now() - t0) / 1000).toBeGreaterThanOrEqual(0.1 * cores * 0.9)

    expect((await bbyu(root, 'run', 'toy', '--profile', 'huge')).stderr).toMatch(/no profile huge \(has: half, quarter, 2c, 1c\)/)
  })

  it('discards a busy-GPU run whose GPU the sampler never saw busy, so it is not a pass', async () => {
    const root = toyProject()
    appendFileSync(path.join(root, 'bbyu.config.yaml'), 'profiles:\n  gpu-busy: { gpu: busy }\nflake: { gpu_stress: "TOY_STRESS_LOG=$PWD/stress.log stress-ng --gpu 1" }\n')
    const r = await bbyu(root, 'run', 'toy', '--profile', 'gpu-busy')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('profile gpu-busy: GPU busy beside the suite (TOY_STRESS_LOG=$PWD/stress.log stress-ng --gpu 1)')
    expect(r.stdout).toContain(': error, 0 results')
    expect(r.stdout).toContain('  discarded: condition not reached: the sampler measured no foreign GPU utilisation (no nvidia-smi, or it stopped)')
    const store = new Store(root)
    const run = store.db.prepare('SELECT status, profile FROM runs').get()
    const results = store.db.prepare('SELECT COUNT(*) AS n FROM results').get() as { n: number }
    store.close()
    expect(run).toEqual({ status: 'error', profile: 'gpu-busy' })
    expect(results.n).toBe(0)
    // The stressor ran beside the suite, and was stopped with it.
    expect(readFileSync(path.join(root, 'stress.log'), 'utf8')).toBe('stress-ng stand-in --gpu 1\n')
  })

})

describe('bbyu ab --profile', () => {
  withStandIns()

  it('runs both arms under the profile, names it on the record and in the verdict line', async () => {
    const root = toyProject()
    const store = new Store(root)
    const { config } = loadConfig(root)
    const profile = resolveProfile('2c', config, machine())
    const r = await runExperiment(root, store, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 2, speedOnly: true, kills: false, profile })
    const profiles = store.db.prepare('SELECT DISTINCT profile FROM runs').all()
    store.close()
    expect(r.profile).toEqual({ name: '2c', applied: ['cores 0-1 (taskset)'] })
    expect(profiles).toEqual([{ profile: '2c' }])
    expect(formatExperiment(r)).toMatch(/ {2}verdict: speed-only: .*; holds on profile 2c \(cores 0-1 \(taskset\)\)\n$/)
  })

  it('refuses a profile this machine cannot apply in full', async () => {
    const root = toyProject()
    const store = new Store(root)
    const profile = applyProfile('box', { memory: '1G' }, defaultConfig(), machine(['cpu']))
    await expect(runExperiment(root, store, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 2, speedOnly: true, profile })).rejects.toThrow(/profile box cannot be applied in full here: MemoryMax=1G \(the memory controller is not delegated/)
    // Refused before any run.
    expect(store.runs()).toEqual([])
    store.close()
    expect(parseAbArgs(new Args(['--suite', 'toy', '--profile', '2c'])).profile).toBe('2c')
  })
})
