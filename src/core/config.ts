import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { REPORT_FORMATS, RUNNER_KINDS, type ReportFormat, type RunnerKind } from './model.js'

/** Config files, in the order they are looked for. The first that exists wins. */
export const CONFIG_FILES = ['bbyu.config.yaml', 'bbyu.config.yml', '.bbyu/config.yaml'] as const

export interface VariantConfig {
  run?: string
  run_files?: string
  run_except?: string
  report?: string
  format?: ReportFormat
  env?: Record<string, string>
}

export interface SuiteConfig {
  runner: RunnerKind
  /** Directory the suite runs in, relative to the project root. */
  cwd: string
  run?: string
  /**
   * Command that runs only some test files: `{files}` becomes the shell-quoted
   * files, `{files:<fmt>}` repeats <fmt> per file with `%` replaced by it.
   */
  run_files?: string
  /**
   * Command that runs the suite without some tests: `{tests:<fmt>}` repeats <fmt>
   * per test with `%n` its name, `%f` its file and `%t` both as `file:name`, each
   * shell-quoted. ExUnit, Playwright and GdUnit4 have a default (see docs).
   */
  run_except?: string
  /** Flake hunt (docs/FLAKINESS.md 4): runs the tests `{n}` times in one process; `{files}` as in run_files. */
  run_repeat?: string
  /** Flake hunt: runs `{n}` copies of the tests in parallel; `{files}` as in run_files. */
  run_copies?: string
  /** Flake hunt: runs with random seed `{seed}`; `{files}` as in run_files. ExUnit needs none. */
  run_seed?: string
  /** Runs once in the suite's cwd of each worktree bbyu makes, before anything is timed: installs what git ignores (`composer install`). */
  setup?: string
  /** Runs in the suite's cwd after a timeout, for what the run left behind (`docker compose down`). */
  stop?: string
  report?: string
  format?: ReportFormat
  /** Explicit mutant list (JSON), relative to cwd. */
  mutants?: string
  /** Globs of test files, relative to cwd. */
  tests: string[]
  /** Globs of non-test code the suite exercises, relative to cwd. */
  code: string[]
  /** Declared layer name to a glob relative to cwd. */
  layers: Record<string, string>
  variants: Record<string, VariantConfig>
  env: Record<string, string>
  /** Seconds before a run is killed. */
  timeout: number
  /** Test workers the runner uses, for parallel efficiency. */
  workers: number
  /**
   * Quarantined tests, for runners with no tags of their own (GdUnit4): the
   * test as reports name it (`file › name`, or the name alone), the ticket and
   * the expiry date. The `quarantine` rule checks the ticket and date.
   */
  quarantine: QuarantineEntry[]
}

export interface QuarantineEntry {
  test: string
  ticket: string | null
  until: string | null
}

export type RuleLevel = 'off' | 'warn' | 'error'
export type RuleSetting = RuleLevel | [RuleLevel] | [RuleLevel, Record<string, unknown>]

export interface BbyuConfig {
  suites: Record<string, SuiteConfig>
  budgets: { small_ms: number; medium_ms: number; top_percent: number; slow_factor: number }
  ab: { reps: number; max_load: number; min_gain: number; max_retries: number; seed: number; max_gpu_util: number | null }
  mutate: { cap: number; seed: number; workers: number; map: Record<string, string[]> }
  embeddings: { url: string; model: string } | null
  /** `off` (the default) keeps bbyu fully deterministic: no model is ever asked. */
  inference: 'off' | 'on'
  preset: 'recommended' | 'strict'
  rules: Record<string, RuleSetting>
  overrides: { files: string[]; rules: Record<string, RuleSetting> }[]
  probe: ProbeConfig
  claims: ClaimsConfig
  advise: AdviseConfig
  /** The flake record (docs/FLAKINESS.md 5): co-failure clusters join tests within this Jaccard distance. */
  flake: FlakeConfig
  /** Native linters and formatters whose diagnostics bbyu reads (PLAN 6.0). */
  lint_sources: LintSourceConfig[]
  /** Host load sampled during runs, and its association with flakes (docs/FLAKINESS.md 14). */
  load: LoadConfig
  /** Reduced-hardware profiles by name, beside the built-in ones (docs/FLAKINESS.md 14.3). */
  profiles: Record<string, ProfileConfig>
  /** The profile that matches the hardware CI really has: failures at or above it are real flakes. */
  ci_profile: string | null
  /** The gap record (PLAN 14.2). */
  feedback: FeedbackConfig
  /** Where profiles take effect: on the host, or in a container (docs/FLAKINESS.md 14.5). */
  hardware: HardwareConfig
}

/** The backend profiles apply through (docs/FLAKINESS.md 14.5). */
export type Backend = 'host' | 'container'

export interface HardwareConfig {
  /** `host` (the default): taskset and systemd-run. `container`: every run goes into the image. */
  backend: Backend
  container: ContainerConfig
}

