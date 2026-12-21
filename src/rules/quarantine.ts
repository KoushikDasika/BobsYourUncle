import type { Node } from '../lang/treesitter.js'
import { calls, descendants, stringValue, type Call } from './syntax.js'
import { fileView } from './testview.js'
import type { ParsedFile } from './types.js'

/**
 * Quarantine marks in each ecosystem's own form (docs/FLAKINESS.md 7). ExUnit:
 * `@tag quarantine: "<ticket> until YYYY-MM-DD"`. Playwright: the tag
 * `@quarantine` with an annotation `{ type: 'quarantine', description:
 * '<ticket> until YYYY-MM-DD' }`. GdUnit4 has no tags: its entries live under
 * `quarantine:` in the suite's config. Pure: today's date comes from the caller.
 */

export type QuarantineForm = 'exunit' | 'playwright' | 'config'

export interface QuarantineMark {
  form: QuarantineForm
  file: string
  line: number
  /** The tests it covers, as the test view names them (the report's name). */
  tests: string[]
  ticket: string | null
  until: string | null
  /** The mark as written, for messages. */
  text: string
}

/** A mark with the suite it belongs to and what is wrong with it: what `bbyu check` lists. */
export interface Quarantine extends QuarantineMark {
  /** The suite whose tests the mark sits in; null outside every suite. */
  suite: string | null
  problem: QuarantineProblem | null
}

export interface QuarantineMarkAt extends QuarantineMark {
  node: Node
}

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** `BYU-12 until 2027-01-15`: the ticket before `until`, the date after it. */
export function parseQuarantine(text: string | null): { ticket: string | null; until: string | null } {
  const t = (text ?? '').trim()
  const m = /^(.*?)\s*\buntil\b\s*(\S*)\s*$/.exec(t)
  const ticket = (m ? m[1]! : t).trim()
  const until = m ? m[2]! : ''
  return { ticket: ticket || null, until: until || null }
}

/** A real calendar date in `YYYY-MM-DD`. */
export function isDate(s: string): boolean {
  if (!DATE.test(s)) return false
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
  return days !== undefined && d >= 1 && d <= days
}

export type QuarantineProblem = 'no-ticket' | 'no-date' | 'bad-date' | 'expired'

/** What is wrong with a mark, or null when it is valid. Expiry is checked only when `today` is given. */
export function quarantineProblem(m: Pick<QuarantineMark, 'ticket' | 'until'>, today?: string): QuarantineProblem | null {
  if (!m.ticket) return 'no-ticket'
  if (!m.until) return 'no-date'
  if (!isDate(m.until)) return 'bad-date'
  if (today && m.until < today) return 'expired'
  return null
}

/** Every quarantine mark in a test file. */
export function quarantineMarks(file: ParsedFile): QuarantineMarkAt[] {
  if (file.lang === 'elixir') return exunitMarks(file)
  if (file.lang === 'javascript') return playwrightMarks(file)
  return []
}

// ---------------------------------------------------------------- ExUnit

/** The `quarantine` argument of a tag attribute: its string, or '' for the bare atom; undefined when absent. */
function exunitValue(args: Node[]): { value: string; node: Node } | undefined {
  for (const a of args) {
    if (a.type === 'atom' && a.text === ':quarantine') return { value: '', node: a }
    if (a.type !== 'keywords') continue
    for (const p of a.namedChildren) {
      const key = p?.childForFieldName('key')?.text.replace(/:\s*$/, '').trim()
      if (p && key === 'quarantine') return { value: stringValue(p.childForFieldName('value')) ?? '', node: p }
    }
  }
  return undefined
}

function exunitMarks(file: ParsedFile): QuarantineMarkAt[] {
  const cases = fileView(file).cases.filter((c) => c.marks.has('tag:quarantine'))
  const out: QuarantineMarkAt[] = []
  for (const n of descendants(file.root, (x) => x.type === 'unary_operator' && /^@(tag|moduletag|describetag)\b/.test(x.text))) {
    const call = n.namedChildren[0]
    const name = call?.childForFieldName('target')?.text ?? call?.namedChildren[0]?.text ?? ''
    const args = call?.namedChildren.find((c) => c?.type === 'arguments')
    const hit = args ? exunitValue(args.namedChildren.filter(Boolean) as Node[]) : undefined
    if (!hit) continue
    const scope = n.parent
    const after = cases.filter((c) => c.node.startIndex > n.endIndex && (!scope || (c.node.startIndex >= scope.startIndex && c.node.endIndex <= scope.endIndex)))
    const tests = name === 'tag' ? after.slice(0, 1) : after
    out.push({ form: 'exunit', file: file.path, line: n.startPosition.row + 1, node: n, tests: tests.map((c) => c.name), ...parseQuarantine(hit.value), text: n.text.replace(/\s+/g, ' ') })
  }
  return out
}

// ---------------------------------------------------------------- Playwright

const PW_TEST = /^(test|it)(\.(only|skip|fixme|fail|slow))?$/
const PW_DESCRIBE = /^(test\.)?describe(\.(only|skip|fixme|serial|parallel)(\.only)?)?$/

