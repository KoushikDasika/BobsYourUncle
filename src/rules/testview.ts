import type { Node } from '../lang/treesitter.js'
import { calls, descendants, stringValue, type Call } from './syntax.js'
import type { Lang, ParsedFile } from './types.js'

/**
 * What a test file says, as `bbyu change diff` compares it: each case with its
 * assertions, its marks (skip, only, fixme, tags) and its limits (timeouts,
 * retries), plus the marks, limits and exclusions that apply to the whole file.
 */

/** 3: an exact value. 2: a pattern, range or state. 1: a shape or truthiness check. */
export type Strength = 1 | 2 | 3

export interface Assertion {
  /** Whitespace-free source: the identity used to tell a removed assertion from a kept one. */
  text: string
  /** The source on one line, for messages. */
  source: string
  /** The value under test, whitespace removed. */
  subject: string
  matcher: string
  strength: Strength
  /** The expected value when it is a literal. */
  expected: string | null
  /** The bounds of a range check (`is_between`, `toBeCloseTo`). */
  range: [number, number] | null
  /** Literal values the assertion names outside its subject: what it expects. */
  literals: string[]
  node: Node
}

export type LimitKind = 'timeout' | 'retries' | 'slow'

export interface Limit {
  kind: LimitKind
  /** Where the limit sits: the call or key that carries it. */
  where: string
  value: number
  node: Node
}

export interface TestView {
  /** The name a test report gives the case: ExUnit `test <describe> <name>`, GdUnit4 the function, Playwright `describe › title`. */
  name: string
  /** The case's own title, without describe blocks. */
  title: string
  node: Node
  /** The case body, whitespace removed. */
  text: string
  marks: Set<string>
  asserts: Assertion[]
  limits: Limit[]
  /** Names this case calls. */
  calls: Set<string>
}

export interface FileView {
  cases: TestView[]
  /** Marks on the whole file or module, with the node that sets them. */
  marks: Map<string, Node>
  limits: Limit[]
  /** Tags or patterns the file excludes from the run: ExUnit `exclude:`, Playwright `testIgnore` and `grepInvert`. */
  excludes: Map<string, Node>
  /** What lets the file's tests run beside others: ExUnit `async: true`, Playwright `fullyParallel: true` or `mode: 'parallel'`. */
  parallel: Map<string, Node>
  /** What makes them run one at a time: `test.describe.serial`, `mode: 'serial'`, `workers: 1`. */
  serial: Map<string, Node>
}

const squash = (s: string) => s.replace(/\s+/g, '')
const oneLine = (s: string) => s.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/,? \)/g, ')').trim()
const LITERAL = new Set(['integer', 'float', 'number', 'atom', 'true', 'false', 'nil', 'null', 'undefined', 'boolean', 'charlist', 'quoted_atom', 'char'])

/** A literal value: numbers, strings without interpolation, atoms, booleans, and lists, tuples and arrays of them. */
export function isLiteral(n: Node | null | undefined): boolean {
  if (!n) return false
  if (LITERAL.has(n.type)) return true
  if (n.type === 'string') return !n.namedChildren.some((c) => c && (c.type === 'interpolation' || c.type === 'template_substitution'))
  if (n.type === 'unary_operator' || n.type === 'unary_expression') return /^-/.test(n.text) && isLiteral(n.namedChildren[n.namedChildren.length - 1])
  if (['list', 'array', 'tuple'].includes(n.type)) return n.namedChildren.every((c) => !c || c.type === 'comment' || isLiteral(c))
  return false
}

const num = (n: Node | null | undefined): number | null => {
  if (!n) return null
  const v = Number(n.text.replace(/_/g, ''))
  return Number.isFinite(v) ? v : null
}

function inside(node: Node, outer: Node): boolean {
  return node.startIndex >= outer.startIndex && node.endIndex <= outer.endIndex
}

export function fileView(file: ParsedFile): FileView {
  return VIEW[file.lang](file)
}

const VIEW: Record<Lang, (file: ParsedFile) => FileView> = { elixir: elixirView, gdscript: gdscriptView, javascript: javascriptView }

function emptyView(): FileView {
  return { cases: [], marks: new Map(), limits: [], excludes: new Map(), parallel: new Map(), serial: new Map() }
}

