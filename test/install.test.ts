import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HARNESSES } from '../src/cli/hook.js'
import { AGENTS_SECTION, claudeHooks, install, isBbyuHook, GITHUB_REPO, MISE_TOOL, PLUGIN_DIR, pluginHooks, pluginMcp, setBlock, uninstall, OLD_VERIFY_LINE, verifyLine } from '../src/cli/install.js'
import { TOOLS } from '../src/mcp/server.js'
import { bbyu } from './helpers/cli.js'
import { tempDir, tempRepo } from './helpers/tmp.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const ARGV = ['bbyu']
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()

function write(root: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), text)
  }
}

/** Every file under `root` (with .git/info/exclude, without the rest of .git), path to content. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const abs = path.join(dir, name)
      const rel = path.relative(root, abs)
      if (rel === '.git') continue
      if (statSync(abs).isDirectory()) walk(abs)
      else out[rel] = readFileSync(abs, 'utf8')
    }
  }
  walk(root)
  out['.git/info/exclude'] = existsSync(path.join(root, '.git/info/exclude')) ? readFileSync(path.join(root, '.git/info/exclude'), 'utf8') : ''
  return out
}

/** A repo with a committed AGENTS.md and an untracked personal Claude settings file. */
function repo(): string {
  const root = tempRepo()
  write(root, { 'AGENTS.md': '# Agents\n\nRun the tests before you push.\n' })
  g(root, 'add', '-A')
  g(root, 'commit', '-qm', 'agents')
  write(root, {
    '.claude/settings.local.json': JSON.stringify({ permissions: { allow: ['Bash(mix test:*)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }, null, 2) + '\n',
    '.git/info/exclude': '# local\n.bbyu/\n',
  })
  return root
}

describe('bbyu install and uninstall', () => {
  for (const harness of HARNESSES.filter((h) => h !== 'hooray')) {
    it(`${harness}: installing twice leaves the same files, and uninstall takes out only what install wrote`, () => {
      const root = repo()
      const before = tree(root)
      install(root, harness, { argv: ARGV })
      const once = tree(root)
      install(root, harness, { argv: ARGV })
      expect(tree(root)).toEqual(once)
      expect(once).not.toEqual(before)
      uninstall(root, harness)
      expect(tree(root)).toEqual(before)
    })

    it(`${harness}: a local install keeps its files out of git and leaves tracked files alone`, () => {
      const root = repo()
      // The personal settings file is untracked before the install, and none of bbyu's business.
      const before = g(root, 'status', '--porcelain')
      const lines = install(root, harness, { argv: ARGV }).lines
      // Nothing new for git to report (the Claude install hides the personal file too: it shares its name).
      const known = new Set(before.split('\n'))
      expect(g(root, 'status', '--porcelain').split('\n').filter((l) => l && !known.has(l))).toEqual([])
      expect(readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toBe('# Agents\n\nRun the tests before you push.\n')
      if (harness === 'codex') expect(lines).toContain('skipped AGENTS.md: git tracks it and a local install never edits a team file (agent instructions; use --shared)')
    })
  }

  it('claude: writes exec-form hooks beside the user\'s own, the MCP server and the rules file', () => {
    const root = repo()
    install(root, 'claude', { argv: ARGV })
    const settings = JSON.parse(readFileSync(path.join(root, '.claude/settings.local.json'), 'utf8'))
    expect(settings.permissions).toEqual({ allow: ['Bash(mix test:*)'] })
    expect(settings.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'say done' }] }, { hooks: [{ type: 'command', command: 'bbyu', args: ['harness', 'hook', 'turn-end', '--harness', 'claude'], timeout: 30 }] }])
    expect(settings.hooks.PostToolUse[0].matcher).toBe('Edit|Write|MultiEdit|NotebookEdit|Bash')
    expect(settings.enabledMcpjsonServers).toEqual(['bbyu'])
    expect(JSON.parse(readFileSync(path.join(root, '.mcp.json'), 'utf8'))).toEqual({ mcpServers: { bbyu: { command: 'bbyu', args: ['harness', 'mcp'] } } })
    expect(readFileSync(path.join(root, '.claude/rules/bbyu.md'), 'utf8')).toBe(AGENTS_SECTION)
    expect(readFileSync(path.join(root, '.git/info/exclude'), 'utf8')).toBe('# local\n.bbyu/\n\n# bbyu:begin claude\n.claude/rules/bbyu.md\n.claude/settings.local.json\n.mcp.json\n# bbyu:end claude\n')
  })

  it('claude --shared: writes the team settings and a CLAUDE.md section, and uninstall restores them', () => {
    const root = repo()
    write(root, { 'CLAUDE.md': '# Project\n\nUse mix.\n' })
    g(root, 'add', '-A')
    g(root, 'commit', '-qm', 'claude')
    const before = tree(root)
    install(root, 'claude', { argv: ARGV, shared: true })
    expect(readFileSync(path.join(root, 'CLAUDE.md'), 'utf8')).toBe(`# Project\n\nUse mix.\n\n${AGENTS_SECTION}`)
    expect(JSON.parse(readFileSync(path.join(root, '.claude/settings.json'), 'utf8')).hooks.SessionStart[0].hooks[0].args).toEqual(['harness', 'hook', 'session-start', '--harness', 'claude'])
    expect(readFileSync(path.join(root, '.git/info/exclude'), 'utf8')).toBe('# local\n.bbyu/\n')
    uninstall(root, 'claude')
    expect(tree(root)).toEqual(before)
  })

  it('codex: hooks in .codex/hooks.json, the MCP server in config.toml, and a note on trusting hooks', () => {
    const root = tempRepo()
    write(root, { '.codex/config.toml': 'model = "example"\n' })
    const lines = install(root, 'codex', { argv: ['/opt/node', '/opt/my tools/bbyu.js'] }).lines
    const hooks = JSON.parse(readFileSync(path.join(root, '.codex/hooks.json'), 'utf8')).hooks
    expect(Object.keys(hooks)).toEqual(['SessionStart', 'PostToolUse', 'UserPromptSubmit', 'Stop'])
    expect(hooks.PostToolUse).toEqual([{ matcher: 'apply_patch|Edit|Write|Bash', hooks: [{ type: 'command', command: "/opt/node '/opt/my tools/bbyu.js' harness hook post-tool --harness codex", timeout: 30 }] }])
    expect(readFileSync(path.join(root, '.codex/config.toml'), 'utf8')).toBe('model = "example"\n\n# bbyu:begin\n[mcp_servers.bbyu]\ncommand = "/opt/node"\nargs = ["/opt/my tools/bbyu.js","harness","mcp"]\n# bbyu:end\n')
    expect(readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toBe(AGENTS_SECTION)
    expect(lines).toContain('codex loads project hooks only once you trust them: run /hooks in codex and trust the bbyu entries')
    uninstall(root, 'codex')
    expect(readFileSync(path.join(root, '.codex/config.toml'), 'utf8')).toBe('model = "example"\n')
    expect(existsSync(path.join(root, '.codex/hooks.json'))).toBe(false)
    expect(existsSync(path.join(root, 'AGENTS.md'))).toBe(false)
  })

  it('grok: a hooks file, a rules file and the MCP server', () => {
    const root = tempRepo()
    install(root, 'grok', { argv: ARGV })
    const hooks = JSON.parse(readFileSync(path.join(root, '.grok/hooks/bbyu.json'), 'utf8')).hooks
    expect(hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: 'bbyu harness hook session-start --harness grok', timeout: 60 }] }])
    expect(readFileSync(path.join(root, '.grok/rules/bbyu.md'), 'utf8')).toBe(AGENTS_SECTION)
    expect(readFileSync(path.join(root, '.grok/config.toml'), 'utf8')).toContain('[mcp_servers.bbyu]\ncommand = "bbyu"\nargs = ["harness","mcp"]\n')
  })

  it('keeps a section two harnesses share until the last of them is uninstalled', () => {
    const root = tempRepo()
    install(root, 'codex', { argv: ARGV })
    install(root, 'opencode', { argv: ARGV, shared: true })
    expect(uninstall(root, 'codex').lines).toContain("kept AGENTS.md: another harness's install of bbyu uses it")
    expect(readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toBe(AGENTS_SECTION)
    uninstall(root, 'opencode')
    expect(existsSync(path.join(root, 'AGENTS.md'))).toBe(false)
    expect(readdirSync(root).sort()).toEqual(['.bbyu', '.git'])
  })

  it('hooray: prints the plugin to enable and the verify line, and edits hooray.json only with --write', async () => {
    const root = tempRepo()
    const config = JSON.stringify({ verify: { commands: ['mix test {test_files}'], e2e_gate: true } }, null, 2) + '\n'
    write(root, { 'hooray.json': config })
    const dry = await bbyu(root, 'install', 'hooray')
    expect(dry.stdout).toContain(`  hooray plugin marketplace add ${GITHUB_REPO} `)
    expect(dry.stdout).toContain('  hooray plugin install bbyu@bobsyouruncle --yes\n')
    expect(dry.stdout).toContain(`  mise use ${MISE_TOOL} `)
    expect(dry.stdout).toContain(`\nadd \`${verifyLine(root)}\` to hooray.json verify.commands (or re-run with --write)\n`)
    expect(readFileSync(path.join(root, 'hooray.json'), 'utf8')).toBe(config)
    await bbyu(root, 'install', 'hooray', '--write')
    const once = readFileSync(path.join(root, 'hooray.json'), 'utf8')
    expect(JSON.parse(once).verify).toEqual({ commands: ['mix test {test_files}', verifyLine(root)], e2e_gate: true })
    expect((await bbyu(root, 'install', 'hooray', '--write')).stdout).toContain(`hooray.json verify.commands already runs \`${verifyLine(root)}\``)
    expect(readFileSync(path.join(root, 'hooray.json'), 'utf8')).toBe(once)
    await bbyu(root, 'uninstall', 'hooray')
    expect(readFileSync(path.join(root, 'hooray.json'), 'utf8')).toBe(config)
  })

  it('hooray: the gate line reads git alone, and --write replaces the old one that needed a stored baseline', async () => {
    const root = tempRepo()
    expect(verifyLine(root)).toMatch(/^bbyu check --base (origin\/)?(main|master)$/)
    write(root, { 'hooray.json': JSON.stringify({ verify: { commands: ['mix test', OLD_VERIFY_LINE] } }, null, 2) + '\n' })
    const r = await bbyu(root, 'install', 'hooray', '--write')
    expect(r.stdout).toContain('rewrote 1 hooray.json verify line(s)')
    expect(JSON.parse(readFileSync(path.join(root, 'hooray.json'), 'utf8')).verify.commands).toEqual(['mix test', verifyLine(root)])
  })

  it('uninstall says so when nothing was installed, and the CLI rejects an unknown harness', async () => {
    const root = tempRepo()
    expect((await bbyu(root, 'uninstall', 'codex')).stdout).toBe('bbyu was not installed for codex here\n')
    expect((await bbyu(root, 'install', 'vim')).code).toBe(2)
  })

  it('replaces a marked block in place and removes it cleanly', () => {
    const b = '<!-- bbyu:begin -->\nx\n<!-- bbyu:end -->\n'
    expect(setBlock('', '<!-- bbyu:begin -->', '<!-- bbyu:end -->', b)).toBe(b)
    expect(setBlock(`# A\n\n${b}\n# B\n`, '<!-- bbyu:begin -->', '<!-- bbyu:end -->', null)).toBe('# A\n\n# B\n')
    expect(setBlock(`# A\n\n${b}`, '<!-- bbyu:begin -->', '<!-- bbyu:end -->', b.replace('x', 'y'))).toBe(`# A\n\n${b.replace('x', 'y')}`)
    expect(isBbyuHook({ command: 'bbyu', args: ['hook', 'post-tool'] })).toBe(true)
    expect(isBbyuHook({ command: 'bbyu', args: ['harness', 'hook', 'post-tool'] })).toBe(true)
    expect(isBbyuHook({ command: "/usr/bin/node '/x/bin/bbyu.js' hook turn-end --harness grok" })).toBe(true)
    expect(isBbyuHook({ command: 'bmu hook post-tool' })).toBe(false)
  })
})

