import { describe, expect, it } from 'vitest'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bbyu } from './helpers/cli.js'
import { fakeEngine, type FakeEngine } from './helpers/engine.js'
import { toyProject } from './helpers/toy.js'
import { loadConfig, parseConfig, type BbyuConfig, type ProfileConfig } from '../src/core/config.js'
import { createArgs, execContainer, HELPERS_DIR, liveLabels, onSignal, type ContainerMachine, type ContainerRun } from '../src/runners/container.js'
import { classFix } from '../src/probes/flake.js'
import { allProfiles, applyProfile, resolveProfile, type Machine } from '../src/runners/profile.js'
import { runSuite } from '../src/runners/run.js'
import { Store } from '../src/store/db.js'

/** 20 cores, of which this process may use cores 2–9; a disk that can be named; the CDI GPU device listed. */
function machine(over: Partial<ContainerMachine> = {}): Machine {
  const container: ContainerMachine = { cores: 20, allowedCores: () => [2, 3, 4, 5, 6, 7, 8, 9], ioDevice: () => '/dev/nvme0n1', cdiGpu: () => true, uid: 1000, gid: 1000, ...over }
  return { cores: 20, controllers: new Set(['cpu', 'memory', 'io', 'pids']), which: (t) => `/usr/bin/${t}`, ioDevice: () => '/dev/nvme0n1', container }
}

const containerCfg = (extra = ''): BbyuConfig => parseConfig(`hardware:\n  backend: container\n  container: { image: "app:1"${extra} }\n`)

/** Every field the backend has a flag for. */
const EVERY: ProfileConfig = { cpus: 4, cpu_quota: 150, cpuset: 4, memory: '4G', io: { read_bps: '50M', write_bps: '20M', read_iops: 1000, write_iops: 500 }, shm: '1G', pids: 512, gpu: 'all', network: 'none' }

/** The toy project under the container backend of a fake engine. */
function containerToy(extra = ''): { root: string; fake: FakeEngine; image: string } {
  const root = toyProject()
  const fake = fakeEngine()
  const image = fake.addImage('toy:1')
  appendFileSync(path.join(root, 'bbyu.config.yaml'), `hardware:\n  backend: container\n  container: { engine: ${JSON.stringify(fake.engine)}, image: "toy:1" }\n${extra}`)
  return { root, fake, image }
}

