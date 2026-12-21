import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { Store } from '../src/store/db.js'
import { descendants, EXUNIT_SHIM, execCommand, resolveCommand, runSuite } from '../src/runners/run.js'
import { loadConfig, parseConfig } from '../src/core/config.js'

function runs(root: string) {
  const s = new Store(root)
  const r = s.runs().map((run) => ({ ...run, results: s.results(run.id) }))
  s.close()
  return r
}

describe('bbyu run on the toy project', () => {
  it('stores two runs with wall time, load average, cores and commit', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'suite', 'run', 'toy', '--reps', '2')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/^run #1 toy rep 1\/2: passed, 5 results, [\d.]+ s wall/m)
    expect(r.stdout).toMatch(/^run #2 toy rep 2\/2: passed, 5 results/m)
    const all = runs(root)
    expect(all).toHaveLength(2)
    for (const run of all) {
      expect(run.status).toBe('passed')
      expect(run.exit_code).toBe(0)
      expect(run.wall_s).toBeGreaterThan(0.1)
      expect(run.load_before).toBeTypeOf('number')
      expect(run.load_after).toBeTypeOf('number')
      expect(run.cores).toBeGreaterThan(0)
      expect(run.commit_sha).toMatch(/^[0-9a-f]{40}$/)
      expect(run.dirty).toBe(0)
      // Clean tree: the tree hash is HEAD's tree, with no diff suffix.
      expect(run.tree_hash).toMatch(/^[0-9a-f]{40}$/)
      expect(run.results).toHaveLength(5)
    }
  })

  it('records CPU seconds when /usr/bin/time is present', async () => {
    // /usr/bin/time counts in 10 ms steps, so an idle toy run can read 0: burn 200 ms first.
    const root = toyProject()
    await bbyu(root, 'run', 'toy', '--variant', 'busy')
    const [run] = runs(root)
    if (existsSync('/usr/bin/time')) expect(run.cpu_s).toBeGreaterThan(0)
    else expect(run.cpu_s).toBeNull()
  })

  it('ingests a report written before a non-zero exit and marks the run failed', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'run', 'toy', '--variant', 'fails')
    expect(r.code).toBe(1)
    const [run] = runs(root)
    expect(run).toMatchObject({ status: 'failed', exit_code: 1, variant: 'fails' })
    expect(run.results).toHaveLength(5)
  })

  it('records failing tests from the report', async () => {
    const root = toyProject()
    writeFileSync(path.join(root, 'src/sum.txt'), '5\n')
    await bbyu(root, 'run', 'toy')
    const [run] = runs(root)
    expect(run.status).toBe('failed')
    expect(run.dirty).toBe(1)
    expect(run.results.filter((x) => x.status === 'failed').map((x) => x.message)).toEqual(['expected src/sum.txt to hold 4, got 5'])
  })

  it('kills a command that outlives its timeout and records it as timed out', async () => {
    const root = toyProject()
    const t0 = Date.now()
    const r = await bbyu(root, 'run', 'toy', '--variant', 'hangs', '--timeout', '1')
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r.code).toBe(1)
    const [run] = runs(root)
    expect(run.status).toBe('timeout')
    expect(run.results).toHaveLength(0)
  })

  it('records a run whose report is missing as an error', async () => {
    const root = toyProject()
    const r = await bbyu(root, 'run', 'toy', '--variant', 'silent')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('report: no report at')
    expect(runs(root)[0].status).toBe('error')
  })

  it('runs a variant that is slower by a set amount', async () => {
    const root = toyProject()
    await bbyu(root, 'run', 'toy')
    await bbyu(root, 'run', 'toy', '--variant', 'slow')
    const [fast, slow] = runs(root)
    const sum = (rs: { seconds: number }[]) => rs.reduce((a, x) => a + x.seconds, 0)
    expect(sum(slow.results) - sum(fast.results)).toBeGreaterThan(0.2)
  })

  it('rejects an unknown suite or variant', async () => {
    const root = toyProject()
    expect((await bbyu(root, 'run', 'nope')).stderr).toContain('no suite nope')
    expect((await bbyu(root, 'run', 'toy', '--variant', 'nope')).stderr).toContain('has no variant nope')
  })

  it('runs inside another tree, such as a worktree', async () => {
    const root = toyProject()
    const other = toyProject()
    writeFileSync(path.join(other, 'src/sum.txt'), '9\n')
    const s = new Store(root)
    const r = await runSuite(root, loadConfig(root).config, 'toy', s, { tree: other })
    s.close()
    expect(r.status).toBe('failed')
    expect(r.reportDir.startsWith(path.join(root, '.bbyu', 'reports'))).toBe(true)
  })
})

