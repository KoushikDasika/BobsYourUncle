import path from 'node:path'
import { assertingHelpers, resolveSpecifier } from '../rules/common.js'
import { elixirDefines, elixirIsAssert } from '../rules/elixir.js'
import { gdscriptDefines, gdscriptIsAssert } from '../rules/gdscript.js'
import { playwrightIsAssert } from '../rules/playwright.js'
import { functions, imports } from '../rules/syntax.js'
import type { Lang, ParsedFile, ProjectIndex } from '../rules/types.js'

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
 * functions assert, what each file imports, and which file defines a module,
 * class, `res://` path or JavaScript function.
 */
export function buildIndex(files: ParsedFile[], godot: GodotProject[] = []): ProjectIndex {
  const asserting: Record<Lang, Set<string>> = { elixir: new Set(), gdscript: new Set(), javascript: new Set() }
  const importsOf = new Map<string, string[]>()
  const defines = new Map<string, string>()
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    for (const name of assertingHelpers(f, IS_ASSERT[f.lang])) asserting[f.lang].add(name)
    if (f.lang === 'javascript') {
      importsOf.set(f.path, imports(f).map((s) => resolveSpecifier(f.path, s)))
      defines.set(f.path.replace(/\.[cm]?[jt]sx?$/, ''), f.path)
      for (const fn of functions(f)) if (!defines.has(`fn:${fn.name}`)) defines.set(`fn:${fn.name}`, f.path)
    } else {
      importsOf.set(f.path, imports(f))
      const names = f.lang === 'elixir' ? elixirDefines(f) : gdscriptDefines(f, resPath(f.path, godot))
      for (const n of names) if (!defines.has(n)) defines.set(n, f.path)
    }
  }
  return { asserting, imports: importsOf, defines, autoloads: new Set(godot.flatMap((g) => g.autoloads)) }
}

/** Project-relative files a file imports that bbyu can follow: relative JS specifiers and `res://` paths. */
export function followable(file: ParsedFile, godot: GodotProject[]): string[] {
  const out: string[] = []
  for (const s of imports(file)) {
    if (file.lang === 'javascript' && s.startsWith('.')) out.push(resolveSpecifier(file.path, s))
    else if (file.lang === 'gdscript' && s.startsWith('res://')) {
      const root = godot.find((g) => resPath(file.path, [g]) !== null)?.root
      if (root !== undefined) out.push(path.posix.join(root === '.' ? '' : root, s.slice('res://'.length)))
    }
  }
  return out
}
