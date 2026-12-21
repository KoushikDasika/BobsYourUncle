import path from 'node:path'
import type { Node } from '../lang/treesitter.js'
import { matchGlob } from '../core/glob.js'
import { calls, descendants, functions, type Call } from './syntax.js'
import { fileView, type Assertion } from './testview.js'
import type { Constant, ParsedFile, ProjectIndex, Report, RuleContext } from './types.js'

const callCache = new WeakMap<Node, Call[]>()

/** Every call in the file, computed once per parsed tree. */
export function fileCalls(file: ParsedFile): Call[] {
  let c = callCache.get(file.root)
  if (!c) {
    c = calls(file.root, file.lang)
    callCache.set(file.root, c)
  }
  return c
}

/** Calls inside `node`, from the file's cached list. */
export function callsIn(file: ParsedFile, node: Node): Call[] {
  return fileCalls(file).filter((c) => c.node.startIndex >= node.startIndex && c.node.endIndex <= node.endIndex)
}

/** A string list option, or the default. */
export function strings(options: Record<string, unknown>, key: string, fallback: readonly string[] = []): string[] {
  const v = options[key]
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [...fallback]
}

export function num(options: Record<string, unknown>, key: string, fallback: number): number {
  const v = options[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** Calls whose callee is one of `names` (`Process.sleep`), or whose receiver ends with `.<Module>` for an alias. */
export function matching(file: ParsedFile, names: ReadonlySet<string>): Call[] {
  return fileCalls(file).filter((c) => names.has(c.callee) || names.has(`*.${c.name}`) || (c.receiver.includes('.') && names.has(`${c.receiver.split('.').pop()}.${c.name}`)))
}

export const report = (node: Node, message: string, fix: string, key?: string, value?: number): Report => ({ node, message, fix, ...(key ? { key } : {}), ...(value !== undefined ? { value } : {}) })

const wordRe = (w: string) => new RegExp(`(^|[^\\w$])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w$])`)

/** True when `text` names `word` as a whole identifier. */
export function mentions(text: string, word: string): boolean {
  return wordRe(word).test(text)
}

/**
 * Identifiers bound, anywhere in the file, from one of `seeds` or from another
 * bound name: `dir = Path.join(tmp_dir, "a")`, `%{tmp_dir: dir}`, `var d = create_temp_dir("x")`.
 */
export function taintedNames(file: ParsedFile, seeds: readonly string[]): Set<string> {
  const tainted = new Set(seeds)
  const pairs: { name: string; value: string }[] = []
  for (const n of descendants(file.root, (x) => ['binary_operator', 'variable_statement', 'assignment', 'variable_declarator', 'assignment_expression', 'pair'].includes(x.type))) {
    let name: Node | null = null
    let value: Node | null = null
    if (n.type === 'binary_operator' && n.text.includes('=') && n.childForFieldName('operator')?.text === '=') {
      name = n.childForFieldName('left')
      value = n.childForFieldName('right')
    } else if (n.type === 'pair' && file.lang === 'elixir') {
      value = n.childForFieldName('key')
      name = n.childForFieldName('value')
    } else if (n.type === 'variable_statement' || n.type === 'variable_declarator') {
      name = n.childForFieldName('name')
      value = n.childForFieldName('value')
    } else if (n.type === 'assignment' || n.type === 'assignment_expression') {
      name = n.childForFieldName('left')
      value = n.childForFieldName('right')
    }
    if (name && value && /^[A-Za-z_$][\w$]*$/.test(name.text)) pairs.push({ name: name.text, value: value.text })
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const p of pairs) {
      if (tainted.has(p.name)) continue
      if ([...tainted].some((t) => mentions(p.value, t) || p.value.replace(/:\s*$/, '') === t)) {
        tainted.add(p.name)
        changed = true
      }
    }
  }
  return tainted
}

/**
 * Whether a body asserts: a call `isAssert` accepts, a call to a function in
 * the same file that asserts, or a call to a function the index knows asserts.
 */
export function asserts(file: ParsedFile, body: Node, index: ProjectIndex, isAssert: (c: Call) => boolean, extra: readonly string[]): boolean {
  const helpers = assertingHelpers(file, isAssert)
  const known = index.asserting[file.lang]
  return callsIn(file, body).some((c) => isAssert(c) || extra.includes(c.name) || extra.includes(c.callee) || helpers.has(c.name) || known.has(c.name))
}

const helperCache = new WeakMap<Node, Set<string>>()

/** Functions in this file whose body asserts, directly or through another such function. */
export function assertingHelpers(file: ParsedFile, isAssert: (c: Call) => boolean): Set<string> {
  const hit = helperCache.get(file.root)
  if (hit) return hit
  const funcs = functions(file)
  const out = new Set<string>()
  for (let changed = true; changed; ) {
    changed = false
    for (const f of funcs) {
      if (out.has(f.name)) continue
      if (callsIn(file, f.body).some((c) => isAssert(c) || out.has(c.name))) {
        out.add(f.name)
        changed = true
      }
    }
  }
  helperCache.set(file.root, out)
  return out
}

/** Whether an import names a forbidden module, path or glob. */
export function forbidden(imp: string, rule: string): boolean {
  return imp === rule || imp.startsWith(`${rule}.`) || imp.startsWith(`${rule}/`) || (/[*?{]/.test(rule) && matchGlob(rule, imp))
}

/**
 * The forbidden module a file reaches for its layer, directly or through
 * project files it imports, with the direct import that leads there.
 */
export function layerViolations(ctx: RuleContext, direct: { name: string; node: Node }[]): { node: Node; via: string; reached: string; path: string[] }[] {
  const layers = (ctx.options.layers ?? {}) as Record<string, unknown>
  const layer = ctx.file.layer
  if (!layer || !Array.isArray(layers[layer])) return []
  const rules = (layers[layer] as unknown[]).filter((x): x is string => typeof x === 'string')
  const out: { node: Node; via: string; reached: string; path: string[] }[] = []
  for (const d of direct) {
    const path = reach(d.name, rules, ctx.index, new Set())
    if (path) out.push({ node: d.node, via: d.name, reached: path[path.length - 1], path })
  }
  return out
}

function reach(imp: string, rules: string[], index: ProjectIndex, seen: Set<string>): string[] | null {
  const hit = rules.find((r) => forbidden(imp, r))
  if (hit) return [imp]
  const file = index.defines.get(imp)
  if (!file || seen.has(file)) return null
  seen.add(file)
  for (const next of index.imports.get(file) ?? []) {
    const p = reach(next, rules, index, seen)
    if (p) return [imp, ...p]
  }
  return null
}

/** Keyword value text in an Elixir argument list: `async: true` gives `true`. */
export function keyword(args: Node[], key: string): string | null {
  for (const a of args) {
    if (a.type !== 'keywords') continue
    for (const p of a.namedChildren) {
      if (p?.type !== 'pair') continue
      const k = p.childForFieldName('key')?.text.replace(/:\s*$/, '').trim()
      if (k === key) return p.childForFieldName('value')?.text ?? null
    }
  }
  return null
}

/** Literal length of an Elixir list or range, a GDScript `range(...)` or array, a JS array: null when not literal. */
export function literalCount(node: Node | null | undefined): number | null {
  if (!node) return null
  if (node.type === 'list' || node.type === 'array') return node.namedChildren.filter((c) => c && c.type !== 'comment').length
  if (node.type === 'binary_operator' && node.childForFieldName('operator')?.text === '..') return elixirRangeCount(node)
  if (node.type === 'call' && node.namedChildren[0]?.text === 'range') return gdscriptRangeCount(node)
  return null
}

/** Elements in an Elixir `a..b` range with integer ends. */
function elixirRangeCount(node: Node): number | null {
  const a = Number(node.childForFieldName('left')?.text)
  const b = Number(node.childForFieldName('right')?.text)
  return Number.isInteger(a) && Number.isInteger(b) ? Math.abs(b - a) + 1 : null
}

/** Iterations of a GDScript `range(end)`, `range(start, end)` or `range(start, end, step)` with integer arguments. */
function gdscriptRangeCount(node: Node): number | null {
  const nums = (node.childForFieldName('arguments')?.namedChildren ?? []).map((c) => Number(c?.text))
  if (!nums.length || nums.some((n) => !Number.isInteger(n))) return null
  const [start, end, step] = nums.length === 1 ? [0, nums[0]!, 1] : [nums[0]!, nums[1]!, nums[2] ?? 1]
  return step > 0 ? Math.max(0, Math.ceil((end - start) / step)) : null
}

/** A JavaScript specifier as the index keys it: relative ones become project paths without extension. */
export function resolveSpecifier(from: string, spec: string): string {
  if (!spec.startsWith('.')) return spec
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\.[cm]?[jt]sx?$/, '')
}

/**
 * A literal's identity, for telling whether a test's expected value copies a
 * constant: `n:240` for numbers (and strings that are plain decimal numbers),
 * `s:<text>` for other strings, whitespace removed as the test view removes it.
 * Null for anything else, and for strings with interpolation.
 */
export function literalKey(text: string): string | null {
  const t = text.replace(/\s+/g, '')
  const q = /^(["'`])(.*)\1$/s.exec(t)
  const body = q ? q[2] : t
  if (q && /\$\{|#\{/.test(body)) return null
  if (/^-?(0|[1-9][\d_]*)(\.\d+)?$/.test(body)) return `n:${Number(body.replace(/_/g, ''))}`
  return q ? `s:${body}` : null
}

/**
 * True when a literal is unlikely to match a constant by chance. Small numbers
 * (counts, rows, single-step fractions like 0.5) recur everywhere, so a number
 * counts from 10 up or with two decimal places; a string from three characters.
 */
export function distinctive(key: string): boolean {
  if (!key.startsWith('n:')) return key.length >= 5
  const v = key.slice(2)
  return Math.abs(Number(v)) >= 10 || (v.split('.')[1]?.length ?? 0) >= 2
}

const TEST_FILE = /(^|\/)(test|tests|e2e|spec|specs|__tests__)\/|_test\.(exs?|gd)$|\.(spec|test)\.[cm]?[jt]sx?$/

export interface CopiedConstant {
  assertion: Assertion
  constant: Constant
  /** The code file that defines the constant. */
  file: string
  /** The name the test reaches that file by: a module, class, `res://` path or resolved specifier. */
  via: string
}

/**
 * Exact-value assertions whose expected literal equals a constant in a code
 * file the test imports directly. Bounds and ranges are not copies; test files
 * and helpers are not code under test; small numbers and short strings match
 * too often by chance to count; and a number counts only when the value under
 * test shares a name word with the constant. Strings never count: a state
 * name, a storage key or displayed copy is the behaviour under test.
 */
export function copiedConstants(ctx: RuleContext): CopiedConstant[] {
  const reached = reachedCode(ctx)
  if (!reached.size) return []
  const out: CopiedConstant[] = []
  for (const a of fileView(ctx.file).cases.flatMap((c) => c.asserts)) {
    const key = a.expected === null || a.strength !== 3 ? null : literalKey(a.expected)
    // Numbers only: a string constant is a name, a key or copy, and is the behaviour under test.
    const hit = key?.startsWith('n:') && distinctive(key) ? constantWithKey(ctx.index, reached, key) : null
    if (hit && sharesName(a.subject, hit.constant.name)) out.push({ assertion: a, ...hit })
  }
  return out
}

/** Words in names that say nothing about which value is meant. */
const GENERIC_WORDS = new Set(['max', 'min', 'ms', 'sec', 'secs', 'seconds', 'default', 'count', 'num', 'size', 'total', 'limit', 'value', 'get', 'set', 'is', 'new', 'by'])

/** The words of identifiers in source text: `ride.cruiseSpeed`, `CRUISE_SPEED` and `@cruise_speed` all hold `cruise` and `speed`. */
export function nameWords(text: string): Set<string> {
  const words = text.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/)
  return new Set(words.filter((w) => w.length >= 2 && !GENERIC_WORDS.has(w) && !/^\d+$/.test(w)))
}

/**
 * A number equal to a constant is a copy only when the value under test is
 * named like the constant: `ride.speed` and `CRUISE_SPEED`. Equal numbers with
 * unrelated names (`turret_clock` and `MAX_ENTITIES`, both 18) are chance.
 */
function sharesName(subject: string, constant: string): boolean {
  const mine = nameWords(constant)
  return [...nameWords(subject)].some((w) => mine.has(w))
}

/** Code files with constants that the file imports directly, each with the name that reaches it. */
function reachedCode(ctx: RuleContext): Map<string, string> {
  const reached = new Map<string, string>()
  for (const imp of ctx.index.imports.get(ctx.file.path) ?? []) {
    const f = ctx.index.defines.get(imp)
    if (f && f !== ctx.file.path && !TEST_FILE.test(f) && !reached.has(f) && ctx.index.constants.get(f)?.length) reached.set(f, imp)
  }
  return reached
}

function constantWithKey(index: ProjectIndex, reached: Map<string, string>, key: string): Omit<CopiedConstant, 'assertion'> | null {
  for (const [file, via] of reached) {
    const constant = index.constants.get(file)!.find((k) => k.key === key)
    if (constant) return { constant, file, via }
  }
  return null
}

/** The message every stack's `change-detector` uses. */
export const copiedMessage = (c: CopiedConstant): string => `\`${c.constant.text}\` copies \`${c.constant.name}\` from \`${c.file}\`: tuning that constant breaks this test though nothing is wrong.`

/** A float literal whose value is not a whole number: `0.1`, `-2.5`, `1.5e-3`. Whole floats (`1.0`) compare exactly as integers do. */
export function fractionalFloat(text: string): boolean {
  const t = text.replace(/[\s_]/g, '')
  if (!/^-?(\d+\.\d*|\.\d+|\d+(\.\d*)?e[-+]?\d+)$/i.test(t)) return false
  const v = Number(t)
  return Number.isFinite(v) && !Number.isInteger(v)
}

/** A fraction a float holds exactly and scales by exactly: 0.5, 0.25, 0.125 and so on. Arithmetic with one rounds no differently in any order. */
export function halving(text: string): boolean {
  const v = Math.abs(Number(text.replace(/[\s_]/g, '')))
  return v > 0 && v < 1 && Number.isInteger(Math.log2(v))
}

/** A host and literal port in a URL or address: `localhost:4001`, `127.0.0.1:8080`. */
const LOCAL_PORT = /(?<![\w.-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})\b/

/**
 * The `host:port` a string names with a port a test could bind, or null.
 * Port 0 asks the OS for a free one, and a port below 1024 needs root to bind:
 * tests name one (`127.0.0.1:1`) as an address where nothing listens.
 */
export function localPort(text: string): string | null {
  const m = LOCAL_PORT.exec(text)
  return m && Number(m[1]) >= 1024 ? m[0] : null
}

/** A literal port a test could bind: an integer from 1024 up (see `localPort`). */
export const bindablePort = (text: string): boolean => /^\d[\d_]*$/.test(text) && Number(text.replace(/_/g, '')) >= 1024

const IDENT_EDGE = '[\\w$@.:]'

/**
 * Text with the names a case bound replaced by what it bound them to, a few
 * levels deep: `Repo.all(q)` with `q = from(i in Item)` reads `Repo.all(from(i in Item))`.
 * A name is replaced only where it stands alone, not as a field, key or call.
 */
export function expandNames(text: string, vars: ReadonlyMap<string, string>, depth = 3): string {
  let out = text
  for (let i = 0; i < depth; i++) {
    let changed = false
    for (const [name, value] of vars) {
      const re = new RegExp(`(^|[^\\w$@.:])${name.replace(/[$]/g, '\\$')}(?!${IDENT_EDGE}|\\s*\\(|\\s*:)`, 'g')
      const next = out.replace(re, (_, pre: string) => `${pre}(${value})`)
      if (next !== out) {
        out = next
        changed = true
      }
    }
    if (!changed) break
  }
  return out
}

/** The text inside the parentheses that open at `open`, or null when they do not close. */
export function balanced(text: string, open: number): string | null {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i)
  }
  return null
}

/** The message every stack's `tight-timeout` uses. */
export const tightMessage = (what: string, ms: number): string => `\`${what}\` allows only ${ms} ms: a deadline is not a wait, and a loaded machine misses one this short.`

/** The message every stack's `float-equality` uses. */
export const floatMessage = (source: string): string => `\`${source}\` compares the result of float arithmetic exactly: it passes on every rerun, but a reordering of the arithmetic (a refactor, or a build or CPU that fuses a multiply and an add) changes the last bit and fails it.`

// ---------------------------------------------------------------- clock readings

const ARITH = new Set(['binary_operator', 'binary_expression'])
const sameNode = (a: Node | null | undefined, b: Node | null | undefined) => !!a && !!b && a.startIndex === b.startIndex && a.endIndex === b.endIndex && a.type === b.type

/** A binary node's operator and operands, in any of the three grammars. */
function binary(n: Node): { op: string; left: Node | null; right: Node | null } {
  const op = n.childForFieldName('operator')?.text ?? n.children.find((c) => c && !c.isNamed)?.text ?? ''
  return { op, left: n.childForFieldName('left') ?? n.namedChildren[0] ?? null, right: n.childForFieldName('right') ?? n.namedChildren[1] ?? null }
}

/** The whole expression a call node is the end of: `Time.get_unix_time_from_system()`, `(Date.now())`. */
function outer(n: Node): Node {
  let e = n
  while (e.parent && (e.parent.type === 'attribute' || e.parent.type === 'parenthesized_expression') && e.parent.endIndex >= e.endIndex) e = e.parent
  return e
}

/** Elixir date arithmetic that takes a reading as its first argument or pipe input. */
const DATE_SHIFT = /^(DateTime|NaiveDateTime|Date|Time)\.(add|shift|diff)$|^Timex\.(shift|diff)$/

function callTarget(call: Node): string {
  return (call.childForFieldName('target')?.text ?? '').replace(/\s+/g, '')
}

/** The expression that shifts the reading `e`: `e - 60`, `DateTime.add(e, -60)`, `e |> DateTime.add(60)`. Null when it is used bare. */
function shiftOf(e: Node): Node | null {
  const p = e.parent
  if (!p) return null
  if (ARITH.has(p.type)) {
    const b = binary(p)
    if (b.op === '+' || b.op === '-') return p
    if (b.op === '|>' && sameNode(b.left, e) && b.right?.type === 'call' && DATE_SHIFT.test(callTarget(b.right))) return p
  }
  if (p.type === 'arguments' && p.parent?.type === 'call' && DATE_SHIFT.test(callTarget(p.parent)) && sameNode(p.namedChildren[0], e)) return p.parent
  return null
}

/** The end of a pipe chain that carries a value on: `e |> DateTime.truncate(:second)`. */
function pipeEnd(e: Node): Node {
  let x = e
  while (x.parent && ARITH.has(x.parent.type) && binary(x.parent).op === '|>' && sameNode(binary(x.parent).left, x)) x = x.parent
  return x
}

/** How each kind of parent binds its value `x` to a name. */
const BINDERS: Record<string, (p: Node, x: Node) => string | null> = {
  variable_declarator: (p) => p.childForFieldName('name')?.text ?? null,
  variable_statement: (p) => p.childForFieldName('name')?.text ?? null,
  assignment: (p, x) => (sameNode(p.childForFieldName('right'), x) ? (p.childForFieldName('left')?.text ?? null) : null),
  assignment_expression: (p, x) => (sameNode(p.childForFieldName('right'), x) ? (p.childForFieldName('left')?.text ?? null) : null),
  pair: (p) => p.childForFieldName('key')?.text ?? null,
}

/** The name an expression is bound to: `x = e`, `const x = e`, `{ x: e }`, `x: e`, `"x" => e`. */
function bindingName(e: Node): string | null {
  const x = pipeEnd(e)
  const p = x.parent
  if (!p) return null
  if (ARITH.has(p.type)) {
    const b = binary(p)
    return (b.op === '=' || b.op === '=>') && sameNode(b.right, x) ? (b.left?.text ?? null) : null
  }
  return BINDERS[p.type]?.(p, x) ?? null
}

/** Names of the moment an elapsed time is measured from. */
const START_WORDS = new Set(['start', 'started', 'starts', 'since', 'begin', 'began', 'begun'])

function isStartName(name: string | null): boolean {
  if (!name) return false
  return name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((w) => START_WORDS.has(w))
}

/** True when the identifier is the target of a binding rather than a use. */
function isBindingTarget(id: Node): boolean {
  const p = id.parent
  if (!p) return false
  if (p.type === 'variable_declarator' || p.type === 'variable_statement') return sameNode(p.childForFieldName('name'), id)
  if (p.type === 'assignment' || p.type === 'assignment_expression') return sameNode(p.childForFieldName('left'), id)
  return ARITH.has(p.type) && binary(p).op === '=' && sameNode(binary(p).left, id)
}

/** True when `name` is used only to measure an elapsed time: `reading - name`, or `DateTime.diff(reading, name)`. */
function onlyElapsed(file: ParsedFile, name: string, isReading: (n: Node) => boolean): boolean {
  const uses = descendants(file.root, (n) => n.type === 'identifier' && n.text === name).filter((n) => !isBindingTarget(n))
  return (
    uses.length > 0 &&
    uses.every((u) => {
      const p = outer(u).parent
      if (p && ARITH.has(p.type)) {
        const b = binary(p)
        return b.op === '-' && !!b.left && isReading(b.left)
      }
      return !!p && p.type === 'arguments' && p.parent?.type === 'call' && /\.diff$/.test(callTarget(p.parent)) && !!p.namedChildren[0] && isReading(p.namedChildren[0])
    })
  )
}

/**
 * The clock readings that make a test depend on when it runs. Left out: a
 * reading shifted by an offset or by date arithmetic (an expired token, a
 * lease, a reset date fed to code that reads the clock itself), unless it is
 * bound to the start of an elapsed time the code under test measures and
 * renders (`started`, `since`); and a reading only subtracted from another
 * (an elapsed time the test measures itself, such as a watchdog).
 */
export function countingReadings(file: ParsedFile, readings: readonly Node[]): Node[] {
  const spans = new Set(readings.map((r) => `${outer(r).startIndex}:${outer(r).endIndex}`))
  const isReading = (n: Node) => spans.has(`${n.startIndex}:${n.endIndex}`)
  return readings.filter((r) => {
    const e = outer(r)
    const shifted = shiftOf(e)
    if (shifted) return isStartName(bindingName(shifted))
    const name = bindingName(e)
    return !(name && /^[A-Za-z_$][\w$]*$/.test(name) && onlyElapsed(file, name, isReading))
  })
}