describe('resolveCommand', () => {
  const cfg = parseConfig(`
suites:
  ex: { runner: exunit, run: "mise exec -- mix test --exclude slow" }
  ex2: { runner: exunit }
  pw: { runner: playwright, run: "npx playwright test --config e2e/pw.config.js" }
  pwj: { runner: playwright, run: "npx playwright test --reporter=json" }
  gd: { runner: gdunit4, run: "tests/run.sh -r {report_dir}", report: "{report_dir}/results.xml", variants: { headless: { run: "tests/run.sh --headless -r {report_dir}" } } }
`)

  it('wraps mix test with the formatter shim and keeps the prefix and flags', () => {
    const r = resolveCommand('ex', cfg.suites.ex, undefined, '/r')
    expect(r.command).toBe(`mise exec -- elixir -r ${EXUNIT_SHIM} -S mix test --formatter Bbyu.Formatter --formatter ExUnit.CLIFormatter --exclude slow`)
    expect(r.env.BBYU_JUNIT_OUT).toBe('/r/exunit.xml')
    expect(r.format).toBe('junit')
    expect(resolveCommand('ex2', cfg.suites.ex2, undefined, '/r').command).toMatch(/^elixir -r .* -S mix test --formatter Bbyu\.Formatter --formatter ExUnit\.CLIFormatter$/)
    expect(existsSync(EXUNIT_SHIM)).toBe(true)
    expect(readFileSync(EXUNIT_SHIM, 'utf8')).toContain('defmodule Bbyu.Formatter')
  })

  it('adds the Playwright JSON reporter only when the command names none', () => {
    const a = resolveCommand('pw', cfg.suites.pw, undefined, '/r')
    expect(a.command).toBe('npx playwright test --config e2e/pw.config.js --reporter=list,json')
    expect(a.env.PLAYWRIGHT_JSON_OUTPUT_NAME).toBe('/r/playwright.json')
    const b = resolveCommand('pwj', cfg.suites.pwj, undefined, '/r')
    expect(b.command).toBe('npx playwright test --reporter=json')
    expect(b.env.PLAYWRIGHT_JSON_OUTPUT_NAME).toBe('/r/playwright.json')
    expect(b.report).toBe('/r/playwright.json')
  })

  it('leaves tests out with each runner\'s own filter flag', () => {
    const ex = resolveCommand('ex', cfg.suites.ex, undefined, '/r', undefined, undefined, [{ file: 'test/a_test.exs', name: 'test adds two' }])
    expect(ex.command).toContain("mix test --formatter Bbyu.Formatter --formatter ExUnit.CLIFormatter --exclude slow --exclude 'test:test adds two'")
    const gd = resolveCommand('gd', cfg.suites.gd, undefined, '/r', undefined, undefined, [{ file: 'tests/a_test.gd', name: 'test_x' }, { file: 'tests/b_test.gd', name: 'test_y' }])
    expect(gd.command).toBe('tests/run.sh -r /r -i tests/a_test.gd:test_x -i tests/b_test.gd:test_y')
    const pw = resolveCommand('pw', cfg.suites.pw, undefined, '/r', undefined, undefined, [{ file: 'e2e/cart.spec.js', name: 'cart › adds (one)' }])
    const grep = /--grep-invert '(.*)'/.exec(pw.command)![1]
    const re = new RegExp(grep)
    expect(re.test('chromium e2e/cart.spec.js cart adds (one)')).toBe(true)
    expect(re.test('chromium e2e/cart.spec.js cart adds (one) @smoke @slow')).toBe(true)
    expect(re.test('chromium e2e/cart.spec.js cart adds (one) more')).toBe(false)
    expect(re.test('chromium e2e/cart.spec.js other adds (one)')).toBe(false)
  })

  it('uses run_except for a generic command, and refuses one without it or with single files', () => {
    const c = parseConfig('suites:\n  sh: { runner: command, run: "./t.sh", report: "r.xml", format: junit }\n  shx: { runner: command, run: "./t.sh", run_except: "./t.sh --skip {tests:%t} --names {tests}", report: "r.xml", format: junit }\n')
    const except = [{ file: 'a b.t', name: "it's fine" }]
    expect(() => resolveCommand('sh', c.suites.sh, undefined, '/r', undefined, undefined, except)).toThrow('needs run_except')
    expect(resolveCommand('shx', c.suites.shx, undefined, '/r', undefined, undefined, except).command).toBe(`./t.sh --skip 'a b.t:it'\\''s fine' --names 'it'\\''s fine'`)
    expect(() => resolveCommand('pw', cfg.suites.pw, undefined, '/r', ['e2e/a.spec.js'], undefined, except)).toThrow('runs the whole suite')
  })

  it('substitutes {report_dir} and applies variants', () => {
    expect(resolveCommand('gd', cfg.suites.gd, 'headless', '/r')).toEqual({ command: 'tests/run.sh --headless -r /r', report: '/r/results.xml', format: 'junit', env: {} })
  })
})