export interface ContainerConfig {
  /** Any CLI that takes docker's flags. */
  engine: string
  /** An image by name or id; or null with `build`. */
  image: string | null
  /** A context and a Dockerfile, relative to the project root, built once and tagged with the hash of both. */
  build: { context: string; dockerfile: string } | null
  /** Where the worktree is mounted. */
  workdir: string
  /** Extra mounts as `host:container[:ro]`, the host side relative to the project root. */
  mounts: string[]
  /** `uid:gid`; null runs as the caller's uid and gid. */
  user: string | null
  /** Names of variables passed through from bbyu's environment; values are never stored. */
  env: string[]
  /** `host`, `none`, or a named network. */
  network: string
  /** `none` withholds the GPU; `all` grants every GPU. */
  gpu: 'none' | 'all'
  /** Passed to the engine's create as written, and shown in the resolved command. */
  args: string[]
}

/** Read and write limits on the disk under the worktree. Bandwidth as a size per second; operations per second as a count. */
export interface IoLimits {
  read_bps?: string
  write_bps?: string
  read_iops?: number
  write_iops?: number
}

export interface FeedbackConfig {
  /** `selftest --target` records a `rule-miss` gap for a rule whose recall there is under this. */
  min_recall: number
  /** Where `bbyu gap report` files issues (`owner/name`); null for package.json's repository. */
  repo: string | null
  /** The session-start hook's line about open gaps. */
  nudge: 'on' | 'off'
  /** That line at most once in this many days. */
  nudge_days: number
  /** `bbyu gap report --all` takes at most this many gaps. */
  max_per_run: number
}

/** A reduced-hardware profile (docs/FLAKINESS.md 14.3). Every field is optional; an empty profile is full hardware. */
export interface ProfileConfig {
  /** A core count (1 or more), or a share of the machine's cores (below 1). */
  cpus?: number
  /** CPU quota in percent of one core (systemd CPUQuota=; 200 is two cores' worth). */
  cpu_quota?: number
  /** A CPU stressor runs beside the suite (stress-ng --cpu 0). */
  cpu_stress?: boolean
  /** A hard memory cap with swap off, as systemd reads it: `4G`, `512M`. */
  memory?: string
  /** Read and write bandwidth on the suite's disk, as systemd reads it (`50M`); or each limit apart, operations per second only in a container. */
  io?: string | IoLimits
  /** `busy`: flake.gpu_stress runs beside the suite. `software`: software rendering. `none` and `all`: the container withholds or grants the GPU. */
  gpu?: 'busy' | 'software' | 'none' | 'all'
  /** `host` or `container`; the default is `hardware.backend`. */
  backend?: Backend
  /** Container only: this many of the lowest-numbered cores bbyu may use (`--cpuset-cpus`). */
  cpuset?: number
  /** Container only: the size of /dev/shm. */
  shm?: string
  /** Container only: the most processes and threads. */
  pids?: number
  /** Container only: `host`, `none` or a named network. */
  network?: string
  env?: Record<string, string>
  /** A command template around everything else, with `{cmd}`: a container command, say. */
  wrap?: string
  /** The suite's timeout is multiplied by this; the default is the inverse of the CPU share. */
  timeout_factor?: number
}

export interface LoadConfig {
  /** Milliseconds between samples; 0 turns the sampler off. */
  sample_ms: number
  /** Runs per suite whose samples are kept; older runs keep their summary only. */
  keep_runs: number
  /** An association is reported when the AUC interval's lower bound clears 0.5 plus this. */
  min_effect: number
  /** Failing and passing observations with samples each needs before a verdict. */
  min_obs: number
  /** A speed result whose arms differ in mean foreign CPU or GPU load (0 to 1) by more than this is noisy. */
  arm_gap: number
}

export interface FlakeConfig {
  /** Co-failure clusters join tests within this Jaccard distance. */
  cluster_distance: number
  /** Repetitions per condition in a hunt; a condition stops early once it has failed twice. */
  reps: number
  /** Seconds a hunt may spend unless --budget says otherwise. */
  budget: number
  /** Parallel copies for the parallel-copies perturbation. */
  copies: number
  /** CPU quota (percent) the cpu-quota perturbation starts from. */
  cpu_quota: number
  /**
   * Perturbation name to a command template that replaces the built-in one:
   * `{cmd}` is the run as \`/bin/sh -c '...'\`, `{quota}` the CPU quota and
   * `{time}` the faked clock. The first word (after VAR=value pairs) is the tool.
   */
  wrappers: Record<string, string>
  /** Consecutive passes `bbyu flake verify` may ask for before it answers "not confirmed". */
  verify_max: number
  /** Open quarantines a suite may hold before `bbyu check` fails. */
  quarantine_max: number
  /** Seconds of test runs the turn-end hunt of changed tests may spend. */
  hook_budget_s: number
  /** The memory cap of the memory-cap perturbation, as systemd reads it. */
  memory_cap: string
  /** The command a `gpu: busy` profile runs beside the suite; null picks `stress-ng --gpu 1` when installed. */
  gpu_stress: string | null
  /** A `gpu: busy` run counts only when the sampled foreign GPU utilisation averaged at least this (percent). */
  gpu_busy_min: number
  /** The hardware sweep stops descending once more than this share of the suite's tests fail. */
  sweep_stop: number
  /** quota-vs-cores: a throttled share under the quota above this (percent) counts as oversubscribed. */
  oversub_min: number
  /** quota-vs-cores: the N of `cpus: N` against `cpuset: N`. */
  oversub_cpus: number
}

