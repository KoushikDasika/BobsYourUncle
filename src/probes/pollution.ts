/**
 * `bbyu probe pollution` (PLAN 6.2): what a test leaves behind for the tests
 * after it.
 *
 * - Files, for every runner: `git status` and file stamps before and after the
 *   suite. When the suite leaves anything, each test file is run alone to say
 *   which one wrote it. A path every single-file run writes is the runner's own
 *   output, not a test's.
 * - In-memory state, through a helper the runner loads from outside the
 *   project: the ExUnit formatter shim, `gdunit_hook.gd`, `playwright_fixture.js`.
 *   Each writes one JSON line per resource a test changed and did not restore.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { BbyuConfig } from '../core/config.js'
import { TITLE_SEP } from '../ingest/playwright.js'
import { godotRoot } from '../mutate/map.js'
import { canRunFiles, runSuite } from '../runners/run.js'
import { applyWorkingChanges, createWorktree, removeWorktree } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { bisect } from './order.js'
import { filesOf, outcomes, probeFix, ProbeError, recordMeasured, saveProbe, type MeasuredFinding, type Outcome } from './common.js'

const here = (f: string) => fileURLToPath(new URL(`../../src/probes/${f}`, import.meta.url))
/** Helpers bbyu ships and loads from outside the project. */
export const GDUNIT_HOOK = here('gdunit_hook.gd')
export const PLAYWRIGHT_FIXTURE = here('playwright_fixture.js')

/** A test as a helper names it. */
export interface HelperTest {
  file: string
  name?: string
  titles?: string[]
  project?: string
  /** ExUnit: the line `mix test file:line` selects it by. */
  line?: number | null
}

/** One resource a test left changed, as a helper reports it. */
export interface HelperRecord {
  test: HelperTest | null
  resource: { kind: string; name: string }
  detail?: string
  /** ExUnit: index in `order` of the first test after which the resource was seen. */
  at?: number
}

export interface HelperOutput {
  records: HelperRecord[]
  /** Helpers that said they ran (the Playwright fixture writes one line per worker). */
  loaded: string[]
  /** ExUnit: the tests that ran, in the order they finished. */
  order: HelperTest[]
}

export interface Leftover {
  /** The test, `a test in <file>`, or `the suite` when it could not be narrowed. */
  by: string
  file: string | null
  resource: { kind: string; name: string }
  detail?: string
  finding: string
  rule: 'polluter' | 'non-hermetic'
}

export interface PollutionReport {
  suite: string
  runs: number[]
  leftovers: Leftover[]
  /** Paths every run wrote: the runner's own output, not reported. */
  runnerOutput: string[]
  /** Helper records that named no test bbyu could match. */
  unmatched: number
  helper: 'exunit' | 'gdunit4' | 'playwright' | null
}

type Stamps = Map<string, string>

/** Untracked and modified files under `dir` (git's view), with a size and mtime stamp each. */
export function snapshot(dir: string): Stamps {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim()
  const out = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 })
  const stamps: Stamps = new Map()
  const parts = out.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!
    if (e.length < 4) continue
    if (e[0] === 'R' || e[0] === 'C') i++ // the next entry is the old path
    const abs = path.join(top, e.slice(3))
    const rel = path.relative(dir, abs).split(path.sep).join('/')
    if (rel.startsWith('.bbyu/') || rel.startsWith('..')) continue
    try {
      const st = statSync(abs)
      if (st.isFile()) stamps.set(rel, `${st.size}:${st.mtimeMs}`)
    } catch {
      stamps.set(rel, 'deleted')
    }
  }
  return stamps
}

/** Paths whose stamp changed, or that appeared, from `a` to `b`. */
export function changedPaths(a: Stamps, b: Stamps): string[] {
  return [...b].filter(([p, s]) => a.get(p) !== s).map(([p]) => p).sort()
}

