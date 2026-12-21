import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import net from 'node:net'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { toyProject } from './helpers/toy.js'
import { loadConfig, parseConfig } from '../src/core/config.js'
import { tempDir } from './helpers/tmp.js'
import { Store } from '../src/store/db.js'
import { candidatePairs, judgePairs, recordPair, type Judge, type PairQuestion } from '../src/claims/pairs.js'
import { cosine, httpEmbedder, tokenSimilarity, type Embedder } from '../src/claims/embed.js'
import { normaliseClaim, pendingClaims, setClaims, testSource } from '../src/claims/store.js'

// No test here opens a socket: a connect or a fetch fails the run.
const sockets: string[] = []
const realConnect = net.Socket.prototype.connect
const realFetch = globalThis.fetch
beforeAll(() => {
  net.Socket.prototype.connect = function (...args: unknown[]) {
    sockets.push(JSON.stringify(args[0]))
    throw new Error('a claims test tried to open a socket')
  } as typeof realConnect
  globalThis.fetch = (async (url: unknown) => {
    sockets.push(String(url))
    throw new Error('a claims test tried to fetch')
  }) as typeof fetch
})
afterAll(() => {
  net.Socket.prototype.connect = realConnect
  globalThis.fetch = realFetch
  expect(sockets).toEqual([])
})

const FIXTURE = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/claims/claims.json'), 'utf8')) as { claims: { text: string; vector: number[] }[] }

const append = (root: string, file: string, lines: string[]) => writeFileSync(path.join(root, file), readFileSync(path.join(root, file), 'utf8') + lines.join('\n') + '\n')

/**
 * The toy project with inference on, two layers (math.tests is unit,
 * text.tests is browser) and two dearer copies of `adds`: `totals` holds the
 * same claim, `sums_all` also checks a second file no other test checks.
 */
async function claimsToy(inference = 'on') {
  const root = toyProject()
  append(root, 'tests/text.tests', ['totals 60 check:src/sum.txt=4', 'sums_all 60 check:src/sum.txt=4 check:src/unused.txt=7'])
  const cfg = path.join(root, 'bbyu.config.yaml')
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('    timeout: 60\n', '    timeout: 60\n    layers: { unit: "tests/math.tests", browser: "tests/text.tests" }\n') + `inference: ${inference}\n`)
  expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
  return root
}

const sumClaim = (test: string, files: string[], hash: string) => ({ test, source_hash: hash, given: 'the sum file holds four', when: 'the sum is read', observable: 'the total is four', files, model: 'test-model' })

async function json(root: string, ...argv: string[]) {
  const r = await bbyu(root, ...argv, '--json')
  if (!r.stdout.startsWith('{') && !r.stdout.startsWith('[')) throw new Error(`bbyu ${argv.join(' ')} failed (${r.code}): ${r.stderr}${r.stdout}`)
  return { code: r.code, body: JSON.parse(r.stdout) }
}

async function storeSumClaims(root: string) {
  const pending = await json(root, 'claims', 'pending')
  const hash = (name: string) => pending.body.tests.find((t: { name: string }) => t.name === name).source_hash
  const claims = [sumClaim('tests/math.tests › adds', ['src/sum.txt'], hash('adds')), sumClaim('tests/text.tests › totals', ['src/sum.txt'], hash('totals')), sumClaim('tests/text.tests › sums_all', ['src/sum.txt', 'src/unused.txt'], hash('sums_all'))]
  const set = await json(root, 'claims', 'set', '--data', JSON.stringify(claims))
  expect(set.body).toEqual({ stored: 3, refused: [] })
  return pending
}

