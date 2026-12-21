/**
 * The standard issue for a gap (PLAN 14.3): fixed sections that the issue
 * form `.github/ISSUE_TEMPLATE/gap-report.yml` asks for one by one, a title
 * that starts with the fingerprint, and labels for kind and stack. Built only
 * from the gap record, bbyu's own version and this machine's platform, and
 * redacted before anyone sees it. Nothing here starts a process.
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BbyuConfig } from '../core/config.js'
import { GAP_KINDS, type GapKind } from '../core/gaps.js'
import { grammarDigest, type GrammarName } from '../lang/treesitter.js'
import type { GapRow } from '../store/gaps.js'
import { redact, Tokens, type RedactContext } from './redact.js'

/** The sections, in order: the form's field ids and labels are these. */
export const SECTIONS = [
  { id: 'fingerprint', label: 'Fingerprint' },
  { id: 'kind', label: 'Kind' },
  { id: 'version', label: 'bbyu version and commit' },
  { id: 'environment', label: 'Environment' },
  { id: 'what-happened', label: 'What happened' },
  { id: 'counts', label: 'Counts' },
  { id: 'expected', label: 'What was expected' },
  { id: 'evidence', label: 'Evidence' },
  { id: 'reproduce', label: 'Reproduce' },
  { id: 'notes', label: 'Notes from the reporter' },
] as const
export type SectionId = (typeof SECTIONS)[number]['id']

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** What each kind says, from the gap's key parts (bbyu's own words). */
interface KindText {
  title: (k: string[]) => string
  happened: (k: string[]) => string
  expected: (k: string[]) => string
  reproduce: (k: string[], snippet: boolean) => string
}

const KIND_TEXT: Record<GapKind, KindText> = {
  'unsupported-runner': {
    title: (k) => `unsupported runner: ${k[0]}`,
    happened: (k) => `bbyu found a test runner it cannot run or ingest: ${k[0]}.`,
    expected: (k) => `bbyu runs or ingests ${k[0]} suites, or says what to do with them.`,
    reproduce: (k) => `bbyu triage (or bbyu repo init) in a repository with a ${k[0]} suite.`,
  },
  'unsupported-language': {
    title: (k) => `no rules for ${k[0]} tests`,
    happened: (k) => `A whole-project lint counted test files in ${k[0]}, a language bbyu has no rules for.`,
    expected: (k) => `bbyu lints ${k[0]} tests, or says it does not.`,
    reproduce: (k) => `bbyu lint in a repository with ${k[0]} tests.`,
  },
  'parse-error': {
    title: (k) => `parse error in ${k[0]} (grammar ${k[1] ?? k[0]})`,
    happened: (k) => `A ${k[0]} file parsed with errors under the shipped grammar ${k[1] ?? k[0]}.`,
    expected: () => 'The shipped grammar parses valid code of the language.',
    reproduce: (k, snip) => (snip ? `bbyu lint on the snippet in Evidence, saved as a ${k[0]} test file.` : `bbyu lint on a ${k[0]} file with the construct the reporter describes.`),
  },
  'ingest-loss': {
    title: (k) => `${k[0]} report data not read: ${k.slice(1).join(' ')}`,
    happened: (k) => `A ${k[0]} report held data bbyu did not read (${k.slice(1).join(' ')}).`,
    expected: (k) => `bbyu reads every part of a ${k[0]} report that bears on time or outcome, or says what it skips.`,
    reproduce: (k) => `bbyu suite ingest of a ${k[0]} report written by the framework in Environment.`,
  },
  'axis-not-measured': {
    title: (k) => `A/B axis ${k[0]} not measured (${k[1] ?? 'unknown'})`,
    happened: (k) => `An A/B verdict was inconclusive because the ${k[0]} axis was not measured (${k[1] ?? 'unknown'}).`,
    expected: (k) => `bbyu ab measures ${k[0]} on this stack.`,
    reproduce: () => 'bbyu ab on the stack in Environment.',
  },
  'rule-false-positive': {
    title: (k) => `false positive: ${k[0]} (${k[1] ?? 'any'})`,
    happened: (k) => `Rule ${k[0]} reported a finding the reporter judged wrong.`,
    expected: (k) => `${k[0]} does not fire on this code.`,
    reproduce: (k, snip) => (snip ? `bbyu lint on the snippet in Evidence: ${k[0]} fires on it.` : `No snippet was included. The reporter can add one with bbyu gap report --include-snippet <finding id>.`),
  },
  'rule-miss': {
    title: (k) => `rule miss: ${k[0]} (${k[1] ?? 'any'})`,
    happened: (k) => `Rule ${k[0]} missed smells that bbyu gap selftest planted (recall under feedback.min_recall).`,
    expected: (k) => `${k[0]} finds the planted smell.`,
    reproduce: (k) => `bbyu gap selftest --target on ${k[1] ?? 'the stack in Environment'} tests.`,
  },
  'fix-not-idiomatic': {
    title: (k) => `fix not idiomatic: ${k[0]} (${k[1] ?? 'any'})`,
    happened: (k) => `The fix bbyu gives for ${k[0]} is not idiomatic in ${k[1] ?? 'this stack'}.`,
    expected: () => "The fix uses the stack's own construct.",
    reproduce: (k) => `bbyu finding explain ${k[0]}.`,
  },
  crash: {
    title: (k) => `crash: ${k[0]}`,
    happened: (k) => `bbyu threw ${k[0]}. The message is not sent: it can hold the project's names.`,
    expected: () => 'bbyu finishes, or reports an error it names.',
    reproduce: () => 'The command in Evidence, on the stack in Environment.',
  },
  slow: {
    title: (k) => `slow: ${k[0]}`,
    happened: (k) => `${k[0]} ran past its time budget.`,
    expected: () => 'It finishes within its budget.',
    reproduce: () => 'See Evidence.',
  },
  other: {
    title: () => 'recorded by hand',
    happened: () => 'Recorded by hand with bbyu gap add.',
    expected: () => 'See Notes from the reporter.',
    reproduce: () => 'See Notes from the reporter.',
  },
}

