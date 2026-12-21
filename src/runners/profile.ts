/**
 * Reduced-hardware profiles (docs/FLAKINESS.md 14.3): a named profile becomes
 * one wrapper around the suite's command, the environment it adds, and the
 * stressor that runs beside it.
 *
 * Cores are pinned with `taskset`; a CPU quota, a memory cap and an IO limit
 * go through `systemd-run --user --scope`, which can only apply a controller
 * the user's systemd instance has been delegated. A part of a profile this
 * machine cannot apply is reported with its reason and skipped, never silently
 * dropped. Every fact about the machine is injected, so tests need none of
 * the tools.
 */
import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BUILTIN_PROFILES, builtinProfiles, type Backend, type BbyuConfig, type ProfileConfig } from '../core/config.js'
import { allowedCores, engineListsCdiGpu, resolveContainer, type ContainerMachine, type ContainerPlan } from './container.js'
import { bytes, coreCount, ioLimits } from './limits.js'

export { BUILTIN_PROFILES, bytes, coreCount }

/** Environment for software rendering: Mesa's llvmpipe for OpenGL, in place of the GPU driver. */
export const SOFTWARE_RENDERING: Readonly<Record<string, string>> = { LIBGL_ALWAYS_SOFTWARE: '1', GALLIUM_DRIVER: 'llvmpipe', __GLX_VENDOR_LIBRARY_NAME: 'mesa' }

/** What bbyu needs to know about the machine to apply a profile. */
export interface Machine {
  cores: number
  /** Controllers delegated to the user's systemd instance (`cgroup.controllers`), or null when unreadable. */
  controllers: ReadonlySet<string> | null
  which: (tool: string) => string | null
  /** The block device holding `dir`, for an IO limit, or null. */
  ioDevice: (dir: string) => string | null
  /** What the container backend needs; tests that leave it out get every core usable and no CDI GPU. */
  container?: ContainerMachine
}

/** The container backend's view of a machine. */
export function containerMachine(m: Machine): ContainerMachine {
  return (
    m.container ?? {
      cores: m.cores,
      allowedCores: () => Array.from({ length: m.cores }, (_, i) => i),
      ioDevice: m.ioDevice,
      cdiGpu: () => false,
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
    }
  )
}

/**
 * Controllers delegated to `user@<uid>.service`: what `systemd-run --user` can
 * limit. `BBYU_CGROUP_CONTROLLERS` stands in for the file (bbyu's own tests
 * set it, so they read no host state); `none` means unreadable.
 */
export function userControllers(uid = process.getuid?.() ?? -1, root = '/sys/fs/cgroup'): Set<string> | null {
  const fake = process.env.BBYU_CGROUP_CONTROLLERS
  if (fake !== undefined) return fake === 'none' ? null : new Set(fake.split(/\s+/).filter(Boolean))
  try {
    return new Set(readFileSync(path.join(root, 'user.slice', `user-${uid}.slice`, `user@${uid}.service`, 'cgroup.controllers'), 'utf8').trim().split(/\s+/).filter(Boolean))
  } catch {
    return null
  }
}

/** `/dev/<disk>` for the filesystem holding `dir`: a partition resolves to its disk, which is what the io controller limits. */
export function blockDevice(dir: string, sys = '/sys/dev/block'): string | null {
  try {
    const dev = statSync(dir).dev
    const link = path.join(sys, `${Math.floor(dev / 256) & 0xfff}:${(dev & 0xff) | ((dev >> 12) & 0xfff00)}`)
    const target = path.resolve(path.dirname(link), readlinkSync(link))
    return `/dev/${path.basename(existsSync(path.join(link, 'partition')) ? path.dirname(target) : target)}`
  } catch {
    return null
  }
}

/** This machine. */
export function hostMachine(which: (tool: string) => string | null): Machine {
  const cores = os.availableParallelism()
  const cdi = new Map<string, boolean>()
  const container: ContainerMachine = {
    cores,
    allowedCores: () => allowedCores(cores),
    ioDevice: (dir) => blockDevice(dir),
    cdiGpu: (engine) => {
      if (!cdi.has(engine)) cdi.set(engine, engineListsCdiGpu(engine))
      return cdi.get(engine)!
    },
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  }
  return { cores, controllers: userControllers(), which, ioDevice: (dir) => blockDevice(dir), container }
}

