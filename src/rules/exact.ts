/**
 * Exact float arithmetic: an expression of numeric literals and constants
 * that a binary64 float computes with no rounding at any step. Such a value
 * is the same in any order of evaluation, so comparing it exactly cannot
 * flip. Pure: the values come from the parse tree and the project index.
 */
import type { Node } from '../lang/treesitter.js'
import type { ExactValue, Lang, ParsedFile, ProjectIndex } from './types.js'

/** An exact rational; `int` when every operand was an integer literal (GDScript divides those as integers). */
interface Q {
  n: bigint
  d: bigint
  int: boolean
}

const abs = (x: bigint) => (x < 0n ? -x : x)
const gcd = (a: bigint, b: bigint): bigint => {
  let [x, y] = [abs(a), abs(b)]
  while (y) [x, y] = [y, x % y]
  return x
}

function make(n: bigint, d: bigint, int: boolean): Q | null {
  if (d === 0n) return null
  if (d < 0n) [n, d] = [-n, -d]
  const g = gcd(n, d) || 1n
  return { n: n / g, d: d / g, int }
}

const TWO53 = 2n ** 53n

/** A binary64 float holds it exactly: a power-of-two denominator and at most 53 significant bits, in the normal range. */
function representable(q: Q): boolean {
  if (q.d & (q.d - 1n)) return false
  let m = abs(q.n)
  if (m === 0n) return true
  while (!(m & 1n)) m >>= 1n
  return m < TWO53 && q.d <= 2n ** 1022n && abs(q.n) < 2n ** 1023n * q.d
}

/** A decimal literal (`1.5`, `30`, `2e3`, `1_000.25`) as an exact rational. Null for anything else. */
export function literal(text: string): Q | null {
  const t = text.replace(/_/g, '')
  const m = /^(\d+)(?:\.(\d*))?(?:e([-+]?\d+))?$|^\.(\d+)(?:e([-+]?\d+))?$/i.exec(t)
  if (!m) return null
  const [whole, frac, exp] = m[4] !== undefined ? ['0', m[4], m[5]] : [m[1]!, m[2] ?? '', m[3]]
  const isInt = m[4] === undefined && m[2] === undefined && m[3] === undefined
  let n = BigInt(whole + frac)
  let d = 10n ** BigInt(frac.length)
  const e = Number(exp ?? 0)
  if (Math.abs(e) > 400) return null
  if (e > 0) n *= 10n ** BigInt(e)
  else if (e < 0) d *= 10n ** BigInt(-e)
  return make(n, d, isInt)
}

/** A float that is exact, back to a rational. */
function fromValue(v: ExactValue): Q | null {
  if (!Number.isFinite(v.value)) return null
  let x = v.value
  let d = 1n
  while (!Number.isInteger(x)) {
    x *= 2
    d *= 2n
  }
  return make(BigInt(x), d, v.int)
}

const OPS: Record<string, (a: Q, b: Q, lang: Lang) => Q | null> = {
  '+': (a, b) => make(a.n * b.d + b.n * a.d, a.d * b.d, a.int && b.int),
  '-': (a, b) => make(a.n * b.d - b.n * a.d, a.d * b.d, a.int && b.int),
  '*': (a, b) => make(a.n * b.n, a.d * b.d, a.int && b.int),
  // GDScript divides two integers as integers; that is not this arithmetic.
  '/': (a, b, lang) => (lang === 'gdscript' && a.int && b.int ? null : make(a.n * b.d, a.d * b.n, false)),
}

/** How a name in an expression resolves: a constant's exact value, or null. */
export type Resolve = (n: Node) => ExactValue | null

const NUMBER = new Set(['integer', 'float', 'number'])
const GROUP = new Set(['parenthesized_expression', 'block'])
const NAME = new Set(['identifier', 'attribute', 'member_expression'])

const operator = (n: Node) => n.childForFieldName('operator')?.text ?? n.children.find((c) => c && !c.isNamed)?.text ?? ''

/** `-x`, `+x`. */
function unary(n: Node, lang: Lang, resolve: Resolve, depth: number): Q | null {
  const op = operator(n)
  if (op !== '-' && op !== '+') return null
  const x = fold(n.namedChildren[n.namedChildren.length - 1], lang, resolve, depth + 1)
  return x && op === '-' ? { ...x, n: -x.n } : x
}