function caseOf(file: ParsedFile, name: string, title: string, node: Node, body: Node, marks: Set<string>, asserts: (body: Node) => Assertion[]): TestView {
  const vars = assignments(body)
  const list = asserts(body).map((a) => (vars.has(a.subject) ? { ...a, subject: vars.get(a.subject)! } : a))
  return { name, title, node, text: squash(body.text), marks, asserts: list, limits: [], calls: new Set(calls(body, file.lang).map((c) => c.name)) }
}

/** Local names bound once to an expression in a case: `text = f(x)`, `const t = await f(x)`, `var t = f(x)`. */
function assignments(body: Node): Map<string, string> {
  const out = new Map<string, string>()
  const seen = new Set<string>()
  const bind = (name: Node | null | undefined, value: Node | null | undefined) => {
    if (!name || !value || name.type !== 'identifier') return
    if (seen.has(name.text)) out.delete(name.text)
    else out.set(name.text, squash((value.type === 'await_expression' ? value.namedChildren[0] ?? value : value).text))
    seen.add(name.text)
  }
  for (const n of descendants(body, (x) => x.type === 'variable_declarator' || x.type === 'variable_statement' || x.type === 'binary_operator')) {
    if (n.type === 'variable_declarator') bind(n.childForFieldName('name'), n.childForFieldName('value'))
    else if (n.type === 'variable_statement') bind(n.childForFieldName('name') ?? n.namedChildren[0], n.childForFieldName('value') ?? n.namedChildren[n.namedChildren.length - 1])
    else if (n.childForFieldName('operator')?.text === '=' && n.parent?.type !== 'arguments') bind(n.childForFieldName('left'), n.childForFieldName('right'))
  }
  return out
}

const LEAF = new Set([...LITERAL, 'string'])

/** Literal leaves under `node` that are not inside `subject`. */
function literalsOf(node: Node, subject: Node | null | undefined): string[] {
  return descendants(node, (x) => LEAF.has(x.type) && isLiteral(x) && !(subject && inside(x, subject)))
    .filter((x) => !(x.parent && LEAF.has(x.parent.type)))
    .map((x) => squash(x.text))
}

// ---------------------------------------------------------------- ExUnit

/** Tag arguments: `:skip` and `skip: "why"` mark skip, `timeout: n` is a limit, any other atom is a tag. */
function elixirTags(args: Node[], marks: Set<string>, limits: Limit[], where: string): void {
  for (const a of args) {
    if (a.type === 'atom') marks.add(a.text === ':skip' ? 'skip' : `tag:${a.text.slice(1)}`)
    if (a.type !== 'keywords') continue
    for (const p of a.namedChildren) {
      const key = p?.childForFieldName('key')?.text.replace(/:\s*$/, '').trim() ?? p?.namedChildren[0]?.text.replace(/:\s*$/, '').trim()
      const value = p?.childForFieldName('value') ?? p?.namedChildren[1]
      if (!p || !key || !value) continue
      if (key === 'skip') marks.add('skip')
      else if (key === 'timeout' && num(value) !== null) limits.push({ kind: 'timeout', where, value: num(value)!, node: p })
      else marks.add(`tag:${key}`)
    }
  }
}

/** `@tag ...`, `@moduletag ...` and `@describetag ...`: the attribute name and its arguments. */
function elixirAttribute(n: Node): { name: string; args: Node[] } | null {
  if (n.type !== 'unary_operator' || !n.text.startsWith('@')) return null
  const call = n.namedChildren[0]
  if (call?.type !== 'call') return null
  const name = call.childForFieldName('target')?.text ?? call.namedChildren[0]?.text ?? ''
  const args = call.namedChildren.find((c) => c?.type === 'arguments')
  return { name, args: args ? (args.namedChildren.filter(Boolean) as Node[]) : [] }
}

function elixirCallee(n: Node): string {
  if (n.type !== 'call') return ''
  const t = n.childForFieldName('target') ?? n.namedChildren[0]
  return t ? squash(t.text) : ''
}

function elixirArgs(n: Node): Node[] {
  const a = n.namedChildren.find((c) => c?.type === 'arguments')
  return a ? (a.namedChildren.filter(Boolean) as Node[]) : []
}

