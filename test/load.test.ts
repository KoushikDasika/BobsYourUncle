import { describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TestResult } from '../src/core/model.js'
import { Store } from '../src/store/db.js'
import { capabilities, CgroupReadings, cgroupOf, checkStarts, execCgroup, fileCgroup, gpuUtilNow, loadLine, METRICS, nvidiaSmi, parseExecDump, PmonParser, parseGpuLine, procReader, Sampler, startSampling, summarize, type GpuSource, type ProcReader, type Sample } from '../src/runners/sampler.js'
import { analyzeLoad, formatLoad, terciles, windowValue, youden, type LoadSubject, type RunLoad } from '../src/engine/loadstats.js'
import { analyzeFlakes, recordFlakes } from '../src/engine/flakes.js'
import { parseJunit, parseStamp } from '../src/ingest/junit.js'
import { parsePlaywrightJson } from '../src/ingest/playwright.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'load')
const LOAD = { sample_ms: 1000, keep_runs: 200, min_effect: 0.15, min_obs: 3, arm_gap: 0.2 }

/** Reads proc-0 until `tick()`, then proc-1: two readings one period apart. */
function twoReadings(): { proc: ProcReader; tick: () => void } {
  let i = 0
  const dirs = [procReader(path.join(FIX, 'proc-0')), procReader(path.join(FIX, 'proc-1'))]
  return { proc: { read: (rel) => dirs[i]!.read(rel), pids: () => dirs[i]!.pids() }, tick: () => (i = 1) }
}

/** An in-memory /proc. */
function memProc(files: Record<string, string>): ProcReader {
  return { read: (rel) => files[rel] ?? null, pids: () => [...new Set(Object.keys(files).map((k) => k.split('/')[0]!).filter((d) => /^\d+$/.test(d)))].map(Number) }
}

/** The GPU streams of the fixture script, parsed as the sampler parses them. */
function fixtureGpu(): GpuSource {
  const pmon = new PmonParser()
  for (const l of [
    '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
    '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
    '    0    1880018     C     89      0      -      -      -      -  64681      0    llama-server',
    '    0       4250     G      5      0      -      -      -      -    812      0    godot',
  ])
    pmon.line(l)
  const totals = parseGpuLine('94, [N/A], [N/A], 74')
  return { totals: () => totals, procs: () => pmon.current(), stop: () => {} }
}

const empty = (offset: number): Sample => ({ offset_ms: offset, ...(Object.fromEntries(METRICS.map((m) => [m, null])) as Omit<Sample, 'offset_ms'>) })

