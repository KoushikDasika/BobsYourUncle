import type { BbyuConfig } from '../core/config.js'
import { matchGlob } from '../core/glob.js'
import type { RunPurpose, TestStatus } from '../core/model.js'
import { TITLE_SEP } from '../ingest/playwright.js'
import type { Store } from '../store/db.js'
import { median } from '../core/stats.js'

export { median }

/** One test's measured cost, as the ledger sees it. */
export interface LedgerTest {
  id: number
  file: string
  case: string
  project: string
  status: TestStatus
  seconds: number
}

export interface TimeShare {
  tests: number
  seconds: number
  share: number
}

export interface TitleGroup {
  file: string
  /** The title tokens with the varying ones shown as `*`. */
  pattern: string
  titles: number
  tests: number
  seconds: number
}

export interface ProjectGroup {
  file: string
  projects: string[]
  titles: number
  tests: number
  seconds: number
}

export interface LedgerReport {
  suite: string
  runs: number[]
  tests: number
  skipped: number
  failed: number
  seconds: number
  mean: number
  concentration: { n50: number; n80: number; top1: TimeShare; top5: TimeShare }
  slowest: { file: string; case: string; project: string; seconds: number; layer: string | null }[]
  slowestFiles: { file: string; tests: number; seconds: number }[]
  layers: { layer: string; tests: number; seconds: number; mean: number }[]
  sizes: { limits: { small_ms: number; medium_ms: number }; small: TimeShare; medium: TimeShare; large: TimeShare }
  groups: { titles: TitleGroup[]; projects: ProjectGroup[] }
  misfiled: { file: string; case: string; project: string; seconds: number; layer: string }[]
  /** Parallel efficiency of the latest run; absent when not computed. */
  parallel?: ParallelEfficiency | null
  /** The flake record in one line (docs/FLAKINESS.md 9); absent when not computed. */
  flakes?: string
}

export interface ParallelEfficiency {
  run: number
  workers: number
  wall: number
  /** Test time summed over every result, attempts included. */
  summed: number
  /** summed / (wall × workers), 0..1 for a runner that uses its workers fully. */
  efficiency: number
}

/** Parallel efficiency (PLAN 5): summed test time over wall time times workers. Pure. */
export function parallelEfficiency(summed: number, wall: number, workers: number): number {
  return wall > 0 && workers > 0 ? round(summed / (wall * workers), 4) : 0
}

/** Parallel efficiency of one stored run, or null when it has no wall time. */
export function runParallel(store: Store, runId: number, workers: number): ParallelEfficiency | null {
  const run = store.getRun(runId)
  if (!run || !run.wall_s) return null
  const summed = Number((store.db.prepare('SELECT COALESCE(SUM(seconds), 0) s FROM results WHERE run_id=?').get(runId) as { s: number }).s)
  return { run: runId, workers, wall: run.wall_s, summed: round(summed), efficiency: parallelEfficiency(summed, run.wall_s, workers) }
}

export interface LedgerOptions {
  suite: string
  runs?: number[]
  budgets: BbyuConfig['budgets']
  layers: Record<string, string>
  top: number
}

const round = (x: number, d = 6) => Math.round(x * 10 ** d) / 10 ** d

