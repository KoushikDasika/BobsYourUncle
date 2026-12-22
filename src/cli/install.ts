import { upstreamDefault } from '../core/git.js'
import { OWN_ROOT, SELF } from '../core/own.js'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Check } from '../report/doctor.js'
import { git } from '../core/git.js'
import { excludeLocally } from '../engine/init.js'
import { HOOK_WORDS, type Harness } from './hook.js'

/**
 * `bbyu harness install <harness> [--shared]` and `bbyu harness uninstall <harness>`.
 *
 * Local by default: files go into `.git/info/exclude`, and a file git tracks is
 * never edited (that needs `--shared`). Every file is written so a second
 * install leaves the same bytes, and uninstall takes out only what install put
 * in: JSON entries that run bbyu, the marked blocks in text files, and the files
 * install created once nothing else is left in them.
 */

export const PKG_ROOT = OWN_ROOT
export const BIN = path.join(PKG_ROOT, 'bin', 'bbyu.js')
export const PLUGIN_DIR = path.join(PKG_ROOT, 'plugins', 'claude')
export const MARKETPLACE = 'bobsyouruncle'
/**
 * The gate line for a project: what its branch added since the default branch,
 * read from git alone. A work run's worktree and a CI checkout have no `.bbyu`
 * store, so a line that needs a stored baseline cannot be a gate.
 */
export const verifyLine = (root: string): string => `bbyu check --base ${upstreamDefault(root) ?? 'origin/main'}`

/** The gate line bbyu wrote before: with no stored baseline it called every old finding new. */
export const OLD_VERIFY_LINE = 'bbyu check --new'

const isVerifyLine = (c: unknown): boolean => typeof c === 'string' && /^bbyu check --base \S+$/.test(c)

export interface InstallOptions {
  shared?: boolean
  /** hooray only: add the verify line to hooray.json. */
  write?: boolean
  /** The argv that runs bbyu; defaults to `bbyu` when it is on PATH, else this install's node and bin. */
  argv?: string[]
  /** Rewrites a command line to the current spellings; with --write, the hooray install applies it to verify.commands. */
  current?: (command: string) => string
}

export interface InstallResult {
  lines: string[]
}

/** Per harness: the files install created, every file it wrote to, and whether it added the hooray verify line. */
interface Manifest {
  [harness: string]: { created: string[]; touched: string[]; verify?: boolean }
}

// ---------------------------------------------------------------- text the harnesses read

const MD_BEGIN = '<!-- bbyu:begin -->'
const MD_END = '<!-- bbyu:end -->'
const HASH_BEGIN = '# bbyu:begin'
const HASH_END = '# bbyu:end'

export const AGENTS_SECTION = `${MD_BEGIN}
## bbyu (BobsYourUncle): the test-suite guard

This repo's tests are measured and guarded by \`bbyu\`. It reports, never blocks.

- At the start of a task run \`bbyu harness prime --files <the files you will change>\` (or the \`bbyu_prime\` tool) to see what the suite costs, the rules new tests meet and the tests that already reach those files.
- After you edit a test, bbyu may add up to three lines: a new tier-0 finding or a weakened test (assertion removed or loosened, skip added, timeout raised, test deleted while its code stays). Fix it, or record why with \`bbyu finding ack <id> "<reason>"\` for a finding.
- Never weaken or delete a test to get green. A deletion needs a kill matrix behind it.
- Before you finish: \`bbyu check --new\` must pass. \`bbyu change diff\` gives the verdict on your change.
- When a bbyu note is wrong, record it with \`bbyu finding ack <id> --false-positive "<why>"\` (or the \`bbyu_ack\` tool with \`false_positive\`).
- When bbyu misses something or cannot handle this repository, record it with \`bbyu gap add <kind> [--rule R] [--lang L] "<what>"\` (or the \`bbyu_gap_add\` tool); \`bbyu gap list\` lists them.
- Record gaps; never send them. Sending one to bbyu's maintainers is for a person, with \`bbyu gap report\` (the \`bbyu_report_draft\` tool only drafts).
${MD_END}
`

