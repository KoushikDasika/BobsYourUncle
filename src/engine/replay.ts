/**
 * Replay cases (PLAN 4.1, axis R): a past bug fix, kept as the reverse patch of
 * its non-test part. Applying that patch puts the bug back; a suite that still
 * protects against it fails.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { BbyuConfig, SuiteConfig } from '../core/config.js'
import { git } from '../core/git.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { median } from '../core/stats.js'
import type { RunStatus, TestStatus } from '../core/model.js'
import { buildTestMap } from '../mutate/map.js'
import { testLabels, treeContext } from '../mutate/run.js'
import { canRunFiles, runSuite, unfinished, unfinishedText } from '../runners/run.js'
import { applyWorkingChanges, createWorktree, removeWorktree } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { AXIS_NAMES, type Axis, type AxisResult } from './axes.js'
import { codeChanges } from './code.js'

export class ReplayError extends Error {
  override name = 'ReplayError'
}

export interface ReplayCase {
  id: number
  suite: string
  commit: string
  subject: string
  /** Non-test files the fix changed, relative to the repo root. */
  files: string[]
  /** `git diff --no-renames <fix> <fix>^` over `files`: applying it reverts the fix. */
  patch: string
}

/** caught: a test that passed without the patch fails with it (or the run times out). missed: none does.
 * stale: the patch no longer applies. error: it applies, but the suite gives no report. */
export type ReplayOutcome = 'caught' | 'missed' | 'stale' | 'error'

export interface ReplayResult {
  case: ReplayCase
  outcome: ReplayOutcome
  /** Test ids that passed on the unpatched tree and fail with the patch. */
  catchers: number[]
  detail?: string
  runId: number | null
}

export interface OrderedTest {
  id: number
  seconds: number
}

export interface ReplayArmRun {
  /** The unpatched run's tests in report order, which is the order they ran in where the runner is serial. */
  order: OrderedTest[]
  baselineRunId: number
  results: ReplayResult[]
}

const short = (sha: string) => sha.slice(0, 7)
export const caseLabel = (c: Pick<ReplayCase, 'commit' | 'subject'>) => `${short(c.commit)} ${c.subject}`

function gitOut(root: string, args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    throw new ReplayError(
      `git ${args[0]} failed: ${
        String((e as { stderr?: string }).stderr ?? e)
          .trim()
          .split('\n')[0]
      }`,
    )
  }
}

