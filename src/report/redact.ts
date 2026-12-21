/**
 * Redaction for `bbyu gap report` (PLAN 14.3): whatever leaves the machine has no
 * source, no paths, no test names, no repository, remote or branch names, no
 * user or host name, no home directory, and no values of environment variables
 * or of config settings that are not bbyu's own words.
 *
 * Two passes. The first replaces anything shaped like a path, a URL or an
 * e-mail address: a path becomes a numbered token that keeps its extension
 * (`<file-1>.exs`), and bbyu's own source paths (its stack frames) stay. The
 * second removes strings known to belong to this machine and project, read
 * from the repository's git files, the store, the config and the environment.
 *
 * Reading the context starts no process and opens no connection.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BbyuConfig } from '../core/config.js'
import type { Store } from '../store/db.js'

/** bbyu's install directory: a path under it is one of bbyu's own frames, and is kept. */
const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export interface RedactContext {
  /** Strings to remove wherever they appear, longest first. */
  secrets: string[]
  /** Words that may appear even if some secret equals one: bbyu's vocabulary and the environment line. */
  allow: ReadonlySet<string>
}

/** Path tokens numbered across one body, so the same path is the same token. */
export class Tokens {
  private readonly seen = new Map<string, string>()
  path(p: string): string {
    let t = this.seen.get(p)
    if (!t) {
      const ext = /\.([A-Za-z0-9]{1,8})$/.exec(p.replace(/[/\\]+$/, ''))
      t = `<${ext ? 'file' : 'path'}-${this.seen.size + 1}>${ext ? `.${ext[1]}` : ''}`
      this.seen.set(p, t)
    }
    return t
  }
}

const REDACTED = '<redacted>'

/** Extensions of files a project holds: a bare name with one of them is a file name. */
const FILE_EXT = 'exs?|eex|heex|gd|tscn|tres|godot|cfg|[cm]?[jt]sx?|py|go|rb|java|kt|cs|rs|php|swift|xml|json|ya?ml|toml|ini|lock|txt|md|html?|css|scss|sql|sh|log|csv'
const PATTERNS: readonly [RegExp, (m: string, t: Tokens) => string][] = [
  [/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>()"'`]+/g, () => '<url>'],
  [/\bgit@[\w.-]+:[^\s,;]+/g, () => '<url>'],
  [/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, () => '<email>'],
  // Absolute (Unix, home, Windows) and relative paths with a separator.
  [/(?:~|[A-Za-z]:)?(?:[\\/][\w.@+-]+)+[\\/]?|\b[\w.@+-]+(?:[\\/][\w.@+-]+)+[\\/]?/g, (m, t) => (isOwnPath(m) ? m : t.path(m))],
  [new RegExp(`(?<![\\w.@+/\\\\-])[\\w@+-]+(?:\\.[\\w@+-]+)*\\.(?:${FILE_EXT})\\b`, 'g'), (m, t) => t.path(m)],
]

/** A path into bbyu's own source: kept, as a stack frame of bbyu's names no project. */
function isOwnPath(p: string): boolean {
  // A frame is `fn@src/file.ts`: the path is after the last @.
  const rel = p.replace(/^.*@/, '').replace(/:\d+$/, '')
  if (!/^(src|dist|bin|test)\//.test(rel)) return false
  return existsSync(path.join(OWN_ROOT, rel))
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replace anything shaped like a path, URL or e-mail, then remove the context's strings from what is left. */
export function redact(text: string, ctx: RedactContext, tokens = new Tokens()): string {
  let out = text
  for (const [re, f] of PATTERNS) out = out.replace(re, (m) => (ctx.allow.has(m) ? m : f(m, tokens)))
  for (const s of ctx.secrets) {
    if (ctx.allow.has(s)) continue
    // A word-like secret is removed as a word, so it does not eat parts of other words.
    const re = /^[\w-]+$/.test(s) ? new RegExp(`(?<![\\w-])${escape(s)}(?![\\w-])`, 'g') : new RegExp(escape(s), 'g')
    out = out.replace(re, REDACTED)
  }
  return out
}

// ---- what to remove ----

/** The repository's git directory, following a worktree's `.git` file. */
function gitDir(root: string): string | null {
  const dot = path.join(root, '.git')
  try {
    if (statSync(dot).isDirectory()) return dot
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))
    return m ? path.resolve(root, m[1]!.trim()) : null
  } catch {
    return null
  }
}

/** The shared git directory of a worktree (`commondir`), or the git directory itself. */
function commonDir(dir: string): string {
  try {
    return path.resolve(dir, readFileSync(path.join(dir, 'commondir'), 'utf8').trim())
  } catch {
    return dir
  }
}

const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8')
  } catch {
    return ''
  }
}

