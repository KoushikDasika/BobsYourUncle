import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'
import { Store } from '../src/store/db.js'
import { formatExperiment, interleave, parseArm, runExperiment, type ExperimentRecord, type RepRunner } from '../src/engine/ab.js'
import { prng } from '../src/core/stats.js'
import { flakesAxis, outcomesAxis, type Axis, type Outcomes } from '../src/engine/axes.js'

async function abJson(root: string, ...args: string[]): Promise<{ code: number; record: ExperimentRecord; text: string }> {
  const r = await bbyu(root, 'ab', '--suite', 'toy', '--json', ...args)
  if (!r.stdout.startsWith('{')) throw new Error(`bbyu ab failed (${r.code}): ${r.stderr}`)
  return { code: r.code, record: JSON.parse(r.stdout), text: r.stdout }
}

const edit = (root: string, file: string, from: string, to: string) => {
  const p = path.join(root, file)
  writeFileSync(p, readFileSync(p, 'utf8').replace(from, to))
}

describe('bbyu ab on the toy project', () => {
  it('reports a variant slower by a fixed amount with an interval that excludes 1 (--speed-only)', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD@slow', '--b', 'HEAD', '--speed-only')
    expect(r.code).toBe(3)
    expect(r.stdout).toMatch(/speed-up A\/B [\d.]+× \[95% CI ([\d.]+)–([\d.]+)/)
    const [, low] = /CI ([\d.]+)–/.exec(r.stdout)!
    expect(Number(low)).toBeGreaterThan(1)
    expect(r.stdout).toContain('B is faster')
    expect(r.stdout).toContain('quality: not assessed (--speed-only)')
    expect(r.stdout.toLowerCase()).not.toContain('same quality')
    expect(r.stdout.toLowerCase()).not.toContain('same-quality')
  })

  it('never calls two identical arms faster', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'ab', '--suite', 'toy')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('K kills: ok, A kills 1 of 2 mutants; B keeps 1')
    expect(r.stdout).toMatch(/verdict: same-quality-not-faster/)
    const { record } = await abJson(root, '--a', 'HEAD', '--b', 'HEAD')
    expect(['inconclusive', 'same-quality-not-faster']).toContain(record.verdict)
    expect(record.speed.faster).toBe(false)
  })

  it('says K was not measured when the suite has no mutants', async () => {
    const root = toyProject()
    edit(root, 'bbyu.config.yaml', '    mutants: mutants.json\n', '')
    execFileSync('git', ['commit', '-qam', 'no mutants'], { cwd: root })
    const r = await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD@slow', '--b', 'HEAD')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('K kills: NOT MEASURED')
    expect(r.stdout).toContain('verdict: inconclusive: K not measured')
    const gaps = JSON.parse((await bbyu(root, 'gaps', '--json')).stdout) as { fingerprint: string; stack: string }[]
    expect(gaps.map((g) => [g.fingerprint, g.stack])).toEqual([['axis-not-measured:K:no-mutants', 'command']])
  })

  it('says K was not measured, and why, when the mutant list cannot be read', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'mutants.json'), '{ not json')
    execFileSync('git', ['commit', '-qam', 'broken mutants'], { cwd: root })
    const r = await bbyu(root, 'ab', '--suite', 'toy', '--a', 'HEAD@slow', '--b', 'HEAD')
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(/K kills: NOT MEASURED.*mutants\.json/)
    const gaps = JSON.parse((await bbyu(root, 'gaps', '--json')).stdout) as { fingerprint: string }[]
    expect(gaps.map((g) => g.fingerprint)).toEqual(['axis-not-measured:K:mutate-error'])
  })

  it('returns same-quality-faster for an arm B that is only faster', async () => {
    const root = toyProject()
    const { code, record } = await abJson(root, '--a', 'HEAD@slow', '--b', 'HEAD')
    const k = record.axes.find((a) => a.axis === 'K')!
    expect(k).toMatchObject({ measured: true, ok: true })
    expect(record.verdict).toBe('same-quality-faster')
    expect(code).toBe(0)
  })

  it('returns quality-lost naming the mutant and the arm-A test when B removes the killing assertion', async () => {
    const root = toyProject()
    edit(root, 'tests/math.tests', 'adds 20 check:src/sum.txt=4', 'adds 20')
    const { code, record } = await abJson(root)
    expect(code).toBe(1)
    expect(record.verdict).toBe('quality-lost')
    const k = record.axes.find((a) => a.axis === 'K')!
    expect(k.items).toHaveLength(1)
    expect(k.items[0]).toMatch(/^src\/sum\.txt:1 sum 4 becomes 5 \[bbyu m[0-9a-f]{11}\]: killed in A by tests\/math\.tests › adds; survives in B$/)
    expect(record.axes.find((a) => a.axis === 'O')!.ok).toBe(true)
  })

  it('judges a B that deletes the killing test by K: quality-lost, though no shared test changed', async () => {
    const root = toyProject()
    edit(root, 'tests/math.tests', 'adds 20 check:src/sum.txt=4\n', '')
    const { record } = await abJson(root)
    const o = record.axes.find((a) => a.axis === 'O')!
    // O compares the tests both arms have: a deletion alone does not fail it.
    expect(o).toMatchObject({ ok: true, data: { removed: ['tests/math.tests › adds'], added: [] } })
    expect(record.verdict).toBe('quality-lost')
    expect(record.axes.find((a) => a.axis === 'K')!.items[0]).toMatch(/killed in A by tests\/math\.tests › adds; survives in B$/)
  })

  it('keeps the kill when B only renames the killing test: removed and added on O, the same mutant killed on K', async () => {
    const root = toyProject()
    edit(root, 'tests/math.tests', 'adds 20 check:src/sum.txt=4', 'sums 20 check:src/sum.txt=4')
    const { record } = await abJson(root)
    expect(record.axes.find((a) => a.axis === 'O')!.data).toMatchObject({ removed: ['tests/math.tests › adds'], added: ['tests/math.tests › sums'], changed: [] })
    expect(record.axes.find((a) => a.axis === 'K')!).toMatchObject({ measured: true, ok: true })
    expect(record.verdict).not.toBe('quality-lost')
  })

  it('gives quality-lost and names the test when a shared test changes from pass to fail', async () => {
    const root = toyProject()
    edit(root, 'tests/math.tests', 'check:src/sum.txt=4', 'check:src/sum.txt=5')
    const { code, record } = await abJson(root)
    expect(code).toBe(1)
    expect(record.verdict).toBe('quality-lost')
    const o = record.axes.find((a) => a.axis === 'O')!
    expect(o.items).toEqual(['tests/math.tests › adds: passed → failed'])
    expect(record.reason).toContain('tests/math.tests › adds')
  })

  it('lists a test that passes in one repetition and fails in another under F', async () => {
    const root = toyProject()
    appendFileSync(path.join(root, 'tests/text.tests'), 'wobbles 10 flaky:2\n')
    const { record } = await abJson(root)
    const f = record.axes.find((a) => a.axis === 'F')!
    expect(f.data).toMatchObject({ a: [], b: ['tests/text.tests › wobbles'], new: ['tests/text.tests › wobbles'] })
    // A test the change adds is the change's own: its flake is new, whatever A's runs showed.
    expect(f.items).toHaveLength(1)
    expect(f.items[0]).toMatch(/^tests\/text\.tests › wobbles: flaky in B, not in A \(mixed outcomes; failed \d of 6 in B, not in A\)$/)
    expect(record.verdict).toBe('quality-lost')
    const o = record.axes.find((a) => a.axis === 'O')!
    expect(o.data?.added).toEqual(['tests/text.tests › wobbles'])
  })

  it('fails F when B fixes one flaky test and adds another, which the old count rule passed', async () => {
    const root = toyProject()
    appendFileSync(path.join(root, 'tests/text.tests'), 'wobbles 10 flaky:2\n')
    execFileSync('git', ['commit', '-qam', 'a flaky test'], { cwd: root })
    edit(root, 'tests/text.tests', 'wobbles 10 flaky:2\n', 'wobbles 10\n')
    appendFileSync(path.join(root, 'tests/math.tests'), 'jitters 10 flaky:2\n')
    const { record, code } = await abJson(root)
    expect(code).toBe(1)
    const f = record.axes.find((a) => a.axis === 'F')!
    const data = f.data as { a: string[]; b: string[]; new: string[]; fixed: string[] }
    expect(data.a).toEqual(['tests/text.tests › wobbles'])
    expect(data.b).toEqual(['tests/math.tests › jitters'])
    // The count rule (F_B <= F_A) would have passed: one flaky test on each side.
    expect(data.b.length).toBeLessThanOrEqual(data.a.length)
    expect(f.ok).toBe(false)
    expect(data.fixed).toEqual(['tests/text.tests › wobbles'])
    expect(f.items).toHaveLength(1)
    expect(f.items[0]).toMatch(/^tests\/math\.tests › jitters: flaky in B, not in A \(mixed outcomes; failed \d of 6 in B, not in A\)$/)
    expect(record.reason).toContain('F (flakes): tests/math.tests › jitters')
  })

  it("leaves a quarantined test's kills out of K in both arms, lists it as unreliable, and out of O", async () => {
    const root = toyProject()
    edit(root, 'bbyu.config.yaml', '    timeout: 60\n', "    timeout: 60\n    quarantine:\n      - { test: 'tests/math.tests › adds', ticket: TOY-1, until: 2099-12-31 }\n")
    execFileSync('git', ['commit', '-qam', 'quarantine adds'], { cwd: root })
    const { record } = await abJson(root)
    const k = record.axes.find((a) => a.axis === 'K')!
    expect(k.summary).toBe('A kills 0 of 2 mutants; B keeps 0; 1 unreliable test(s) not counted as killers in either arm: tests/math.tests › adds')
    expect(record.unreliable).toEqual(['tests/math.tests › adds'])
    const o = record.axes.find((a) => a.axis === 'O')!
    expect(o.data?.quarantined).toEqual(['tests/math.tests › adds'])
    expect(o.summary).toContain('1 quarantined, not compared: tests/math.tests › adds')

    // Without the quarantine the same test kills the mutant in both arms.
    const plain = await abJson(toyProject())
    expect(plain.record.axes.find((a) => a.axis === 'K')!.summary).toBe('A kills 1 of 2 mutants; B keeps 1')
    expect(plain.record.unreliable).toEqual([])
  })

  it('counts a test with an open flaky finding as unreliable on K', async () => {
    const root = toyProject()
    const s = new Store(root)
    s.db
      .prepare("INSERT INTO findings (id, rule, kind, subject, file, line, value, severity, message, fix, status, confirmed, first_seen, last_seen) VALUES ('bbyu-x', 'flaky', 'measured', 'toy:tests/math.tests › adds', 'tests/math.tests', 1, 0.5, 'medium', 'm', 'f', 'open', 1, 0, 0)")
      .run()
    s.close()
    const { record } = await abJson(root)
    expect(record.unreliable).toEqual(['tests/math.tests › adds'])
    expect(record.axes.find((a) => a.axis === 'K')!.summary).toMatch(/^A kills 0 of 2 mutants; B keeps 0; 1 unreliable/)
  })

  it('--flake-reps adds untimed runs per arm, each with its own order seed, that stay out of the speed estimate', async () => {
    const root = toyProject()
    const { record, text } = await abJson(root, '--flake-reps', '10')
    const flake = (arm: string) => record.reps.filter((r) => r.arm === arm && r.flake && !r.skipped)
    expect(flake('A')).toHaveLength(10)
    expect(flake('B')).toHaveLength(10)
    expect(new Set(flake('A').map((r) => r.orderSeed)).size).toBe(10)
    expect(record.protocol.flakeReps).toBe(10)
    expect(record.speed.A.walls).toHaveLength(5)
    expect(record.speed.B.walls).toHaveLength(5)
    expect(record.speed.estimate!.pairs).toBe(5)
    const f = record.axes.find((a) => a.axis === 'F')!
    expect((f.data as { reps: number }).reps).toBe(16)
    expect(JSON.parse(text).reps.filter((r: { flake?: boolean }) => r.flake)).toHaveLength(20)
    const s = new Store(root)
    const rows = s.db.prepare("SELECT reason FROM experiment_reps WHERE experiment_id=? AND reason LIKE 'flake repetition%'").all(record.id) as { reason: string }[]
    s.close()
    expect(rows).toHaveLength(20)
    expect(rows[0]!.reason).toMatch(/^flake repetition, untimed, order seed \d+$/)
  })

  it('refuses arms whose non-test files differ unless --allow-code-diff', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'src/sum.txt'), '4\n\n')
    const r = await bbyu(root, 'ab', '--suite', 'toy')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('differ in non-test files')
    expect(r.stderr).toContain('src/sum.txt')
    const ok = await abJson(root, '--allow-code-diff', '--reps', '2')
    expect(ok.record.protocol.codeChanges).toEqual(['src/sum.txt'])
  })

  it('stores the experiment, every repetition, and removes its worktrees', async () => {
    const root = toyProject()
    const { record } = await abJson(root, '--reps', '2')
    expect(record.reps.map((r) => `${r.arm}${r.rep}${r.cold ? 'c' : ''}`)).toEqual(['A0c', 'B0c', 'A1', 'B1', 'B2', 'A2'])
    const s = new Store(root)
    const exp = s.db.prepare('SELECT * FROM experiments WHERE id=?').get(record.id) as { verdict: string; record: string }
    expect(exp.verdict).toBe(record.verdict)
    expect(JSON.parse(exp.record)).toEqual(record)
    expect(s.db.prepare('SELECT COUNT(*) n FROM experiment_reps WHERE experiment_id=?').get(record.id)).toEqual({ n: 6 })
    expect(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE experiment_id=?').get(record.id)).toEqual({ n: 6 })
    s.close()
    const wt = path.join(root, '.bbyu', 'worktrees')
    expect(existsSync(wt) ? readdirSync(wt) : []).toEqual([])
    expect(record.speed.A.cold).toBeGreaterThan(0)
    expect(record.speed.A.walls).toHaveLength(2)
  })

  it('uses the merge-base with the default branch for A', async () => {
    const root = toyProject()
    const { record } = await abJson(root, '--reps', '1')
    expect(record.arms.A.ref).toMatch(/^[0-9a-f]{40}$/)
    expect(record.arms.A.commit).toBe(record.arms.B.commit)
    expect(record.arms.B.spec).toMatch(/^working tree/)
  })
})