/** Files a commit changed, relative to the repo root (renames as their new path). */
function commitFiles(root: string, commit: string): string[] {
  return gitOut(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', commit]).split('\0').filter(Boolean)
}

const isTest = (suite: SuiteConfig, f: string) => matchAny(suite.tests, normalizePath(path.relative(suite.cwd, f)))

/** Record a fix commit as a replay case. `paths` narrows the non-test files kept (pathspecs). */
export function addCase(root: string, store: Store, config: BbyuConfig, suite: string, ref: string, paths: string[] = []): { case: ReplayCase; added: boolean } {
  const sc = config.suites[suite]
  if (!sc) throw new ReplayError(`no suite ${suite} in config`)
  const commit = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (!commit) throw new ReplayError(`unknown commit ${ref}`)
  if (!git(root, ['rev-parse', '--verify', '--quiet', `${commit}^`])) throw new ReplayError(`${short(commit)} has no parent, so there is no fix to revert`)
  const narrowed = paths.length
    ? gitOut(root, ['diff', '--name-only', '-z', `${commit}^`, commit, '--', ...paths])
        .split('\0')
        .filter(Boolean)
    : commitFiles(root, commit)
  const files = codeChanges(narrowed, sc).sort()
  if (!files.length) throw new ReplayError(`${short(commit)} changes no non-test file of suite ${suite}${paths.length ? ` under ${paths.join(' ')}` : ''}; nothing to revert`)
  const patch = gitOut(root, ['diff', '--binary', '--full-index', '--no-renames', commit, `${commit}^`, '--', ...files])
  const subject = gitOut(root, ['log', '-1', '--format=%s', commit]).trim()
  const existing = store.db.prepare('SELECT id FROM replay_cases WHERE suite=? AND fix_commit=?').get(suite, commit) as { id: number } | undefined
  if (existing) {
    store.db.prepare('UPDATE replay_cases SET title=?, files=?, patch=? WHERE id=?').run(subject, JSON.stringify(files), patch, existing.id)
    return { case: { id: Number(existing.id), suite, commit, subject, files, patch }, added: false }
  }
  const id = Number(
    store.db.prepare('INSERT INTO replay_cases(suite, fix_commit, title, files, patch, created_at) VALUES(?,?,?,?,?,?)').run(suite, commit, subject, JSON.stringify(files), patch, Date.now())
      .lastInsertRowid,
  )
  return { case: { id, suite, commit, subject, files, patch }, added: true }
}

export function listCases(store: Store, suite: string): ReplayCase[] {
  const rows = store.db.prepare('SELECT id, suite, fix_commit, title, files, patch FROM replay_cases WHERE suite=? ORDER BY id').all(suite) as {
    id: number
    suite: string
    fix_commit: string
    title: string | null
    files: string
    patch: string
  }[]
  return rows.map((r) => ({ id: Number(r.id), suite: r.suite, commit: r.fix_commit, subject: r.title ?? '', files: JSON.parse(r.files) as string[], patch: r.patch }))
}

export function countCases(store: Store, suite: string): number {
  return Number((store.db.prepare('SELECT COUNT(*) n FROM replay_cases WHERE suite=?').get(suite) as { n: number }).n)
}

export interface Suggestion {
  commit: string
  subject: string
  suite: string
  code: string[]
  tests: string[]
  recorded: boolean
}

const FIX_SUBJECT = /\b(?:hot)?fix|\bbug|\bregress/i

/**
 * Commits that look like bug fixes: the subject says fix, bug or regress, and the
 * commit changes both a suite's tests and its non-test code. A person confirms
 * each with `replay add`; this reads git and never writes.
 */
export function suggestCases(root: string, config: BbyuConfig, recorded: Set<string>, limit: number): Suggestion[] {
  const log = gitOut(root, ['log', '--no-merges', '--format=%x1e%H%x1f%s', '--name-only'])
  const out: Suggestion[] = []
  for (const chunk of log.split('\x1e').slice(1)) {
    const [head, ...rest] = chunk.split('\n')
    const [commit, subject] = head.split('\x1f')
    if (!FIX_SUBJECT.test(subject)) continue
    const files = rest.map((l) => l.trim()).filter(Boolean)
    for (const [name, sc] of Object.entries(config.suites)) {
      const tests = files.filter((f) => isTest(sc, f))
      const code = codeChanges(files, sc)
      if (!tests.length || !code.length) continue
      out.push({ commit, subject, suite: name, code, tests, recorded: recorded.has(`${name}:${commit}`) })
      break
    }
    if (out.length >= limit) break
  }
  return out
}

/** The test files to run for a case, relative to the suite's cwd; null means the whole suite. */
function mappedTests(tree: string, config: BbyuConfig, sc: SuiteConfig, files: string[]): string[] | null {
  const map = buildTestMap(path.join(tree, sc.cwd), sc, config)
  const out = new Set<string>()
  for (const f of files) {
    const rel = normalizePath(path.relative(sc.cwd, f))
    const tests = rel.startsWith('../') ? null : map(rel)
    if (tests === null) return null
    for (const t of tests) out.add(t)
  }
  return [...out].sort()
}

/** Paths a patch touches. Patches are stored with --no-renames, so each path is its own entry. */
function patchPaths(tree: string, patch: string): string[] {
  const out = execFileSync('git', ['apply', '--numstat', '-z', '-'], { cwd: tree, input: patch, encoding: 'utf8' })
  return out
    .split('\0')
    .map((p) => /^\S+\t\S+\t(.+)$/.exec(p)?.[1])
    .filter((p): p is string => !!p)
}

type Saved = Map<string, Buffer | null>

function save(tree: string, paths: string[]): Saved {
  return new Map(paths.map((p) => [p, existsSync(path.join(tree, p)) ? readFileSync(path.join(tree, p)) : null]))
}

function restore(tree: string, saved: Saved) {
  for (const [p, data] of saved) {
    const full = path.join(tree, p)
    if (data === null) rmSync(full, { force: true })
    else {
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, data)
    }
  }
}