export const LINT_TOOLS = ['credo', 'eslint', 'biome'] as const
export type LintTool = (typeof LINT_TOOLS)[number]

/** Report formats a linter's output is read in: a tool's own JSON, or one many tools write. */
export const LINT_FORMATS = [...LINT_TOOLS, 'sarif', 'gitlab'] as const
export type LintFormat = (typeof LINT_FORMATS)[number]

export interface LintSourceConfig {
  /** The tool's name. `credo`, `eslint` and `biome` are read by name; any other linter names its `format`. */
  tool: string
  /**
   * `lint`: a report of diagnostics, mapped to bbyu rules. `format`: a check
   * per file that exits 1 on an unformatted one. `check`: any command
   * (`just lint`), judged by its exit code alone.
   */
  kind: 'lint' | 'format' | 'check'
  /** How a linter's report reads; the tool's own for credo, eslint and biome. */
  format?: LintFormat
  /** Linter: the command that prints the JSON report. Formatter: the check, with `{file}` for the file (appended when absent). */
  run?: string
  /** Directory the command runs in and report paths are relative to, from the project root. */
  cwd: string
  /** Native rule name to bbyu rule id, over the tool's default map. */
  map: Record<string, string>
  /** Globs (relative to cwd) of the files the tool covers; default: every file of its language. */
  files: string[]
}

export interface AdviseConfig {
  /** collapse-matrix: share of suite time (0..1) a generated family must hold. */
  matrix_share: number
  /** shard-by-time: measured wall time over planned shard time (summed test time / workers) that counts as off plan. */
  shard_factor: number
}

export interface ClaimsConfig {
  /** Cosine similarity above which two embedded claims are a candidate pair. */
  threshold: number
  /** Token-set (Jaccard) similarity above which two claims are a candidate pair when no embeddings are configured. */
  token_threshold: number
}

export interface ProbeConfig {
  /** Paths (relative to the project root) the hermetic sandbox leaves writable. */
  writable: string[]
  /** Shuffled runs the order probe makes. */
  seeds: number
  seed: number
  /** The suite variant that runs GdUnit4 under `--headless`, for the display probe. */
  headless_variant: string
  /** Shard name to test-file globs (relative to the suite's cwd); by default each test file is a shard. */
  shards: Record<string, string[]>
  /** GDScript functions (`path/to/script.gd:function`, relative to the suite's cwd) whose calls the repeated-setup probe records. */
  memo: string[]
}

export interface LoadedConfig {
  config: BbyuConfig
  /** Absolute path of the file read, or null when defaults are in use. */
  file: string | null
}

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly key: string,
    detail: string,
  ) {
    super(`${file}: ${key}: ${detail}`)
    this.name = 'ConfigError'
  }
}

export function defaultConfig(): BbyuConfig {
  return {
    suites: {},
    budgets: { small_ms: 100, medium_ms: 2000, top_percent: 1, slow_factor: 3 },
    ab: { reps: 5, max_load: 4.0, min_gain: 0.05, max_retries: 10, seed: 1, max_gpu_util: null },
    mutate: { cap: 200, seed: 1, workers: 1, map: {} },
    embeddings: null,
    inference: 'off',
    preset: 'recommended',
    rules: {},
    overrides: [],
    probe: { writable: [], seeds: 3, seed: 1, headless_variant: 'headless', shards: {}, memo: [] },
    claims: { threshold: 0.85, token_threshold: 0.5 },
    advise: { matrix_share: 0.1, shard_factor: 1.25 },
    flake: { cluster_distance: 0.5, reps: 3, budget: 900, copies: 4, cpu_quota: 25, wrappers: {}, verify_max: 60, quarantine_max: 5, hook_budget_s: 60, memory_cap: '1G', gpu_stress: null, gpu_busy_min: 50, sweep_stop: 0.2, oversub_min: 25, oversub_cpus: 2 },
    lint_sources: [],
    load: { sample_ms: 1000, keep_runs: 200, min_effect: 0.15, min_obs: 3, arm_gap: 0.2 },
    profiles: {},
    ci_profile: null,
    feedback: { min_recall: 0.8, repo: null, nudge: 'on', nudge_days: 7, max_per_run: 5 },
    hardware: { backend: 'host', container: { engine: 'docker', image: null, build: null, workdir: '/work', mounts: [], user: null, env: [], network: 'host', gpu: 'none', args: [] } },
  }
}

export const SUITE_DEFAULTS = { timeout: 3600, workers: 1 }

/** Find the config file for a project root. */
export function findConfigFile(root: string): string | null {
  for (const f of CONFIG_FILES) {
    const p = path.join(root, f)
    if (existsSync(p)) return p
  }
  return null
}

export function loadConfig(root: string): LoadedConfig {
  const file = findConfigFile(root)
  if (!file) return { config: defaultConfig(), file: null }
  return { config: parseConfig(readFileSync(file, 'utf8'), path.relative(root, file) || file), file }
}

