import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HARNESSES, runHook, toolCall, type Harness, type HookDeps } from '../src/cli/hook.js'
import { bbyu } from './helpers/cli.js'
import { tempDir, tempRepo } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { snapshotCommit } from '../src/core/git.js'
import { holdSuite, suiteHolder } from '../src/runners/hold.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const HOOKS = path.join(REPO, 'test/fixtures/hooks')
const DIFFS = path.join(REPO, 'test/fixtures/diffs/elixir')
const TEST_FILE = 'test/my_app/cart_test.exs'
const CODE_FILE = 'lib/my_app/cart.ex'

const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
const diffFixture = (name: string) => readFileSync(path.join(DIFFS, `${name}.exs`), 'utf8')

function write(root: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), text)
  }
}

/** An Elixir project at its first commit, with an untracked scratch file the baseline must hold. */
function project(): string {
  const root = tempRepo()
  write(root, {
    'bbyu.config.yaml': 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n',
    [CODE_FILE]: 'defmodule MyApp.Cart do\n  def new, do: []\n  def add(cart, item, n), do: [{item, n} | cart]\n  def total(cart), do: Enum.sum(for {_, n} <- cart, do: n)\n  def count(cart), do: length(cart)\nend\n',
    'test/test_helper.exs': 'ExUnit.start()\n',
    [TEST_FILE]: diffFixture('base'),
  })
  g(root, 'add', '-A')
  g(root, 'commit', '-qm', 'base')
  write(root, { 'notes.txt': 'scratch, never committed\n' })
  return root
}

/** A recorded payload with this project's paths filled in. */
function payload(harness: Harness, file = TEST_FILE, root = ''): string {
  return readFileSync(path.join(HOOKS, `${harness}.post-tool.json`), 'utf8').replaceAll('{{root}}', root).replaceAll('{{file}}', file)
}

const hook = (root: string, event: string, harness: Harness, stdin = '{}') => bbyu.withStdin(root, stdin, 'hook', event, '--harness', harness)

describe('bbyu hook post-tool, per harness', () => {
  for (const harness of HARNESSES) {
    it(`${harness}: a recorded payload gives the expected envelope`, async () => {
      const root = project()
      expect((await hook(root, 'session-start', harness, JSON.stringify({ source: 'startup' }))).code).toBe(0)
      write(root, { [TEST_FILE]: diffFixture('assert-removed') })
      const r = await hook(root, 'post-tool', harness, payload(harness, TEST_FILE, root))
      expect(r).toEqual({ code: 0, stdout: readFileSync(path.join(HOOKS, `${harness}.post-tool.out`), 'utf8'), stderr: '' })
      // The same finding is said once.
      expect((await hook(root, 'post-tool', harness, payload(harness, TEST_FILE, root))).stdout).toBe('')
    })

    it(`${harness}: an edit to a non-test file prints nothing`, async () => {
      const root = project()
      await hook(root, 'session-start', harness)
      write(root, { [TEST_FILE]: diffFixture('assert-removed'), [CODE_FILE]: readFileSync(path.join(root, CODE_FILE), 'utf8') + '# touched\n' })
      expect(await hook(root, 'post-tool', harness, payload(harness, CODE_FILE, root))).toEqual({ code: 0, stdout: '', stderr: '' })
    })
  }
})

