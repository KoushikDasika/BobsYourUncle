import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { git, snapshotCommit } from '../core/git.js'
import { normalizePath } from '../core/glob.js'
import { guard, GuardTimeout, isSupportFile, type GuardResult } from '../engine/diff.js'
import { noteGap } from '../core/gaps.js'
import { excludeLocally } from '../engine/init.js'
import { suiteOfFile } from '../engine/quarantine.js'
import { huntFlakes, type HuntReport } from '../probes/flake.js'
import { suiteHolder } from '../runners/hold.js'
import { canRunFiles } from '../runners/run.js'
import { Store } from '../store/db.js'
import { prime } from './prime.js'
import { reportHint } from './report.js'
import { countOpenGaps } from '../store/gaps.js'

/**
 * `bbyu harness hook <event> --harness <name>`: one contract, thin adapters. Reads the
 * harness's JSON on stdin and prints that harness's envelope. Report only: it
 * never blocks and never exits non-zero. The payloads and envelopes are
 * recorded per harness in docs/HARNESSES.md.
 */

export const HARNESSES = ['claude', 'codex', 'opencode', 'grok', 'hooray'] as const
export type Harness = (typeof HARNESSES)[number]
export const HOOK_EVENTS = ['session-start', 'post-tool', 'prompt-submit', 'turn-end'] as const
export type HookEvent = (typeof HOOK_EVENTS)[number] | 'guard' | 'hunt'

/** What the harness calls each event, for the envelope. */
const EVENT_NAME: Record<HookEvent, string> = { 'session-start': 'SessionStart', 'post-tool': 'PostToolUse', 'prompt-submit': 'UserPromptSubmit', 'turn-end': 'Stop', guard: '', hunt: '' }

export const MAX_LINES = 3
export const BUDGET_MS = 2000

export interface HookDeps {
  /** How long post-tool may spend before handing the guard to the background. */
  budgetMs?: number
  /** Start `bbyu harness hook guard` detached; it leaves its notes for the next prompt. */
  background?: (root: string, harness: Harness) => void
  /** Start `bbyu harness hook hunt` detached: the turn-end flake hunt of changed tests. */
  hunt?: (root: string, harness: Harness) => void
  /** The host's 1-minute load average. */
  load?: () => number
  /** The clock, for the session-start line about open gaps. */
  now?: () => number
}

/** Test files a turn changed in one suite, relative to the suite's cwd: the next background hunt's targets. */
export interface HuntJob {
  suite: string
  files: string[]
}

interface HookState {
  baseline: string | null
  turn: string | null
  reported: string[]
  pending: string[]
  hunts: HuntJob[]
  /** When the session start last said gaps are open. */
  nudged: number | null
}

const EMPTY: HookState = { baseline: null, turn: null, reported: [], pending: [], hunts: [], nudged: null }

// ---------------------------------------------------------------- payloads

/** Tools that only read: their calls never change a test. */
const READ_ONLY = /^(read|view|glob|grep|ls|list|search|find|web.*|fetch|todo.*|task.*|ask.*|skill|lsp)$/i
const FILE_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'file']
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm

export interface ToolCall {
  tool: string
  /** Files the call names, or null when it cannot say (a shell command). */
  files: string[] | null
}

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {})

/** The tool and the files it touched, from any harness's post-tool payload. */
export function toolCall(harness: Harness, payload: Record<string, unknown>): ToolCall {
  const tool = String(payload.tool_name ?? payload.toolName ?? payload.tool ?? '')
  const input = obj(payload.tool_input ?? payload.toolInput ?? payload.args ?? payload.input)
  const files: string[] = []
  for (const k of FILE_KEYS) if (typeof input[k] === 'string') files.push(input[k] as string)
  for (const v of Object.values(input)) {
    const text = Array.isArray(v) ? v.filter((x) => typeof x === 'string').join('\n') : typeof v === 'string' ? v : ''
    if (!text.includes('*** Begin Patch')) continue
    for (const m of text.matchAll(PATCH_FILE)) files.push((m[1] ?? m[2])!.trim())
  }
  // Codex reports apply_patch with its patch in `command`; any other command is a shell command.
  return { tool, files: files.length ? files : harness === 'codex' && tool === 'apply_patch' ? [] : null }
}

// ---------------------------------------------------------------- envelopes