function pairsOf(obj: Node | undefined): Map<string, Node> {
  const out = new Map<string, Node>()
  for (const p of obj?.type === 'object' ? obj.namedChildren : []) {
    const key = p?.type === 'pair' ? p.childForFieldName('key')?.text.replace(/['"`]/g, '') : undefined
    const value = p?.childForFieldName('value')
    if (key && value) out.set(key, value)
  }
  return out
}

const items = (n: Node | undefined) => (!n ? [] : n.type === 'array' ? (n.namedChildren.filter(Boolean) as Node[]) : [n])

/** The `quarantine` annotation's description, '' when the annotation has none, null when there is no such annotation. */
function annotation(details: Map<string, Node>): string | null {
  for (const a of items(details.get('annotation'))) {
    const p = pairsOf(a)
    if (stringValue(p.get('type')) === 'quarantine') return stringValue(p.get('description')) ?? ''
  }
  return null
}

function playwrightMarks(file: ParsedFile): QuarantineMarkAt[] {
  const view = fileView(file)
  const out: QuarantineMarkAt[] = []
  for (const c of calls(file.root, 'javascript')) {
    const callee = c.callee.replace(/\(\)$/, '')
    const isTest = PW_TEST.test(callee)
    if (!isTest && !PW_DESCRIBE.test(callee)) continue
    const title = stringValue(c.args[0]) ?? ''
    const details = pairsOf(c.args.length >= 3 ? c.args[1] : undefined)
    const tags = items(details.get('tag')).map((t) => stringValue(t) ?? '')
    const desc = annotation(details)
    if (!tags.includes('@quarantine') && !/(^|\s)@quarantine\b/.test(title) && desc === null) continue
    const body = lastFunction(c)
    const tests = view.cases.filter((t) => (isTest ? t.node.startIndex === c.node.startIndex : !!body && t.node.startIndex >= body.startIndex && t.node.endIndex <= body.endIndex))
    out.push({ form: 'playwright', file: file.path, line: c.node.startPosition.row + 1, node: c.node, tests: tests.map((t) => t.name), ...parseQuarantine(desc), text: `${callee}('${title}')` })
  }
  return out
}

function lastFunction(c: Call): Node | null {
  const last = c.args[c.args.length - 1]
  return last && /function|arrow_function/.test(last.type) ? last : null
}

// ---------------------------------------------------------------- matching

/**
 * True when a report's test (`file › name`, as `testKey` builds it) is one the
 * mark covers. Paths are matched by suffix, since reports name files relative
 * to the suite's directory or the runner's config.
 */
export function coversTest(m: Pick<QuarantineMark, 'form' | 'file' | 'tests'>, key: string): boolean {
  const [file, ...rest] = key.split(' › ')
  const name = rest.join(' › ').replace(/ \[[^\]]*\]$/, '')
  if (m.form === 'config') return m.tests.some((t) => t === key || t === name || t === file || key.startsWith(`${t} › `))
  const sameFile = !!file && (m.file === file || m.file.endsWith(`/${file}`) || file.endsWith(`/${m.file}`))
  return sameFile && m.tests.includes(name)
}

// ---------------------------------------------------------------- reports

const FIX: Record<QuarantineForm, string> = {
  exunit: 'Fix the flake and remove the tag, or write `@tag quarantine: "<ticket> until YYYY-MM-DD"` with the ticket that tracks the fix.',
  playwright: "Fix the flake and remove the tag, or give the test `annotation: { type: 'quarantine', description: '<ticket> until YYYY-MM-DD' }` beside `tag: '@quarantine'`.",
  config: 'Fix the flake and remove the entry, or give it `ticket:` and `until: YYYY-MM-DD`.',
}
const EXPIRED: Record<QuarantineForm, string> = {
  exunit: 'Fix the flake and remove the tag; renew `@tag quarantine:` only with a new date agreed on the ticket.',
  playwright: "Fix the flake and remove the tag; renew `annotation: { type: 'quarantine', ... }` only with a new date agreed on the ticket.",
  config: 'Fix the flake and remove the entry; renew its `ticket:` and `until:` only with a new date agreed on the ticket.',
}

const quote = (s: string) => `\`${s.length > 80 ? `${s.slice(0, 77)}...` : s}\``

/** The message and fix for a mark's problem. */
export function quarantineMessage(m: Pick<QuarantineMark, 'form' | 'text' | 'until'>, p: QuarantineProblem): { message: string; fix: string } {
  const what = quote(m.text)
  if (p === 'expired') return { message: `The quarantine ${what} expired on ${m.until}.`, fix: EXPIRED[m.form] }
  const message = p === 'no-ticket' ? `The quarantine ${what} names no ticket, so nobody owns the fix.` : p === 'no-date' ? `The quarantine ${what} has no expiry date, so it never ends.` : `The quarantine ${what} gives \`${m.until}\`, which is not a date (YYYY-MM-DD).`
  return { message, fix: FIX[m.form] }
}

/** The `quarantine` rule's reports for one file: a mark with no ticket or date, or one past `options.today`. */
export function quarantineReports(file: ParsedFile, options: Record<string, unknown>): { node: Node; message: string; fix: string }[] {
  const today = typeof options.today === 'string' ? options.today : undefined
  return quarantineMarks(file).flatMap((m) => {
    const p = quarantineProblem(m, today)
    return p ? [{ node: m.node, ...quarantineMessage(m, p) }] : []
  })
}
