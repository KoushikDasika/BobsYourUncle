/**
 * The load sampler (docs/FLAKINESS.md 14.1): while a suite runs, read the
 * host's CPU, pressure, memory and GPU every `load.sample_ms`, and split CPU
 * and GPU into the run's own process tree and everything else (foreign).
 *
 * Every reader is injected. `BBYU_PROC_ROOT` points the /proc reader at
 * another directory and `BBYU_NVIDIA_SMI` names the GPU tool (`none` for no
 * GPU), so bbyu's own tests never read the real /proc or run nvidia-smi.
 * A value that was not measured is null, never zero.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** One reading. Fractions are 0 to 1; GPU memory is in MB. */
export interface Sample {
  offset_ms: number
  cpu_busy: number | null
  cpu_own: number | null
  cpu_foreign: number | null
  psi_cpu: number | null
  psi_mem: number | null
  psi_io: number | null
  run_queue: number | null
  mem_avail_mb: number | null
  gpu_util: number | null
  gpu_util_own: number | null
  gpu_util_foreign: number | null
  gpu_mem_mb: number | null
  gpu_mem_own_mb: number | null
  gpu_mem_foreign_mb: number | null
  gpu_mem_total_mb: number | null
  gpu_temp: number | null
}

export type Metric = Exclude<keyof Sample, 'offset_ms'>

export const METRICS: readonly Metric[] = [
  'cpu_busy',
  'cpu_own',
  'cpu_foreign',
  'psi_cpu',
  'psi_mem',
  'psi_io',
  'run_queue',
  'mem_avail_mb',
  'gpu_util',
  'gpu_util_own',
  'gpu_util_foreign',
  'gpu_mem_mb',
  'gpu_mem_own_mb',
  'gpu_mem_foreign_mb',
  'gpu_mem_total_mb',
  'gpu_temp',
]

/** Reads files under a /proc root. */
export interface ProcReader {
  read(rel: string): string | null
  /** Process ids present. */
  pids(): number[]
}

export function procReader(root = process.env.BBYU_PROC_ROOT ?? '/proc'): ProcReader {
  return {
    read: (rel) => {
      try {
        return readFileSync(path.join(root, rel), 'utf8')
      } catch {
        return null
      }
    },
    pids: () => {
      try {
        return readdirSync(root)
          .filter((d) => /^\d+$/.test(d))
          .map(Number)
      } catch {
        return []
      }
    },
  }
}

/** GPU totals and per-process use, from long-lived nvidia-smi streams. */
export interface GpuSource {
  totals(): GpuTotals | null
  /** Per process: SM utilisation (percent) and frame-buffer memory (MB), from the latest period. */
  procs(): Map<number, { sm: number | null; fb: number | null }>
  stop(): void
}

export interface GpuTotals {
  util: number | null
  memUsed: number | null
  memTotal: number | null
  temp: number | null
}

const num = (s: string | undefined): number | null => {
  const v = Number((s ?? '').trim())
  return s === undefined || s.trim() === '' || !Number.isFinite(v) ? null : v
}

/** `94, [N/A], [N/A], 74` from `--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`. */
export function parseGpuLine(line: string): GpuTotals | null {
  const f = line.split(',')
  if (f.length < 4) return null
  const [util, memUsed, memTotal, temp] = f.map(num)
  return { util: util ?? null, memUsed: memUsed ?? null, memTotal: memTotal ?? null, temp: temp ?? null }
}

/** Reads `nvidia-smi pmon -s um` lines: the header names the columns, each row is one process in one period. */
export class PmonParser {
  private cols: string[] = []
  readonly rows = new Map<number, { sm: number | null; fb: number | null; seq: number }>()
  private seq = 0

  line(raw: string) {
    const l = raw.trim()
    if (!l) return
    if (l.startsWith('#')) {
      const names = l.slice(1).trim().split(/\s+/)
      if (names.includes('pid')) {
        this.cols = names
        this.seq++
      }
      return
    }
    const f = l.split(/\s+/)
    const at = (name: string) => (this.cols.indexOf(name) >= 0 ? f[this.cols.indexOf(name)] : undefined)
    const pid = num(at('pid'))
    if (pid === null) return
    const val = (name: string) => (at(name) === '-' ? null : num(at(name)))
    this.rows.set(pid, { sm: val('sm'), fb: val('fb'), seq: this.seq })
  }

