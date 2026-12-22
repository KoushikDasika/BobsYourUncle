import { afterEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { allHelp, commandsMarkdown, groupsMarkdown, currentSpelling, GROUPS, groupHelp, inGroup, isCurrent, mainHelp, nearest, resolve, spelling, staleSpellings, TABLE, type Command } from '../src/cli/commands.js'
import type { Ctx, Handler } from '../src/cli/ctx.js'
import { freeFile, parseSource } from '../src/lang/source.js'
import type { Node } from '../src/lang/treesitter.js'
import { TOOLS } from '../src/mcp/server.js'
import { descendants } from '../src/rules/syntax.js'
import { bbyu } from './helpers/cli.js'
import { tempDir, tempRepo } from './helpers/tmp.js'

const REPO = path.resolve(import.meta.dirname, '..')

/** Swap each command's handler for one that prints which command ran and the arguments it got. */
const saved = new Map<Command, Handler>()
function inject(code = 7): void {
  for (const x of TABLE) {
    saved.set(x, x.run)
    ;(x as { run: Handler }).run = (ctx: Ctx) => {
      ctx.io.out(`${x.group}/${x.name} ${JSON.stringify(ctx.args.peek())}\n`)
      return code
    }
  }
}
afterEach(() => {
  for (const [x, run] of saved) (x as { run: Handler }).run = run
  saved.clear()
})

const NOTE = /^bbyu: `bbyu \S+` is now `bbyu \S+ \S+` \(the old spelling works until 1\.0\)$/

describe('the command table (PLAN 15)', () => {
  it('declares the nine groups with their subcommands, and four shortcuts', () => {
    const groups = Object.fromEntries(GROUPS.map((g) => [g.name, inGroup(g.name).map((x) => x.name)]))
    expect(groups).toEqual({
      repo: ['triage', 'init', 'doctor', 'status'],
      change: ['check', 'diff', 'ab'],
      suite: ['run', 'ingest', 'sample', 'ledger', 'history', 'advise'],
      quality: ['mutate', 'replay', 'claims'],
      flake: ['list', 'hunt', 'repro', 'verify', 'nominate'],
      probe: ['hardware', 'hermetic', 'order', 'pollution', 'display', 'memo'],
      finding: ['lint', 'scan', 'list', 'explain', 'ack', 'baseline'],
      gap: ['list', 'add', 'dismiss', 'report', 'selftest'],
      harness: ['prime', 'hook', 'install', 'uninstall', 'mcp'],
    })
    expect(TABLE.filter((x) => x.shortcut).map((x) => x.name)).toEqual(['triage', 'check', 'ab', 'lint'])
    // Every one of the 33 top-level commands from before the groups still reaches a command.
    const before = ['init', 'doctor', 'status', 'triage', 'ingest', 'run', 'sample', 'ab', 'mutate', 'ledger', 'flakes', 'flake', 'probe', 'replay', 'claims', 'advise', 'lint', 'scan', 'findings', 'explain', 'ack', 'baseline', 'check', 'diff', 'prime', 'hook', 'install', 'uninstall', 'mcp', 'gaps', 'gap', 'report', 'selftest']
    expect(before).toHaveLength(33)
    for (const w of before) expect(resolve([w]).kind, w).not.toBe('unknown')
    for (const x of TABLE) expect(x.summary.length, spelling(x)).toBeLessThanOrEqual(72)
  })

  it('runs every old spelling and its new spelling through the same handler, arguments, output and exit code', async () => {
    inject()
    const dir = tempDir()
    const olds = TABLE.flatMap((x) => x.old.map((o) => ({ x, o })))
    expect(olds.map(({ o }) => o).sort()).toEqual(['ack', 'advise', 'baseline', 'claims', 'diff', 'doctor', 'explain', 'findings', 'flakes', 'gaps', 'hook', 'ingest', 'init', 'install', 'ledger', 'mcp', 'mutate', 'prime', 'replay', 'report', 'run', 'sample', 'scan', 'selftest', 'status', 'uninstall'])
    for (const rest of [[], ['first', '--suite', 'toy', 'second'], ['--json', 'x'], ['--out', 'f', '--', 'node', '-e', 'run']]) {
      for (const { x, o } of olds) {
        const was = await bbyu(dir, o, ...rest)
        const now = await bbyu(dir, x.group, x.name, ...rest)
        const what = `bbyu ${o} ${rest.join(' ')}`
        expect(was.stdout, what).toBe(`${x.group}/${x.name} ${JSON.stringify(rest)}\n`)
        expect(now.stdout, what).toBe(was.stdout)
        expect([was.code, now.code], what).toEqual([7, 7])
        expect(now.stderr, what).toBe('')
        const noted = !x.quiet && !rest.slice(0, rest.includes('--') ? rest.indexOf('--') : undefined).includes('--json')
        expect(was.stderr, what).toBe(noted ? `bbyu: \`bbyu ${o}\` is now \`${spelling(x)}\` (the old spelling works until 1.0)\n` : '')
      }
    }
  })

  it('prints the note once, and never with --json, for a shortcut, or for hook and mcp', async () => {
    inject(0)
    const dir = tempDir()
    const flakes = await bbyu(dir, 'flakes', '--suite', 'toy')
    expect(flakes.stderr.split('\n').filter(Boolean)).toHaveLength(1)
    expect(flakes.stderr.trim()).toMatch(NOTE)
    expect((await bbyu(dir, 'flakes', '--json')).stderr).toBe('')
    for (const s of ['triage', 'check', 'ab', 'lint']) {
      const r = await bbyu(dir, s, '--new')
      expect(r.stderr, s).toBe('')
      expect(r.stdout, s).toBe((await bbyu(dir, TABLE.find((x) => x.shortcut && x.name === s)!.group, s, '--new')).stdout)
    }
    expect((await bbyu(dir, 'hook', 'post-tool', '--harness', 'claude')).stderr).toBe('')
    expect((await bbyu(dir, 'mcp')).stderr).toBe('')
    // A command line run by `sample` after `--` is not bbyu's: its --json does not silence the note.
    expect((await bbyu(dir, 'sample', '--out', 'f', '--', 'tool', '--json')).stderr.trim()).toMatch(NOTE)
  })

  it('keeps options before a subcommand where they always worked, and runs list for a group with one', async () => {
    inject(0)
    const dir = tempDir()
    expect((await bbyu(dir, 'gap', '--rule', 'R', 'add', 'rule-miss', 'text')).stdout).toBe('gap/add ["--rule","R","rule-miss","text"]\n')
    expect((await bbyu(dir, 'probe', '--suite', 'toy', 'order')).stdout).toBe('probe/order ["--suite","toy"]\n')
    expect((await bbyu(dir, 'flake', '--json', 'hunt')).stdout).toBe('flake/hunt ["--json"]\n')
    for (const g of ['flake', 'finding', 'gap']) expect((await bbyu(dir, g, '--json')).stdout, g).toBe(`${g}/list ["--json"]\n`)
    expect((await bbyu(dir, 'quality', 'replay', 'add', 'abc')).stdout).toBe('quality/replay ["add","abc"]\n')
    expect((await bbyu(dir, 'replay', 'add', 'abc')).stdout).toBe('quality/replay ["add","abc"]\n')
  })

  it('bbyu flakes still works for real, with the output of bbyu flake list', async () => {
    const root = tempDir()
    expect((await bbyu(root, 'suite', 'ingest', path.join(REPO, 'test/fixtures/flakes/playwright-retry.json'), '--suite', 'e2e', '--format', 'playwright-json')).code).toBe(0)
    const old = await bbyu(root, 'flakes')
    const now = await bbyu(root, 'flake', 'list')
    expect(old.code).toBe(0)
    expect(old.stdout).toContain('flaky')
    expect(old.stdout).toBe(now.stdout)
    expect(old.stderr).toBe('bbyu: `bbyu flakes` is now `bbyu flake list` (the old spelling works until 1.0)\n')
    expect((await bbyu(root, 'flake')).stdout).toBe(now.stdout)
  })
})

describe('help in three sizes', () => {
  it('bbyu and bbyu help: the four shortcuts and nine groups in at most 25 lines', async () => {
    const dir = tempDir()
    const r = await bbyu(dir, 'help')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(mainHelp())
    expect((await bbyu(dir)).stdout).toBe(r.stdout)
    const lines = r.stdout.trimEnd().split('\n')
    expect(lines.length).toBeLessThanOrEqual(25)
    const block = (title: string) => lines.slice(lines.indexOf(title) + 1, lines.indexOf('', lines.indexOf(title)))
    expect(block('Shortcuts:').map((l) => l.trim().split(/\s+/)[1])).toEqual(['triage', 'check', 'ab', 'lint'])
    expect(block('Groups:').map((l) => l.trim().split(/\s+/)[0])).toEqual(GROUPS.map((g) => g.name))
    // Lines that name a command are exactly those.
    expect(lines.filter((l) => /^ {2}\S/.test(l))).toHaveLength(4 + 9)
  })

  it('bbyu help <group> and bbyu <group> --help: the group with each usage; bbyu <group> alone runs list or prints it', async () => {
    const dir = tempDir()
    for (const g of GROUPS) {
      const help = await bbyu(dir, 'help', g.name)
      expect(help.stdout, g.name).toBe(groupHelp(g.name))
      expect((await bbyu(dir, g.name, '--help')).stdout, g.name).toBe(help.stdout)
      for (const x of inGroup(g.name)) expect(help.stdout).toContain(`  ${spelling(x)}`)
    }
    const probe = await bbyu(dir, 'probe')
    expect([probe.code, probe.stdout]).toEqual([0, groupHelp('probe')])
    const harness = await bbyu(dir, 'harness', '--suite', 'x')
    expect(harness.code).toBe(2)
    expect((await bbyu(dir, 'flake', 'hunt', '--help')).stdout).toContain('bbyu flake hunt [--suite S]')
    expect((await bbyu(dir, 'help', 'nonsense')).code).toBe(2)
  })

  it('bbyu help --all lists every command in the table', async () => {
    const all = (await bbyu(tempDir(), 'help', '--all')).stdout
    expect(all).toBe(allHelp())
    for (const x of TABLE) expect(all, spelling(x)).toContain(`  ${spelling(x)}`)
    for (const x of TABLE) for (const o of x.old) expect(all).toContain(`bbyu ${o} is ${spelling(x)}`)
  })

  it('README holds the group overview and the command table, both generated from the table', async () => {
    const md = (await bbyu(tempDir(), 'help', '--markdown')).stdout
    expect(md).toBe(commandsMarkdown())
    const readme = readFileSync(path.join(REPO, 'README.md'), 'utf8')
    const reference = readFileSync(path.join(REPO, 'docs/COMMANDS.md'), 'utf8')
    expect(readme, 'README.md is stale: paste groupsMarkdown() between the bbyu:groups markers').toContain(`<!-- bbyu:groups:begin -->\n${groupsMarkdown()}<!-- bbyu:groups:end -->`)
    expect(readme, 'README.md is stale: paste `node bin/bbyu.js help --markdown` between the bbyu:commands markers').toContain(`<!-- bbyu:commands:begin -->\n${md}<!-- bbyu:commands:end -->`)
    // Both name current spellings only.
    for (const o of TABLE.flatMap((x) => x.old)) for (const text of [readme, reference]) expect(text).not.toMatch(new RegExp(`\`bbyu ${o}[\` ]`))
  })

})

describe('unknown commands', () => {
  it('exits 2 and names the nearest current spelling', async () => {
    const dir = tempDir()
    const r = await bbyu(dir, 'flaek', 'list')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('unknown command "flaek list"; did you mean `bbyu flake list`?')
    expect(r.stdout).toBe('')
    expect(nearest(['finding', 'lsit'])).toBe('bbyu finding list')
    expect(nearest(['fidnings'])).toBe('bbyu finding list')
    expect(nearest(['ingets', 'report.xml'])).toBe('bbyu suite ingest')
    expect(nearest(['chek'])).toBe('bbyu check')
    expect(nearest(['harnes'])).toBe('bbyu harness')
    const sub = await bbyu(dir, 'gap', 'lsit')
    expect([sub.code, sub.stderr.split('\n')[0]]).toEqual([2, 'bbyu: unknown command "gap lsit"; did you mean `bbyu gap list`?'])
  })
})

// ---------------------------------------------------------------- strings bbyu prints

/** What `read` finds in a TypeScript source, a `.d.ts` too (bbyu's rules skip those by name). */
async function read<T>(text: string, find: (root: Node) => T): Promise<T> {
  const file = (await parseSource('source.ts', text))!
  try {
    return find(file.root)
  } finally {
    freeFile(file)
  }
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', 0: '\0' }

/** The character an escape sequence such as `\n`, `\'` or `\u0000` stands for. */
const unescape = (s: string): string => (/^\\[ux]/.test(s) ? String.fromCodePoint(parseInt(s.replace(/[^0-9a-f]/gi, ''), 16)) : (ESCAPES[s.slice(1)] ?? s.slice(1)))

/** The text of a string or template node, in one piece per side of each `${}`. */
function texts(n: Node): string[] {
  const out = ['']
  for (const c of n.children) {
    if (c?.type === 'template_substitution') out.push('')
    else if (c?.type === 'string_fragment') out[out.length - 1] += c.text
    else if (c?.type === 'escape_sequence') out[out.length - 1] += unescape(c.text)
  }
  return out
}

/** Every string literal and template text in a TypeScript source. */
const strings = (text: string): Promise<string[]> => read(text, (root) => descendants(root, (n) => n.isNamed && (n.type === 'string' || n.type === 'template_string')).flatMap(texts))

const files = (dir: string, keep: (f: string) => boolean): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f)
    return statSync(p).isDirectory() ? files(p, keep) : keep(p) ? [p] : []
  })