describe('sampler', () => {
  it('reads fixture /proc files and nvidia-smi streams into one row, own load split from foreign', () => {
    const { proc, tick } = twoReadings()
    let now = 50_000
    const s = new Sampler({ proc, gpu: fixtureGpu(), now: () => now })
    s.start(4242)
    tick()
    now += 1000
    expect(s.sample()).toEqual({
      offset_ms: 1000,
      // 300 of 400 jiffies busy; the tree (4242, 4243 and 4250, which left the group) used 120 ticks of 4 cores × 100.
      cpu_busy: 0.75,
      cpu_own: 0.3,
      cpu_foreign: 0.45,
      psi_cpu: 0.1249,
      psi_mem: 0.0217,
      psi_io: 0.0009,
      run_queue: 30,
      mem_avail_mb: 42022,
      gpu_util: 0.94,
      gpu_util_own: 0.05,
      gpu_util_foreign: 0.89,
      // memory.used reads [N/A] on this GPU: the processes' frame buffers add up to it.
      gpu_mem_mb: 65493,
      gpu_mem_own_mb: 812,
      gpu_mem_foreign_mb: 64681,
      gpu_mem_total_mb: null,
      gpu_temp: 74,
      // No cgroup of the run's own: a host run without a scope.
      throttled: null,
      throttled_ms: null,
      cg_mem_mb: null,
      cg_mem_frac: null,
      psi_cpu_own: null,
      psi_mem_own: null,
      psi_io_own: null,
    })
  })

  it('leaves every GPU column null without a GPU reader, and the report says not measured', () => {
    const { proc, tick } = twoReadings()
    let now = 0
    const s = new Sampler({ proc, gpu: null, now: () => now })
    s.start(4242)
    tick()
    now += 1000
    const row = s.sample()
    for (const m of METRICS.filter((x) => x.startsWith('gpu_'))) expect(row[m]).toBeNull()
    expect(row.cpu_busy).toBe(0.75)
    expect(summarize([row], 1000).metrics.gpu_util).toBeUndefined()

    const store = new Store(tempDir())
    const subjects = flakyRuns(store, { fail: 4, pass: 6, sample: (failing) => ({ cpu_foreign: failing ? 0.1 : 0.12 }) })
    const text = formatLoad(analyzeLoad(store, 'unit', subjects, [], LOAD))
    expect(text).toContain('    GPU: not measured')
    expect(text).not.toContain('CPU: not measured')
    store.close()
  })

  it("shows high total and near-zero foreign load when the run's own tree uses all the CPU", () => {
    const before = { stat: 'cpu  1000 0 0 3000 0 0 0 0 0 0\ncpu0 500 0 0 1500 0 0 0 0 0 0\ncpu1 500 0 0 1500 0 0 0 0 0 0\n', '700/stat': '700 (sh) S 1 700 700 0 -1 0 0 0 0 0 0 0 0 0 20' }
    const after = { stat: 'cpu  1200 0 0 3000 0 0 0 0 0 0\ncpu0 600 0 0 1500 0 0 0 0 0 0\ncpu1 600 0 0 1500 0 0 0 0 0 0\n', '700/stat': '700 (sh) S 1 700 700 0 -1 0 0 0 0 0 150 50 0 0 20' }
    let files: Record<string, string> = before
    let now = 0
    const s = new Sampler({ proc: { read: (r) => memProc(files).read(r), pids: () => memProc(files).pids() }, gpu: null, now: () => now })
    s.start(700)
    files = after
    now += 1000
    const row = s.sample()
    expect(row.cpu_busy).toBe(1)
    expect(row.cpu_own).toBe(1)
    expect(row.cpu_foreign).toBe(0)
    // Nothing the fixture /proc lacks is invented: no pressure files, so no pressure.
    expect(row.psi_cpu).toBeNull()
    // The reading at stop, after the run exited: its own share is unknown, not zero.
    files = { ...after, stat: 'cpu  1300 0 0 3100 0 0 0 0 0 0\ncpu0 650 0 0 1550 0 0 0 0 0 0\ncpu1 650 0 0 1550 0 0 0 0 0 0\n', '700/stat': '' }
    now += 1000
    expect(s.sample()).toMatchObject({ cpu_busy: 0.5, cpu_own: null, cpu_foreign: null })
  })

  it('reads the two nvidia-smi streams of a stand-in script, and stops them', async () => {
    const gpu = nvidiaSmi(path.join(FIX, 'nvidia-smi.sh'), 1000)!
    for (let i = 0; i < 100 && (!gpu.totals() || gpu.procs().size < 2); i++) await new Promise((r) => setTimeout(r, 20))
    expect(gpu.totals()).toEqual({ util: 94, memUsed: null, memTotal: null, temp: 74 })
    expect(gpu.procs().get(4250)).toEqual({ sm: 5, fb: 812 })
    gpu.stop()
    expect(gpu.totals()).toBeNull()
    expect(nvidiaSmi('none')).toBeNull()
  })

  it('samples on a timer, shifts offsets to the run start, and is off at sample_ms 0', async () => {
    let now = 10_000
    const s = startSampling(100, { proc: memProc({}), gpu: null, now: () => now })
    s.attach(1)
    now += 250
    await new Promise((r) => setTimeout(r, 250))
    const rows = s.stop(9_500)
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows.at(-1)!.offset_ms).toBe(750)
    expect(startSampling(0).stop()).toEqual([])
  })

  it('prints one load line with the foreign share, or says it was not measured', () => {
    const row = (cpuForeign: number | null): Sample => ({ ...empty(1000), cpu_busy: 0.7, cpu_foreign: cpuForeign, psi_cpu: 0.06, psi_mem: 0.001, gpu_util: 0.96, gpu_util_foreign: 0.9 })
    expect(loadLine(summarize([row(0.4), row(0.2)], 1000))).toBe('load: CPU 70% (foreign 30%), CPU pressure 6%, GPU 96% (foreign 90%) (mean of 2 samples, every 1000 ms)')
    expect(loadLine(summarize([{ ...row(null), gpu_util: null, gpu_util_foreign: null }], 1000))).toBe('load: CPU 70% (foreign not measured), CPU pressure 6% (mean of 1 samples, every 1000 ms)')
    expect(loadLine(summarize([empty(1)], 1000))).toBe('load: nothing measurable on this host (1 samples)')
  })

  it('lists what this machine can sample for doctor', () => {
    const caps = capabilities(procReader(path.join(FIX, 'proc-0')), 'none')
    expect(caps.find((c) => c.metric.startsWith('CPU, memory and IO pressure'))!.ok).toBe(true)
    expect(caps.find((c) => c.metric.startsWith('GPU'))).toMatchObject({ ok: false, why: 'BBYU_NVIDIA_SMI=none' })
    expect(capabilities(procReader(path.join(FIX, 'empty-proc')), 'none').every((c) => !c.ok)).toBe(true)
    expect(procReader(path.join(FIX, 'no-such-dir')).pids()).toEqual([])
    expect(capabilities(procReader(path.join(FIX, 'proc-0')), path.join(FIX, 'nvidia-smi.sh')).find((c) => c.metric.startsWith('GPU'))!.ok).toBe(true)
    expect(capabilities(procReader(path.join(FIX, 'proc-0')), 'no-such-gpu-tool').find((c) => c.metric.startsWith('GPU'))!.why).toBe('no-such-gpu-tool not on PATH')
  })

  it('reads the GPU utilisation now for the A/B gate, and null without the tool', () => {
    expect(gpuUtilNow(path.join(FIX, 'nvidia-smi.sh'))).toBe(94)
    expect(gpuUtilNow('none')).toBeNull()
    expect(gpuUtilNow(path.join(FIX, 'no-such-tool'))).toBeNull()
  })

  it('runs no real nvidia-smi and reads no real /proc in tests', () => {
    expect(process.env.BBYU_NVIDIA_SMI).toBe('none')
    expect(process.env.BBYU_PROC_ROOT).toBe(path.join(FIX, 'empty-proc'))
  })
})

