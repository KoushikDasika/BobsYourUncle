/**
 * Every bbyu test runs against a sandboxed host: the load sampler reads an
 * empty /proc and has no nvidia-smi, so no test reads the real /proc or runs
 * the GPU tool (docs/FLAKINESS.md 14.1), and hardware profiles see a user
 * systemd with every controller delegated, whatever this host delegates
 * (14.3), and the cgroup mount is empty, so no test reads a real cgroup
 * (14.5). Tests that need readings inject them.
 */
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.BBYU_PROC_ROOT = fileURLToPath(new URL('./fixtures/load/empty-proc', import.meta.url))
process.env.BBYU_NVIDIA_SMI = 'none'
process.env.BBYU_CGROUP_CONTROLLERS = 'cpu cpuset io memory pids'
process.env.BBYU_CGROUP_ROOT = fileURLToPath(new URL('./fixtures/load/empty-cgroup', import.meta.url))

// bbyu keeps a history of runs and experiments in the user's data directory
// (src/core/history.ts): tests write theirs to a file of their own, never there.
process.env.BBYU_HISTORY = path.join(mkdtempSync(path.join(os.tmpdir(), 'bbyu-test-history-')), 'history.jsonl')

// No test may lean on the developer's own git set-up: a global gitignore once
// hid a file three tests left untracked, and they failed on the first clean
// machine (CI). Global and system config are off, and the XDG config directory,
// where git also looks for an ignore file, is an empty one.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.XDG_CONFIG_HOME = mkdtempSync(path.join(os.tmpdir(), 'bbyu-test-xdg-'))