/** Each `bbyu <word> [<word>]` in a text that is not how bbyu spells a command today. */
function misspelled(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\bbbyu(?:\.js)?['"]?[ \t]+([a-z][a-z-]*)(?:[ \t]+([a-z][a-z-]*))?/g)) {
    const [w1, w2] = [m[1]!, m[2]]
    if (staleSpellings(`bbyu ${w1}`).length) out.push(`bbyu ${w1}`)
    else if (GROUPS.some((g) => g.name === w1) && w2 !== undefined && !isCurrent([w1, w2])) out.push(`bbyu ${w1} ${w2}`)
  }
  return out
}

describe('the strings bbyu prints use the current spellings', () => {
  it('finds no old spelling in a string in src or in what the plugin ships', async () => {
    const bad: string[] = []
    for (const f of files(path.join(REPO, 'src'), (p) => p.endsWith('.ts'))) for (const s of await strings(readFileSync(f, 'utf8'))) for (const m of misspelled(s)) bad.push(`${path.relative(REPO, f)}: ${m}`)
    for (const f of files(path.join(REPO, 'plugins'), () => true)) for (const m of misspelled(readFileSync(f, 'utf8'))) bad.push(`${path.relative(REPO, f)}: ${m}`)
    expect(bad).toEqual([])
  })

  it('the scan catches an old spelling and a wrong subcommand, and passes the current ones', () => {
    expect(misspelled('run `bbyu findings --new`; bbyu flake hnut; then bbyu ab')).toEqual(['bbyu findings', 'bbyu flake hnut'])
    expect(misspelled('bbyu check --new, bbyu finding list, bbyu gap, bbyu flaky test, bbyu measures')).toEqual([])
  })

  it('rewrites and names old spellings in a command line', () => {
    expect(currentSpelling('bbyu findings --new && /opt/bin/bbyu.js hook post-tool && bbyu check --new')).toBe('bbyu finding list --new && /opt/bin/bbyu.js harness hook post-tool && bbyu check --new')
    expect(staleSpellings('bbyu gaps; bbyu gaps; bbyu gap list; bbyu triage')).toEqual([{ old: 'bbyu gaps', now: 'bbyu gap list' }])
  })
})