// ---------------------------------------------------------------- small file helpers

function isTracked(root: string, rel: string): boolean {
  return git(root, ['ls-files', '--error-unmatch', '--', rel]) !== null
}

function readJson(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'

/** Replace the marked block in `text`, or append it; `block` null removes it. */
export function setBlock(text: string, begin: string, end: string, block: string | null): string {
  const i = text.indexOf(begin)
  const j = i < 0 ? -1 : text.indexOf(end, i)
  let rest = text
  if (i >= 0 && j >= 0) {
    const after = text.slice(j + end.length).replace(/^\n+/, '')
    rest = (text.slice(0, i).replace(/\n+$/, '') + (text.slice(0, i).trim() && after.trim() ? '\n\n' : '') + after).replace(/^\n+/, '')
    if (rest && !rest.endsWith('\n')) rest += '\n'
  }
  if (block === null) return rest
  return rest ? `${rest.replace(/\n*$/, '\n\n')}${block}` : block
}

/** The words after bbyu's own argv that run its MCP server (PLAN 15). */
export const MCP_WORDS = ['harness', 'mcp'] as const

function hookArgv(argv: string[], event: string, harness: Harness): string[] {
  return [...argv, ...HOOK_WORDS, event, '--harness', harness]
}

const shellQuote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
const commandLine = (argv: string[]) => argv.map(shellQuote).join(' ')

/** Is this hook entry one of ours? It runs `bbyu … hook` in exec or shell form. */
export function isBbyuHook(h: unknown): boolean {
  const o = h as { command?: unknown; args?: unknown }
  const text = [o?.command, ...(Array.isArray(o?.args) ? o.args : [])].filter((x) => typeof x === 'string').join(' ')
  return /(^|[\s/'"])bbyu(\.js)?['"]?\s/.test(text) && /\shook\s/.test(` ${text} `)
}

type HookGroups = Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]>

/** Take bbyu's entries out of a settings-shaped `{ hooks: … }` object, keeping everything else. */
function withoutOurHooks(settings: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(settings)
  const hooks = (out.hooks && typeof out.hooks === 'object' ? out.hooks : null) as HookGroups | null
  if (!hooks) return out
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue
    const kept = groups.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isBbyuHook(h)) })).filter((g) => g.hooks.length)
    if (kept.length) hooks[event] = kept
    else delete hooks[event]
  }
  if (!Object.keys(hooks).length) delete out.hooks
  return out
}

function withOurHooks(settings: Record<string, unknown>, ours: HookGroups): Record<string, unknown> {
  const out = withoutOurHooks(settings)
  const hooks = ((out.hooks as HookGroups | undefined) ?? {}) as HookGroups
  for (const [event, groups] of Object.entries(ours)) hooks[event] = [...(hooks[event] ?? []), ...groups]
  out.hooks = hooks
  return out
}

// ---------------------------------------------------------------- the per-harness pieces

type Event = 'session-start' | 'post-tool' | 'prompt-submit' | 'turn-end'

/** Claude-format events: name, matcher, bbyu event and timeout in seconds. */
const CLAUDE_EVENTS: [string, string | undefined, Event, number][] = [
  ['SessionStart', 'startup|resume|clear|compact', 'session-start', 60],
  ['PostToolUse', 'Edit|Write|MultiEdit|NotebookEdit|Bash', 'post-tool', 30],
  ['UserPromptSubmit', undefined, 'prompt-submit', 20],
  ['Stop', undefined, 'turn-end', 30],
]

/** Claude Code and HoorayHarness hooks, in exec form (`command` plus `args`). */
export function claudeHooks(argv: string[], harness: Harness = 'claude'): HookGroups {
  const [command, ...rest] = argv
  return Object.fromEntries(
    CLAUDE_EVENTS.map(([name, matcher, event, timeout]) => [name, [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, args: [...rest, ...HOOK_WORDS, event, '--harness', harness], timeout }] }]]),
  )
}