  /** Processes seen in the latest two header periods: pmon prints a row per process per period. */
  current(): Map<number, { sm: number | null; fb: number | null }> {
    const out = new Map<number, { sm: number | null; fb: number | null }>()
    for (const [pid, r] of this.rows) if (r.seq >= this.seq - 1) out.set(pid, { sm: r.sm, fb: r.fb })
    return out
  }
}

/** Start the two nvidia-smi streams, or null when the tool is absent (`BBYU_NVIDIA_SMI=none`, or not on PATH). */
export function nvidiaSmi(bin = process.env.BBYU_NVIDIA_SMI ?? 'nvidia-smi', periodMs = 1000): GpuSource | null {
  if (bin === 'none' || bin === '') return null
  const secs = String(Math.max(1, Math.round(periodMs / 1000)))
  let totals: GpuTotals | null = null
  let lastAt = Date.now()
  let alive = true
  // A stream that died or went quiet for three periods is not measured, not its last value.
  const fresh = () => alive && Date.now() - lastAt <= 3 * Math.max(periodMs, 1000)
  const pmon = new PmonParser()
  const children: ChildProcess[] = []
  const stream = (args: string[], onLine: (l: string) => void) => {
    // A missing tool is an 'error' event, not a throw.
    const child: ChildProcess = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    child.on('error', () => (alive = false))
    child.on('exit', () => (alive = false))
    let buf = ''
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      buf += d
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const l of lines) onLine(l)
    })
    children.push(child)
  }
  stream(['--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits', '-l', secs], (l) => {
    const t = parseGpuLine(l)
    if (t) {
      totals = t
      lastAt = Date.now()
    }
  })
  stream(['pmon', '-s', 'um', '-d', secs], (l) => pmon.line(l))
  return {
    totals: () => (fresh() ? totals : null),
    procs: () => (fresh() ? pmon.current() : new Map()),
    stop: () => {
      alive = false
      for (const c of children) c.kill('SIGTERM')
    },
  }
}

/** `cpu  user nice system idle iowait irq softirq steal ...`: busy and total jiffies, and the core count. */
export function parseStat(text: string): { busy: number; total: number; cores: number } | null {
  const lines = text.split('\n')
  const f = lines[0]?.split(/\s+/)
  if (f?.[0] !== 'cpu') return null
  const v = f.slice(1, 9).map(Number)
  if (v.length < 4 || v.some((x) => !Number.isFinite(x))) return null
  const total = v.reduce((a, b) => a + b, 0)
  const idle = v[3]! + (v[4] ?? 0)
  return { busy: total - idle, total, cores: lines.filter((l) => /^cpu\d+\s/.test(l)).length }
}

/** `some avg10=12.49 ...` as a fraction. */
export function parsePressure(text: string | null): number | null {
  const m = /^some\s+avg10=([\d.]+)/m.exec(text ?? '')
  return m ? Math.round(Number(m[1]) * 100) / 10_000 : null
}

/** The running count of `/proc/loadavg` (`13.02 10.94 10.48 30/2687 2884651`). */
export function parseRunQueue(text: string | null): number | null {
  const m = /^\S+\s+\S+\s+\S+\s+(\d+)\//.exec(text ?? '')
  return m ? Number(m[1]) : null
}

export function parseMemAvailable(text: string | null): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text ?? '')
  return m ? Math.round(Number(m[1]) / 1024) : null
}

/** A `/proc/<pid>/stat` line: parent, process group, and CPU ticks of the process and its reaped children. */
export function parseProcStat(text: string | null): { ppid: number; pgrp: number; ticks: number } | null {
  if (!text) return null
  const close = text.lastIndexOf(')')
  if (close < 0) return null
  const f = text.slice(close + 2).trim().split(/\s+/)
  // After the command: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime.
  const n = (i: number) => Number(f[i])
  if (f.length < 15) return null
  return { ppid: n(1), pgrp: n(2), ticks: n(11) + n(12) + n(13) + n(14) }
}

