import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseConfig } from '../src/core/config.js'
import { parallelEfficiency, runParallel } from '../src/engine/ledger.js'
import { outcomes, recordMeasured, type Outcome } from '../src/probes/common.js'
import { compareFile, shards } from '../src/probes/display.js'
import { findBwrap, readOnlyNote, runtimeDirIn, sandboxArgv, sandboxCommand } from '../src/probes/hermetic.js'
import { bisect } from '../src/probes/order.js'
import { changedPaths, creditExunit, helperLeftovers, matchTest, readRecords, type HelperRecord, type Run } from '../src/probes/pollution.js'
import { isLoopback } from '../src/probes/playwright_net.js'
import { repeatedSetup, wrapMemo } from '../src/probes/memo.js'
import { parseSource } from '../src/lang/source.js'
import { Store } from '../src/store/db.js'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

/** A toy project with extra fake test files and config appended to its suite. */
function toyWith(files: Record<string, string>, edit: (cfg: string) => string = (c) => c): string {
  const root = toyProject()
  for (const [f, body] of Object.entries(files)) writeFileSync(path.join(root, 'tests', f), body)
  const cfg = path.join(root, 'bbyu.config.yaml')
  writeFileSync(cfg, edit(readFileSync(cfg, 'utf8')))
  return root
}

const json = async (root: string, ...argv: string[]) => {
  const r = await bbyu(root, ...argv, '--json')
  expect(r.stderr).toBe('')
  expect(r.code).toBe(0)
  return JSON.parse(r.stdout)
}