/** `a op b`, when both fold and the result is exact. */
function binary(n: Node, lang: Lang, resolve: Resolve, depth: number): Q | null {
  const f = OPS[operator(n)]
  if (!f) return null
  const a = fold(n.childForFieldName('left') ?? n.namedChildren[0], lang, resolve, depth + 1)
  const b = a && fold(n.childForFieldName('right') ?? n.namedChildren[1], lang, resolve, depth + 1)
  const q = b && f(a, b, lang)
  return q && representable(q) ? q : null
}

/** The exact value of an expression, or null when any step is not exact or not known. */
export function fold(n: Node | null | undefined, lang: Lang, resolve: Resolve, depth = 0): Q | null {
  if (!n || depth > 32) return null
  if (NUMBER.has(n.type)) {
    // `1.1` is already rounded when it is read: only a literal a float holds exactly is exact.
    const q = literal(n.text)
    return q && representable(q) ? q : null
  }
  if (GROUP.has(n.type)) return n.namedChildren.length === 1 ? fold(n.namedChildren[0], lang, resolve, depth + 1) : null
  if (n.type === 'unary_operator' && operator(n) === '@') return value(resolve(n))
  if (n.type === 'unary_operator' || n.type === 'unary_expression') return unary(n, lang, resolve, depth)
  if (n.type === 'binary_operator' || n.type === 'binary_expression') return binary(n, lang, resolve, depth)
  return NAME.has(n.type) ? value(resolve(n)) : null
}

const value = (v: ExactValue | null) => (v ? fromValue(v) : null)

/** The value as the index keeps it. */
export function toExact(q: Q): ExactValue {
  return { value: Number(q.n) / Number(q.d), int: q.int }
}

/** True when the expression is exact float arithmetic: every step folds with no rounding. */
export const exact = (n: Node | null | undefined, lang: Lang, resolve: Resolve): boolean => fold(n, lang, resolve) !== null

/** The name a constant reference is indexed under: `HP`, `@hp`; for GDScript `Lob.HP`, the class and the name. */
function reference(n: Node, lang: Lang): { owner: string | null; name: string } | null {
  if (lang === 'elixir') return n.type === 'unary_operator' && n.namedChildren[0]?.type === 'identifier' ? { owner: null, name: `@${n.namedChildren[0].text}` } : null
  if (n.type === 'identifier') return { owner: null, name: n.text }
  const parts = n.namedChildren
  if (lang === 'gdscript' && n.type === 'attribute' && parts.length === 2 && parts.every((p) => p?.type === 'identifier')) return { owner: parts[0]!.text, name: parts[1]!.text }
  return null
}

/** GDScript `const Lob = preload("res://scripts/core/lob.gd")` in a file: name to `res://` path. */
function preloads(file: ParsedFile): Map<string, string> {
  const out = new Map<string, string>()
  if (file.lang !== 'gdscript') return out
  for (const c of file.root.namedChildren) {
    if (c?.type !== 'const_statement') continue
    const name = c.childForFieldName('name')?.text ?? c.namedChildren[0]?.text
    const m = /^(?:pre)?load\(\s*"(res:\/\/[^"]+)"\s*\)$/.exec(c.namedChildren[c.namedChildren.length - 1]?.text ?? '')
    if (name && m) out.set(name, m[1]!)
  }
  return out
}

/** Resolves constants of a file, and for GDScript of a class by `class_name` or by a preloaded script's constant. */
export function resolver(file: ParsedFile, index: ProjectIndex): Resolve {
  let loaded: Map<string, string> | null = null
  const owner = (name: string) => {
    loaded ??= preloads(file)
    return index.defines.get(name) ?? index.defines.get(loaded.get(name) ?? '')
  }
  return (n) => {
    const ref = reference(n, file.lang)
    if (!ref) return null
    const where = ref.owner === null ? file.path : owner(ref.owner)
    return where ? (index.exact.get(where)?.get(ref.name) ?? null) : null
  }
}

/** The file's constants whose values are exact float arithmetic, given each constant's value node. */
export function exactConstants(lang: Lang, values: ReadonlyMap<string, Node>): Map<string, ExactValue> {
  const out = new Map<string, ExactValue>()
  const busy = new Set<string>()
  const of = (name: string): ExactValue | null => {
    if (out.has(name)) return out.get(name)!
    const v = values.get(name)
    if (!v || busy.has(name)) return null
    busy.add(name)
    const q = fold(v, lang, (n) => {
      const ref = reference(n, lang)
      return ref && ref.owner === null ? of(ref.name) : null
    })
    busy.delete(name)
    if (q) out.set(name, toExact(q))
    return q ? toExact(q) : null
  }
  for (const name of values.keys()) of(name)
  return out
}