// ---------------------------------------------------------------- what earlier versions installed

const OLD_INSTALL = path.join(REPO, 'test/fixtures/install-0.1')

/** A repository as bbyu 0.1 left it: Claude and Codex installed, and a hooray gate line. */
function installedByOldVersion(): string {
  const root = tempRepo()
  const put = (from: string, to: string) => {
    mkdirSync(path.dirname(path.join(root, to)), { recursive: true })
    copyFileSync(path.join(OLD_INSTALL, from), path.join(root, to))
  }
  put('claude-settings.local.json', '.claude/settings.local.json')
  put('mcp.json', '.mcp.json')
  put('claude-rules-bbyu.md', '.claude/rules/bbyu.md')
  put('codex-hooks.json', '.codex/hooks.json')
  put('codex-config.toml', '.codex/config.toml')
  put('opencode-index.js.txt', '.opencode/plugins/bbyu/index.js')
  mkdirSync(path.join(root, '.bbyu'), { recursive: true })
  writeFileSync(
    path.join(root, '.bbyu/install.json'),
    JSON.stringify({
      claude: { created: ['.claude/rules/bbyu.md', '.claude/settings.local.json', '.mcp.json'], touched: ['.claude/rules/bbyu.md', '.claude/settings.local.json', '.mcp.json'] },
      codex: { created: ['.codex/config.toml', '.codex/hooks.json'], touched: ['.codex/config.toml', '.codex/hooks.json'] },
      opencode: { created: ['.opencode/plugins/bbyu/index.js'], touched: ['.opencode/plugins/bbyu/index.js'] },
    }),
  )
  writeFileSync(path.join(root, 'hooray.json'), JSON.stringify({ verify: { commands: ['mix test', 'bbyu findings --new', 'bbyu check --new'] } }))
  return root
}