function applyCheck(tree: string, patch: string): string | null {
  if (!patch.trim()) return 'no patch is stored for this case; record it again with `bbyu quality replay add <commit>`'
  try {
    execFileSync('git', ['apply', '--check', '-'], { cwd: tree, input: patch, stdio: ['pipe', 'ignore', 'pipe'] })
    return null
  } catch (e) {
    return (
      String((e as { stderr?: Buffer }).stderr ?? e)
        .trim()
        .split('\n')[0] || 'git apply refused the patch'
    )
  }
}

function statuses(store: Store, runId: number): { id: number; status: TestStatus; seconds: number }[] {
  // Report order: rowid follows the order the report listed the tests in.
  const rows = store.db.prepare('SELECT test_id, status, seconds, attempt FROM results WHERE run_id=? ORDER BY rowid').all(runId) as {
    test_id: number
    status: TestStatus
    seconds: number
    attempt: number
  }[]
  const last = new Map<number, { id: number; status: TestStatus; seconds: number }>()
  for (const r of rows) {
    const prev = last.get(Number(r.test_id))
    last.set(Number(r.test_id), { id: Number(r.test_id), status: r.status, seconds: (prev?.seconds ?? 0) + r.seconds })
  }
  return [...last.values()]
}

export interface ReplayArmOptions {
  suite: string
  config: BbyuConfig
  /** A checked-out tree bbyu may patch and restore. */
  tree: string
  variant?: string | null
  cases: ReplayCase[]
  /** Where results are stored: `tree:<hash>@variant`, or `exp:<id>:A`. */
  context: string
  timeoutSeconds?: number
  /** Test ids that run but never count as catchers: quarantined and known-flaky tests. */
  unreliable?: ReadonlySet<number>
}

/** Run each case in `tree`: one unpatched baseline run, then the patch, the mapped tests, and the tree put back. */
/** Stopped before the tests answered: past its timeout, or killed for memory. */
const stopped = (s: RunStatus) => s === 'timeout' || s === 'out-of-memory'

export async function replayArm(root: string, store: Store, o: ReplayArmOptions): Promise<ReplayArmRun> {
  const base = await runSuite(root, o.config, o.suite, store, { tree: o.tree, variant: o.variant ?? undefined, purpose: 'baseline', timeoutSeconds: o.timeoutSeconds })
  if (unfinished(base.status)) throw new ReplayError(`the unpatched suite run ${unfinishedText(base)}; cannot replay`)
  const order = statuses(store, base.runId)
  const passing = new Set(order.filter((t) => t.status === 'passed').map((t) => t.id))
  const results: ReplayResult[] = []
  for (const c of o.cases) results.push(await replayCase(root, store, o, c, passing))
  const st = store.db.prepare('INSERT INTO replay_results(case_id, context, outcome, catchers, detail, run_id, at) VALUES(?,?,?,?,?,?,?)')
  store.tx(() => {
    for (const r of results) st.run(r.case.id, o.context, r.outcome, JSON.stringify(r.catchers), r.detail ?? null, r.runId, Date.now())
  })
  return { order, baselineRunId: base.runId, results }
}

