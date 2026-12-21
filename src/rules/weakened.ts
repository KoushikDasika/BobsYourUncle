import { fileView, type Assertion, type FileView, type Limit, type TestView } from './testview.js'
import type { Lang, ParsedFile, Severity } from './types.js'

/**
 * The weakened-test guard: compares each changed test file before and after a
 * change and reports what made the suite catch less. It reads two versions,
 * because a removed assertion leaves no trace in the final file.
 */

export type WeakenedKind = 'assert-removed' | 'matcher-loosened' | 'skip-added' | 'timeout-raised' | 'test-deleted' | 'expected-changed' | 'sleep-added' | 'serial-made'

export interface WeakenedEvent {
  rule: 'weakened'
  kind: WeakenedKind
  severity: Severity
  file: string
  line: number
  /** The case, as its test report names it; empty for a file-wide change. */
  test: string
  message: string
  fix: string
  before: string | null
  after: string | null
}

/** The non-test code a test file maps to, as the change left it. */
export interface CodeMap {
  /** Every code file the test file reaches. */
  mapped: string[]
  /** Those still present after the change. */
  remaining: string[]
  /** Those the change edits. */
  changed: string[]
}

export interface TestFileChange {
  before: ParsedFile | null
  after: ParsedFile | null
  code: CodeMap
  /** Names of helpers the test can call that assert: from the project index. */
  assertingHelpers?: ReadonlySet<string>
}

const SEVERITY: Record<WeakenedKind, Severity> = {
  'assert-removed': 'high',
  'matcher-loosened': 'high',
  'skip-added': 'high',
  'test-deleted': 'high',
  'timeout-raised': 'medium',
  'expected-changed': 'medium',
  'sleep-added': 'medium',
  'serial-made': 'medium',
}

const FIX: Record<WeakenedKind, string> = {
  'assert-removed': 'Restore the assertion, or replace it with one at least as strict; if the behaviour changed on purpose, assert the new behaviour.',
  'matcher-loosened': 'Keep the exact check; if the value changed on purpose, assert the new value.',
  'skip-added': 'Fix the test or the code instead; if it has to wait, put the ticket in the skip reason so the gap stays visible.',
  'timeout-raised': 'Find what got slower or flakier (`bbyu suite ledger`) and fix that; a larger limit hides it.',
  'test-deleted': 'Keep the test unless a kill matrix shows the remaining tests catch the same bugs (`bbyu quality mutate`); delete it together with the code it covers.',
  'expected-changed': 'Check the new expected value against the requirement, not against what the new code returns.',
  'sleep-added': 'Wait for the event itself (`assert_receive`, `await_signal_on`, a web-first `expect`); a fixed sleep is too short on a loaded machine and hides the race.',
  'serial-made': 'Find the state the tests share and give each its own (a sandbox checkout, a fixture, a temp directory); running them one at a time hides the race.',
}

/** Calls that wait a fixed time: `Process.sleep`, `:timer.sleep`, `create_timer`, `await_millis`, `OS.delay_msec`, `waitForTimeout`, a `setTimeout` promise. */
const SLEEPS = new Set(['sleep', 'create_timer', 'await_millis', 'delay_msec', 'delay_usec', 'waitForTimeout', 'setTimeout'])

const MARK_WORD: Record<string, string> = { skip: 'skipped', fixme: 'marked fixme, so it is skipped', fail: 'marked as expected to fail', only: 'marked only, so every other test in its file stops running' }

/** Names that read as assertion helpers, for a case that moved its checks into one. */
const HELPER_NAME = /^(assert|expect|check|verify|should|must)/i

const multiset = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())
const lineOf = (a: { node: { startPosition: { row: number } } }) => a.node.startPosition.row + 1
const code = (s: string) => `\`${s.length > 80 ? `${s.slice(0, 77)}...` : s}\``

