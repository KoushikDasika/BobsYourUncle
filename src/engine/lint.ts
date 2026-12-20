import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { defaultBase } from '../core/git.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { autoloadsOf, buildIndex, followable, type GodotProject } from '../lang/index.js'
import { isTestPath, languageOf, parseSource } from '../lang/source.js'
import { byPosition, lintParsed } from '../rules/engine.js'
import type { LintResult } from '../rules/format.js'
import type { ParsedFile } from '../rules/types.js'
import { listFiles } from '../mutate/generate.js'

/**
 * `bbyu lint` and `bbyu scan`: find the files, read and parse them, build the
 * project index, and run the pure engine. Needs no store and writes nothing.
 */

export class LintError extends Error {}

export interface LintOptions {
  /** Files or directories, relative to the root. Empty: every test file the config or the defaults name. */
  paths?: string[]
  /** Only files changed against the merge-base with the default branch. */
  changed?: boolean
  /** Lint this text as the file `filename` instead of reading the disk. */
  stdin?: { text: string; filename: string }
  /** Lint these files with these texts instead of what is on disk: `bbyu diff` lints the base version this way. */
  sources?: Map<string, string>
}

const SKIP_DIRS = new Set(['node_modules', 'deps', '_build', '.git', '.bbyu', 'addons', '.godot'])

function walk(root: string, dir: string, out: string[]): void {
  for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, dir ? `${dir}/${e.name}` : e.name, out)
    } else if (e.isFile()) out.push(dir ? `${dir}/${e.name}` : e.name)
  }
}

/** Every file in the project, from git when it is a repository, else from the disk. */
function projectFiles(root: string): string[] {
  const listed = listFiles(root)
  if (listed.length) return listed
  const out: string[] = []
  walk(root, '', out)
  return out.sort()
}

/** Test files a suite names: its `tests` globs under its `cwd`, and a Playwright suite's config. */
function suiteFiles(files: string[], config: BbyuConfig): string[] | null {
  const suites = Object.values(config.suites)
  if (!suites.length) return null
  const out = new Set<string>()
  for (const s of suites) {
    const prefix = s.cwd === '.' || s.cwd === '' ? '' : `${normalizePath(s.cwd).replace(/\/$/, '')}/`
    for (const f of files) {
      if (prefix && !f.startsWith(prefix)) continue
      const rel = f.slice(prefix.length)
      if (!languageOf(f)) continue
      if ((s.tests.length && matchAny(s.tests, rel)) || (!s.tests.length && isTestPath(rel)) || (s.runner === 'playwright' && /playwright\.config\.[cm]?[jt]s$/.test(rel))) out.add(f)
      else if (isTestPath(rel) && /(^|\/)(support|helpers?)\//.test(rel)) out.add(f)
    }
  }
  return [...out].sort()
}

/** The test files among `files`: the suites' `tests` globs, else the conventional test paths. */
export function testFiles(files: string[], config: BbyuConfig): string[] {
  return suiteFiles(files, config) ?? files.filter((f) => isTestPath(f))
}

function changedSinceBase(root: string): string[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const base = defaultBase(root)
  if (!base) throw new LintError('--changed needs a git repository with a main or master branch')
  const tracked = git(['diff', '--name-only', base]).split('\n').filter(Boolean)
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  return [...new Set([...tracked, ...untracked])].filter((f) => existsSync(path.join(root, f))).sort()
}

/** The files to lint, relative to the root. */
export function lintTargets(root: string, config: BbyuConfig, opts: LintOptions): string[] {
  if (opts.changed) return changedSinceBase(root).filter((f) => isTestPath(f))
  if (opts.paths?.length) {
    const out = new Set<string>()
    for (const p of opts.paths) {
      const abs = path.resolve(root, p)
      if (!existsSync(abs)) throw new LintError(`no such file or directory: ${p}`)
      const rel = normalizePath(path.relative(root, abs))
      if (statSync(abs).isDirectory()) {
        const inside = (f: string) => rel === '' || f.startsWith(`${rel}/`)
        let found = listFiles(root).filter(inside)
        if (!found.length) {
          found = []
          walk(root, rel, found)
        }
        for (const f of found) if (isTestPath(f)) out.add(f)
      } else if (languageOf(rel)) out.add(rel)
    }
    return [...out].sort()
  }
  return testFiles(projectFiles(root), config)
}

/** Godot projects (directories with `project.godot`) above the GDScript files, with their autoloads. */
function godotProjects(root: string, files: string[]): GodotProject[] {
  const out = new Map<string, GodotProject>()
  for (const f of files.filter((x) => x.endsWith('.gd'))) {
    for (let dir = path.posix.dirname(f); ; dir = path.posix.dirname(dir)) {
      const d = dir === '.' ? '' : dir
      if (out.has(d)) break
      const p = path.join(root, d, 'project.godot')
      if (existsSync(p)) {
        out.set(d, { root: d, autoloads: autoloadsOf(readFileSync(p, 'utf8')) })
        break
      }
      if (dir === '.' || dir === '/') break
    }
  }
  return [...out.values()]
}

/** The layer a file sits in, from the suites' `layers` globs. */
export function layerOf(file: string, config: BbyuConfig): string | undefined {
  for (const s of Object.values(config.suites)) {
    const prefix = s.cwd === '.' || s.cwd === '' ? '' : `${normalizePath(s.cwd).replace(/\/$/, '')}/`
    if (prefix && !file.startsWith(prefix)) continue
    const rel = file.slice(prefix.length)
    for (const [layer, glob] of Object.entries(s.layers)) if (matchAny([glob], rel)) return layer
  }
  return undefined
}

const JS_EXT = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '/index.js', '/index.ts']

