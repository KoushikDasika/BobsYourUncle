/**
 * The container backend (docs/FLAKINESS.md 14.5): a profile becomes one
 * engine command, and a run becomes a container that is created, started
 * attached, inspected and removed.
 *
 * The engine's cgroup holds every controller, so a limit the user's systemd
 * cannot apply (IO, /dev/shm, the process count, the network) applies here,
 * and the container's own cgroup is where the run's evidence is read. Every
 * container carries the label `bbyu.run=<run>`; bbyu removes it on exit, on
 * a timeout and on a signal, and `bbyu repo doctor` lists any that are left.
 *
 * bbyu never adds `--privileged`, the engine's socket, or a mount other than
 * the worktree, the run's own report directory, bbyu's own helper files and
 * the configured mounts. `args` goes through as written.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BbyuConfig, ContainerConfig, ProfileConfig } from '../core/config.js'
import { coreCount, cpuList, ioLimits, parseCpuList } from './limits.js'

export class ContainerError extends Error {
  override name = 'ContainerError'
}

/** The label every container of a run carries. */
export const RUN_LABEL = 'bbyu.run'

/** bbyu's own shipped files (the ExUnit formatter, probe hooks), mounted read-only at the same path. */
export const HELPERS_DIR = fileURLToPath(new URL('../../src', import.meta.url))

/** What the container backend needs to know about the machine; injected by tests. */
export interface ContainerMachine {
  cores: number
  /** Cores this process may run on, lowest first. */
  allowedCores: () => number[]
  /** The block device under a directory, or null. */
  ioDevice: (dir: string) => string | null
  /** The engine lists the CDI device `nvidia.com/gpu=all`. */
  cdiGpu: (engine: string) => boolean
  uid: number
  gid: number
}

/** The cores in `Cpus_allowed_list` of /proc/self/status, or every core when it cannot be read. */
export function allowedCores(cores = os.availableParallelism(), procRoot = process.env.BBYU_PROC_ROOT ?? '/proc'): number[] {
  try {
    const m = /^Cpus_allowed_list:\s*(\S+)/m.exec(readFileSync(path.join(procRoot, 'self', 'status'), 'utf8'))
    const xs = m ? parseCpuList(m[1]!) : []
    if (xs.length) return xs
  } catch {
    /* fall through */
  }
  return Array.from({ length: cores }, (_, i) => i)
}

/** Whether `<engine> info` lists the CDI device for every GPU. */
export function engineListsCdiGpu(engine: string): boolean {
  const r = call(engine, ['info', '--format', '{{json .DiscoveredDevices}}'], 15_000)
  return r.status === 0 && r.stdout.includes('"nvidia.com/gpu=all"')
}

/** A plan for one profile: plain data, so a hunt can store it and replay it. */
export interface ContainerPlan {
  engine: string
  /** The configured image, or the tag bbyu builds. */
  image: string
  build: { context: string; dockerfile: string } | null
  /** An image id every run of this plan uses (`--image`, or pinned by an A/B or a sweep). */
  imageId: string | null
  workdir: string
  /** The limits, as engine flags. */
  limitFlags: string[]
  /** User, init, network, GPU. */
  baseFlags: string[]
  /** Configured mounts, host side relative to the project root. */
  mounts: string[]
  /** Variables passed through by name. */
  envNames: string[]
  args: string[]
  /** What each limit resolved to, for the run record. */
  limits: Record<string, string>
  network: string
}

/** What a profile part became: applied flags for a person, or skipped with the reason. */
export interface Resolution {
  plan: ContainerPlan
  applied: string[]
  skipped: { part: string; reason: string }[]
  /** The CPU share the limits leave, 0 to 1. */
  share: number
}

