import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'

const CLEAN = 'extends GdUnitTestSuite\n\n\nfunc test_score_adds_up() -> void:\n\tassert_int(Score.total([1, 2])).is_equal(3)\n'
const sleepy = (cases: number) =>
  'extends GdUnitTestSuite\n' +
  Array.from({ length: cases }, (_, i) => `\n\nfunc test_door_${i}() -> void:\n\tawait get_tree().create_timer(0.5).timeout\n\tassert_bool(Door.is_open()).is_true()\n`).join('')

function project(): string {
  const root = tempDir()
  mkdirSync(path.join(root, 'tests/unit'), { recursive: true })
  writeFileSync(path.join(root, 'tests/unit/clean_test.gd'), CLEAN)
  return root
}

async function newFindings(root: string): Promise<Array<{ id: string; rule: string; value: number }>> {
  const r = await bbyu(root, 'findings', '--new', '--json')
  expect(r.code).toBe(0)
  return JSON.parse(r.stdout)
}

describe('findings, baseline, ack and check', () => {
  it('shows a new finding after the baseline, hides it on ack, and shows it again once it gets worse', async () => {
    const root = project()
    expect((await bbyu(root, 'baseline')).code).toBe(0)
    expect(await newFindings(root)).toEqual([])

    writeFileSync(path.join(root, 'tests/unit/door_test.gd'), sleepy(1))
    const added = await newFindings(root)
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ rule: 'sleep', value: 1 })

    const acked = await bbyu(root, 'ack', added[0]!.id, 'the door animation is real time')
    expect(acked.code).toBe(0)
    expect(await newFindings(root)).toEqual([])

    writeFileSync(path.join(root, 'tests/unit/door_test.gd'), sleepy(2))
    const worse = await newFindings(root)
    expect(worse).toHaveLength(1)
    expect(worse[0]).toMatchObject({ id: added[0]!.id, rule: 'sleep', value: 2 })
  })

  it('check --new exits 0 on a clean tree and 1 after a new high finding', async () => {
    const root = project()
    const clean = await bbyu(root, 'check', '--new')
    expect(clean).toMatchObject({ code: 0, stdout: 'bbyu check: ok (no new high or medium findings)\n' })

    writeFileSync(path.join(root, 'tests/unit/door_test.gd'), sleepy(1))
    const failing = await bbyu(root, 'check', '--new')
    expect(failing.code).toBe(1)
    expect(failing.stdout).toContain('1 new high or medium finding')
  })

  it('explain names the rule and why; ack of an unknown id is an error', async () => {
    const root = project()
    writeFileSync(path.join(root, 'tests/unit/door_test.gd'), sleepy(1))
    const [f] = await newFindings(root)
    const explained = await bbyu(root, 'explain', f!.id)
    expect(explained.code).toBe(0)
    expect(explained.stdout).toContain('sleep (determinism) tests/unit/door_test.gd')
    expect((await bbyu(root, 'ack', 'bbyu-00000', 'no such finding')).code).toBe(1)
    expect((await bbyu(root, 'ack', f!.id)).code).toBe(2)
  })
})
