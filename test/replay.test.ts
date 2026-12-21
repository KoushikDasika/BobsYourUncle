import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'
import { Store, TABLES } from '../src/store/db.js'
import { runExperiment } from '../src/engine/ab.js'
import { apfd, orderScore, timeToFirstFailure } from '../src/engine/replay.js'

const git = (root: string, ...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim()

function commit(root: string, message: string, files: Record<string, string>): string {
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(root, f), text)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

const append = (root: string, file: string, line: string) => readFileSync(path.join(root, file), 'utf8') + line + '\n'

/**
 * The toy project with history: two bugs, each fixed later in a commit that
 * also adds the test that catches it, plus commits that are not fixes.
 */
function fixedToy() {
  const root = toyProject()
  commit(root, 'Round the totals', { 'src/unused.txt': '8\n' })
  const rounding = commit(root, 'Fix rounding bug in totals', { 'src/unused.txt': '7\n', 'tests/text.tests': append(root, 'tests/text.tests', 'rounds 20 check:src/unused.txt=7') })
  commit(root, 'Add a limit', { 'src/limit.txt': '2\n' })
  const limit = commit(root, 'Limit regression: allow three', { 'src/limit.txt': '3\n', 'tests/math.tests': append(root, 'tests/math.tests', 'limits 20 check:src/limit.txt=3') })
  commit(root, 'Tidy tests and totals', { 'src/sum.txt': '4\n\n', 'tests/text.tests': append(root, 'tests/text.tests', 'spaces 20') })
  commit(root, 'Fix typo in config', { 'src/config.json': '{"limit": 3}\n\n' })
  return { root, rounding, limit }
}

async function json(root: string, ...argv: string[]) {
  const r = await bbyu(root, ...argv, '--json')
  if (!r.stdout.startsWith('{') && !r.stdout.startsWith('[')) throw new Error(`bbyu ${argv.join(' ')} failed (${r.code}): ${r.stderr}${r.stdout}`)
  return { code: r.code, body: JSON.parse(r.stdout) }
}

describe('bbyu quality replay add', () => {
  it('stores the reverse patch of the non-test part of a fix', async () => {
    const { root, rounding } = fixedToy()
    const r = await json(root, 'replay', 'add', rounding.slice(0, 8))
    expect(r.code).toBe(0)
    expect(r.body.added).toBe(true)
    expect(r.body.case).toMatchObject({ commit: rounding, subject: 'Fix rounding bug in totals', files: ['src/unused.txt'] })
    expect(r.body.case.patch).toContain('-7\n+8')
    expect(r.body.case.patch).not.toContain('tests/')
    const again = await bbyu(root, 'replay', 'add', rounding)
    expect(again.stdout).toMatch(/^updated replay case #1 /)
    const list = await bbyu(root, 'replay', 'list')
    expect(list.stdout).toBe(`#1 ${rounding.slice(0, 7)} Fix rounding bug in totals (src/unused.txt)\n`)
  })

  it('narrows to --paths, and refuses a commit with nothing to revert', async () => {
    const { root } = fixedToy()
    const tidy = git(root, 'rev-parse', 'HEAD~1')
    const r = await json(root, 'replay', 'add', tidy, '--paths', 'src/sum.txt')
    expect(r.body.case.files).toEqual(['src/sum.txt'])
    const none = await bbyu(root, 'replay', 'add', tidy, '--paths', 'tests')
    expect(none.code).toBe(1)
    expect(none.stderr).toContain('changes no non-test file of suite toy under tests')
    const first = await bbyu(root, 'replay', 'add', git(root, 'rev-list', '--max-parents=0', 'HEAD'))
    expect(first.stderr).toContain('has no parent')
    expect((await bbyu(root, 'replay', 'add', 'nope')).stderr).toContain('unknown commit nope')
    expect((await bbyu(root, 'replay', 'add', 'HEAD', 'src')).code).toBe(2)
  })
})

describe('bbyu quality replay suggest', () => {
  it('lists fix commits that touch tests and code, and changes nothing in the store', async () => {
    const { root, rounding, limit } = fixedToy()
    const before = await bbyu(root, 'replay', 'suggest')
    expect(before.code).toBe(0)
    expect(existsSync(path.join(root, '.bbyu', 'bbyu.db'))).toBe(false)
    expect(before.stdout).toBe(
      `${limit.slice(0, 7)} Limit regression: allow three [toy: 1 code, 1 test file(s)]\n` +
        `${rounding.slice(0, 7)} Fix rounding bug in totals [toy: 1 code, 1 test file(s)]\n` +
        'Confirm a case with `bbyu quality replay add <commit>`; nothing was recorded.\n',
    )

    await bbyu(root, 'replay', 'add', rounding)
    const db = path.join(root, '.bbyu', 'bbyu.db')
    const count = () => {
      const s = new Store(root)
      try {
        return TABLES.map((t) => `${t}:${(s.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n}`).join(' ')
      } finally {
        s.close()
      }
    }
    const rows = count()
    const mtime = statSync(db).mtimeMs
    const after = await json(root, 'replay', 'suggest', '--limit', '1')
    expect(after.body).toEqual([{ commit: limit, subject: 'Limit regression: allow three', suite: 'toy', code: ['src/limit.txt'], tests: ['tests/math.tests'], recorded: false }])
    expect((await json(root, 'replay', 'suggest')).body.map((s: { recorded: boolean }) => s.recorded)).toEqual([false, true])
    expect(count()).toBe(rows)
    expect(statSync(db).mtimeMs).toBe(mtime)
  })
})

describe('bbyu quality replay run', () => {
  it('reports both recorded fixes caught, by the tests that came with them', async () => {
    const { root, rounding, limit } = fixedToy()
    await bbyu(root, 'replay', 'add', rounding)
    await bbyu(root, 'replay', 'add', limit)
    const r = await json(root, 'replay', 'run')
    expect(r.code).toBe(0)
    expect(r.body.counts).toEqual({ caught: 2, missed: 0, stale: 0, error: 0 })
    expect(r.body.cases.map((c: { subject: string; outcome: string; catchers: string[] }) => [c.subject, c.outcome, c.catchers])).toEqual([
      ['Fix rounding bug in totals', 'caught', ['tests/text.tests › rounds']],
      ['Limit regression: allow three', 'caught', ['tests/math.tests › limits']],
    ])
    // The patched files are put back: the project and its scratch worktree are as they were.
    expect(git(root, 'status', '--porcelain')).toBe('')
    expect(readFileSync(path.join(root, 'src/unused.txt'), 'utf8')).toBe('7\n')
    expect(r.body.order.cases).toBe(2)
    expect(r.body.order.apfd).toBeGreaterThan(0)
    const text = await bbyu(root, 'replay', 'run')
    expect(text.stdout).toContain(`caught ${rounding.slice(0, 7)} Fix rounding bug in totals by tests/text.tests › rounds`)
    expect(text.stdout).toMatch(/order: APFD 0\.\d{3}, median time to first failure [\d.]+ s over 2 caught case\(s\)/)
    expect((await bbyu(root, 'replay', 'list')).stdout).toContain('last: caught')
  })

  it('lists a case whose patch no longer applies as stale, with its commit', async () => {
    const { root, rounding, limit } = fixedToy()
    await bbyu(root, 'replay', 'add', rounding)
    await bbyu(root, 'replay', 'add', limit)
    writeFileSync(path.join(root, 'src/limit.txt'), '4\n')
    const r = await json(root, 'replay', 'run')
    expect(r.body.counts).toEqual({ caught: 1, missed: 0, stale: 1, error: 0 })
    const stale = r.body.cases.find((c: { outcome: string }) => c.outcome === 'stale')
    expect(stale.commit).toBe(limit)
    expect(stale.detail).toContain('src/limit.txt')
    const text = await bbyu(root, 'replay', 'run')
    expect(text.code).toBe(0)
    expect(text.stdout).toContain(`stale  ${limit.slice(0, 7)} Limit regression: allow three`)
    expect(text.stdout).toContain('1 stale case(s)')
  })

  it('calls a case missed when no test catches it, and exits 1', async () => {
    const { root, rounding } = fixedToy()
    await bbyu(root, 'replay', 'add', rounding)
    writeFileSync(path.join(root, 'tests/text.tests'), readFileSync(path.join(root, 'tests/text.tests'), 'utf8').replace(/^rounds .*\n/m, ''))
    const r = await json(root, 'replay', 'run')
    expect(r.code).toBe(1)
    expect(r.body.cases[0]).toMatchObject({ outcome: 'missed', catchers: [] })
    expect(r.body.order).toEqual({ cases: 0, apfd: null, medianTtff: null })
  })

  it('says how to record a case when there is none', async () => {
    const { root } = fixedToy()
    const r = await bbyu(root, 'replay', 'run')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('has no replay cases')
    expect((await bbyu(root, 'replay', 'list')).stdout).toContain('no replay cases')
    expect((await bbyu(root, 'replay')).code).toBe(2)
    expect((await bbyu(root, 'replay', 'list', '--paths')).code).toBe(2)
  })
})

describe('which tests a case runs', () => {
  it('runs only the mapped test files, and calls a case no test reaches missed', async () => {
    const { root, rounding, limit } = fixedToy()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8') + 'mutate: { map: { "src/unused.txt": ["tests/text.tests"], "src/limit.txt": [] } }\n')
    git(root, 'commit', '-qam', 'map the code to its tests')
    await bbyu(root, 'replay', 'add', rounding)
    await bbyu(root, 'replay', 'add', limit)
    const r = await json(root, 'replay', 'run')
    expect(r.body.cases.map((c: { outcome: string; detail?: string }) => [c.outcome, c.detail ?? null])).toEqual([
      ['caught', null],
      ['missed', 'no test reaches the reverted files'],
    ])
    const s = new Store(root)
    try {
      const run = s.db.prepare('SELECT command FROM runs WHERE id=?').get(r.body.cases[0].runId) as { command: string }
      expect(run.command).toContain('--only tests/text.tests')
    } finally {
      s.close()
    }
  })

  it('marks a case broken when the suite gives no report with the fix reverted, and stops when the unpatched suite gives none', async () => {
    const { root, limit } = fixedToy()
    const cfg = path.join(root, 'bbyu.config.yaml')
    const original = readFileSync(cfg, 'utf8')
    // A stand-in for code that no longer builds once the fix is gone: no report while src/limit.txt holds 2.
    writeFileSync(cfg, original.replace('run: "node run-tests.mjs --out {report_dir}/junit.xml"', 'run: "node run-tests.mjs --out {report_dir}/junit.xml $(grep -qx 2 src/limit.txt && echo --no-report)"').replace(/\n    run_files: .*\n/, '\n'))
    git(root, 'commit', '-qam', 'gate the report')
    await bbyu(root, 'replay', 'add', limit)
    const r = await json(root, 'replay', 'run')
    expect(r.code).toBe(0)
    expect(r.body.cases[0].outcome).toBe('error')
    expect(r.body.cases[0].detail).toMatch(/^the patch applies, but the suite gave no report \(no report at .*\); output in \.bbyu\/reports\/toy\/.*\/output\.log$/)

    writeFileSync(cfg, original.replace('run: "node run-tests.mjs --out {report_dir}/junit.xml"', 'run: "node run-tests.mjs --no-report"'))
    const none = await bbyu(root, 'replay', 'run')
    expect(none.code).toBe(1)
    expect(none.stderr).toContain('the unpatched suite run produced no report')
  })

  it('puts a renamed file back after replaying a fix that renamed it', async () => {
    const root = toyProject()
    git(root, 'mv', 'src/unused.txt', 'src/totals.txt')
    const fix = commit(root, 'Fix totals file name', { 'tests/text.tests': append(root, 'tests/text.tests', 'totals 20 check:src/totals.txt=7') })
    const { addCase, replayArm } = await import('../src/engine/replay.js')
    const { loadConfig } = await import('../src/core/config.js')
    const s = new Store(root)
    try {
      const { config } = loadConfig(root)
      const c = addCase(root, s, config, 'toy', fix).case
      expect(c.files).toEqual(['src/totals.txt', 'src/unused.txt'])
      const run = await replayArm(root, s, { suite: 'toy', config, tree: root, cases: [c], context: 'test' })
      expect(run.results[0].outcome).toBe('caught')
      expect(git(root, 'status', '--porcelain', '--', 'src')).toBe('')
      expect(readFileSync(path.join(root, 'src/totals.txt'), 'utf8')).toBe('7\n')
      expect(existsSync(path.join(root, 'src/unused.txt'))).toBe(false)
    } finally {
      s.close()
    }
  })
})

describe('the R axis in bbyu ab', () => {
  it('returns quality-lost and names the case when arm B drops the test that catches it', async () => {
    const { root, rounding, limit } = fixedToy()
    await bbyu(root, 'replay', 'add', rounding)
    await bbyu(root, 'replay', 'add', limit)
    writeFileSync(path.join(root, 'tests/text.tests'), readFileSync(path.join(root, 'tests/text.tests'), 'utf8').replace(/^rounds .*\n/m, ''))
    const store = new Store(root)
    try {
      const rec = await runExperiment(root, store, { suite: 'toy', a: { label: 'A', ref: 'HEAD', variant: null }, b: { label: 'B', ref: null, variant: null }, reps: 1, kills: false })
      expect(rec.verdict).toBe('quality-lost')
      const r = rec.axes.find((a) => a.axis === 'R')!
      expect(r).toMatchObject({ measured: true, ok: false })
      expect(r.items).toEqual([`${rounding.slice(0, 7)} Fix rounding bug in totals: caught in A by tests/text.tests › rounds; missed in B`])
      expect(r.summary).toBe('A catches 2 of 2 replay case(s); B keeps 1')
      expect(rec.reason).toContain('R (replay): ' + r.items[0])
    } finally {
      store.close()
    }
  })

  it('keeps R when both arms catch every case, and reports the order on the replay cases', async () => {
    const { root, rounding } = fixedToy()
    await bbyu(root, 'replay', 'add', rounding)
    const store = new Store(root)
    try {
      const rec = await runExperiment(root, store, { suite: 'toy', a: { label: 'A', ref: 'HEAD', variant: null }, b: { label: 'B', ref: null, variant: 'slow' }, reps: 1, kills: false })
      const r = rec.axes.find((a) => a.axis === 'R')!
      expect(r).toMatchObject({ measured: true, ok: true, summary: 'A catches 1 of 1 replay case(s); B keeps 1' })
      const order = r.data!.order as { A: { apfd: number; medianTtff: number }; B: { apfd: number; medianTtff: number } }
      expect(order.A.apfd).toBe(order.B.apfd)
      expect(order.B.medianTtff).toBeGreaterThan(order.A.medianTtff)
      // K was not measured, so the verdict cannot be "same quality".
      expect(rec.verdict).toBe('inconclusive')
      const { formatExperiment } = await import('../src/engine/ab.js')
      expect(formatExperiment(rec)).toMatch(/order on the replay cases: A APFD [\d.]+, median time to first failure [\d.]+ s over 1 caught case\(s\) · B APFD/)
    } finally {
      store.close()
    }
  })

  it('leaves R unmeasured when a case A catches does not apply to B', async () => {
    const { root, limit } = fixedToy()
    await bbyu(root, 'replay', 'add', limit)
    const store = new Store(root)
    try {
      writeFileSync(path.join(root, 'src/limit.txt'), '4\n')
      writeFileSync(path.join(root, 'tests/math.tests'), readFileSync(path.join(root, 'tests/math.tests'), 'utf8').replace('check:src/limit.txt=3', 'check:src/limit.txt=4'))
      const rec = await runExperiment(root, store, {
        suite: 'toy',
        a: { label: 'A', ref: 'HEAD', variant: null },
        b: { label: 'B', ref: null, variant: null },
        reps: 1,
        kills: false,
        allowCodeDiff: true,
      })
      const r = rec.axes.find((a) => a.axis === 'R')!
      expect(r.measured).toBe(false)
      expect(r.summary).toContain(`not measured: 1 case(s) A catches do not apply to B (${limit.slice(0, 7)} Limit regression: allow three)`)
    } finally {
      store.close()
    }
  })
})

describe('APFD and time to first failure', () => {
  it('match the hand-computed values for a known order', () => {
    // Five tests in order 1..5; fault a is caught by test 3, b by tests 1 and 5, c by tests 4 and 2.
    // First catchers are at positions 3, 1 and 2: APFD = 1 - 6/(5·3) + 1/(2·5) = 0.7.
    expect(apfd([1, 2, 3, 4, 5], [[3], [1, 5], [4, 2]])).toBeCloseTo(0.7, 10)
    // A worst-case order for one fault caught only by the last of four tests: 1 - 4/4 + 1/8.
    expect(apfd([1, 2, 3, 4], [[4]])).toBeCloseTo(0.125, 10)
    // A fault no test in the order catches is left out; no caught fault gives null.
    expect(apfd([1, 2], [[2], [9]])).toBeCloseTo(1 - 2 / 2 + 1 / 4, 10)
    expect(apfd([1, 2], [[9]])).toBeNull()
    expect(apfd([], [[1]])).toBeNull()

    const order = [
      { id: 1, seconds: 0.5 },
      { id: 2, seconds: 2 },
      { id: 3, seconds: 1 },
    ]
    expect(timeToFirstFailure(order, [3, 2])).toBe(2.5)
    expect(timeToFirstFailure(order, [1])).toBe(0.5)
    expect(timeToFirstFailure(order, [7])).toBeNull()
    expect(orderScore({ order }, [[3], [1]])).toEqual({ cases: 2, apfd: 1 - 4 / 6 + 1 / 6, medianTtff: 2 })
  })
})
