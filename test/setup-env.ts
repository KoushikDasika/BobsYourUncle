/**
 * Every bbyu test runs against a sandboxed host: the load sampler reads an
 * empty /proc and has no nvidia-smi, so no test reads the real /proc or runs
 * the GPU tool (docs/FLAKINESS.md 14.1), and hardware profiles see a user
 * systemd with every controller delegated, whatever this host delegates
 * (14.3), and the cgroup mount is empty, so no test reads a real cgroup
 * (14.5). Tests that need readings inject them.
 */
import { fileURLToPath } from 'node:url'

process.env.BBYU_PROC_ROOT = fileURLToPath(new URL('./fixtures/load/empty-proc', import.meta.url))
process.env.BBYU_NVIDIA_SMI = 'none'
process.env.BBYU_CGROUP_CONTROLLERS = 'cpu cpuset io memory pids'
process.env.BBYU_CGROUP_ROOT = fileURLToPath(new URL('./fixtures/load/empty-cgroup', import.meta.url))