/** The run's process tree: its process group and every descendant, with their CPU ticks. */
export function ownTree(proc: ProcReader, root: number): { pids: Set<number>; ticks: number } {
  const stats = new Map<number, { ppid: number; pgrp: number; ticks: number }>()
  for (const pid of proc.pids()) {
    const s = parseProcStat(proc.read(`${pid}/stat`))
    if (s) stats.set(pid, s)
  }
  const pids = new Set<number>()
  for (const [pid, s] of stats) if (pid === root || s.pgrp === root) pids.add(pid)
  // Descendants that left the group (a browser that calls setsid) still count.
  for (let grew = true; grew; ) {
    grew = false
    for (const [pid, s] of stats) {
      if (!pids.has(pid) && pids.has(s.ppid)) {
        pids.add(pid)
        grew = true
      }
    }
  }
  let ticks = 0
  for (const pid of pids) ticks += stats.get(pid)!.ticks
  return { pids, ticks }
}

export interface SamplerOptions {
  proc: ProcReader
  gpu: GpuSource | null
  now: () => number
  /** Clock ticks per second of /proc/<pid>/stat (`getconf CLK_TCK`, 100 on Linux). */
  clkTck?: number
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
const round = (x: number | null, d = 4) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d)

/** Takes readings on demand; the timer that calls it is `startSampling`'s. */
export class Sampler {
  private readonly o: SamplerOptions
  private t0 = 0
  private root: number | null = null
  private last: { at: number; stat: ReturnType<typeof parseStat>; own: number | null } | null = null
  readonly samples: Sample[] = []

  constructor(o: SamplerOptions) {
    this.o = o
  }

  /** Begin: the first reading is the baseline for the CPU deltas, not a sample. */
  start(rootPid: number | null) {
    this.root = rootPid
    this.t0 = this.o.now()
    this.last = { at: this.t0, stat: parseStat(this.o.proc.read('stat') ?? ''), own: rootPid === null ? null : ownTree(this.o.proc, rootPid).ticks }
  }

  /** CPU busy over the period since the last reading, and the share the run's own tree used. */
  private cpu(at: number, tree: { pids: Set<number>; ticks: number } | null): { busy: number | null; own: number | null } {
    const stat = parseStat(this.o.proc.read('stat') ?? '')
    const prev = this.last
    this.last = { at, stat, own: tree?.ticks ?? null }
    if (!prev?.stat || !stat || stat.total <= prev.stat.total) return { busy: null, own: null }
    const busy = clamp01((stat.busy - prev.stat.busy) / (stat.total - prev.stat.total))
    const secs = (at - prev.at) / 1000
    // An empty tree: the run has exited (the reading taken at stop), so its own share is unknown, not zero.
    const own = tree?.pids.size && prev.own !== null && secs > 0 && stat.cores > 0 ? clamp01(Math.max(0, tree.ticks - prev.own) / (this.o.clkTck ?? 100) / (secs * stat.cores)) : null
    return { busy, own }
  }

  /** GPU totals, and the own share: the processes of the run's tree in nvidia-smi pmon. */
  private gpu(tree: { pids: Set<number> } | null): Pick<Sample, 'gpu_util' | 'gpu_util_own' | 'gpu_util_foreign' | 'gpu_mem_mb' | 'gpu_mem_own_mb' | 'gpu_mem_foreign_mb' | 'gpu_mem_total_mb' | 'gpu_temp'> {
    const gpu = this.o.gpu?.totals() ?? null
    if (!gpu) return { gpu_util: null, gpu_util_own: null, gpu_util_foreign: null, gpu_mem_mb: null, gpu_mem_own_mb: null, gpu_mem_foreign_mb: null, gpu_mem_total_mb: null, gpu_temp: null }
    const procs = this.o.gpu!.procs()
    const mine = [...procs].filter(([pid]) => tree?.pids.has(pid)).map(([, p]) => p)
    const sum = (xs: (number | null)[]) => xs.reduce<number>((a, b) => a + (b ?? 0), 0)
    const utilOwn = tree?.pids.size ? Math.min(100, sum(mine.map((p) => p.sm))) : null
    // On unified-memory GPUs memory.used reads [N/A]; the processes' own frame buffers add up to it.
    const memUsed = gpu.memUsed ?? (procs.size ? sum([...procs.values()].map((p) => p.fb)) : null)
    const memOwn = tree?.pids.size ? sum(mine.map((p) => p.fb)) : null
    return {
      gpu_util: gpu.util === null ? null : gpu.util / 100,
      gpu_util_own: utilOwn === null ? null : utilOwn / 100,
      gpu_util_foreign: gpu.util === null || utilOwn === null ? null : round(Math.max(0, gpu.util - utilOwn) / 100),
      gpu_mem_mb: memUsed,
      gpu_mem_own_mb: memOwn,
      gpu_mem_foreign_mb: memUsed === null || memOwn === null ? null : Math.max(0, memUsed - memOwn),
      gpu_mem_total_mb: gpu.memTotal,
      gpu_temp: gpu.temp,
    }
  }