describe('hooks and gates written by an earlier version', () => {
  it('still run unchanged, with no note on the hook', async () => {
    const root = installedByOldVersion()
    const settings = JSON.parse(readFileSync(path.join(root, '.claude/settings.local.json'), 'utf8')) as { hooks: Record<string, { hooks: { command: string; args: string[] }[] }[]> }
    const args = settings.hooks.UserPromptSubmit![0]!.hooks[0]!.args
    expect(args).toEqual(['hook', 'prompt-submit', '--harness', 'claude'])
    const old = await bbyu.withStdin(root, '{}', ...args)
    const now = await bbyu.withStdin(root, '{}', 'harness', ...args)
    expect([old.code, old.stderr]).toEqual([0, ''])
    expect(old.stdout).toBe(now.stdout)
    // The gate lines: an old spelling and a shortcut.
    const gate = await bbyu(root, 'findings', '--new')
    expect(gate.code).toBe(0)
    expect(gate.stdout).toBe((await bbyu(root, 'finding', 'list', '--new')).stdout)
    expect((await bbyu(root, 'check', '--new')).code).toBe(0)
  })

  it('bbyu repo doctor names each as old with the command that rewrites it, and the rewrite clears it', async () => {
    const root = installedByOldVersion()
    const doc = await bbyu(root, 'repo', 'doctor')
    expect(doc.code).toBe(0)
    const old = doc.stdout.split('\n').filter((l) => l.startsWith('old '))
    expect(old.map((l) => l.split(':')[0])).toEqual(['old  installed .claude/rules/bbyu.md', 'old  installed .claude/settings.local.json', 'old  installed .mcp.json', 'old  installed .codex/config.toml', 'old  installed .codex/hooks.json', 'old  installed .opencode/plugins/bbyu/index.js', 'old  gate hooray.json', 'old  gate hooray.json'])
    expect(old[1]).toContain('`bbyu hook` (now `bbyu harness hook`)')
    expect(old[1]).toContain('`bbyu harness install claude` rewrites it')
    expect(old[2]).toContain('`bbyu mcp` (now `bbyu harness mcp`)')
    expect(old[6]).toBe('old  gate hooray.json: old spelling `bbyu findings --new` (now `bbyu finding list --new`); it still runs until 1.0, and `bbyu harness install hooray --write` rewrites it')
    expect(old[7]).toBe("old  gate hooray.json: `bbyu check --new` needs a stored baseline, which a work run's fresh worktree has not, so it calls every old finding new there; `bbyu harness install hooray --write` rewrites it to `bbyu check --base main`")
    for (const h of ['claude', 'codex', 'opencode']) expect((await bbyu(root, 'harness', 'install', h)).code).toBe(0)
    const hooray = await bbyu(root, 'harness', 'install', 'hooray', '--write')
    // The old spelling, and the old gate line, which needed a stored baseline a fresh worktree has not.
    expect(hooray.stdout).toContain('rewrote 2 hooray.json verify line(s) to the current spellings')
    expect(JSON.parse(readFileSync(path.join(root, 'hooray.json'), 'utf8')).verify.commands).toEqual(['mix test', 'bbyu finding list --new', 'bbyu check --base main'])
    const after = await bbyu(root, 'repo', 'doctor')
    expect(after.stdout).not.toMatch(/^old /m)
    expect(after.stdout).toMatch(/^ok {3}installed: \d+ file\(s\), current spellings$/m)
  })
})