describe('bbyu hook', () => {
  it('reads the files an edit names from every harness, and knows when a shell command cannot say', () => {
    const patch = { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.exs\n+x\n*** Update File: b.exs\n*** Move to: c.exs\n*** Delete File: d.exs\n*** End Patch\n' } }
    expect(toolCall('codex', patch)).toEqual({ tool: 'apply_patch', files: ['a.exs', 'b.exs', 'c.exs', 'd.exs'] })
    expect(toolCall('codex', { tool_name: 'Bash', tool_input: { command: 'sed -i s/a/b/ test/x_test.exs' } })).toEqual({ tool: 'Bash', files: null })
    expect(toolCall('grok', { toolName: 'write', toolInput: { path: 'x.gd' } })).toEqual({ tool: 'write', files: ['x.gd'] })
    expect(toolCall('opencode', { tool: 'edit', args: { filePath: '/r/y.spec.ts' } })).toEqual({ tool: 'edit', files: ['/r/y.spec.ts'] })
    expect(toolCall('claude', { tool_name: 'NotebookEdit', tool_input: { notebook_path: 'n.ipynb' } })).toEqual({ tool: 'NotebookEdit', files: ['n.ipynb'] })
  })

  it('runs the guard after a shell command that changed a test, and ignores a read', async () => {
    const root = project()
    await hook(root, 'session-start', 'codex', JSON.stringify({ source: 'startup' }))
    write(root, { [TEST_FILE]: diffFixture('skip-added') })
    expect((await hook(root, 'post-tool', 'codex', JSON.stringify({ tool_name: 'Read', tool_input: { file_path: TEST_FILE } }))).stdout).toBe('')
    const r = await hook(root, 'post-tool', 'codex', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'sed -i ...' } }))
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toMatch(/^bbyu weakened skip-added test\/my_app\/cart_test\.exs:\d+: /)
  })

  it('says at most three lines, pointing at bbyu diff for the rest', async () => {
    const root = project()
    await hook(root, 'session-start', 'claude')
    const weak = 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  @tag :skip\n  test "totals the items" do\n    Process.sleep(100)\n  end\nend\n'
    write(root, { [TEST_FILE]: weak })
    const r = await hook(root, 'post-tool', 'claude', payload('claude', TEST_FILE, root))
    const lines = JSON.parse(r.stdout).hookSpecificOutput.additionalContext.split('\n') as string[]
    expect(lines).toHaveLength(3)
    expect(lines.every((l) => /^bbyu \S+ .+ Fix: /.test(l))).toBe(true)
    expect(lines[2]).toMatch(/\(and \d+ more: run `bbyu change diff`\)$/)
  })

  it('keeps the baseline across a resumed session and starts a new one on startup', async () => {
    const root = project()
    await hook(root, 'session-start', 'claude', JSON.stringify({ source: 'startup' }))
    const first = JSON.parse(readFileSync(path.join(root, '.bbyu/hook.json'), 'utf8')).baseline as string
    expect(g(root, 'show', `${first}:notes.txt`)).toBe('scratch, never committed')
    write(root, { [TEST_FILE]: diffFixture('assert-removed') })
    await hook(root, 'session-start', 'claude', JSON.stringify({ source: 'resume' }))
    expect(JSON.parse(readFileSync(path.join(root, '.bbyu/hook.json'), 'utf8')).baseline).toBe(first)
    await hook(root, 'session-start', 'claude', JSON.stringify({ source: 'startup' }))
    expect(JSON.parse(readFileSync(path.join(root, '.bbyu/hook.json'), 'utf8')).baseline).not.toBe(first)
    // The snapshot leaves the index, HEAD and refs as they were.
    expect(g(root, 'status', '--porcelain')).toBe(' M test/my_app/cart_test.exs\n?? notes.txt'.trim())
    expect(g(root, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main')
  })

  it('hands a slow guard to the background and delivers its notes at the next prompt', async () => {
    const root = project()
    await runHook(root, 'session-start', 'claude', '{}')
    write(root, { [TEST_FILE]: diffFixture('assert-removed') })
    const started: Harness[] = []
    const out = await runHook(root, 'post-tool', 'claude', payload('claude', TEST_FILE, root), { budgetMs: 0, background: (_r, h) => started.push(h) })
    expect(out).toBe('')
    expect(started).toEqual(['claude'])
    expect(await runHook(root, 'guard', 'claude', '')).toBe('')
    const next = await runHook(root, 'prompt-submit', 'claude', '{}')
    expect(JSON.parse(next)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: expect.stringMatching(/^bbyu weakened assert-removed test\/my_app\/cart_test\.exs:6: /) } })
    expect(await runHook(root, 'prompt-submit', 'claude', '{}')).toBe('')
  })

  it('caps what the background guard left at three lines too', async () => {
    const root = project()
    await runHook(root, 'session-start', 'claude', '{}')
    write(root, { [TEST_FILE]: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  @tag :skip\n  test "totals the items" do\n    Process.sleep(100)\n  end\nend\n' })
    await runHook(root, 'post-tool', 'claude', payload('claude', TEST_FILE, root), { budgetMs: 0, background: () => {} })
    await runHook(root, 'guard', 'claude', '')
    const lines = JSON.parse(await runHook(root, 'prompt-submit', 'claude', '{}')).hookSpecificOutput.additionalContext.split('\n') as string[]
    expect(lines).toHaveLength(3)
    expect(lines[2]).toMatch(/\(and \d+ more: run `bbyu change diff`\)$/)
  })

  it('snapshots a repository that has no commit yet', () => {
    const root = tempDir()
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
    write(root, { 'test/a_test.exs': 'x\n' })
    const sha = snapshotCommit(root, path.join(root, 'scratch.index'))!
    expect(g(root, 'show', `${sha}:test/a_test.exs`)).toBe('x')
    expect(g(root, 'rev-list', '--parents', '-n', '1', sha)).toBe(sha)
    expect(existsSync(path.join(root, 'scratch.index'))).toBe(false)
    expect(snapshotCommit(tempDir(), path.join(root, 'other.index'))).toBeNull()
  })

  it('takes a snapshot at turn end and prints nothing', async () => {
    const root = project()
    await hook(root, 'session-start', 'codex')
    expect(await hook(root, 'turn-end', 'codex', JSON.stringify({ stop_hook_active: false }))).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(JSON.parse(readFileSync(path.join(root, '.bbyu/hook.json'), 'utf8')).turn).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe('bbyu hook turn-end: a background flake hunt of the changed tests', () => {
  const state = (root: string) => JSON.parse(readFileSync(path.join(root, '.bbyu/hook.json'), 'utf8'))
  const context = (out: string) => (out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : '')

  /** The toy project with a session started, and the hunts the hook would start. */
  async function session(load = 0) {
    const root = toyProject()
    await runHook(root, 'session-start', 'claude', JSON.stringify({ source: 'startup' }))
    const started: Harness[] = []
    const deps: HookDeps = { load: () => load, hunt: (_r, h) => started.push(h) }
    return { root, started, deps }
  }

  it('starts one hunt after a change to a test file, and none after a change to code only', async () => {
    const { root, started, deps } = await session()
    write(root, { 'src/extra.js': 'export const x = 1\n' })
    await runHook(root, 'turn-end', 'claude', '{}', deps)
    expect(started).toEqual([])
    write(root, { 'tests/new.tests': 'fresh 5\n' })
    expect(await runHook(root, 'turn-end', 'claude', '{}', deps)).toBe('')
    expect(started).toEqual(['claude'])
    expect(state(root).hunts).toEqual([{ suite: 'toy', files: ['tests/new.tests'] }])
    // A turn that ends before the hunt picked up its files adds to it rather than starting a second.
    write(root, { 'tests/other.tests': 'other 5\n' })
    await runHook(root, 'turn-end', 'claude', '{}', deps)
    expect(started).toEqual(['claude'])
    expect(state(root).hunts).toEqual([{ suite: 'toy', files: ['tests/new.tests', 'tests/other.tests'] }])
  })

  it('above ab.max_load starts no hunt, and the next prompt says why in one line', async () => {
    const { root, started, deps } = await session(5000)
    write(root, { 'tests/new.tests': 'fresh 5\n' })
    await runHook(root, 'turn-end', 'claude', '{}', deps)
    expect(started).toEqual([])
    expect(context(await runHook(root, 'prompt-submit', 'claude', '{}'))).toBe('bbyu flake hunt not started on 1 changed test file: host load 5000.0 is above ab.max_load 1000')
  })

  it('while another bbyu process holds the suite starts no hunt, and says so', async () => {
    const { root, started, deps } = await session()
    const release = holdSuite(root, 'toy')
    write(root, { 'tests/new.tests': 'fresh 5\n' })
    await runHook(root, 'turn-end', 'claude', '{}', deps)
    release()
    expect(started).toEqual([])
    expect(context(await runHook(root, 'prompt-submit', 'claude', '{}'))).toBe(`bbyu flake hunt not started on 1 changed test file: another bbyu process holds suite toy (pid ${process.pid})`)
    expect(suiteHolder(root, 'toy')).toBeNull()
  })

  it('a hold whose process is gone counts for nothing', () => {
    const root = tempDir()
    mkdirSync(path.join(root, '.bbyu/holds'), { recursive: true })
    writeFileSync(path.join(root, '.bbyu/holds/toy.999999999.1'), '')
    expect(suiteHolder(root, 'toy')).toBeNull()
    expect(existsSync(path.join(root, '.bbyu/holds/toy.999999999.1'))).toBe(false)
  })

  it('the background hunt leaves at most three lines for the next prompt, each with the class, the repro id and the fix', async () => {
    const { root, started, deps } = await session()
    write(root, { 'bbyu.config.yaml': readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8') + 'flake: { reps: 2, hook_budget_s: 120 }\n' })
    write(root, { 'tests/z_self.tests': 'one 5 self:a\ntwo 5 self:b\nthree 5 self:c\nfour 5 self:d\n' })
    // A run reports the new file's tests, so each is its own target; unreported, the file is one.
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    await runHook(root, 'turn-end', 'claude', '{}', deps)
    expect(started).toEqual(['claude'])
    expect(await runHook(root, 'hunt', 'claude', '')).toBe('')
    expect(state(root).hunts).toEqual([])
    const lines = context(await runHook(root, 'prompt-submit', 'claude', '{}')).split('\n')
    expect(lines).toHaveLength(3)
    for (const l of lines) expect(l).toMatch(/^bbyu flaky self-pollution tests\/z_self\.tests › \w+: fails 2\/2 under .+; repro: bbyu flake repro bbyu-[0-9a-f]+\. Fix: Restore /)
    expect(lines[2]).toMatch(/\(and 1 more: run `bbyu change diff`\)$/)
    // Said once: nothing waits for the prompt after.
    expect(await runHook(root, 'prompt-submit', 'claude', '{}')).toBe('')
  })

  it('a hunt that fails is logged, and the hook still says nothing', async () => {
    const { root, deps } = await session()
    const config = readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('--only {files}"\n    run_except', '--no-report --only {files}"\n    run_except')
    write(root, { 'bbyu.config.yaml': config, 'tests/new.tests': 'fresh 5\n' })
    await runHook(root, 'turn-end', 'claude', '{}', deps)
    expect(await runHook(root, 'hunt', 'claude', '')).toBe('')
    expect(readFileSync(path.join(root, '.bbyu/hook-error.log'), 'utf8')).toMatch(/hunt toy: .*produced no report/)
    expect(await runHook(root, 'prompt-submit', 'claude', '{}')).toBe('')
  })

  it('without a session start, or with no store, hunts nothing and exits 0', async () => {
    const root = toyProject()
    write(root, { 'tests/new.tests': 'fresh 5\n' })
    const started: Harness[] = []
    expect(await runHook(root, 'turn-end', 'claude', '{}', { load: () => 0, hunt: (_r, h) => started.push(h) })).toBe('')
    expect(started).toEqual([])
    expect(await hook(root, 'hunt', 'claude')).toEqual({ code: 0, stdout: '', stderr: '' })
  })
})

describe('bbyu hook never fails the agent', () => {
  afterEach(() => {
    vi.doUnmock('../src/rules/registry.js')
    vi.resetModules()
  })

  it('exits 0 with nothing to say when the store is missing', async () => {
    const root = project()
    expect(existsSync(path.join(root, '.bbyu'))).toBe(false)
    write(root, { [TEST_FILE]: diffFixture('assert-removed') })
    for (const event of ['post-tool', 'prompt-submit', 'turn-end']) {
      expect(await hook(root, event, 'claude', payload('claude', TEST_FILE, root))).toEqual({ code: 0, stdout: '', stderr: '' })
    }
  })

  it('exits 0 with nothing to say when the config is broken, and logs why', async () => {
    const root = project()
    write(root, { 'bbyu.config.yaml': 'suites: [unclosed\n' })
    expect(await hook(root, 'session-start', 'claude')).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(readFileSync(path.join(root, '.bbyu/hook-error.log'), 'utf8')).toMatch(/session-start: /)
    expect(await hook(root, 'post-tool', 'claude', payload('claude', TEST_FILE, root))).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  it('exits 0 with nothing to say when a rule throws, and logs why', async () => {
    vi.resetModules()
    vi.doMock('../src/rules/registry.js', async (original) => {
      const m = await original<typeof import('../src/rules/registry.js')>()
      return { ...m, IMPLS: m.IMPLS.map((i) => ({ ...i, check: () => { throw new Error('a rule blew up') } })) }
    })
    const { main } = await import('../src/cli/main.js')
    const run = async (root: string, event: string, stdin: string) => {
      let stdout = ''
      const code = await main(['hook', event, '--harness', 'claude'], { cwd: root, io: { out: (s) => (stdout += s), err: () => {} }, stdin: async () => stdin })
      return { code, stdout }
    }
    const root = project()
    await run(root, 'session-start', '{}')
    write(root, { [TEST_FILE]: diffFixture('assert-removed') })
    expect(await run(root, 'post-tool', payload('claude', TEST_FILE, root))).toEqual({ code: 0, stdout: '' })
    expect(readFileSync(path.join(root, '.bbyu/hook-error.log'), 'utf8')).toContain('a rule blew up')
  })

  it('exits 0 on an unknown event, an unknown harness, a missing value and stdin that is not JSON', async () => {
    const root = project()
    expect(await bbyu.withStdin(root, '{}', 'hook', 'nope', '--harness', 'claude')).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(await bbyu.withStdin(root, '{}', 'hook', 'post-tool', '--harness', 'vim')).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(await bbyu.withStdin(root, '{}', 'hook', 'post-tool', '--harness')).toEqual({ code: 0, stdout: '', stderr: '' })
    expect((await bbyu.withStdin(root, 'not json', 'hook', 'session-start', '--harness', 'claude')).code).toBe(0)
  })
})

describe('bbyu prime', () => {
  it('lists the suites, the rules, the findings and the tests that reach the named files', async () => {
    const root = project()
    const r = await bbyu(root, 'prime', '--files', CODE_FILE, 'lib/none.ex')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('  unit (exunit): no runs yet\n')
    expect(r.stdout).toMatch(/\n {2}error: .*\bsleep\b/)
    expect(r.stdout).toContain('findings: none open\n')
    expect(r.stdout).toContain(`  ${CODE_FILE}: ${TEST_FILE}\n  lib/none.ex: none found\n`)
    expect((await bbyu(root, 'prime', 'x')).code).toBe(2)
  })

  it('names the cause classes seen with their counts and fixes, the open quarantines with days left, and the detection floor', async () => {
    const root = toyProject()
    const until = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)
    const config = readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('    timeout: 60\n', `    timeout: 60\n    quarantine:\n      - { test: 'tests/z_self.tests › two', ticket: T-9, until: ${until} }\n`)
    write(root, { 'bbyu.config.yaml': config + 'flake: { reps: 2 }\n', 'tests/z_self.tests': 'one 5 self:a\ntwo 5 self:b\n' })
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    expect((await bbyu(root, 'flake', 'hunt', '--tests', 'tests/z_self.tests')).code).toBe(0)
    const r = await bbyu(root, 'prime')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('flakes (cause classes seen here, and the fix for each):\n  toy: self-pollution 2: Restore what the test changes in its teardown')
    expect(r.stdout).toMatch(/\n {2}toy: \d+ runs? of \d+ tests?.*would have shown|\n {2}toy: \d+ runs? of \d+ tests?; no code tree was run twice/)
    expect(r.stdout).toContain(`quarantines: 1 open (they still run; their failures do not fail the gate)\n  toy: tests/z_self.tests › two (bbyu.config.yaml) T-9, 10 days to expiry\n`)
    const empty = await bbyu(project(), 'prime')
    expect(empty.stdout).toContain('flakes: no runs recorded yet\nquarantines: none open\n')
  })

  it('says when no suite is configured', async () => {
    const root = tempRepo()
    // With neither a config nor a store, prime only points at triage (tested in triage.test.ts).
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites: {}\n')
    expect((await bbyu(root, 'prime')).stdout).toContain('\nsuites:\n  none configured (bbyu repo init)\nbudgets: ')
  })

  it('shows measured cost and top findings once the store has them', async () => {
    const root = project()
    write(root, { 'report.xml': '<?xml version="1.0"?>\n<testsuites><testsuite name="unit" tests="2"><testcase name="test totals the items" classname="MyApp" file="test/my_app/cart_test.exs" time="0.4"/><testcase name="test rejects a negative quantity" classname="MyApp" file="test/my_app/cart_test.exs" time="1.6"/></testsuite></testsuites>\n' })
    await bbyu(root, 'ingest', 'report.xml', '--suite', 'unit', '--format', 'junit')
    write(root, { 'test/my_app/slow_test.exs': 'defmodule MyApp.SlowTest do\n  use ExUnit.Case, async: true\n\n  test "waits" do\n    Process.sleep(100)\n    assert true\n  end\nend\n' })
    await bbyu(root, 'scan')
    const r = await bbyu(root, 'prime')
    expect(r.stdout).toContain('  unit (exunit): 2 tests, 2.0 s; slowest 1% hold 80% of the time; slowest test/my_app/cart_test.exs › test rejects a negative quantity 1.6 s\n')
    expect(r.stdout).toMatch(/findings: \d+ open, \d+ new since the baseline\n {2}bbyu-[0-9a-f]{5} high sleep test\/my_app\/slow_test\.exs:5/)
  })
})