/** A profile put into effect: plain data, so a hunt can store it and replay it. */
export interface AppliedProfile {
  name: string
  spec: ProfileConfig
  /** `host`: the wrapper below. `container`: the run goes into the image of `container`. */
  backend: Backend
  /** The container the run goes into, under the container backend. */
  container?: ContainerPlan
  /** A template with `{cmd}`, or null when nothing wraps the command. */
  wrapper: string | null
  env: Record<string, string>
  /** A command started beside the suite, in its own process group, so the sampler counts its load as foreign. */
  beside: string | null
  /** The run counts only when the sampler saw the GPU busy (flake.gpu_busy_min). */
  gpuBusy: boolean
  /** What was applied, for a person: `cores 0-1 (taskset)`, `MemoryMax=4G`. */
  applied: string[]
  /** What could not be applied here, and why. */
  skipped: { part: string; reason: string; tool?: string }[]
  /** The suite's timeout is multiplied by this. */
  timeoutFactor: number
}

export class ProfileError extends Error {
  override name = 'ProfileError'
}

/** Every profile a project has: the built-in ones, then its own. */
export function allProfiles(cfg: BbyuConfig): Record<string, ProfileConfig> {
  return { ...builtinProfiles(cfg), ...cfg.profiles }
}

/** A profile by name, or an error that lists the names there are. */
export function profileSpec(cfg: BbyuConfig, name: string): ProfileConfig {
  const all = allProfiles(cfg)
  const spec = all[name]
  if (!spec) throw new ProfileError(`no profile ${name} (has: ${Object.keys(all).join(', ')})`)
  return spec
}


/** The share of the machine's CPU a profile leaves, from 0 to 1: the smaller of its cores and its quota. */
export function cpuShare(spec: ProfileConfig, cores: number): number {
  const byCores = spec.cpus === undefined ? 1 : coreCount(spec.cpus, cores) / cores
  const byQuota = spec.cpu_quota === undefined ? 1 : Math.min(1, spec.cpu_quota / 100 / cores)
  const bySet = spec.cpuset === undefined ? 1 : Math.min(1, spec.cpuset / cores)
  return Math.min(byCores, byQuota, bySet)
}

/** The IO bandwidth properties, when the profile limits bandwidth. */
function ioWant(spec: ProfileConfig, m: Machine, dir: string): { part: string; controller: string; props: () => string[] | string } | null {
  const io = ioLimits(spec)
  if (!io?.read_bps && !io?.write_bps) return null
  const each = [
    ['read', 'IOReadBandwidthMax', io.read_bps],
    ['write', 'IOWriteBandwidthMax', io.write_bps],
  ].filter((x): x is [string, string, string] => !!x[2])
  return {
    part: `IO bandwidth ${typeof spec.io === 'string' ? spec.io : each.map(([d, , v]) => `${d} ${v}`).join(', ')}`,
    controller: 'io',
    props: () => {
      const dev = m.ioDevice(dir)
      return dev ? each.map(([, prop, v]) => `${prop}=${dev} ${v}`) : `no block device found for ${dir}`
    },
  }
}

/** systemd properties for a quota, a memory cap and an IO limit, each only where its controller is delegated. */
function systemdParts(spec: ProfileConfig, m: Machine, dir: string, a: AppliedProfile): string[] {
  const want: { part: string; controller: string; props: () => string[] | string }[] = []
  if (spec.cpu_quota !== undefined) want.push({ part: `CPUQuota=${spec.cpu_quota}%`, controller: 'cpu', props: () => [`CPUQuota=${spec.cpu_quota}%`] })
  if (spec.memory !== undefined) want.push({ part: `MemoryMax=${spec.memory}`, controller: 'memory', props: () => [`MemoryMax=${spec.memory}`, 'MemorySwapMax=0'] })
  const io = ioWant(spec, m, dir)
  if (io) want.push(io)
  if (!want.length) return []
  if (!m.which('systemd-run')) {
    for (const w of want) a.skipped.push({ part: w.part, reason: 'systemd-run is not installed', tool: 'systemd-run' })
    return []
  }
  const props: string[] = []
  for (const w of want) {
    if (!m.controllers) a.skipped.push({ part: w.part, reason: "the user's systemd cgroup.controllers could not be read" })
    else if (!m.controllers.has(w.controller)) a.skipped.push({ part: w.part, reason: `the ${w.controller} controller is not delegated to the user's systemd (delegated: ${[...m.controllers].join(' ') || 'none'})` })
    else {
      const p = w.props()
      if (typeof p === 'string') a.skipped.push({ part: w.part, reason: p })
      else {
        props.push(...p)
        a.applied.push(p.join(' '))
      }
    }
  }
  return props
}