/** Parse and validate config text. `file` is used only in error messages. */
export function parseConfig(text: string, file = 'bbyu.config.yaml'): BbyuConfig {
  let raw: unknown
  try {
    raw = YAML.parse(text)
  } catch (e) {
    throw new ConfigError(file, '(document)', `not valid YAML: ${(e as Error).message.split('\n')[0]}`)
  }
  if (raw === null || raw === undefined) return defaultConfig()
  return validate(raw, new Ctx(file))
}

class Ctx {
  constructor(readonly file: string) {}
  fail(key: string, detail: string): never {
    throw new ConfigError(this.file, key, detail)
  }
}

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function obj(c: Ctx, key: string, v: unknown, allowed: readonly string[] | null): Obj {
  if (!isObj(v)) c.fail(key, 'expected a mapping')
  if (allowed) {
    for (const k of Object.keys(v)) {
      if (!allowed.includes(k)) c.fail(key ? `${key}.${k}` : k, `unknown key (expected one of: ${allowed.join(', ')})`)
    }
  }
  return v
}

function str(c: Ctx, key: string, v: unknown): string {
  if (typeof v !== 'string' || v === '') c.fail(key, 'expected a non-empty string')
  return v
}

function num(c: Ctx, key: string, v: unknown, min: number, max = Infinity): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) c.fail(key, 'expected a number')
  if (v < min || v > max) c.fail(key, `expected a number from ${min}${max === Infinity ? '' : ` to ${max}`}`)
  return v
}

function int(c: Ctx, key: string, v: unknown, min: number): number {
  const n = num(c, key, v, min)
  if (!Number.isInteger(n)) c.fail(key, 'expected a whole number')
  return n
}

function oneOf<T extends string>(c: Ctx, key: string, v: unknown, options: readonly T[]): T {
  if (typeof v !== 'string' || !options.includes(v as T)) c.fail(key, `expected one of: ${options.join(', ')}`)
  return v as T
}

function strList(c: Ctx, key: string, v: unknown): string[] {
  if (typeof v === 'string') return [v]
  if (!Array.isArray(v)) c.fail(key, 'expected a list of strings')
  return v.map((x, i) => str(c, `${key}[${i}]`, x))
}

function strMap(c: Ctx, key: string, v: unknown): Record<string, string> {
  const o = obj(c, key, v, null)
  const out: Record<string, string> = {}
  for (const [k, x] of Object.entries(o)) out[k] = typeof x === 'number' || typeof x === 'boolean' ? String(x) : str(c, `${key}.${k}`, x)
  return out
}

const TOP_KEYS = ['suites', 'budgets', 'ab', 'mutate', 'embeddings', 'inference', 'preset', 'rules', 'overrides', 'probe', 'claims', 'advise', 'flake', 'lint_sources', 'load', 'profiles', 'ci_profile', 'feedback', 'hardware'] as const
const SUITE_KEYS = ['runner', 'cwd', 'run', 'run_files', 'run_except', 'run_repeat', 'run_copies', 'run_seed', 'setup', 'stop', 'mutants', 'report', 'format', 'tests', 'code', 'layers', 'variants', 'env', 'timeout', 'workers', 'quarantine'] as const
const VARIANT_KEYS = ['run', 'run_files', 'run_except', 'report', 'format', 'env'] as const
const RULE_LEVELS: readonly RuleLevel[] = ['off', 'warn', 'error']

const LINT_SOURCE_KEYS = ['tool', 'kind', 'format', 'run', 'cwd', 'map', 'files'] as const

function lintSource(c: Ctx, key: string, v: unknown): LintSourceConfig {
  const o = obj(c, key, v, LINT_SOURCE_KEYS)
  const kind = o.kind === undefined ? 'lint' : oneOf(c, `${key}.kind`, o.kind, ['lint', 'format', 'check'] as const)
  const tool = str(c, `${key}.tool`, o.tool)
  if (kind !== 'lint' && o.run === undefined) c.fail(`${key}.run`, kind === 'format' ? 'a formatter needs the check command' : 'a check needs its command')
  if (kind !== 'lint' && o.format !== undefined) c.fail(`${key}.format`, 'only a linter (kind: lint) has a report format')
  const own = (LINT_TOOLS as readonly string[]).includes(tool) ? (tool as LintFormat) : undefined
  if (kind === 'lint' && o.format === undefined && !own) c.fail(`${key}.format`, `needed for ${tool}: one of sarif, gitlab (or kind: check, to go by its exit code alone)`)
  const format = kind !== 'lint' ? undefined : o.format === undefined ? own : oneOf(c, `${key}.format`, o.format, LINT_FORMATS)
  return {
    tool,
    kind,
    ...(format ? { format } : {}),
    ...(o.run !== undefined ? { run: str(c, `${key}.run`, o.run) } : {}),
    cwd: o.cwd === undefined ? '.' : str(c, `${key}.cwd`, o.cwd),
    map: o.map === undefined ? {} : strMap(c, `${key}.map`, o.map),
    files: o.files === undefined ? [] : strList(c, `${key}.files`, o.files),
  }
}