describe('a profile on the container backend', () => {
  it('resolves each field to its engine flag', () => {
    const a = applyProfile('box', EVERY, containerCfg(), machine())
    expect(a.backend).toBe('container')
    expect(a.skipped).toEqual([])
    expect(a.container!.limitFlags).toEqual([
      '--cpus', '1.5',
      '--cpuset-cpus', '2-5',
      '--memory', '4G', '--memory-swap', '4G',
      '--device-read-bps', '/dev/nvme0n1:50M',
      '--device-write-bps', '/dev/nvme0n1:20M',
      '--device-read-iops', '/dev/nvme0n1:1000',
      '--device-write-iops', '/dev/nvme0n1:500',
      '--shm-size', '1G',
      '--pids-limit', '512',
    ])
    expect(a.container!.baseFlags).toEqual(['--user', '1000:1000', '--init', '--network', 'none', '--device', 'nvidia.com/gpu=all'])
    expect(a.container!.limits).toEqual({ cpus: '1.5', 'cpuset-cpus': '2-5', memory: '4G', 'device-read-bps': '/dev/nvme0n1:50M', 'device-write-bps': '/dev/nvme0n1:20M', 'device-read-iops': '/dev/nvme0n1:1000', 'device-write-iops': '/dev/nvme0n1:500', 'shm-size': '1G', 'pids-limit': '512' })
    expect(a.applied[0]).toBe('container app:1 (docker, network none)')
    // cpus 4 and cpu_quota 150 give the smaller quota, 1.5 of 20 cores: the timeout follows it.
    expect(a.timeoutFactor).toBe(13.33)
    // Without the CDI device, gpu: all falls back to --gpus; gpu: none grants nothing.
    expect(applyProfile('g', { gpu: 'all' }, containerCfg(), machine({ cdiGpu: () => false })).container!.baseFlags.slice(-2)).toEqual(['--gpus', 'all'])
    expect(applyProfile('g', { gpu: 'none' }, containerCfg(', gpu: all'), machine()).container!.baseFlags).toEqual(['--user', '1000:1000', '--init', '--network', 'host'])
    expect(applyProfile('g', {}, containerCfg(', gpu: all, user: "app"'), machine()).container!.baseFlags).toEqual(['--user', 'app', '--init', '--network', 'host', '--device', 'nvidia.com/gpu=all'])
  })

  it('skips what this machine cannot give, with the reason', () => {
    const a = applyProfile('box', { cpuset: 10, io: { read_bps: '50M', write_iops: 500 } }, containerCfg(), machine({ ioDevice: () => null }))
    expect(a.skipped).toEqual([
      { part: '--cpuset-cpus (10 cores)', reason: 'only 8 cores are usable here (2-9)' },
      { part: '--device-read-bps 50M', reason: 'no block device could be named for . (an overlay, tmpfs or network filesystem)' },
      { part: '--device-write-iops 500', reason: 'no block device could be named for . (an overlay, tmpfs or network filesystem)' },
    ])
    expect(a.container!.limitFlags).toEqual([])
    const none = applyProfile('box', {}, parseConfig('hardware:\n  backend: container\n'), machine())
    expect(none.skipped).toEqual([{ part: 'container', reason: 'hardware.container sets neither image nor build' }])
  })

  it('on the host backend, skips each field only a container can honour, with the reason', () => {
    const a = applyProfile('box', EVERY, parseConfig(''), machine())
    expect(a.backend).toBe('host')
    expect(a.container).toBeUndefined()
    const why = 'only the container backend can apply it (hardware.backend: container, or backend: container on the profile)'
    expect(a.skipped).toEqual([
      { part: '4 cores as a core set (cpuset)', reason: why },
      { part: '/dev/shm 1G', reason: why },
      { part: 'at most 512 processes', reason: why },
      { part: 'network none', reason: why },
      { part: '1000 read operations a second', reason: why },
      { part: '500 write operations a second', reason: why },
      { part: 'GPU granted', reason: why },
    ])
    // What the host can do, it still does.
    expect(a.wrapper).toContain('taskset -c 0-3 {cmd}')
    expect(a.wrapper).toContain('-p MemoryMax=4G')
    // A profile can ask for the container on its own.
    expect(applyProfile('c', { backend: 'container', cpus: 2 }, parseConfig('hardware:\n  container: { image: "app:1" }\n'), machine()).container!.limitFlags).toEqual(['--cpus', '2'])
    // container-full is a built-in only under the container backend.
    expect(Object.keys(allProfiles(parseConfig('')))).not.toContain('container-full')
    expect(allProfiles(containerCfg())['container-full']).toEqual({ backend: 'container' })
  })

  it('never asks for --privileged or the engine socket unless args has it, and passes variables by name', () => {
    const run: ContainerRun = { root: '/src/app', tree: '/src/app', cwd: '/src/app/web', reportDir: '/tmp/bbyu-r1', label: 'r1', env: { API_TOKEN: 's3cret', MIX_ENV: 'test' }, command: 'npm test' }
    const cfg = containerCfg(', env: ["HOME_DIR"], mounts: ["data:/data:ro"]')
    for (const spec of [{}, EVERY, ...Object.values(allProfiles(cfg))]) {
      const args = createArgs(applyProfile('p', spec, cfg, machine()).container!, 'sha256:abc', run).join(' ')
      expect(args).not.toContain('--privileged')
      expect(args).not.toMatch(/docker\.sock|podman\.sock/)
      expect(args).not.toContain('s3cret')
    }
    const args = createArgs(applyProfile('p', {}, cfg, machine()).container!, 'sha256:abc', run)
    expect(args).toEqual([
      'create', '--label', 'bbyu.run=r1',
      '-v', '/src/app:/work', '-v', '/tmp/bbyu-r1:/tmp/bbyu-r1', '-v', `${HELPERS_DIR}:${HELPERS_DIR}:ro`, '-v', '/src/app/data:/data:ro',
      '--workdir', '/work/web',
      '--user', '1000:1000', '--init', '--network', 'host',
      '-e', 'API_TOKEN', '-e', 'HOME_DIR', '-e', 'MIX_ENV',
      '--entrypoint', '/bin/sh', 'sha256:abc', '-c', 'npm test',
    ])
    const asked = createArgs(applyProfile('p', {}, containerCfg(', args: ["--privileged"]'), machine()).container!, 'sha256:abc', run)
    expect(asked).toContain('--privileged')
  })
})