const measured = (root: string) => {
  const s = new Store(root)
  const rows = s.db.prepare("SELECT rule, subject, status FROM findings WHERE kind='measured' ORDER BY subject").all()
  s.close()
  return rows
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('bbyu probe hermetic', () => {
  it('flags the one test that opens a socket to a non-loopback address, and no other', async () => {
    const root = toyWith({ 'net.tests': 'reach 5 net\nlocal 5\n' }, (c) => c + 'probe:\n  writable: [".toy-runs"]\n')
    const r = await json(root, 'probe', 'hermetic')
    expect(r.nonHermetic.map((t: { test: string }) => t.test)).toEqual(['tests/net.tests › reach'])
    expect(r.nonHermetic[0].detail).toMatch(/non-loopback|ENETUNREACH|EHOSTUNREACH/)
    expect(r.measured).toBe(7)
    expect(r.unconfirmed).toEqual([])
    expect(measured(root)).toEqual([{ rule: 'non-hermetic', subject: 'toy:tests/net.tests › reach', status: 'open' }])

    const text = await bbyu(root, 'probe', 'hermetic')
    expect(text.stdout).toContain('non-hermetic tests/net.tests › reach')
    expect(text.stdout).toMatch(/7 passing tests measured/)
    const id = r.nonHermetic[0].finding
    const ex = await bbyu(root, 'explain', id)
    expect(ex.stdout).toContain('non-hermetic (isolation)')
    expect(ex.stdout).toContain('passes normally and fails with no network and a read-only disk')
    expect((await bbyu(root, 'check')).code).toBe(1)
  })

  it('fails with the reason when bwrap is not on PATH, and measures nothing', async () => {
    const root = toyWith({})
    vi.stubEnv('PATH', tempDir('bbyu-nopath-'))
    const r = await bbyu(root, 'probe', 'hermetic')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('bwrap (bubblewrap) is not on PATH')
    expect(r.stderr).toContain('never reports a pass it did not measure')
    expect(r.stdout).toBe('')
    const s = new Store(root)
    expect(s.countRuns()).toBe(0)
    s.close()
  })

  it('builds a sandbox with no network, a read-only root and the writable paths bound', () => {
    const argv = sandboxArgv('/usr/bin/bwrap', '/p', '/p/.bbyu/reports/x', ['_build'])
    expect(argv.slice(0, 2)).toEqual(['/usr/bin/bwrap', '--unshare-net'])
    expect(argv.join(' ')).toContain('--ro-bind / / --dev /dev --proc /proc --tmpfs /tmp')
    expect(argv.join(' ')).toContain('--bind /p/.bbyu/reports/x /p/.bbyu/reports/x --bind /p/_build /p/_build')
    expect(findBwrap('')).toBeNull()
  })

  it('gives the suite a fresh writable runtime dir in place of $XDG_RUNTIME_DIR, and keeps the network cut', () => {
    const argv = sandboxArgv('/usr/bin/bwrap', '/p', '/p/.bbyu/reports/x', [], '/run/user/1000').join(' ')
    expect(argv).toContain('--unshare-net')
    expect(argv).toContain('--ro-bind / /')
    expect(argv).toContain('--bind /p/.bbyu/reports/x/xdg-runtime /run/user/1000')
    expect(sandboxArgv('/usr/bin/bwrap', '/p', '/p/r', []).join(' ')).not.toContain('xdg-runtime')
    const reportDir = path.join(tempDir(), 'rep')
    const cmd = sandboxCommand('bwrap', '/p', { cwd: '/p', reportDir }, [], 'mix test', '/run/user/1000')
    expect(cmd).toContain(`--bind ${runtimeDirIn(reportDir)} /run/user/1000`)
    expect(cmd).toMatch(/--chdir \/p -- \/bin\/sh -c 'mix test'$/)
    expect(existsSync(runtimeDirIn(reportDir))).toBe(true)
  })

  it('says when a sandboxed run with no report hit the read-only root', () => {
    const dir = tempDir()
    expect(readOnlyNote(dir)).toBe('')
    writeFileSync(path.join(dir, 'output.log'), '** (MatchError) no match of right hand side value: {:error, :erofs}\n')
    expect(readOnlyNote(dir)).toContain('read-only file system error (erofs)')
    writeFileSync(path.join(dir, 'output.log'), 'EROFS: Read-only file system, open /run/user/1000/x\n')
    expect(readOnlyNote(dir)).toContain('add the path to probe.writable')
  })
})

describe('bbyu probe order', () => {
  it('names the victim and its polluter, and a brittle test and its state-setter', async () => {
    const root = toyWith({
      'b_victim.tests': 'victim 5 needs-clean:cache\n',
      'p_polluter.tests': 'pollutes 5 pollute:cache\n',
      'a_setter.tests': 'sets 5 pollute:ready\n',
      'c_brittle.tests': 'brittle 5 needs:ready\n',
    })
    const r = await json(root, 'probe', 'order', '--seeds', '4')
    expect(r.mode).toBe('file-order')
    expect(r.changed).toEqual(['tests/b_victim.tests › victim', 'tests/c_brittle.tests › brittle'])
    expect(r.findings.map(({ test, kind, dependsOn }: { test: string; kind: string; dependsOn: unknown }) => ({ test, kind, dependsOn }))).toEqual([
      { test: 'tests/b_victim.tests › victim', kind: 'victim', dependsOn: { file: 'tests/p_polluter.tests', test: 'tests/p_polluter.tests › pollutes' } },
      { test: 'tests/c_brittle.tests › brittle', kind: 'brittle', dependsOn: { file: 'tests/a_setter.tests', test: 'tests/a_setter.tests › sets' } },
    ])
    expect(r.notes).toEqual([])
    const text = await bbyu(root, 'probe', 'order', '--seeds', '4')
    expect(text.stdout).toContain('victim of tests/p_polluter.tests › pollutes (polluter)')
    expect(text.stdout).toContain('brittle, needs tests/a_setter.tests › sets first (state-setter)')
  })

  it('finds nothing in a suite whose outcomes do not depend on order', async () => {
    const r = await json(toyWith({}), 'probe', 'order', '--seeds', '2')
    expect(r).toMatchObject({ changed: [], findings: [], notes: [] })
  })

  it('bisects to the one file that makes the effect hold', async () => {
    const calls: string[][] = []
    const hit = await bisect(['a', 'b', 'c', 'd', 'e'], async (s) => (calls.push(s), s.includes('d')))
    expect(hit).toBe('d')
    expect(calls.length).toBeLessThanOrEqual(5)
    expect(await bisect(['a', 'b'], async (s) => s.length === 2)).toBeNull()
  })
})

describe('bbyu probe pollution', () => {
  it('names the file a test leaves behind, and the test', async () => {
    const root = toyWith({ 'leaky.tests': 'leaks 5 leaves:leftover.txt\n' })
    // Let git see the toy runner's run counter, as it would a runner's cache the project does not ignore.
    writeFileSync(path.join(root, '.gitignore'), '.bbyu/\n')
    const r = await json(root, 'probe', 'pollution')
    expect(r.helper).toBeNull()
    expect(r.leftovers.map(({ by, resource, rule }: { by: string; resource: unknown; rule: string }) => ({ by, resource, rule }))).toEqual([{ by: 'tests/leaky.tests › leaks', resource: { kind: 'file', name: 'leftover.txt' }, rule: 'polluter' }])
    // The toy runner rewrites its run counter on every run: that is the runner, not a test.
    expect(r.runnerOutput).toEqual(['.toy-runs'])
    expect(measured(root)).toEqual([{ rule: 'polluter', subject: 'toy:tests/leaky.tests › leaks:file:leftover.txt', status: 'open' }])
    expect((await bbyu(root, 'probe', 'pollution')).stdout).toContain('polluter tests/leaky.tests › leaks: file leftover.txt')
  })

  it('compares git status stamps', () => {
    expect(changedPaths(new Map([['a', '1:1'], ['b', '1:1']]), new Map([['a', '1:1'], ['b', '1:2'], ['c', '3:3']]))).toEqual(['b', 'c'])
  })

  it('matches a helper record to the ingested test', () => {
    const t = (label: string, file: string): Outcome => ({ id: 1, label, file, status: 'passed', message: null })
    const tests = [t('tests/unit/a_test.gd › test_one', 'tests/unit/a_test.gd'), t('tests/a.spec.js › group › works [chromium]', 'tests/a.spec.js'), t('tests/a.spec.js › group › works [webkit]', 'tests/a.spec.js')]
    expect(matchTest(tests, { file: 'res://tests/unit/a_test.gd', name: 'test_one' })?.label).toBe('tests/unit/a_test.gd › test_one')
    expect(matchTest(tests, { file: 'a.spec.js', titles: ['group', 'works'], project: 'webkit' })?.label).toBe('tests/a.spec.js › group › works [webkit]')
    expect(matchTest(tests, { file: 'a.spec.js', titles: ['group', 'works'] })).toBeNull()
  })
})

describe('pollution helpers', () => {
  const dir = () => tempDir('bbyu-helper-')
  const outcome = (label: string, file: string): Outcome => ({ id: 1, label, file, status: 'passed', message: null })

  it('reads records, the ExUnit order line and the loaded markers', () => {
    const d = dir()
    const f = path.join(d, 'h.jsonl')
    expect(readRecords(f)).toBeNull()
    writeFileSync(f, '{"loaded":"playwright"}\n{"test":null,"resource":{"kind":"rows","name":"Repo.users"},"detail":"1 -> 2 rows"}\n\n{"order":[{"file":"test/a_test.exs","name":"test a","line":3}]}\n')
    expect(readRecords(f)).toEqual({ loaded: ['playwright'], order: [{ file: 'test/a_test.exs', name: 'test a', line: 3 }], records: [{ test: null, resource: { kind: 'rows', name: 'Repo.users' }, detail: '1 -> 2 rows' }] })
  })

  it('fails when the Playwright fixture never said it ran', async () => {
    const d = dir()
    const f = path.join(d, 'h.jsonl')
    writeFileSync(f, '')
    const run: Run = async () => new Map()
    await expect(helperLeftovers('playwright', f, d, [], run, d)).rejects.toThrow('it did not load')
    await expect(helperLeftovers('exunit', path.join(d, 'missing.jsonl'), d, [], run, d)).rejects.toThrow('it did not load')
    expect(await helperLeftovers(null, f, d, [], run, d)).toEqual({ leftovers: [], unmatched: 0 })
  })

  it('reports a non-loopback request as non-hermetic and credits it to the test', async () => {
    const d = dir()
    const f = path.join(d, 'h.jsonl')
    writeFileSync(f, ['{"loaded":"playwright"}', JSON.stringify({ test: { file: 'net.spec.js', titles: ['reaches out'], project: '' }, resource: { kind: 'network', name: '192.0.2.1' } }), JSON.stringify({ test: { file: 'gone.spec.js', titles: ['x'] }, resource: { kind: 'storage', name: 'shared browser context' } })].join('\n'))
    const r = await helperLeftovers('playwright', f, d, [outcome('net.spec.js › reaches out', 'net.spec.js')], async () => new Map(), d)
    expect(r.unmatched).toBe(1)
    expect(r.leftovers).toEqual([
      { by: 'net.spec.js › reaches out', file: 'net.spec.js', resource: { kind: 'network', name: '192.0.2.1' }, rule: 'non-hermetic' },
      { by: 'a test in gone.spec.js', file: null, resource: { kind: 'storage', name: 'shared browser context' }, rule: 'polluter' },
    ])
  })

  it('credits an ExUnit leak by rerunning the tests from where it appeared, and bisecting', async () => {
    const d = dir()
    const order = ['a', 'b', 'c', 'd', 'e'].map((n, i) => ({ file: 'test/x_test.exs', name: `test ${n}`, line: 10 + i }))
    const runs: string[][] = []
    // The leak comes from `test d` (line 13): a run that includes it leaves the resource.
    const run: Run = async (files = [], env = {}) => {
      runs.push(files)
      writeFileSync(env.BBYU_POLLUTION_OUT!, files.includes('test/x_test.exs:13') ? JSON.stringify({ test: null, resource: { kind: 'registered', name: ':cache' }, at: 0 }) + '\n' : '')
      return new Map()
    }
    const rec: HelperRecord = { test: order[1]!, resource: { kind: 'registered', name: ':cache' }, at: 1 }
    expect(await creditExunit(rec, order, run, d)).toEqual(order[3])
    expect(runs[0]).toEqual(['test/x_test.exs:11', 'test/x_test.exs:12', 'test/x_test.exs:13', 'test/x_test.exs:14'])

    const f = path.join(d, 'h.jsonl')
    writeFileSync(f, JSON.stringify(rec) + '\n' + JSON.stringify({ test: order[0], resource: { kind: 'app_env', name: 'app.never' }, at: 0 }) + '\n' + JSON.stringify({ order }) + '\n')
    const tests = order.map((t) => outcome(`test/x_test.exs › ${t.name}`, 'test/x_test.exs'))
    const r = await helperLeftovers('exunit', f, d, tests, run, d)
    expect(r.leftovers).toEqual([
      { by: 'test/x_test.exs › test d', file: 'test/x_test.exs', resource: { kind: 'registered', name: ':cache' }, rule: 'polluter' },
      { by: 'the suite', file: null, resource: { kind: 'app_env', name: 'app.never' }, detail: 'no single test leaves it when rerun alone', rule: 'polluter' },
    ])
  })

  it('lets loopback and non-network URLs through the Playwright fixture', () => {
    for (const u of ['http://localhost:3000/', 'http://127.0.0.5/x', 'ws://[::1]:9/', 'http://app.localhost/', 'data:text/plain,x', 'about:blank', 'not a url']) expect(isLoopback(u)).toBe(true)
    for (const u of ['http://192.0.2.1/', 'https://example.com/', 'wss://10.0.0.2/']) expect(isLoopback(u)).toBe(false)
  })

  const project = (name: string, files: Record<string, string>, suite: string) => {
    const root = tempDir(`bbyu-${name}-`)
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
      writeFileSync(path.join(root, f), text)
    }
    copyFileSync(path.join(import.meta.dirname, `fixtures/probes/fake-${name}.mjs`), path.join(root, `fake-${name}.mjs`))
    writeFileSync(path.join(root, 'bbyu.config.yaml'), `suites:\n  ${name}: ${suite}\n`)
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@e.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'ignore' })
    g('init', '-q', '-b', 'main')
    g('add', '-A')
    g('commit', '-q', '-m', name)
    return root
  }

  it('loads the Playwright fixture through NODE_OPTIONS and reports what it blocked', async () => {
    const root = project('playwright', { '.gitignore': '.bbyu/\n', 'tests/net.spec.js': '' }, '{ runner: playwright, run: "node fake-playwright.mjs --out {report_dir}/r.xml", report: "{report_dir}/r.xml", format: junit, timeout: 60 }')
    const r = await json(root, 'probe', 'pollution')
    expect(r.helper).toBe('playwright')
    expect(r.leftovers.map(({ by, rule }: { by: string; rule: string }) => ({ by, rule }))).toEqual([{ by: 'tests/net.spec.js › calls home', rule: 'non-hermetic' }])
  })

  it('will not overwrite a Godot project\'s own override.cfg', async () => {
    const root = project('gdunit', { '.gitignore': '.bbyu/\n', 'project.godot': 'config_version=5\n', 'override.cfg': '[display]\n' }, '{ runner: gdunit4, run: "node fake-gdunit.mjs --out {report_dir}/r.xml", report: "{report_dir}/r.xml", format: junit, timeout: 60 }')
    const r = await bbyu(root, 'probe', 'pollution')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('override.cfg exists')
    expect(readdirSync(path.join(root, '.bbyu', 'worktrees'))).toEqual([])
  })

  it('runs a GdUnit4 suite in a scratch worktree with the hook registered, and leaves the project as it was', async () => {
    const root = project('gdunit', { '.gitignore': '.godot/\n.bbyu/\n', '.godot/marker': 'import cache\n', 'project.godot': 'config_version=5\n', 'tests/a_test.gd': 'extends GdUnitTestSuite\n' }, '{ runner: gdunit4, run: "node fake-gdunit.mjs --out {report_dir}/r.xml", report: "{report_dir}/r.xml", format: junit, timeout: 60 }')
    const r = await json(root, 'probe', 'pollution')
    expect(r.helper).toBe('gdunit4')
    expect(r.leftovers.map(({ by, resource }: { by: string; resource: unknown }) => ({ by, resource }))).toEqual([{ by: 'tests/a_test.gd › test_leaks', resource: { kind: 'autoload', name: 'GameState.score' } }])
    expect(existsSync(path.join(root, 'override.cfg'))).toBe(false)
    expect(readdirSync(path.join(root, '.bbyu', 'worktrees'))).toEqual([])
  })
})