/** Build the ledger report from measured tests. Pure. */
export function buildLedger(all: LedgerTest[], opts: LedgerOptions): LedgerReport {
  const ran = all.filter((t) => t.status !== 'skipped')
  const total = ran.reduce((s, t) => s + t.seconds, 0)
  const sorted = [...ran].sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file) || a.case.localeCompare(b.case))
  const layerOf = (file: string) => Object.entries(opts.layers).find(([, g]) => matchGlob(g, file))?.[0] ?? null
  const share = (ts: LedgerTest[]): TimeShare => {
    const s = ts.reduce((a, t) => a + t.seconds, 0)
    return { tests: ts.length, seconds: round(s), share: total ? round(s / total, 4) : 0 }
  }
  const reach = (fraction: number) => {
    let acc = 0
    for (let i = 0; i < sorted.length; i++) {
      acc += sorted[i].seconds
      if (acc >= total * fraction - 1e-9) return i + 1
    }
    return sorted.length
  }
  const topN = (pct: number) => sorted.slice(0, Math.max(1, Math.ceil((sorted.length * pct) / 100)))

  const files = new Map<string, { tests: number; seconds: number }>()
  for (const t of ran) {
    const f = files.get(t.file) ?? { tests: 0, seconds: 0 }
    f.tests++
    f.seconds += t.seconds
    files.set(t.file, f)
  }

  const layers = new Map<string, { tests: number; seconds: number }>()
  for (const t of ran) {
    const l = layerOf(t.file) ?? '(none)'
    const e = layers.get(l) ?? { tests: 0, seconds: 0 }
    e.tests++
    e.seconds += t.seconds
    layers.set(l, e)
  }

  const smallS = opts.budgets.small_ms / 1000
  const mediumS = opts.budgets.medium_ms / 1000

  return {
    suite: opts.suite,
    runs: opts.runs ?? [],
    tests: ran.length,
    skipped: all.length - ran.length,
    failed: ran.filter((t) => t.status === 'failed' || t.status === 'error').length,
    seconds: round(total),
    mean: ran.length ? round(total / ran.length) : 0,
    concentration: { n50: reach(0.5), n80: reach(0.8), top1: share(topN(1)), top5: share(topN(5)) },
    slowest: sorted.slice(0, opts.top).map((t) => ({ file: t.file, case: t.case, project: t.project, seconds: round(t.seconds), layer: layerOf(t.file) })),
    slowestFiles: [...files]
      .map(([file, f]) => ({ file, tests: f.tests, seconds: round(f.seconds) }))
      .sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file))
      .slice(0, opts.top),
    layers: [...layers]
      .map(([layer, e]) => ({ layer, tests: e.tests, seconds: round(e.seconds), mean: round(e.seconds / e.tests) }))
      .sort((a, b) => a.layer.localeCompare(b.layer)),
    sizes: {
      limits: { small_ms: opts.budgets.small_ms, medium_ms: opts.budgets.medium_ms },
      small: share(ran.filter((t) => t.seconds <= smallS)),
      medium: share(ran.filter((t) => t.seconds > smallS && t.seconds <= mediumS)),
      large: share(ran.filter((t) => t.seconds > mediumS)),
    },
    groups: { titles: titleGroups(ran), projects: projectGroups(ran) },
    misfiled: sorted
      .filter((t) => t.seconds > mediumS && layerOf(t.file) === 'unit')
      .map((t) => ({ file: t.file, case: t.case, project: t.project, seconds: round(t.seconds), layer: 'unit' })),
  }
}

/**
 * Title tokens: each describe segment is one token (a describe loop varies the
 * whole segment), and the leaf title splits on whitespace.
 */
export function titleTokens(title: string): string[] {
  const parts = title.split(TITLE_SEP)
  const leaf = parts.pop() ?? ''
  return [...parts, ...leaf.split(/\s+/).filter(Boolean)]
}

/** Masks of one or two positions over `n` tokens, keeping at least three tokens fixed. */
function masks(n: number): number[][] {
  const out: number[][] = []
  for (let i = 0; i < n; i++) {
    if (n - 1 >= 3) out.push([i])
    for (let j = i + 1; j < n; j++) if (n - 2 >= 3) out.push([i, j])
  }
  return out
}

/**
 * Generated-test groups: tests in one file whose titles differ in one or two
 * tokens. Greedy: the key covering the most ungrouped tests wins, ties to fewer
 * varying tokens, then to the key text, so the result is deterministic.
 */
export function titleGroups(tests: LedgerTest[]): TitleGroup[] {
  return titleGroupMembers(tests).map(({ members: _members, ...g }) => g)
}

