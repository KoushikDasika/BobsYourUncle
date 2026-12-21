/**
 * `bbyu report` (PLAN 14.3): a gap as a standard, redacted GitHub issue. The
 * default prints it with a pre-filled link and sends nothing. `--open` opens
 * the link after asking; `--send` files it with `gh` after showing the exact
 * body and asking. These two are the only commands in bbyu that send
 * anything, and neither runs without a person: without a terminal they need
 * `--yes`.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { parseSource } from '../lang/source.js'
import { testCases } from '../rules/syntax.js'
import { Store } from '../store/db.js'
import { getGap, listGaps, markReported, type GapRow } from '../store/gaps.js'
import { buildIssue, commentBody, environmentOf, environmentWords, fixedWords, issueUrl, ownVersion, packageRepo, searchUrl, type Issue, type Snippet } from '../report/issue.js'
import { redactionContext } from '../report/redact.js'
import { UsageError, type Args } from './args.js'

export const REPORT_USAGE = `  report [<fingerprint>...] [--all] [--print | --open | --send] [--yes] [--include-snippet <finding id>...] [--note <text>] [--json]
                             a gap as a redacted GitHub issue. --print (the default) prints the
                             title, body and a pre-filled link, and sends nothing; --open opens the
                             link; --send files it with gh. Both ask first (--yes without a terminal).
                             --include-snippet adds the lines a finding flagged (at most 30)
`

export class ReportError extends Error {
  override name = 'ReportError'
}

type Io = { out: (s: string) => void; err: (s: string) => void }
type Exec = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string }

/** What `report` reaches outside itself; tests inject each. */
export interface ReportDeps {
  /** Runs `gh`. */
  run?: Exec
  /** Opens a link in the browser; false when none opened. */
  open?: (url: string) => boolean
  /** Asks a yes-or-no question of the person at the terminal. */
  ask?: (question: string) => Promise<boolean>
  /** A person is at a terminal. */
  isTTY?: boolean
}

const SNIPPET_MAX = 30
const RULE_KINDS = new Set(['rule-false-positive', 'rule-miss', 'fix-not-idiomatic', 'parse-error'])

const defaultRun: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000 })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.error ? r.error.message : (r.stderr ?? '') }
}

function defaultOpen(url: string): boolean {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]]
  const r = spawnSync(cmd as string, args as string[], { stdio: 'ignore', timeout: 15_000 })
  return !r.error && r.status === 0
}

function defaultAsk(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  return new Promise((resolve) => {
    rl.question(`${question} [y/N] `, (a) => {
      rl.close()
      resolve(/^y(es)?$/i.test(a.trim()))
    })
  })
}

/** The flagged lines of a finding: its test case when one holds the line, else from the line on; at most 30. */
export async function snippetOf(root: string, store: Store, id: string): Promise<Snippet> {
  const f = store.db.prepare('SELECT rule, file, line FROM findings WHERE id = ?').get(id) as { rule: string; file: string | null; line: number | null } | undefined
  if (!f) throw new ReportError(`no finding ${id}; bbyu findings lists them`)
  if (!f.file || !f.line) throw new ReportError(`finding ${id} names no line to include`)
  let text: string
  try {
    text = readFileSync(path.resolve(root, f.file), 'utf8')
  } catch {
    throw new ReportError(`finding ${id}: its file cannot be read now`)
  }
  const lines = text.split('\n')
  const parsed = await parseSource(f.file, text)
  const at = f.line - 1
  const tc = parsed ? testCases(parsed).find((c) => c.node.startPosition.row <= at && at <= c.node.endPosition.row) : undefined
  const from = tc ? tc.node.startPosition.row : at
  const to = tc ? tc.node.endPosition.row : Math.min(lines.length - 1, at + SNIPPET_MAX - 1)
  const all = lines.slice(from, to + 1)
  return { rule: f.rule, lang: parsed?.lang ?? '', lines: all.slice(0, SNIPPET_MAX), cut: all.length > SNIPPET_MAX }
}

