import { afterEach, describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { REPORT_FORMATS, RUNNER_KINDS } from '../src/core/model.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { takeGaps } from '../src/core/gaps.js'
import { triage, type TriageOptions, type TriageReport } from '../src/engine/triage.js'
import { formatTriage } from '../src/cli/triage.js'
import { NO_CONFIG } from '../src/cli/prime.js'
import { TOOLS } from '../src/mcp/server.js'
import type { RunOutcome } from '../src/runners/run.js'

const FIXTURES = path.join(import.meta.dirname, 'fixtures/triage')

function copy(name: string): string {
  const root = tempDir(`bbyu-triage-${name}-`)
  cpSync(path.join(FIXTURES, name), root, { recursive: true })
  return root
}

/** Path to a sha256 of every file under `root`, `.bbyu/` left out. */
function tree(root: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (r === '.bbyu') continue
    if (e.isDirectory()) Object.assign(out, tree(root, r))
    else out[r] = createHash('sha256').update(readFileSync(path.join(root, r))).digest('hex')
  }
  return out
}

const JUNIT = `<?xml version="1.0"?>
<testsuites><testsuite name="Shop.CartTest" tests="2" file="test/cart_test.exs">
<testcase name="test adds up the items" classname="Shop.CartTest" file="test/cart_test.exs" time="0.010"/>
<testcase name="test waits for the debounce" classname="Shop.CartTest" file="test/cart_test.exs" time="0.060"/>
</testsuite></testsuites>`

/** Stands in for the suite runner: fails the test if triage starts a run it should not. */
const refuseRun: TriageOptions['runSuite'] = async () => {
  throw new Error('triage started a test run')
}

const noTools = () => null

afterEach(() => {
  takeGaps()
})

