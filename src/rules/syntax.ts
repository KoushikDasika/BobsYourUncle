import type { Node } from '../lang/treesitter.js'
import type { Lang, ParsedFile } from './types.js'

/**
 * The few shapes every rule reads, extracted the same way for each grammar:
 * calls, test cases, function definitions, comments, imports and string values.
 */

export interface Call {
  /** The function or method name: `sleep`, `create_timer`, `waitForTimeout`. */
  name: string
  /** What it is called on, whitespace removed: `Process`, `:timer`, `get_tree()`, `page`. Empty for a bare call. */
  receiver: string
  /** `receiver.name`, or `name` alone. */
  callee: string
  node: Node
  args: Node[]
  /** JavaScript `new X(...)`. */
  isNew?: boolean
}

export interface TestCase {
  name: string
  node: Node
  body: Node
}

export interface FuncDef {
  name: string
  node: Node
  body: Node
}

const squash = (s: string) => s.replace(/\s+/g, '')

function named(node: Node | null): Node[] {
  return node ? (node.namedChildren.filter(Boolean) as Node[]) : []
}

/** Depth-first, in source order. */
export function descendants(node: Node, keep: (n: Node) => boolean): Node[] {
  const out: Node[] = []
  const stack: Node[] = [node]
  while (stack.length) {
    const n = stack.pop()!
    if (keep(n)) out.push(n)
    const kids = n.children
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i]
      if (k) stack.push(k)
    }
  }
  return out
}

function elixirCall(n: Node): Call | null {
  if (n.type !== 'call') return null
  const target = n.childForFieldName('target')
  if (!target) return null
  const args = named(n.namedChildren.find((c) => c?.type === 'arguments') ?? null)
  if (target.type === 'identifier') return { name: target.text, receiver: '', callee: target.text, node: n, args }
  if (target.type === 'dot') {
    const left = target.childForFieldName('left')
    const right = target.childForFieldName('right')
    if (!left || !right) return null
    const receiver = squash(left.text)
    return { name: right.text, receiver, callee: `${receiver}.${right.text}`, node: n, args }
  }
  return null
}

function gdscriptCall(n: Node): Call | null {
  if (n.type === 'call') {
    const fn = n.namedChildren[0]
    if (!fn || fn.type !== 'identifier') return null
    return { name: fn.text, receiver: '', callee: fn.text, node: n, args: named(n.childForFieldName('arguments')) }
  }
  if (n.type === 'attribute_call') {
    const fn = n.namedChildren[0]
    const parent = n.parent
    if (!fn || !parent || parent.type !== 'attribute') return null
    const receiver = squash(parent.text.slice(0, n.startIndex - parent.startIndex)).replace(/\.$/, '')
    return { name: fn.text, receiver, callee: receiver ? `${receiver}.${fn.text}` : fn.text, node: n, args: named(n.childForFieldName('arguments')) }
  }
  return null
}

function jsCall(n: Node): Call | null {
  if (n.type === 'new_expression') {
    const ctor = n.childForFieldName('constructor')
    if (!ctor) return null
    const name = squash(ctor.text)
    return { name, receiver: '', callee: name, node: n, args: named(n.childForFieldName('arguments')), isNew: true }
  }
  if (n.type !== 'call_expression') return null
  const fn = n.childForFieldName('function')
  if (!fn) return null
  const args = named(n.childForFieldName('arguments'))
  if (fn.type === 'member_expression') {
    const obj = fn.childForFieldName('object')
    const prop = fn.childForFieldName('property')
    if (!obj || !prop) return null
    const receiver = squash(obj.text)
    return { name: prop.text, receiver, callee: `${receiver}.${prop.text}`, node: n, args }
  }
  const name = squash(fn.text)
  return { name, receiver: '', callee: name, node: n, args }
}

const CALL: Record<Lang, (n: Node) => Call | null> = { elixir: elixirCall, gdscript: gdscriptCall, javascript: jsCall }
const CALL_TYPES = new Set(['call', 'attribute_call', 'call_expression', 'new_expression'])