/** `--cpus` from `cpus` (a quota of that many cores) and `cpu_quota` (percent of one core): the smaller. */
function cpuQuota(spec: ProfileConfig, cores: number): number | null {
  const xs = [spec.cpus === undefined ? null : coreCount(spec.cpus, cores), spec.cpu_quota === undefined ? null : spec.cpu_quota / 100].filter((x): x is number => x !== null)
  return xs.length ? Math.min(...xs) : null
}

function ioParts(spec: ProfileConfig, m: ContainerMachine, dir: string, r: Resolution) {
  const io = ioLimits(spec)
  if (!io) return
  const parts: [string, string | number | undefined][] = [
    ['--device-read-bps', io.read_bps],
    ['--device-write-bps', io.write_bps],
    ['--device-read-iops', io.read_iops],
    ['--device-write-iops', io.write_iops],
  ]
  const dev = m.ioDevice(dir)
  for (const [flag, v] of parts) {
    if (v === undefined) continue
    if (!dev) r.skipped.push({ part: `${flag} ${v}`, reason: `no block device could be named for ${dir} (an overlay, tmpfs or network filesystem)` })
    else add(r, flag.slice(2), [flag, `${dev}:${v}`])
  }
}

function add(r: Resolution, key: string, flags: string[]) {
  r.plan.limitFlags.push(...flags)
  r.plan.limits[key] = flags[flags.length - 1]!
  r.applied.push(flags.join(' '))
}

function cpuParts(spec: ProfileConfig, m: ContainerMachine, r: Resolution) {
  const quota = cpuQuota(spec, m.cores)
  if (quota !== null) {
    add(r, 'cpus', ['--cpus', String(Math.round(quota * 100) / 100)])
    r.share = Math.min(r.share, quota / m.cores)
  }
  if (spec.cpuset !== undefined) {
    const usable = m.allowedCores()
    if (spec.cpuset > usable.length) r.skipped.push({ part: `--cpuset-cpus (${spec.cpuset} cores)`, reason: `only ${usable.length} cores are usable here (${cpuList(usable)})` })
    else {
      add(r, 'cpuset-cpus', ['--cpuset-cpus', cpuList(usable.slice(0, spec.cpuset))])
      r.share = Math.min(r.share, spec.cpuset / m.cores)
    }
  }
}

function gpuFlags(spec: ProfileConfig, cc: ContainerConfig, m: ContainerMachine): string[] {
  const gpu = spec.gpu === 'none' || spec.gpu === 'all' ? spec.gpu : cc.gpu
  if (gpu === 'none') return []
  return m.cdiGpu(cc.engine) ? ['--device', 'nvidia.com/gpu=all'] : ['--gpus', 'all']
}

/**
 * Resolve a profile's limits to engine flags. `dir` is where the suite runs:
 * its disk is the one an IO limit applies to.
 */
export function resolveContainer(spec: ProfileConfig, cfg: BbyuConfig, m: ContainerMachine, dir: string, root = '.'): Resolution {
  const cc = cfg.hardware.container
  const network = spec.network ?? cc.network
  const image = cc.image ?? (cc.build ? buildTag(root, cc.build) : '')
  const plan: ContainerPlan = {
    engine: cc.engine,
    image,
    build: cc.image ? null : cc.build,
    imageId: null,
    workdir: cc.workdir,
    limitFlags: [],
    baseFlags: ['--user', cc.user ?? `${m.uid}:${m.gid}`, '--init', '--network', network, ...gpuFlags(spec, cc, m)],
    mounts: cc.mounts,
    envNames: cc.env,
    args: cc.args,
    limits: {},
    network,
  }
  const r: Resolution = { plan, applied: [], skipped: [], share: 1 }
  cpuParts(spec, m, r)
  if (spec.memory !== undefined) add(r, 'memory', ['--memory', spec.memory, '--memory-swap', spec.memory])
  ioParts(spec, m, dir, r)
  if (spec.shm !== undefined) add(r, 'shm-size', ['--shm-size', spec.shm])
  if (spec.pids !== undefined) add(r, 'pids-limit', ['--pids-limit', String(spec.pids)])
  if (!image) r.skipped.push({ part: 'container', reason: 'hardware.container sets neither image nor build' })
  r.applied.unshift(`container ${image || '?'} (${cc.engine}${spec.network !== undefined ? `, network ${network}` : ''})`)
  return r
}