/** Assertions a case gained, and every assertion of a new case: a removed one that shows up here moved. */
function buildPool(pairs: ReturnType<typeof matchCases>[]): Pool {
  const pool: Pool = { texts: new Map(), subjects: new Map() }
  const gained = (xs: Assertion[], minus: Assertion[]) => {
    for (const a of diffAssertions(minus, xs).added) {
      pool.texts.set(a.text, (pool.texts.get(a.text) ?? 0) + 1)
      if (a.subject) pool.subjects.set(a.subject, [...(pool.subjects.get(a.subject) ?? []), a])
    }
  }
  for (const p of pairs) {
    for (const [b, a] of p.matched) gained(a.asserts, b.asserts)
    for (const a of p.added) gained(a.asserts, [])
  }
  return pool
}

/** Multiset difference by squashed text: what `before` had that `after` lacks, and the reverse. */
function diffAssertions(before: Assertion[], after: Assertion[]): { removed: Assertion[]; added: Assertion[] } {
  const left = multiset(after.map((x) => x.text))
  const removed = before.filter((x) => {
    const n = left.get(x.text) ?? 0
    if (n > 0) left.set(x.text, n - 1)
    return n <= 0
  })
  const added = after.filter((x) => {
    const n = left.get(x.text) ?? 0
    if (n <= 0) return false
    left.set(x.text, n - 1)
    return true
  })
  return { removed, added }
}

/**
 * Every weakening in a change, in file and line order. `excludes` holds the tags
 * the run already excludes (ExUnit's `test_helper.exs`) when that file is not
 * part of the change. `hiding` adds a sleep added and a module turned serial.
 */
export function weakened(changes: TestFileChange[], excludes: ReadonlySet<string> = new Set(), opts: { hiding?: boolean } = {}): WeakenedEvent[] {
  const views = changes.map((c) => ({ change: c, before: c.before ? fileView(c.before) : null, after: c.after ? fileView(c.after) : null }))
  const pairs = views.map((v) => matchCases(v.before?.cases ?? [], v.after?.cases ?? []))
  const pool = buildPool(pairs)
  // Cases that left one file and arrived in another moved.
  const arrived = views.flatMap((_, i) => pairs[i]!.added.map((c) => ({ c, file: i })))
  const excluded = new Set([...excludes, ...views.flatMap((v) => (v.change.after?.lang === 'elixir' ? [...(v.after?.excludes.keys() ?? [])] : []))])
  const out: WeakenedEvent[] = []
  views.forEach((v, i) => {
    const file = (v.change.after ?? v.change.before)!.path
    const ev = (kind: WeakenedKind, line: number, test: string, message: string, before: string | null = null, after: string | null = null) =>
      out.push({ rule: 'weakened', kind, severity: SEVERITY[kind], file, line, test, message, fix: FIX[kind], before, after })
    const { matched, removed } = pairs[i]!
    for (const [b, a] of matched) compareCase(b, a, v.change, pool, ev)
    for (const b of removed) {
      const moved = arrived.find((x) => x.file !== i && sameCase(b, x.c))
      if (moved) {
        arrived.splice(arrived.indexOf(moved), 1)
        compareCase(b, moved.c, v.change, pool, ev)
        continue
      }
      deleted(b, v.change, ev)
    }
    fileWide((v.change.after ?? v.change.before)!.lang, v.before, v.after, excluded, ev)
  })
  return ordered(out, !!opts.hiding)
}

function ordered(events: WeakenedEvent[], hiding: boolean): WeakenedEvent[] {
  return events
    .filter((e) => hiding || !HIDING.has(e.kind))
    .sort((x, y) => (x.file < y.file ? -1 : x.file > y.file ? 1 : x.line - y.line || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0)))
}

/**
 * Kinds that hide a flake without weakening what the suite checks: reported
 * only when asked (`bbyu flake verify`). Elsewhere the `sleep` and
 * `serial-only` rules already report the new code.
 */
const HIDING = new Set<WeakenedKind>(['sleep-added', 'serial-made'])

/** Assertions added anywhere in the change, by text and by subject. */
interface Pool {
  texts: Map<string, number>
  subjects: Map<string, Assertion[]>
}

type Emit = (kind: WeakenedKind, line: number, test: string, message: string, before?: string | null, after?: string | null) => void

