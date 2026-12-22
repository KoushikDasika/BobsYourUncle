import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { historyFile, readHistory, recordHistory, repoName, type ExperimentEvent, type HistoryEvent, type RunEvent } from '../src/core/history.js'
import { buildHistory, formatHistory, impactOf } from '../src/engine/history.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

/** Each test keeps a history file of its own. */
function ownHistory(): string {
  const file = path.join(tempDir('bbyu-history-'), 'data/history.jsonl')
  process.env.BBYU_HISTORY = file
  return file
}

const DAY = 86_400_000
const run = (over: Partial<RunEvent>): RunEvent => ({ kind: 'run', at: 0, repo: 'r', suite: 'e2e', commit: 'a'.repeat(40), dirty: false, tests: 100, wall: 100, testSeconds: 300, status: 'passed', ...over })
const cut = (over: Partial<ExperimentEvent>): ExperimentEvent => ({ kind: 'experiment', at: 0, repo: 'r', suite: 'e2e', verdict: 'same-quality-faster', speedup: 1.14, low: 1.13, high: 1.17, wallA: 160.4, wallB: 140.3, testSecondsA: 558, testSecondsB: 484, removed: 96, added: 0, commitA: 'b'.repeat(40), commitB: null, ...over })

describe('where the history is kept', () => {
  it('is in the data directory, outside every repository, unless named or turned off', () => {
    expect(historyFile({ XDG_DATA_HOME: '/d' })).toBe('/d/bbyu/history.jsonl')
    expect(historyFile({ HOME: '/h' })).toMatch(/\/\.local\/share\/bbyu\/history\.jsonl$/)
    expect(historyFile({ BBYU_HISTORY: '/x/h.jsonl' })).toBe('/x/h.jsonl')
    expect(historyFile({ BBYU_HISTORY: 'off' })).toBeNull()
  })

  it('names a repository by its origin, the same over ssh and https, and by its main checkout without one', () => {
    const root = toyProject()
    expect(repoName(root)).toBe(root)
    execFileSync('git', ['worktree', 'add', '-q', '--detach', path.join(root, 'wt')], { cwd: root })
    expect(repoName(path.join(root, 'wt'))).toBe(root)
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:me/app.git'], { cwd: root })
    expect(repoName(root)).toBe('github.com/me/app')
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://token@github.com/me/app.git'], { cwd: root })
    expect(repoName(path.join(root, 'wt'))).toBe('github.com/me/app')
  })

  it('takes a clone of a local checkout for the repository it was cloned from', () => {
    const root = toyProject()
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:me/app.git'], { cwd: root })
    const clone = path.join(tempDir('bbyu-history-clone-'), 'c')
    execFileSync('git', ['clone', '-q', root, clone])
    expect(repoName(clone)).toBe('github.com/me/app')
  })

  it('appends, reads oldest first, passes over a torn line, and never fails for a file it cannot write', () => {
    const file = ownHistory()
    recordHistory(run({ at: 2 }))
    recordHistory(run({ at: 1 }))
    writeFileSync(file, readFileSync(file, 'utf8') + '{"kind":"run","at":\n')
    expect(readHistory().map((e) => e.at)).toEqual([1, 2])
    expect(() => recordHistory(run({}), '/dev/null/nope/history.jsonl')).not.toThrow()
    recordHistory(run({}), null)
  })
})

