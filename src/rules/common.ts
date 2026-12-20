import path from 'node:path'
import type { Node } from '../lang/treesitter.js'
import { matchGlob } from '../core/glob.js'
import { calls, descendants, functions, type Call } from './syntax.js'
import type { ParsedFile, ProjectIndex, Report, RuleContext } from './types.js'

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