describe('bbyu probe memo', () => {
  const CATALOG = 'class_name Catalog\nextends RefCounted\n\n\nstatic func picture(level: int) -> Dictionary:\n\treturn {"level": level}\n\n\nstatic func roll(sides: int) -> int:\n\treturn randi() % sides\n'
  const memoProject = (memo: string) => {
    const root = tempDir('bbyu-memo-')
    const files: Record<string, string> = {
      '.gitignore': '.godot/\n.bbyu/\n',
      'project.godot': 'config_version=5\n',
      'scripts/catalog.gd': CATALOG,
      'tests/catalog_test.gd': 'extends GdUnitTestSuite\n',
      'bbyu.config.yaml': `suites:\n  game: { runner: gdunit4, run: "node fake-gdunit-memo.mjs --out {report_dir}/r.xml", report: "{report_dir}/r.xml", format: junit, timeout: 60 }\nprobe:\n  memo: ${memo}\n`,
    }
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
      writeFileSync(path.join(root, f), text)
    }
    copyFileSync(path.join(import.meta.dirname, 'fixtures/probes/fake-gdunit-memo.mjs'), path.join(root, 'fake-gdunit-memo.mjs'))
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@e.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'ignore' })
    g('init', '-q', '-b', 'main')
    g('add', '-A')
    g('commit', '-q', '-m', 'memo')
    return root
  }

  it('wraps the named functions in a scratch worktree and reports cases that recompute one result, with the seconds it would save', async () => {
    const root = memoProject('["scripts/catalog.gd:picture", "scripts/catalog.gd:roll"]')
    const r = await json(root, 'probe', 'memo')
    expect(r.calls).toBe(6)
    expect(r.unmatched).toBe(1)
    expect(r.nondeterministic).toEqual(['scripts/catalog.gd:roll'])
    expect(r.repeated.map(({ finding: _, ...x }: { finding: string }) => x)).toEqual([{ fn: 'scripts/catalog.gd:picture', inputs: 1, cases: ['tests/catalog_test.gd › test_a', 'tests/catalog_test.gd › test_b'], calls: 2, seconds: 0.35, saved: 0.2 }])
    expect(measured(root)).toEqual([{ rule: 'repeated-setup', subject: 'game:scripts/catalog.gd:picture', status: 'open' }])
    const text = await bbyu(root, 'probe', 'memo')
    expect(text.stdout).toContain('repeated-setup scripts/catalog.gd:picture: 2 cases, 1 input, 0.35 s in 2 calls; once each would save 0.20 s')
    expect(text.stdout).toContain('scripts/catalog.gd:roll: the same arguments gave different results, so it is not reported')
    const s = new Store(root)
    const f = s.db.prepare("SELECT severity, message, fix FROM findings WHERE rule='repeated-setup'").get() as { severity: string; message: string; fix: string }
    s.close()
    expect(f.severity).toBe('low')
    expect(f.message).toBe('`picture()` in scripts/catalog.gd computed the same result for 2 cases (1 input, 2 calls): computing each once would save 0.20 s a run')
    expect(f.fix).toContain('before()')
    expect(readFileSync(path.join(root, 'scripts/catalog.gd'), 'utf8')).toBe(CATALOG)
    expect(existsSync(path.join(root, 'override.cfg'))).toBe(false)
    expect(readdirSync(path.join(root, '.bbyu', 'worktrees'))).toEqual([])
  })

  it('refuses a function the script does not define, and a suite that is not GdUnit4', async () => {
    const root = memoProject('["scripts/catalog.gd:missing"]')
    const r = await bbyu(root, 'probe', 'memo')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('scripts/catalog.gd has no top-level func missing')
    expect(readdirSync(path.join(root, '.bbyu', 'worktrees'))).toEqual([])
    const toy = toyProject()
    const t = await bbyu(toy, 'probe', 'memo')
    expect(t.code).toBe(1)
    expect(t.stderr).toContain('not gdunit4')
  })
})