describe('per-test windows', () => {
  const run: RunLoad = {
    id: 1,
    startedAt: 100_000,
    sampleMs: 1000,
    loadBefore: null,
    summary: { sample_ms: 1000, samples: 10, metrics: { cpu_foreign: { mean: 0.5, p95: 0.9, max: 0.9, n: 10 } } },
    samples: Array.from({ length: 10 }, (_, i) => ({ ...empty((i + 1) * 1000), cpu_foreign: i / 10 })),
  }

  it('takes the mean of the samples in the window, padded by a period', () => {
    // Starts 2.5 s in, runs 3 s: the window is 1.5 s to 6.5 s, samples at 2..6 s (0.1..0.5).
    expect(windowValue(run, 'cpu_foreign', { start: 102_500, seconds: 3 })).toEqual({ value: expect.closeTo(0.3, 10), source: 'window' })
  })

  it('marks a 200 ms test coarse and reads the nearest sample', () => {
    expect(windowValue(run, 'cpu_foreign', { start: 104_900, seconds: 0.2 })).toEqual({ value: 0.4, source: 'coarse' })
  })

  it('falls back to the run summary without a start time, and is null across a gap', () => {
    expect(windowValue(run, 'cpu_foreign', { start: null, seconds: 3 })).toEqual({ value: 0.5, source: 'run' })
    const gappy = { ...run, samples: run.samples.filter((s) => s.offset_ms < 3000 || s.offset_ms > 8000) }
    expect(windowValue(gappy, 'cpu_foreign', { start: 102_000, seconds: 6 }).value).toBeNull()
    expect(windowValue(run, 'gpu_util', { start: 102_500, seconds: 3 }).value).toBeNull()
  })
})