/**
 * How the plugin's own files reach bbyu: through `plugins/claude/bin/bbyu`,
 * which runs a bbyu from PATH or fetches the released executable. So a person
 * who installs the plugin needs nothing else. `sh` is named, so the file's
 * mode does not matter; the placeholder is filled in by Claude Code and is an
 * environment variable in HoorayHarness.
 */
export const PLUGIN_LAUNCHER = '${CLAUDE_PLUGIN_ROOT}/bin/bbyu'

/** The plugin's hooks, in shell form (the one form every loader of the plugin expands the placeholder in). */
export function pluginHooks(): HookGroups {
  return Object.fromEntries(
    CLAUDE_EVENTS.map(([name, matcher, event, timeout]) => [name, [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `sh "${PLUGIN_LAUNCHER}" ${[...HOOK_WORDS, event, '--harness', 'claude'].join(' ')}`, timeout }] }]]),
  )
}

/** The plugin's `.mcp.json`. */
export function pluginMcp(): { mcpServers: Record<string, { command: string; args: string[] }> } {
  return { mcpServers: { bbyu: { command: 'sh', args: [PLUGIN_LAUNCHER, ...MCP_WORDS] } } }
}

/** What puts bbyu on a mise toolchain, which is what HoorayHarness mounts in its sandbox. */
/** The GitHub repository: the plugin marketplace, the releases, and the mise tool. */
export const GITHUB_REPO = 'KoushikDasika/BobsYourUncle'
export const MISE_TOOL = `github:${GITHUB_REPO}`

/** Codex hooks: shell-form commands in `.codex/hooks.json`. */
export function codexHooks(argv: string[]): HookGroups {
  const events: [string, string | undefined, Event, number][] = [
    ['SessionStart', 'startup|resume|clear|compact', 'session-start', 60],
    ['PostToolUse', 'apply_patch|Edit|Write|Bash', 'post-tool', 30],
    ['UserPromptSubmit', undefined, 'prompt-submit', 20],
    ['Stop', undefined, 'turn-end', 30],
  ]
  return Object.fromEntries(events.map(([name, matcher, event, timeout]) => [name, [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: commandLine(hookArgv(argv, event, 'codex')), timeout }] }]]))
}

/** Grok Build hooks: shell-form commands in `.grok/hooks/bbyu.json`. */
export function grokHooks(argv: string[]): HookGroups {
  const events: [string, string | undefined, Event, number][] = [
    ['SessionStart', undefined, 'session-start', 60],
    ['PostToolUse', 'Edit|Write|MultiEdit|Bash|edit|write|search_replace|run_terminal_command', 'post-tool', 30],
    ['UserPromptSubmit', undefined, 'prompt-submit', 20],
    ['Stop', undefined, 'turn-end', 30],
  ]
  return Object.fromEntries(events.map(([name, matcher, event, timeout]) => [name, [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: commandLine(hookArgv(argv, event, 'grok')), timeout }] }]]))
}

function tomlMcpBlock(argv: string[]): string {
  const [command, ...rest] = argv
  return `${HASH_BEGIN}\n[mcp_servers.bbyu]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify([...rest, ...MCP_WORDS])}\n${HASH_END}\n`
}