/** Read the JSON lines a helper wrote; a missing file means the helper did not load. */
export function readRecords(file: string): HelperOutput | null {
  if (!existsSync(file)) return null
  const out: HelperOutput = { records: [], order: [], loaded: [] }
  for (const l of readFileSync(file, 'utf8').split('\n').filter((x) => x.trim())) {
    const v = JSON.parse(l) as HelperRecord | { order: HelperTest[] } | { loaded: string }
    if ('order' in v) out.order = v.order
    else if ('loaded' in v) out.loaded.push(v.loaded)
    else out.records.push(v)
  }
  return out
}

/** The ingested test a helper record names: same name, and a file path that ends the same way. */
export function matchTest(tests: Outcome[], t: HelperTest): Outcome | null {
  const name = t.titles ? t.titles.join(TITLE_SEP) : (t.name ?? '')
  const file = t.file.replace(/^res:\/\//, '').split(path.sep).join('/')
  const fits = (o: Outcome) => o.file === file || o.file.endsWith('/' + file) || file.endsWith('/' + o.file)
  const hits = tests.filter((o) => o.label.slice(o.file.length + TITLE_SEP.length).replace(/ \[[^\]]*\]$/, '') === name && fits(o) && (!t.project || o.label.endsWith(`[${t.project}]`)))
  return hits.length === 1 ? hits[0]! : null
}

interface Setup {
  tree: string
  env: Record<string, string>
  helper: PollutionReport['helper']
  cleanup: () => void
}