describe('what bbyu records', () => {
  it('a whole run of the suite, and nothing for a variant-less subset, a mutant or an arm', async () => {
    const file = ownHistory()
    const root = toyProject()
    await bbyu(root, 'suite', 'run', 'toy')
    const [e, ...more] = readHistory() as RunEvent[]
    expect(more).toEqual([])
    expect(e).toMatchObject({ kind: 'run', repo: root, suite: 'toy', dirty: false, tests: 5, status: 'passed' })
    expect(e!.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(e!.wall).toBeGreaterThan(0)
    expect(e!.testSeconds).toBeGreaterThan(0)

    // Mutants run the suite many times: none of those is a run of the suite as it stands.
    await bbyu(root, 'quality', 'mutate', '--suite', 'toy')
    expect(readHistory()).toHaveLength(1)

    // An experiment adds one line, for itself; its arms' runs add none.
    await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD@slow', '--b', 'HEAD', '--speed-only')
    const events = readHistory()
    expect(events.map((x) => x.kind)).toEqual(['run', 'experiment'])
    expect(events[1]).toMatchObject({ suite: 'toy', verdict: 'speed-only', commitA: e!.commit, commitB: e!.commit })
    expect((events[1] as ExperimentEvent).wallA!).toBeGreaterThan((events[1] as ExperimentEvent).wallB!)
    expect(existsSync(file)).toBe(true)
  })

  it('a CI report dated by its commit, and two reports of one commit as two runs', async () => {
    ownHistory()
    const root = toyProject()
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    const made = Number(execFileSync('git', ['show', '-s', '--format=%ct', head], { cwd: root, encoding: 'utf8' })) * 1000
    const report = (seconds: number) => `<testsuite name="s"><testcase file="a_test" name="one" time="${seconds}"/></testsuite>`
    writeFileSync(path.join(root, 'ci1.xml'), report(1))
    writeFileSync(path.join(root, 'ci2.xml'), report(2))
    await bbyu(root, 'suite', 'ingest', 'ci1.xml', '--suite', 'toy', '--format', 'junit', '--commit', head)
    await bbyu(root, 'suite', 'ingest', 'ci2.xml', '--suite', 'toy', '--format', 'junit', '--commit', head)
    expect(readHistory().map((e) => e.at)).toEqual([made, made])
    // Imported into an empty history: the same two, dated the same way.
    ownHistory()
    expect((await bbyu(root, 'suite', 'history', '--import')).stdout).toMatch(/^imported 2 runs and 0 experiments/)
    expect((readHistory() as RunEvent[]).map((e) => [e.at, e.testSeconds])).toEqual([[made, 1], [made, 2]])
    expect((await bbyu(root, 'suite', 'history')).stdout).not.toContain('working tree')
  })

  it('a CI report read in, with its tests and no wall time', async () => {
    ownHistory()
    const root = toyProject()
    writeFileSync(path.join(root, 'ci.xml'), '<testsuite name="s"><testcase file="a_test" name="one" time="1.5"/><testcase file="a_test" name="two" time="0.5"/></testsuite>')
    await bbyu(root, 'suite', 'ingest', 'ci.xml', '--suite', 'toy', '--format', 'junit', '--commit', 'abc1234')
    expect(readHistory()).toMatchObject([{ kind: 'run', suite: 'toy', commit: 'abc1234', tests: 2, wall: null, testSeconds: 2, status: 'ingested' }])
  })

  it('nothing with BBYU_HISTORY=off', async () => {
    process.env.BBYU_HISTORY = 'off'
    const root = toyProject()
    expect((await bbyu(root, 'suite', 'run', 'toy')).code).toBe(0)
    expect((await bbyu(root, 'suite', 'history')).stdout).toBe('bbyu keeps no history: BBYU_HISTORY is off\n')
  })
})

describe('bbyu suite history', () => {
  const events: HistoryEvent[] = [
    run({ at: 0, tests: 621, wall: 144, testSeconds: 503.5 }),
    run({ at: 5 * DAY, tests: 621, wall: 150, testSeconds: 510, dirty: true }),
    cut({ at: 19 * DAY }),
    cut({ at: 19 * DAY + 1, verdict: 'same-quality-not-faster' }),
    run({ at: 20 * DAY, tests: 428, wall: 116.2, testSeconds: 400.6 }),
    run({ at: 20 * DAY, repo: 'other', suite: 'unit' }),
  ]
  const file = () => {
    const f = ownHistory()
    for (const e of events) recordHistory(e)
    return f
  }

  it('shows the change from the first run to the latest, and the proven cuts apart from it', () => {
    const r = buildHistory({ repo: 'r', file: file() })
    expect(r.suites).toHaveLength(1)
    const s = r.suites[0]!
    // The run of a tree with uncommitted changes is not the suite as it stood.
    expect(s.runs.map((x) => x.tests)).toEqual([621, 428])
    expect(s.change).toEqual({ days: 20, wall: expect.closeTo(-27.8, 5), testSeconds: expect.closeTo(-102.9, 5), tests: -193 })
    expect(s.cuts).toHaveLength(1)
    expect(s.cutSeconds).toBeCloseTo(20.1, 5)
    expect(s.otherVerdicts).toEqual({ 'same-quality-not-faster': 1 })
    const text = formatHistory(r, { all: false })
    expect(text).toContain('over 20 days: test time −102.9 s, −193 tests')
    expect(text).toContain('now 28 s less a run than the first week (19%); 28 s saved over the 1 run recorded since')
    expect(text).toContain('1.14× (1.13 to 1.17)  160.4 s → 140.3 s  20 s off a run, 96 tests removed')
    expect(text).toContain('together: 20 s off a run, if each of them landed')
    expect(text).toContain('other experiments: 1 same-quality-not-faster')
    expect(text).toContain('nothing in it is sent anywhere')
  })

  it('leaves a partial report out of the figures: one shard is not the suite', () => {
    const f = ownHistory()
    for (const e of [run({ at: 0, tests: 51, testSeconds: 3 }), run({ at: DAY, tests: 1269, testSeconds: 2400 }), run({ at: 9 * DAY, tests: 1296, testSeconds: 2500 })]) recordHistory(e)
    const s = buildHistory({ repo: 'r', file: f }).suites[0]!
    expect([s.runs.map((x) => x.tests), s.partial]).toEqual([[1269, 1296], 1])
    expect(s.change).toMatchObject({ tests: 27 })
    expect(formatHistory({ file: f, suites: [s] }, { all: false })).toContain('runs of the whole suite: 2 (1 left out as partial: fewer than half the tests of the largest run)')
  })

  it('shows every repository with --all, one suite with --suite, and the same data as --json', async () => {
    file()
    const root = toyProject()
    const all = await bbyu(root, 'suite', 'history', '--all')
    expect(all.stdout).toContain('\nr, e2e\n')
    expect(all.stdout).toContain('\nother, unit\n')
    expect((await bbyu(root, 'suite', 'history')).stdout).toContain('nothing recorded yet for this repository')
    const json = JSON.parse((await bbyu(root, 'suite', 'history', '--all', '--suite', 'unit', '--json')).stdout) as { suites: { repo: string }[] }
    expect(json.suites.map((s) => s.repo)).toEqual(['other'])
  })
})

describe('impact', () => {
  // 2026-12-07 is a Monday; noon, so no time zone moves a run into another week.
  const monday = new Date(2026, 11, 7, 12).getTime()
  const at = (week: number, dayOfWeek = 0) => monday + (week * 7 + dayOfWeek) * DAY
  const weeks = [
    run({ at: at(0), wall: 140 }), run({ at: at(0, 1), wall: 144 }), run({ at: at(0, 2), wall: 150 }),
    run({ at: at(1), wall: 140 }), run({ at: at(1, 3), wall: 139.6 }),
    run({ at: at(2), wall: 116 }), run({ at: at(2, 1), wall: 116.4 }), run({ at: at(2, 2), wall: 300 }),
  ]

  it('compares each week\'s median with the first week\'s, and adds up what the runs since saved', () => {
    const i = impactOf(weeks, 40)!
    expect(i).toMatchObject({ metric: 'wall time', period: 'week' })
    expect(i.baseline).toBe(144)
    expect(i.weeks.map((w) => [w.week, w.runs, w.median])).toEqual([['2026-12-07', 3, 144], ['2026-12-14', 2, 139.8], ['2026-12-21', 3, 116.4]])
    // One slow run on a busy machine does not move a week's median.
    expect(i.perRunNow).toBeCloseTo(27.6, 5)
    expect(i.percent).toBeCloseTo(19.17, 1)
    expect(i.saved).toBeCloseTo(4.2 * 2 + 27.6 * 3, 5)
    expect(i.runs).toBe(5)
    expect(i.projected).toEqual({ runsPerDay: 40, perDay: expect.closeTo(1104, 5), perWeek: expect.closeTo(7728, 5) })
  })

  it('compares days until the runs span two weeks, needs two days, and says a slower suite is slower', () => {
    expect(impactOf(weeks.slice(0, 3))).toMatchObject({ period: 'day', baseline: 140, perRunNow: -10 })
    expect(impactOf(weeks.slice(0, 1))).toBeNull()
    expect(impactOf([run({ at: at(0) }), run({ at: at(0) + 3600_000 })])).toBeNull()
    const slower = impactOf([run({ at: at(0), wall: 100 }), run({ at: at(1), wall: 110 })])!
    expect(slower.perRunNow).toBe(-10)
    const text = formatHistory({ file: '/h', suites: [{ repo: 'r', suite: 'e2e', runs: [], change: null, cuts: [], cutSeconds: 0, otherVerdicts: {}, impact: slower, partial: 0 }] }, { all: false })
    expect(text).toContain('now 10 s more a run than the first week (10%); 10 s more spent over the 1 run recorded since')
  })

  it('goes by the tests\' own time for reports that were read in, which have no wall time', () => {
    const i = impactOf([run({ at: at(0), wall: null, testSeconds: 500 }), run({ at: at(1), wall: null, testSeconds: 400 })])!
    expect(i).toMatchObject({ metric: 'test time', baseline: 500, perRunNow: 100 })
  })

  it('is in the report with the run rate asked for', async () => {
    const file = ownHistory()
    const root = toyProject()
    for (const e of weeks) recordHistory({ ...e, repo: repoName(root) }, file)
    const text = (await bbyu(root, 'suite', 'history', '--runs-per-day', '40')).stdout
    expect(text).toContain('impact (wall time of a run, by week, against the first week)')
    expect(text).toMatch(/week of 2026-12-21 +3 runs +median +116\.4 s +28 s less a run +83 s saved/)
    expect(text).toContain('now 28 s less a run than the first week (19%); 1 min 31 s saved over the 5 runs recorded since')
    expect(text).toContain('at 40 runs a day: 18 min saved a day, 2 h 9 min a week')
    expect((await bbyu(root, 'suite', 'history', '--runs-per-day', '0')).code).toBe(2)
  })
})

describe('bbyu suite history --import', () => {
  it('brings in the runs and experiments the store holds, once', async () => {
    process.env.BBYU_HISTORY = 'off'
    const root = toyProject()
    await bbyu(root, 'suite', 'run', 'toy')
    await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD@slow', '--b', 'HEAD', '--speed-only')
    ownHistory()
    expect(readHistory()).toEqual([])
    const first = await bbyu(root, 'suite', 'history', '--import')
    expect(first.stdout).toMatch(/^imported 1 run and 1 experiment from \.bbyu\/bbyu\.db\n/)
    const events = readHistory()
    // The arms' runs belong to the experiment: they are not runs of the suite.
    expect(events.map((e) => e.kind).sort()).toEqual(['experiment', 'run'])
    expect(events.find((e) => e.kind === 'run')).toMatchObject({ suite: 'toy', tests: 5, status: 'passed', dirty: false })
    expect((await bbyu(root, 'suite', 'history', '--import')).stdout).toMatch(/^imported 0 runs and 0 experiments from \.bbyu\/bbyu\.db \(2 already there\)\n/)
    expect(readHistory()).toHaveLength(2)
    expect((await bbyu(tempDir(), 'suite', 'history', '--import')).stdout).toMatch(/^nothing to import: this repository has no \.bbyu store\n/)
  })
})