/** The OpenCode plugin: runs `bbyu harness hook` on its events and hands the notes to the model. */
export function opencodePlugin(argv: string[]): string {
  return `// bbyu (BobsYourUncle) OpenCode plugin, written by \`bbyu harness install opencode\`. Report only; never blocks.
import { execFile } from "node:child_process"

const ARGV = ${JSON.stringify(argv)}
const EDIT_TOOL = /(^|_)(edit|write|patch|apply_patch|multiedit|bash|shell)$/i

function bbyu(cwd, event, payload) {
  return new Promise((resolve) => {
    const child = execFile(ARGV[0], [...ARGV.slice(1), ${HOOK_WORDS.map((w) => JSON.stringify(w)).join(', ')}, event, "--harness", "opencode"], { cwd, timeout: 60000 }, (err, stdout) => resolve(err ? "" : String(stdout || "").trim()))
    child.stdin?.end(JSON.stringify(payload ?? {}))
  })
}

export default {
  id: "bbyu",
  server: async ({ directory }) => {
    let brief = await bbyu(directory, "session-start", {})
    let pending = ""
    return {
      event: async ({ event }) => {
        if (event?.type === "session.created" && !event?.properties?.info?.parentID) brief = await bbyu(directory, "session-start", {})
        else if (event?.type === "session.idle") await bbyu(directory, "turn-end", {})
      },
      "chat.message": async () => {
        const note = await bbyu(directory, "prompt-submit", {})
        if (note) pending = note
      },
      "tool.execute.after": async (input, output) => {
        if (!EDIT_TOOL.test(input.tool)) return
        const note = await bbyu(directory, "post-tool", { tool: input.tool, args: input.args })
        if (note) output.output = (output.output ? output.output + "\\n\\n" : "") + note
      },
      "experimental.chat.system.transform": async (_input, output) => {
        if (brief) output.system.push(brief)
        if (pending) {
          output.system.push(pending)
          pending = ""
        }
      },
    }
  },
}
`
}

// ---------------------------------------------------------------- the installer

class Writer {
  readonly lines: string[] = []
  readonly created: string[] = []
  readonly touched: string[] = []
  readonly excluded: string[] = []
  constructor(
    readonly root: string,
    readonly shared: boolean,
  ) {}

  /** Can install touch `rel`? A local install leaves tracked files alone. */
  allowed(rel: string, why: string): boolean {
    if (this.shared || !isTracked(this.root, rel)) return true
    this.lines.push(`skipped ${rel}: git tracks it and a local install never edits a team file (${why}; use --shared)`)
    return false
  }

  write(rel: string, text: string): void {
    const file = path.join(this.root, rel)
    if (!existsSync(file)) {
      this.created.push(rel)
      mkdirSync(path.dirname(file), { recursive: true })
    }
    writeFileSync(file, text)
    this.touched.push(rel)
    if (!this.shared && !isTracked(this.root, rel)) this.excluded.push(rel)
  }

  read(rel: string): string {
    const file = path.join(this.root, rel)
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  }
}

function defaultArgv(): string[] {
  try {
    execFileSync('sh', ['-c', 'command -v bbyu'], { stdio: 'ignore' })
    return ['bbyu']
  } catch {
    return [...SELF]
  }
}

const manifestFile = (root: string) => path.join(root, '.bbyu', 'install.json')

function readManifest(root: string): Manifest {
  return readJson(manifestFile(root)) as Manifest
}

function writeManifest(root: string, m: Manifest): void {
  mkdirSync(path.dirname(manifestFile(root)), { recursive: true })
  writeFileSync(manifestFile(root), json(m))
}

function excludeBlock(root: string, harness: string, entries: string[]): void {
  const rel = git(root, ['rev-parse', '--git-path', 'info/exclude'])
  if (!rel) return
  const file = path.resolve(root, rel)
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const begin = `${HASH_BEGIN} ${harness}`
  const end = `${HASH_END} ${harness}`
  const next = setBlock(text, begin, end, entries.length ? `${begin}\n${[...new Set(entries)].sort().join('\n')}\n${end}\n` : null)
  if (next === text) return
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, next)
}

function agentsSection(w: Writer, names: string[]): void {
  const rel = names.find((n) => existsSync(path.join(w.root, n))) ?? names[0]!
  if (!w.allowed(rel, 'agent instructions')) return
  w.write(rel, setBlock(w.read(rel), MD_BEGIN, MD_END, AGENTS_SECTION))
  w.lines.push(`added the bbyu section to ${rel}`)
}

