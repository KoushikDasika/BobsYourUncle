import { describe, expect, it } from 'vitest'
import { appendFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'
import { findingId } from '../src/core/findings.js'
import { Store } from '../src/store/db.js'

/** The toy with one test that fails only in a far-west zone; every perturbation wrapper is a no-op. */
function toy(inference: 'on' | 'off'): string {
  const root = toyProject()
  const dir = path.join(root, 'tests')
  for (const f of readdirSync(dir)) rmSync(path.join(dir, f))
  writeFileSync(path.join(dir, 'due.tests'), 'due 5 tz-west\n')
  const wrappers = ['one-core', 'cpu-quota', 'stress', 'clock', 'hermetic', 'memory-cap', 'gpu-busy'].map((p) => `    ${p}: "{cmd}"\n`).join('')
  appendFileSync(path.join(root, 'bbyu.config.yaml'), `inference: ${inference}\nflake:\n  reps: 2\n  wrappers:\n${wrappers}probe: { seeds: 2 }\n`)
  return root
}

/** Runs in the far-west zone and out of it: the same code passes and fails, so the record has a flaky test with no class. */
async function flakyInHistory(root: string): Promise<void> {
  const saved = process.env.TZ
  try {
    for (const tz of ['UTC', 'Etc/GMT+12', 'UTC', 'Etc/GMT+12']) {
      process.env.TZ = tz
      expect((await bbyu(root, 'run', 'toy')).code).toBeLessThanOrEqual(1)
    }
  } finally {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  }
  expect((await bbyu(root, 'flakes')).code).toBe(0)
}

const ID = findingId('flaky', 'toy:tests/due.tests › due')
const nominate = (root: string, cls: string) => bbyu(root, 'flake', 'nominate', ID, '--class', cls, '--model', 'test-model', '--critique', 'the message names a due date a day early')

function state(root: string) {
  const s = new Store(root)
  try {
    return {
      nominations: s.db.prepare('SELECT rule, subject, model, status FROM nominations ORDER BY id').all(),
      inferential: s.db.prepare("SELECT status, confirmed FROM findings WHERE rule = 'flake-class'").all(),
      flaky: (s.db.prepare("SELECT message FROM findings WHERE id = ?").get(ID) as { message: string }).message,
    }
  } finally {
    s.close()
  }
}

describe('bbyu flake nominate', () => {
  it('needs inference on, a class bbyu can reproduce and an open flaky finding', async () => {
    const root = toy('off')
    await flakyInHistory(root)
    const off = await nominate(root, 'time')
    expect(off.code).toBe(1)
    expect(off.stderr).toContain('inference is off')
    const config = path.join(root, 'bbyu.config.yaml')
    writeFileSync(config, readFileSync(config, 'utf8').replace('inference: off', 'inference: on'))
    const bad = await nominate(root, 'float')
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain('no class float: nominate one bbyu can reproduce (self-pollution, order, async-wait, concurrency, time, random, external, memory-pressure, gpu-contention, oversubscribed)')
    expect((await bbyu(root, 'flake', 'nominate', 'bbyu-00000', '--class', 'time', '--model', 'm')).stderr).toContain('no open flaky finding bbyu-00000')
    expect((await bbyu(root, 'flake', 'nominate', ID, '--class', 'time')).code).toBe(2)
  })

  it('keeps a nominated class hidden until its perturbations reproduce the failure', async () => {
    const root = toy('on')
    await flakyInHistory(root)
    expect(state(root).flaky).toMatch(/^flipped in 2 of 4 runs/)

    // A wrong class: its perturbations (seeds) do not make it fail, so the nomination stays hidden.
    const wrong = await nominate(root, 'random')
    expect(wrong.code).toBe(1)
    expect(wrong.stdout).toContain('tests/due.tests › due: random nominated by test-model')
    expect(wrong.stdout).toContain('not reproduced (')
    expect(state(root)).toMatchObject({ nominations: [{ rule: 'flake-class', subject: 'tests/due.tests › due', model: 'test-model', status: 'nominated' }], inferential: [{ status: 'open', confirmed: 0 }] })
    expect(state(root).flaky).not.toContain('random')
    expect((await bbyu(root, 'findings')).stdout).not.toContain('flake-class')
    expect((await bbyu(root, 'prime')).stdout).not.toMatch(/toy: random \d/)

    // The right class: the zone perturbation reproduces it, so the class is shown and the nomination confirmed.
    const right = await nominate(root, 'time')
    expect(right.stderr).toBe('')
    expect(right.code).toBe(0)
    expect(right.stdout).toMatch(/reproduced: fails 2\/2 under .*Etc\/GMT\+12.*, against 0\/2 in the baseline; the class is shown/)
    expect(right.stdout).toContain(`repro: bbyu flake repro ${ID}`)
    const after = state(root)
    expect(after.nominations).toMatchObject([{ status: 'nominated' }, { status: 'confirmed' }])
    expect(after.flaky).toMatch(/^time: fails 2\/2 under .*; class nominated by test-model, reproduced$/)
    expect((await bbyu(root, 'prime')).stdout).toContain('  toy: time 1: ')
    expect((await bbyu(root, 'flake', 'repro', ID, '--reps', '1')).code).toBe(0)

    // Once a class is named, a further nomination is refused.
    expect((await nominate(root, 'order')).stderr).toContain('a hunt already classed tests/due.tests › due as time')
  })
})