function lintSources(c: Ctx, v: unknown): LintSourceConfig[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) c.fail('lint_sources', 'expected a list')
  return v.map((x, i) => lintSource(c, `lint_sources[${i}]`, x))
}

/** The `load` section (docs/FLAKINESS.md 14): the sampler's period and retention, and the association thresholds. */
function loadSection(c: Ctx, raw: unknown, into: LoadConfig) {
  section(c, 'load', raw, into, {
    sample_ms: (k, v) => {
      const ms = int(c, k, v, 0)
      if (ms > 0 && ms < 100) c.fail(k, 'must be 0 (off) or at least 100')
      return ms
    },
    keep_runs: (k, v) => int(c, k, v, 1),
    min_effect: (k, v) => num(c, k, v, 0, 0.5),
    min_obs: (k, v) => int(c, k, v, 2),
    arm_gap: (k, v) => num(c, k, v, 0, 1),
  })
}

/** The `flake` section (docs/FLAKINESS.md 4, 5, 14.3). */
function flakeSection(c: Ctx, raw: unknown, into: FlakeConfig) {
  section(c, 'flake', raw, into, {
    cluster_distance: (k, v) => num(c, k, v, 0, 1),
    reps: (k, v) => int(c, k, v, 1),
    budget: (k, v) => num(c, k, v, 1),
    copies: (k, v) => int(c, k, v, 2),
    cpu_quota: (k, v) => num(c, k, v, 1, 100),
    verify_max: (k, v) => int(c, k, v, 2),
    quarantine_max: (k, v) => int(c, k, v, 0),
    hook_budget_s: (k, v) => num(c, k, v, 1),
    memory_cap: (k, v) => size(c, k, v),
    gpu_stress: (k, v) => (v === null ? null : str(c, k, v)),
    gpu_busy_min: (k, v) => num(c, k, v, 0, 100),
    sweep_stop: (k, v) => num(c, k, v, 0, 1),
    oversub_min: (k, v) => num(c, k, v, 0, 100),
    oversub_cpus: (k, v) => int(c, k, v, 1),
    wrappers: (k, v) => {
      const o = strMap(c, k, v)
      for (const [name, t] of Object.entries(o)) if (!t.includes('{cmd}')) c.fail(`${k}.${name}`, 'must contain {cmd}')
      return o
    },
  })
}

/** `profiles` and `ci_profile` (docs/FLAKINESS.md 14.3). */
function profilesSection(c: Ctx, top: Obj, cfg: BbyuConfig) {
  if (top.profiles !== undefined && top.profiles !== null) for (const [name, p] of Object.entries(obj(c, 'profiles', top.profiles, null))) cfg.profiles[name] = profile(c, `profiles.${name}`, p)
  if (top.ci_profile !== undefined && top.ci_profile !== null) {
    cfg.ci_profile = str(c, 'ci_profile', top.ci_profile)
    const known = [...Object.keys(builtinProfiles(cfg)), ...Object.keys(cfg.profiles)]
    if (!known.includes(cfg.ci_profile)) c.fail('ci_profile', `no profile ${cfg.ci_profile} (has: ${[...new Set(known)].join(', ')})`)
  }
}

/** Profiles every project has; a configured profile of the same name replaces one (docs/FLAKINESS.md 14.3). */
export const BUILTIN_PROFILES: Readonly<Record<string, ProfileConfig>> = {
  half: { cpus: 0.5 },
  quarter: { cpus: 0.25 },
  '2c': { cpus: 2 },
  '1c': { cpus: 1 },
}

/** The top of a sweep under the container backend: the same image, no limit. A built-in profile only under that backend. */
export const CONTAINER_FULL = 'container-full'

/** The built-in profiles of a config: `container-full` joins them under the container backend. */
export function builtinProfiles(cfg: Pick<BbyuConfig, 'hardware'>): Record<string, ProfileConfig> {
  return cfg.hardware.backend === 'container' ? { ...BUILTIN_PROFILES, [CONTAINER_FULL]: { backend: 'container' } } : { ...BUILTIN_PROFILES }
}

const PROFILE_KEYS = ['cpus', 'cpu_quota', 'cpu_stress', 'memory', 'io', 'gpu', 'env', 'wrap', 'timeout_factor', 'backend', 'cpuset', 'shm', 'pids', 'network'] as const
const IO_KEYS = ['read_bps', 'write_bps', 'read_iops', 'write_iops'] as const

/** A size as systemd reads it: a number with an optional K, M, G or T. */
function size(c: Ctx, key: string, v: unknown): string {
  const s = typeof v === 'number' ? String(v) : str(c, key, v)
  if (!/^\d+(\.\d+)?[KMGT]?$/.test(s)) c.fail(key, `expected a size such as 512M or 4G, got ${JSON.stringify(v)}`)
  return s
}