const doBlock = (n: Node) => n.namedChildren.find((c) => c?.type === 'do_block') ?? null

interface Scope {
  prefix: string
  marks: Set<string>
  limits: Limit[]
}

function elixirView(file: ParsedFile): FileView {
  const view = emptyView()
  elixirBlock(file, view, file.root, { prefix: '', marks: new Set(), limits: [] })
  exunitConfig(file, view)
  exunitAsync(file, view)
  return view
}

/** `use ExUnit.Case, async: true` (or a case template): the module runs beside the other async ones. */
function exunitAsync(file: ParsedFile, view: FileView): void {
  for (const c of calls(file.root, 'elixir')) {
    if (c.callee !== 'use' || !c.args[0] || !(c.args[0].text === 'ExUnit.Case' || /(^|\.)\w*Case$/.test(c.args[0].text))) continue
    for (const p of c.args.filter((a) => a.type === 'keywords').flatMap((kw) => kw.namedChildren)) {
      const key = p?.childForFieldName('key')?.text.replace(/:\s*$/, '').trim()
      if (p && key === 'async' && p.childForFieldName('value')?.text === 'true') view.parallel.set('async: true', p)
    }
  }
}

/** One `do` block of a module or describe: tags attach to the next test, module and describe tags to the scope. */
function elixirBlock(file: ParsedFile, view: FileView, block: Node, scope: Scope): void {
  let pending: Omit<Scope, 'prefix'> = { marks: new Set(), limits: [] }
  for (const n of block.namedChildren) {
    if (!n) continue
    const attr = elixirAttribute(n)
    if (attr?.name === 'tag') {
      elixirTags(attr.args, pending.marks, pending.limits, '@tag timeout')
      continue
    }
    if (attr?.name === 'moduletag' || attr?.name === 'describetag') {
      scopeTags(view, scope, attr, n)
      continue
    }
    const callee = elixirCallee(n)
    const body = doBlock(n)
    const title = stringValue(elixirArgs(n)[0]) ?? elixirArgs(n)[0]?.text ?? ''
    const marks = new Set([...scope.marks, ...pending.marks])
    if (callee === 'defmodule' && body) elixirBlock(file, view, body, scope)
    else if (callee === 'describe' && body) elixirBlock(file, view, body, { prefix: `${scope.prefix}${title} `, marks, limits: [...scope.limits, ...pending.limits] })
    else if (callee === 'test' && body) {
      const c = caseOf(file, `test ${scope.prefix}${title}`, title, n, body, marks, elixirAsserts)
      c.limits.push(...scope.limits.filter((l) => l.where !== '@moduletag timeout'), ...pending.limits, ...receiveLimits(body))
      view.cases.push(c)
    }
    pending = { marks: new Set(), limits: [] }
  }
}

/** `@moduletag` and `@describetag`: they hold for the scope, and a module's hold for the file. */
function scopeTags(view: FileView, scope: Scope, attr: { name: string; args: Node[] }, n: Node): void {
  const marks = new Set<string>()
  const limits: Limit[] = []
  elixirTags(attr.args, marks, limits, `@${attr.name} timeout`)
  for (const m of marks) {
    scope.marks.add(m)
    if (!scope.prefix) view.marks.set(m, n)
  }
  for (const l of limits) {
    scope.limits.push(l)
    if (!scope.prefix) view.limits.push(l)
  }
}

/** `ExUnit.start(exclude: [...], timeout: n)` and `ExUnit.configure(...)`, usually in `test_helper.exs`. */
function exunitConfig(file: ParsedFile, view: FileView): void {
  for (const c of calls(file.root, 'elixir')) {
    if (c.callee !== 'ExUnit.start' && c.callee !== 'ExUnit.configure') continue
    for (const p of c.args.filter((a) => a.type === 'keywords').flatMap((kw) => kw.namedChildren)) {
      const key = p?.childForFieldName('key')?.text.replace(/:\s*$/, '').trim()
      const value = p?.childForFieldName('value')
      if (!p || !value) continue
      if (key === 'exclude') for (const t of value.type === 'list' ? value.namedChildren : [value]) if (t) view.excludes.set(t.text.replace(/^:/, '').replace(/:\s*$/, ''), t)
      if (key === 'timeout' && num(value) !== null) view.limits.push({ kind: 'timeout', where: c.callee, value: num(value)!, node: p })
    }
  }
}