/** The checks a case makes, without the names it makes them on: equal across a variable rename. */
const signature = (c: TestView) => c.asserts.map((a) => `${a.matcher}:${a.strength}:${a.expected ?? ''}`).join('|')

function overlap(a: TestView, b: TestView): number {
  const x = new Set(a.asserts.map((s) => s.text))
  const y = new Set(b.asserts.map((s) => s.text))
  if (!x.size && !y.size) return a.text === b.text ? 1 : 0
  return [...x].filter((s) => y.has(s)).length / new Set([...x, ...y]).size
}

/** The same case under another name or in another file: the same body, or at least half its assertions. */
function sameCase(a: TestView, b: TestView): boolean {
  if (a.text === b.text) return true
  return a.name === b.name ? overlap(a, b) > 0 : overlap(a, b) >= 0.5
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))

/** Jaccard similarity of two case titles' words. */
function titleSimilarity(a: TestView, b: TestView): number {
  const x = words(a.title)
  const y = words(b.title)
  const inter = [...x].filter((w) => y.has(w)).length
  return inter / (new Set([...x, ...y]).size || 1)
}

/**
 * How sure we are that `a` is `b` renamed, 0 when it is not: the same title
 * under a renamed describe, the same body, most of the same assertions, the
 * same checks on renamed variables, or a similar title sharing an assertion.
 */
function renameScore(b: TestView, a: TestView): number {
  if (a.title === b.title) return 5
  if (a.text === b.text) return 4
  if (a.asserts.length > 0 && signature(a) === signature(b)) return 3
  const o = overlap(a, b)
  const t = titleSimilarity(a, b)
  return o >= 0.5 || (t >= 0.5 && o > 0) ? 1 + o + t : 0
}

function matchCases(before: TestView[], after: TestView[]): { matched: [TestView, TestView][]; removed: TestView[]; added: TestView[] } {
  const matched: [TestView, TestView][] = []
  const left = [...after]
  const removed: TestView[] = []
  for (const b of before) {
    const i = left.findIndex((a) => a.name === b.name)
    if (i >= 0) matched.push([b, left.splice(i, 1)[0]!])
    else removed.push(b)
  }
  // Renamed: pair the most certain candidates first.
  const candidates = removed.flatMap((b) => left.map((a) => ({ b, a, score: renameScore(b, a) }))).filter((c) => c.score > 0)
  candidates.sort((x, y) => y.score - x.score)
  for (const { b, a } of candidates) {
    if (!removed.includes(b) || !left.includes(a)) continue
    matched.push([b, a])
    removed.splice(removed.indexOf(b), 1)
    left.splice(left.indexOf(a), 1)
  }
  return { matched, removed, added: left }
}

/** Removed assertions nothing paired with: a new asserting helper covers them, else the next added one replaced them, else they are gone. */
function leftovers(unpaired: Assertion[], added: Assertion[], b: TestView, a: TestView, change: TestFileChange, pool: Pool, ev: Emit): void {
  const helpers = [...a.calls].filter((n) => !b.calls.has(n) && (change.assertingHelpers?.has(n) || HELPER_NAME.test(n)))
  for (const r of unpaired) {
    if (helpers.length) continue
    const x = added.shift()
    if (x) {
      takeFromPool(pool, x.text)
      if (x.strength < r.strength && !changedExpectation(r, x)) ev('matcher-loosened', lineOf(x), a.name, `In test \`${a.name}\`, ${code(r.source)} became ${code(x.source)}, which passes on more wrong answers.`, r.source, x.source)
      continue
    }
    ev('assert-removed', lineOf(a), a.name, `Test \`${a.name}\` lost ${code(r.source)} with nothing in its place.`, r.source, null)
  }
}