describe('the Claude plugin directory', () => {
  it('runs the hooks of `bbyu install claude` through its own launcher, serves the MCP server and ships a skill', () => {
    const hooks = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'hooks/hooks.json'), 'utf8'))
    expect(hooks.hooks).toEqual(pluginHooks())
    // The same events, matchers and timeouts as the hooks `install` writes, and each one is recognised as ours.
    const installed = claudeHooks(['bbyu'])
    expect(Object.keys(hooks.hooks)).toEqual(Object.keys(installed))
    for (const [event, groups] of Object.entries(pluginHooks())) {
      expect(groups.map((g) => [g.matcher, g.hooks[0]!.timeout])).toEqual(installed[event]!.map((g) => [g.matcher, g.hooks[0]!.timeout]))
      expect(groups[0]!.hooks[0]!.command).toMatch(/^sh "\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/bbyu" harness hook [a-z-]+ --harness claude$/)
      expect(isBbyuHook(groups[0]!.hooks[0])).toBe(true)
    }
    expect(JSON.parse(readFileSync(path.join(PLUGIN_DIR, '.mcp.json'), 'utf8'))).toEqual(pluginMcp())
    expect(pluginMcp()).toEqual({ mcpServers: { bbyu: { command: 'sh', args: ['${CLAUDE_PLUGIN_ROOT}/bin/bbyu', 'harness', 'mcp'] } } })
    expect(existsSync(path.join(PLUGIN_DIR, 'bin/bbyu'))).toBe(true)
    expect(JSON.parse(readFileSync(path.join(PLUGIN_DIR, '.claude-plugin/plugin.json'), 'utf8')).name).toBe('bbyu')
    const skill = readFileSync(path.join(PLUGIN_DIR, 'skills/bbyu/SKILL.md'), 'utf8')
    expect(skill).toMatch(/^---\nname: bbyu\ndescription: .+\n---\n/)
    for (const t of TOOLS) expect(skill).toContain(`\`${t.name}\``)
    const market = JSON.parse(readFileSync(path.join(REPO, '.claude-plugin/marketplace.json'), 'utf8'))
    expect(market.plugins).toEqual([expect.objectContaining({ name: 'bbyu', source: './plugins/claude' })])
  })
})

