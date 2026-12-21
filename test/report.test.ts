import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { bbyu } from './helpers/cli.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'
import { Args } from '../src/cli/args.js'
import { runHook } from '../src/cli/hook.js'
import { reportCommand, type ReportDeps } from '../src/cli/report.js'
import { GAP_KINDS, makeGap, type GapKind } from '../src/core/gaps.js'
import { issueUrl, SECTIONS, type Issue } from '../src/report/issue.js'
import { Store } from '../src/store/db.js'
import { getGap, recordGaps } from '../src/store/gaps.js'

const FORMS = path.join(import.meta.dirname, '..', '.github', 'ISSUE_TEMPLATE')

/** A key in bbyu's words for each kind, as the places that record them write it. */
const KEYS: Record<GapKind, string[]> = {
  'unsupported-runner': ['pytest'],
  'unsupported-language': ['python'],
  'parse-error': ['elixir', 'elixir'],
  'ingest-loss': ['junit', 'element', '3fa2c1'],
  'axis-not-measured': ['K', 'mutate-error'],
  'rule-false-positive': ['sleep', 'elixir'],
  'rule-miss': ['sleep', 'elixir'],
  'fix-not-idiomatic': ['sleep', 'elixir'],
  crash: ['TypeError', 'a1b2c3d4e5'],
  slow: ['hook-post-tool'],
  other: ['manual', '0badc0de'],
}
const STACK: Partial<Record<GapKind, string>> = { 'parse-error': 'elixir', 'rule-false-positive': 'elixir', 'rule-miss': 'elixir', 'fix-not-idiomatic': 'elixir', 'unsupported-runner': 'pytest' }

const fp = (kind: GapKind) => `${kind}:${KEYS[kind].join(':')}`

/**
 * The toy project, full of canaries: a path and a test name in its store, a
 * branch, a remote, a suite and a profile name, an environment value, and
 * source text. Every gap's detail and note leak some of them, as an older or
 * buggier bbyu might.
 */
async function canaryProject(): Promise<{ root: string; canaries: string[] }> {
  const root = toyProject()
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })
  g('checkout', '-q', '-b', 'canary-branch-zq')
  g('remote', 'add', 'origin', 'git@github.com:canaryownerzq/canaryrepozq.git')
  renameSync(path.join(root, 'tests', 'math.tests'), path.join(root, 'tests', 'canaryfilezq.tests'))
  writeFileSync(path.join(root, 'tests', 'canaryfilezq.tests'), 'canarytestzq 5\nsubtracts 5\n')
  writeFileSync(path.join(root, 'src', 'canarysrczq.ex'), 'defmodule CanarySourceZq do\n  def secret, do: "canarysourcetextzq"\nend\n')
  appendFileSync(path.join(root, 'bbyu.config.yaml'), 'profiles:\n  canaryprofilezq: { cpus: 2 }\n')
  expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
  const leak = `${root}/tests/canaryfilezq.tests and lib/canarydirzq/cart.ex: canarytestzq on canary-branch-zq from git@github.com:canaryownerzq/canaryrepozq.git; profile canaryprofilezq; env canary-env-value-zq`
  const store = new Store(root)
  try {
    recordGaps(
      store,
      GAP_KINDS.map((k) => makeGap(k, KEYS[k], STACK[k] ?? null, `bbyu detail; ${leak}`, `local note canarynotezq ${leak}`)),
      '0.1.0',
    )
  } finally {
    store.close()
  }
  const canaries = ['canarydirzq', 'canaryfilezq', 'canarytestzq', 'canary-branch-zq', 'canaryownerzq', 'canaryrepozq', 'canaryprofilezq', 'canary-env-value-zq', 'canarynotezq', 'canarysrczq', 'CanarySourceZq', 'canarysourcetextzq', root, path.basename(root)]
  return { root, canaries }
}

/** Runners that fail the test if anything tries to start a process, open a browser or ask. */
const forbidden: Required<ReportDeps> = {
  run: () => {
    throw new Error('started a process')
  },
  open: () => {
    throw new Error('opened a browser')
  },
  ask: () => {
    throw new Error('asked at a terminal')
  },
  isTTY: false,
}