// ---------------------------------------------------------------- MCP

describe('MCP', () => {
  it('lists the same tools with the same arguments as before the groups', () => {
    const before = JSON.parse(readFileSync(path.join(REPO, 'test/fixtures/mcp-tools.json'), 'utf8')) as unknown[]
    expect(TOOLS.map(({ name, inputSchema }) => ({ name, inputSchema }))).toEqual(before)
  })

  it('runs each tool through the table, in a current spelling', () => {
    const sample = (schema: Record<string, unknown>): unknown => (schema.type === 'boolean' ? true : schema.type === 'integer' || schema.type === 'number' ? 2 : schema.type === 'array' ? ['a'] : schema.type === 'object' ? {} : Array.isArray(schema.enum) ? schema.enum[0] : 'x')
    for (const t of TOOLS) {
      const args = Object.fromEntries(Object.entries(t.inputSchema.properties).map(([k, s]) => [k, sample(s as Record<string, unknown>)]))
      const r = resolve(t.argv(args))
      expect(r.kind, t.name).toBe('command')
      if (r.kind === 'command') expect(r.via, t.name).not.toBe('old')
    }
  })
})

// ---------------------------------------------------------------- one table

/** Words that name a command at the top level: groups, shortcuts and old spellings. */
const TOP = new Set([...GROUPS.map((g) => g.name), ...TABLE.filter((x) => x.shortcut).map((x) => x.name), ...TABLE.flatMap((x) => x.old)])