function installClaude(w: Writer, argv: string[]): void {
  const rel = w.shared ? '.claude/settings.json' : '.claude/settings.local.json'
  if (w.allowed(rel, 'hooks')) {
    const settings = withOurHooks(readJson(path.join(w.root, rel)), claudeHooks(argv))
    const enabled = Array.isArray(settings.enabledMcpjsonServers) ? (settings.enabledMcpjsonServers as unknown[]) : []
    settings.enabledMcpjsonServers = [...enabled.filter((x) => x !== 'bbyu'), 'bbyu']
    w.write(rel, json(settings))
    w.lines.push(`wrote bbyu hooks to ${rel} (SessionStart brief, PostToolUse guard, UserPromptSubmit catch-up, Stop snapshot)`)
  }
  if (w.allowed('.mcp.json', 'MCP server')) {
    const mcp = readJson(path.join(w.root, '.mcp.json'))
    const [command, ...rest] = argv
    mcp.mcpServers = { ...((mcp.mcpServers as object | undefined) ?? {}), bbyu: { command, args: [...rest, ...MCP_WORDS] } }
    w.write('.mcp.json', json(mcp))
    w.lines.push('added the bbyu MCP server to .mcp.json')
  }
  if (w.shared) agentsSection(w, ['CLAUDE.md', 'AGENTS.md'])
  else {
    w.write('.claude/rules/bbyu.md', AGENTS_SECTION)
    w.lines.push('wrote .claude/rules/bbyu.md (agent instructions)')
  }
  w.lines.push(`or use the plugin instead: claude plugin marketplace add ${PKG_ROOT}, then /plugin install bbyu@${MARKETPLACE}`)
  w.lines.push('restart claude here and accept the workspace trust prompt so the hooks run')
}

function installCodex(w: Writer, argv: string[]): void {
  if (w.allowed('.codex/hooks.json', 'hooks')) {
    w.write('.codex/hooks.json', json(withOurHooks(readJson(path.join(w.root, '.codex/hooks.json')), codexHooks(argv))))
    w.lines.push('wrote bbyu hooks to .codex/hooks.json')
  }
  if (w.allowed('.codex/config.toml', 'MCP server')) {
    w.write('.codex/config.toml', setBlock(w.read('.codex/config.toml'), HASH_BEGIN, HASH_END, tomlMcpBlock(argv)))
    w.lines.push('added the bbyu MCP server to .codex/config.toml')
  }
  agentsSection(w, ['AGENTS.md'])
  w.lines.push('codex loads project hooks only once you trust them: run /hooks in codex and trust the bbyu entries')
}

function installOpencode(w: Writer, argv: string[]): void {
  w.write('.opencode/plugins/bbyu/index.js', opencodePlugin(argv))
  w.write('.opencode/plugins/bbyu/package.json', json({ name: 'bbyu-opencode', private: true, type: 'module', main: 'index.js' }))
  w.lines.push('wrote .opencode/plugins/bbyu/ (loaded by OpenCode from .opencode/plugins/)')
  if (w.shared) agentsSection(w, ['AGENTS.md'])
  w.lines.push('restart opencode here to load the plugin')
}

function installGrok(w: Writer, argv: string[]): void {
  w.write('.grok/hooks/bbyu.json', json({ hooks: grokHooks(argv) }))
  w.lines.push('wrote .grok/hooks/bbyu.json')
  w.write('.grok/rules/bbyu.md', AGENTS_SECTION)
  w.lines.push('wrote .grok/rules/bbyu.md (agent instructions)')
  if (w.allowed('.grok/config.toml', 'MCP server')) {
    w.write('.grok/config.toml', setBlock(w.read('.grok/config.toml'), HASH_BEGIN, HASH_END, tomlMcpBlock(argv)))
    w.lines.push('added the bbyu MCP server to .grok/config.toml')
  }
  w.lines.push('grok runs project hooks only in a trusted folder: run /hooks-trust once (or start grok with --trust)')
}