/** `titleGroups` with each group's member tests. */
export function titleGroupMembers(tests: LedgerTest[]): (TitleGroup & { members: LedgerTest[] })[] {
  const keys = new Map<string, { file: string; pattern: string; masked: number; members: number[] }>()
  tests.forEach((t, idx) => {
    const tok = titleTokens(t.case)
    for (const m of masks(tok.length)) {
      const pattern = tok.map((w, i) => (m.includes(i) ? '*' : w)).join(' ')
      const key = `${t.file}\u0000${tok.length}\u0000${pattern}`
      const e = keys.get(key) ?? { file: t.file, pattern, masked: m.length, members: [] }
      e.members.push(idx)
      keys.set(key, e)
    }
  })
  const distinctTitles = (members: number[]) => new Set(members.map((i) => tests[i].case)).size
  const candidates = [...keys.entries()].filter(([, e]) => distinctTitles(e.members) >= 2)
  const better = (a: [string, { masked: number }], sizeA: number, b: [string, { masked: number }], sizeB: number) =>
    sizeA !== sizeB ? sizeA > sizeB : a[1].masked !== b[1].masked ? a[1].masked < b[1].masked : a[0] < b[0]

  const assigned = new Set<number>()
  const out: (TitleGroup & { members: LedgerTest[] })[] = []
  for (;;) {
    let best: (typeof candidates)[number] | null = null
    let bestMembers: number[] = []
    for (const c of candidates) {
      const free = c[1].members.filter((i) => !assigned.has(i))
      if (free.length < 2 || distinctTitles(free) < 2) continue
      if (!best || better(c, free.length, best, bestMembers.length)) {
        best = c
        bestMembers = free
      }
    }
    if (!best) break
    for (const i of bestMembers) assigned.add(i)
    out.push({
      file: best[1].file,
      pattern: best[1].pattern,
      titles: distinctTitles(bestMembers),
      tests: bestMembers.length,
      seconds: round(bestMembers.reduce((s, i) => s + tests[i].seconds, 0)),
      members: bestMembers.map((i) => tests[i]),
    })
  }
  return out.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file) || a.pattern.localeCompare(b.pattern))
}

/** Titles repeated across Playwright projects, grouped per file. */
export function projectGroups(tests: LedgerTest[]): ProjectGroup[] {
  const byTitle = new Map<string, LedgerTest[]>()
  for (const t of tests) {
    const k = `${t.file}\u0000${t.case}`
    byTitle.set(k, [...(byTitle.get(k) ?? []), t])
  }
  const byFile = new Map<string, { projects: Set<string>; titles: number; tests: number; seconds: number }>()
  for (const ts of byTitle.values()) {
    const projects = new Set(ts.map((t) => t.project))
    if (projects.size < 2) continue
    const e = byFile.get(ts[0].file) ?? { projects: new Set<string>(), titles: 0, tests: 0, seconds: 0 }
    for (const p of projects) e.projects.add(p)
    e.titles++
    e.tests += ts.length
    e.seconds += ts.reduce((s, t) => s + t.seconds, 0)
    byFile.set(ts[0].file, e)
  }
  return [...byFile]
    .map(([file, e]) => ({ file, projects: [...e.projects].sort(), titles: e.titles, tests: e.tests, seconds: round(e.seconds) }))
    .sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file))
}

/**
 * Read a suite's tests from the store. Uses the latest `last` runs: a test's
 * seconds are the median over the runs it appears in (attempts summed within a
 * run), its status the final attempt in its latest run.
 */
export function loadLedgerTests(store: Store, suite: string, last = 1, purpose: RunPurpose = 'suite'): { runs: number[]; tests: LedgerTest[] } {
  const runs = store
    .runs(suite, purpose)
    .map((r) => r.id)
    .slice(-last)
  if (!runs.length) return { runs, tests: [] }
  const rows = store.db
    .prepare(
      `SELECT r.run_id, r.test_id, r.attempt, r.status, r.seconds, t.file, t.name, t.project
       FROM results r JOIN tests t ON t.id = r.test_id
       WHERE r.run_id IN (${runs.map(() => '?').join(',')})
       ORDER BY r.run_id, r.test_id, r.attempt`,
    )
    .all(...runs) as { run_id: number; test_id: number; attempt: number; status: TestStatus; seconds: number; file: string; name: string; project: string }[]
  const perTest = new Map<number, { t: Omit<LedgerTest, 'seconds'>; perRun: Map<number, number> }>()
  for (const r of rows) {
    const e = perTest.get(r.test_id) ?? { t: { id: Number(r.test_id), file: r.file, case: r.name, project: r.project, status: r.status }, perRun: new Map() }
    e.t.status = r.status
    e.perRun.set(r.run_id, (e.perRun.get(r.run_id) ?? 0) + r.seconds)
    perTest.set(r.test_id, e)
  }
  const tests = [...perTest.values()].map(({ t, perRun }) => ({ ...t, seconds: median([...perRun.values()]) }))
  return { runs, tests }
}