/** Every call under `node`, in source order. */
export function calls(node: Node, lang: Lang): Call[] {
  const out: Call[] = []
  for (const n of descendants(node, (x) => CALL_TYPES.has(x.type))) {
    const c = CALL[lang](n)
    if (c) out.push(c)
  }
  return out
}

/** The value of a string literal, interpolations kept as written; null for anything else. */
export function stringValue(node: Node | null | undefined): string | null {
  if (!node) return null
  switch (node.type) {
    case 'string':
    case 'template_string': {
      const t = node.text
      if (t.startsWith('"""') || t.startsWith("'''")) return t.slice(3, -3)
      if (/^[&^]"/.test(t)) return t.slice(2, -1)
      return t.slice(1, -1)
    }
    case 'charlist':
      return node.text.slice(1, -1)
    default:
      return null
  }
}

/** The last argument when it is a function: a Playwright test's callback. */
function callback(c: Call): Node | null {
  const last = c.args[c.args.length - 1]
  if (!last || (last.type !== 'arrow_function' && last.type !== 'function_expression' && last.type !== 'function')) return null
  return last
}

function doBlock(n: Node): Node | null {
  return n.namedChildren.find((c) => c?.type === 'do_block') ?? null
}

const JS_TEST = new Set(['test', 'it', 'test.only', 'it.only', 'test.fail', 'test.slow'])

/** The test cases in a file: ExUnit `test`, GdUnit4 `func test_*`, Playwright `test(...)`. */
export function testCases(file: ParsedFile): TestCase[] {
  const out: TestCase[] = []
  if (file.lang === 'gdscript') {
    for (const n of descendants(file.root, (x) => x.type === 'function_definition')) {
      const name = n.childForFieldName('name')?.text ?? ''
      const body = n.childForFieldName('body')
      if (name.startsWith('test') && body) out.push({ name, node: n, body })
    }
    return out
  }
  for (const c of calls(file.root, file.lang)) {
    if (file.lang === 'elixir') {
      const body = doBlock(c.node)
      if (c.callee !== 'test' || !body) continue
      out.push({ name: stringValue(c.args[0]) ?? c.args[0]?.text ?? '', node: c.node, body })
    } else {
      if (!JS_TEST.has(c.callee)) continue
      const fn = callback(c)
      const body = fn?.childForFieldName('body')
      if (!fn || !body) continue
      out.push({ name: stringValue(c.args[0]) ?? c.args[0]?.text ?? '', node: c.node, body })
    }
  }
  return out
}

/** A Playwright hook (`test.beforeAll`, `test.beforeEach`, ...) or ExUnit `setup_all`/`setup` body, by name. */
export function hooks(file: ParsedFile, names: readonly string[]): { name: string; node: Node; body: Node }[] {
  const out: { name: string; node: Node; body: Node }[] = []
  if (file.lang === 'gdscript') {
    for (const f of functions(file)) if (names.includes(f.name)) out.push(f)
    return out
  }
  for (const c of calls(file.root, file.lang)) {
    if (!names.includes(c.callee)) continue
    const body = file.lang === 'elixir' ? doBlock(c.node) : callback(c)?.childForFieldName('body')
    if (body) out.push({ name: c.callee, node: c.node, body })
  }
  return out
}

/** Function definitions in a file: Elixir `def`/`defp`, GDScript `func`, JavaScript functions and arrow constants. */
export function functions(file: ParsedFile): FuncDef[] {
  const out: FuncDef[] = []
  if (file.lang === 'gdscript') {
    for (const n of descendants(file.root, (x) => x.type === 'function_definition')) {
      const name = n.childForFieldName('name')?.text
      const body = n.childForFieldName('body')
      if (name && body) out.push({ name, node: n, body })
    }
  } else if (file.lang === 'elixir') {
    for (const c of calls(file.root, 'elixir')) {
      if (!['def', 'defp', 'defmacro', 'defmacrop'].includes(c.callee)) continue
      const head = c.args[0]
      const nameNode = head?.type === 'call' ? head.childForFieldName('target') : head?.type === 'binary_operator' ? head.childForFieldName('left')?.childForFieldName('target') : head
      const body = doBlock(c.node) ?? c.args[1] ?? null
      if (nameNode && body) out.push({ name: nameNode.text, node: c.node, body })
    }
  } else {
    for (const n of descendants(file.root, (x) => x.type === 'function_declaration' || x.type === 'variable_declarator' || x.type === 'method_definition')) {
      const name = n.childForFieldName('name')
      let body: Node | null = null
      if (n.type === 'variable_declarator') {
        const v = n.childForFieldName('value')
        if (v && (v.type === 'arrow_function' || v.type === 'function_expression')) body = v.childForFieldName('body')
      } else body = n.childForFieldName('body')
      if (name && body) out.push({ name: name.text, node: n, body })
    }
  }
  return out
}

export interface Comment {
  line: number
  text: string
  node: Node
}

/** Comments with their text, markers removed. */
export function comments(file: ParsedFile): Comment[] {
  return descendants(file.root, (n) => n.type === 'comment').map((n) => ({
    line: n.startPosition.row + 1,
    text: n.text.replace(/^(#+|\/\/+|\/\*+)\s?/, '').replace(/\*+\/$/, '').trim(),
    node: n,
  }))
}

/** What a file imports: modules it aliases or calls (Elixir), `res://` paths and classes (GDScript), specifiers (JS). */
export function imports(file: ParsedFile): string[] {
  const out = new Set<string>()
  if (file.lang === 'elixir') {
    for (const c of calls(file.root, 'elixir')) {
      if (['alias', 'import', 'use', 'require'].includes(c.callee) && c.args[0]) {
        const t = squash(c.args[0].text)
        const brace = /^(.*)\.\{(.*)\}$/.exec(t)
        if (brace) for (const part of brace[2].split(',')) out.add(`${brace[1]}.${part}`)
        else out.add(t)
      } else if (/^[A-Z][\w.]*$/.test(c.receiver)) out.add(c.receiver)
    }
  } else if (file.lang === 'gdscript') {
    for (const c of calls(file.root, 'gdscript')) {
      if ((c.callee === 'preload' || c.callee === 'load') && stringValue(c.args[0])) out.add(stringValue(c.args[0])!)
      else if (/^[A-Z]\w*$/.test(c.receiver)) out.add(c.receiver)
    }
    for (const n of descendants(file.root, (x) => x.type === 'extends_statement')) {
      const s = n.namedChildren[0]
      if (s) out.add(stringValue(s) ?? s.text)
    }
  } else {
    for (const n of descendants(file.root, (x) => x.type === 'import_statement')) {
      const v = stringValue(n.childForFieldName('source'))
      if (v) out.add(v)
    }
    for (const c of calls(file.root, 'javascript')) {
      if ((c.callee === 'require' || c.callee === 'import') && stringValue(c.args[0])) out.add(stringValue(c.args[0])!)
    }
  }
  return [...out]
}

/** The innermost test case or function a node sits in, for a stable subject. */
export function enclosingName(node: Node, cases: TestCase[], funcs: FuncDef[]): string {
  const inside = (outer: Node) => node.startIndex >= outer.startIndex && node.endIndex <= outer.endIndex
  let best: { name: string; size: number } | null = null
  for (const c of cases) if (inside(c.node) && (!best || c.node.endIndex - c.node.startIndex < best.size)) best = { name: `test ${c.name}`, size: c.node.endIndex - c.node.startIndex }
  for (const f of funcs) if (inside(f.node) && (!best || f.node.endIndex - f.node.startIndex < best.size)) best = { name: f.name, size: f.node.endIndex - f.node.startIndex }
  return best?.name ?? '(top level)'
}