function installHooray(w: Writer, opts: InstallOptions, manifest: Manifest): void {
  w.lines.push(`HoorayHarness loads the Claude plugin as it is (in a checkout of the harness, \`mix hooray.plugin\` for \`hooray plugin\`):`)
  w.lines.push(`  hooray plugin marketplace add ${GITHUB_REPO}        # or this copy: ${PKG_ROOT}`)
  w.lines.push(`  hooray plugin install bbyu@${MARKETPLACE} --yes`)
  w.lines.push(`agents' commands and the gate run in the harness's sandbox, which sees the mise toolchain and not your PATH:`)
  w.lines.push(`  mise use ${MISE_TOOL}        # adds bbyu to this project's mise.toml and installs it`)
  const rel = 'hooray.json'
  const cfg = readJson(path.join(w.root, rel))
  const verify = (cfg.verify && typeof cfg.verify === 'object' ? cfg.verify : {}) as { commands?: unknown }
  const line = verifyLine(w.root)
  const { rewritten, stale } = respelled(verify.commands, opts.current, line)
  const has = rewritten.some(isVerifyLine)
  if (has && !stale) w.lines.push(`hooray.json verify.commands already runs \`${rewritten.find(isVerifyLine) as string}\``)
  if (!opts.write) {
    w.lines.push(...unwritten(has, stale, line))
    return
  }
  if (has && !stale) return
  cfg.verify = { ...verify, commands: has ? rewritten : [...rewritten, line] }
  const existed = existsSync(path.join(w.root, rel))
  writeFileSync(path.join(w.root, rel), json(cfg))
  if (!existed) w.created.push(rel)
  w.touched.push(rel)
  if (stale) w.lines.push(`rewrote ${stale} hooray.json verify line(s) to the current spellings`)
  if (has) return
  manifest.hooray = { ...(manifest.hooray ?? { created: [], touched: [] }), verify: true }
  w.lines.push(`added \`${line}\` to hooray.json verify.commands`)
}

/** Gate lines with their old spellings rewritten: a line from before the groups keeps working; --write brings it to the current spelling. */
function respelled(commands: unknown, current: InstallOptions['current'], line: string): { rewritten: unknown[]; stale: number } {
  const was = Array.isArray(commands) ? (commands as unknown[]) : []
  // The old gate line fails every fresh worktree: it becomes the one that reads git alone.
  const rewritten = was.map((c) => (c === OLD_VERIFY_LINE ? line : typeof c === 'string' && current ? current(c) : c))
  return { rewritten, stale: rewritten.filter((c, i) => c !== was[i]).length }
}

/** What the hooray install says when it may not write hooray.json. */
function unwritten(has: boolean, stale: number, line: string): string[] {
  return [...(has ? [] : [`add \`${line}\` to hooray.json verify.commands (or re-run with --write)`]), ...(stale ? [`hooray.json verify.commands has ${stale} line(s) with an old spelling; they still run, and --write rewrites them`] : [])]
}

export function install(root: string, harness: Harness, opts: InstallOptions = {}): InstallResult {
  const argv = opts.argv ?? defaultArgv()
  const w = new Writer(root, !!opts.shared)
  const manifest = readManifest(root)
  const before = manifest[harness]
  if (harness === 'claude') installClaude(w, argv)
  else if (harness === 'codex') installCodex(w, argv)
  else if (harness === 'opencode') installOpencode(w, argv)
  else if (harness === 'grok') installGrok(w, argv)
  else installHooray(w, opts, manifest)
  const merged = (a: string[] = [], b: string[]) => [...new Set([...a, ...b])].sort()
  manifest[harness] = { ...manifest[harness], created: merged(before?.created, w.created), touched: merged(before?.touched, w.touched) }
  if (!manifest[harness]!.touched.length) delete manifest[harness]
  writeManifest(root, manifest)
  excludeLocally(root)
  if (!w.shared && harness !== 'hooray') {
    excludeBlock(root, harness, w.excluded)
    if (w.excluded.length) w.lines.push(`added ${w.excluded.length} file(s) to .git/info/exclude (local only; teammates unaffected)`)
  }
  return { lines: w.lines }
}