describe('execCommand', () => {
  it('hands the spawned process group leader to onSpawn, for the load sampler to attach to', async () => {
    const dir = tempDir()
    let pid = 0
    const r = await execCommand('echo $$ > leader', { cwd: dir, env: {}, timeoutSeconds: 10, logFile: path.join(dir, 'out.log'), onSpawn: (p) => (pid = p) })
    expect(r.exitCode).toBe(0)
    expect(pid).toBeGreaterThan(0)
    // The shell is the child itself, or /usr/bin/time's child, inside the group onSpawn named.
    expect(Number(readFileSync(path.join(dir, 'leader'), 'utf8'))).toBeGreaterThanOrEqual(pid)
  })

  it('stops every process a timed-out run started, even one in a session of its own', async () => {
    const dir = tempDir()
    const r = await execCommand("setsid sh -c 'echo $$ > server; exec sleep 60' & sleep 60", { cwd: dir, env: {}, timeoutSeconds: 1, logFile: path.join(dir, 'out.log') })
    expect(r.timedOut).toBe(true)
    const server = Number(readFileSync(path.join(dir, 'server'), 'utf8'))
    expect(server).toBeGreaterThan(0)
    // SIGTERM reaches it at the timeout; SIGKILL follows what is left.
    await new Promise((done) => setTimeout(done, 2500))
    expect(() => process.kill(server, 0)).toThrow()
  })

  it('finds a process’s descendants from a ps listing, whatever their group', () => {
    expect(descendants(10, [[10, 1], [11, 10], [12, 11], [13, 1], [14, 12]]).sort()).toEqual([11, 12, 14])
    expect(descendants(99, [[10, 1]])).toEqual([])
  })

  it('samples a run with fixture readers and stores the samples and the summary', async () => {
    const root = toyProject()
    const { config } = loadConfig(root)
    const store = new Store(root)
    const proc = { read: (rel: string) => (rel === 'pressure/cpu' ? 'some avg10=40.00 avg60=1 avg300=1 total=1' : null), pids: () => [] }
    const r = await runSuite(root, { ...config, load: { ...config.load, sample_ms: 100 } }, 'toy', store, { sampling: { proc, gpu: null } })
    expect(r.load?.metrics.psi_cpu).toMatchObject({ mean: 0.4, max: 0.4 })
    expect(store.samples(r.runId).length).toBe(r.load!.samples)
    expect(store.samples(r.runId).every((s) => s.psi_cpu === 0.4 && s.gpu_util === null)).toBe(true)
    store.close()
  })
})

