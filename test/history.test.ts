import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { historyFile, readHistory, recordHistory, repoName, type ExperimentEvent, type HistoryEvent, type RunEvent } from '../src/core/history.js'
import { buildHistory, formatHistory } from '../src/engine/history.js'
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
    expect(text).toContain('over 20 days: wall −27.8 s, test time −102.9 s, −193 tests')
    expect(text).toContain('1.14× (1.13 to 1.17)  160.4 s → 140.3 s  20 s off a run, 96 tests removed')
    expect(text).toContain('together: 20 s off a run, if each of them landed')
    expect(text).toContain('other experiments: 1 same-quality-not-faster')
    expect(text).toContain('nothing in it is sent anywhere')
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