/** Every fixed word the sections use: no project string may remove one. */
export function fixedWords(): Set<string> {
  const k = ['x', 'y', 'z']
  const text = [
    ...SECTIONS.map((s) => s.label),
    ...Object.values(KIND_TEXT).flatMap((t) => [t.title(k), t.happened(k), t.expected(k), t.reproduce(k, true), t.reproduce(k, false)]),
    COUNTS_WORDS,
    NOTES_NONE,
    ...GAP_KINDS,
  ].join(' ')
  return new Set(text.split(/\s+/).map((w) => w.replace(/^[(`"']+|[).,:;`"']+$/g, '')).filter(Boolean))
}

const COUNTS_WORDS = 'occurrences first seen last seen files or runs affected not recorded by the gap record bbyu when last'
const NOTES_NONE = 'None. bbyu never sends its local note; write here what the maintainers should know.'

/** The framework, its version and the grammar, read from the project's files only. */
export interface Environment {
  os: string
  arch: string
  node: string
  framework: string | null
  frameworkVersion: string | null
  grammar: string | null
}

const VERSION = /^[~^>=<\s]*\d+(\.\d+){0,3}([-+.][0-9A-Za-z.]+)?$/
const clean = (v: string | undefined | null) => (v && VERSION.test(v.trim()) ? v.trim() : null)
const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8')
  } catch {
    return ''
  }
}

/** The stack a gap names, as a framework and the grammars that read it. */
const STACKS: Record<string, { framework: string; grammars: GrammarName[] }> = {
  elixir: { framework: 'ExUnit', grammars: ['elixir'] },
  exunit: { framework: 'ExUnit', grammars: ['elixir'] },
  gdscript: { framework: 'GdUnit4', grammars: ['gdscript'] },
  gdunit4: { framework: 'GdUnit4', grammars: ['gdscript'] },
  javascript: { framework: 'Playwright', grammars: ['javascript', 'typescript'] },
  typescript: { framework: 'Playwright', grammars: ['typescript'] },
  playwright: { framework: 'Playwright', grammars: ['javascript', 'typescript'] },
}

/** A framework's version from the files that pin it: Elixir in `.tool-versions` or `mix.exs`, GdUnit4's plugin.cfg, Playwright's installed package. */
function frameworkVersion(framework: string, dirs: string[]): string | null {
  for (const d of dirs) {
    if (framework === 'ExUnit') {
      const tv = /^elixir\s+(\S+)/m.exec(read(path.join(d, '.tool-versions')))?.[1]
      const mix = /elixir:\s*"([^"]+)"/.exec(read(path.join(d, 'mix.exs')))?.[1]
      const v = clean(tv?.replace(/-otp-\d+$/, '')) ?? clean(mix)
      if (v) return `Elixir ${v}`
    }
    if (framework === 'GdUnit4') {
      const v = clean(/^version\s*=\s*"([^"]+)"/m.exec(read(path.join(d, 'addons', 'gdUnit4', 'plugin.cfg')))?.[1])
      const godot = clean(/config\/features=PackedStringArray\("([\d.]+)"/.exec(read(path.join(d, 'project.godot')))?.[1])
      if (v || godot) return [v && `GdUnit4 ${v}`, godot && `Godot ${godot}`].filter(Boolean).join(', ')
    }
    if (framework === 'Playwright') {
      const pj = read(path.join(d, 'node_modules', '@playwright', 'test', 'package.json'))
      const v = clean(/"version"\s*:\s*"([^"]+)"/.exec(pj)?.[1])
      if (v) return `Playwright ${v}`
    }
  }
  return null
}