/** `assert_receive pattern, timeout`: the explicit timeout. */
function receiveLimits(body: Node): Limit[] {
  return calls(body, 'elixir')
    .filter((c) => (c.callee === 'assert_receive' || c.callee === 'refute_receive') && num(c.args[1]) !== null)
    .map((c) => ({ kind: 'timeout' as const, where: c.callee, value: num(c.args[1])!, node: c.node }))
}

const ELIXIR_ASSERT = new Set(['assert', 'refute', 'assert_receive', 'assert_received', 'refute_receive', 'refute_received', 'assert_raise', 'assert_in_delta', 'refute_in_delta'])

function weakPattern(p: Node): boolean {
  const t = squash(p.text)
  return t === '_' || t === '%{}' || /^\{:(ok|error),_\w*\}$/.test(t) || /^%[A-Z][\w.]*\{\}$/.test(t)
}

function patternStrength(p: Node): Strength {
  if (weakPattern(p)) return 1
  return descendants(p, (x) => x.type === 'identifier').length ? 2 : 3
}

function elixirAsserts(body: Node): Assertion[] {
  const out: Assertion[] = []
  for (const c of calls(body, 'elixir')) {
    if (!ELIXIR_ASSERT.has(c.callee)) continue
    const a = elixirAssertion(c)
    out.push({ ...a, literals: literalsOf(c.node, subjectNode(c, a.subject)) })
  }
  return out
}

/** The node whose whitespace-free text is `subject`, under the call. */
function subjectNode(c: Call, subject: string): Node | null {
  return descendants(c.node, (x) => squash(x.text) === subject)[0] ?? null
}

/** A predicate call (`member?`, `valid?`): a boolean answer, not a bare value. */
const predicate = (n: Node) => n.type === 'call' && /\?$/.test(elixirCallee(n))

type ElixirAssertion = Omit<Assertion, 'literals'>
const literalText = (n: Node | null | undefined) => (isLiteral(n) ? squash(n!.text) : null)

function elixirAssertion(c: Call): ElixirAssertion {
  const base = { text: squash(c.node.text), source: oneLine(c.node.text), matcher: c.callee, expected: null, range: null, node: c.node }
  const arg = c.args[0]
  if (c.callee === 'assert_receive' || c.callee === 'assert_received') return { ...base, subject: 'receive', strength: arg ? patternStrength(arg) : 1, expected: literalText(arg) }
  if (c.callee === 'assert_raise') return { ...base, subject: squash(c.args[c.args.length - 1]?.text ?? ''), strength: c.args.length >= 3 ? 3 : 2, expected: c.args.length >= 3 ? literalText(c.args[1]) : null }
  if (c.callee === 'assert_in_delta' || c.callee === 'refute_in_delta') {
    const [v, d] = [num(c.args[1]), num(c.args[2])]
    return { ...base, subject: squash(c.args[0]?.text ?? ''), strength: 2, expected: literalText(c.args[1]), range: v !== null && d !== null ? [v - d, v + d] : null }
  }
  if (!arg) return { ...base, subject: '', strength: 1 }
  if (c.callee.startsWith('refute')) return { ...base, subject: squash(arg.text), strength: 1 }
  if (arg.type !== 'binary_operator') return { ...base, subject: squash(arg.text), strength: predicate(arg) ? 2 : 1 }
  return binaryAssertion(base, arg)
}

/** `assert a == b`, `assert pattern = expr`, `assert a =~ b`, comparisons: what is checked and how exactly. */
function binaryAssertion(base: Omit<ElixirAssertion, 'subject' | 'strength'>, arg: Node): ElixirAssertion {
  const op = arg.childForFieldName('operator')?.text ?? ''
  const left = arg.childForFieldName('left')
  const right = arg.childForFieldName('right')
  if (!left || !right) return { ...base, subject: squash(arg.text), strength: 1 }
  if (op === '==' || op === '===') {
    const [subject, expected] = isLiteral(left) && !isLiteral(right) ? [right, left] : [left, right]
    return { ...base, matcher: op, subject: squash(subject.text), strength: 3, expected: literalText(expected) }
  }
  if (op === '=') return { ...base, matcher: '=', subject: squash(right.text), strength: patternStrength(left), expected: literalText(left) }
  const strength: Strength = ['=~', '<', '>', '<=', '>=', 'in'].includes(op) ? 2 : 1
  return { ...base, matcher: op, subject: squash(left.text), strength, expected: strength === 2 ? literalText(right) : null }
}