/** A fake runner: walls drawn from a seeded distribution per arm; every test passes. */
function fakeRunner(meanA: number, meanB: number, seed: number): RepRunner {
  const rand = prng(seed)
  return async (arm) => {
    const mean = arm.spec.label === 'A' ? meanA : meanB
    const wall = mean * (1 + (rand() - 0.5) * 0.1)
    return { runId: null, status: 'passed', wallSeconds: wall, cpuSeconds: null, testSeconds: wall * 0.8, outcomes: new Map([['t.tests › x', 'passed' as const]]) }
  }
}

const passingK: Axis = { id: 'K', evaluate: () => ({ axis: 'K', name: 'kills', required: true, measured: true, ok: true, summary: '3 of 3 kept', items: [] }) }

describe('runExperiment with an injected runner', () => {
  it('gives two identical arms an interval that includes 1, and never same-quality-faster', async () => {
    const root = toyProject()
    const s = new Store(root)
    const r = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 7, runRep: fakeRunner(1, 1, 5), axes: [passingK] })
    s.close()
    expect(r.speed.estimate!.low).toBeLessThan(1)
    expect(r.speed.estimate!.high).toBeGreaterThan(1)
    expect(r.verdict).toBe('same-quality-not-faster')
    expect(r.exitCode).toBe(1)
  })

  it('gives same-quality-faster, exit 0, only when every required axis holds and B is faster', async () => {
    const root = toyProject()
    const s = new Store(root)
    const fast = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, runRep: fakeRunner(2, 1, 1), axes: [passingK] })
    expect(fast.verdict).toBe('same-quality-faster')
    expect(fast.exitCode).toBe(0)
    const noK = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, runRep: fakeRunner(2, 1, 1), kills: false })
    expect(noK.verdict).toBe('inconclusive')
    expect(noK.reason).toBe('K not measured')
    s.db.prepare("INSERT INTO replay_cases(suite, fix_commit, created_at) VALUES('toy', 'abc', 1)").run()
    const noR = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, runRep: fakeRunner(2, 1, 1), axes: [passingK] })
    expect(noR.verdict).toBe('inconclusive')
    expect(noR.reason).toBe('R not measured')
    s.close()
  })

  it('produces identical bootstrap output for the same seed', async () => {
    const root = toyProject()
    const s = new Store(root)
    const run = () => runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, seed: 11, runRep: fakeRunner(1.5, 1, 9), kills: false })
    const x = await run()
    const y = await run()
    s.close()
    expect(y.speed).toEqual(x.speed)
  })

  it('skips repetitions that start above ab.max_load and retries them', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('max_load: 1000', 'max_load: 4, max_retries: 3'))
    const loads = [9, 9, 1, 1, 1, 1, 1, 1]
    const slept: number[] = []
    const s = new Store(root)
    const r = await runExperiment(root, s, {
      suite: 'toy',
      a: parseArm('A', 'HEAD'),
      b: parseArm('B', 'HEAD'),
      reps: 2,
      runRep: fakeRunner(1, 1, 1),
      kills: false,
      load: () => loads.shift() ?? 1,
      sleep: async (ms) => void slept.push(ms),
    })
    expect(r.protocol.skipped).toBe(2)
    expect(r.reps.filter((x) => x.skipped).map((x) => x.reason)).toEqual(['load 9.00 above ab.max_load 4', 'load 9.00 above ab.max_load 4'])
    expect(slept).toHaveLength(2)
    expect(r.reps.filter((x) => !x.skipped)).toHaveLength(6)

    const always = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 2, runRep: fakeRunner(2, 1, 1), axes: [passingK], load: () => 9, sleep: async () => {} })
    s.close()
    expect(always.verdict).toBe('inconclusive')
    expect(always.reason).toContain('gave up after ab.max_retries 3')
  })

  it('skips repetitions that start above ab.max_gpu_util, and reads no GPU when it is off', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('max_load: 1000', 'max_load: 1000, max_gpu_util: 50'))
    const gpus = [95, 20]
    const s = new Store(root)
    const r = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 1, runRep: fakeRunner(1, 1, 1), kills: false, gpu: () => gpus.shift() ?? 10, sleep: async () => {} })
    expect(r.reps.filter((x) => x.skipped).map((x) => x.reason)).toEqual(['GPU 95% above ab.max_gpu_util 50%'])
    expect(r.reps.filter((x) => !x.skipped).map((x) => x.gpu)).toEqual([20, 10, 10, 10])
    expect(formatExperiment(r)).toContain('1 repetition(s) skipped above ab.max_load 1000 or ab.max_gpu_util 50%')
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace(', max_gpu_util: 50', ''))
    let read = 0
    const off = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 1, runRep: fakeRunner(1, 1, 1), kills: false, gpu: () => (read++, 99) })
    s.close()
    expect(read).toBe(0)
    expect(off.reps.every((x) => !x.skipped && x.gpu === undefined)).toBe(true)
  })

  it('records each repetition\'s foreign load and marks a speed result noisy when the arms differ by more than load.arm_gap', async () => {
    const root = toyProject()
    const s = new Store(root)
    const base = fakeRunner(2, 1, 1)
    const withForeign = (a: number, b: number): RepRunner => async (arm, info) => ({ ...(await base(arm, info)), foreign: { cpu: arm.spec.label === 'A' ? a : b, gpu: null } })
    const noisy = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, runRep: withForeign(0.6, 0.1), axes: [passingK] })
    expect(noisy.speed.foreign).toEqual({ A: { cpu: 0.6, gpu: null }, B: { cpu: 0.1, gpu: null } })
    expect(noisy.speed.noisy).toBe('the arms ran under different foreign CPU load (A 60%, B 10%; more than load.arm_gap 20% apart), so the speed result is noisy')
    expect(noisy.verdict).toBe('inconclusive')
    expect(noisy.reps.find((x) => !x.skipped)!.foreign).toEqual({ cpu: 0.6, gpu: null })
    expect(formatExperiment(noisy)).toContain('  foreign load (mean over warm reps): CPU A 60% · B 10%; GPU A not measured · B not measured: NOISY')
    const close = await runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 5, runRep: withForeign(0.3, 0.2), axes: [passingK] })
    s.close()
    expect(close.speed.noisy).toBeUndefined()
    expect(close.verdict).toBe('same-quality-faster')
  })

  it('is inconclusive on speed with fewer than five pairs, however clear the difference looks', async () => {
    const root = toyProject()
    const s = new Store(root)
    const run = (speedOnly: boolean) => runExperiment(root, s, { suite: 'toy', a: parseArm('A', 'HEAD'), b: parseArm('B', 'HEAD'), reps: 3, flakeReps: 2, runRep: fakeRunner(2, 1, 1), axes: [passingK], speedOnly })
    const r = await run(false)
    expect(r.speed).toMatchObject({ pairs: 3, faster: false })
    expect(r.speed.estimate!.low).toBeGreaterThan(1.5)
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('speed not established: 3 paired repetitions, and a 95% interval needs 5 (--reps 5)')
    expect(formatExperiment(r)).toContain('too few pairs to say (3 of the 5 a 95% interval needs)')
    expect(await run(true)).toMatchObject({ verdict: 'speed-only', reason: 'speed not established: 3 paired repetitions, and a 95% interval needs 5 (--reps 5); quality was not assessed' })
    s.close()
  })

  it('is inconclusive when a repetition produced no usable report', async () => {
    const root = toyProject()
    const s = new Store(root)
    let n = 0
    const base = fakeRunner(2, 1, 1)
    const r = await runExperiment(root, s, {
      suite: 'toy',
      a: parseArm('A', 'HEAD'),
      b: parseArm('B', 'HEAD'),
      reps: 3,
      axes: [passingK],
      runRep: async (arm, info) => (++n === 4 ? { runId: null, status: 'timeout', wallSeconds: 9, cpuSeconds: null, testSeconds: 0, outcomes: new Map() } : base(arm, info)),
    })
    s.close()
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toContain('no usable report')
  })
})