// ---------------------------------------------------------------- the uninstaller

/** What is left of `rel` once bbyu's part is taken out; null when nothing is. */
function stripped(root: string, rel: string, manifest: Manifest, harness: Harness): string | null {
  const file = path.join(root, rel)
  const text = readFileSync(file, 'utf8')
  if (rel.endsWith('.md')) return setBlock(text, MD_BEGIN, MD_END, null).trim() ? setBlock(text, MD_BEGIN, MD_END, null) : null
  if (rel.endsWith('.toml')) return setBlock(text, HASH_BEGIN, HASH_END, null).trim() ? setBlock(text, HASH_BEGIN, HASH_END, null) : null
  if (rel.endsWith('.js') || rel.endsWith('/package.json')) return null
  const data = withoutOurHooks(readJson(file))
  if (rel === '.mcp.json' && data.mcpServers && typeof data.mcpServers === 'object') {
    const servers = { ...(data.mcpServers as Record<string, unknown>) }
    delete servers.bbyu
    if (Object.keys(servers).length) data.mcpServers = servers
    else delete data.mcpServers
  }
  if (Array.isArray(data.enabledMcpjsonServers)) {
    const kept = (data.enabledMcpjsonServers as unknown[]).filter((x) => x !== 'bbyu')
    if (kept.length) data.enabledMcpjsonServers = kept
    else delete data.enabledMcpjsonServers
  }
  if (rel === 'hooray.json' && manifest[harness]?.verify) {
    const verify = data.verify as { commands?: unknown[] } | undefined
    if (Array.isArray(verify?.commands)) verify.commands = verify.commands.filter((c) => c !== OLD_VERIFY_LINE && !isVerifyLine(c))
  }
  return Object.keys(data).length ? json(data) : null
}

function pruneDirs(root: string, rel: string): void {
  for (let d = path.dirname(rel); d !== '.' && d !== ''; d = path.dirname(d)) {
    const abs = path.join(root, d)
    if (!existsSync(abs) || readdirSync(abs).length) return
    rmdirSync(abs)
  }
}

export function uninstall(root: string, harness: Harness): InstallResult {
  const manifest = readManifest(root)
  const mine = manifest[harness]
  if (!mine) return { lines: [`bbyu was not installed for ${harness} here`] }
  // A file another harness's install also wrote to keeps bbyu's part until that one is uninstalled too.
  const others = new Set(Object.entries(manifest).flatMap(([h, m]) => (h === harness ? [] : m.touched)))
  const created = new Set(mine.created)
  const lines: string[] = []
  for (const rel of mine.touched) {
    const file = path.join(root, rel)
    if (!existsSync(file)) continue
    if (others.has(rel)) {
      // The last install to use a file bbyu created removes it.
      if (created.has(rel)) for (const m of Object.values(manifest)) if (m !== mine && m.touched.includes(rel)) m.created = [...new Set([...m.created, rel])].sort()
      lines.push(`kept ${rel}: another harness's install of bbyu uses it`)
      continue
    }
    const before = readFileSync(file, 'utf8')
    const rest = stripped(root, rel, manifest, harness)
    if (rest === null && created.has(rel)) {
      rmSync(file)
      pruneDirs(root, rel)
      lines.push(`removed ${rel}`)
    } else if ((rest ?? '') !== before) {
      writeFileSync(file, rest ?? '')
      lines.push(`took bbyu out of ${rel}`)
    }
  }
  delete manifest[harness]
  if (Object.keys(manifest).length) writeManifest(root, manifest)
  else rmSync(manifestFile(root), { force: true })
  excludeBlock(root, harness, [])
  return { lines }
}

