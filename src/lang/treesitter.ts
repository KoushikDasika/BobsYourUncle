import { Language, Parser, type Node } from 'web-tree-sitter'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export type { Node }

/** Grammars shipped in `grammars/` as WASM. */
export type GrammarName = 'gdscript' | 'elixir' | 'javascript' | 'typescript'

const grammarFile = (name: GrammarName) => fileURLToPath(new URL(`../../grammars/tree-sitter-${name}.wasm`, import.meta.url))

let ready: Promise<void> | null = null
const parsers = new Map<GrammarName, Promise<Parser>>()

/** A parser for a shipped grammar. Loading is cached; the first call is async. */
export function getParser(name: GrammarName): Promise<Parser> {
  let p = parsers.get(name)
  if (!p) {
    ready ??= Parser.init()
    p = ready.then(async () => {
      const parser = new Parser()
      parser.setLanguage(await Language.load(grammarFile(name)))
      return parser
    })
    parsers.set(name, p)
  }
  return p
}

/** Depth-first, in source order. Return false from `visit` to skip a node's children. */
export function walk(node: Node, visit: (n: Node) => boolean | void): void {
  if (visit(node) === false) return
  for (const c of node.children) if (c) walk(c, visit)
}

const digests = new Map<GrammarName, string>()

/** A shipped grammar's identity: the first 10 hex digits of its WASM's SHA-1 (the grammars carry no version). */
export function grammarDigest(name: GrammarName): string {
  let d = digests.get(name)
  if (!d) {
    d = createHash('sha1').update(readFileSync(grammarFile(name))).digest('hex').slice(0, 10)
    digests.set(name, d)
  }
  return d
}

/** True when the tree holds a syntax error or a missing node. */
export function hasSyntaxError(root: Node): boolean {
  return root.hasError
}