describe('a suite with its own command', () => {
  const project = (suite: string) => {
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), `load: { sample_ms: 0 }\nsuites:\n  s: { runner: command, format: junit, ${suite} }\n`)
    return root
  }
  const run = async (root: string) => {
    const store = new Store(root)
    try {
      return await runSuite(root, loadConfig(root).config, 's', store)
    } finally {
      store.close()
    }
  }
  const XML = '<testsuite name="s"><testcase file="a_test" name="ok" time="0.1"/></testsuite>'

  it('runs the stop command after a timeout, and only then', async () => {
    const slow = project('run: "sleep 30", report: r.xml, timeout: 1, stop: "touch stopped"')
    expect((await run(slow)).status).toBe('timeout')
    expect(existsSync(path.join(slow, 'stopped'))).toBe(true)
    const quick = project(`run: "cp in.xml r.xml", report: r.xml, stop: "touch stopped"`)
    writeFileSync(path.join(quick, 'in.xml'), XML)
    expect((await run(quick)).status).toBe('passed')
    expect(existsSync(path.join(quick, 'stopped'))).toBe(false)
  })

  it('sets a worktree up once, never the project itself', async () => {
    const root = project('run: "cp in.xml r.xml", report: r.xml, setup: "echo x >> setups"')
    writeFileSync(path.join(root, 'in.xml'), XML)
    await run(root)
    expect(existsSync(path.join(root, 'setups'))).toBe(false)
    const tree = tempDir()
    writeFileSync(path.join(tree, 'in.xml'), XML)
    const store = new Store(root)
    for (let i = 0; i < 2; i++) expect((await runSuite(root, loadConfig(root).config, 's', store, { tree })).status).toBe('passed')
    expect(readFileSync(path.join(tree, 'setups'), 'utf8')).toBe('x\n')
    const bad = project('run: "true", report: r.xml, setup: "exit 4"')
    await expect(runSuite(bad, loadConfig(bad).config, 's', store, { tree: tempDir() })).rejects.toThrow(/setup failed \(exit 4\)/)
    store.close()
  })

  it('says when the stop command failed', async () => {
    const r = await run(project('run: "sleep 30", report: r.xml, timeout: 1, stop: "exit 3"'))
    expect(r.notes.join()).toContain("the suite's stop command failed (exit 3)")
  })

  it('does not read a report left by an earlier run', async () => {
    const root = project('run: "test ! -e in.xml || cp in.xml r.xml", report: r.xml')
    writeFileSync(path.join(root, 'in.xml'), XML)
    expect(await run(root)).toMatchObject({ status: 'passed', results: 1 })
    // The same text written again is a new report.
    expect(await run(root)).toMatchObject({ status: 'passed', results: 1 })
    rmSync(path.join(root, 'in.xml'))
    const r = await run(root)
    expect(r).toMatchObject({ status: 'error', results: 0 })
    expect(r.reportError).toContain('from an earlier run')
  })

  it('names files a container reports by the path in the suite directory', async () => {
    const root = project('run: "cp in.xml r.xml", report: r.xml')
    mkdirSync(path.join(root, 'tests'))
    writeFileSync(path.join(root, 'tests/a_test.php'), '')
    writeFileSync(path.join(root, 'in.xml'), '<testsuite name="s"><testcase file="/app/tests/a_test.php" name="ok" time="0.1"/><testcase file="/gone/b.php" name="b" time="0.1"/></testsuite>')
    await run(root)
    const store = new Store(root)
    expect(store.tests('s').map((t) => t.file).sort()).toEqual(['/gone/b.php', 'tests/a_test.php'])
    store.close()
  })
})