/** One case: check the patch applies, apply it, run the mapped tests, put the tree back. */
async function replayCase(root: string, store: Store, o: ReplayArmOptions, c: ReplayCase, passing: Set<number>): Promise<ReplayResult> {
  const sc = o.config.suites[o.suite]
  const variant = o.variant ?? undefined
  const why = applyCheck(o.tree, c.patch)
  if (why) return { case: c, outcome: 'stale', catchers: [], detail: why, runId: null }
  const files = mappedTests(o.tree, o.config, sc, c.files)
  if (files !== null && !files.length) return { case: c, outcome: 'missed', catchers: [], detail: 'no test reaches the reverted files', runId: null }
  const saved = save(o.tree, patchPaths(o.tree, c.patch))
  let r: Awaited<ReturnType<typeof runSuite>>
  try {
    execFileSync('git', ['apply', '-'], { cwd: o.tree, input: c.patch, stdio: ['pipe', 'ignore', 'pipe'] })
    const subset = files !== null && canRunFiles(sc, variant) ? files : undefined
    r = await runSuite(root, o.config, o.suite, store, { tree: o.tree, variant, files: subset, purpose: 'replay', timeoutSeconds: o.timeoutSeconds, label: `with the fix ${short(c.commit)} taken back` })
  } finally {
    restore(o.tree, saved)
  }
  if (stopped(r.status)) return { case: c, outcome: 'caught', catchers: [], detail: `the run ${unfinishedText(r)} with the fix reverted`, runId: r.runId }
  if (r.status === 'error') {
    const detail = `the patch applies, but the suite gave no report (${r.reportError}); output in ${path.relative(root, r.reportDir)}/output.log`
    return { case: c, outcome: 'error', catchers: [], detail, runId: r.runId }
  }
  const catchers = statuses(store, r.runId)
    .filter((t) => passing.has(t.id) && !o.unreliable?.has(t.id) && (t.status === 'failed' || t.status === 'error'))
    .map((t) => t.id)
  if (catchers.length) return { case: c, outcome: 'caught', catchers, runId: r.runId }
  const detail = r.status === 'passed' ? undefined : 'the run failed, but only in tests that already failed without the patch'
  return { case: c, outcome: 'missed', catchers, runId: r.runId, ...(detail ? { detail } : {}) }
}

/**
 * APFD (Rothermel et al. 2001) for the faults in `catches` under a test order:
 * 1 - (TF1 + … + TFm) / (n·m) + 1 / (2n), where TFi is the 1-based position of
 * the first test that catches fault i. Faults no test in the order catches are
 * left out; null when none is caught or the order is empty.
 */
export function apfd(order: readonly number[], catches: readonly (readonly number[])[]): number | null {
  const n = order.length
  const pos = new Map(order.map((id, i) => [id, i + 1]))
  const firsts = catches.map((ids) => Math.min(...ids.map((id) => pos.get(id) ?? Infinity))).filter((p) => Number.isFinite(p))
  if (!n || !firsts.length) return null
  const m = firsts.length
  return 1 - firsts.reduce((a, b) => a + b, 0) / (n * m) + 1 / (2 * n)
}

/** Seconds of test time until the first catcher finishes: every test before it, plus its own. */
export function timeToFirstFailure(order: readonly OrderedTest[], catchers: readonly number[]): number | null {
  const set = new Set(catchers)
  let t = 0
  for (const x of order) {
    t += x.seconds
    if (set.has(x.id)) return t
  }
  return null
}

export interface OrderScore {
  cases: number
  apfd: number | null
  medianTtff: number | null
}

/** APFD and median time to first failure over the cases caught in a run. */
export function orderScore(run: Pick<ReplayArmRun, 'order'>, caught: readonly (readonly number[])[]): OrderScore {
  const ttffs = caught.map((c) => timeToFirstFailure(run.order, c)).filter((x): x is number => x !== null)
  return {
    cases: caught.length,
    apfd: apfd(
      run.order.map((t) => t.id),
      caught,
    ),
    medianTtff: ttffs.length ? median(ttffs) : null,
  }
}

export interface ReplayReport {
  suite: string
  context: string
  baselineRunId: number
  cases: { id: number; commit: string; subject: string; outcome: ReplayOutcome; catchers: string[]; detail?: string; runId: number | null }[]
  counts: Record<ReplayOutcome, number>
  order: OrderScore
}

export function counts(results: readonly ReplayResult[]): Record<ReplayOutcome, number> {
  const out: Record<ReplayOutcome, number> = { caught: 0, missed: 0, stale: 0, error: 0 }
  for (const r of results) out[r.outcome]++
  return out
}