describe('start times', () => {
  it('reads Playwright startTime, the shim attribute, and a JUnit timestamp plus the case times before', () => {
    const pw = parsePlaywrightJson(
      JSON.stringify({ suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: [{ title: 'x', tests: [{ projectName: 'p', results: [{ status: 'passed', duration: 5, retry: 0, startTime: '2026-12-21T05:00:00.250Z' }] }] }] }] }),
      'web',
    )
    expect(pw[0]!.startMs).toBe(Date.parse('2026-12-21T05:00:00.250Z'))
    const xml = `<testsuites><testsuite name="s" timestamp="2026-12-19T20:51:49"><testcase name="a" classname="s" file="a.gd" time="2.5"/><testcase name="b" classname="s" file="a.gd" time="1"/></testsuite>
      <testsuite name="ex"><testcase name="c" file="c.exs" time="0.1" bbyu-start-ms="1797850003072"/></testsuite></testsuites>`
    const r = parseJunit(xml, { suite: 'u' }).results
    const local = new Date(2026, 11, 19, 20, 51, 49).getTime()
    expect(r.map((x) => x.startMs)).toEqual([local, local + 2500, 1797850003072])
    expect(parseStamp('2026-12-19T20:51:49Z')).toBe(Date.UTC(2026, 11, 19, 20, 51, 49))
    expect(parseStamp('2026-12-19T20:51:49+0100')).toBe(Date.UTC(2026, 11, 19, 19, 51, 49))
    expect(parseStamp('not a time')).toBeNull()
  })

  it('drops start times outside the run, a clock or zone that is not this one', () => {
    const rs: TestResult[] = [{ suite: 'u', file: 'a', case: 'a', status: 'passed', seconds: 1, attempt: 1, startMs: 5_000 }]
    expect(checkStarts(rs, 4_000, 9_000)).toEqual({ results: rs, dropped: 0 })
    expect(checkStarts(rs, 4_000_000, 9_000_000).results[0]!.startMs).toBeUndefined()
  })
})

/**
 * Runs of one flaky test `a` with load samples: `fail` failing then `pass`
 * passing runs, each sampled every second for 10 s with the values `sample`
 * gives, `a` starting 2 s in and running 4 s. Returns the subject.
 */
function flakyRuns(store: Store, o: { fail: number; pass: number; sample: (failing: boolean, i: number) => Partial<Sample>; keep?: number }): LoadSubject[] {
  const failRuns: number[] = []
  const passRuns: number[] = []
  for (let i = 0; i < o.fail + o.pass; i++) {
    const failing = i < o.fail
    const startedAt = 1_000_000 + i * 60_000
    const id = store.recordRun({ suite: 'unit', startedAt, status: failing ? 'failed' : 'passed', treeHash: 't' }, [
      { suite: 'unit', file: 'test/a_test.exs', case: 'a', status: failing ? 'failed' : 'passed', seconds: 4, attempt: 1, startMs: startedAt + 2000, ...(failing ? { message: 'a failed' } : {}) },
    ])
    store.recordSamples(id, 1000, Array.from({ length: 10 }, (_, k) => ({ ...empty((k + 1) * 1000), ...o.sample(failing, i) })), o.keep ?? 200)
    ;(failing ? failRuns : passRuns).push(id)
  }
  return [{ key: 'test/a_test.exs › a', kind: 'test', tests: ['test/a_test.exs › a'], failRuns, passRuns }]
}