  sample(): Sample {
    const at = this.o.now()
    const tree = this.root === null ? null : ownTree(this.o.proc, this.root)
    const { busy, own } = this.cpu(at, tree)
    const s: Sample = {
      offset_ms: at - this.t0,
      cpu_busy: round(busy),
      cpu_own: round(own),
      cpu_foreign: busy === null || own === null ? null : round(Math.max(0, busy - own)),
      psi_cpu: parsePressure(this.o.proc.read('pressure/cpu')),
      psi_mem: parsePressure(this.o.proc.read('pressure/memory')),
      psi_io: parsePressure(this.o.proc.read('pressure/io')),
      run_queue: parseRunQueue(this.o.proc.read('loadavg')),
      mem_avail_mb: parseMemAvailable(this.o.proc.read('meminfo')),
      ...this.gpu(tree),
    }
    this.samples.push(s)
    return s
  }
}

/** One metric over a run. */
export interface MetricSummary {
  mean: number
  p95: number
  max: number
  n: number
}

/** A run's load, kept after its samples are dropped (runs.load_summary). */
export interface LoadSummary {
  sample_ms: number
  samples: number
  metrics: Partial<Record<Metric, MetricSummary>>
}

/** Mean, 95th percentile and maximum of each metric that was measured. */
export function summarize(samples: readonly Sample[], sampleMs: number): LoadSummary {
  const metrics: Partial<Record<Metric, MetricSummary>> = {}
  for (const m of METRICS) {
    const xs = samples.map((s) => s[m]).filter((x): x is number => x !== null && Number.isFinite(x))
    if (!xs.length) continue
    const sorted = [...xs].sort((a, b) => a - b)
    metrics[m] = { mean: round(xs.reduce((a, b) => a + b, 0) / xs.length)!, p95: sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!, max: sorted[sorted.length - 1]!, n: xs.length }
  }
  return { sample_ms: sampleMs, samples: samples.length, metrics }
}

/** `CPU 62% (foreign 30%), CPU pressure 12%, GPU 94% (foreign 94%)`: one line for `bbyu run`. */
export function loadLine(summary: LoadSummary): string {
  const m = summary.metrics
  const pct = (x: number | undefined) => (x === undefined ? '?' : `${Math.round(x * 100)}%`)
  const parts: string[] = []
  // Foreign needs a reading while the run was alive: a run shorter than one period has none.
  const foreign = (x: MetricSummary | undefined) => ` (foreign ${x ? pct(x.mean) : 'not measured'})`
  if (m.cpu_busy) parts.push(`CPU ${pct(m.cpu_busy.mean)}${foreign(m.cpu_foreign)}`)
  if (m.psi_cpu) parts.push(`CPU pressure ${pct(m.psi_cpu.mean)}`)
  if (m.psi_mem && m.psi_mem.mean >= 0.005) parts.push(`memory pressure ${pct(m.psi_mem.mean)}`)
  if (m.gpu_util) parts.push(`GPU ${pct(m.gpu_util.mean)}${foreign(m.gpu_util_foreign)}`)
  if (m.gpu_mem_foreign_mb) parts.push(`GPU memory foreign ${Math.round(m.gpu_mem_foreign_mb.mean)} MB`)
  return parts.length ? `load: ${parts.join(', ')} (mean of ${summary.samples} samples, every ${summary.sample_ms} ms)` : `load: nothing measurable on this host (${summary.samples} samples)`
}

/**
 * Start times outside the run (by more than a minute) mean the report's clock
 * or zone is not this machine's: drop them all, so tests fall back to the run's
 * summary instead of reading the wrong samples.
 */