const pct = (x: number) => `${(x * 100).toFixed(1)}%`

function section<T>(title: string, items: T[], show: number, fmt: (x: T) => string): string[] {
  if (!items.length) return []
  const out = [`  ${title}`, ...items.slice(0, show).map((x) => `    ${fmt(x)}`)]
  if (items.length > show) out.push(`    … ${items.length - show} more (--json)`)
  return out
}

export function formatLedger(r: LedgerReport): string {
  const c = r.concentration
  const s = r.sizes
  const extra = (r.skipped ? `, ${r.skipped} skipped` : '') + (r.failed ? `, ${r.failed} failed` : '')
  const hasLayers = r.layers.length > 1 || r.layers[0]?.layer !== '(none)'
  const L: string[] = [
    `${r.suite}: ${r.tests} tests, ${r.seconds.toFixed(1)} s, mean ${r.mean.toFixed(2)} s${extra} (run ${r.runs.join(', ')})`,
    `  concentration: ${c.n50} tests make 50% of the time, ${c.n80} make 80%; slowest 1% (${c.top1.tests}) hold ${pct(c.top1.share)}, slowest 5% (${c.top5.tests}) hold ${pct(c.top5.share)}`,
    `  sizes: small ≤${s.limits.small_ms} ms ${s.small.tests} tests ${s.small.seconds.toFixed(1)} s · medium ≤${s.limits.medium_ms} ms ${s.medium.tests} tests ${s.medium.seconds.toFixed(1)} s · large ${s.large.tests} tests ${s.large.seconds.toFixed(1)} s`,
    ...(r.parallel ? [`  parallel efficiency: ${pct(r.parallel.efficiency)} (${r.parallel.summed.toFixed(1)} s of test time over ${r.parallel.wall.toFixed(1)} s wall × ${r.parallel.workers} worker${r.parallel.workers === 1 ? '' : 's'}, run ${r.parallel.run})`] : []),
    ...(r.flakes ? [`  ${r.flakes}`] : []),
    ...(hasLayers ? ['  layers: ' + r.layers.map((l) => `${l.layer} ${l.tests} tests ${l.seconds.toFixed(1)} s mean ${l.mean.toFixed(2)} s`).join(' · ')] : []),
    ...section('slowest files:', r.slowestFiles, Infinity, (f) => `${f.seconds.toFixed(1).padStart(8)} s  ${f.tests} tests  ${f.file}`),
    ...section('slowest tests:', r.slowest, Infinity, (t) => `${t.seconds.toFixed(2).padStart(8)} s  ${t.file} › ${t.case}${t.project ? ` [${t.project}]` : ''}`),
    ...section('generated-test groups (titles differ in one or two tokens):', r.groups.titles, 10, (g) => `${g.seconds.toFixed(1).padStart(8)} s  ${g.tests} tests  ${g.file}: ${g.pattern}`),
    ...section('repeated across projects:', r.groups.projects, 10, (g) => `${g.seconds.toFixed(1).padStart(8)} s  ${g.tests} tests  ${g.file} (${g.titles} title${g.titles === 1 ? '' : 's'} × ${g.projects.join(', ')})`),
    ...section(`misfiled-size: ${r.misfiled.length} tests declared unit run over the medium limit (${s.limits.medium_ms} ms):`, r.misfiled, 5, (t) => `${t.seconds.toFixed(2).padStart(8)} s  ${t.file} › ${t.case}`),
  ]
  return L.join('\n') + '\n'
}