// ---------------------------------------------------------------- GdUnit4

const GD_EXACT = new Set(['is_equal', 'is_same', 'is_equal_ignoring_case', 'contains_exactly', 'contains_exactly_in_any_order', 'contains_same_exactly', 'contains_same_exactly_in_any_order', 'is_true', 'is_false', 'is_null', 'is_zero', 'is_empty', 'has_size', 'has_length', 'is_emitted', 'is_not_emitted', 'has_message', 'is_success', 'is_error', 'is_warning'])
const GD_WEAK = new Set(['is_not_null', 'is_not_empty', 'is_not_zero', 'is_not_equal', 'is_not_same', 'is_not_instanceof', 'is_not_equal_ignoring_case'])
const GD_TIMEOUT = new Set(['wait_until'])

function gdscriptView(file: ParsedFile): FileView {
  const view = emptyView()
  for (const f of descendants(file.root, (x) => x.type === 'function_definition')) {
    const name = f.childForFieldName('name')?.text ?? ''
    const body = f.childForFieldName('body')
    const params = (f.childForFieldName('parameters')?.namedChildren ?? []).filter(Boolean) as Node[]
    const marks = new Set<string>()
    const limits: Limit[] = []
    for (const p of params) {
      if (p.type !== 'default_parameter' && p.type !== 'typed_default_parameter') continue
      const key = p.namedChildren[0]?.text
      const value = p.namedChildren[p.namedChildren.length - 1]
      if (key === 'do_skip' && value?.type === 'true') marks.add('skip')
      if (key === 'timeout' && num(value) !== null) limits.push({ kind: 'timeout', where: 'timeout', value: num(value)!, node: p })
    }
    if (name === 'before') for (const m of marks) view.marks.set(m, f)
    if (!name.startsWith('test') || !body) continue
    const c = caseOf(file, name, name, f, body, marks, gdscriptAsserts)
    c.limits.push(...limits, ...gdscriptLimits(file, body))
    view.cases.push(c)
  }
  return view
}

function gdscriptLimits(file: ParsedFile, body: Node): Limit[] {
  const out: Limit[] = []
  for (const c of calls(body, file.lang)) {
    if (GD_TIMEOUT.has(c.name) && num(c.args[0]) !== null) out.push({ kind: 'timeout', where: c.name, value: num(c.args[0])!, node: c.node })
    if (c.callee === 'await_signal_on' && num(c.args[3]) !== null) out.push({ kind: 'timeout', where: c.callee, value: num(c.args[3])!, node: c.node })
  }
  return out
}

const argsOf = (n: Node | null | undefined) => ((n?.childForFieldName('arguments')?.namedChildren ?? []).filter(Boolean) as Node[])

/** `assert_x(subject)` heading a chain of matchers, or a bare `verify(mock)`. */
function gdscriptHead(a: Node): { fn: string; head: Node } | null {
  const head = a.type === 'attribute' ? a.namedChildren[0] : a
  if (head?.type !== 'call') return null
  const fn = head.namedChildren[0]?.text ?? ''
  if (!/^assert_/.test(fn) && fn !== 'verify') return null
  // A bare `assert_x(...)` call that heads a chain is counted with its chain.
  if (a.type === 'call' && a.parent?.type === 'attribute' && a.parent.namedChildren[0]?.id === a.id) return null
  return { fn, head }
}