describe('arms and schedule', () => {
  it('parses ref@variant, a bare variant and a bare ref', () => {
    expect(parseArm('A', 'main@slow')).toEqual({ label: 'A', ref: 'main', variant: 'slow' })
    expect(parseArm('B', '@slow')).toEqual({ label: 'B', ref: null, variant: 'slow' })
    expect(parseArm('B', 'HEAD~1')).toEqual({ label: 'B', ref: 'HEAD~1', variant: null })
  })

  it('interleaves A B B A', () => {
    expect(interleave(4).map((x) => x.arm).join('')).toBe('ABBAABBA')
  })
})

describe('the F axis', () => {
  const reps = (n: number, flaky: string[] = []): Outcomes[] =>
    Array.from({ length: n }, (_, i) => new Map([['t › stable', 'passed' as const], ...flaky.map((k) => [k, i % 2 ? 'failed' : 'passed'] as [string, 'passed' | 'failed'])]))

  it('prints the detection floor for the repetitions run: 0.451 for five', () => {
    const r = flakesAxis.evaluate({ suite: 's', a: { reps: reps(5) }, b: { reps: reps(5) } })
    expect(r.ok).toBe(true)
    expect(r.summary).toBe('A 0 flaky, B 0 flaky; 0 new in B, 0 fixed; over 5 repetitions per arm a flip rate above 45.1% (floor 0.451) would have shown')
    expect(r.data?.floor).toBeCloseTo(0.451, 3)
  })

  it('counts a pass on a retry and the flake record for the arm, and names why', () => {
    const r = flakesAxis.evaluate({
      suite: 's',
      a: { reps: reps(5), recorded: new Set(['t › old']) },
      b: { reps: reps(5), retried: new Set(['t › retried']), recorded: new Set(['t › old', 't › recorded']) },
    })
    expect(r).toMatchObject({ measured: true, ok: false })
    expect(r.items).toEqual(['t › recorded: flaky in B, not in A (in the flake record for this tree; failed 0 of 0 in B, not in A)', 't › retried: flaky in B, not in A (passed on a retry; failed 0 of 0 in B, not in A)'])
  })

  /** A test both arms run, failing in the first `fails` repetitions. */
  const shared = (n: number, fails: number): Outcomes[] => Array.from({ length: n }, (_, i) => new Map([['t › shared', i < fails ? ('failed' as const) : ('passed' as const)]]))

  it('does not blame B for a test both arms run that failed once in B: undecided, never a pass', () => {
    const r = flakesAxis.evaluate({ suite: 's', a: { reps: shared(6, 0) }, b: { reps: shared(6, 1) } })
    expect(r).toMatchObject({ measured: false, ok: false, code: 'flake-unproven' })
    expect(r.summary).toBe('1 test seen flaky in B only, not shown to be new: t › shared: flaky in B, not in A (mixed outcomes; failed 1 of 6 in B, 0 of 6 in A). More repetitions would tell (--flake-reps)')
  })

  it('blames B when it fails the test significantly more often than A', () => {
    const r = flakesAxis.evaluate({ suite: 's', a: { reps: shared(6, 0) }, b: { reps: shared(6, 5) } })
    expect(r).toMatchObject({ measured: true, ok: false })
    expect(r.items).toEqual(['t › shared: flaky in B, not in A (mixed outcomes; failed 5 of 6 in B, 0 of 6 in A)'])
  })

  it('is not measured from fewer than five repetitions an arm, and says what they could have shown', () => {
    const r = flakesAxis.evaluate({ suite: 's', a: { reps: reps(2) }, b: { reps: reps(2) } })
    expect(r).toMatchObject({ measured: false, ok: false, code: 'too-few-repetitions' })
    expect(r.summary).toBe('2 repetitions per arm would only show a flip rate above 77.6%; F needs 5 (--reps or --flake-reps)')
  })

  it('passes when B only drops flaky tests', () => {
    const r = flakesAxis.evaluate({ suite: 's', a: { reps: reps(5, ['t › x', 't › y']) }, b: { reps: reps(5, ['t › x']) } })
    expect(r.ok).toBe(true)
    expect(r.data?.fixed).toEqual(['t › y'])
  })

  it('O leaves out quarantined tests and lists them', () => {
    const a = [new Map([['t › q', 'passed' as const], ['t › s', 'passed' as const]])]
    const b = [new Map([['t › q', 'failed' as const], ['t › s', 'passed' as const]])]
    expect(outcomesAxis.evaluate({ suite: 's', a: { reps: a }, b: { reps: b } }).ok).toBe(false)
    const held = outcomesAxis.evaluate({ suite: 's', a: { reps: a }, b: { reps: b, quarantined: new Set(['t › q']) } })
    expect(held.ok).toBe(true)
    expect(held.data?.quarantined).toEqual(['t › q'])
  })
})
