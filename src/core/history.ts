import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { git } from './git.js'

/**
 * The history bbyu keeps outside every repository: one line per whole-suite
 * run and per finished experiment, appended to a file in the user's data
 * directory. A repository's own `.bbyu/` goes when its checkout or worktree
 * does; this stays, and it holds every repository's. Nothing in it is ever
 * sent anywhere. `BBYU_HISTORY` names another file, or `off` keeps none.
 */

/** One whole run of a suite: `bbyu suite run`, `bbyu triage --run`, or a CI report read with `bbyu suite ingest`. */
export interface RunEvent {
  kind: 'run'
  at: number
  repo: string
  suite: string
  commit: string | null
  /** Uncommitted changes were in the tree. */
  dirty: boolean
  tests: number
  /** Null for a report that was read, not run. */
  wall: number | null
  testSeconds: number
  status: string
}

/** One finished `bbyu ab`. */
export interface ExperimentEvent {
  kind: 'experiment'
  at: number
  repo: string
  suite: string
  verdict: string
  /** median(A) / median(B), with its 95% interval; null when it could not be measured. */
  speedup: number | null
  low: number | null
  high: number | null
  wallA: number | null
  wallB: number | null
  testSecondsA: number | null
  testSecondsB: number | null
  /** Tests only A has, and only B has; null when outcomes were not compared. */
  removed: number | null
  added: number | null
  commitA: string | null
  /** Null for the working tree. */
  commitB: string | null
}

export type HistoryEvent = RunEvent | ExperimentEvent

/** The history file, or null when the user keeps none. */
export function historyFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.BBYU_HISTORY
  if (named === 'off' || named === '0') return null
  if (named) return path.resolve(named)
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'bbyu', 'history.jsonl')
}

/** A remote URL without credentials or `.git`, so one repository reads the same over ssh and https. */
function cleanRemote(url: string): string {
  return url
    .replace(/^[a-z+]+:\/\/([^@/]*@)?/i, '')
    .replace(/^[^@/]+@([^:/]+):/, '$1/')
    .replace(/\.git\/?$/, '')
    .replace(/\/$/, '')
}

/**
 * What names a repository across its worktrees and clones: its `origin`
 * (followed through clones of a local checkout), else the directory of the
 * checkout every worktree hangs off.
 */
export function repoName(root: string, depth = 0): string {
  const remote = git(root, ['config', '--get', 'remote.origin.url'])
  const local = remote?.startsWith('file://') ? remote.slice('file://'.length) : remote && path.isAbsolute(remote) ? remote : null
  // A clone of a checkout on this machine is the repository that checkout is.
  if (local && depth < 3 && existsSync(local)) return repoName(local, depth + 1)
  if (remote && !local) return cleanRemote(remote)
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return common ? path.dirname(common) : path.resolve(root)
}

/**
 * When a commit was made, in epoch ms: the date of a report read in for it,
 * which says when the suite stood like that, not when the report was read.
 * Null for a commit this checkout does not have.
 */
export function commitTime(root: string, commit: string | null | undefined): number | null {
  if (!commit) return null
  const seconds = Number(git(root, ['show', '-s', '--format=%ct', `${commit}^{commit}`]))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

/** Append an event. Keeping history must never fail the command that made it. */
export function recordHistory(event: HistoryEvent, file: string | null = historyFile()): void {
  if (!file) return
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify({ v: 1, ...event }) + '\n')
  } catch {
    /* a read-only home keeps no history */
  }
}

/** Every event in the file, oldest first; a line bbyu cannot read is passed over. */
export function readHistory(file: string | null = historyFile()): HistoryEvent[] {
  if (!file || !existsSync(file)) return []
  const out: HistoryEvent[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as HistoryEvent
      if ((e.kind === 'run' || e.kind === 'experiment') && typeof e.at === 'number' && typeof e.repo === 'string') out.push(e)
    } catch {
      /* a torn or foreign line */
    }
  }
  return out.sort((a, b) => a.at - b.at)
}