describe('claims pending and set', () => {
  it('lists tests without a claim for their source, and stores the normalised line', async () => {
    const root = await claimsToy()
    const pending = await json(root, 'claims', 'pending')
    expect(pending.body.prompt_version).toBe('claim-1')
    expect(pending.body.format).toHaveProperty('observable')
    const adds = pending.body.tests.find((t: { name: string }) => t.name === 'adds')
    expect(adds).toMatchObject({ test: 'tests/math.tests › adds', source: 'adds 20 check:src/sum.txt=4' })
    expect(pending.body.tests).toHaveLength(7)

    const bad = await json(root, 'claims', 'set', '--data', JSON.stringify([sumClaim('tests/math.tests › adds', [], 'stale'), { test: 'nope' }]))
    expect(bad.code).toBe(1)
    expect(bad.body.refused).toEqual([
      { test: 'tests/math.tests › adds', reason: `the source changed (now ${adds.source_hash}); read it again with claims pending` },
      { test: 'nope', reason: 'needs given, when, observable, model, source_hash' },
    ])
    await storeSumClaims(root)
    expect((await json(root, 'claims', 'pending')).body.tests).toHaveLength(4)
    const s = new Store(root)
    try {
      const row = s.db.prepare("SELECT text, files, model, prompt_version FROM claims c JOIN tests t ON t.id = c.test_id WHERE t.name='adds'").get()
      expect(row).toEqual({ text: 'given the sum file holds four; when the sum is read; then the total is four', files: '["src/sum.txt"]', model: 'test-model', prompt_version: 'claim-1' })
    } finally {
      s.close()
    }
    // A test whose source changes is pending again.
    writeFileSync(path.join(root, 'tests/math.tests'), readFileSync(path.join(root, 'tests/math.tests'), 'utf8').replace('adds 20', 'adds 25'))
    expect((await json(root, 'claims', 'pending')).body.tests.map((t: { name: string }) => t.name)).toContain('adds')
  })

  it('reads a parsed test\'s own case as its source: an ExUnit test by its report name, a GdUnit4 case by its function', async () => {
    const root = tempDir()
    mkdirSync(path.join(root, 'test'), { recursive: true })
    mkdirSync(path.join(root, 'game/tests'), { recursive: true })
    writeFileSync(path.join(root, 'test/price_test.exs'), 'defmodule PriceTest do\n  use ExUnit.Case, async: true\n\n  describe "tax" do\n    test "adds it" do\n      assert Price.with_tax(100) == 120\n    end\n  end\nend\n')
    writeFileSync(path.join(root, 'game/tests/car_test.gd'), 'extends GdUnitTestSuite\n\n\nfunc test_brakes() -> void:\n\tassert_int(1).is_equal(1)\n\n\nfunc test_steers() -> void:\n\tassert_int(2).is_equal(2)\n')
    const config = parseConfig('suites:\n  ex: { runner: exunit }\n  gd: { runner: gdunit4, cwd: game, run: "x", report: "r.xml", format: junit }\n')
    const ex = await testSource(root, config, { id: 1, suite: 'ex', file: 'test/price_test.exs', name: 'test tax adds it', project: '' })
    expect(ex?.source).toBe('test "adds it" do\n      assert Price.with_tax(100) == 120\n    end')
    const gd = await testSource(root, config, { id: 2, suite: 'gd', file: 'tests/car_test.gd', name: 'test_steers', project: '' })
    expect(gd?.source).toBe('func test_steers() -> void:\n\tassert_int(2).is_equal(2)')
    expect(gd?.hash).toMatch(/^[0-9a-f]{16}$/)
    expect(await testSource(root, config, { id: 3, suite: 'gd', file: 'tests/car_test.gd', name: 'test_missing', project: '' })).toBeNull()
  })

  it('normalises a claim to one line', () => {
    expect(normaliseClaim({ given: ' a cart\n with  two items.', when: 'it is totalled;', observable: 'the total is 7.' })).toBe('given a cart with two items; when it is totalled; then the total is 7')
  })
})