describe('a run under the container backend', () => {
  it('goes into the image, records where it ran, and leaves no container', async () => {
    const { root, fake, image } = containerToy()
    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const r = await runSuite(root, config, 'toy', store)
      expect(r.status).toBe('passed')
      expect(r.environment).toMatchObject({ backend: 'container', engine: 'fake-docker 29.0.0-fake', imageId: image, limits: {} })
      const row = store.getRun(r.runId)!
      expect(row).toMatchObject({ backend: 'container', engine: 'fake-docker 29.0.0-fake', image_id: image, profile: 'container-full' })
      expect(row.container_start_ms).toBeGreaterThanOrEqual(0)
      expect(row.command).toContain(`run --rm --label bbyu.run=repro -v ${root}:/work`)
      expect(fake.containers()).toEqual([])
    } finally {
      store.close()
    }
  })

  it('keeps start-up out of the wall time', async () => {
    const { root, fake } = containerToy()
    fake.startDelay(1500)
    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const t0 = Date.now()
      const r = await runSuite(root, config, 'toy', store)
      const elapsed = (Date.now() - t0) / 1000
      expect(r.status).toBe('passed')
      const row = store.getRun(r.runId)!
      expect(row.container_start_ms).toBeGreaterThanOrEqual(1500)
      // The wall time runs from the container's start to its finish: the 1.5 s before it started are not in it.
      expect(row.wall_s!).toBeLessThanOrEqual(elapsed - 1.5)
      expect(row.wall_s!).toBeGreaterThan(0)
    } finally {
      store.close()
    }
  })

  it('calls a run killed for memory out-of-memory: its unreached tests are not run, never failed', async () => {
    const { root, fake } = containerToy('profiles:\n  small: { memory: 128M }\n')
    writeFileSync(path.join(root, 'tests', 'math.tests'), 'adds 5\nsubtracts 5\nallocates 5 oom\n')
    const seen = await bbyu(root, 'run', 'toy')
    expect(seen.code).toBe(0)
    const r = await bbyu(root, 'run', 'toy', '--profile', 'small')
    expect(r.stdout).toContain(`profile small: container toy:1 (${fake.engine})`)
    expect(r.stdout).toContain('out-of-memory')
    expect(r.stdout).toContain('limits memory 128M')
    expect(r.stdout).toContain('killed for memory: 5 known tests not reached, counted as not run (never failed)')
    const store = new Store(root)
    try {
      const run = store.db.prepare("SELECT id, status FROM runs WHERE profile='small'").get() as { id: number; status: string }
      expect(run.status).toBe('out-of-memory')
      expect(store.results(run.id)).toEqual([])
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM results WHERE status='failed'").get()).toEqual({ n: 0 })
    } finally {
      store.close()
    }
    expect(fake.containers()).toEqual([])
  })

  it('keeps the results of a run whose runner survived a memory kill, with a note', async () => {
    const { root, fake } = containerToy()
    fake.oomChild()
    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const r = await runSuite(root, config, 'toy', store)
      expect(r.status).toBe('passed')
      expect(r.notRun).toBeUndefined()
      expect(r.notes).toContain('a process in the run was killed for memory, and the runner went on: its results stand, and a test that failed for it failed under memory pressure')
      expect(store.results(r.runId).length).toBe(5)
    } finally {
      store.close()
    }
  })

  it('stops with the reason when the image is not here, and leaves nothing running', async () => {
    const { root, fake } = containerToy()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('image: "toy:1"', 'image: "absent:1"'))
    const r = await bbyu(root, 'run', 'toy')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`the image absent:1 is not present; pull it first (${fake.engine} pull absent:1)`)
    expect(fake.containers()).toEqual([])
    expect(liveLabels()).toEqual([])
  })

  it('leaves no container with the run label after a timeout', async () => {
    const { root, fake } = containerToy()
    const r = await bbyu(root, 'run', 'toy', '--variant', 'hangs', '--timeout', '1')
    expect(r.stdout).toContain('timeout')
    expect(fake.containers()).toEqual([])
    expect(fake.calls().some((c) => c[0] === 'kill')).toBe(true)
  })

  it('removes a running container on an interrupt, then lets the signal through', async () => {
    const { root, fake } = containerToy()
    const { config } = loadConfig(root)
    const plan = resolveProfile('container-full', config, machine({ ioDevice: () => null })).container!
    const run: ContainerRun = { root, tree: root, cwd: root, reportDir: path.join(root, '.bbyu'), label: 'interrupted', env: {}, command: 'sleep 30' }
    let started!: () => void
    const running = new Promise<void>((res) => (started = res))
    const exec = execContainer(plan, run, { timeoutSeconds: 60, logFile: path.join(root, 'log'), onStart: () => started() })
    await running
    expect(liveLabels()).toEqual(['interrupted'])
    expect(fake.containers().map((c) => c.labels['bbyu.run'])).toEqual(['interrupted'])
    const raised: string[] = []
    onSignal('SIGINT', (sig) => raised.push(sig))
    expect(raised).toEqual(['SIGINT'])
    expect(fake.containers()).toEqual([])
    expect(liveLabels()).toEqual([])
    expect(process.listeners('SIGINT').length).toBe(0)
    const done = await exec
    expect(done.exitCode).not.toBe(0)
    expect(fake.containers()).toEqual([])
  })
})

