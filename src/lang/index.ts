import path from 'node:path'
import { assertingHelpers, literalKey, resolveSpecifier } from '../rules/common.js'
import { elixirDefines, elixirIsAssert } from '../rules/elixir.js'
import { gdscriptDefines, gdscriptIsAssert } from '../rules/gdscript.js'
import { playwrightIsAssert } from '../rules/playwright.js'
import { descendants, functions, imports } from '../rules/syntax.js'
import { releaseNodes } from './source.js'
import type { Node } from './treesitter.js'
import type { Constant, ExactValue, Lang, ParsedFile, ProjectIndex } from '../rules/types.js'
import { exactConstants } from '../rules/exact.js'

const IS_ASSERT = { elixir: elixirIsAssert, gdscript: gdscriptIsAssert, javascript: playwrightIsAssert }

export interface GodotProject {
  /** Directory holding `project.godot`, relative to the bbyu root. */
  root: string
  autoloads: string[]
}

/** The `res://` path of a file under a Godot project, or null when it is outside every project. */
export function resPath(file: string, projects: GodotProject[]): string | null {
  for (const p of projects) {
    const rel = p.root === '' || p.root === '.' ? file : file.startsWith(`${p.root}/`) ? file.slice(p.root.length + 1) : null
    if (rel !== null) return `res://${rel}`
  }
  return null
}

/** Autoload names from `project.godot` text: the keys of its `[autoload]` section. */
export function autoloadsOf(projectGodot: string): string[] {
  const out: string[] = []
  let inside = false
  for (const line of projectGodot.split('\n')) {
    const t = line.trim()
    if (t.startsWith('[')) inside = t === '[autoload]'
    else if (inside) {
      const m = /^([A-Za-z_]\w*)\s*=/.exec(t)
      if (m) out.push(m[1])
    }
  }
  return out
}

/**
 * The read-only project view rules that declare `needsIndex` receive: which
 * functions assert, what each file imports, which file defines a module,
 * class, `res://` path or JavaScript function, and the literal constants each
 * file defines. `code` files (the code under test, found by naming
 * convention) add definitions and constants only, so the import graph rules
 * walk stays the one tests and their helpers make.
 */
export function buildIndex(files: ParsedFile[], godot: GodotProject[] = [], code: ParsedFile[] = []): ProjectIndex {
  const asserting: Record<Lang, Set<string>> = { elixir: new Set(), gdscript: new Set(), javascript: new Set() }
  const importsOf = new Map<string, string[]>()
  const defines = new Map<string, string>()
  const constants = new Map<string, Constant[]>()
  const exact = new Map<string, Map<string, ExactValue>>()
  const define = (n: string, file: string) => {
    if (!defines.has(n)) defines.set(n, file)
  }
  const byPath = (a: ParsedFile, b: ParsedFile) => (a.path < b.path ? -1 : 1)
  for (const f of [...files].sort(byPath)) {
    const { helpers, imports: names } = factsOf(f, godot)
    for (const name of helpers) asserting[f.lang].add(name)
    importsOf.set(f.path, f.lang === 'javascript' ? names.map((s) => resolveSpecifier(f.path, s)) : [...names])
  }
  const seen = new Set<string>()
  for (const f of [...files, ...code].sort(byPath)) {
    if (seen.has(f.path)) continue
    seen.add(f.path)
    const facts = factsOf(f, godot)
    for (const n of facts.defines) define(n, f.path)
    if (facts.constants.length) constants.set(f.path, facts.constants)
    if (facts.exact.size) exact.set(f.path, facts.exact)
  }
  return { asserting, imports: importsOf, defines, autoloads: new Set(godot.flatMap((g) => g.autoloads)), constants, exact }
}

/** What the index takes from one file: strings and numbers, no nodes. */
interface FileFacts {
  /** The file's `res://` path the definitions were read with. */
  res: string | null
  helpers: ReadonlySet<string>
  imports: readonly string[]
  defines: string[]
  constants: Constant[]
  exact: Map<string, ExactValue>
}

/** Read once per parsed file, so indexing the same files again (`bbyu gap selftest`) walks none of them. */
const factsCache = new WeakMap<ParsedFile, FileFacts>()