/** `bbyu quality replay run`: every case against the current tree (HEAD plus uncommitted changes), in a scratch worktree. */
export async function replaySuite(root: string, store: Store, config: BbyuConfig, suite: string, opts: { timeoutSeconds?: number } = {}): Promise<ReplayReport> {
  const sc = config.suites[suite]
  if (!sc) throw new ReplayError(`no suite ${suite} in config`)
  const cases = listCases(store, suite)
  if (!cases.length) throw new ReplayError(`suite ${suite} has no replay cases; record one with \`bbyu quality replay add <fix-commit>\` (see \`bbyu quality replay suggest\`)`)
  const tree = createWorktree(root, 'HEAD', `replay-${suite.replace(/[^A-Za-z0-9._-]/g, '')}`)
  try {
    applyWorkingChanges(root, tree)
    const context = treeContext(tree, sc.cwd, null)
    const run = await replayArm(root, store, { suite, config, tree, cases, context, ...(opts.timeoutSeconds ? { timeoutSeconds: opts.timeoutSeconds } : {}) })
    return {
      suite,
      context,
      baselineRunId: run.baselineRunId,
      cases: run.results.map((r) => ({
        id: r.case.id,
        commit: r.case.commit,
        subject: r.case.subject,
        outcome: r.outcome,
        catchers: testLabels(store, r.catchers),
        runId: r.runId,
        ...(r.detail ? { detail: r.detail } : {}),
      })),
      counts: counts(run.results),
      order: orderScore(
        run,
        run.results.filter((r) => r.outcome === 'caught' && r.catchers.length).map((r) => r.catchers),
      ),
    }
  } finally {
    removeWorktree(root, tree)
  }
}

const pct = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3))
const secs = (x: number | null) => (x === null ? 'n/a' : `${x.toFixed(2)} s`)

export function formatOrderScore(s: OrderScore): string {
  return `APFD ${pct(s.apfd)}, median time to first failure ${secs(s.medianTtff)} over ${s.cases} caught case(s)`
}

export function formatReplay(r: ReplayReport): string {
  const c = r.counts
  const L = [`bbyu quality replay ${r.suite}: ${r.cases.length} case(s): ${c.caught} caught, ${c.missed} missed, ${c.stale} stale, ${c.error} broken (baseline run #${r.baselineRunId})`]
  for (const x of r.cases) {
    const by = x.catchers.length ? ` by ${x.catchers.slice(0, 3).join(', ')}${x.catchers.length > 3 ? ` and ${x.catchers.length - 3} more` : ''}` : ''
    L.push(`  ${x.outcome.padEnd(6)} ${caseLabel(x)}${by}${x.detail ? ` (${x.detail})` : ''}`)
  }
  if (c.stale) L.push(`  ${c.stale} stale case(s): the reverted code has changed since the fix. Re-record with \`bbyu quality replay add <commit> --paths …\` once you know which part still applies.`)
  L.push(`  order: ${formatOrderScore(r.order)}`)
  return L.join('\n') + '\n'
}

export function formatCases(cases: readonly ReplayCase[], last: Map<number, ReplayOutcome>): string {
  if (!cases.length) return 'no replay cases; see `bbyu quality replay suggest`\n'
  return cases.map((c) => `#${c.id} ${caseLabel(c)} (${c.files.join(', ')})${last.has(c.id) ? ` last: ${last.get(c.id)}` : ''}`).join('\n') + '\n'
}

/** Each case's newest stored outcome, from any tree. */
export function lastOutcomes(store: Store, suite: string): Map<number, ReplayOutcome> {
  const rows = store.db.prepare('SELECT r.case_id, r.outcome FROM replay_results r JOIN replay_cases c ON c.id = r.case_id WHERE c.suite=? ORDER BY r.id').all(suite) as {
    case_id: number
    outcome: ReplayOutcome
  }[]
  return new Map(rows.map((r) => [Number(r.case_id), r.outcome]))
}

export function formatSuggestions(s: readonly Suggestion[]): string {
  if (!s.length) return 'no candidate fix commits (subject says fix, bug or regress, and the commit changes both tests and code)\n'
  const L = s.map((x) => `${short(x.commit)} ${x.subject} [${x.suite}: ${x.code.length} code, ${x.tests.length} test file(s)]${x.recorded ? ' (recorded)' : ''}`)
  L.push('Confirm a case with `bbyu quality replay add <commit>`; nothing was recorded.')
  return L.join('\n') + '\n'
}

export interface ReplayArmSource {
  label: 'A' | 'B'
  tree: string
  config: BbyuConfig
  variant: string | null
}

/**
 * The R axis (PLAN 4.2): arm B must catch every case arm A catches. A case B
 * misses is replayed on A again; one A no longer catches is reported as unstable
 * and left out, so a flaky catcher cannot fake a loss. A case A catches that does
 * not apply to B cannot be compared, which leaves R unmeasured.
 */