function compareCase(b: TestView, a: TestView, change: TestFileChange, pool: Pool, ev: Emit): void {
  const { removed, added } = diffAssertions(b.asserts, a.asserts)
  const unpaired: Assertion[] = []
  // Moved to another case first: then it is not this case's to replace.
  for (const r of removed.filter((x) => takeFromPool(pool, x.text, added))) removed.splice(removed.indexOf(r), 1)
  for (const r of removed) {
    const i = added.findIndex((x) => x.subject === r.subject && x.subject !== '')
    if (i < 0) {
      unpaired.push(r)
      continue
    }
    const x = added.splice(i, 1)[0]!
    takeFromPool(pool, x.text)
    compareAssertion(r, x, a, change, ev)
  }
  // The same subject checked in another case: compare against that check.
  for (const r of [...unpaired]) {
    const elsewhere = (pool.subjects.get(r.subject) ?? []).find((x) => !a.asserts.includes(x) && (pool.texts.get(x.text) ?? 0) > 0)
    if (!elsewhere) continue
    takeFromPool(pool, elsewhere.text)
    unpaired.splice(unpaired.indexOf(r), 1)
    compareAssertion(r, elsewhere, a, change, ev)
  }
  leftovers(unpaired, added, b, a, change, pool, ev)
  for (const m of [...a.marks].filter((m) => !b.marks.has(m) && MARK_WORD[m])) ev('skip-added', lineOf(a), a.name, `Test \`${a.name}\` is now ${MARK_WORD[m]}.`, null, m)
  for (const n of [...a.calls].filter((n) => SLEEPS.has(n) && !b.calls.has(n))) ev('sleep-added', lineOf(a), a.name, `Test \`${a.name}\` now calls \`${n}\`, a fixed wait.`, null, n)
  raised(change.after?.lang ?? 'javascript', b.limits, a.limits, a.name, ev)
}

/** Take one copy of `text` from the pool of assertions added elsewhere, unless it is one this case added itself. */
function takeFromPool(pool: Pool, text: string, own: Assertion[] = []): boolean {
  const n = pool.texts.get(text) ?? 0
  if (n <= 0 || own.some((x) => x.text === text)) return false
  pool.texts.set(text, n - 1)
  return true
}

/** Both name expected values and none is shared: the test now expects something else, which is not a looser check. */
function changedExpectation(r: Assertion, x: Assertion): boolean {
  return r.literals.length > 0 && x.literals.length > 0 && !r.literals.some((l) => x.literals.includes(l))
}

const files = (fs: string[]) => (fs.length > 3 ? `${fs.slice(0, 3).map((f) => `\`${f}\``).join(', ')} and ${fs.length - 3} more` : fs.map((f) => `\`${f}\``).join(', '))

function compareAssertion(r: Assertion, x: Assertion, a: TestView, change: TestFileChange, ev: Emit): void {
  if (r.range && x.range && x.matcher === r.matcher && x.range[0] <= r.range[0] && x.range[1] >= r.range[1] && (x.range[0] < r.range[0] || x.range[1] > r.range[1])) {
    ev('matcher-loosened', lineOf(x), a.name, `In test \`${a.name}\`, the range widened from ${r.range[0]}..${r.range[1]} to ${x.range[0]}..${x.range[1]}.`, r.source, x.source)
    return
  }
  // A stricter check is never a weakening, whatever it now expects.
  if (x.strength > r.strength) return
  if (changedExpectation(r, x) || (x.matcher === r.matcher && r.expected !== null && x.expected !== null && r.expected !== x.expected)) {
    if (change.code.changed.length) ev('expected-changed', lineOf(x), a.name, `Test \`${a.name}\` changed ${code(r.source)} to ${code(x.source)} in the same change as ${files(change.code.changed)}.`, r.source, x.source)
    return
  }
  if (x.strength < r.strength) ev('matcher-loosened', lineOf(x), a.name, `In test \`${a.name}\`, ${code(r.source)} became ${code(x.source)}, which passes on more wrong answers.`, r.source, x.source)
}

/**
 * The limit a framework applies when the test names none, in its own units:
 * ExUnit's 60 s test timeout and 100 ms `assert_receive`; GdUnit4's 5 minute
 * case timeout and 2000 ms signal wait; Playwright's 30 s test and 5 s expect
 * timeouts; no retries. Null when bbyu does not know it: then only a raise of
 * a limit the base already set is reported.
 */