function factsOf(f: ParsedFile, godot: GodotProject[]): FileFacts {
  const res = resPath(f.path, godot)
  const hit = factsCache.get(f)
  if (hit?.res === res) return hit
  const values = new Map<string, Node>()
  CONSTANTS[f.lang](f.root, (name, value) => {
    if (name && value && !values.has(name)) values.set(name, value)
  })
  const facts: FileFacts = {
    res,
    helpers: assertingHelpers(f, IS_ASSERT[f.lang]),
    imports: imports(f),
    defines: definitions(f, res),
    constants: constantsOf(f),
    exact: exactConstants(f.lang, values),
  }
  factsCache.set(f, facts)
  releaseNodes(f)
  return facts
}

/** What a file imports, as `imports` gives it, from the facts kept for the index. */
export const importedNames = (f: ParsedFile, godot: GodotProject[]): readonly string[] => factsOf(f, godot).imports

function definitions(f: ParsedFile, res: string | null): string[] {
  if (f.lang === 'elixir') return elixirDefines(f)
  if (f.lang === 'gdscript') return gdscriptDefines(f, res)
  return [f.path.replace(/\.[cm]?[jt]sx?$/, ''), ...functions(f).map((fn) => `fn:${fn.name}`)]
}

/** Module attributes that configure the compiler or document, not values the code uses. */
const EX_RESERVED = new Set(['moduledoc', 'doc', 'typedoc', 'spec', 'type', 'typep', 'opaque', 'impl', 'callback', 'macrocallback', 'optional_callbacks', 'behaviour', 'derive', 'enforce_keys', 'compile', 'deprecated', 'dialyzer', 'external_resource', 'on_load', 'on_definition', 'vsn', 'before_compile', 'after_compile', 'tag', 'moduletag', 'describetag'])

type AddConstant = (name: string | undefined, value: Node | null | undefined) => void

/** Constants a file defines whose value is a literal: GDScript `const`, Elixir `@attr value`, top-level JavaScript `const`. */
export function constantsOf(file: ParsedFile): Constant[] {
  const out: Constant[] = []
  const add: AddConstant = (name, value) => {
    const key = name && value ? literalKey(value.text) : null
    if (key) out.push({ name: name!, key, text: value!.text.replace(/\s+/g, ' ') })
  }
  CONSTANTS[file.lang](file.root, add)
  return out
}

const CONSTANTS: Record<Lang, (root: Node, add: AddConstant) => void> = {
  gdscript: (root, add) => {
    for (const n of descendants(root, (x) => x.type === 'const_statement')) add(n.childForFieldName('name')?.text ?? n.namedChildren[0]?.text, n.namedChildren[n.namedChildren.length - 1])
  },
  elixir: (root, add) => {
    for (const n of descendants(root, (x) => x.type === 'unary_operator' && x.child(0)?.text === '@')) {
      const call = n.namedChildren[0]
      const id = call?.type === 'call' ? call.namedChildren[0] : null
      const args = call?.namedChildren.find((c) => c?.type === 'arguments')
      if (id?.type === 'identifier' && !EX_RESERVED.has(id.text) && args?.namedChildren.length === 1) add(`@${id.text}`, args.namedChildren[0])
    }
  },
  javascript: (root, add) => {
    const topLevel = (n: Node) => n.parent?.type === 'program' || (n.parent?.type === 'export_statement' && n.parent.parent?.type === 'program')
    for (const n of descendants(root, (x) => x.type === 'lexical_declaration' && x.child(0)?.text === 'const' && topLevel(x))) {
      for (const d of n.namedChildren) if (d?.type === 'variable_declarator' && d.childForFieldName('name')?.type === 'identifier') add(d.childForFieldName('name')!.text, d.childForFieldName('value'))
    }
  },
}

/** Project-relative files a file imports that bbyu can follow: relative JS specifiers and `res://` paths. */
export function followable(file: ParsedFile, godot: GodotProject[]): string[] {
  const out: string[] = []
  for (const s of importedNames(file, godot)) {
    if (file.lang === 'javascript' && s.startsWith('.')) out.push(resolveSpecifier(file.path, s))
    else if (file.lang === 'gdscript' && s.startsWith('res://')) {
      const root = godot.find((g) => resPath(file.path, [g]) !== null)?.root
      if (root !== undefined) out.push(path.posix.join(root === '.' ? '' : root, s.slice('res://'.length)))
    }
  }
  return out
}