export function checkStarts<T extends { startMs?: number }>(results: T[], from: number, to: number): { results: T[]; dropped: number } {
  const slack = 60_000
  const bad = results.filter((r) => r.startMs !== undefined && (r.startMs < from - slack || r.startMs > to + slack)).length
  if (!bad) return { results, dropped: 0 }
  return {
    results: results.map(({ startMs: _drop, ...r }) => r as T),
    dropped: bad,
  }
}

export interface Sampling {
  /** The run's process started: from now on its tree is own load. */
  attach(pid: number): void
  /** The samples, with offsets counted from `since` (epoch ms; the run's start). */
  stop(since?: number): Sample[]
}

/** Sample every `periodMs` until stopped. Off (no samples) when `periodMs` is 0. */
export function startSampling(periodMs: number, deps: Partial<SamplerOptions> = {}): Sampling {
  if (periodMs <= 0) return { attach: () => {}, stop: () => [] }
  const now = deps.now ?? (() => Date.now())
  const gpu = deps.gpu === undefined ? nvidiaSmi(undefined, periodMs) : deps.gpu
  const sampler = new Sampler({ proc: deps.proc ?? procReader(), gpu, now, ...(deps.clkTck ? { clkTck: deps.clkTck } : {}) })
  let timer: NodeJS.Timeout | null = null
  let t0: number | null = null
  return {
    attach: (pid) => {
      t0 = now()
      sampler.start(pid)
      timer = setInterval(() => sampler.sample(), periodMs)
      timer.unref()
    },
    stop: (since) => {
      if (timer) {
        clearInterval(timer)
        sampler.sample()
      }
      gpu?.stop()
      const shift = since === undefined || t0 === null ? 0 : t0 - since
      return sampler.samples.map((s) => ({ ...s, offset_ms: s.offset_ms + shift }))
    },
  }
}

/** GPU utilisation now (percent, the busiest GPU), from one nvidia-smi query; null without one. For the A/B gate. */
export function gpuUtilNow(bin = process.env.BBYU_NVIDIA_SMI ?? 'nvidia-smi'): number | null {
  if (bin === 'none' || bin === '') return null
  const r = spawnSync(bin, ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0 || !r.stdout) return null
  const xs = r.stdout.split('\n').map((l) => Number(l.trim())).filter((x) => Number.isFinite(x) && x >= 0)
  return xs.length ? Math.max(...xs) : null
}

/** Which metrics this machine can sample, for `bbyu doctor`. */
export function capabilities(proc: ProcReader = procReader(), gpuBin = process.env.BBYU_NVIDIA_SMI ?? 'nvidia-smi', which: (t: string) => boolean = onPath): { metric: string; ok: boolean; why: string }[] {
  const has = (rel: string) => proc.read(rel) !== null
  const gpu = gpuBin !== 'none' && gpuBin !== '' && which(gpuBin)
  return [
    { metric: 'CPU busy (/proc/stat)', ok: has('stat'), why: has('stat') ? 'readable' : 'no /proc/stat' },
    { metric: 'own and foreign CPU (/proc/<pid>/stat)', ok: proc.pids().length > 0, why: proc.pids().length ? 'readable' : 'no process list' },
    { metric: 'CPU, memory and IO pressure (/proc/pressure)', ok: has('pressure/cpu'), why: has('pressure/cpu') ? 'readable' : 'no /proc/pressure (a kernel without PSI)' },
    { metric: 'run queue (/proc/loadavg)', ok: has('loadavg'), why: has('loadavg') ? 'readable' : 'no /proc/loadavg' },
    { metric: 'available memory (/proc/meminfo)', ok: has('meminfo'), why: has('meminfo') ? 'readable' : 'no /proc/meminfo' },
    { metric: 'GPU utilisation, memory and per-process use (nvidia-smi)', ok: !!gpu, why: gpu ? `${gpuBin} on PATH` : `${gpuBin === 'none' ? 'BBYU_NVIDIA_SMI=none' : `${gpuBin} not on PATH`}` },
  ]
}

function onPath(tool: string): boolean {
  const ok = (p: string) => {
    try {
      accessSync(p, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  return tool.includes('/') ? ok(tool) : (process.env.PATH ?? '').split(path.delimiter).some((d) => d && ok(path.join(d, tool)))
}