/** What a run puts in its container. */
export interface ContainerRun {
  /** The project root: configured mounts and the build context are relative to it. */
  root: string
  /** The worktree mounted at `workdir`. */
  tree: string
  /** Where the suite runs, inside `tree`. */
  cwd: string
  /** The run's report directory, mounted read-write at its own path. */
  reportDir: string
  /** The value of the run label. */
  label: string
  /** Variables for the run: passed by name, their values set only on the engine's process. */
  env: Record<string, string>
  command: string
}

/** The working directory in the container. */
export function containerCwd(plan: ContainerPlan, tree: string, cwd: string): string {
  const rel = path.relative(tree, cwd)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new ContainerError(`the suite's directory ${cwd} is outside the worktree ${tree}`)
  return rel ? path.posix.join(plan.workdir, rel.split(path.sep).join('/')) : plan.workdir
}

function mountFlags(plan: ContainerPlan, run: ContainerRun): string[] {
  const out = ['-v', `${run.tree}:${plan.workdir}`, '-v', `${run.reportDir}:${run.reportDir}`]
  if (existsSync(HELPERS_DIR) && !run.reportDir.startsWith(HELPERS_DIR)) out.push('-v', `${HELPERS_DIR}:${HELPERS_DIR}:ro`)
  for (const m of plan.mounts) {
    const [host, ...rest] = m.split(':')
    out.push('-v', [path.resolve(run.root, host!), ...rest].join(':'))
  }
  return out
}

/** The arguments of `<engine> create` for a run: the command runs under /bin/sh, in place of the image's entrypoint. */
export function createArgs(plan: ContainerPlan, image: string, run: ContainerRun): string[] {
  const names = [...new Set([...plan.envNames, ...Object.keys(run.env)])].sort()
  return [
    'create',
    '--label',
    `${RUN_LABEL}=${run.label}`,
    ...mountFlags(plan, run),
    '--workdir',
    containerCwd(plan, run.tree, run.cwd),
    ...plan.baseFlags,
    ...plan.limitFlags,
    ...names.flatMap((n) => ['-e', n]),
    ...plan.args,
    // The image's own entrypoint (a server, a broker) would take the command as its arguments.
    '--entrypoint',
    '/bin/sh',
    image,
    '-c',
    run.command,
  ]
}

const quote = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** The create command as a person would type it. */
export function describeCreate(plan: ContainerPlan, image: string, run: ContainerRun): string {
  return [plan.engine, ...createArgs(plan, image, run)].map(quote).join(' ')
}