export async function measureReplayAxis(root: string, store: Store, suite: string, expId: number, a: ReplayArmSource, b: ReplayArmSource, timeoutSeconds?: number, unreliable?: ReadonlySet<number>): Promise<Axis> {
  const cases = listCases(store, suite)
  const runA = await replayArm(root, store, { suite, config: a.config, tree: a.tree, variant: a.variant, cases, context: `exp:${expId}:A`, timeoutSeconds, unreliable })
  const caughtA = runA.results.filter((r) => r.outcome === 'caught')
  const skippedA = runA.results.filter((r) => r.outcome === 'stale' || r.outcome === 'error')
  const runB = caughtA.length
    ? await replayArm(root, store, { suite, config: b.config, tree: b.tree, variant: b.variant, cases: caughtA.map((r) => r.case), context: `exp:${expId}:B`, timeoutSeconds, unreliable })
    : { order: [], baselineRunId: 0, results: [] }
  const inB = new Map(runB.results.map((r) => [r.case.id, r]))
  const cannot = caughtA.filter((r) => ['stale', 'error'].includes(inB.get(r.case.id)!.outcome))
  const missedB = caughtA.filter((r) => inB.get(r.case.id)!.outcome === 'missed')
  let confirmed = new Set<number>()
  if (missedB.length) {
    const again = await replayArm(root, store, { suite, config: a.config, tree: a.tree, variant: a.variant, cases: missedB.map((r) => r.case), context: `exp:${expId}:A-confirm`, timeoutSeconds, unreliable })
    confirmed = new Set(again.results.filter((r) => r.outcome === 'caught').map((r) => r.case.id))
  }
  const by = (r: ReplayResult) => (r.catchers.length ? testLabels(store, r.catchers).join(', ') : (r.detail ?? 'a failing run'))
  const lost = missedB.filter((r) => confirmed.has(r.case.id)).map((r) => `${caseLabel(r.case)}: caught in A by ${by(r)}; missed in B`)
  const unstable = missedB.filter((r) => !confirmed.has(r.case.id)).map((r) => `${caseLabel(r.case)}: A's catch did not repeat`)
  const both = caughtA.filter((r) => inB.get(r.case.id)!.outcome === 'caught' && r.catchers.length && inB.get(r.case.id)!.catchers.length)
  const order = {
    A: orderScore(
      runA,
      both.map((r) => r.catchers),
    ),
    B: orderScore(
      runB,
      both.map((r) => inB.get(r.case.id)!.catchers),
    ),
  }
  const kept = caughtA.length - unstable.length - cannot.length - lost.length
  const notes = [
    skippedA.length ? `${skippedA.length} case(s) do not apply to A (${skippedA.map((r) => `${caseLabel(r.case)}: ${r.outcome}`).join('; ')})` : '',
    unstable.length ? `${unstable.length} unstable catch(es) left out` : '',
  ].filter(Boolean)
  const data = {
    lost,
    unstable,
    cannot: cannot.map((r) => caseLabel(r.case)),
    stale: skippedA.map((r) => ({ case: caseLabel(r.case), outcome: r.outcome, detail: r.detail ?? null })),
    caughtA: caughtA.length - unstable.length,
    total: cases.length,
    order,
  }
  const unmeasured = (summary: string): AxisResult => ({ axis: 'R', name: AXIS_NAMES.R, required: true, measured: false, ok: false, summary: `not measured: ${summary}`, items: [], data })
  const result: AxisResult =
    skippedA.length === cases.length
      ? unmeasured(`none of the ${cases.length} replay case(s) applies to A (${data.stale.map((x) => `${x.case}: ${x.outcome}`).join('; ')})`)
      : cannot.length
        ? unmeasured(`${cannot.length} case(s) A catches do not apply to B (${data.cannot.join('; ')})`)
        : {
            axis: 'R',
            name: AXIS_NAMES.R,
            required: true,
            measured: true,
            ok: lost.length === 0,
            summary: `A catches ${caughtA.length - unstable.length} of ${cases.length} replay case(s); B keeps ${kept}${notes.length ? `; ${notes.join('; ')}` : ''}`,
            items: lost,
            data,
          }
  return { id: 'R', evaluate: () => result }
}