/** The strictest matcher in a chain, and an `is_between` range. */
function gdscriptMatchers(fn: string, matchers: Node[]): { name: string; strength: Strength; args: Node[]; range: [number, number] | null } {
  let best: { name: string; strength: Strength; args: Node[] } = { name: fn, strength: fn === 'verify' ? 3 : 1, args: [] }
  let range: [number, number] | null = null
  for (const m of matchers) {
    const name = m.namedChildren[0]?.text ?? ''
    if (GD_TIMEOUT.has(name)) continue
    const margs = argsOf(m)
    const strength: Strength = GD_EXACT.has(name) ? 3 : GD_WEAK.has(name) ? 1 : 2
    if (name === 'is_between' && num(margs[0]) !== null && num(margs[1]) !== null) range = [num(margs[0])!, num(margs[1])!]
    if (strength > best.strength || best.name === fn) best = { name, strength, args: margs }
  }
  return { ...best, range }
}

function gdscriptAsserts(body: Node): Assertion[] {
  const out: Assertion[] = []
  for (const a of descendants(body, (x) => x.type === 'attribute' || x.type === 'call')) {
    const h = gdscriptHead(a)
    if (!h) continue
    const subject = argsOf(h.head)[0]
    const matchers = a.type === 'attribute' ? (a.namedChildren.slice(1).filter((x) => x?.type === 'attribute_call') as Node[]) : []
    const best = gdscriptMatchers(h.fn, matchers)
    out.push({ text: squash(a.text), source: oneLine(a.text), subject: squash(subject?.text ?? ''), matcher: best.name, strength: best.strength, expected: isLiteral(best.args[0]) ? squash(best.args[0]!.text) : null, range: best.range, literals: literalsOf(a, subject), node: a })
  }
  return out
}

// ---------------------------------------------------------------- Playwright

const JS_TEST = new Map([
  ['test', ''],
  ['it', ''],
  ['test.only', 'only'],
  ['it.only', 'only'],
  ['test.skip', 'skip'],
  ['it.skip', 'skip'],
  ['test.fixme', 'fixme'],
  ['test.fail', 'fail'],
  ['test.slow', 'slow'],
])
const JS_DESCRIBE = new Map([
  ['describe', ''],
  ['test.describe', ''],
  ['describe.only', 'only'],
  ['test.describe.only', 'only'],
  ['describe.skip', 'skip'],
  ['test.describe.skip', 'skip'],
  ['test.describe.fixme', 'fixme'],
  ['test.describe.serial', ''],
  ['test.describe.parallel', ''],
  ['test.describe.serial.only', 'only'],
])
const JS_ANNOTATE = new Map([
  ['test.skip', 'skip'],
  ['test.fixme', 'fixme'],
  ['test.fail', 'fail'],
  ['test.slow', 'slow'],
  ['test.only', 'only'],
])

const JS_EXACT = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toHaveText', 'toHaveValue', 'toHaveValues', 'toHaveCount', 'toHaveLength', 'toHaveURL', 'toHaveTitle', 'toHaveScreenshot', 'toMatchSnapshot', 'toMatchAriaSnapshot', 'toBeNull', 'toBeUndefined', 'toBeNaN', 'toHaveBeenCalledWith', 'toHaveBeenCalledTimes', 'toHaveBeenLastCalledWith', 'toHaveBeenNthCalledWith', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty', 'toHaveAccessibleName', 'toHaveAccessibleDescription', 'toHaveRole'])
const JS_WEAK = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined', 'toHaveBeenCalled', 'toBeAttached'])
const JS_KEYED = new Set(['toHaveAttribute', 'toHaveProperty'])
const JS_MODIFIER = new Set(['not', 'resolves', 'rejects', 'soft', 'poll'])

/** The case callee of a call: `test.skip` from `test.skip('t', fn)`. */
const jsCallee = (c: Call) => c.callee.replace(/\(\)$/, '')

function callback(c: Call): Node | null {
  const last = c.args[c.args.length - 1]
  return last && (last.type === 'arrow_function' || last.type === 'function_expression' || last.type === 'function') ? last : null
}

const titled = (c: Call) => c.args[0]?.type === 'string' || c.args[0]?.type === 'template_string'

interface JsScopes {
  all: Call[]
  describes: Call[]
  scopesOf: (n: Node) => Call[]
}