/** The toy's tests replaced by these lines in tests/a.tests. */
function only(root: string, lines: string) {
  const dir = path.join(root, 'tests')
  for (const f of readdirSync(dir)) rmSync(path.join(dir, f))
  writeFileSync(path.join(dir, 'a.tests'), lines)
}

const STEADY = 'steady 5\nsteady2 5\nsteady3 5\nsteady4 5\nsteady5 5\n'

describe('bbyu probe hardware under the container backend', () => {
  it('starts from container-full beside a host reference, and finds a test that fails only in the image', async () => {
    const { root, fake, image } = containerToy('ci_profile: 2c\n')
    only(root, `${STEADY}needs-tool 5 in-container\n`)
    const r = await bbyu(root, 'probe', 'hardware', '--suite', 'toy', '--profiles', '2c', '--reps', '2')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const lines = r.stdout.split('\n')
    expect(lines[0]).toBe(`hardware sweep of toy: 2 runs per level in image ${image}, ci_profile 2c`)
    expect(lines[1]).toBe('  host-full (the host on full hardware, a reference for the image, not a level): 6 tests, 0 failed')
    expect(lines[2]).toMatch(/^ {2}container-full \(container toy:1 \(.*\)\): 6 tests, 1 failed on full hardware/)
    expect(lines[3]).toMatch(/^ {2}2c \(container toy:1 \(.*\), --cpus 2\): 0 of 6 tests failed$/)
    expect(r.stdout).toContain("  tests/a.tests › needs-tool: environment: its outcome in the image differs from the host's, both on full hardware: host-full 0/2 (0%, CI 0%–66%) · container-full 2/2 (100%, CI 34%–100%)")
    const findings = (await bbyu(root, 'findings')).stdout
    expect(findings).toContain(`environment: fails 2/2 in image ${image} with no limit (container-full), against 0/2 on the host on full hardware: the image differs from the host, not the hardware`)
    const id = /^(bbyu-[0-9a-f]+) /.exec(findings)![1]!
    // The repro runs in the image: it fails there.
    const repro = await bbyu(root, 'flake', 'repro', id, '--reps', '2')
    expect(repro.stdout).toContain('failed 2 of 2 runs')
    const store = new Store(root)
    const runs = store.db.prepare('SELECT profile, backend, image_id FROM runs WHERE purpose=? ORDER BY id').all('probe')
    store.close()
    expect(runs.slice(0, 6)).toEqual([
      { profile: null, backend: 'host', image_id: null },
      { profile: null, backend: 'host', image_id: null },
      { profile: 'container-full', backend: 'container', image_id: image },
      { profile: 'container-full', backend: 'container', image_id: image },
      { profile: '2c', backend: 'container', image_id: image },
      { profile: '2c', backend: 'container', image_id: image },
    ])
    expect(fake.containers()).toEqual([])
  })

  it('refuses to compare headroom with a sweep on another backend or in another image, and bbyu flakes says why', async () => {
    const { root, fake } = containerToy()
    only(root, STEADY)
    await bbyu(root, 'probe', 'hardware', '--suite', 'toy', '--profiles', '2c', '--reps', '1')
    const newer = fake.addImage('toy:1', `sha256:${'f'.repeat(64)}`)
    const again = await bbyu(root, 'probe', 'hardware', '--suite', 'toy', '--profiles', '2c', '--reps', '1')
    expect(again.stdout).toContain(`  headroom: 2c; the sweep before ran in image sha256:toy1${'0'.repeat(60)}, this one in ${newer}: not compared`)
    expect((await bbyu(root, 'flakes')).stdout).toContain(`hardware headroom: 2c, not compared with the sweep before (container sha256:toy1${'0'.repeat(60)}, now container ${newer})`)
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('backend: container', 'backend: host'))
    const host = await bbyu(root, 'probe', 'hardware', '--suite', 'toy', '--profiles', '2c', '--reps', '1')
    expect(host.stdout).toContain('the sweep before ran on the container backend, this one on the host backend: not compared')
  })

  it('counts flips only within one environment, and bbyu flakes says the runs span two', async () => {
    const { root } = containerToy()
    only(root, STEADY)
    expect((await bbyu(root, 'run', 'toy', '--reps', '2')).code).toBe(0)
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('backend: container', 'backend: host'))
    expect((await bbyu(root, 'run', 'toy', '--reps', '2')).code).toBe(0)
    const f = await bbyu(root, 'flakes')
    expect(f.stdout).toMatch(/runs in 2 environments \(container sha256:toy1\w+; host\): flips are counted only between runs of the same backend and image, never across them/)
  })
})