/** The gaps to report: named ones, `--all` (open, most seen first, at most max_per_run), or each open one the person says yes to. */
async function chooseGaps(store: Store, config: BbyuConfig, o: { fps: string[]; all: boolean; json: boolean }, io: Io, deps: Required<ReportDeps>): Promise<GapRow[] | null> {
  if (o.fps.length) {
    return o.fps.map((fp) => {
      const g = getGap(store, fp)
      if (!g) throw new ReportError(`no gap ${fp}; bbyu gaps lists them`)
      if (g.state === 'dismissed') throw new ReportError(`gap ${fp} is dismissed for this repository`)
      return g
    })
  }
  const open = listGaps(store)
    .filter((g) => g.state === 'open')
    .sort((a, b) => b.count - a.count || (a.fingerprint < b.fingerprint ? -1 : 1))
  if (!open.length) {
    io.out('no open gaps to report (bbyu gaps; a reported gap is not offered again)\n')
    return null
  }
  if (o.all) {
    const max = config.feedback.max_per_run
    if (open.length > max) io.err(`bbyu report: ${open.length} open gaps; taking the ${max} seen most (feedback.max_per_run)\n`)
    return open.slice(0, max)
  }
  if (!deps.isTTY || o.json) {
    io.out(`${open.length} open gap${open.length === 1 ? '' : 's'}; name fingerprints, or give --all:\n${open.map((g) => `  ${g.fingerprint}  ×${g.count}`).join('\n')}\n`)
    return null
  }
  const out: GapRow[] = []
  for (const g of open) if (await deps.ask(`Report ${g.fingerprint} (seen ${g.count} time${g.count === 1 ? '' : 's'})?`)) out.push(g)
  return out
}

/** Snippets by the gap they belong to: a rule's finding goes with that rule's gap. */
async function snippets(root: string, store: Store, ids: string[], gaps: GapRow[]): Promise<Map<string, Snippet>> {
  const out = new Map<string, Snippet>()
  for (const id of ids) {
    const s = await snippetOf(root, store, id)
    const g = gaps.find((x) => RULE_KINDS.has(x.kind) && x.key.split(':')[0] === s.rule)
    if (!g) throw new ReportError(`finding ${id} is from ${s.rule}, and no gap being reported is about that rule`)
    out.set(g.fingerprint, s)
  }
  return out
}

function preview(io: Io, repo: string, issue: Issue) {
  const { url, cut } = issueUrl(repo, issue)
  io.out(`title: ${issue.title}\nlabels: ${issue.labels.join(', ')}\n\n${issue.body}\n`)
  io.out(`new issue: ${url}\n`)
  if (cut.length) io.out(`  the link is cut before ${cut.join(', ')}: too long for a URL; paste the rest from the body above\n`)
  io.out(`search first: ${searchUrl(repo, issue.fingerprint)}\n\n`)
}

