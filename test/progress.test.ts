import { describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { main } from '../src/cli/main.js'
import { span, timeLeft } from '../src/core/progress.js'
import { interrupted, onInterrupt } from '../src/runners/interrupt.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

const XML = '<testsuite name="s"><testcase file="a_test" name="ok" time="0.1"/></testsuite>'

function project(run: string, more = ''): string {
  const root = tempDir('bbyu-progress-')
  writeFileSync(path.join(root, 'in.xml'), XML)
  writeFileSync(path.join(root, 'bbyu.config.yaml'), `load: { sample_ms: 0 }\nsuites:\n  s: { runner: command, run: ${JSON.stringify(run)}, report: "{report_dir}/r.xml"${more} }\n`)
  return root
}

/** Run the CLI as a person at a terminal, or as a log, would see it: each write, in order. */
async function watch(cwd: string, terminal: boolean, ...argv: string[]) {
  const writes: ['out' | 'err', string][] = []
  const code = await main(argv, { cwd, io: { out: (s) => writes.push(['out', s]), err: (s) => writes.push(['err', s]) }, watched: { terminal } })
  const text = (w: 'out' | 'err') => writes.filter(([x]) => x === w).map(([, s]) => s).join('')
  return { code, out: text('out'), err: text('err'), writes }
}

describe('suite run', () => {
  it("shows the tests' output on stdout while they run, and keeps the log", async () => {
    const root = project('echo first; sleep 0.6; echo né; cp in.xml {report_dir}/r.xml')
    const r = await watch(root, false, 'suite', 'run', 's')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^first\nné\nrun #1 s rep 1\/1: passed, 1 results/)
    // As it comes: the first line is not held back for the second.
    expect(r.writes.filter(([w]) => w === 'out')[0]![1]).toBe('first\n')
    expect(r.err).toMatch(/^bbyu \d\d:\d\d:\d\d s: repetition 1 of 1\nbbyu \S+ s: passed in 0\.\d s, 1 result\n$/)
    const log = spawnSync('sh', ['-c', 'cat .bbyu/reports/s/*/output.log'], { cwd: root, encoding: 'utf8' }).stdout
    expect(log).toBe('first\nné\n')
  })

  it('shows only its result with --quiet', async () => {
    const r = await watch(project('echo first; cp in.xml {report_dir}/r.xml'), true, 'suite', 'run', 's', '--quiet')
    expect(r.out).toMatch(/^run #1 s rep 1\/1: passed/)
    expect(r.err).toBe('')
  })
})

describe('a command of many runs', () => {
  const ab = ['ab', '--suite', 'toy', '--a', 'HEAD', '--b', 'WORKTREE', '--reps', '1', '--speed-only']

  it('says which run it is on, on stderr, with the report alone on stdout', async () => {
    const root = toyProject()
    const file = path.join(root, 'bbyu.config.yaml')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^ab:.*\n/m, '') + '\nab: { max_load: 1000 }\n')
    const r = await watch(root, false, ...ab, '--json')
    expect(r.err).not.toMatch(/error/)
    expect(() => JSON.parse(r.out)).not.toThrow()
    expect(r.err).toMatch(/run 1 of 4, arm A, cold \(not counted\)/)
    expect(r.err).toMatch(/run 4 of 4, arm [AB], repetition 1; about [\d.]+ s left/)
    expect(r.err).toMatch(/toy: passed in [\d.]+ s, 5 results/)
    expect(r.err.split('\n').filter(Boolean).every((l) => /^bbyu \d\d:\d\d:\d\d /.test(l))).toBe(true)
  })
})

it('tells the MCP server and library callers nothing', async () => {
  let err = ''
  await main(['suite', 'run', 's'], { cwd: project('echo first; cp in.xml {report_dir}/r.xml'), io: { out: () => {}, err: (s) => (err += s) } })
  expect(err).toBe('')
})

it('says a time as a person would', () => {
  expect([0.2, 48, 89, 720, 6000].map(span)).toEqual(['0.2 s', '48 s', '89 s', '12 min', '1 h 40 min'])
  expect(timeLeft([], 5)).toBe('')
  expect(timeLeft([100, 140], 6)).toBe('; about 12 min left')
})

describe('an interrupt', () => {
  it('does what is asked for, then raises the signal; what is over is left alone', async () => {
    const seen: string[] = []
    const off = onInterrupt(() => void seen.push('over'))
    onInterrupt(async () => void seen.push('a'))
    onInterrupt(() => Promise.reject(new Error('one failing does not stop the rest')))
    off()
    await interrupted('SIGINT', (s) => seen.push(s))
    expect(seen).toEqual(['a', 'SIGINT'])
  })

  it('stops the tests and runs the stop command when bbyu is stopped', async () => {
    const root = project('echo $$ > pid; echo up; exec sleep 60', ', stop: "touch stopped"')
    const bin = path.join(import.meta.dirname, '../bin/bbyu.js')
    const child = spawn(process.execPath, [bin, 'suite', 'run', 's'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise<void>((r) => child.stdout.once('data', () => r()))
    const pid = Number(readFileSync(path.join(root, 'pid'), 'utf8'))
    const ended = new Promise((r) => child.once('exit', (_c, s) => r(s)))
    child.kill('SIGINT')
    expect(await ended).toBe('SIGINT')
    expect(() => process.kill(pid, 0)).toThrow()
    expect(existsSync(path.join(root, 'stopped'))).toBe(true)
  })
})