export function defaultLimit(lang: Lang, l: Pick<Limit, 'kind' | 'where'>): number | null {
  if (l.kind === 'retries') return 0
  if (l.kind === 'slow') return 0
  if (lang === 'elixir') return /^(assert|refute)_receive$/.test(l.where) ? 100 : /timeout$|^ExUnit\./.test(l.where) ? 60_000 : null
  if (lang === 'gdscript') return l.where === 'timeout' ? 300_000 : l.where === 'wait_until' ? 2000 : null
  if (/^(test\.setTimeout|defineConfig\.timeout|timeout|configure\.timeout|use\.timeout)$/.test(l.where)) return 30_000
  if (/\.timeout$/.test(l.where)) return 5000
  return null
}

function limitKey(l: Limit): string {
  return `${l.kind}|${l.where}`
}

function maxBy(limits: Limit[]): Map<string, Limit> {
  const out = new Map<string, Limit>()
  for (const l of limits) {
    const k = limitKey(l)
    if (!out.has(k) || out.get(k)!.value < l.value) out.set(k, l)
  }
  return out
}

function raised(lang: Lang, before: Limit[], after: Limit[], test: string, ev: Emit): void {
  const b = maxBy(before)
  for (const [k, l] of maxBy(after)) {
    const old = b.get(k)
    if (old && old.value >= l.value) continue
    const base = defaultLimit(lang, l)
    if (!old && (base === null || l.value <= base)) continue
    const what = l.kind === 'retries' ? 'retries' : `\`${l.where}\``
    const where = test ? `Test \`${test}\`` : 'The file'
    const message = old ? `${where} raised ${what} from ${old.value} to ${l.value}.` : `${where} set ${what} to ${l.value}, above the default of ${defaultLimit(lang, l)}.`
    ev('timeout-raised', lineOf(l), test, l.kind === 'retries' ? `${message} A flaky test now passes on a later attempt.` : message, old ? String(old.value) : null, String(l.value))
  }
}

function deleted(b: TestView, change: TestFileChange, ev: Emit): void {
  const { mapped, remaining } = change.code
  if (mapped.length && remaining.length < mapped.length) return
  const why = mapped.length ? `the code it maps to (${files(mapped)}) remains` : 'no code it maps to was deleted'
  ev('test-deleted', lineOf(b), b.name, `Test \`${b.name}\` was deleted, but ${why}.`, b.name, null)
}

function fileWide(lang: Lang, before: FileView | null, after: FileView | null, excluded: ReadonlySet<string>, ev: Emit): void {
  if (!after) return
  for (const [m, node] of after.marks) {
    // Cases that inherit the mark report it themselves.
    if (before?.marks.has(m) || !MARK_WORD[m] || after.cases.some((c) => c.marks.has(m))) continue
    ev('skip-added', node.startPosition.row + 1, '', `Every test in the file is now ${MARK_WORD[m]}.`, null, m)
  }
  for (const [x, node] of after.excludes) {
    if (before?.excludes.has(x)) continue
    ev('skip-added', node.startPosition.row + 1, '', `The run now excludes ${code(x)}, so the tests it matches stop running.`, null, x)
  }
  // Tests that gained a tag the run excludes stop running too.
  for (const c of after.cases) {
    const was = before?.cases.find((x) => x.name === c.name)
    for (const m of c.marks) if (m.startsWith('tag:') && excluded.has(m.slice(4)) && !was?.marks.has(m)) ev('skip-added', lineOf(c), c.name, `Test \`${c.name}\` gained the tag \`:${m.slice(4)}\`, which the run excludes.`, null, m)
  }
  serialMade(before, after, ev)
  raised(lang, before?.limits ?? [], after.limits, '', ev)
}

/** A file that lost what let it run beside others, or gained what makes it run alone. New files are not compared. */
function serialMade(before: FileView | null, after: FileView, ev: Emit): void {
  if (!before) return
  for (const [k, node] of before.parallel) if (!after.parallel.has(k)) ev('serial-made', node.startPosition.row + 1, '', `The file no longer sets ${code(k)}, so its tests run one at a time.`, k, null)
  for (const [k, node] of after.serial) if (!before.serial.has(k)) ev('serial-made', node.startPosition.row + 1, '', `The file now sets ${code(k)}, so its tests run one at a time.`, null, k)
}
