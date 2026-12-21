import { getParser, type GrammarName } from './treesitter.js'
import type { Lang, ParsedFile } from '../rules/types.js'

/** The grammar and rule language for a file name, or null when bbyu has no rules for it. */
export function languageOf(path: string): { lang: Lang; grammar: GrammarName } | null {
  if (/\.exs?$/.test(path)) return { lang: 'elixir', grammar: 'elixir' }
  if (/\.gd$/.test(path)) return { lang: 'gdscript', grammar: 'gdscript' }
  if (/\.[cm]?jsx?$/.test(path)) return { lang: 'javascript', grammar: 'javascript' }
  if (/\.[cm]?ts$/.test(path) && !path.endsWith('.d.ts')) return { lang: 'javascript', grammar: 'typescript' }
  return null
}

/** Parse a file's text with its grammar. Null when bbyu has no rules for the file's language. */
export async function parseSource(path: string, text: string, layer?: string): Promise<ParsedFile | null> {
  const l = languageOf(path)
  if (!l) return null
  const parser = await getParser(l.grammar)
  const tree = parser.parse(text)
  if (!tree) return null
  return { path, lang: l.lang, text, root: tree.rootNode, ...(layer ? { layer } : {}) }
}

/**
 * Drop the JavaScript object web-tree-sitter keeps for every node visited so
 * far, some 300 bytes each in the V8 heap: a project's worth of files walked
 * and kept runs a small machine out of memory. The parse tree stays, so the
 * file can be read again without a parse; nodes already held stay valid.
 * Whoever reads many files calls this after each one.
 */
export function releaseNodes(file: ParsedFile): void {
  file.root = file.root.tree.rootNode
}

/**
 * Free a file's parse tree. It lives in WASM memory, which the garbage
 * collector does not see fill, so a long-lived process (`bbyu harness mcp`)
 * must free it by hand. The file and its nodes must not be read afterwards.
 */
export function freeFile(file: ParsedFile): void {
  file.root.tree.delete()
}

/** Free several files' trees (see `freeFile`); a file that did not parse is null. */
export function freeFiles(files: Iterable<ParsedFile | null | undefined>): void {
  for (const f of files) if (f) freeFile(f)
}

/** Read each file in turn, releasing its nodes after it. `read` must not return nodes. */
export function mapFiles<T>(files: readonly ParsedFile[], read: (file: ParsedFile) => T): T[] {
  return files.map((f) => {
    const out = read(f)
    releaseNodes(f)
    return out
  })
}

/** Test files in languages bbyu has no rules for, by the language's own naming convention. */
const FOREIGN_TESTS: readonly [lang: string, test: RegExp][] = [
  ['python', /(^|\/)(test_[^/]*|[^/]*_test)\.py$/],
  ['go', /_test\.go$/],
  ['ruby', /(_spec|_test)\.rb$/],
  ['java', /Tests?\.java$/],
  ['kotlin', /Tests?\.kt$/],
  ['csharp', /Tests?\.cs$/],
  ['rust', /(^|\/)tests\/[^/]*\.rs$/],
  ['swift', /Tests?\.swift$/],
  ['php', /Test\.php$/],
  ['tsx', /\.(spec|test)\.tsx$/],
  ['c-cpp', /(^|\/)(test_[^/]*|[^/]*_test)\.(c|cc|cpp)$/],
]

/** The language of a test file bbyu cannot read, or null: a supported file, or not a test. */
export function foreignTestLanguage(path: string): string | null {
  if (/(^|\/)(node_modules|deps|_build|\.git|\.bbyu|addons|vendor)\//.test(path)) return null
  return FOREIGN_TESTS.find(([, re]) => re.test(path))?.[0] ?? null
}

/**
 * Whether a path looks like a test or test support file for one of the three
 * stacks: ExUnit under `test/`, GdUnit4 under `test/` or `tests/`, Playwright
 * specs (Playwright's own `*.spec.*` and `*.test.*` match) and config.
 */
export function isTestPath(path: string): boolean {
  if (/(^|\/)(node_modules|deps|_build|\.git|\.bbyu|addons)\//.test(path)) return false
  const l = languageOf(path)
  if (!l) return false
  if (l.lang === 'elixir') return /_test\.exs$/.test(path) || /(^|\/)test\//.test(path)
  if (l.lang === 'gdscript') return /(^|\/)tests?\//.test(path)
  return /\.(spec|test)\.[cm]?[jt]sx?$/.test(path) || /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(path)
}