/** This machine and the gap's stack. The suites' directories are where a version is looked for. */
export function environmentOf(root: string, config: BbyuConfig, stack: string | null): Environment {
  const s = stack ? STACKS[stack] : undefined
  const dirs = [root, ...Object.values(config.suites).map((x) => path.resolve(root, x.cwd))]
  return {
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    node: process.version,
    framework: s?.framework ?? stack,
    frameworkVersion: s ? frameworkVersion(s.framework, [...new Set(dirs)]) : null,
    grammar: s ? s.grammars.map((g) => `tree-sitter-${g} ${grammarDigest(g)}`).join(', ') : null,
  }
}

/** The words of the environment line, which no project string may remove. */
export function environmentWords(e: Environment): string[] {
  return [e.os, os.platform(), os.release(), e.arch, e.node, e.framework, e.frameworkVersion, e.grammar].filter((x): x is string => !!x).flatMap((x) => [x, ...x.split(/[\s,]+/)])
}

function environmentText(e: Environment): string {
  return [
    `- OS: ${e.os} (${e.arch})`,
    `- Node: ${e.node}`,
    `- Framework: ${e.framework ?? 'none named'}${e.frameworkVersion ? ` (${e.frameworkVersion})` : e.framework ? ' (version not found in the project files)' : ''}`,
    `- Grammar: ${e.grammar ?? 'none'}`,
  ].join('\n')
}

/** bbyu's version, and its commit when it runs from a git checkout (read from .git, no process). */
export function ownVersion(version: string, root = OWN_ROOT): string {
  let dir = path.join(root, '.git')
  const file = read(dir)
  const m = /^gitdir:\s*(.+)$/m.exec(file)
  if (m) dir = path.resolve(root, m[1]!.trim())
  const head = read(path.join(dir, 'HEAD')).trim()
  let sha = /^[0-9a-f]{40}$/.test(head) ? head : ''
  const ref = /^ref: (.+)$/.exec(head)?.[1]
  if (ref) {
    const common = path.resolve(dir, read(path.join(dir, 'commondir')).trim() || '.')
    sha = read(path.join(dir, ref)).trim() || read(path.join(common, ref)).trim() || (new RegExp(`^([0-9a-f]{40}) ${ref}$`, 'm').exec(read(path.join(common, 'packed-refs')))?.[1] ?? '')
  }
  return `bbyu ${version}${/^[0-9a-f]{40}$/.test(sha) ? ` (commit ${sha.slice(0, 12)})` : ' (a release: no git checkout)'}`
}

export interface Snippet {
  /** The rule that flagged it. */
  rule: string
  /** Its language, for the code fence. */
  lang: string
  lines: string[]
  /** It was longer than 30 lines and was cut. */
  cut: boolean
}