/** Wire the runner's helper. GdUnit4 hooks are project settings, so its run happens in a scratch worktree with an `override.cfg`. */
function setup(root: string, config: BbyuConfig, suite: string, out: string): Setup {
  const sc = config.suites[suite]
  const env = { BBYU_POLLUTION_OUT: out }
  if (sc.runner === 'exunit') return { tree: root, env, helper: 'exunit', cleanup: () => {} }
  if (sc.runner === 'playwright') {
    const opts = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(PLAYWRIGHT_FIXTURE).href}`].filter(Boolean).join(' ')
    return { tree: root, env: { ...env, NODE_OPTIONS: opts }, helper: 'playwright', cleanup: () => {} }
  }
  if (sc.runner === 'gdunit4') {
    const tree = gdunitHookTree(root, sc, `probe-pollution-${suite.replace(/[^A-Za-z0-9._-]/g, '')}`, GDUNIT_HOOK, 'pollution')
    return { tree, env, helper: 'gdunit4', cleanup: () => removeWorktree(root, tree) }
  }
  return { tree: root, env: {}, helper: null, cleanup: () => {} }
}

/**
 * A scratch worktree with the working changes, the Godot import cache, and a
 * GdUnit4 session hook copied in and registered through `override.cfg`. GdUnit4
 * hooks are project settings, so this is the only way to load one without
 * changing the project. `before` edits the tree (relative to the Godot project
 * in it) before anything runs. The caller removes the worktree.
 */
export function gdunitHookTree(root: string, sc: BbyuConfig['suites'][string], name: string, hook: string, probe: string, before?: (project: string) => void): string {
  const tree = createWorktree(root, 'HEAD', name)
  try {
    applyWorkingChanges(root, tree)
    const project = godotRoot(path.join(root, sc.cwd))
    const inTree = path.join(tree, path.relative(root, project))
    // The import cache is git-ignored; without it the first run would import every asset.
    if (existsSync(path.join(project, '.godot'))) cpSync(path.join(project, '.godot'), path.join(inTree, '.godot'), { recursive: true })
    if (existsSync(path.join(inTree, 'override.cfg'))) throw new ProbeError(`${path.relative(root, project)}/override.cfg exists; the GdUnit4 ${probe} hook is registered through it, so bbyu will not overwrite it`)
    const file = path.basename(hook)
    mkdirSync(path.join(inTree, '.bbyu-probe'), { recursive: true })
    cpSync(hook, path.join(inTree, '.bbyu-probe', file))
    // GdUnitSettings reads the setting as a typed Dictionary[String, bool]; an untyped one fails to assign.
    writeFileSync(path.join(inTree, 'override.cfg'), `[gdunit4]\n\nhooks/session_hooks=Dictionary[String, bool]({\n"res://.bbyu-probe/${file}": true\n})\n`)
    before?.(inTree)
  } catch (e) {
    removeWorktree(root, tree)
    throw e
  }
  return tree
}

export type Run = (files?: string[], env?: Record<string, string>) => Promise<Map<string, Outcome>>

/** Files the suite left behind, each narrowed to the test file that wrote it when the suite can run single files. */
async function fileLeftovers(sc: BbyuConfig['suites'][string], cwd: string, run: Run, base: Map<string, Outcome>, left: string[], after: Map<string, string>) {
  const tests = [...base.values()]
  const files = filesOf(base)
  const writers = new Map<string, string[]>()
  let runnerOutput: string[] = []
  if (left.length && canRunFiles(sc) && files.length > 1) {
    const counts = new Map<string, number>()
    let prev = after
    for (const f of files) {
      await run([f])
      const now = snapshot(cwd)
      for (const p of changedPaths(prev, now)) {
        writers.set(p, [...(writers.get(p) ?? []), f])
        counts.set(p, (counts.get(p) ?? 0) + 1)
      }
      prev = now
    }
    runnerOutput = [...counts].filter(([, n]) => n === files.length).map(([p]) => p).sort()
  }
  const name = (f: string) => {
    const one = tests.filter((o) => o.file === f)
    return one.length === 1 ? one[0]!.label : `a test in ${f}`
  }
  const leftovers: Omit<Leftover, 'finding'>[] = []
  for (const p of left.filter((x) => !runnerOutput.includes(x))) {
    const by = writers.get(p) ?? []
    if (by.length) for (const f of by) leftovers.push({ by: name(f), file: f, resource: { kind: 'file', name: p }, rule: 'polluter' })
    else leftovers.push({ by: 'the suite', file: null, resource: { kind: 'file', name: p }, rule: 'polluter' })
  }
  return { leftovers, runnerOutput }
}

/**
 * ExUnit's formatter sees a resource after the fact (see the shim): the test
 * that left it finished at or after `at`. Rerun those tests with
 * `mix test file:line ...` and bisect to the one that leaves it again.
 */
export async function creditExunit(r: HelperRecord, order: HelperTest[], run: Run, dir: string): Promise<HelperTest | null> {
  const candidates = order.slice(r.at ?? 0).filter((t) => t.line)
  let n = 0
  const holds = async (subset: string[]) => {
    const out = path.join(dir, `confirm-${++n}.jsonl`)
    await run(subset, { BBYU_POLLUTION_OUT: out })
    return !!readRecords(out)?.records.some((x) => x.resource.kind === r.resource.kind && x.resource.name === r.resource.name)
  }
  const refs = candidates.map((t) => `${t.file}:${t.line}`)
  if (!refs.length || !(await holds(refs))) return null
  const hit = await bisect(refs, holds)
  return hit ? candidates[refs.indexOf(hit)]! : null
}

/** In-memory leftovers from the runner's helper, each credited to the test it names. */
export async function helperLeftovers(helper: PollutionReport['helper'], out: string, root: string, tests: Outcome[], run: Run, dir: string) {
  if (!helper) return { leftovers: [], unmatched: 0 }
  const parsed = readRecords(out)
  // The Playwright fixture appends only: its marker line is what says it ran.
  if (parsed === null || (helper === 'playwright' && !parsed.loaded.length)) throw new ProbeError(`the ${helper} helper wrote nothing to ${path.relative(root, out)}: it did not load (see docs/PROBES.md). File leftovers alone are not the whole probe, so nothing was recorded.`)
  const leftovers: Omit<Leftover, 'finding'>[] = []
  let unmatched = 0
  for (const r of parsed.records) {
    let test = r.test
    let detail = r.detail
    if (helper === 'exunit' && r.at !== undefined) {
      test = await creditExunit(r, parsed.order, run, dir)
      if (!test) detail = [r.detail, 'no single test leaves it when rerun alone'].filter(Boolean).join('; ')
    }
    const t = test ? matchTest(tests, test) : null
    if (test && !t) unmatched++
    leftovers.push({ by: t?.label ?? (test ? `a test in ${test.file}` : 'the suite'), file: t?.file ?? null, resource: r.resource, ...(detail ? { detail } : {}), rule: r.resource.kind === 'network' ? 'non-hermetic' : 'polluter' })
  }
  return { leftovers, unmatched }
}

function toFinding(sc: BbyuConfig['suites'][string], l: Omit<Leftover, 'finding'>): MeasuredFinding {
  return {
    rule: l.rule,
    subject: `${l.by}:${l.resource.kind}:${l.resource.name}`,
    file: l.file ?? sc.cwd,
    message: l.rule === 'non-hermetic' ? `\`${l.by}\` requested a non-loopback host: ${l.resource.name}` : `\`${l.by}\` leaves ${l.resource.kind === 'file' ? 'the file' : l.resource.kind} \`${l.resource.name}\` behind${l.detail ? ` (${l.detail})` : ''}`,
    fix: l.resource.kind === 'file' ? probeFix(sc, 'tmp', 'Write files only under the temp directory the runner gives the test, and remove them') : l.rule === 'non-hermetic' ? probeFix(sc, 'fake', 'Fake the network boundary') : probeFix(sc, 'restore', 'Undo the change when the test ends'),
  }
}