/** Run the engine's CLI to completion. */
export function call(engine: string, args: string[], timeoutMs = 60_000, env?: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(engine, args, { encoding: 'utf8', timeout: timeoutMs, ...(env ? { env: { ...process.env, ...env } } : {}) })
  if (r.error) return { status: null, stdout: '', stderr: (r.error as Error).message }
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** The engine's server version, or null when it does not answer. */
export function engineVersion(engine: string): string | null {
  const r = call(engine, ['version', '--format', '{{.Server.Version}}'], 15_000)
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null
}

/** The id of an image (its digest), or null when the engine does not have it. */
export function imageId(engine: string, image: string): string | null {
  const r = call(engine, ['image', 'inspect', '--format', '{{.Id}}', image], 30_000)
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null
}

const SKIP_CONTEXT = new Set(['.git', '.bbyu', 'node_modules', '_build', 'deps'])

/** Every file under a build context, as relative paths, sorted; bbyu's own and dependency directories left out. */
function contextFiles(dir: string, rel = '', out: string[] = []): string[] {
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(path.join(dir, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (out.length >= 20_000) break
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (!SKIP_CONTEXT.has(e.name)) contextFiles(dir, r, out)
    } else if (e.isFile()) out.push(r)
  }
  return out
}

/**
 * `bbyu-<hash>`: the hash of the Dockerfile and of every file in the context,
 * by content, so two worktrees of the same commit build the same tag.
 */
export function buildTag(root: string, build: { context: string; dockerfile: string }): string {
  const h = createHash('sha256')
  const ctx = path.resolve(root, build.context)
  try {
    h.update(readFileSync(path.resolve(root, build.dockerfile)))
  } catch {
    h.update(`missing ${build.dockerfile}`)
  }
  for (const f of contextFiles(ctx)) {
    h.update(`\0${f}\0`)
    try {
      const st = statSync(path.join(ctx, f))
      h.update(st.size > 8 * 1024 * 1024 ? `size ${st.size}` : readFileSync(path.join(ctx, f)))
    } catch {
      h.update('unreadable')
    }
  }
  return `bbyu-${h.digest('hex').slice(0, 16)}`
}

/** The image id a plan runs: pinned, present, or built from `build` once. */
export function ensureImage(plan: ContainerPlan, root: string): string {
  if (plan.imageId) return plan.imageId
  if (!plan.image) throw new ContainerError('hardware.container sets neither image nor build')
  const have = imageId(plan.engine, plan.image)
  if (have) return have
  if (!plan.build) throw new ContainerError(`the image ${plan.image} is not present; pull it first (${plan.engine} pull ${plan.image})`)
  const b = call(plan.engine, ['build', '-t', plan.image, '-f', path.resolve(root, plan.build.dockerfile), path.resolve(root, plan.build.context)], 3_600_000)
  if (b.status !== 0) throw new ContainerError(`${plan.engine} build failed: ${(b.stderr || b.stdout).trim().split('\n').slice(-5).join(' | ')}`)
  const built = imageId(plan.engine, plan.image)
  if (!built) throw new ContainerError(`${plan.engine} built ${plan.image} but cannot inspect it`)
  return built
}

/** Remove every container with this run label. Returns how many it removed. */
export function removeLabelled(engine: string, label: string): number {
  const ids = call(engine, ['ps', '-aq', '--filter', `label=${RUN_LABEL}=${label}`], 30_000).stdout.split('\n').map((x) => x.trim()).filter(Boolean)
  if (ids.length) call(engine, ['rm', '-f', ...ids], 60_000)
  return ids.length
}

/** Containers bbyu's runs left behind: `id label` lines, for `bbyu repo doctor`. */
export function leftovers(engine: string): string[] | null {
  const r = call(engine, ['ps', '-a', '--filter', `label=${RUN_LABEL}`, '--format', `{{.ID}} {{.Label "${RUN_LABEL}"}}`], 15_000)
  if (r.status !== 0) return null
  return r.stdout.split('\n').map((x) => x.trim()).filter(Boolean)
}

// ---- removal on exit and on a signal ----

const live = new Map<string, string>()
let installed = false

/** Remove every container still running for this process. */
export function removeLive(): number {
  let n = 0
  for (const [label, engine] of live) n += removeLabelled(engine, label)
  live.clear()
  return n
}

/** On a signal: remove the containers, then let the signal do what it would have done. */
export function onSignal(sig: NodeJS.Signals, raise: (sig: NodeJS.Signals) => void = (s) => process.kill(process.pid, s)): void {
  removeLive()
  uninstall()
  raise(sig)
}

const sigint = () => onSignal('SIGINT')
const sigterm = () => onSignal('SIGTERM')
const sighup = () => onSignal('SIGHUP')

function install() {
  if (installed) return
  installed = true
  process.on('exit', removeLive)
  process.on('SIGINT', sigint)
  process.on('SIGTERM', sigterm)
  process.on('SIGHUP', sighup)
}

function uninstall() {
  if (!installed) return
  installed = false
  process.off('exit', removeLive)
  process.off('SIGINT', sigint)
  process.off('SIGTERM', sigterm)
  process.off('SIGHUP', sighup)
}

function track(engine: string, label: string) {
  live.set(label, engine)
  install()
}

function untrack(label: string) {
  live.delete(label)
  if (!live.size) uninstall()
}

/** Labels of containers this process is running now (tests read it). */
export const liveLabels = (): string[] => [...live.keys()]

// ---- one run ----

/** What `<engine> inspect` says about a container that has stopped. */
export interface ContainerState {
  exitCode: number | null
  oomKilled: boolean
  startedAt: number | null
  finishedAt: number | null
}

/** RFC 3339 with nanoseconds, as the engine prints it; null for the zero time. */
export function parseEngineTime(s: unknown): number | null {
  if (typeof s !== 'string' || s.startsWith('0001-')) return null
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(s)
  if (!m) return null
  const ms = Date.parse(`${m[1]}${m[3]}`)
  return Number.isFinite(ms) ? ms + Number(`0.${m[2] ?? '0'}`) * 1000 : null
}

export function inspectState(engine: string, id: string): ContainerState | null {
  const r = call(engine, ['inspect', id], 30_000)
  if (r.status !== 0) return null
  try {
    const st = (JSON.parse(r.stdout) as { State?: Record<string, unknown> }[])[0]?.State ?? {}
    return { exitCode: typeof st.ExitCode === 'number' ? st.ExitCode : null, oomKilled: st.OOMKilled === true, startedAt: parseEngineTime(st.StartedAt), finishedAt: parseEngineTime(st.FinishedAt) }
  } catch {
    return null
  }
}

/** The host pid of the container's first process while it runs, or null. */
function runningPid(engine: string, id: string): number | null {
  const r = call(engine, ['inspect', '--format', '{{.State.Pid}}', id], 10_000)
  const pid = Number(r.stdout.trim())
  return r.status === 0 && Number.isInteger(pid) && pid > 0 ? pid : null
}

export interface ContainerExec {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  /** From the container's start to its finish, as the engine recorded them. */
  wallSeconds: number
  /** From bbyu asking for the container to its start: image and start-up cost. */
  startMs: number | null
  oomKilled: boolean
  imageId: string
  containerId: string
}

export interface ExecHooks {
  timeoutSeconds: number
  logFile: string
  /** The container is running: its first process's host pid and its id. */
  onStart?: (pid: number, id: string) => void
}

/** Create, start attached, inspect, remove. The container is removed whatever happens. */
export async function execContainer(plan: ContainerPlan, run: ContainerRun, hooks: ExecHooks): Promise<ContainerExec> {
  const image = ensureImage(plan, run.root)
  const asked = Date.now()
  track(plan.engine, run.label)
  try {
    const created = call(plan.engine, createArgs(plan, image, run), 600_000, run.env)
    const id = created.stdout.trim().split('\n').at(-1) ?? ''
    if (created.status !== 0 || !id) throw new ContainerError(`${plan.engine} create failed: ${(created.stderr || created.stdout).trim().split('\n').slice(-3).join(' | ')}`)
    const done = await startAttached(plan.engine, id, hooks)
    const st = inspectState(plan.engine, id)
    const wall = st?.startedAt != null && st.finishedAt != null && st.finishedAt >= st.startedAt ? (st.finishedAt - st.startedAt) / 1000 : done.wallSeconds
    return {
      exitCode: st?.exitCode ?? done.exitCode,
      signal: done.signal,
      timedOut: done.timedOut,
      wallSeconds: wall,
      startMs: st?.startedAt != null ? Math.max(0, Math.round(st.startedAt - asked)) : null,
      oomKilled: st?.oomKilled ?? false,
      imageId: image,
      containerId: id,
    }
  } finally {
    removeLabelled(plan.engine, run.label)
    untrack(run.label)
  }
}

/** `<engine> start -a`, output to the log; the container is killed at the timeout. */
function startAttached(engine: string, id: string, hooks: ExecHooks): Promise<{ exitCode: number | null; signal: string | null; timedOut: boolean; wallSeconds: number }> {
  const fd = openSync(hooks.logFile, 'a')
  const started = process.hrtime.bigint()
  return new Promise((resolve, reject) => {
    const child = spawn(engine, ['start', '-a', id], { stdio: ['ignore', fd, fd] })
    let timedOut = false
    let attached = false
    const poll = setInterval(() => {
      if (attached || !hooks.onStart) return clearInterval(poll)
      const pid = runningPid(engine, id)
      if (pid === null) return
      attached = true
      clearInterval(poll)
      hooks.onStart(pid, id)
    }, 50)
    const timer = setTimeout(() => {
      timedOut = true
      call(engine, ['kill', id], 30_000)
    }, hooks.timeoutSeconds * 1000)
    const end = () => {
      clearInterval(poll)
      clearTimeout(timer)
      closeSync(fd)
    }
    child.on('error', (e) => {
      end()
      reject(new ContainerError(`could not run ${engine}: ${e.message}`))
    })
    child.on('close', (code, signal) => {
      end()
      resolve({ exitCode: code, signal, timedOut, wallSeconds: Number(process.hrtime.bigint() - started) / 1e9 })
    })
  })
}

// ---- what bbyu repo doctor says about the backend ----

/** One fact about the container backend here, for `bbyu repo doctor`; nothing in it fails doctor. */
export interface EngineFact {
  name: string
  available: boolean
  detail: string
}

/** The engine's `info` as JSON, or null when it does not answer. */
function engineInfo(engine: string): Record<string, unknown> | null {
  const r = call(engine, ['info', '--format', '{{json .}}'], 20_000)
  if (r.status !== 0) return null
  try {
    return JSON.parse(r.stdout) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * The engine and its version, the cgroup version and driver, each limit as
 * available or not with the reason, the GPU device, the image, and any
 * container one of bbyu's runs left behind.
 */
export function engineFacts(cfg: BbyuConfig, root: string, m: ContainerMachine): EngineFact[] {
  const cc = cfg.hardware.container
  const fact = (name: string, available: boolean, detail: string): EngineFact => ({ name, available, detail })
  const version = engineVersion(cc.engine)
  const out: EngineFact[] = [fact('engine', !!version, version ? `${cc.engine} ${version}` : `${cc.engine} does not answer (not installed, not running, or this user cannot reach its socket)`)]
  out.push(fact('engine socket', true, `access to ${cc.engine}'s socket is equal to root on this host: the backend is off until hardware.backend or a profile asks for it`))
  if (!version) return out
  const info = engineInfo(cc.engine) ?? {}
  const v2 = String(info.CgroupVersion ?? '') === '2'
  out.push(fact('cgroup', v2, `${info.CgroupVersion ? `v${String(info.CgroupVersion)}` : 'version unknown'}, ${String(info.CgroupDriver ?? 'driver unknown')} driver${v2 ? '' : ': the cgroup evidence (throttling, peak memory) needs cgroup v2'}`))
  out.push(...limitFacts(cfg, root, m, info))
  out.push(fact('gpu', true, m.cdiGpu(cc.engine) ? 'nvidia.com/gpu=all is listed (CDI): gpu: all grants it with --device' : 'the CDI device nvidia.com/gpu=all is not listed: gpu: all falls back to --gpus all'))
  out.push(imageFact(cfg, root))
  const left = leftovers(cc.engine)
  out.push(fact('leftover containers', !left?.length, left === null ? 'could not list' : left.length ? `${left.length} left by bbyu runs: ${left.join('; ')} (${cc.engine} rm -f <id>)` : 'none'))
  return out
}

/** Each limit, available or not with the reason, from the engine's info. */
function limitFacts(cfg: BbyuConfig, root: string, m: ContainerMachine, info: Record<string, unknown>): EngineFact[] {
  const cc = cfg.hardware.container
  const has = (k: string) => info[k] !== false
  const lim = (name: string, ok: boolean, how: string, why: string): EngineFact => ({ name: `limit ${name}`, available: ok, detail: ok ? how : why })
  const dev = m.ioDevice(root)
  return [
    lim('cpus', has('CpuCfsQuota'), '--cpus (cpu.max)', `${cc.engine} reports no CPU quota support`),
    lim('cpuset', has('CPUSet'), `--cpuset-cpus, of cores ${cpuList(m.allowedCores())}`, `${cc.engine} reports no cpuset support`),
    lim('memory', has('MemoryLimit') && has('SwapLimit'), '--memory with --memory-swap equal (swap off)', `${cc.engine} reports no memory or swap limit support`),
    lim('io', !!dev, `--device-{read,write}-{bps,iops} on ${dev}`, `no block device could be named for ${root} (an overlay, tmpfs or network filesystem)`),
    lim('pids', has('PidsLimit'), '--pids-limit', `${cc.engine} reports no pids limit support`),
    lim('shm', true, '--shm-size', ''),
    lim('network', true, `--network (default ${cc.network})`, ''),
  ]
}

/** Whether the image is here: present, to be built, or to be pulled. */
function imageFact(cfg: BbyuConfig, root: string): EngineFact {
  const cc = cfg.hardware.container
  const image = cc.image ?? (cc.build ? buildTag(root, cc.build) : null)
  if (!image) return { name: 'image', available: false, detail: 'hardware.container sets neither image nor build' }
  const id = imageId(cc.engine, image)
  if (id) return { name: 'image', available: true, detail: `${image} is present (${id})` }
  return { name: 'image', available: false, detail: cc.build ? `${image} is not built yet: the first run builds it from ${cc.build.dockerfile}` : `${image} is not present: ${cc.engine} pull ${image}` }
}

/** What `--probe` prints from inside the image: the limits as the container sees them, and each runtime's core count. */
export const PROBE_SCRIPT = [
  'for f in cpu.max memory.max memory.swap.max io.max pids.max; do printf "%s: " "$f"; cat "/sys/fs/cgroup/$f" 2>/dev/null | tr "\\n" " " || printf "unreadable"; echo; done',
  'printf "/dev/shm: "; df -k /dev/shm 2>/dev/null | awk \'NR==2 {print $2 " KB"}\'',
  'printf "nproc: "; nproc 2>/dev/null || echo "not in the image"',
  'command -v node >/dev/null && node -e \'const o=require("os");console.log("node: os.cpus().length " + o.cpus().length + ", os.availableParallelism() " + o.availableParallelism())\'',
  'command -v erl >/dev/null && erl -noshell -eval \'io:format("erlang: schedulers online ~p~n", [erlang:system_info(schedulers_online)]), halt().\'',
  'command -v python3 >/dev/null && python3 -c \'import os; print("python: os.cpu_count() %d, sched_getaffinity %d" % (os.cpu_count(), len(os.sched_getaffinity(0))))\'',
  'true',
].join('\n')

/** Start the image under a plan and print what the limits look like from inside. */
export function probeContainer(plan: ContainerPlan, root: string): { ok: boolean; text: string } {
  const image = ensureImage(plan, root)
  const run: ContainerRun = { root, tree: root, cwd: root, reportDir: path.join(root, '.bbyu'), label: `probe-${process.pid}`, env: {}, command: PROBE_SCRIPT }
  const args = createArgs(plan, image, run)
  track(plan.engine, run.label)
  try {
    const r = call(plan.engine, ['run', '--rm', ...args.slice(1)], 300_000)
    return { ok: r.status === 0, text: (r.stdout + (r.status === 0 ? '' : r.stderr)).trim() }
  } finally {
    removeLabelled(plan.engine, run.label)
    untrack(run.label)
  }
}