describe('similarity', () => {
  it('ranks two claims that mean the same above two that do not, with an injected embedder', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'tests/math.tests'), 'cart_total 10\nbasket_sum 10\npick_sword 10\nresume_game 10\n')
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const pending = await pendingClaims(root, store, config, 'toy')
      const names = ['cart_total', 'basket_sum', 'pick_sword', 'resume_game']
      const r = await setClaims(
        root,
        store,
        config,
        'toy',
        names.map((n, i) => {
          const [given, when, observable] = FIXTURE.claims[i].text.replace(/^given /, '').split(/; when |; then /)
          return { test: `tests/math.tests › ${n}`, source_hash: pending.find((p) => p.name === n)!.source_hash, given, when, observable, model: 'fixture' }
        }),
      )
      expect(r.refused).toEqual([])
      const calls: string[][] = []
      const vectors = new Map(FIXTURE.claims.map((c) => [c.text, c.vector]))
      const embedder: Embedder = {
        model: 'fixture-embed',
        async embed(texts) {
          calls.push(texts)
          return texts.map((t) => vectors.get(t)!)
        },
      }
      const report = await candidatePairs(root, store, config, 'toy', { embedder, threshold: 0 })
      expect(report.method).toBe('cosine')
      expect(report.pairs).toHaveLength(6)
      const top = report.pairs[0]
      expect([top.dearer.name, top.cheaper.name].sort()).toEqual(['basket_sum', 'cart_total'])
      const other = report.pairs.find((p) => [p.dearer.name, p.cheaper.name].sort().join() === 'pick_sword,resume_game')!
      expect(top.similarity).toBeGreaterThan(other.similarity)
      expect(top.similarity).toBeCloseTo(cosine(FIXTURE.claims[0].vector, FIXTURE.claims[1].vector), 4)
      // Above the configured threshold only the same-meaning pair is left; the vectors are stored, not asked for again.
      expect((await candidatePairs(root, store, config, 'toy', { embedder })).pairs.map((p) => p.similarity)).toEqual([top.similarity])
      expect(calls).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('falls back to token-set similarity, and reads an OpenAI-compatible endpoint through an injected fetch', async () => {
    expect(tokenSimilarity('given a cart; when totalled; then the sum', 'given the cart; when totalled; then a sum')).toBe(1)
    expect(tokenSimilarity('given a cart; when totalled', 'given a sword; when swung')).toBe(0)
    const seen: { url: string; body: string; headers: Record<string, string> }[] = []
    const e = httpEmbedder('http://embed.invalid/v1/embeddings', 'nomic', async (url, init) => {
      seen.push({ url, body: init.body, headers: init.headers })
      return { ok: true, status: 200, json: async () => ({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }) }
    })
    expect(await e.embed(['a', 'b'])).toEqual([
      [1, 0],
      [0, 1],
    ])
    expect(seen).toEqual([{ url: 'http://embed.invalid/v1/embeddings', body: '{"model":"nomic","input":["a","b"]}', headers: { 'content-type': 'application/json' } }])
    const down = httpEmbedder('http://embed.invalid', 'm', async () => ({ ok: false, status: 503, json: async () => ({}) }))
    await expect(down.embed(['a'])).rejects.toThrow('answered 503')
    const short = httpEmbedder('http://embed.invalid', 'm', async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }))
    await expect(short.embed(['a'])).rejects.toThrow('returned 0 vectors for 1 texts')
  })
})