/** Print `msg` in the harness's envelope; nothing when there is nothing to say. */
export function envelope(harness: Harness, event: HookEvent, msg: string): string {
  if (!msg || event === 'turn-end' || event === 'guard' || event === 'hunt') return ''
  if (harness === 'opencode') return msg.endsWith('\n') ? msg : msg + '\n'
  return JSON.stringify({ hookSpecificOutput: { hookEventName: EVENT_NAME[event], additionalContext: msg } }) + '\n'
}

// ---------------------------------------------------------------- state

const stateFile = (root: string) => path.join(root, '.bbyu', 'hook.json')

function readState(root: string): HookState {
  try {
    return { ...EMPTY, ...(JSON.parse(readFileSync(stateFile(root), 'utf8')) as Partial<HookState>) }
  } catch {
    return { ...EMPTY }
  }
}

function writeState(root: string, s: HookState): void {
  mkdirSync(path.join(root, '.bbyu'), { recursive: true })
  writeFileSync(stateFile(root), JSON.stringify(s) + '\n')
}

const snapshot = (root: string) => {
  mkdirSync(path.join(root, '.bbyu'), { recursive: true })
  return snapshotCommit(root, path.join(root, '.bbyu', 'snapshot.index'))
}

// ---------------------------------------------------------------- notes

export interface Note {
  key: string
  rank: number
  line: string
}

function notes(r: GuardResult): Note[] {
  const w = r.weakened.map((e) => ({
    key: `w|${e.kind}|${e.file}|${e.test}|${e.before ?? ''}|${e.after ?? ''}`,
    rank: e.severity === 'high' ? 0 : 2,
    line: `bbyu weakened ${e.kind} ${e.file}:${e.line}: ${e.message} Fix: ${e.fix}`,
  }))
  const f = r.findings.map((d) => ({
    key: `f|${d.rule}|${d.file}|${d.message}`,
    rank: d.level === 'error' ? 1 : 3,
    line: `bbyu ${d.rule} ${d.file}:${d.line}: ${d.message} Fix: ${d.fix}`,
  }))
  return [...w, ...f].sort((a, b) => a.rank - b.rank || (a.line < b.line ? -1 : a.line > b.line ? 1 : 0))
}

/** The notes not reported yet; marks them reported. */
function fresh(state: HookState, r: GuardResult): string[] {
  const seen = new Set(state.reported)
  const list = notes(r).filter((n) => !seen.has(n.key))
  state.reported = [...state.reported, ...list.map((n) => n.key)]
  return list.map((n) => n.line)
}

/** Cap pending lines to MAX_LINES, pointing at the rest. */
function capped(lines: string[]): string[] {
  if (lines.length <= MAX_LINES) return lines
  const out = lines.slice(0, MAX_LINES)
  out[MAX_LINES - 1] += ` (and ${lines.length - MAX_LINES} more: run \`bbyu change diff\`)`
  return out
}

// ---------------------------------------------------------------- events

/** Test and support files changed between two snapshots. */
function changedSupport(root: string, config: BbyuConfig, from: string, to: string): string[] {
  const out = git(root, ['diff', '--name-only', '-z', from, to, '--']) ?? ''
  return out.split('\0').filter((f) => f && !f.startsWith('.bbyu/') && isSupportFile(f, config))
}

function relative(root: string, files: string[]): string[] {
  return files.map((f) => normalizePath(path.relative(root, path.resolve(root, f)))).filter((f) => f && !f.startsWith('../'))
}

async function sessionStart(root: string, payload: Record<string, unknown>, now: number): Promise<string> {
  excludeLocally(root)
  const state = readState(root)
  const source = String(payload.source ?? 'startup')
  // A resumed or compacted session keeps its baseline; a new or cleared one starts fresh.
  if (!state.baseline || !['resume', 'compact'].includes(source)) {
    writeState(root, { ...EMPTY, baseline: snapshot(root), nudged: state.nudged })
  }
  const { config } = loadConfig(root)
  const brief = await prime(root, config, { top: 3 })
  const nudge = gapNudge(root, config, now)
  return nudge ? `${brief.replace(/\n*$/, '')}\n${nudge}\n` : brief
}

/**
 * The line about open gaps, at most once in feedback.nudge_days and never with
 * feedback.nudge: off. It only says that `bbyu gap report` exists: the hook sends nothing.
 */
function gapNudge(root: string, config: BbyuConfig, now: number): string | null {
  if (config.feedback.nudge === 'off' || !existsSync(path.join(root, '.bbyu', 'bbyu.db'))) return null
  const state = readState(root)
  if (state.nudged !== null && now - state.nudged < config.feedback.nudge_days * 86_400_000) return null
  const store = new Store(root)
  let open: number
  try {
    open = countOpenGaps(store)
  } finally {
    store.close()
  }
  const hint = reportHint(open)
  if (hint) writeState(root, { ...state, nudged: now })
  return hint
}

