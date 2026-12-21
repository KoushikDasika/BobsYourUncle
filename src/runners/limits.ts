/**
 * What a profile's numbers mean on a machine, shared by the host and the
 * container backends (docs/FLAKINESS.md 14.3, 14.5).
 */
import type { IoLimits, ProfileConfig } from '../core/config.js'

/** The core count a `cpus` value means on this machine. */
export function coreCount(cpus: number, cores: number): number {
  return Math.min(cores, cpus >= 1 ? Math.floor(cpus) : Math.max(1, Math.round(cores * cpus)))
}

/** A systemd size in bytes (`512M`, `4G`). */
export function bytes(size: string): number {
  const m = /^(\d+(?:\.\d+)?)([KMGT]?)$/.exec(size)
  if (!m) return NaN
  return Number(m[1]) * 1024 ** ' KMGT'.indexOf(m[2] || ' ')
}

/** A profile's IO limits, one field each: `io: 50M` is both directions' bandwidth. */
export function ioLimits(spec: ProfileConfig): IoLimits | null {
  if (spec.io === undefined) return null
  return typeof spec.io === 'string' ? { read_bps: spec.io, write_bps: spec.io } : spec.io
}

/** `0-3,8,10-11` (a cpuset list, as /proc/<pid>/status and cgroup files print it) as core numbers. */
export function parseCpuList(text: string): number[] {
  const out: number[] = []
  for (const part of text.trim().split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim())
    if (!m) continue
    const a = Number(m[1])
    const b = m[2] === undefined ? a : Number(m[2])
    for (let i = a; i <= b; i++) out.push(i)
  }
  return out
}

/** Core numbers as a cpuset list: runs of consecutive cores become `a-b`. */
export function cpuList(cores: readonly number[]): string {
  const xs = [...new Set(cores)].sort((a, b) => a - b)
  const parts: string[] = []
  for (let i = 0; i < xs.length; ) {
    let j = i
    while (j + 1 < xs.length && xs[j + 1] === xs[j]! + 1) j++
    parts.push(i === j ? String(xs[i]) : `${xs[i]}-${xs[j]}`)
    i = j + 1
  }
  return parts.join(',')
}