async function report(root: string, argv: string[], deps: ReportDeps = forbidden) {
  let out = ''
  let err = ''
  const code = await reportCommand({ args: new Args(argv), root, io: { out: (s) => (out += s), err: (s) => (err += s) }, version: '0.1.0' }, deps)
  return { code, out, err }
}

describe('bbyu gap report', () => {
  afterEach(() => {
    delete process.env.BBYU_CANARY
    vi.restoreAllMocks()
  })

  it('gives every kind the standard sections, a [fingerprint] title and labels, and the issue form asks for the same sections', async () => {
    const { root } = await canaryProject()
    const r = await report(root, ['--json', '--all'], forbidden)
    // --all takes at most feedback.max_per_run (5): name them instead to get all.
    expect(JSON.parse(r.out)).toHaveLength(5)
    const all = JSON.parse((await report(root, ['--json', ...GAP_KINDS.map(fp)])).out) as (Issue & { url: string; search: string })[]
    expect(all.map((i) => i.fingerprint)).toEqual(GAP_KINDS.map(fp))
    for (const issue of all) {
      const kind = issue.fingerprint.split(':')[0]
      expect(issue.title.startsWith(`[${issue.fingerprint}] `)).toBe(true)
      expect(issue.labels).toEqual(['gap', `kind:${kind}`, ...(STACK[kind as GapKind] ? [`stack:${STACK[kind as GapKind]}`] : []), 'from-bbyu-report'])
      const headings = [...issue.body.matchAll(/^### (.+)$/gm)].map((m) => m[1])
      expect(headings).toEqual(SECTIONS.map((s) => s.label))
      expect(issue.body).toContain(`### Kind\n\n${kind}\n`)
      expect(issue.body).toMatch(/### Environment\n\n- OS: \S+ .* \(\w+\)\n- Node: v\d+/)
      expect(issue.body).toMatch(/### bbyu version and commit\n\nbbyu 0\.1\.0 \(commit [0-9a-f]{12}\)/)
      expect(issue.url).toContain('/issues/new?template=gap-report.yml&title=')
      for (const s of SECTIONS) expect(issue.url).toContain(`&${s.id}=`)
      expect(issue.search).toBe(`https://github.com/KoushikDasika/BobsYourUncle/issues?q=${encodeURIComponent(`is:issue in:title "${issue.fingerprint}"`)}`)
    }
    const elixir = all.find((i) => i.fingerprint.startsWith('parse-error'))!
    expect(elixir.body).toMatch(/- Framework: ExUnit .*\n- Grammar: tree-sitter-elixir [0-9a-f]{10}/)
    // The form: one field for each section, with the same id and label, in the same order.
    const form = parseYaml(readFileSync(path.join(FORMS, 'gap-report.yml'), 'utf8')) as { name: string; description: string; body: { type: string; id?: string; attributes: { label?: string } }[] }
    expect(form.name.length).toBeGreaterThan(3)
    const fields = form.body.filter((b) => b.type !== 'markdown')
    expect(fields.map((f) => [f.id, f.attributes.label])).toEqual(SECTIONS.map((s) => [s.id, s.label]))
    for (const f of fields) expect(f.id).toMatch(/^[A-Za-z0-9_-]+$/)
    for (const name of ['rule-false-positive.yml', 'rule-miss.yml']) {
      const f = parseYaml(readFileSync(path.join(FORMS, name), 'utf8')) as { body: { type: string; id?: string }[]; labels: string[] }
      expect(f.body.filter((b) => b.type !== 'markdown').map((b) => b.id)).toEqual(['rule', 'stack', 'snippet', 'expected'])
      expect(f.labels).toContain(`kind:${name.replace('.yml', '')}`)
    }
    expect(parseYaml(readFileSync(path.join(FORMS, 'config.yml'), 'utf8'))).toMatchObject({ blank_issues_enabled: true, contact_links: [{ url: expect.stringContaining('docs/FEEDBACK.md') }] })
  })

  it('sends none of the project’s paths, test names, source, branch, remote, config or environment, for any kind', async () => {
    const { root, canaries } = await canaryProject()
    process.env.BBYU_CANARY = 'canary-env-value-zq'
    for (const kind of GAP_KINDS) {
      const r = await report(root, ['--print', fp(kind)])
      expect(r.code).toBe(0)
      for (const c of canaries) expect(r.out, `${kind} leaks ${c}`).not.toContain(c)
      expect(r.out).toContain('Evidence\n\nbbyu detail; ')
      expect(r.out).toContain('Notes from the reporter\n\nNone. bbyu never sends its local note')
    }
    // The person's own note goes in, redacted like the rest.
    const noted = await report(root, ['--print', fp('other'), '--note', `it broke on canary-branch-zq in ${root}/x.exs`])
    expect(noted.out).toMatch(/Notes from the reporter\n\nit broke on <redacted> in <file-\d+>\.exs\n/)
  })

  it('adds a snippet only for the finding named with --include-snippet, cut at 30 lines', async () => {
    const { root } = await canaryProject()
    mkdirSync(path.join(root, 'test'))
    const body = Array.from({ length: 40 }, (_, i) => `    assert step_${i}()`).join('\n')
    writeFileSync(path.join(root, 'test', 'long_test.exs'), `defmodule LongTest do\n  use ExUnit.Case\n\n  test "waits" do\n    Process.sleep(100)\n${body}\n  end\nend\n`)
    const store = new Store(root)
    store.db.prepare("INSERT INTO findings (id, rule, kind, subject, file, line, severity, message, first_seen, last_seen) VALUES ('bbyu-5ee9a', 'sleep', 'static', 'test/long_test.exs', 'test/long_test.exs', 5, 'high', 'a sleep', 1, 1)").run()
    store.close()
    const without = await report(root, ['--print', fp('rule-false-positive')])
    expect(without.out).not.toContain('Process.sleep')
    expect(without.out).toContain('No snippet was included')
    const r = await report(root, ['--print', fp('rule-false-positive'), '--include-snippet', 'bbyu-5ee9a'])
    expect(r.out).toContain('Snippet the reporter chose to include (flagged by sleep; cut at 30 lines):\n\n```elixir\n  test "waits" do\n    Process.sleep(100)\n')
    const fence = r.out.slice(r.out.indexOf('```elixir'))
    expect(fence.split('\n').slice(1, fence.split('\n').indexOf('```', 1))).toHaveLength(30)
    expect(r.out).toContain('bbyu lint on the snippet in Evidence: sleep fires on it.')
    // A snippet goes only with a gap about its rule.
    await expect(report(root, ['--print', fp('crash'), '--include-snippet', 'bbyu-5ee9a'])).rejects.toThrow(/finding bbyu-5ee9a is from sleep, and no gap being reported is about that rule/)
    await expect(report(root, ['--print', fp('crash'), '--include-snippet', 'bbyu-00000'])).rejects.toThrow(/no finding bbyu-00000/)
  })

  it('--print starts no process, opens nothing and asks nothing, and lists the open gaps without a terminal', async () => {
    const { root } = await canaryProject()
    const fetch = vi.spyOn(globalThis, 'fetch')
    const r = await report(root, [fp('crash')])
    expect(r.out).toContain(`title: [${fp('crash')}] crash: TypeError`)
    expect(r.out).toContain('new issue: https://github.com/KoushikDasika/BobsYourUncle/issues/new?template=gap-report.yml')
    expect(r.out).toContain('search first: https://github.com/KoushikDasika/BobsYourUncle/issues?q=')
    const list = await report(root, [])
    expect(list.out).toMatch(/^11 open gaps; name fingerprints, or give --all:\n {2}\S+ {2}×1/)
    expect(fetch).not.toHaveBeenCalled()
    // A person at a terminal is asked about each open gap.
    const asked: string[] = []
    const chosen = await report(root, [], { ...forbidden, isTTY: true, ask: async (q) => (asked.push(q), q.includes('crash')) })
    expect(asked).toHaveLength(11)
    expect(chosen.out).toContain(`title: [${fp('crash')}]`)
    expect(chosen.out.match(/^title: /gm)).toHaveLength(1)
  })

  it('cuts a link that is too long at a section boundary, and says so', async () => {
    const { root } = await canaryProject()
    const r = await report(root, ['--print', fp('crash'), '--note', 'word '.repeat(2000)])
    expect(r.out).toContain('  the link is cut before notes: too long for a URL; paste the rest from the body above')
    const link = /^new issue: (\S+)$/m.exec(r.out)![1]!
    expect(link.length).toBeLessThanOrEqual(8000)
    expect(decodeURIComponent(link)).toContain(`&notes=(cut: too long for a link; bbyu gap report --print ${fp('crash')} prints it)`)
    // A smaller limit cuts from that section on: never a section in half.
    const issue = JSON.parse((await report(root, ['--json', fp('crash')])).out)[0] as Issue
    const full = issueUrl('o/r', issue).url
    const { url, cut } = issueUrl('o/r', issue, full.length - 300)
    expect(url.length).toBeLessThanOrEqual(full.length - 300)
    expect(cut.length).toBeGreaterThan(0)
    expect(cut).toEqual(SECTIONS.map((s) => s.id).slice(SECTIONS.length - cut.length))
    for (const id of SECTIONS.map((s) => s.id).slice(0, SECTIONS.length - cut.length)) expect(url).toContain(`&${id}=${encodeURIComponent(issue.sections[id])}`)
  })

  it('--send creates one issue with gh, or comments on the one with the fingerprint, then marks the gap reported', async () => {
    const { root } = await canaryProject()
    const calls: string[][] = []
    let existing: { number: number; title: string; url: string }[] = []
    let bodyFile = ''
    const gh: Required<ReportDeps> = {
      ...forbidden,
      run: (cmd, args) => {
        calls.push([cmd, ...args])
        if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(existing), stderr: '' }
        const f = args[args.indexOf('--body-file') + 1]!
        bodyFile = readFileSync(f, 'utf8')
        return { status: 0, stdout: args[1] === 'create' ? 'https://github.com/KoushikDasika/BobsYourUncle/issues/41\n' : 'https://github.com/KoushikDasika/BobsYourUncle/issues/7#issuecomment-1\n', stderr: '' }
      },
    }
    const r = await report(root, ['--send', '--yes', fp('unsupported-runner')], gh)
    expect(r.out).toContain(`filed for ${fp('unsupported-runner')}: https://github.com/KoushikDasika/BobsYourUncle/issues/41`)
    expect(calls.map((c) => c.slice(1, 3))).toEqual([
      ['issue', 'list'],
      ['issue', 'create'],
    ])
    expect(calls[0]).toEqual(['gh', 'issue', 'list', '--repo', 'KoushikDasika/BobsYourUncle', '--state', 'all', '--search', `"${fp('unsupported-runner')}" in:title`, '--json', 'number,title,url', '--limit', '20'])
    const create = calls[1]!
    expect(create[create.indexOf('--title') + 1]).toBe(`[${fp('unsupported-runner')}] unsupported runner: pytest`)
    expect(create.filter((_, i) => create[i - 1] === '--label')).toEqual(['gap', 'kind:unsupported-runner', 'stack:pytest', 'from-bbyu-report'])
    expect(bodyFile).toContain('### Fingerprint\n\n`unsupported-runner:pytest`')
    const store = new Store(root)
    expect(getGap(store, fp('unsupported-runner'))).toMatchObject({ state: 'reported', issue_url: 'https://github.com/KoushikDasika/BobsYourUncle/issues/41' })
    store.close()
    expect((await bbyu(root, 'gaps')).stdout).toContain(`  ${fp('unsupported-runner')}  ×1`)
    expect((await bbyu(root, 'gaps')).stdout).toContain('    issue: https://github.com/KoushikDasika/BobsYourUncle/issues/41')
    // An issue with the fingerprint gets a comment, and nothing is created.
    calls.length = 0
    existing = [{ number: 7, title: `[${fp('crash')}] crash: TypeError`, url: 'https://github.com/KoushikDasika/BobsYourUncle/issues/7' }]
    const again = await report(root, ['--send', '--yes', fp('crash')], gh)
    expect(calls.map((c) => c[2])).toEqual(['list', 'comment'])
    expect(calls[1]!.slice(1, 6)).toEqual(['issue', 'comment', '7', '--repo', 'KoushikDasika/BobsYourUncle'])
    expect(bodyFile).toMatch(/^Seen again by bbyu gap report\.\n\n### bbyu version and commit\n\n.*\n\n### Environment\n\n- OS: [^]*### Counts\n\n1 occurrence; first seen/)
    expect(again.out).toContain(`commented on the existing issue for ${fp('crash')}: https://github.com/KoushikDasika/BobsYourUncle/issues/7`)
    // A reported gap is not offered again.
    existing = []
    calls.length = 0
    const rest = JSON.parse((await report(root, ['--json', '--all'])).out) as Issue[]
    expect(rest.map((i) => i.fingerprint)).not.toContain(fp('unsupported-runner'))
    expect(rest.map((i) => i.fingerprint)).not.toContain(fp('crash'))
  })

  it('files without labels the repository lacks, and says so', async () => {
    const { root } = await canaryProject()
    const creates: string[][] = []
    const r = await report(root, ['--send', '--yes', fp('slow')], {
      ...forbidden,
      run: (_cmd, args) => {
        if (args[1] === 'list') return { status: 0, stdout: '[]', stderr: '' }
        creates.push(args)
        return args.includes('--label') ? { status: 1, stdout: '', stderr: "could not add label: 'from-bbyu-report' not found" } : { status: 0, stdout: 'https://github.com/o/r/issues/3\n', stderr: '' }
      },
    })
    expect(creates).toHaveLength(2)
    expect(creates[1]).not.toContain('--label')
    expect(r.out).toContain('lacks some of the labels (gap, kind:slow, from-bbyu-report): filed without labels')
    // A gh that answers the search with something other than JSON files nothing.
    await expect(report(root, ['--send', '--yes', fp('crash')], { ...forbidden, run: () => ({ status: 0, stdout: 'not json', stderr: '' }) })).rejects.toThrow('gh issue list did not return JSON')
  })

  it('refuses --send and --open without a terminal unless --yes, and sends nothing', async () => {
    const { root } = await canaryProject()
    await expect(report(root, ['--send', fp('crash')])).rejects.toThrow(/--send asks before anything leaves this machine, and there is no terminal to ask at: give --yes/)
    await expect(report(root, ['--open', fp('crash')])).rejects.toThrow(/--open asks before anything leaves this machine/)
    // Through the CLI, with a gh that would leave a mark.
    const dir = tempDir('bbyu-gh-')
    const mark = path.join(dir, 'called')
    writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\ntouch ${JSON.stringify(mark)}\necho '[]'\n`)
    chmodSync(path.join(dir, 'gh'), 0o755)
    process.env.BBYU_GH = path.join(dir, 'gh')
    try {
      const r = await bbyu(root, 'report', '--send', fp('crash'))
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('give --yes')
      expect(existsSync(mark)).toBe(false)
    } finally {
      delete process.env.BBYU_GH
    }
    // A person who says no sends nothing; one who says yes to --open gets the browser.
    const no = await report(root, ['--send', fp('crash')], { ...forbidden, isTTY: true, ask: async () => false })
    expect(no.out).toContain(`not sent: ${fp('crash')}`)
    const opened: string[] = []
    const yes = await report(root, ['--open', fp('crash')], { ...forbidden, isTTY: true, ask: async () => true, open: (u) => (opened.push(u), false) })
    expect(opened).toHaveLength(1)
    expect(opened[0]).toContain('/issues/new?template=gap-report.yml')
    expect(yes.out).toContain('no browser opened: open the new-issue link above')
    const notOpened = await report(root, ['--open', fp('crash')], { ...forbidden, isTTY: true, ask: async () => false })
    expect(notOpened.out).toContain(`not opened: ${fp('crash')}`)
    expect((await bbyu(root, 'report', '--send', '--json', fp('crash'))).code).toBe(2)
    expect((await bbyu(root, 'report', '--print', '--send')).code).toBe(2)
    expect((await bbyu(root, 'report', '--all', fp('crash'))).code).toBe(2)
    expect((await bbyu(root, 'report', 'nope:x')).stderr).toContain('no gap nope:x')
  })

  it('says so when there is no open gap', async () => {
    const root = toyProject()
    expect((await bbyu(root, 'run', 'toy')).code).toBe(0)
    expect((await report(root, ['--all'])).out).toBe('no open gaps to report (bbyu gap list; a reported gap is not offered again)\n')
  })

  it('sends to feedback.repo when set', async () => {
    const { root } = await canaryProject()
    appendFileSync(path.join(root, 'bbyu.config.yaml'), 'feedback: { repo: someone/bbyu-fork }\n')
    expect((await report(root, ['--print', fp('crash')])).out).toContain('new issue: https://github.com/someone/bbyu-fork/issues/new?')
    // --all drafts at most feedback.max_per_run, the most frequent first, and says so.
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('feedback: { repo: someone/bbyu-fork }', 'feedback: { repo: someone/bbyu-fork, max_per_run: 2 }'))
    const capped = await report(root, ['--json', '--all'])
    expect(JSON.parse(capped.out)).toHaveLength(2)
    expect(capped.err).toContain('11 open gaps; taking the 2 seen most (feedback.max_per_run)')
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('feedback: { repo: someone/bbyu-fork, max_per_run: 2 }', 'feedback: { repo: null }'))
    expect((await report(root, ['--print', fp('crash')])).out).toContain('new issue: https://github.com/KoushikDasika/BobsYourUncle/issues/new?')
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('feedback: { repo: null }', 'feedback: { repo: not a repo }'))
    expect((await bbyu(root, 'report', fp('crash'))).stderr).toContain('feedback.repo: expected owner/name of a GitHub repository')
  })
})

describe('the hint about open gaps', () => {
  const HINT = /11 open gaps: bbyu gap report drafts an issue for each, and sends nothing unless you send it/

  it('ends bbyu repo doctor and bbyu triage when gaps are open', async () => {
    const { root } = await canaryProject()
    expect((await bbyu(root, 'doctor')).stdout.trimEnd().split('\n').at(-1)).toMatch(HINT)
    expect((await bbyu(root, 'triage')).stdout.trimEnd().split('\n').at(-1)).toMatch(/\d+ open gaps?: bbyu gap report drafts an issue for each/)
    expect((await bbyu(toyProject(), 'doctor')).stdout).not.toContain('bbyu gap report')
  })

  it('appears at session start at most once in feedback.nudge_days, and never with nudge off', async () => {
    const { root } = await canaryProject()
    const day = 86_400_000
    const at = (t: number) => runHook(root, 'session-start', 'claude', '{}', { now: () => t })
    expect(await at(1000 * day)).toMatch(HINT)
    expect(await at(1003 * day)).not.toMatch(HINT)
    expect(await at(1006.9 * day)).not.toMatch(HINT)
    expect(await at(1007 * day)).toMatch(HINT)
    appendFileSync(path.join(root, 'bbyu.config.yaml'), 'feedback: { nudge_days: 2 }\n')
    expect(await at(1008 * day)).not.toMatch(HINT)
    expect(await at(1009 * day)).toMatch(HINT)
    writeFileSync(path.join(root, 'bbyu.config.yaml'), readFileSync(path.join(root, 'bbyu.config.yaml'), 'utf8').replace('nudge_days: 2', 'nudge: off'))
    expect(await at(2000 * day)).not.toMatch(HINT)
  })
})