describe('wrapMemo', () => {
  it('keeps the signature, passes every argument on, and returns the result unless the function is void', async () => {
    const src = 'extends Node\n\nvar hits := 0\n\n\nfunc build(a: int, b := 2, c: float = 1.5, d = null) -> Array:\n\treturn [a, b, c, d]\n\n\nfunc warm(x) -> void:\n\thits += x\n'
    let out = await wrapMemo('scripts/w.gd', src, 'build', 'scripts/w.gd:build')
    out = await wrapMemo('scripts/w.gd', out, 'warm', 'scripts/w.gd:warm')
    expect(out).toContain('func __bbyu_orig_build(a: int, b := 2, c: float = 1.5, d = null) -> Array:\n\treturn [a, b, c, d]')
    expect(out).toContain('func build(a: int, b := 2, c: float = 1.5, d = null) -> Array:\n\tvar __bbyu_t := Time.get_ticks_usec()\n\tvar __bbyu_r: Variant = __bbyu_orig_build(a, b, c, d)\n')
    expect(out).toContain('__bbyu_cb.call("scripts/w.gd:build", var_to_str([a, b, c, d]).hash(), var_to_str(__bbyu_r).hash(), Time.get_ticks_usec() - __bbyu_t)\n\treturn __bbyu_r\n')
    expect(out).toContain('func warm(x) -> void:\n\tvar __bbyu_t := Time.get_ticks_usec()\n\t__bbyu_orig_warm(x)\n')
    expect(out).toContain('__bbyu_cb.call("scripts/w.gd:warm", var_to_str([x]).hash(), 0, Time.get_ticks_usec() - __bbyu_t)\n')
    expect(out).not.toMatch(/return __bbyu_r\n$/)
    const parsed = await parseSource('scripts/w.gd', out)
    expect(parsed!.root.hasError).toBe(false)
  })

  it('indents with the spaces the script uses, and refuses a variadic function', async () => {
    const out = await wrapMemo('s.gd', 'func f(x):\n    return x\n', 'f', 's.gd:f')
    expect(out).toContain('func f(x):\n    var __bbyu_t := Time.get_ticks_usec()\n    var __bbyu_r: Variant = __bbyu_orig_f(x)\n    if Engine.has_meta("bbyu_memo"):\n        var __bbyu_cb')
    await expect(wrapMemo('s.gd', 'func f(...args):\n\tpass\n', 'f', 's.gd:f')).rejects.toThrow()
  })

  it('reads repeated results from the hook lines, matched to the report', () => {
    const tests = [{ id: 1, label: 't.gd › a', file: 't.gd', status: 'passed' as const, message: null }, { id: 2, label: 't.gd › b', file: 't.gd', status: 'passed' as const, message: null }]
    const call = (name: string, input: number, usec: number) => ({ test: { file: 'res://t.gd', name }, fn: 's.gd:f', input, output: 7, usec })
    expect(repeatedSetup([call('a', 1, 100), call('b', 2, 100)], tests).repeated).toEqual([])
    expect(repeatedSetup([call('a', 1, 300), call('a', 1, 100), call('b', 1, 200)], tests).repeated).toEqual([{ fn: 's.gd:f', inputs: 1, cases: ['t.gd › a', 't.gd › b'], calls: 3, seconds: 0.0006, saved: 0.0005 }])
  })
})