function javascriptView(file: ParsedFile): FileView {
  const view = emptyView()
  const all = calls(file.root, 'javascript')
  const describes = all.filter((c) => JS_DESCRIBE.has(jsCallee(c)) && callback(c))
  const scopesOf = (n: Node) => describes.filter((d) => inside(n, callback(d)!)).sort((a, b) => a.node.startIndex - b.node.startIndex)
  for (const t of all.filter((c) => JS_TEST.has(jsCallee(c)) && titled(c) && callback(c)?.childForFieldName('body'))) {
    const scopes = scopesOf(t.node)
    const title = stringValue(t.args[0]) ?? t.args[0]?.text ?? ''
    const marks = new Set([...scopes, t].map((x) => JS_DESCRIBE.get(jsCallee(x)) || JS_TEST.get(jsCallee(x)) || '').filter(Boolean))
    const body = callback(t)!.childForFieldName('body')!
    const c = caseOf(file, [...scopes.map((d) => stringValue(d.args[0]) ?? ''), title].join(' › '), title, t.node, body, marks, (b) => javascriptAsserts(file, b))
    c.limits.push(...jsLimits(t.node))
    view.cases.push(c)
  }
  jsAnnotations(view, { all, describes, scopesOf })
  jsConcurrency(file, view, all)
  view.limits.push(...jsLimits(file.root).filter((l) => !view.cases.some((c) => inside(l.node, c.node))))
  if (/playwright\.config\.[cm]?[jt]s$/.test(file.path)) playwrightExcludes(file, view)
  return view
}

/**
 * Annotations called without a test body (`test.skip()`, `test.skip(cond)`,
 * `test.setTimeout(n)`): inside a case they mark that case, in a describe every
 * case in it, else the file.
 */
function jsAnnotations(view: FileView, { all, describes, scopesOf }: JsScopes): void {
  for (const a of all) {
    const mark = JS_ANNOTATE.get(jsCallee(a))
    const timeout = jsCallee(a) === 'test.setTimeout' ? num(a.args[0]) : null
    // `test.skip('title', fn)` defines a case; `test.skip(cond)` or `test.skip(({ browserName }) => ...)` annotates.
    if ((!mark && timeout === null) || (callback(a) && titled(a))) continue
    const limit = timeout !== null ? { kind: 'timeout' as const, where: 'test.setTimeout', value: timeout, node: a.node } : null
    const owner = view.cases.find((c) => inside(a.node, c.node))
    const targets = owner ? [owner] : view.cases.filter((c) => scopesOf(c.node).some((d) => inside(a.node, callback(d)!)))
    if (!owner && !describes.some((d) => inside(a.node, callback(d)!))) {
      if (mark) view.marks.set(mark, a.node)
      if (limit) view.limits.push(limit)
      continue
    }
    for (const c of targets) {
      if (mark) c.marks.add(mark)
      if (limit) c.limits.push(limit)
    }
  }
}

/**
 * Playwright's concurrency settings: `test.describe.serial`, `describe.configure({ mode })`,
 * and in a config `fullyParallel: true` and `workers: 1`.
 */