describe('duplicate-claim', () => {
  it('confirms a pair whose dearer test kills nothing the cheaper one misses, with the seconds saved; drops one with a unique kill', async () => {
    const root = await claimsToy()
    await storeSumClaims(root)
    const pairs = await json(root, 'claims', 'pairs', '--cross-layer', '--threshold', '0.5')
    const names = pairs.body.pairs.map((p: { dearer: { name: string }; cheaper: { name: string } }) => `${p.dearer.name}>${p.cheaper.name}`).sort()
    expect(names).toEqual(['sums_all>adds', 'totals>adds'])
    expect(pairs.body.pairs[0].question.question).toContain('same behaviour')
    const answers = pairs.body.pairs.map((p: { input_hash: string }) => ({ input_hash: p.input_hash, same: 'yes', critique: 'both read the sum file', model: 'test-model' }))
    expect((await json(root, 'claims', 'judge', '--data', JSON.stringify(answers))).body).toEqual({ stored: 2, repeated: 0, refused: [] })

    // Unconfirmed: hidden from findings and from check.
    expect((await json(root, 'findings')).body.filter((f: { rule: string }) => f.rule === 'duplicate-claim')).toEqual([])
    const hidden = (await json(root, 'findings', '--unconfirmed')).body.filter((f: { rule: string }) => f.rule === 'duplicate-claim')
    expect(hidden.map((f: { severity: string; kind: string }) => [f.severity, f.kind])).toEqual([
      ['low', 'inferential'],
      ['low', 'inferential'],
    ])
    expect(hidden[0].message).toMatch(/^nominated: /)

    const convicted = await json(root, 'claims', 'convict', '--all')
    const byDearer = new Map(convicted.body.map((r: { record: { reason: string } ; verdict: string; nomination: number }) => [r.record.reason, r]))
    const confirmed = convicted.body.find((r: { verdict: string }) => r.verdict === 'confirmed')
    const dropped = convicted.body.find((r: { verdict: string }) => r.verdict === 'dropped')
    expect(byDearer.size).toBe(2)
    expect(confirmed.reason).toBe('the kill set on src/sum.txt is unchanged without tests/text.tests › totals')
    expect(confirmed.record.seconds).toBeGreaterThanOrEqual(0.06)
    expect(dropped.reason).toBe('tests/text.tests › sums_all alone kills 1 mutant(s) on the claim\'s code')
    expect(dropped.record.lost).toEqual(['src/unused.txt:1 unused 7 becomes 8'])

    const findings = (await json(root, 'findings')).body.filter((f: { rule: string }) => f.rule === 'duplicate-claim')
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ kind: 'measured', severity: 'medium', file: 'tests/text.tests' })
    expect(findings[0].message).toMatch(/^tests\/text\.tests › totals and tests\/math\.tests › adds hold the same claim, .* saves [\d.]+ s a run \(conviction #\d+\)$/)
    const explain = await bbyu(root, 'explain', findings[0].id)
    expect(explain.stdout).toContain('measured: tests/text.tests › totals and')
    expect((await bbyu(root, 'check')).code).toBe(1)
    expect((await bbyu(root, 'claims', 'convict', '--all')).stdout).toBe('no nomination is waiting for a conviction\n')
  })

  it('asks the judge about a pair once, however often it is judged', async () => {
    const root = await claimsToy()
    await storeSumClaims(root)
    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const questions: PairQuestion[] = []
      const judge: Judge = {
        model: 'counted',
        async ask(q) {
          questions.push(q)
          return { same: true, critique: 'same file, same value' }
        },
      }
      const report = await candidatePairs(root, store, config, 'toy', { crossLayer: true })
      const one = report.pairs.filter((p) => p.dearer.name === 'totals')
      const first = await judgePairs(store, root, config, one, judge)
      const second = await judgePairs(store, root, config, one, judge)
      expect([first.asked, second.asked]).toEqual([1, 0])
      expect(questions).toHaveLength(1)
      expect(second.nominations[0].id).toBe(first.nominations[0].id)
      expect(store.db.prepare("SELECT COUNT(*) n FROM nominations WHERE rule='duplicate-claim'").get()).toEqual({ n: 1 })
      const n = first.nominations[0]
      expect(n).toMatchObject({ model: 'counted', promptVersion: 'pair-1', answer: true, status: 'nominated' })
      expect(n.inputHash).toBe(one[0].input_hash)
      // A no is kept too, so it is not asked again, and it stores no finding.
      const no = report.pairs.find((p) => p.dearer.name === 'sums_all')!
      recordPair(store, root, config, no, { same: false, critique: 'sums_all checks a second file', model: 'counted' })
      expect((await judgePairs(store, root, config, [no], judge)).asked).toBe(0)
      expect(store.db.prepare("SELECT COUNT(*) n FROM findings WHERE rule='duplicate-claim'").get()).toEqual({ n: 1 })
    } finally {
      store.close()
    }
  })
})