describe('bbyu triage on a repository it has never seen', () => {
  it('lists the suites it can run, names Cargo as unsupported with its evidence, and records one unsupported-runner gap', async () => {
    const root = copy('mixed')
    writeFileSync(path.join(root, 'Cargo.toml'), '[package]\n')
    const r = await bbyu(root, 'triage', '--json')
    expect(r.code).toBe(0)
    const report = JSON.parse(r.stdout) as TriageReport
    expect(report.found.suites.map((s) => [s.name, s.runner, s.cwd, s.testFiles, s.cases])).toEqual([
      ['unit', 'exunit', '.', 1, 2],
      ['e2e-e2e', 'playwright', 'e2e', 2, 2],
      // No rules for Python: its files are counted, its cases are not.
      ['py-pytest', 'pytest', 'py', 1, null],
    ])
    expect(report.found.frameworks.filter((f) => !f.supported)).toEqual([{ name: 'cargo-test', supported: false, cwd: '.', evidence: { file: 'Cargo.toml', what: 'Cargo.toml' } }])
    const gaps = JSON.parse((await bbyu(root, 'gaps', '--json')).stdout) as { fingerprint: string }[]
    expect(gaps.filter((g) => g.fingerprint.startsWith('unsupported-runner:')).map((g) => g.fingerprint)).toEqual(['unsupported-runner:cargo-test'])
    // The python test file is a language bbyu cannot read.
    expect(gaps.map((g) => g.fingerprint)).toContain('unsupported-language:python')
  })

  it('reports the same suites as init, for every fixture', async () => {
    for (const name of ['mixed', 'godot']) {
      const a = copy(name)
      const b = copy(name)
      const triaged = (JSON.parse((await bbyu(a, 'triage', '--json')).stdout) as TriageReport).found.suites.map((s) => ({ name: s.name, runner: s.runner, cwd: s.cwd }))
      expect((await bbyu(b, 'init')).code).toBe(0)
      const config = readFileSync(path.join(b, 'bbyu.config.yaml'), 'utf8')
      const inited = [...config.matchAll(/^ {2}([\w-]+):\n {4}runner: ([\w-]+)\n {4}cwd: (\S+)$/gm)].map((m) => ({ name: m[1], runner: m[2], cwd: m[3] }))
      expect(triaged).toEqual(inited)
      expect(triaged.length).toBeGreaterThan(0)
    }
  })

  it('says the time is not measured, and how to measure it, until a report is on disk; then prints the ledger headline as measured', async () => {
    const root = copy('mixed')
    const before = await triage(root, { runSuite: refuseRun, which: noTools })
    expect(before.time.find((t) => t.suite === 'unit')).toMatchObject({ label: 'not measured', why: 'no report on disk and no run recorded', next: 'bbyu triage --run, or bbyu repo init then bbyu suite run unit' })
    expect(formatTriage(before)).toContain('[not measured] unit, e2e-e2e, py-pytest: no report on disk and no run recorded; measure with bbyu triage --run, or bbyu repo init then bbyu suite run <suite>')

    mkdirSync(path.join(root, '_build/test'), { recursive: true })
    writeFileSync(path.join(root, '_build/test/junit.xml'), JUNIT)
    const after = await triage(root, { runSuite: refuseRun, which: noTools })
    const unit = after.time.find((t) => t.suite === 'unit')!
    expect(unit).toMatchObject({ label: 'measured', source: 'report', reports: ['_build/test/junit.xml'], tests: 2 })
    expect(unit.seconds).toBeCloseTo(0.07, 6)
    expect(formatTriage(after)).toMatch(/\[measured\] unit: 2 tests, 0\.1 s \(report _build\/test\/junit\.xml\); slowest 1% hold \d+%; slowest files test\/cart_test\.exs 0\.1 s/)
    // The ladder starts from the measured suite, with its measured cost.
    expect(after.ladder.find((x) => x.command === 'bbyu suite run unit')).toMatchObject({ label: 'measured' })

    // A second triage does not read the same report again.
    await triage(root, { runSuite: refuseRun, which: noTools })
    const { Store } = await import('../src/store/db.js')
    const store = new Store(root)
    try {
      expect(store.runs('unit', 'triage')).toHaveLength(1)
      expect(store.runs('unit', 'suite')).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('reads a suite\'s newest report with its shards as one run, and says when a report cannot be read', async () => {
    const root = copy('mixed')
    mkdirSync(path.join(root, '_build/test'), { recursive: true })
    writeFileSync(path.join(root, '_build/test/shard1.xml'), JUNIT)
    writeFileSync(path.join(root, '_build/test/shard2.xml'), JUNIT.replaceAll('cart_test', 'order_test').replace('Shop.CartTest', 'Shop.OrderTest'))
    const r = await triage(root, { runSuite: refuseRun, which: noTools })
    expect(r.time.find((t) => t.suite === 'unit')).toMatchObject({ label: 'measured', tests: 4 })
    expect(r.time.find((t) => t.suite === 'unit')!.reports.sort()).toEqual(['_build/test/shard1.xml', '_build/test/shard2.xml'])

    const bad = copy('godot')
    writeFileSync(path.join(bad, 'game/shard_times.txt'), 'not a shard line\n')
    const b = await triage(bad, { runSuite: refuseRun, which: noTools })
    expect(b.time.find((t) => t.suite === 'game-gdunit')).toMatchObject({ label: 'not measured', why: expect.stringMatching(/^could not read game\/shard_times\.txt: shard-times line 1: /) })
    expect(b.gaps.map((g) => g.fingerprint)).toContain('ingest-loss:shard-times:unreadable')
  })

  it('gives the stored runs\' headline and advice in a configured repository', async () => {
    const root = copy('mixed')
    await bbyu(root, 'init')
    mkdirSync(path.join(root, 'reports'))
    writeFileSync(path.join(root, 'reports/a.xml'), JUNIT)
    expect((await bbyu(root, 'ingest', 'reports/a.xml', '--suite', 'unit', '--format', 'junit')).code).toBe(0)
    rmSync(path.join(root, 'reports'), { recursive: true })
    const r = await triage(root, { runSuite: refuseRun, which: noTools })
    expect(r.config).toBe('bbyu.config.yaml')
    expect(r.time.find((t) => t.suite === 'unit')).toMatchObject({ label: 'measured', source: 'store', tests: 2 })
    expect(r.ladder[0]!.command).toBe('bbyu suite run unit')
    for (const a of r.advice) expect(a).toMatchObject({ suite: 'unit', command: expect.any(String) })
    expect(formatTriage(r)).toContain('(runs in the store)')
  })

  it('starts no test without --run; with --run it runs each suite once, only under ab.max_load', async () => {
    const root = copy('mixed')
    await triage(root, { runSuite: refuseRun, which: noTools })
    const ran: string[] = []
    const fake: TriageOptions['runSuite'] = async (_root, _config, name, store) => {
      ran.push(name)
      const id = store.recordRun({ suite: name, startedAt: 1, finishedAt: 2, status: 'passed', purpose: 'triage' }, [{ suite: name, file: 'test/cart_test.exs', case: 'adds', project: '', status: 'passed', seconds: 1.5, attempt: 1 }])
      return { runId: id, status: 'passed', exitCode: 0, wallSeconds: 2, cpuSeconds: null, results: 1, reportDir: '', loadBefore: 0 } as RunOutcome
    }
    const busy = await triage(root, { run: true, runSuite: fake, load: () => 99, which: noTools })
    expect(ran).toEqual([])
    expect(busy.time[0]).toMatchObject({ label: 'not measured', why: 'load 99.0 is over ab.max_load 4; not run' })
    const quiet = await triage(root, { run: true, runSuite: fake, load: () => 0.5, which: noTools })
    expect(ran).toEqual(['unit', 'e2e-e2e', 'py-pytest'])
    expect(quiet.time.map((t) => [t.suite, t.label, t.source, t.tests])).toEqual([
      ['unit', 'measured', 'run', 1],
      ['e2e-e2e', 'measured', 'run', 1],
      ['py-pytest', 'measured', 'run', 1],
    ])
  })

  it('writes nothing outside .bbyu/', async () => {
    const root = copy('godot')
    mkdirSync(path.join(root, 'game/reports/report_1'), { recursive: true })
    writeFileSync(path.join(root, 'game/reports/report_1/results.xml'), '<testsuites><testsuite name="coin" tests="1"><testcase name="test_gold_is_worth_five" classname="coin_test" time="0.2"/></testsuite></testsuites>')
    const before = tree(root)
    const r = await bbyu(root, 'triage', '--selftest')
    expect(r.code).toBe(0)
    expect(tree(root)).toEqual(before)
    expect(existsSync(path.join(root, '.bbyu/bbyu.db'))).toBe(true)
  })

  it('prints five parts in order, and every line about the suite says static, measured or not measured', async () => {
    const root = copy('mixed')
    mkdirSync(path.join(root, '_build/test'), { recursive: true })
    writeFileSync(path.join(root, '_build/test/junit.xml'), JUNIT)
    writeFileSync(path.join(root, 'Cargo.toml'), '[package]\n')
    // The matrix says whether the suite's tool is installed: a mix of the test's own, so it reads the same on any machine.
    const bin = tempDir('bbyu-triage-bin-')
    writeFileSync(path.join(bin, 'mix'), '#!/bin/sh\n', { mode: 0o755 })
    const path0 = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${path0}`
    const text = await bbyu(root, 'triage').then((r) => r.stdout).finally(() => (process.env.PATH = path0))
    const heads = text.split('\n').filter((l) => /^\d\. /.test(l))
    expect(heads).toEqual(['1. What bbyu found', '2. What bbyu can do here', '3. Where the time and the risk probably are', '4. What to run next', '5. What bbyu could not do here (bbyu gap list)'])
    const parts = text.split(/\n(?=\d\. )/).slice(1)
    for (const part of parts.slice(0, 4)) {
      const lines = part.split('\n').slice(1).filter((l) => l.trim())
      expect(lines.length).toBeGreaterThan(0)
      // The matrix header names the columns; every other line is labelled.
      for (const l of lines.filter((x) => !/^\s+suite\s+run\s+ingest/.test(x))) expect(l).toMatch(/^ {2}\[(static|measured|not measured)\] /)
    }
    expect(parts[4]).toContain('unsupported-runner:cargo-test: found by bbyu triage; no runner backend')
    expect(text.split('\n').length).toBeLessThan(60)
    expect(text).toContain('[static] suite unit: exunit in ., 1 test file, 2 cases')
    expect(text).toContain('[static] frameworks bbyu needs a command for (docs/COMMANDS.md, Your own test command): cargo-test (Cargo.toml: Cargo.toml)')
    expect(text).toMatch(/\[static\] unit +yes +yes +yes +yes +partial +yes +partial/)
    expect(text).toContain('[static] mutation: K needs a muex report or a mutants list (unit)')
    expect(text).toContain('[static] started by: mix test (.github/workflows/ci.yml:9)')
    expect(text).toContain('[static]    1  test/cart_test.exs')
  })

  it('names the run tools it cannot find, and lints and runs with the ones it can', async () => {
    const root = copy('mixed')
    const r = await triage(root, { runSuite: refuseRun, which: (t) => (t === 'mix' ? '/usr/bin/mix' : null) })
    const unit = r.matrix.find((m) => m.suite === 'unit')!.cells
    const e2e = r.matrix.find((m) => m.suite === 'e2e-e2e')!.cells
    expect([unit.run, unit.lint, unit.flakes, unit.ab]).toEqual([
      { level: 'yes', why: 'exunit backend; mix found' },
      { level: 'yes', why: 'credo via lint_sources' },
      { level: 'yes', why: 'reruns the suite under perturbations' },
      { level: 'partial', why: 'inconclusive until K has mutants' },
    ])
    expect([e2e.run, e2e.lint, e2e.ab]).toEqual([
      { level: 'partial', why: 'playwright backend; npx is not on PATH here' },
      { level: 'no', why: 'no eslint or biome set up' },
      { level: 'partial', why: 'needs npx to run both arms' },
    ])
    const godot = await triage(copy('godot'), { runSuite: refuseRun, which: (t) => (t === 'godot4' ? '/opt/godot4' : null) })
    expect(godot.matrix.find((m) => m.suite === 'game-gdunit')!.cells).toMatchObject({ run: { level: 'yes' }, mutation: { level: 'yes', why: 'built-in GDScript mutator' }, ab: { level: 'yes' } })
  })

  it('counts findings by category, rule and file, and lists the parse errors', async () => {
    const root = copy('mixed')
    writeFileSync(path.join(root, 'test/broken_test.exs'), 'defmodule BrokenTest do\n  test "x" do\n')
    writeFileSync(path.join(root, 'test/a_test.exs'), readFileSync(path.join(root, 'test/cart_test.exs'), 'utf8').replace('CartTest', 'ATest'))
    const r = await triage(root, { runSuite: refuseRun, which: noTools })
    expect(r.static).toMatchObject({ label: 'static', files: 5, byRule: { sleep: 2 }, byCategory: { determinism: 2 }, topFiles: [{ file: 'test/a_test.exs', findings: 1 }, { file: 'test/cart_test.exs', findings: 1 }], parseErrors: ['test/broken_test.exs'], cut: null })
    expect(r.gaps.map((g) => g.fingerprint)).toContain('parse-error:elixir:elixir')
    const cut = await triage(root, { runSuite: refuseRun, which: noTools, maxStaticFiles: 1 })
    expect(cut.static.cut).toBe('linted the first 1 of 5 test files; bbyu lint reads them all')
    expect(cut.static.files).toBe(1)
  })

  it('adds selftest precision and recall per rule on this repository', async () => {
    const root = copy('mixed')
    const r = await triage(root, { selftest: true, runSuite: refuseRun, which: noTools })
    expect(r.selftest!.length).toBeGreaterThan(0)
    for (const s of r.selftest!) expect(Object.keys(s)).toEqual(['rule', 'precision', 'recall'])
    expect(formatTriage(r)).toContain('[measured] selftest on this repository: ')
  })

  it('carries everything in --json, valid against the schema, and writes the text to --out', async () => {
    const root = copy('mixed')
    const r = await bbyu(root, 'triage', '--json')
    expect(validate(JSON.parse(r.stdout), SCHEMA)).toEqual([])
    const out = await bbyu(root, 'triage', '--out', 'triage.txt')
    expect(out.stdout).toBe('wrote triage.txt\n')
    expect(readFileSync(path.join(root, 'triage.txt'), 'utf8')).toMatch(/^bbyu triage: .*\n\n1\. What bbyu found\n/)
    expect((await bbyu(root, 'triage', 'extra')).code).toBe(2)
  })
})

describe('the way in', () => {
  it('prime says one line naming bbyu triage in a repository with no config and no store', async () => {
    const root = copy('mixed')
    expect((await bbyu(root, 'prime')).stdout).toBe(NO_CONFIG)
    expect(NO_CONFIG).toBe('no bbyu config here: run `bbyu triage`\n')
    await bbyu(root, 'init')
    expect((await bbyu(root, 'prime')).stdout).toMatch(/^bbyu harness prime: /)
    expect(statSync(path.join(root, 'bbyu.config.yaml')).isFile()).toBe(true)
  })

  it('the session-start hook says the same line', async () => {
    const root = copy('mixed')
    const r = await bbyu.withStdin(root, JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }), 'hook', 'session-start', '--harness', 'claude')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('no bbyu config here: run `bbyu triage`')
  })

  it('the MCP tool returns the JSON form and never runs a suite', () => {
    const tool = TOOLS.find((t) => t.name === 'bbyu_triage')!
    expect(tool.argv({ run: true })).toEqual(['triage', '--json'])
    expect(Object.keys(tool.inputSchema.properties)).toEqual([])
  })
})

/** A JSON Schema subset: type, required, properties, items, enum, additionalProperties. */
type Schema = { type?: string | string[]; required?: string[]; properties?: Record<string, Schema>; items?: Schema; enum?: unknown[]; additionalProperties?: Schema | false }

function validate(v: unknown, s: Schema, at = '$'): string[] {
  const kind = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v
  const types = s.type === undefined ? null : Array.isArray(s.type) ? s.type : [s.type]
  if (types && !types.includes(kind) && !(kind === 'integer' && types.includes('number'))) return [`${at}: ${kind}, expected ${types.join('|')}`]
  if (s.enum && !s.enum.includes(v)) return [`${at}: ${JSON.stringify(v)} not in enum`]
  const out: string[] = []
  if (kind === 'array' && s.items) (v as unknown[]).forEach((x, i) => out.push(...validate(x, s.items!, `${at}[${i}]`)))
  if (kind === 'object') {
    const o = v as Record<string, unknown>
    for (const k of s.required ?? []) if (!(k in o)) out.push(`${at}: missing ${k}`)
    for (const [k, x] of Object.entries(o)) {
      const p = s.properties?.[k] ?? s.additionalProperties
      if (p === false) out.push(`${at}: unexpected ${k}`)
      else if (p) out.push(...validate(x, p, `${at}.${k}`))
    }
  }
  return out
}

const str: Schema = { type: 'string' }
const num: Schema = { type: 'number' }
const label: Schema = { enum: ['static', 'measured', 'not measured'] }
const obj = (properties: Record<string, Schema>): Schema => ({ type: 'object', required: Object.keys(properties), properties, additionalProperties: false })
const evidence = obj({ file: str, what: str })
const cell = obj({ level: { enum: ['yes', 'partial', 'no'] }, why: str })
const counts: Schema = { type: 'object', additionalProperties: num }

const SCHEMA: Schema = obj({
  root: str,
  config: { type: ['string', 'null'] },
  found: obj({
    stacks: { type: 'array', items: obj({ lang: str, files: num, grammar: { type: 'boolean' } }) },
    frameworks: { type: 'array', items: obj({ name: str, supported: { type: 'boolean' }, cwd: str, evidence }) },
    suites: { type: 'array', items: obj({ name: str, runner: { enum: RUNNER_KINDS.filter((k) => k !== 'command') }, cwd: str, evidence, testFiles: num, cases: { type: ['number', 'null'] } }) },
    starters: { type: 'array', items: obj({ kind: { enum: ['ci', 'just', 'make', 'npm', 'script', 'harness'] }, file: str, line: { type: ['integer', 'null'] }, command: str }) },
    reports: { type: 'array', items: obj({ file: str, format: { enum: [...REPORT_FORMATS] }, bytes: num, mtimeMs: num }) },
    tools: { type: 'array', items: obj({ name: str, kind: { enum: ['linter', 'mutation'] }, ingested: { type: 'boolean' }, evidence }) },
  }),
  matrix: { type: 'array', items: obj({ suite: str, cells: obj({ run: cell, ingest: cell, rules: cell, lint: cell, mutation: cell, flakes: cell, ab: cell }) }) },
  time: {
    type: 'array',
    items: obj({
      suite: str,
      label,
      source: { enum: ['report', 'run', 'store', null] },
      reports: { type: 'array', items: str },
      tests: { type: ['number', 'null'] },
      seconds: { type: ['number', 'null'] },
      top1Share: { type: ['number', 'null'] },
      slowestFiles: { type: 'array', items: obj({ file: str, seconds: num }) },
      why: { type: ['string', 'null'] },
      next: { type: ['string', 'null'] },
    }),
  },
  static: obj({ label, files: num, findings: num, byCategory: counts, byRule: counts, topFiles: { type: 'array', items: obj({ file: str, findings: num }) }, parseErrors: { type: 'array', items: str }, cut: { type: ['string', 'null'] }, seconds: num }),
  advice: { type: 'array', items: obj({ suite: str, strategy: str, secondsAtStake: { type: ['number', 'null'] }, command: str }) },
  selftest: { type: ['array', 'null'], items: obj({ rule: str, precision: { type: ['number', 'null'] }, recall: { type: ['number', 'null'] } }) },
  ladder: { type: 'array', items: obj({ step: num, command: str, does: str, cost: str, label }) },
  gaps: { type: 'array', items: obj({ fingerprint: str, kind: str, detail: str, count: num, state: { type: 'string', enum: ['open', 'reported', 'dismissed'] } }) },
})
