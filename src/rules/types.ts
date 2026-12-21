import type { Node } from '../lang/treesitter.js'

/** The languages static rules read. `javascript` covers JavaScript and TypeScript Playwright files. */
export type Lang = 'elixir' | 'gdscript' | 'javascript'
export const LANGS: readonly Lang[] = ['elixir', 'gdscript', 'javascript']

/** The test stack each language stands for in messages and docs. */
export const STACK: Record<Lang, string> = { elixir: 'ExUnit', gdscript: 'GdUnit4', javascript: 'Playwright' }

export type Category = 'isolation' | 'determinism' | 'oracle' | 'cost' | 'layer' | 'suppression'
export type Severity = 'high' | 'medium' | 'low'
export type Level = 'off' | 'warn' | 'error'

export interface Position {
  /** 1-based. */
  line: number
  /** 1-based, in UTF-16 code units. */
  column: number
}

/** A file already parsed. Rules read nothing else, unless they declare `needsIndex`. */
export interface ParsedFile {
  /** Relative to the project root, with forward slashes. */
  path: string
  lang: Lang
  text: string
  root: Node
  /** The layer the file sits in (from the suite's `layers` globs), if any. */
  layer?: string
}

/** A read-only view of the project, for rules that need more than one file. */
export interface ProjectIndex {
  /** Function names, per language, whose body holds an assertion: a call to one counts as asserting. */
  asserting: Record<Lang, ReadonlySet<string>>
  /** What each indexed file imports: module names (Elixir), `res://` paths and class names (GDScript), specifiers (JS). */
  imports: ReadonlyMap<string, readonly string[]>
  /** Module or class name, or `res://` path, to the file that defines it. */
  defines: ReadonlyMap<string, string>
  /** GDScript autoload names from `project.godot`. */
  autoloads: ReadonlySet<string>
  /** Literal constants each indexed code file defines: GDScript `const`, Elixir module attributes, top-level JS `const`. */
  constants: ReadonlyMap<string, readonly Constant[]>
  /** Per file, constants whose value is exact float arithmetic (`HP := 30.0 * 110.0 / 24.0`), by name (`HP`, `@hp`). */
  exact: ReadonlyMap<string, ReadonlyMap<string, ExactValue>>
}

/** A number a binary64 float holds exactly; `int` when it came from integer literals alone. */
export interface ExactValue {
  value: number
  int: boolean
}

/** A named constant whose value is a literal. */
export interface Constant {
  /** `MAX_SPEED`, `@max_speed`. */
  name: string
  /** The literal's identity: `n:240`, `s:Warden` (see `literalKey`). */
  key: string
  /** The literal as the code writes it. */
  text: string
}

export interface Diagnostic {
  rule: string
  file: string
  start: Position
  end: Position
  message: string
  /** One sentence that tells an agent what to write instead, in the stack's own idiom. */
  fix: string
  level: Exclude<Level, 'off'>
  severity: Severity
  /** Stable across line shifts: what the finding id hashes, with the rule. */
  subject: string
  /** How bad: 1, or the count a rule measures (tests a loop emits). Higher is worse. */
  value: number
  /** Set when a native linter reported it: the tool (`credo`, `eslint`, `biome`). */
  source?: string
  /** The native rule name, with `source`. */
  native?: string
}

/** What a rule reports: the engine adds rule id, file, level and severity. */
export interface Report {
  node: Node
  message: string
  fix: string
  /** Distinguishes reports on the same node text in the same test; defaults to the node's text. */
  key?: string
  /** A measured amount, for findings: higher is worse. */
  value?: number
}

export interface RuleContext {
  file: ParsedFile
  options: Record<string, unknown>
  index: ProjectIndex
}

export type Check = (ctx: RuleContext) => Report[]

export interface RuleCase {
  code: string
  /** Defaults to a test file path for the language. */
  filename?: string
  options?: Record<string, unknown>
  layer?: string
  /** Other project files, path to text, indexed beside the snippet: the code under test. */
  files?: Record<string, string>
}

export interface InvalidCase extends RuleCase {
  errors: { line: number; message: string }[]
}

/** One rule for one language: detection, fix and its own valid and invalid snippets. */
export interface RuleImpl {
  rule: string
  lang: Lang
  check: Check
  valid: RuleCase[]
  invalid: InvalidCase[]
}

export interface RuleMeta {
  id: string
  kind: 'static'
  category: Category
  severity: Severity
  /** Level in the `recommended` preset. */
  level: Level
  rationale: string
  /** True when the rule reads the project index. */
  needsIndex?: boolean
  /** The severity under the `strict` preset, when it differs: a rule that only informs in `recommended`. */
  strict?: Severity
}

export const EMPTY_INDEX: ProjectIndex = {
  asserting: { elixir: new Set(), gdscript: new Set(), javascript: new Set() },
  imports: new Map(),
  defines: new Map(),
  autoloads: new Set(),
  constants: new Map(),
  exact: new Map(),
}