/** A stressor beside the suite, for `cpu_stress` and `gpu: busy`. */
function besideParts(spec: ProfileConfig, cfg: BbyuConfig, m: Machine, a: AppliedProfile): string[] {
  const out: string[] = []
  if (spec.cpu_stress) {
    if (m.which('stress-ng')) {
      out.push('stress-ng --cpu 0 --quiet')
      a.applied.push('CPU stress beside the suite (stress-ng --cpu 0)')
    } else a.skipped.push({ part: 'CPU stress', reason: 'stress-ng is not installed', tool: 'stress-ng' })
  }
  if (spec.gpu === 'busy') {
    const cmd = cfg.flake.gpu_stress ?? (m.which('stress-ng') ? 'stress-ng --gpu 1 --quiet' : null)
    if (cmd) {
      out.push(cmd)
      a.applied.push(`GPU busy beside the suite (${cmd})`)
      a.gpuBusy = true
    } else a.skipped.push({ part: 'busy GPU', reason: 'no GPU stressor: stress-ng is not installed and flake.gpu_stress is not set', tool: 'stress-ng' })
  }
  return out
}

/**
 * Put a profile into effect on this machine. `dir` is where the suite runs
 * (its disk is the one an IO limit applies to).
 */
export function applyProfile(name: string, spec: ProfileConfig, cfg: BbyuConfig, m: Machine, dir = '.', root = '.'): AppliedProfile {
  const backend = spec.backend ?? cfg.hardware.backend
  const a: AppliedProfile = { name, spec, backend, wrapper: null, env: {}, beside: null, gpuBusy: false, applied: [], skipped: [], timeoutFactor: 1 }
  return backend === 'container' ? applyContainer(a, cfg, m, dir, root) : applyHost(a, cfg, m, dir)
}

/** The fields only a container can honour, each skipped on the host with the reason. */
function containerOnly(spec: ProfileConfig, a: AppliedProfile) {
  const why = 'only the container backend can apply it (hardware.backend: container, or backend: container on the profile)'
  const io = ioLimits(spec)
  const parts: [unknown, string][] = [
    [spec.cpuset, `${spec.cpuset} cores as a core set (cpuset)`],
    [spec.shm, `/dev/shm ${spec.shm}`],
    [spec.pids, `at most ${spec.pids} processes`],
    [spec.network, `network ${spec.network}`],
    [io?.read_iops, `${io?.read_iops} read operations a second`],
    [io?.write_iops, `${io?.write_iops} write operations a second`],
    [spec.gpu === 'none' || spec.gpu === 'all' ? spec.gpu : undefined, `GPU ${spec.gpu === 'none' ? 'withheld' : 'granted'}`],
  ]
  for (const [v, part] of parts) if (v !== undefined) a.skipped.push({ part, reason: why })
}

/** The host backend: taskset, systemd-run, a stressor beside. */
function applyHost(a: AppliedProfile, cfg: BbyuConfig, m: Machine, dir: string): AppliedProfile {
  const spec = a.spec
  containerOnly(spec, a)
  let inner = pinCores(spec, m, a)
  const pinned = inner !== '{cmd}'
  const props = systemdParts(spec, m, dir, a)
  if (props.length) inner = `systemd-run --user --scope --quiet ${props.map((p) => `-p ${quoteProp(p)}`).join(' ')} -- ${inner}`
  const beside = besideParts(spec, cfg, m, a)
  if (beside.length) a.beside = beside.join(' & ')
  if (spec.gpu === 'software') {
    Object.assign(a.env, SOFTWARE_RENDERING)
    a.applied.push('software rendering (LIBGL_ALWAYS_SOFTWARE, llvmpipe)')
  }
  if (spec.env) Object.assign(a.env, spec.env)
  if (spec.wrap) {
    inner = spec.wrap.split('{cmd}').join(inner)
    a.applied.push(`wrapped: ${spec.wrap}`)
  }
  a.wrapper = inner === '{cmd}' ? null : inner
  const quotaApplied = spec.cpu_quota !== undefined && a.applied.some((x) => x.startsWith('CPUQuota='))
  const share = cpuShare({ ...(pinned ? { cpus: spec.cpus } : {}), ...(quotaApplied ? { cpu_quota: spec.cpu_quota } : {}) }, m.cores)
  a.timeoutFactor = spec.timeout_factor ?? Math.max(1, Math.round((1 / share) * 100) / 100)
  return a
}

/**
 * The container backend: the limits become engine flags; a stressor still runs
 * beside the container on the host, and a wrapper runs inside it.
 */
function applyContainer(a: AppliedProfile, cfg: BbyuConfig, m: Machine, dir: string, root: string): AppliedProfile {
  const spec = a.spec
  const r = resolveContainer(spec, cfg, containerMachine(m), dir, root)
  a.container = r.plan
  a.applied.push(...r.applied)
  a.skipped.push(...r.skipped)
  const beside = besideParts(spec, cfg, m, a)
  if (beside.length) a.beside = beside.join(' & ')
  if (spec.gpu === 'software') {
    Object.assign(a.env, SOFTWARE_RENDERING)
    a.applied.push('software rendering (LIBGL_ALWAYS_SOFTWARE, llvmpipe)')
  }
  if (spec.env) Object.assign(a.env, spec.env)
  if (spec.wrap) {
    a.wrapper = spec.wrap
    a.applied.push(`wrapped in the container: ${spec.wrap}`)
  }
  a.timeoutFactor = spec.timeout_factor ?? Math.max(1, Math.round((1 / r.share) * 100) / 100)
  return a
}