function profile(c: Ctx, key: string, v: unknown): ProfileConfig {
  const o = obj(c, key, v, PROFILE_KEYS)
  const p: ProfileConfig = {}
  if (o.cpus !== undefined) {
    p.cpus = num(c, `${key}.cpus`, o.cpus, 0)
    if (p.cpus <= 0 || (p.cpus > 1 && !Number.isInteger(p.cpus))) c.fail(`${key}.cpus`, 'a whole number of cores, or a share between 0 and 1')
  }
  if (o.cpu_quota !== undefined) p.cpu_quota = num(c, `${key}.cpu_quota`, o.cpu_quota, 1)
  if (o.cpu_stress !== undefined) {
    if (typeof o.cpu_stress !== 'boolean') c.fail(`${key}.cpu_stress`, 'expected true or false')
    p.cpu_stress = o.cpu_stress as boolean
  }
  if (o.memory !== undefined) p.memory = size(c, `${key}.memory`, o.memory)
  if (o.io !== undefined) p.io = io(c, `${key}.io`, o.io)
  if (o.gpu !== undefined) p.gpu = oneOf(c, `${key}.gpu`, o.gpu, ['busy', 'software', 'none', 'all'] as const)
  containerFields(c, key, o, p)
  if (o.env !== undefined) p.env = strMap(c, `${key}.env`, o.env)
  if (o.wrap !== undefined) {
    p.wrap = str(c, `${key}.wrap`, o.wrap)
    if (!p.wrap.includes('{cmd}')) c.fail(`${key}.wrap`, 'must contain {cmd}')
  }
  if (o.timeout_factor !== undefined) p.timeout_factor = num(c, `${key}.timeout_factor`, o.timeout_factor, 1)
  return p
}

/** `io: 50M` limits both directions' bandwidth; an object limits each apart. */
function io(c: Ctx, key: string, v: unknown): string | IoLimits {
  if (typeof v !== 'object' || v === null) return size(c, key, v)
  const o = obj(c, key, v, IO_KEYS)
  const out: IoLimits = {}
  if (o.read_bps !== undefined) out.read_bps = size(c, `${key}.read_bps`, o.read_bps)
  if (o.write_bps !== undefined) out.write_bps = size(c, `${key}.write_bps`, o.write_bps)
  if (o.read_iops !== undefined) out.read_iops = int(c, `${key}.read_iops`, o.read_iops, 1)
  if (o.write_iops !== undefined) out.write_iops = int(c, `${key}.write_iops`, o.write_iops, 1)
  return out
}

/** The profile fields only the container backend honours, and the backend itself. */
function containerFields(c: Ctx, key: string, o: Obj, p: ProfileConfig) {
  if (o.backend !== undefined) p.backend = oneOf(c, `${key}.backend`, o.backend, ['host', 'container'] as const)
  if (o.cpuset !== undefined) p.cpuset = int(c, `${key}.cpuset`, o.cpuset, 1)
  if (o.shm !== undefined) p.shm = size(c, `${key}.shm`, o.shm)
  if (o.pids !== undefined) p.pids = int(c, `${key}.pids`, o.pids, 1)
  if (o.network !== undefined) p.network = str(c, `${key}.network`, o.network)
}

/** `feedback` (PLAN 14): gaps and `bbyu gap report`. */
function feedbackSection(c: Ctx, raw: unknown, into: FeedbackConfig) {
  section(c, 'feedback', raw, into, {
    min_recall: (k, v) => num(c, k, v, 0, 1),
    repo: (k, v) => {
      if (v === null) return null
      const r = str(c, k, v)
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) c.fail(k, 'expected owner/name of a GitHub repository')
      return r
    },
    nudge: (k, v) => oneOf(c, k, v, ['on', 'off'] as const),
    nudge_days: (k, v) => int(c, k, v, 1),
    max_per_run: (k, v) => int(c, k, v, 1),
  })
}

/** `hardware` (docs/FLAKINESS.md 14.5). */
function hardwareSection(c: Ctx, raw: unknown, into: HardwareConfig) {
  section(c, 'hardware', raw, into, {
    backend: (k, v) => oneOf(c, k, v, ['host', 'container'] as const),
    container: (k, v) => {
      section(c, k, v, into.container, containerSpec(c))
      if (into.container.image && into.container.build) c.fail(k, 'set image or build, not both')
      return into.container
    },
  })
}

