import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig, SuiteConfig } from '../core/config.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { listFiles } from './generate.js'

/** For a code file, the test files that can catch its mutants; null means run the whole suite. */
export type TestMap = (file: string) => string[] | null

/** The Godot project root (holds project.godot) at or above `cwd`, else `cwd`. */
export function godotRoot(cwd: string): string {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, 'project.godot'))) return d
    if (path.dirname(d) === d) return path.resolve(cwd)
  }
}

const stripComments = (src: string) => src.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|#[^\n]*/g, (m) => (m.startsWith('#') ? '' : m))

/** Scripts a GDScript file refers to: `preload`/`load` of `res://` paths and `class_name` identifiers. */
export function gdscriptRefs(src: string, classIndex: Map<string, string>, resToRel: (res: string) => string): string[] {
  const code = stripComments(src)
  const out = new Set<string>()
  for (const m of code.matchAll(/\b(?:pre)?load\(\s*["']res:\/\/([^"']+)["']\s*\)/g)) out.add(resToRel(m[1]))
  const bare = code.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""')
  for (const m of bare.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) {
    const f = classIndex.get(m[0])
    if (f) out.add(f)
  }
  return [...out]
}

/**
 * The static GDScript map: follow preload, load and class_name references from
 * each test file, transitively (through tests/support and through code), and
 * invert it.
 */
export function gdscriptTestMap(cwd: string, suite: SuiteConfig): Map<string, string[]> {
  const files = listFiles(cwd).filter((f) => f.endsWith('.gd'))
  const res = godotRoot(cwd)
  const resToRel = (r: string) => normalizePath(path.relative(cwd, path.join(res, r)))
  const text = new Map(files.map((f) => [f, readFileSync(path.join(cwd, f), 'utf8')]))
  const classIndex = new Map<string, string>()
  for (const [f, src] of text) {
    const m = /^\s*class_name\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(stripComments(src))
    if (m) classIndex.set(m[1], f)
  }
  const refs = new Map<string, string[]>()
  const refsOf = (f: string) => {
    let r = refs.get(f)
    if (!r) {
      r = text.has(f) ? gdscriptRefs(text.get(f)!, classIndex, resToRel).filter((x) => x !== f) : []
      refs.set(f, r)
    }
    return r
  }
  const tests = files.filter((f) => matchAny(suite.tests, f))
  const inverse = new Map<string, Set<string>>()
  for (const t of tests) {
    const seen = new Set<string>([t])
    const stack = [t]
    while (stack.length) {
      for (const r of refsOf(stack.pop()!)) {
        if (seen.has(r)) continue
        seen.add(r)
        stack.push(r)
        inverse.set(r, (inverse.get(r) ?? new Set()).add(t))
      }
    }
  }
  return new Map([...inverse].map(([f, ts]) => [f, [...ts].sort()]))
}

/** `mutate.map` first, then the static GDScript map for .gd files, else the whole suite. */
export function buildTestMap(cwd: string, suite: SuiteConfig, config: BbyuConfig): TestMap {
  const overrides = Object.entries(config.mutate.map)
  let gd: Map<string, string[]> | null = null
  let allTests: string[] | null = null
  return (file) => {
    const hit = overrides.find(([glob]) => matchAny([glob], file))
    if (hit) {
      allTests ??= listFiles(cwd).filter((f) => matchAny(suite.tests, f))
      return allTests.filter((t) => matchAny(hit[1], t))
    }
    if (file.endsWith('.gd')) {
      gd ??= gdscriptTestMap(cwd, suite)
      return gd.get(file) ?? []
    }
    return null
  }
}