describe('weak-oracle', () => {
  it('confirms a test that stays green on the proposed bug, and reports nothing for one that fails', async () => {
    const root = await claimsToy()
    const pending = await json(root, 'claims', 'pending')
    const hash = (name: string) => pending.body.tests.find((t: { name: string }) => t.name === name).source_hash
    const bug = { file: 'src/sum.txt', start: { line: 1, column: 1 }, end: { line: 1, column: 2 }, replacement: '5', description: 'the sum is off by one' }
    const green = await json(root, 'claims', 'weak-oracle', '--data', JSON.stringify({ test: 'tests/math.tests › subtracts', source_hash: hash('subtracts'), mutant: bug, model: 'test-model', critique: 'it asserts nothing about the sum' }))
    expect(green.body).toMatchObject({ rule: 'weak-oracle', verdict: 'confirmed', reason: 'tests/math.tests › subtracts stays green with the bug in' })
    const red = await json(root, 'claims', 'weak-oracle', '--data', JSON.stringify({ test: 'tests/math.tests › adds', source_hash: hash('adds'), mutant: bug, model: 'test-model' }))
    expect(red.body).toMatchObject({ verdict: 'dropped', reason: 'tests/math.tests › adds fails with the bug in (failed)' })
    const again = await json(root, 'claims', 'weak-oracle', '--data', JSON.stringify({ test: 'tests/math.tests › adds', source_hash: hash('adds'), mutant: bug, model: 'other-model' }))
    expect(again.body).toMatchObject({ verdict: 'repeated' })

    const findings = (await json(root, 'findings')).body.filter((f: { rule: string }) => f.rule === 'weak-oracle')
    expect(findings.map((f: { message: string }) => f.message)).toEqual([expect.stringMatching(/^tests\/math\.tests › subtracts passes with the sum is off by one: its assertions would not notice that bug \(conviction #\d+\)$/)])
    expect((await json(root, 'findings', '--unconfirmed')).body.filter((f: { rule: string }) => f.rule === 'weak-oracle')).toHaveLength(1)
    const bad = await bbyu(root, 'claims', 'weak-oracle', '--data', JSON.stringify({ test: 'tests/math.tests › adds', source_hash: hash('adds'), mutant: { ...bug, end: { line: 9, column: 1 } }, model: 'm' }))
    expect(bad.stdout).toContain('unmeasured')
  })
})

describe('what claims refuses', () => {
  it('refuses input it cannot check, and convicts only a yes still waiting', async () => {
    const root = await claimsToy()
    const pending = await json(root, 'claims', 'pending')
    const hash = (name: string) => pending.body.tests.find((t: { name: string }) => t.name === name).source_hash
    expect((await bbyu(root, 'claims', 'set', '--data', '{')).stderr).toContain('expected JSON (--data or stdin)')
    const viaStdin = await bbyu.withStdin(root, JSON.stringify([sumClaim('tests/math.tests › nope', ['src/sum.txt'], 'x')]), 'claims', 'set', '--json')
    expect(JSON.parse(viaStdin.stdout).refused).toEqual([{ test: 'tests/math.tests › nope', reason: 'no test tests/math.tests › nope in suite toy' }])

    const weak = await bbyu(root, 'claims', 'weak-oracle', '--data', JSON.stringify({ test: 'tests/math.tests › adds' }))
    expect(weak.stderr).toContain('weak-oracle expects {test, source_hash, model, mutant')
    const missing = await json(root, 'claims', 'weak-oracle', '--data', JSON.stringify({ test: 'tests/math.tests › adds', source_hash: hash('adds'), model: 'm', mutant: { file: 'src/gone.txt', start: { line: 1, column: 1 }, end: { line: 1, column: 2 }, replacement: '5' } }))
    expect(missing.body).toMatchObject({ verdict: 'unmeasured', reason: 'src/gone.txt does not exist' })

    expect((await bbyu(root, 'claims', 'convict', '--id', '999')).stderr).toContain('no nomination #999')
    await storeSumClaims(root)
    const pairs = (await json(root, 'claims', 'pairs', '--cross-layer', '--threshold', '0.5')).body.pairs as { input_hash: string; dearer: { name: string } }[]
    const totals = pairs.find((p) => p.dearer.name === 'totals')!
    const sums = pairs.find((p) => p.dearer.name === 'sums_all')!
    const judged = await json(root, 'claims', 'judge', '--data', JSON.stringify([{ input_hash: totals.input_hash, same: true, critique: 'same', model: 'm' }, { input_hash: sums.input_hash, same: 'no', critique: 'a second file', model: 'm' }]))
    const ids = (await json(root, 'claims', 'nominations')).body.filter((n: { rule: string }) => n.rule === 'duplicate-claim').map((n: { id: number; status: string }) => [n.status, n.id])
    expect(judged.body.stored).toBe(2)
    const rejected = ids.find(([st]: [string]) => st === 'rejected')[1]
    const waiting = ids.find(([st]: [string]) => st === 'nominated')[1]
    expect((await bbyu(root, 'claims', 'convict', '--id', String(rejected))).stderr).toContain(`nomination #${rejected} is rejected`)

    // A suite that cannot leave a test out measures nothing, and says why.
    const cfg = path.join(root, 'bbyu.config.yaml')
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/ *run_except: .*\n/, ''))
    const unmeasured = await json(root, 'claims', 'convict', '--id', String(waiting))
    expect(unmeasured.body[0]).toMatchObject({ verdict: 'unmeasured' })
    expect(unmeasured.body[0].reason).toContain('could not run the suite without tests/text.tests › totals: suite toy: needs run_except')

    rmSync(path.join(root, 'tests/text.tests'))
    const gone = await json(root, 'claims', 'set', '--data', JSON.stringify([sumClaim('tests/text.tests › totals', ['src/sum.txt'], hash('totals'))]))
    expect(gone.body.refused).toEqual([{ test: 'tests/text.tests › totals', reason: 'its source is no longer found' }])
  })
})

describe('the inference boundary', () => {
  it('runs no claim tool with inference off, and leaves check byte-identical when claims and nominations are stored', async () => {
    const root = await claimsToy('off')
    const before = await bbyu(root, 'check', '--json')
    const refused = await bbyu(root, 'claims', 'pending')
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('inference is off in config')

    const { config } = loadConfig(root)
    const store = new Store(root)
    try {
      const pending = await pendingClaims(root, store, config, 'toy')
      const hash = (name: string) => pending.find((t) => t.name === name)!.source_hash
      await setClaims(root, store, config, 'toy', [sumClaim('tests/math.tests › adds', ['src/sum.txt'], hash('adds')), sumClaim('tests/text.tests › totals', ['src/sum.txt'], hash('totals'))])
      const report = await candidatePairs(root, store, config, 'toy', {})
      expect(report.pairs).toHaveLength(1)
      recordPair(store, root, config, report.pairs[0], { same: true, critique: 'same', model: 'm' })
      expect(store.db.prepare("SELECT COUNT(*) n FROM findings WHERE kind='inferential'").get()).toEqual({ n: 1 })
    } finally {
      store.close()
    }
    const after = await bbyu(root, 'check', '--json')
    expect(after.stdout).toBe(before.stdout)
    expect(after.code).toBe(before.code)
    expect(JSON.parse(after.stdout)).toEqual({ ok: true, new: false, findings: [] })
  })
})