describe('bbyu probe display', () => {
  const headless = (c: string) =>
    c.replace(
      '    variants:\n',
      '    variants:\n      headless: { run: "node run-tests.mjs --out {report_dir}/junit.xml --headless", run_files: "node run-tests.mjs --out {report_dir}/junit.xml --headless --only {files}" }\n',
    )

  it('keeps which files pass the same under --headless, and how many shards could drop Xvfb', async () => {
    const root = toyWith({ 'scene.tests': 'draws 5 display\n' }, headless)
    const r = await json(root, 'probe', 'display')
    expect(r.files).toEqual([
      { file: 'tests/math.tests', tests: 3, headless: 'same' },
      { file: 'tests/scene.tests', tests: 1, headless: 'differs' },
      { file: 'tests/text.tests', tests: 2, headless: 'same' },
    ])
    expect(r.shards.filter((s: { dropXvfb: boolean }) => s.dropXvfb)).toHaveLength(2)
    expect((await bbyu(root, 'probe', 'display')).stdout).toContain('2 of 3 test files pass the same under --headless; 2 of 3 shards could drop Xvfb')
    expect(measured(root)).toEqual([])
  })

  it('resumes from earlier runs of the same code tree, and --alone runs every file alone', async () => {
    const root = toyWith({ 'scene.tests': 'draws 5 display\n' }, headless)
    const first = await json(root, 'probe', 'display')
    expect(first.runs).toHaveLength(3)
    expect(first.reused).toEqual([])
    const again = await json(root, 'probe', 'display')
    expect(again.runs).toEqual([])
    expect(again.reused).toEqual(first.runs)
    expect(again.files).toEqual(first.files)
    const alone = await json(root, 'probe', 'display', '--alone')
    expect(alone.alone).toBe(true)
    // The normal run and scene's alone run are reused; math and text run alone for the first time.
    expect(alone.reused).toEqual([first.runs[0], first.runs[2]])
    expect(alone.runs).toHaveLength(2)
    expect(alone.files.map((f: { headless: string }) => f.headless)).toEqual(['same', 'differs', 'same'])
    const text = await bbyu(root, 'probe', 'display', '--alone')
    expect(text.stdout).toContain('every file ran alone headless (--alone)')
    expect(text.stdout).toContain('reused 4 run(s) from earlier probes')
    // A changed test file is another tree: nothing of the old one is reused.
    writeFileSync(path.join(root, 'tests/scene.tests'), 'draws 6 display\n')
    expect((await json(root, 'probe', 'display')).reused).toEqual([])
    expect((await bbyu(root, 'probe', 'order', '--alone')).code).toBe(2)
  })

  it('needs a headless variant', async () => {
    const r = await bbyu(toyWith({}), 'probe', 'display')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('has no variant "headless"')
  })

  it('groups files into configured shards', () => {
    const files = [
      { file: 'tests/unit/a.gd', tests: 1, headless: 'same' as const },
      { file: 'tests/unit/b.gd', tests: 1, headless: 'same' as const },
      { file: 'tests/scene/c.gd', tests: 1, headless: 'differs' as const },
    ]
    expect(shards(files, { unit: ['tests/unit/**'], scene: ['tests/scene/**'], none: ['x/**'] })).toEqual([
      { name: 'unit', files: 2, dropXvfb: true },
      { name: 'scene', files: 1, dropXvfb: false },
      { name: 'none', files: 0, dropXvfb: false },
    ])
    const o = (label: string, status: Outcome['status']): [string, Outcome] => [label, { id: 1, label, file: 'f', status, message: null }]
    expect(compareFile('f', new Map([o('f › a', 'failed')]), new Map())).toBe('fails-normally')
  })
})