async function readParsed(root: string, file: string, config: BbyuConfig, cache: Map<string, ParsedFile | null>, sources?: Map<string, string>): Promise<ParsedFile | null> {
  if (cache.has(file)) return cache.get(file)!
  const text = sources?.get(file) ?? readFileSync(path.join(root, file), 'utf8')
  const parsed = await parseSource(file, text, layerOf(file, config))
  cache.set(file, parsed)
  return parsed
}

/** Lint the project, or the given files. Same tree and config, same result. */
export async function lintProject(root: string, config: BbyuConfig, opts: LintOptions = {}): Promise<LintResult> {
  const stdinFile = opts.stdin ? normalizePath(path.relative(root, path.resolve(root, opts.stdin.filename))) : null
  const sources = opts.sources ?? (opts.stdin ? new Map([[stdinFile!, opts.stdin.text]]) : undefined)
  const targets = sources ? [...sources.keys()].sort() : lintTargets(root, config, opts)
  const cache = new Map<string, ParsedFile | null>()
  const godot = godotProjects(root, targets)
  const parsed: ParsedFile[] = []
  for (const t of targets) {
    const p = await readParsed(root, t, config, cache, sources)
    if (p) parsed.push(p)
  }
  const indexed = await indexFiles(root, config, parsed, godot, cache, sources)
  const index = buildIndex(indexed, godot)
  const diagnostics = parsed.flatMap((f) => lintParsed(f, config, index)).sort(byPosition)
  return { files: parsed.length, diagnostics }
}

/** Targets, the project files they import (transitively), and Elixir test support modules. */
async function indexFiles(root: string, config: BbyuConfig, targets: ParsedFile[], godot: GodotProject[], cache: Map<string, ParsedFile | null>, sources?: Map<string, string>): Promise<ParsedFile[]> {
  const out = new Map(targets.map((t) => [t.path, t]))
  const queue = [...targets]
  const bases = new Set<string>()
  for (const t of targets) {
    const m = t.lang === 'elixir' ? /^((?:.*?\/)?test)\//.exec(t.path) : null
    if (m) bases.add(m[1])
  }
  for (const base of [...bases].sort()) {
    const dir = `${base}/support`
    if (!existsSync(path.join(root, dir))) continue
    const found: string[] = []
    walk(root, dir, found)
    for (const f of found.filter((x) => /\.exs?$/.test(x)).sort()) {
      const p = await readParsed(root, f, config, cache, sources)
      if (p && !out.has(f)) {
        out.set(f, p)
        queue.push(p)
      }
    }
  }
  while (queue.length) {
    const f = queue.shift()!
    for (const next of followable(f, godot)) {
      const hit = (f.lang === 'javascript' ? JS_EXT.map((e) => next + e) : [next]).find((c) => languageOf(c) && (sources?.has(c) || (existsSync(path.join(root, c)) && statSync(path.join(root, c)).isFile())))
      if (!hit || out.has(hit)) continue
      const p = await readParsed(root, hit, config, cache, sources)
      if (p) {
        out.set(hit, p)
        queue.push(p)
      }
    }
  }
  return [...out.values()]
}