export interface Issue {
  fingerprint: string
  title: string
  labels: string[]
  sections: Record<SectionId, string>
  /** As GitHub writes a submitted form: each section under a `###` heading. */
  body: string
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Render sections the way a submitted issue form reads. */
export function renderBody(sections: Record<SectionId, string>): string {
  return SECTIONS.map((s) => `### ${s.label}\n\n${sections[s.id] || '_No response_'}`).join('\n\n') + '\n'
}

/** The issue for a gap, redacted. A snippet, when given, is added after redaction: the reporter chose it and sees it. */
export function buildIssue(gap: GapRow, env: Environment, version: string, ctx: RedactContext, opts: { snippet?: Snippet; note?: string } = {}): Issue {
  const t = KIND_TEXT[gap.kind] ?? KIND_TEXT.other
  const key = gap.key.split(':')
  const tokens = new Tokens()
  const r = (s: string) => redact(s, ctx, tokens)
  const fingerprint = r(gap.fingerprint)
  const snip = opts.snippet
  const evidence = [gap.detail ? r(gap.detail) : 'No detail recorded.']
  if (snip) evidence.push('', `Snippet the reporter chose to include (flagged by ${snip.rule}${snip.cut ? '; cut at 30 lines' : ''}):`, '', '```' + snip.lang, ...snip.lines, '```')
  const sections: Record<SectionId, string> = {
    fingerprint: `\`${fingerprint}\``,
    kind: gap.kind,
    version: r(version),
    environment: r(environmentText(env)),
    'what-happened': r(t.happened(key)),
    counts: `${gap.count} occurrence${gap.count === 1 ? '' : 's'}; first seen ${day(gap.first_seen)}, last seen ${day(gap.last_seen)} (bbyu ${r(gap.bbyu_version)} when last seen). Files or runs affected: not recorded by the gap record.`,
    expected: r(t.expected(key)),
    evidence: evidence.join('\n'),
    reproduce: r(t.reproduce(key, !!snip)),
    notes: opts.note ? r(opts.note) : NOTES_NONE,
  }
  const title = `[${fingerprint}] ${r(t.title(key))}`.slice(0, 200)
  const labels = ['gap', `kind:${gap.kind}`, ...(gap.stack ? [`stack:${r(gap.stack)}`] : []), 'from-bbyu-report']
  return { fingerprint, title, labels, sections, body: renderBody(sections) }
}

/** A comment for an issue that already has this fingerprint: the new environment and counts. */
export function commentBody(issue: Issue): string {
  return [`Seen again by bbyu gap report.`, '', `### ${'bbyu version and commit'}`, '', issue.sections.version, '', '### Environment', '', issue.sections.environment, '', '### Counts', '', issue.sections.counts, ''].join('\n')
}

/** `owner/name` from package.json's repository, or null. */
export function packageRepo(root = OWN_ROOT): string | null {
  try {
    const pj = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { repository?: string | { url?: string } }
    const url = typeof pj.repository === 'string' ? pj.repository : pj.repository?.url
    const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url ?? '')
    return m ? `${m[1]}/${m[2]}` : null
  } catch {
    return null
  }
}

/** The longest new-issue link bbyu makes; GitHub answers 414 past its own limit. */
export const URL_MAX = 8000

/**
 * The new-issue link: the form `gap-report.yml`, the title and labels, and
 * each section in the form field of the same id. A link too long is cut at a
 * section boundary: later sections say where the rest is.
 */
export function issueUrl(repo: string, issue: Issue, max = URL_MAX): { url: string; cut: SectionId[] } {
  const base = `https://github.com/${repo}/issues/new?template=gap-report.yml&title=${encodeURIComponent(issue.title)}&labels=${encodeURIComponent(issue.labels.join(','))}`
  let url = base
  const cut: SectionId[] = []
  for (const s of SECTIONS) {
    const part = `&${s.id}=${encodeURIComponent(issue.sections[s.id])}`
    if (!cut.length && url.length + part.length <= max) url += part
    else {
      cut.push(s.id)
      const note = `&${s.id}=${encodeURIComponent(`(cut: too long for a link; bbyu gap report --print ${issue.fingerprint} prints it)`)}`
      if (url.length + note.length <= max) url += note
    }
  }
  return { url, cut }
}

/** Where a person can look for an issue with this fingerprint, open or closed. */
export function searchUrl(repo: string, fingerprint: string): string {
  return `https://github.com/${repo}/issues?q=${encodeURIComponent(`is:issue in:title "${fingerprint}"`)}`
}