/** Object literals of handlers, and switches, keyed by two or more top-level command words: a command declared outside the table. */
function dispatchers(text: string): Promise<string[]> {
  const word = (n: Node | null) => (n?.type === 'string' ? texts(n)[0]! : n?.type === 'property_identifier' ? n.text : '')
  const isHandler = (n: Node) => n.type === 'method_definition' || (n.type === 'pair' && /^(arrow_function|function_expression)$/.test(n.childForFieldName('value')?.type ?? ''))
  const nameOf: Record<string, (n: Node) => Node | null> = {
    object: (n) => (isHandler(n) ? n.childForFieldName(n.type === 'pair' ? 'key' : 'name') : null),
    switch_body: (n) => (n.type === 'switch_case' ? n.childForFieldName('value') : null),
  }
  return read(text, (root) =>
    descendants(root, (n) => n.type in nameOf).flatMap((n) => {
      const words = n.namedChildren.map((c) => (c ? word(nameOf[n.type]!(c)) : '')).filter((w) => TOP.has(w))
      return words.length >= 2 ? [`${n.type === 'object' ? 'object with' : 'switch on'} ${words.join(', ')}`] : []
    }),
  )
}

describe('one table', () => {
  it('declares every command: nothing outside commands.ts dispatches on command words', async () => {
    const found: string[] = []
    for (const f of files(path.join(REPO, 'src'), (p) => p.endsWith('.ts') && !p.endsWith(path.join('cli', 'commands.ts')))) for (const d of await dispatchers(readFileSync(f, 'utf8'))) found.push(`${path.relative(REPO, f)}: ${d}`)
    expect(found).toEqual([])
    // main.ts names no command but help and version.
    const named = (await strings(readFileSync(path.join(REPO, 'src/cli/main.ts'), 'utf8'))).filter((s) => TOP.has(s) || TABLE.some((x) => x.name === s))
    expect(named).toEqual([])
  })

  it('the scan reads strings and templates, and catches an object of handlers and a switch', async () => {
    expect(await strings("const a: string = 'x\\ny'; const b = `p${a}q${`r`}`")).toEqual(['x\ny', 'p', 'q', '', 'r'])
    const code = "const h = { check: () => 1, 'triage'() {}, other: () => 2 }; switch (w) { case 'lint': break; case 'ab': break; case 'x': break }; const fine = { check: 1, lint: 2 }"
    expect(await dispatchers(code)).toEqual(['object with check, triage', 'switch on lint, ab'])
  })
})