/** Every ref name under refs/heads and refs/remotes, as a branch name. */
function refNames(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string, prefix: string) => {
    let names: string[] = []
    try {
      names = readdirSync(d)
    } catch {
      return
    }
    for (const n of names) {
      const full = path.join(d, n)
      const rel = prefix ? `${prefix}/${n}` : n
      if (statSync(full).isDirectory()) walk(full, rel)
      else out.push(rel)
    }
  }
  walk(path.join(dir, 'refs', 'heads'), '')
  walk(path.join(dir, 'refs', 'remotes'), '')
  for (const l of read(path.join(dir, 'packed-refs')).split('\n')) {
    const m = /^[0-9a-f]{40} refs\/(?:heads|remotes)\/(.+)$/.exec(l)
    if (m) out.push(m[1]!)
  }
  return out
}

/** Remotes, their URLs and the owner and name in them; branches; the user's name and e-mail. */
function gitStrings(root: string): string[] {
  const dir = gitDir(root)
  const out: string[] = []
  if (dir) {
    const common = commonDir(dir)
    const head = /^ref: refs\/heads\/(.+)$/m.exec(read(path.join(dir, 'HEAD')))
    if (head) out.push(head[1]!.trim())
    for (const r of refNames(common)) out.push(r, ...r.split('/'))
    out.push(...configStrings(read(path.join(common, 'config'))))
  }
  out.push(...configStrings(read(path.join(os.homedir(), '.gitconfig'))))
  return out
}

/** From git config text: remote names and URLs (with their owner and repository), branch names, user name and e-mail. */
function configStrings(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/^\s*\[(remote|branch) "([^"]+)"\]/gm)) out.push(m[2]!)
  for (const m of text.matchAll(/^\s*(url|name|email|merge)\s*=\s*(.+)$/gm)) {
    const v = m[2]!.trim()
    out.push(v)
    if (m[1] === 'url') out.push(...urlParts(v))
    if (m[1] === 'merge') out.push(v.replace(/^refs\/heads\//, ''))
    if (m[1] === 'name') out.push(...v.split(/\s+/))
  }
  return out
}

/** The host, owner and repository of a remote URL. */
function urlParts(url: string): string[] {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/.exec(url)
  if (!m) return []
  const parts = m[2]!.split('/').filter(Boolean)
  return [m[2]!, ...parts, m[2]!.replace(/\.git$/, '')]
}

/** What the store holds about the project: test names and files, finding subjects and files, run commands. */
function storeStrings(store: Store): string[] {
  const out: string[] = []
  const all = (sql: string) => {
    try {
      return store.db.prepare(sql).all() as Record<string, unknown>[]
    } catch {
      return []
    }
  }
  for (const r of all('SELECT suite, file, name FROM tests')) out.push(String(r.suite), String(r.file), String(r.name), ...String(r.file).split('/'))
  for (const r of all('SELECT subject, file FROM findings')) out.push(String(r.subject), String(r.file ?? ''))
  for (const r of all('SELECT command, cwd FROM runs')) out.push(String(r.command ?? ''), String(r.cwd ?? ''))
  return out
}

/** bbyu's own words in a config: enumerations and keys, which may appear. */
const CONFIG_WORDS = new Set([
  'exunit', 'gdunit4', 'playwright', 'command', 'pytest', 'vitest', 'jest', 'phpunit', 'node-test', 'junit', 'jest-json', 'playwright-json', 'host', 'container', 'docker', 'podman', 'none', 'all', 'busy', 'software',
  'on', 'off', 'recommended', 'strict', 'all', 'static', 'measured', 'true', 'false', 'elixir', 'gdscript', 'javascript', 'typescript', 'work',
])

/** Every string value in the config that is not one of bbyu's enumerations; suite and profile names too. */
function configValues(config: BbyuConfig): string[] {
  const out: string[] = [...Object.keys(config.suites), ...Object.keys(config.profiles)]
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (!CONFIG_WORDS.has(v)) out.push(v)
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(config.suites)
  walk(config.profiles)
  walk(config.hardware)
  walk(config.lint_sources)
  walk(config.ci_profile)
  walk(config.feedback.repo)
  return out
}

/** Environment values that could name something: long, or shaped like a path, an address or a key. */
function envValues(env: NodeJS.ProcessEnv): string[] {
  return Object.values(env).filter((v): v is string => typeof v === 'string' && (v.length >= 8 || /[/@:\\]/.test(v)) && !/^\d+$/.test(v))
}

/**
 * The context for one report: this machine's and this project's strings.
 * `allow` holds the words the report's own lines use (bbyu's vocabulary, the
 * versions and names in the environment line), which no secret may remove.
 */
export function redactionContext(root: string, store: Store | null, config: BbyuConfig, allow: Iterable<string>, env: NodeJS.ProcessEnv = process.env): RedactContext {
  const raw: string[] = [root, os.homedir(), os.hostname(), path.basename(root)]
  try {
    raw.push(realpathSync(root))
  } catch {
    /* a root that is gone */
  }
  try {
    raw.push(os.userInfo().username)
  } catch {
    /* no user database */
  }
  raw.push(...gitStrings(root), ...configValues(config), ...envValues(env))
  if (store) raw.push(...storeStrings(store))
  const allowed = new Set(allow)
  const secrets = [...new Set(raw.map((s) => s.trim()).filter((s) => s.length >= 3 && !allowed.has(s)))].sort((a, b) => b.length - a.length)
  return { secrets, allow: allowed }
}