describe('bbyu flake hunt under the container backend', () => {
  it('classes a test that fails under a quota of 2 cores and passes on 2 whole cores as oversubscribed; one that fails on both stays async-wait', async () => {
    const wrappers = ['one-core', 'cpu-quota', 'stress', 'clock', 'hermetic', 'memory-cap', 'gpu-busy'].map((w) => `    ${w}: "{cmd}"\n`).join('')
    const { root, fake, image } = containerToy(`flake:\n  reps: 2\n  wrappers:\n${wrappers}probe: { seeds: 2 }\n`)
    only(root, 'pool 5 quota\nwaits 5 few-cores\n')
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    const r = await bbyu(root, 'flake', 'hunt', '--json', '--tests', 'tests/a.tests:pool', 'tests/a.tests:waits')
    expect(r.stderr).toBe('')
    const out = JSON.parse(r.stdout)
    const byTest = Object.fromEntries(out.results.map((x: { test: string }) => [x.test, x]))
    expect(byTest['tests/a.tests › pool']).toMatchObject({ class: 'oversubscribed', perturbation: 'quota-vs-cores', condition: { label: 'a CPU quota of 2 cores (--cpus 2)' } })
    expect(byTest['tests/a.tests › pool'].fix).toBe("Size worker pools from the CPU the process may use (the quota), not from the host's core count")
    expect(byTest['tests/a.tests › waits']).toMatchObject({ class: 'async-wait', perturbation: 'quota-vs-cores' })
    // The hunt pins the image: its runs and its repro name the id, not the tag.
    expect(byTest['tests/a.tests › pool'].repro).toContain(` --cpus 2 --entrypoint /bin/sh ${image} -c`)
    const text = (await bbyu(root, 'flake', 'hunt', '--tests', 'tests/a.tests:pool')).stdout
    expect(text).toContain('    fails 2/2 under a CPU quota of 2 cores (--cpus 2) (throttled in 0% of CPU periods) and 0/2 on 2 whole cores (--cpuset-cpus 0-1)')
    expect(fake.containers()).toEqual([])
  })

  it('gives the oversubscribed fix in the stack’s own idiom', () => {
    const suite = (runner: string) => parseConfig(`suites:\n  s:\n    runner: ${runner}\n    run: x\n`).suites.s!
    expect(classFix(suite('playwright'), 'oversubscribed')).toContain('workers:')
    expect(classFix(suite('exunit'), 'oversubscribed')).toContain('max_cases')
    expect(classFix(suite('gdunit4'), 'oversubscribed')).toContain('OS.get_processor_count()')
    expect(classFix(suite('command'), 'environment')).toContain('Give the image what the test takes from the host')
  })
})