describe('runners bbyu starts by name', () => {
  const command = (suite: string, o: { files?: string[]; except?: { file: string; name: string }[]; template?: string } = {}) => {
    const c = parseConfig(`suites:\n  s: { ${suite} }\n`)
    return resolveCommand('s', c.suites.s!, undefined, '/r', o.files, undefined, o.except, o.template)
  }

  it('needs no command, report or format', () => {
    expect(command('runner: vitest')).toEqual({ command: 'npx vitest run --reporter=default --reporter=json --outputFile.json=/r/vitest.json', report: '/r/vitest.json', format: 'jest-json', env: {} })
    expect(command('runner: jest').command).toBe('npx jest --json --outputFile=/r/jest.json')
    expect(command('runner: phpunit')).toMatchObject({ command: 'vendor/bin/phpunit --log-junit /r/phpunit.xml', format: 'junit' })
    expect(command('runner: pytest')).toMatchObject({ command: 'pytest', report: '/r/pytest.xml', env: { PYTEST_ADDOPTS: expect.stringContaining('--junitxml=/r/pytest.xml') } })
  })

  it('puts files after the flags, and gives npm its separator', () => {
    expect(command('runner: jest, run: npm test', { files: ['a b.test.js'] }).command).toBe("npm test -- --json --outputFile=/r/jest.json 'a b.test.js'")
    expect(command('runner: jest, run: npm test -- --ci').command).toBe('npm test -- --ci --json --outputFile=/r/jest.json')
    expect(command('runner: node-test, run_files: "node --test {files}"', { files: ['x.js'] }).command).toMatch(/^node --test --test-reporter=.* x\.js$/)
    expect(command('runner: pytest, run: uv run pytest', { files: ['tests/test_a.py'] }).command).toBe('uv run pytest tests/test_a.py')
  })

  it('reaches pytest through a recipe, after the arguments the suite already sets', () => {
    const r = command('runner: pytest, run: just test, env: { PYTEST_ADDOPTS: "-x" }', { files: ['tests/test_a.py'] })
    expect(r.command).toBe('just test')
    expect(r.env.PYTEST_ADDOPTS).toMatch(/^-x -o junit_family=xunit1 --junitxml=\/r\/pytest\.xml tests\/test_a\.py$/)
  })

  it('writes the report into the mounted directory when the command starts a container', () => {
    const r = command('runner: pytest, run: docker compose run --rm app pytest', { files: ['tests/test_a.py'] })
    expect(r).toMatchObject({ report: '.bbyu/run/pytest.xml', env: {} })
    expect(r.command).toBe('docker compose run --rm app pytest -o junit_family=xunit1 --junitxml=.bbyu/run/pytest.xml tests/test_a.py')
  })

  it("leaves tests out with the runner's own flags, or asks for run_except", () => {
    const except = [{ file: 'tests/ATest.php', name: 'testOk' }]
    expect(command('runner: phpunit', { except }).command).toContain("--exclude-filter '/(^|\\\\)(ATest::testOk)$/'")
    expect(command('runner: vitest', { except: [{ file: 'a.test.ts', name: 'g › ok' }] }).command).toContain("--testNamePattern='^(?!\\s*(g( > | )ok)$)'")
    expect(command('runner: pytest', { except: [{ file: 't.py', name: 'TestB::test_x' }] }).command).toBe('pytest --deselect t.py::TestB::test_x')
    expect(() => command('runner: node-test', { except })).toThrow(/needs run_except/)
  })

  it('refuses a format the runner does not write', () => {
    expect(() => command('runner: vitest, format: junit')).toThrow(/vitest writes its own report; remove format/)
  })

  it('starts ExUnit through a recipe with a mix that adds the formatter', () => {
    const r = command('runner: exunit, run: just test', { files: ['test/a_test.exs'] })
    expect(r.command).toBe('just test')
    expect(r.env).toMatchObject({ BBYU_MIX_TEST_ARGS: 'test/a_test.exs', BBYU_JUNIT_OUT: '/r/exunit.xml', BBYU_EXUNIT_FORMATTER: EXUNIT_SHIM })
    expect(existsSync(path.join(r.env.PATH!.split(':')[0]!, 'mix'))).toBe(true)
    expect(() => command('runner: exunit, run: docker compose run app just test')).toThrow(/inside a container/)
  })
})