// ---------------------------------------------------------------- old spellings in what install wrote

/** The bbyu command lines in a file install wrote: the text of a Markdown file, the command and args of a JSON, TOML or OpenCode entry. */
export function commandLines(rel: string, text: string): string[] {
  if (rel.endsWith('.md')) return [text]
  if (rel.endsWith('.toml')) {
    const m = /command = (".*")\nargs = (\[.*\])/.exec(text)
    return m ? [[JSON.parse(m[1]!) as string, ...(JSON.parse(m[2]!) as string[])].join(' ')] : []
  }
  if (rel.endsWith('.js')) {
    const argv = /const ARGV = (\[.*\])/.exec(text)
    const words = /\.\.\.ARGV\.slice\(1\), ((?:"[^"]*", )*)event/.exec(text)
    return argv && words ? [[...(JSON.parse(argv[1]!) as string[]), ...(JSON.parse(`[${words[1]!.replace(/, $/, '')}]`) as string[]), '<event>'].join(' ')] : []
  }
  return rel.endsWith('.json') ? jsonCommandLines(text) : []
}

/** Every `command` (with its `args`) in a JSON file. */
function jsonCommandLines(text: string): string[] {
  const out: string[] = []
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      const o = v as { command?: unknown; args?: unknown }
      if (typeof o.command === 'string') out.push([o.command, ...(Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string') : [])].join(' '))
      Object.values(o).forEach(walk)
    }
  }
  try {
    walk(JSON.parse(text))
  } catch {
    /* not JSON any more: nothing of ours to read */
  }
  return out
}

type Stale = (text: string) => { old: string; now: string }[]

/** A gate's command lines: hooray.json verify.commands. */
function gateLines(root: string): string[] {
  const verify = readJson(path.join(root, 'hooray.json')).verify as { commands?: unknown } | undefined
  return Array.isArray(verify?.commands) ? verify.commands.filter((c): c is string => typeof c === 'string') : []
}

/**
 * `bbyu repo doctor`: each file install wrote, and each gate line, that still
 * holds an old spelling (PLAN 15). It still runs, so it never fails doctor;
 * the check names the command that rewrites it.
 */
export function installedChecks(root: string, stale: Stale, current: (command: string) => string): Check[] {
  const out: Check[] = []
  let files = 0
  for (const [harness, m] of Object.entries(readManifest(root))) {
    for (const rel of m.touched) {
      const file = path.join(root, rel)
      if (rel === 'hooray.json' || !existsSync(file)) continue
      files++
      const found = stale(commandLines(rel, readFileSync(file, 'utf8')).join('\n'))
      if (found.length) out.push({ name: `installed ${rel}`, ok: true, warn: true, detail: `old spelling ${found.map((f) => `\`${f.old}\` (now \`${f.now}\`)`).join(', ')}; it still runs until 1.0, and \`bbyu harness install ${harness}${isTracked(root, rel) ? ' --shared' : ''}\` rewrites it` })
    }
  }
  for (const cmd of gateLines(root)) {
    if (cmd === OLD_VERIFY_LINE) {
      out.push({ name: 'gate hooray.json', ok: true, warn: true, detail: `\`${cmd}\` needs a stored baseline, which a work run's fresh worktree has not, so it calls every old finding new there; \`bbyu harness install hooray --write\` rewrites it to \`${verifyLine(root)}\`` })
      continue
    }
    const now = current(cmd)
    if (now !== cmd) out.push({ name: 'gate hooray.json', ok: true, warn: true, detail: `old spelling \`${cmd}\` (now \`${now}\`); it still runs until 1.0, and \`bbyu harness install hooray --write\` rewrites it` })
  }
  if (!out.length && files) out.push({ name: 'installed', ok: true, detail: `${files} file(s), current spellings` })
  return out
}