function jsConcurrency(file: ParsedFile, view: FileView, all: Call[]): void {
  for (const c of all) {
    const callee = jsCallee(c)
    if (callee.startsWith('test.describe.serial')) view.serial.set('test.describe.serial', c.node)
    if (callee !== 'test.describe.configure') continue
    const mode = /mode\s*:\s*['"](\w+)['"]/.exec(c.args[0]?.text ?? '')?.[1]
    if (mode === 'serial') view.serial.set("mode: 'serial'", c.node)
    if (mode === 'parallel') view.parallel.set("mode: 'parallel'", c.node)
  }
  if (!/playwright\.config\.[cm]?[jt]s$/.test(file.path)) return
  for (const p of descendants(file.root, (x) => x.type === 'pair')) {
    const key = p.childForFieldName('key')?.text.replace(/['"]/g, '')
    const value = p.childForFieldName('value')?.text
    if (key === 'fullyParallel' && value === 'true') view.parallel.set('fullyParallel: true', p)
    if (key === 'workers' && value === '1') view.serial.set('workers: 1', p)
  }
}

/** `testIgnore` and `grepInvert` in a Playwright config: what the run leaves out. */
function playwrightExcludes(file: ParsedFile, view: FileView): void {
  for (const p of descendants(file.root, (x) => x.type === 'pair')) {
    const key = p.childForFieldName('key')?.text.replace(/['"]/g, '')
    const value = p.childForFieldName('value')
    if ((key !== 'testIgnore' && key !== 'grepInvert') || !value) continue
    for (const v of value.type === 'array' ? value.namedChildren : [value]) if (v) view.excludes.set(`${key}:${squash(v.text)}`, v)
  }
}

/** `timeout: n` and `retries: n` pairs under a node, and `test.slow()` calls inside it. */
function jsLimits(node: Node): Limit[] {
  const out: Limit[] = []
  for (const p of descendants(node, (x) => x.type === 'pair')) {
    const key = p.childForFieldName('key')?.text.replace(/['"]/g, '')
    const value = p.childForFieldName('value')
    if ((key !== 'timeout' && key !== 'retries') || num(value) === null) continue
    let where: string = key
    for (let up = p.parent; up; up = up.parent) {
      if (up.type === 'call_expression') {
        where = `${squash(up.childForFieldName('function')?.text ?? '').replace(/^.*\./, '')}.${key}`
        break
      }
      if (up.type === 'pair') where = `${up.childForFieldName('key')?.text.replace(/['"]/g, '')}.${where}`
    }
    out.push({ kind: key === 'retries' ? 'retries' : 'timeout', where, value: num(value)!, node: p })
  }
  return out
}

/** The `expect(...)` call a matcher hangs off, and the modifiers between (`not`, `resolves`). */
function expectChain(c: Call): { subject: Node | null; mods: string[] } | null {
  const fn = c.node.childForFieldName('function')
  if (fn?.type !== 'member_expression' || JS_MODIFIER.has(c.name)) return null
  const mods: string[] = []
  let obj = fn.childForFieldName('object')
  while (obj?.type === 'member_expression') {
    mods.push(obj.childForFieldName('property')?.text ?? '')
    obj = obj.childForFieldName('object')
  }
  if (obj?.type !== 'call_expression') return null
  const head = squash(obj.childForFieldName('function')?.text ?? '')
  if (head !== 'expect' && head !== 'expect.soft' && head !== 'expect.poll') return null
  return { subject: argsOf(obj)[0] ?? null, mods }
}

const TEXT_MATCHERS = new Set(['toHaveText', 'toHaveURL', 'toHaveTitle', 'toHaveValue'])

function jsStrength(c: Call, negated: boolean): Strength {
  const arg = c.args[0]
  let strength: Strength = JS_EXACT.has(c.name) ? 3 : JS_WEAK.has(c.name) ? 1 : JS_KEYED.has(c.name) ? (c.args.length >= 2 ? 3 : 1) : 2
  if (TEXT_MATCHERS.has(c.name) && arg?.type === 'regex') strength = 2
  if (c.name === 'toThrow' || c.name === 'toThrowError') strength = arg ? 3 : 2
  if (!negated) return strength
  return JS_EXACT.has(c.name) || JS_KEYED.has(c.name) ? 1 : (Math.min(strength, 2) as Strength)
}

/** The matcher calls under `body`: `expect(x).not.toBe(3)` gives subject `x`, matcher `not.toBe`. */
function javascriptAsserts(file: ParsedFile, body: Node): Assertion[] {
  const out: Assertion[] = []
  for (const c of calls(body, file.lang)) {
    const chain = expectChain(c)
    if (!chain) continue
    const negated = chain.mods.includes('not')
    const expectedNode = JS_KEYED.has(c.name) ? c.args[1] : c.args[0]
    const range = c.name === 'toBeCloseTo' && num(c.args[0]) !== null ? closeTo(num(c.args[0])!, num(c.args[1]) ?? 2) : null
    out.push({ text: squash(c.node.text), source: oneLine(c.node.text), subject: squash(chain.subject?.text ?? ''), matcher: `${negated ? 'not.' : ''}${c.name}`, strength: jsStrength(c, negated), expected: isLiteral(expectedNode) ? squash(expectedNode!.text) : null, range, literals: literalsOf(c.node, chain.subject), node: c.node })
  }
  return out
}

/** `toBeCloseTo(v, digits)` passes when |x - v| < 10^-digits / 2. */
function closeTo(v: number, digits: number): [number, number] {
  const d = 10 ** -digits / 2
  return [v - d, v + d]
}