async function postTool(root: string, harness: Harness, payload: Record<string, unknown>, deps: HookDeps): Promise<string> {
  const call = toolCall(harness, payload)
  if (call.tool && READ_ONLY.test(call.tool)) return ''
  const state = readState(root)
  if (!state.baseline) return ''
  const { config } = loadConfig(root)
  if (call.files && !relative(root, call.files).some((f) => isSupportFile(f, config))) return ''
  const now = snapshot(root)
  if (!now || !changedSupport(root, config, state.baseline, now).length) return ''
  try {
    const r = await guard(root, config, state.baseline, { to: now, deadline: Date.now() + (deps.budgetMs ?? BUDGET_MS) })
    const lines = fresh(state, r)
    writeState(root, state)
    return capped(lines).join('\n')
  } catch (e) {
    if (!(e instanceof GuardTimeout)) throw e
    noteGap('slow', ['hook-post-tool'], null, `guard over its ${deps.budgetMs ?? BUDGET_MS} ms budget; finished in the background`)
    ;(deps.background ?? spawnGuard)(root, harness)
    return ''
  }
}

/** The background half of post-tool: run the guard to the end and leave its notes for the next prompt. */
async function backgroundGuard(root: string): Promise<string> {
  const state = readState(root)
  if (!state.baseline) return ''
  const { config } = loadConfig(root)
  const now = snapshot(root)
  const lines = now ? fresh(state, await guard(root, config, state.baseline, { to: now })) : []
  // Re-read: a prompt may have taken the pending notes while the guard ran.
  const latest = readState(root)
  writeState(root, { ...latest, reported: [...new Set([...latest.reported, ...state.reported])], pending: [...latest.pending, ...lines] })
  return ''
}

function promptSubmit(root: string): string {
  const state = readState(root)
  if (!state.pending.length) return ''
  writeState(root, { ...state, pending: [] })
  return capped(state.pending).join('\n')
}

/** Test files changed between two snapshots, per suite that can run single files. */
export function huntJobs(root: string, config: BbyuConfig, from: string, to: string): HuntJob[] {
  const out = git(root, ['diff', '--name-only', '-z', '--diff-filter=AMR', from, to, '--']) ?? ''
  const bySuite = new Map<string, string[]>()
  for (const f of out.split('\0').filter((x) => x && !x.startsWith('.bbyu/') && existsSync(path.join(root, x)))) {
    const suite = suiteOfFile(f, config)
    const sc = suite ? config.suites[suite] : undefined
    if (!suite || !sc || !canRunFiles(sc)) continue
    bySuite.set(suite, [...(bySuite.get(suite) ?? []), normalizePath(path.relative(path.resolve(root, sc.cwd), path.join(root, f)))])
  }
  return [...bySuite].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([suite, files]) => ({ suite, files: files.sort() }))
}

/** Merge hunt jobs, one per suite. */
function mergeJobs(a: HuntJob[], b: HuntJob[]): HuntJob[] {
  const m = new Map<string, Set<string>>()
  for (const j of [...a, ...b]) m.set(j.suite, new Set([...(m.get(j.suite) ?? []), ...j.files]))
  return [...m].map(([suite, files]) => ({ suite, files: [...files].sort() }))
}

/**
 * Snapshot the turn, and when it changed test files, start one background
 * flake hunt of them (docs/FLAKINESS.md 8). Above `ab.max_load`, or while
 * another bbyu process holds the suite, no hunt starts and the next prompt
 * gets one line saying why.
 */
function turnEnd(root: string, harness: Harness, deps: HookDeps): string {
  const state = readState(root)
  const now = snapshot(root)
  const from = state.turn ?? state.baseline
  state.turn = now
  if (!now || !from) {
    writeState(root, state)
    return ''
  }
  const { config } = loadConfig(root)
  const jobs = huntJobs(root, config, from, now)
  if (!jobs.length) {
    writeState(root, state)
    return ''
  }
  const load = (deps.load ?? (() => os.loadavg()[0]!))()
  const held = jobs.flatMap((j) => {
    const pid = suiteHolder(root, j.suite)
    return pid === null ? [] : [`${j.suite} (pid ${pid})`]
  })
  const files = jobs.reduce((n, j) => n + j.files.length, 0)
  const what = `${files} changed test file${files === 1 ? '' : 's'}`
  if (load > config.ab.max_load) state.pending.push(`bbyu flake hunt not started on ${what}: host load ${load.toFixed(1)} is above ab.max_load ${config.ab.max_load}`)
  else if (held.length) state.pending.push(`bbyu flake hunt not started on ${what}: another bbyu process holds suite ${held.join(', ')}`)
  else {
    const queued = state.hunts.length > 0
    state.hunts = mergeJobs(state.hunts, jobs)
    writeState(root, state)
    // A hunt already queued and not yet picked up takes these files too.
    if (!queued) (deps.hunt ?? spawnHunt)(root, harness)
    return ''
  }
  writeState(root, state)
  return ''
}