describe('parallel efficiency', () => {
  it('is summed test time over wall time times workers', async () => {
    expect(parallelEfficiency(12, 4, 4)).toBe(0.75)
    expect(parallelEfficiency(1, 0, 4)).toBe(0)
    const root = toyWith({}, (c) => c.replace('    timeout: 60\n', '    timeout: 60\n    workers: 4\n'))
    const s = new Store(root)
    const res = (name: string, seconds: number) => ({ suite: 'toy', file: 'tests/x.tests', case: name, project: '', status: 'passed' as const, seconds, attempt: 1 })
    const run = s.recordRun({ suite: 'toy', startedAt: 0, wallSeconds: 2.5, status: 'passed', source: 'fixture', format: 'junit' }, [res('a', 1), res('b', 2), res('c', 3), res('d', 1.5)])
    expect(runParallel(s, run, 4)).toEqual({ run, workers: 4, wall: 2.5, summed: 7.5, efficiency: 0.75 })
    s.close()
    const ledger = await bbyu(root, 'ledger', '--suite', 'toy')
    expect(ledger.stdout).toContain('parallel efficiency: 75.0% (7.5 s of test time over 2.5 s wall × 4 workers')
  })

  it('reads workers from the suite config', () => {
    expect(parseConfig('suites:\n  s: { runner: command, run: x, report: r, workers: 3 }\n').suites.s!.workers).toBe(3)
    expect(parseConfig('suites:\n  s: { runner: command, run: x, report: r }\n').suites.s!.workers).toBe(1)
  })
})

describe('measured findings', () => {
  it('closes a finding the probe no longer finds, for that suite and rule only', () => {
    const root = toyProject()
    const s = new Store(root)
    const f = (subject: string) => ({ rule: 'polluter', subject, file: 'x', message: 'm', fix: 'f' })
    recordMeasured(s, 'toy', ['polluter'], [f('a'), f('b')])
    recordMeasured(s, 'other', ['polluter'], [f('c')])
    recordMeasured(s, 'toy', ['polluter'], [f('b')])
    const rows = s.db.prepare("SELECT subject, status FROM findings WHERE kind='measured' ORDER BY subject").all()
    expect(rows).toEqual([
      { subject: 'other:c', status: 'open' },
      { subject: 'toy:a', status: 'fixed' },
      { subject: 'toy:b', status: 'open' },
    ])
    expect(outcomes(s, 999).size).toBe(0)
    s.close()
  })
})