describe('the OpenCode plugin', () => {
  it('runs bbyu on its events and hands the notes to the model', async () => {
    const root = tempRepo()
    // A stand-in for bbyu that records each call and answers post-tool.
    const fake = path.join(tempDir(), 'fake-bbyu.mjs')
    writeFileSync(fake, `import { appendFileSync, readFileSync } from 'node:fs'\nconst input = readFileSync(0, 'utf8')\nappendFileSync('calls.log', process.argv.slice(2).join(' ') + ' ' + input + '\\n')\nconst event = process.argv[4]\nif (event === 'post-tool') process.stdout.write('bbyu weakened note')\nif (event === 'session-start') process.stdout.write('brief')\nif (event === 'prompt-submit') process.stdout.write('pending note')\n`)
    install(root, 'opencode', { argv: [process.execPath, fake] })
    const mod = (await import(pathToFileURL(path.join(root, '.opencode/plugins/bbyu/index.js')).href)) as { default: { id: string; server: (i: { directory: string }) => Promise<Record<string, (...a: unknown[]) => Promise<void>>> } }
    expect(mod.default.id).toBe('bbyu')
    const hooks = await mod.default.server({ directory: root })
    const output = { title: 'edit', output: 'Edit applied.', metadata: {} }
    await hooks['tool.execute.after']!({ tool: 'edit', sessionID: 's', callID: 'c', args: { filePath: `${root}/test/x_test.exs` } }, output)
    expect(output.output).toBe('Edit applied.\n\nbbyu weakened note')
    const read = { title: 'read', output: 'file text', metadata: {} }
    await hooks['tool.execute.after']!({ tool: 'read', sessionID: 's', callID: 'c', args: {} }, read)
    expect(read.output).toBe('file text')
    await hooks['chat.message']!({ sessionID: 's' }, { message: {}, parts: [] })
    const system = { system: [] as string[] }
    await hooks['experimental.chat.system.transform']!({ model: {} }, system)
    expect(system.system).toEqual(['brief', 'pending note'])
    await hooks.event!({ event: { type: 'session.idle', properties: {} } })
    const calls = readFileSync(path.join(root, 'calls.log'), 'utf8').trim().split('\n')
    expect(calls).toEqual([
      'harness hook session-start --harness opencode {}',
      `harness hook post-tool --harness opencode {"tool":"edit","args":{"filePath":"${root}/test/x_test.exs"}}`,
      'harness hook prompt-submit --harness opencode {}',
      'harness hook turn-end --harness opencode {}',
    ])
  })
})