describe('load against flakes', () => {
  it('calls a test that fails under high foreign GPU load gpu-associated, with its tercile table and a confirm command', () => {
    const store = new Store(tempDir())
    const subjects = flakyRuns(store, {
      fail: 8,
      pass: 12,
      sample: (failing, i) => ({ gpu_util_foreign: failing ? 0.8 + (i % 4) * 0.05 : 0.05 + (i % 6) * 0.05, gpu_util: failing ? 0.9 : 0.4, cpu_foreign: 0.1 + (i % 3) * 0.1 }),
    })
    const r = analyzeLoad(store, 'unit', subjects, [], LOAD)
    const s = r.subjects[0]!
    expect(s.verdict).toBe('gpu-associated')
    expect(s.metric).toBe('gpu_util_foreign')
    const m = s.metrics.find((x) => x.metric === 'gpu_util_foreign')!
    expect(m).toMatchObject({ auc: 1, low: 1, high: 1, associated: true, threshold: { at: 0.8, failsAbove: 8, passesAbove: 0 } })
    expect(s.metrics.find((x) => x.metric === 'cpu_foreign')!.associated).toBe(false)
    expect(s.sources).toEqual({ window: 20, coarse: 0, run: 0 })
    const text = formatLoad(r)
    expect(text).toContain('  test/a_test.exs › a: gpu-associated')
    expect(text).toMatch(/foreign GPU utilisation: AUC 1\.00 \[1\.00–1\.00\], Holm p < 0\.001 over 8 failing and 12 passing observations: an association, not a proven cause; fails mostly at ≥ 80% \(8 of 8 failures, 0 of 12 passes\)/)
    expect(text).toMatch(/by tercile: ≤ \d+%: 0\/\d+ .* · > \d+%: \d+\/\d+ \(\d+% \[\d+%–\d+%\]\)/)
    expect(text).toContain("confirm the association: a reduced-hardware sweep (a busy GPU) of 'test/a_test.exs:a', which byu-2ef.32 adds")
    // Every association line carries the word and a confirm command.
    for (const l of text.split('\n').filter((x) => /AUC \d/.test(x))) expect(l).toContain('an association')
    store.close()
  })

  it('calls failures spread evenly over the load not associated', () => {
    const store = new Store(tempDir())
    const subjects = flakyRuns(store, { fail: 6, pass: 12, sample: (_f, i) => ({ gpu_util_foreign: (i % 3) / 3, cpu_foreign: ((i + 1) % 3) / 3 }) })
    const s = analyzeLoad(store, 'unit', subjects, [], LOAD).subjects[0]!
    expect(s.verdict).toBe('not associated')
    expect(s.confirm).toBeNull()
    expect(formatLoad(analyzeLoad(store, 'unit', subjects, [], LOAD))).not.toContain('confirm the association')
    store.close()
  })

  it('gives no verdict with two failing observations: too few', () => {
    const store = new Store(tempDir())
    const subjects = flakyRuns(store, { fail: 2, pass: 10, sample: (failing) => ({ gpu_util_foreign: failing ? 0.95 : 0.05 }) })
    const s = analyzeLoad(store, 'unit', subjects, [], LOAD).subjects[0]!
    expect(s.verdict).toBeNull()
    expect(s.tooFew).toEqual({ fail: 2, pass: 10, needs: 3 })
    const text = formatLoad(analyzeLoad(store, 'unit', subjects, [], LOAD))
    expect(text).toContain('a: no verdict')
    expect(text).toContain('too few observations: has 2 failing and 10 passing with samples, needs 3 of each')
    store.close()
  })

  it('does not call a test that fails when its own run saturates the CPU associated with foreign load', () => {
    const store = new Store(tempDir())
    const subjects = flakyRuns(store, { fail: 8, pass: 12, sample: (failing, i) => ({ cpu_busy: failing ? 0.98 : 0.3 + (i % 3) * 0.05, cpu_own: failing ? 0.97 : 0.29 + (i % 3) * 0.05, cpu_foreign: 0.01 }) })
    const s = analyzeLoad(store, 'unit', subjects, [], LOAD).subjects[0]!
    expect(s.verdict).toBe('not associated')
    expect(s.metrics.find((x) => x.metric === 'cpu_busy')!.associated).toBe(true)
    expect(s.ownOnly).toEqual(['total CPU busy'])
    expect(formatLoad(analyzeLoad(store, 'unit', subjects, [], LOAD))).toContain('load the run makes itself, not foreign load, so no verdict rests on it')
    store.close()
  })

  it('says not measured when no run was sampled', () => {
    const store = new Store(tempDir())
    const id = store.recordRun({ suite: 'unit', startedAt: 1, status: 'failed' }, [])
    const s = analyzeLoad(store, 'unit', [{ key: 'x', kind: 'test', tests: ['x'], failRuns: [id], passRuns: [] }], [], LOAD).subjects[0]!
    expect(s.verdict).toBe('not measured')
    expect(s.notMeasured).toEqual(['cpu', 'gpu', 'memory'])
    store.close()
  })

  it('records load-sensitive for the test and prints the suite rate by tercile through bbyu flakes --load', async () => {
    const root = tempDir()
    const store = new Store(root)
    flakyRuns(store, { fail: 8, pass: 12, sample: (failing, i) => ({ gpu_util_foreign: failing ? 0.85 : 0.1 + (i % 4) * 0.05 }) })
    const r = analyzeFlakes(store, 'unit', { clusterDistance: 0.5, load: LOAD })
    expect(r.flaky[0]!.conditions[0]!.text).toMatch(/^gpu-associated: foreign GPU utilisation: AUC 1\.00 .*an association, not a proven cause.*; confirm: a reduced-hardware sweep/)
    recordFlakes(store, r)
    expect(store.db.prepare("SELECT subject, value, message FROM findings WHERE rule='load-sensitive'").all()).toEqual([
      { subject: 'unit:test/a_test.exs › a', value: 1, message: 'gpu-associated (foreign GPU utilisation, AUC 1.00 [1.00–1.00]): an association, not a proven cause' },
    ])
    store.close()
    const out = await bbyu(root, 'flakes', '--load')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('unit: load against flakes (associations, not proven causes')
    expect(out.stdout).toMatch(/suite flaky run rate by foreign GPU utilisation: ≤ \d+%: 0\/\d+/)
    const json = JSON.parse((await bbyu(root, 'flakes', '--load', '--json', '--suite', 'unit')).stdout) as { load: { subjects: { verdict: string }[] } }
    expect(json.load.subjects[0]!.verdict).toBe('gpu-associated')
    expect('load' in (JSON.parse((await bbyu(root, 'flakes', '--json', '--suite', 'unit')).stdout) as object)).toBe(false)
  })

  it('calls a test that fails while its own quota throttles it cpu-associated: throttled share is a metric of its own limit', async () => {
    const root = tempDir()
    const store = new Store(root)
    flakyRuns(store, { fail: 4, pass: 9, sample: (failing, i) => ({ throttled: failing ? 0.45 + (i % 2) * 0.1 : 0.02 + (i % 3) * 0.02, cpu_foreign: 0.05 }) })
    const r = analyzeFlakes(store, 'unit', { clusterDistance: 0.5, load: LOAD })
    expect(r.load!.subjects[0]!.verdict).toBe('cpu-associated')
    const m = r.load!.subjects[0]!.metrics.find((x) => x.metric === 'throttled')!
    expect(m).toMatchObject({ scope: 'limit', associated: true, threshold: { failsAbove: 4, passesAbove: 0 } })
    store.close()
    const out = await bbyu(root, 'flakes', '--load')
    // Failed in 4 of 4 windows with more than 40% throttled, passed in 9 of 9 below.
    expect(out.stdout).toMatch(/throttled share \(CPU periods its quota throttled\): AUC 1\.00 .* over 4 failing and 9 passing observations: an association, not a proven cause; fails mostly at ≥ 4\d% \(4 of 4 failures, 0 of 9 passes\)/)
  })

  it('reads the run’s own cgroup: throttled share per period, memory over its limit, own pressure, and the totals at exit', () => {
    const dir = tempDir()
    const write = (f: string, text: string) => writeFileSync(path.join(dir, f), text)
    write('memory.max', String(256 * 1024 * 1024) + '\n')
    write('memory.events', 'low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\n')
    write('cpu.pressure', 'some avg10=40.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')
    const step = (periods: number, throttled: number, usec: number, mem: number) => {
      write('cpu.stat', `usage_usec ${periods * 90_000}\nuser_usec 1\nsystem_usec 1\nnr_periods ${periods}\nnr_throttled ${throttled}\nthrottled_usec ${usec}\n`)
      write('memory.current', String(mem * 1024 * 1024))
      write('memory.peak', String((mem + 10) * 1024 * 1024))
    }
    const g = new CgroupReadings(fileCgroup(dir))
    step(10, 2, 50_000, 100)
    expect(g.sample()).toMatchObject({ throttled: null, cg_mem_mb: 100, cg_mem_frac: 0.3906, psi_cpu_own: 0.4, psi_mem_own: null })
    step(20, 10, 450_000, 128)
    expect(g.sample()).toMatchObject({ throttled: 0.8, throttled_ms: 400, cg_mem_mb: 128, cg_mem_frac: 0.5 })
    expect(g.totals()).toEqual({ via: 'host', where: dir, throttledShare: 0.5, memPeakMb: 138, memMaxMb: 256, oomKills: 1, cpuSeconds: 1.8 })
    // The exec fallback reads every few samples, and one exec's output holds every file.
    expect(parseExecDump('@@cpu.stat\nnr_periods 4\nnr_throttled 1\n@@memory.current\n@@memory.max\nmax\n').get('cpu.stat')).toBe('nr_periods 4\nnr_throttled 1\n')
    expect(execCgroup('docker', 'abc', 1000).every).toBe(2)
    expect(execCgroup('docker', 'abc', 100).every).toBe(20)
  })

  it('finds a host run’s own scope through /proc/<pid>/cgroup, and leaves bbyu’s own cgroup alone', () => {
    const procDir = tempDir()
    const cg = tempDir()
    mkdirSync(path.join(procDir, 'self'))
    writeFileSync(path.join(procDir, 'self', 'cgroup'), '0::/user.slice/session.scope\n')
    for (const [pid, ppid, group] of [[100, 1, '/user.slice/session.scope'], [101, 100, '/user.slice/run-7.scope']] as const) {
      mkdirSync(path.join(procDir, String(pid)))
      writeFileSync(path.join(procDir, String(pid), 'stat'), `${pid} (sh) S ${ppid} 100 100 0 -1 0 0 0 0 0 1 1 0 0`)
      writeFileSync(path.join(procDir, String(pid), 'cgroup'), `0::${group}\n`)
    }
    mkdirSync(path.join(cg, 'user.slice', 'run-7.scope'), { recursive: true })
    writeFileSync(path.join(cg, 'user.slice', 'run-7.scope', 'cpu.stat'), 'usage_usec 5000000\nnr_periods 0\nnr_throttled 0\nthrottled_usec 0\n')
    writeFileSync(path.join(cg, 'user.slice', 'run-7.scope', 'memory.current'), String(64 * 1024 * 1024))
    const s = new Sampler({ proc: procReader(procDir), gpu: null, now: () => 0, cgroupRoot: cg })
    s.start(100)
    expect(s.sample().cg_mem_mb).toBe(64)
    expect(s.cgroup!.totals()).toMatchObject({ throttledShare: 0, cpuSeconds: 5 })
    expect(cgroupOf(procReader(procDir), 'self')).toBe('/user.slice/session.scope')
  })

  it('computes terciles with Wilson intervals and the Youden cut', () => {
    const rows = terciles([7, 8, 9], [1, 2, 3, 4, 5, 6])
    expect(rows.map((r) => [r.fails, r.n])).toEqual([
      [0, 3],
      [0, 3],
      [3, 3],
    ])
    expect(rows[2]!.interval.low).toBeCloseTo(0.4385, 3)
    // At 5 and at 7, J is 2/3: a tie keeps the lower cut, which catches every failure.
    expect(youden([5, 7, 9], [1, 2, 6])).toEqual({ at: 5, failsAbove: 3, passesAbove: 1 })
    expect(youden([5, 7, 9], [1, 2, 6, 6.5])).toEqual({ at: 7, failsAbove: 2, passesAbove: 0 })
  })
})

