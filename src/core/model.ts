/** Shared types for bbyu. See docs/PLAN.md section 3 for the terms. */

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'error'

export type ReportFormat = 'junit' | 'jest-json' | 'playwright-json' | 'playwright-list' | 'shard-times'
export const REPORT_FORMATS: readonly ReportFormat[] = ['junit', 'jest-json', 'playwright-json', 'playwright-list', 'shard-times']

/** Runners bbyu starts and reads with nothing but their name (src/runners/tools.ts); it has no lint rules for their tests. */
export const TOOL_RUNNERS = ['pytest', 'vitest', 'jest', 'phpunit', 'node-test'] as const
export type ToolRunner = (typeof TOOL_RUNNERS)[number]
export const isToolRunner = (name: string): name is ToolRunner => (TOOL_RUNNERS as readonly string[]).includes(name)

export type RunnerKind = 'exunit' | 'gdunit4' | 'playwright' | ToolRunner | 'command'
export const RUNNER_KINDS: readonly RunnerKind[] = ['exunit', 'gdunit4', 'playwright', ...TOOL_RUNNERS, 'command']

/** One parsed test result, whatever report it came from. */
export interface TestResult {
  suite: string
  /** Test file relative to the suite's cwd, forward slashes. */
  file: string
  /** Case name as the runner reports it. */
  case: string
  /** Playwright project; empty for runners without projects. */
  project?: string
  status: TestStatus
  seconds: number
  /** 1 for the first attempt; Playwright retries count up. */
  attempt: number
  message?: string
  /** The failure's full text (stack, report body); only its fingerprint is stored. */
  detail?: string
  /** When the test started (epoch ms), where the report says: its load window. */
  startMs?: number
}

/** A test's identity is suite, file, case and project. */
export interface TestKey {
  suite: string
  file: string
  case: string
  project: string
}

/** `out-of-memory`: the container was killed for memory; tests it never reached are not run, never failed. */
export type RunStatus = 'passed' | 'failed' | 'timeout' | 'error' | 'ingested' | 'out-of-memory'

/** Why a run happened. Only `suite` runs feed the ledger. */
/** `hunt`: a flake hunt's run under no perturbation (the test's file alone, or the whole suite as it normally runs): history, like `suite`. */
export type RunPurpose = 'suite' | 'experiment' | 'mutant' | 'baseline' | 'probe' | 'replay' | 'hunt' | 'triage'

/** Conditions a run happened under (PLAN 4.3). */
export interface RunInfo {
  suite: string
  variant?: string | null
  startedAt: number
  finishedAt?: number | null
  wallSeconds?: number | null
  cpuSeconds?: number | null
  exitCode?: number | null
  status: RunStatus
  loadBefore?: number | null
  loadAfter?: number | null
  cores?: number | null
  commit?: string | null
  dirty?: boolean | null
  source?: string | null
  format?: ReportFormat | null
  command?: string | null
  cwd?: string | null
  experimentId?: number | null
  purpose?: RunPurpose
  /** Git tree of the code under test, with a hash of the working diff when dirty (docs/FLAKINESS.md 3). */
  treeHash?: string | null
  /** The reduced-hardware profile the run used, if any (docs/FLAKINESS.md 14.3). */
  profile?: string | null
  /** Where it ran (docs/FLAKINESS.md 14.5); a run recorded before the container backend ran on the host. */
  environment?: RunEnvironment | null
}

/** Where a run ran: the backend, and in a container the engine, the image id and the limits it resolved to. */
export interface RunEnvironment {
  backend: 'host' | 'container'
  /** `docker 29.2.1`. */
  engine?: string | null
  /** The image's id (its digest), never its tag. */
  imageId?: string | null
  /** Each limit as the engine took it. */
  limits?: Record<string, string> | null
  /** From asking for the container to its start; not part of the run's wall time. */
  containerStartMs?: number | null
  /** The run's own cgroup: the share of CPU periods it was throttled in, its peak memory and its out-of-memory kills. */
  throttledShare?: number | null
  memPeakMb?: number | null
  oomKills?: number | null
}

export type Severity = 'high' | 'medium' | 'low'