function containerSpec(c: Ctx): { [K in keyof ContainerConfig]: (k: string, v: unknown) => ContainerConfig[K] } {
  const each = (k: string, v: unknown, re: RegExp, why: string) =>
    strList(c, k, v).map((x, i) => {
      if (!re.test(x)) c.fail(`${k}[${i}]`, why)
      return x
    })
  return {
    engine: (k, v) => str(c, k, v),
    image: (k, v) => (v === null ? null : str(c, k, v)),
    build: (k, v) => {
      if (v === null) return null
      const b = obj(c, k, v, ['context', 'dockerfile'])
      const context = b.context === undefined ? '.' : str(c, `${k}.context`, b.context)
      return { context, dockerfile: b.dockerfile === undefined ? `${context}/Dockerfile` : str(c, `${k}.dockerfile`, b.dockerfile) }
    },
    workdir: (k, v) => {
      const w = str(c, k, v)
      if (!w.startsWith('/')) c.fail(k, 'must be an absolute path in the container')
      return w
    },
    mounts: (k, v) => each(k, v, /^[^:]+:\/[^:]*(:(ro|rw))?$/, 'expected host:/container or host:/container:ro'),
    user: (k, v) => (v === null ? null : str(c, k, v)),
    env: (k, v) => each(k, v, /^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name only: values are never written into the config'),
    network: (k, v) => str(c, k, v),
    gpu: (k, v) => oneOf(c, k, v, ['none', 'all'] as const),
    args: (k, v) => strList(c, k, v),
  }
}

function validate(raw: unknown, c: Ctx): BbyuConfig {
  const top = obj(c, '', raw, TOP_KEYS)
  const cfg = defaultConfig()

  if (top.suites !== undefined && top.suites !== null) {
    const suites = obj(c, 'suites', top.suites, null)
    for (const [name, s] of Object.entries(suites)) cfg.suites[name] = suite(c, `suites.${name}`, s)
  }
  section(c, 'budgets', top.budgets, cfg.budgets, {
    small_ms: (k, v) => num(c, k, v, 0),
    medium_ms: (k, v) => num(c, k, v, 0),
    top_percent: (k, v) => num(c, k, v, 0, 100),
    slow_factor: (k, v) => num(c, k, v, 1),
  })
  if (cfg.budgets.medium_ms < cfg.budgets.small_ms) c.fail('budgets.medium_ms', 'must not be below budgets.small_ms')
  section(c, 'ab', top.ab, cfg.ab, {
    reps: (k, v) => int(c, k, v, 1),
    max_load: (k, v) => num(c, k, v, 0),
    min_gain: (k, v) => num(c, k, v, 0),
    max_retries: (k, v) => int(c, k, v, 0),
    seed: (k, v) => int(c, k, v, 0),
    max_gpu_util: (k, v) => (v === null ? null : num(c, k, v, 0, 100)),
  })
  loadSection(c, top.load, cfg.load)
  section(c, 'mutate', top.mutate, cfg.mutate, {
    cap: (k, v) => int(c, k, v, 1),
    seed: (k, v) => int(c, k, v, 0),
    workers: (k, v) => int(c, k, v, 1),
    map: (k, v) => {
      const o = obj(c, k, v, null)
      return Object.fromEntries(Object.entries(o).map(([g, t]) => [g, strList(c, `${k}.${g}`, t)]))
    },
  })
  section(c, 'probe', top.probe, cfg.probe, {
    writable: (k, v) => strList(c, k, v),
    seeds: (k, v) => int(c, k, v, 1),
    seed: (k, v) => int(c, k, v, 0),
    headless_variant: (k, v) => str(c, k, v),
    shards: (k, v) => {
      const o = obj(c, k, v, null)
      return Object.fromEntries(Object.entries(o).map(([name, globs]) => [name, strList(c, `${k}.${name}`, globs)]))
    },
    memo: (k, v) =>
      strList(c, k, v).map((m, i) => {
        if (!/^[^:]+\.gd:[A-Za-z_][A-Za-z0-9_]*$/.test(m)) c.fail(`${k}[${i}]`, 'expected path/to/script.gd:function')
        return m
      }),
  })
  section(c, 'claims', top.claims, cfg.claims, {
    threshold: (k, v) => num(c, k, v, 0, 1),
    token_threshold: (k, v) => num(c, k, v, 0, 1),
  })
  cfg.lint_sources = lintSources(c, top.lint_sources)
  section(c, 'advise', top.advise, cfg.advise, {
    matrix_share: (k, v) => num(c, k, v, 0, 1),
    shard_factor: (k, v) => num(c, k, v, 1),
  })
  flakeSection(c, top.flake, cfg.flake)
  hardwareSection(c, top.hardware, cfg.hardware)
  profilesSection(c, top, cfg)
  feedbackSection(c, top.feedback, cfg.feedback)
  if (top.embeddings !== undefined && top.embeddings !== null) {
    const e = obj(c, 'embeddings', top.embeddings, ['url', 'model'])
    cfg.embeddings = { url: str(c, 'embeddings.url', e.url), model: str(c, 'embeddings.model', e.model) }
  }
  if (top.inference !== undefined) {
    // YAML reads a bare `off` as the string "off"; accept booleans as well.
    const v = top.inference === false ? 'off' : top.inference === true ? 'on' : top.inference
    cfg.inference = oneOf(c, 'inference', v, ['off', 'on'] as const)
  }
  if (top.preset !== undefined) cfg.preset = oneOf(c, 'preset', top.preset, ['recommended', 'strict'] as const)
  if (top.rules !== undefined && top.rules !== null) cfg.rules = rules(c, 'rules', top.rules)
  if (top.overrides !== undefined && top.overrides !== null) {
    if (!Array.isArray(top.overrides)) c.fail('overrides', 'expected a list')
    cfg.overrides = top.overrides.map((o, i) => {
      const k = `overrides[${i}]`
      const v = obj(c, k, o, ['files', 'rules'])
      return { files: strList(c, `${k}.files`, v.files), rules: rules(c, `${k}.rules`, v.rules ?? {}) }
    })
  }
  return cfg
}

/** Validate a flat mapping of known keys into `target`, one parser per key. */
function section<T extends object>(c: Ctx, key: string, raw: unknown, target: T, spec: { [K in keyof T]: (k: string, v: unknown) => T[K] }) {
  if (raw === undefined || raw === null) return
  const o = obj(c, key, raw, Object.keys(spec))
  for (const k of Object.keys(spec) as (keyof T & string)[]) {
    if (o[k] !== undefined) target[k] = spec[k](`${key}.${k}`, o[k])
  }
}

function suite(c: Ctx, key: string, raw: unknown): SuiteConfig {
  const s = obj(c, key, raw, SUITE_KEYS)
  if (s.runner === undefined) c.fail(`${key}.runner`, `required (one of: ${RUNNER_KINDS.join(', ')})`)
  const out: SuiteConfig = {
    runner: oneOf(c, `${key}.runner`, s.runner, RUNNER_KINDS),
    cwd: s.cwd === undefined ? '.' : str(c, `${key}.cwd`, s.cwd),
    tests: s.tests === undefined ? [] : strList(c, `${key}.tests`, s.tests),
    code: s.code === undefined ? [] : strList(c, `${key}.code`, s.code),
    layers: s.layers === undefined ? {} : strMap(c, `${key}.layers`, s.layers),
    variants: {},
    env: s.env === undefined ? {} : strMap(c, `${key}.env`, s.env),
    timeout: s.timeout === undefined ? SUITE_DEFAULTS.timeout : num(c, `${key}.timeout`, s.timeout, 1),
    workers: s.workers === undefined ? SUITE_DEFAULTS.workers : int(c, `${key}.workers`, s.workers, 1),
    quarantine: quarantine(c, `${key}.quarantine`, s.quarantine),
  }
  if (path.isAbsolute(out.cwd)) c.fail(`${key}.cwd`, 'must be relative to the project root')
  for (const k of ['run', 'run_files', 'run_except', 'run_repeat', 'run_copies', 'run_seed', 'setup', 'stop', 'mutants', 'report'] as const) if (s[k] !== undefined) out[k] = str(c, `${key}.${k}`, s[k])
  for (const [k, want] of [['run_repeat', '{n}'], ['run_copies', '{n}'], ['run_seed', '{seed}']] as const) if (out[k] !== undefined && !out[k]!.includes(want)) c.fail(`${key}.${k}`, `must contain ${want}`)
  if (s.format !== undefined) out.format = oneOf(c, `${key}.format`, s.format, REPORT_FORMATS)
  if (s.variants !== undefined && s.variants !== null) {
    const vs = obj(c, `${key}.variants`, s.variants, null)
    for (const [name, v] of Object.entries(vs)) out.variants[name] = variant(c, `${key}.variants.${name}`, v)
  }
  return out
}

/** Quarantine entries: only `test` is required here, so the `quarantine` rule can report a missing ticket or date. */
function quarantine(c: Ctx, key: string, raw: unknown): QuarantineEntry[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) c.fail(key, 'expected a list of { test, ticket, until }')
  return raw.map((x, i) => {
    const o = obj(c, `${key}[${i}]`, x, ['test', 'ticket', 'until'])
    const opt = (k: 'ticket' | 'until') => {
      const v = o[k]
      if (v === undefined || v === null || v === '') return null
      if (v instanceof Date) return v.toISOString().slice(0, 10)
      return typeof v === 'number' ? String(v) : str(c, `${key}[${i}].${k}`, v)
    }
    return { test: str(c, `${key}[${i}].test`, o.test), ticket: opt('ticket'), until: opt('until') }
  })
}