/** Commit everything in the toy's tree. */
function commit(root: string, msg: string) {
  execFileSync('git', ['add', '-A'], { cwd: root })
  execFileSync('git', ['commit', '-q', '-m', msg], { cwd: root })
}

describe('bbyu ab under the container backend', () => {
  it('refuses arms that would build different images, naming --image, and runs both in the one image --image pins', async () => {
    const root = toyProject()
    const fake = fakeEngine()
    appendFileSync(path.join(root, 'bbyu.config.yaml'), `hardware:\n  backend: container\n  container: { engine: ${JSON.stringify(fake.engine)}, build: { context: ci } }\n`)
    mkdirSync(path.join(root, 'ci'))
    writeFileSync(path.join(root, 'ci', 'Dockerfile'), 'FROM node:26\n')
    commit(root, 'image a')
    writeFileSync(path.join(root, 'ci', 'Dockerfile'), 'FROM node:26-slim\n')
    commit(root, 'image b')
    const refused = await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD~1', '--b', 'HEAD', '--speed-only')
    expect(refused.code).toBe(1)
    expect(refused.stderr).toMatch(/the two trees would build different images \(A: bbyu-[0-9a-f]{16}, B: bbyu-[0-9a-f]{16}: ci\/Dockerfile or its context differs\), so the arms would not run in the same environment; pin one image for both with --image <image>/)
    const id = fake.addImage('pinned:1')
    expect((await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD~1', '--b', 'HEAD', '--speed-only', '--image', 'missing:1')).stderr).toContain('--image missing:1: ')
    const r = await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD~1', '--b', 'HEAD', '--speed-only', '--image', 'pinned:1')
    expect(r.stderr).toBe('')
    // Equal arms: B is not shown faster, so ab exits 1; both ran.
    expect(r.stdout).toContain('B is not shown faster')
    const store = new Store(root)
    const images = store.db.prepare("SELECT DISTINCT backend, image_id FROM runs WHERE experiment_id IS NOT NULL").all()
    store.close()
    expect(images).toEqual([{ backend: 'container', image_id: id }])
    expect(fake.calls().some((c) => c[0] === 'build')).toBe(false)
    expect(fake.containers()).toEqual([])
    // On the host, --image has nothing to pin.
    const host = toyProject()
    expect((await bbyu(host, 'ab', '--suite', 'toy', '--a', 'HEAD', '--b', 'HEAD', '--speed-only', '--image', 'pinned:1')).stderr).toContain('--image pins the image of the container backend; this experiment runs on the host')
  })
})

describe('bbyu doctor and the container backend', () => {
  it('says the backend is off on the host, and checks the engine, the limits, the image and leftovers when it is on', async () => {
    const off = await bbyu(toyProject(), 'doctor')
    expect(off.stdout).toMatch(/container backend.*off/)
    const { root, fake } = containerToy()
    const on = await bbyu(root, 'doctor')
    expect(on.code).toBe(0)
    for (const want of ['fake-docker 29.0.0-fake', "socket is equal to root on this host", 'v2, systemd driver', '--cpus (cpu.max)', '--memory with --memory-swap equal (swap off)', '--pids-limit', 'toy:1 is present (sha256:toy1', 'leftover containers'])
      expect(on.stdout).toContain(want)
    // A container a killed bbyu left behind is named, with how to remove it.
    const leftover = JSON.stringify({ id: 'c0ffee'.padEnd(64, '0'), labels: { 'bbyu.run': 'r9' }, flags: [], status: 'exited', image: 'toy:1', mounts: [], env: {} })
    writeFileSync(path.join(fake.state, 'containers', `${'c0ffee'.padEnd(64, '0')}.json`), leftover)
    expect((await bbyu(root, 'doctor')).stdout).toContain('1 left by bbyu runs: c0ffee000000 r9')
  })

  it('prints the command a profile resolves to, and with --probe what the limits look like inside the image', async () => {
    const { root, fake } = containerToy('profiles:\n  small: { cpus: 2, memory: 1G }\n')
    const r = await bbyu(root, 'doctor', '--profile', 'small')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(`${fake.engine} create --label`)
    expect(r.stdout).toContain('--cpus 2 --memory 1G --memory-swap 1G')
    const probe = await bbyu(root, 'doctor', '--profile', 'small', '--probe')
    expect(probe.code).toBe(0)
    expect(probe.stdout).toContain('cpu.max: ')
    expect(probe.stdout).toContain('node: os.cpus().length ')
    expect(fake.calls().some((c) => c[0] === 'run' && c.includes('--cpus'))).toBe(true)
    expect(fake.containers()).toEqual([])
    expect((await bbyu(root, 'doctor', '--probe')).code).toBe(2)
  })
})

describe('the hardware section', () => {
  it('reads the container backend and rejects what it cannot use', () => {
    const c = parseConfig('hardware:\n  backend: container\n  container:\n    engine: podman\n    build: { context: ci }\n    workdir: /app\n    mounts: ["deps:/deps:ro"]\n    env: [MIX_ENV]\n    gpu: all\n    args: ["--cap-add", "SYS_PTRACE"]\nprofiles:\n  box: { cpuset: 2, shm: 1G, pids: 256, network: none, io: { read_bps: 50M, write_iops: 100 }, gpu: none }\n')
    expect(c.hardware).toEqual({ backend: 'container', container: { engine: 'podman', image: null, build: { context: 'ci', dockerfile: 'ci/Dockerfile' }, workdir: '/app', mounts: ['deps:/deps:ro'], user: null, env: ['MIX_ENV'], network: 'host', gpu: 'all', args: ['--cap-add', 'SYS_PTRACE'] } })
    expect(c.profiles.box).toEqual({ cpuset: 2, shm: '1G', pids: 256, network: 'none', io: { read_bps: '50M', write_iops: 100 }, gpu: 'none' })
    expect(parseConfig('').hardware.backend).toBe('host')
    const bad = (yaml: string) => () => parseConfig(yaml)
    expect(bad('hardware:\n  container: { image: a, build: { context: . } }\n')).toThrow(/set image or build, not both/)
    expect(bad('hardware:\n  container: { workdir: app }\n')).toThrow(/workdir: must be an absolute path in the container/)
    expect(bad('hardware:\n  container: { env: ["TOKEN=x"] }\n')).toThrow(/env\[0\]: a variable name only: values are never written into the config/)
    expect(bad('hardware:\n  container: { mounts: ["deps"] }\n')).toThrow(/mounts\[0\]: expected host:\/container/)
    expect(bad('hardware:\n  backend: vm\n')).toThrow(/backend/)
    expect(bad('hardware:\n  container: { gpu: some }\n')).toThrow(/gpu/)
    expect(bad('profiles:\n  p: { cpuset: 0 }\n')).toThrow(/cpuset/)
    expect(bad('profiles:\n  p: { io: { read_bps: fast } }\n')).toThrow(/read_bps/)
    expect(bad('profiles:\n  p: { backend: vm }\n')).toThrow(/backend/)
    expect(bad('ci_profile: container-full\n')).toThrow(/container-full/)
    expect(parseConfig('hardware:\n  backend: container\n  container: { image: a }\nci_profile: container-full\n').ci_profile).toBe('container-full')
  })
})