/** One note per classed result: the class, the repro id and the fix. */
export function huntNotes(r: HuntReport): Note[] {
  return r.results
    .filter((x) => x.class !== 'unknown' && x.condition)
    .map((x) => ({
      key: `h|${x.finding}|${x.class}`,
      rank: x.provoked ? 3 : 1,
      line: `bbyu flaky ${x.class} ${x.test}: fails ${x.tally!.k}/${x.tally!.n} under ${x.condition!.label}; repro: bbyu flake repro ${x.finding}. Fix: ${x.fix}`,
    }))
}

/** The background half of turn-end: hunt the queued files within flake.hook_budget_s and leave the notes for the next prompt. */
async function backgroundHunt(root: string): Promise<string> {
  const taken = readState(root)
  if (!taken.hunts.length) return ''
  writeState(root, { ...taken, hunts: [] })
  const { config } = loadConfig(root)
  const found: Note[] = []
  const store = new Store(root)
  try {
    for (const job of taken.hunts.filter((j) => config.suites[j.suite])) {
      try {
        found.push(...huntNotes(await huntFlakes(root, store, config, job.suite, { tests: job.files, budget: config.flake.hook_budget_s })))
      } catch (e) {
        logError(root, `hunt ${job.suite}`, e)
      }
    }
  } finally {
    store.close()
  }
  const latest = readState(root)
  const seen = new Set(latest.reported)
  const lines = found.sort((a, b) => a.rank - b.rank || (a.line < b.line ? -1 : 1)).filter((n) => !seen.has(n.key))
  writeState(root, { ...latest, reported: [...latest.reported, ...lines.map((n) => n.key)], pending: [...latest.pending, ...lines.map((n) => n.line)] })
  return ''
}

/** The words after bbyu's own argv that run its hook (PLAN 15); installed hooks and the detached runs use them. */
export const HOOK_WORDS = ['harness', 'hook'] as const

const BIN = fileURLToPath(new URL('../../bin/bbyu.js', import.meta.url))

function spawnGuard(root: string, harness: Harness): void {
  spawn(process.execPath, [BIN, ...HOOK_WORDS, 'guard', '--harness', harness], { cwd: root, detached: true, stdio: 'ignore' }).unref()
}

function spawnHunt(root: string, harness: Harness): void {
  spawn(process.execPath, [BIN, ...HOOK_WORDS, 'hunt', '--harness', harness], { cwd: root, detached: true, stdio: 'ignore' }).unref()
}

function logError(root: string, event: string, e: unknown): void {
  try {
    mkdirSync(path.join(root, '.bbyu'), { recursive: true })
    appendFileSync(path.join(root, '.bbyu', 'hook-error.log'), `${new Date().toISOString()} ${event}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
  } catch {
    /* nowhere to log: the hook still exits 0 */
  }
}

/** Handle one hook event. Never throws: an error is logged to .bbyu/hook-error.log and the hook says nothing. */
export async function runHook(root: string, event: string, harness: Harness, raw: string, deps: HookDeps = {}): Promise<string> {
  try {
    let payload: Record<string, unknown> = {}
    try {
      payload = obj(raw.trim() ? JSON.parse(raw) : {})
    } catch {
      payload = {}
    }
    if (event === 'session-start') return envelope(harness, event, await sessionStart(root, payload, (deps.now ?? Date.now)()))
    if (event === 'post-tool') return envelope(harness, event, await postTool(root, harness, payload, deps))
    if (event === 'prompt-submit') return envelope(harness, event, promptSubmit(root))
    if (event === 'turn-end') return envelope(harness, event, turnEnd(root, harness, deps))
    if (event === 'guard') return await backgroundGuard(root)
    if (event === 'hunt') return await backgroundHunt(root)
    return ''
  } catch (e) {
    logError(root, event, e)
    return ''
  }
}