function variant(c: Ctx, key: string, raw: unknown): VariantConfig {
  const o = obj(c, key, raw, VARIANT_KEYS)
  const out: VariantConfig = {}
  if (o.run !== undefined) out.run = str(c, `${key}.run`, o.run)
  if (o.run_files !== undefined) out.run_files = str(c, `${key}.run_files`, o.run_files)
  if (o.run_except !== undefined) out.run_except = str(c, `${key}.run_except`, o.run_except)
  if (o.report !== undefined) out.report = str(c, `${key}.report`, o.report)
  if (o.format !== undefined) out.format = oneOf(c, `${key}.format`, o.format, REPORT_FORMATS)
  if (o.env !== undefined) out.env = strMap(c, `${key}.env`, o.env)
  return out
}

function rules(c: Ctx, key: string, raw: unknown): Record<string, RuleSetting> {
  const o = obj(c, key, raw, null)
  const out: Record<string, RuleSetting> = {}
  for (const [id, v] of Object.entries(o)) {
    const k = `${key}.${id}`
    if (typeof v === 'string') out[id] = oneOf(c, k, v, RULE_LEVELS)
    else if (Array.isArray(v) && (v.length === 1 || v.length === 2)) {
      const level = oneOf(c, `${k}[0]`, v[0], RULE_LEVELS)
      out[id] = v.length === 1 ? [level] : [level, obj(c, `${k}[1]`, v[1], null)]
    } else c.fail(k, 'expected off, warn, error or [level, { options }]')
  }
  return out
}