export async function probePollution(root: string, store: Store, config: BbyuConfig, suite: string): Promise<PollutionReport> {
  const sc = config.suites[suite]
  const dir = path.join(root, '.bbyu', 'probes', `pollution-${Date.now()}-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const out = path.join(dir, 'helper.jsonl')
  const s = setup(root, config, suite, out)
  try {
    const cwd = path.join(s.tree, sc.cwd)
    const runs: number[] = []
    const run: Run = async (files, env = {}) => {
      const r = await runSuite(root, config, suite, store, { purpose: 'probe', tree: s.tree, env, ...(files ? { files } : {}) })
      runs.push(r.runId)
      if (r.status === 'timeout' || r.status === 'error') throw new ProbeError(`a probe run ${r.status === 'timeout' ? 'timed out' : `produced no report (${r.reportError})`}; see ${r.reportDir}/output.log`)
      return outcomes(store, r.runId)
    }

    const before = snapshot(cwd)
    const base = await run(undefined, s.env)
    const after = snapshot(cwd)
    const helped = await helperLeftovers(s.helper, out, root, [...base.values()], run, dir)
    const files = await fileLeftovers(sc, cwd, run, base, changedPaths(before, after), after)
    const leftovers = [...files.leftovers, ...helped.leftovers]

    const found = leftovers.map((l) => toFinding(sc, l))
    const ids = [...recordMeasured(store, suite, ['polluter'], found.filter((f) => f.rule === 'polluter')), ...recordMeasured(store, suite, [], found.filter((f) => f.rule === 'non-hermetic'))]
    const report: PollutionReport = {
      suite,
      runs,
      leftovers: leftovers.map((l, i) => ({ ...l, finding: ids.find((x) => x.finding === found[i])!.id })),
      runnerOutput: files.runnerOutput,
      unmatched: helped.unmatched,
      helper: s.helper,
    }
    saveProbe(store, 'pollution', suite, report)
    return report
  } finally {
    s.cleanup()
  }
}

export function formatPollution(r: PollutionReport): string {
  const L = [`${r.suite}: pollution probe (${r.helper ? `files and the ${r.helper} helper` : 'files only: this runner has no helper'}): ${r.runs.length} runs`]
  if (!r.leftovers.length) L.push('  nothing left behind')
  for (const l of r.leftovers) L.push(`  ${l.finding} ${l.rule} ${l.by}: ${l.resource.kind} ${l.resource.name}${l.detail ? ` (${l.detail})` : ''}`)
  if (r.runnerOutput.length) L.push(`  written by every run (the runner's own output, not reported): ${r.runnerOutput.join(', ')}`)
  if (r.unmatched) L.push(`  ${r.unmatched} helper record${r.unmatched === 1 ? '' : 's'} named a test bbyu could not match to the report`)
  return L.join('\n') + '\n'
}