/** `taskset -c 0-<n-1> {cmd}` for a core count below the machine's, when taskset is here. */
function pinCores(spec: ProfileConfig, m: Machine, a: AppliedProfile): string {
  if (spec.cpus === undefined) return '{cmd}'
  const n = coreCount(spec.cpus, m.cores)
  if (n >= m.cores) return '{cmd}'
  if (!m.which('taskset')) {
    a.skipped.push({ part: `${n} core${n === 1 ? '' : 's'}`, reason: 'taskset is not installed', tool: 'taskset' })
    return '{cmd}'
  }
  const list = n === 1 ? '0' : `0-${n - 1}`
  a.applied.push(`cores ${list} (taskset)`)
  return `taskset -c ${list} {cmd}`
}

/** A systemd property quoted for the shell when it holds a space (an IO limit names a device). */
const quoteProp = (p: string) => (/\s/.test(p) ? `'${p}'` : p)

/** The profile by name, applied here. */
export function resolveProfile(name: string, cfg: BbyuConfig, m: Machine, dir = '.', root = '.'): AppliedProfile {
  return applyProfile(name, profileSpec(cfg, name), cfg, m, dir, root)
}

/** One line for a person: what applies and what was skipped. */
export function describeProfile(a: AppliedProfile): string {
  const on = a.applied.length ? a.applied.join(', ') : 'nothing to apply (full hardware)'
  const off = a.skipped.map((s) => `${s.part} skipped: ${s.reason}`).join('; ')
  return `profile ${a.name}: ${on}${off ? `; ${off}` : ''}${a.timeoutFactor !== 1 ? `; timeout ×${a.timeoutFactor}` : ''}`
}

/**
 * How much hardware a profile leaves, for ordering a sweep from most to least:
 * the CPU share, then the memory cap, then the GPU (free, software, busy).
 */
export function hardwareRank(spec: ProfileConfig, cores: number): Rank {
  // Finite, so a rank survives a JSON round trip.
  const mem = spec.memory === undefined ? Number.MAX_SAFE_INTEGER : bytes(spec.memory)
  const gpu = spec.gpu === 'busy' ? 0 : spec.gpu === 'software' ? 1 : 2
  return [cpuShare(spec, cores), mem, gpu]
}

export type Rank = [number, number, number]

/** `a` leaves at least the hardware `b` does on every resource. */
export const dominates = (a: Rank, b: Rank) => a[0] >= b[0] && a[1] >= b[1] && a[2] >= b[2]


/** The resource a profile reduces most, for the class of a failure under it. */
export function profileResource(spec: ProfileConfig): 'cpu' | 'memory' | 'gpu' | 'io' | null {
  if (spec.gpu === 'busy') return 'gpu'
  if (spec.memory !== undefined) return 'memory'
  if (spec.cpus !== undefined || spec.cpu_quota !== undefined || spec.cpuset !== undefined || spec.cpu_stress) return 'cpu'
  if (spec.io !== undefined) return 'io'
  return null
}

/** One hardware control on this machine, for `bbyu repo doctor`. */
export interface Control {
  name: string
  available: boolean
  detail: string
}

/** Each control a profile can use, available or not and why (docs/FLAKINESS.md 14.3). */
export function controls(cfg: BbyuConfig, m: Machine): Control[] {
  const tool = (t: string) => (m.which(t) ? null : `${t} is not installed`)
  const controller = (c: string) => (!m.controllers ? "the user's systemd cgroup.controllers could not be read" : m.controllers.has(c) ? null : `the ${c} controller is not delegated to the user's systemd`)
  const row = (name: string, how: string, ...why: (string | null)[]): Control => {
    const no = why.find((x) => x)
    return { name, available: !no, detail: no ?? how }
  }
  return [
    row('cores', `taskset, of ${m.cores}`, tool('taskset')),
    row('cpu quota', 'systemd-run CPUQuota', tool('systemd-run'), controller('cpu')),
    row('memory cap', 'systemd-run MemoryMax, MemorySwapMax=0', tool('systemd-run'), controller('memory')),
    row('io bandwidth', 'systemd-run IOReadBandwidthMax, IOWriteBandwidthMax', tool('systemd-run'), controller('io')),
    row('cpu stress', 'stress-ng --cpu 0', tool('stress-ng')),
    row('busy gpu', cfg.flake.gpu_stress ?? 'stress-ng --gpu 1', cfg.flake.gpu_stress ? null : tool('stress-ng')),
    row('software rendering', 'LIBGL_ALWAYS_SOFTWARE, llvmpipe'),
  ]
}