describe('sampling outside bbyu, and retention', () => {
  it('bbyu sample writes a file that ingest --samples attaches to the run', async () => {
    const root = tempDir()
    const r = await bbyu(root, 'suite', 'sample', '--out', 'load/samples.json', '--every', '100', '--', process.execPath, '-e', 'setTimeout(() => console.log("done"), 350)')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('done\n')
    expect(r.stderr).toMatch(/^bbyu suite sample: \d+ samples every 100 ms into load\/samples\.json; the command exited 0/)
    const file = JSON.parse(readFileSync(path.join(root, 'load/samples.json'), 'utf8')) as { version: number; samples: unknown[]; started_at: number }
    expect(file.version).toBe(1)
    expect(file.samples.length).toBeGreaterThanOrEqual(3)

    writeFileSync(path.join(root, 'junit.xml'), '<testsuites><testsuite name="s"><testcase name="a" classname="s" file="a.exs" time="0.1"/></testsuite></testsuites>')
    const ing = await bbyu(root, 'ingest', 'junit.xml', '--suite', 'ci', '--format', 'junit', '--samples', 'load/samples.json')
    expect(ing.code).toBe(0)
    expect(ing.stdout).toContain('load: nothing measurable on this host')
    const store = new Store(root)
    const run = store.runs('ci')[0]!
    expect(run.started_at).toBe(file.started_at)
    expect(store.samples(run.id).length).toBe(file.samples.length)
    expect(run.sample_ms).toBe(100)
    store.close()

    expect((await bbyu(root, 'sample', '--out', 'x.json', '--every', '100', '--', process.execPath, '-e', 'process.exit(3)')).code).toBe(3)
    expect((await bbyu(root, 'sample', '--out', 'x.json')).code).toBe(2)
    const missing = await bbyu(root, 'sample', '--out', 'x.json', '--', path.join(root, 'no-such-command'))
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('could not run')
    writeFileSync(path.join(root, 'notjson.json'), 'samples?')
    expect((await bbyu(root, 'ingest', 'junit.xml', '--suite', 'ci', '--format', 'junit', '--samples', 'notjson.json')).stderr).toContain('not a samples file')
    writeFileSync(path.join(root, 'nofields.json'), '{"version": 1}')
    expect((await bbyu(root, 'ingest', 'junit.xml', '--suite', 'ci', '--format', 'junit', '--samples', 'nofields.json')).stderr).toContain('needs started_at, sample_ms and samples')
    writeFileSync(path.join(root, 'bad.json'), '{"version": 9}')
    const bad = await bbyu(root, 'ingest', 'junit.xml', '--suite', 'ci', '--format', 'junit', '--samples', 'bad.json')
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain('samples file version 9, this bbyu reads version 1')
  })

  it('drops sample rows beyond keep_runs and keeps the summaries', () => {
    const store = new Store(tempDir())
    flakyRuns(store, { fail: 1, pass: 2, keep: 2, sample: () => ({ cpu_busy: 0.5 }) })
    const runs = store.runs('unit').sort((a, b) => a.id - b.id)
    expect(runs.map((r) => store.samples(r.id).length)).toEqual([0, 10, 10])
    expect(runs.map((r) => (JSON.parse(r.load_summary!) as { metrics: { cpu_busy: { mean: number } } }).metrics.cpu_busy.mean)).toEqual([0.5, 0.5, 0.5])
    store.close()
  })

  it('bbyu run samples the run and prints a load line', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'run', 'toy')
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/\n  load: nothing measurable on this host \(\d+ samples\)\n/)
    const store = new Store(root)
    expect(store.runs('toy')[0]!.sample_ms).toBe(1000)
    store.close()
  })
})