/** File one issue with gh: a comment on an issue with the fingerprint, or a new issue. Returns the issue's address. */
export function sendIssue(repo: string, issue: Issue, run: Exec, gh = process.env.BBYU_GH ?? 'gh'): { url: string; action: 'created' | 'commented'; note?: string } {
  const found = run(gh, ['issue', 'list', '--repo', repo, '--state', 'all', '--search', `"${issue.fingerprint}" in:title`, '--json', 'number,title,url', '--limit', '20'])
  if (found.status !== 0) throw new ReportError(`gh could not search ${repo}: ${found.stderr.trim().split('\n')[0] ?? ''}`)
  let hits: { number: number; title: string; url: string }[]
  try {
    hits = JSON.parse(found.stdout || '[]')
  } catch {
    throw new ReportError('gh issue list did not return JSON')
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bbyu-report-'))
  try {
    const hit = hits.find((h) => h.title.startsWith(`[${issue.fingerprint}]`))
    if (hit) {
      writeFileSync(path.join(dir, 'comment.md'), commentBody(issue))
      const c = run(gh, ['issue', 'comment', String(hit.number), '--repo', repo, '--body-file', path.join(dir, 'comment.md')])
      if (c.status !== 0) throw new ReportError(`gh could not comment on ${hit.url}: ${c.stderr.trim().split('\n')[0] ?? ''}`)
      return { url: hit.url, action: 'commented' }
    }
    writeFileSync(path.join(dir, 'body.md'), issue.body)
    const create = (labels: string[]) => run(gh, ['issue', 'create', '--repo', repo, '--title', issue.title, '--body-file', path.join(dir, 'body.md'), ...labels.flatMap((l) => ['--label', l])])
    let c = create(issue.labels)
    let note: string | undefined
    // A label the repository does not have fails the whole create: file it without labels, and say so.
    if (c.status !== 0 && /label/i.test(c.stderr)) {
      c = create([])
      note = `${repo} lacks some of the labels (${issue.labels.join(', ')}): filed without labels`
    }
    if (c.status !== 0) throw new ReportError(`gh could not create the issue: ${c.stderr.trim().split('\n')[0] ?? ''}`)
    const url = c.stdout.trim().split('\n').at(-1) ?? ''
    return { url, action: 'created', ...(note ? { note } : {}) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

interface Mode {
  mode: 'print' | 'open' | 'send'
  yes: boolean
  json: boolean
}

function modeOf(args: Args): Mode {
  const modes = (['--print', '--open', '--send'] as const).filter((m) => args.flag(m))
  if (modes.length > 1) throw new UsageError('give one of --print, --open and --send')
  const mode = (modes[0]?.slice(2) ?? 'print') as Mode['mode']
  const json = args.flag('--json')
  if (json && mode !== 'print') throw new UsageError('--json goes with --print: it only drafts')
  return { mode, yes: args.flag('--yes'), json }
}

/** The issues for these gaps, each redacted against this project and machine. */
function buildIssues(root: string, store: Store, config: BbyuConfig, gaps: GapRow[], snips: Map<string, Snippet>, version: string, note: string | undefined): Issue[] {
  const own = ownVersion(version)
  return gaps.map((g) => {
    const env = environmentOf(root, config, g.stack)
    const ctx = redactionContext(root, store, config, [...fixedWords(), ...environmentWords(env), own, version])
    const snippet = snips.get(g.fingerprint)
    return buildIssue(g, env, own, ctx, { ...(snippet ? { snippet } : {}), ...(note ? { note } : {}) })
  })
}

const depsOf = (d: ReportDeps): Required<ReportDeps> => ({ run: d.run ?? defaultRun, open: d.open ?? defaultOpen, ask: d.ask ?? defaultAsk, isTTY: d.isTTY ?? !!(process.stdin.isTTY && process.stderr.isTTY) })

function draftJson(io: Io, repo: string, issues: Issue[]) {
  io.out(JSON.stringify(issues.map((i) => ({ fingerprint: i.fingerprint, title: i.title, labels: i.labels, sections: i.sections, body: i.body, url: issueUrl(repo, i).url, search: searchUrl(repo, i.fingerprint) })), null, 2) + '\n')
}

export async function reportCommand({ args, root, io, version }: { args: Args; root: string; io: Io; version: string }, injected: ReportDeps = {}): Promise<number> {
  const deps = depsOf(injected)
  const m = modeOf(args)
  const all = args.flag('--all')
  const snippetIds = args.opts('--include-snippet')
  const note = args.opt('--note')
  const fps = args.positionals()
  args.done(true)
  if (all && fps.length) throw new UsageError('give fingerprints or --all, not both')
  // Refuse before anything is read: without a person to ask, nothing leaves the machine.
  if (m.mode !== 'print' && !deps.isTTY && !m.yes) throw new ReportError(`--${m.mode} asks before anything leaves this machine, and there is no terminal to ask at: give --yes to ${m.mode === 'send' ? 'send' : 'open the link'} without asking`)
  const { config } = loadConfig(root)
  const repo = config.feedback.repo ?? packageRepo()
  if (!repo) throw new ReportError('no repository to report to: set feedback.repo (owner/name)')
  const store = new Store(root)
  try {
    const gaps = await chooseGaps(store, config, { fps, all, json: m.json }, io, deps)
    if (!gaps?.length) return 0
    const issues = buildIssues(root, store, config, gaps, await snippets(root, store, snippetIds, gaps), version, note)
    if (m.json) {
      draftJson(io, repo, issues)
      return 0
    }
    for (const [i, issue] of issues.entries()) {
      preview(io, repo, issue)
      if (m.mode === 'open') await openOne(io, repo, issue, m.yes, deps)
      if (m.mode === 'send') await sendOne(io, store, repo, issue, gaps[i]!, m.yes, deps)
    }
    return 0
  } finally {
    store.close()
  }
}

async function openOne(io: Io, repo: string, issue: Issue, yes: boolean, deps: Required<ReportDeps>) {
  if (!yes && !(await deps.ask(`Open the new-issue page for ${issue.fingerprint} on github.com/${repo}?`))) {
    io.out(`not opened: ${issue.fingerprint}\n`)
    return
  }
  if (!deps.open(issueUrl(repo, issue).url)) io.out('no browser opened: open the new-issue link above\n')
}

async function sendOne(io: Io, store: Store, repo: string, issue: Issue, gap: GapRow, yes: boolean, deps: Required<ReportDeps>) {
  if (!yes && !(await deps.ask(`Send ${issue.fingerprint}, exactly as shown above, to github.com/${repo} with gh?`))) {
    io.out(`not sent: ${issue.fingerprint}\n`)
    return
  }
  const r = sendIssue(repo, issue, deps.run)
  markReported(store, gap.fingerprint, r.url)
  if (r.note) io.out(`${r.note}\n`)
  io.out(`${r.action === 'created' ? 'filed' : 'commented on the existing issue'} for ${issue.fingerprint}: ${r.url}\n`)
}

/** One line for triage, doctor and the session start when gaps are open. */
export function reportHint(open: number): string | null {
  return open ? `${open} open gap${open === 1 ? '' : 's'}: bbyu report drafts an issue for each, and sends nothing unless you send it` : null
}
