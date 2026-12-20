import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig } from '../core/config.js'
import { findRoot } from '../engine/project.js'
import { initProject } from '../engine/init.js'
import { doctor } from '../report/doctor.js'
import { Store } from '../store/db.js'
import { Args, UsageError } from './args.js'

export const USAGE = `byu: test-suite evaluator (prove a suite got faster at the same quality)

Usage: byu <command> [options]

  init [--local] [--force]   write a starter config and exclude .byu/ from git
  doctor                     check Node, config, store and each suite's cwd
  status                     one-line summary
  help, --help               this text
  version, --version         print the version

Global options: --root <dir>
Exit codes: 0 ok, 1 a check or gate failed, 2 usage error.
`

export interface Io {
  out(s: string): void
  err(s: string): void
}

export interface Ctx {
  args: Args
  root: string
  io: Io
}

type Command = (ctx: Ctx) => Promise<number> | number

const line = (io: Io, s: string) => io.out(s.endsWith('\n') ? s : s + '\n')

function version(): string {
  const pj = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  return pj.version
}

const COMMANDS: Record<string, Command> = {
  init({ args, root, io }) {
    const local = args.flag('--local')
    const force = args.flag('--force')
    args.done()
    const r = initProject(root, { local, force })
    const rel = path.relative(root, r.file)
    if (!r.written) {
      line(io, `${rel} already exists (use --force to overwrite)`)
      return 1
    }
    line(io, `wrote ${rel}`)
    for (const s of r.suites) line(io, `  suite ${s.name}: ${s.runner} in ${s.cwd}`)
    if (!r.suites.length) line(io, '  no ExUnit, GdUnit4 or Playwright project found; add suites by hand')
    line(io, r.exclude ? `.byu/ excluded in ${path.relative(root, r.exclude)}` : 'not a git repository: add .byu/ to your ignore file')
    return 0
  },

  doctor({ args, root, io }) {
    args.done()
    const checks = doctor(root)
    for (const c of checks) line(io, `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`)
    return checks.every((c) => c.ok) ? 0 : 1
  },

  status({ args, root, io }) {
    args.done()
    const { config, file } = loadConfig(root)
    const store = new Store(root)
    try {
      const suites = Object.keys(config.suites).length
      line(
        io,
        `byu: ${suites} suite${suites === 1 ? '' : 's'} · ${store.countTests()} tests · ${store.countRuns()} runs · ${store.countOpenFindings()} open findings` +
          (file ? '' : ' · no config (byu init)'),
      )
    } finally {
      store.close()
    }
    return 0
  },
}

/** Run the CLI. Returns the exit code; never calls process.exit. */
export async function main(argv: readonly string[], opts: { cwd?: string; io?: Io } = {}): Promise<number> {
  const io: Io = opts.io ?? { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }
  const args = new Args(argv)
  const cmd = args.shift() ?? (argv.includes('--version') ? 'version' : 'help')
  if (cmd === 'version') {
    line(io, version())
    return 0
  }
  if (cmd === 'help' || argv.includes('--help') || argv.includes('-h')) {
    io.out(USAGE)
    return 0
  }
  const run = COMMANDS[cmd]
  if (!run) {
    io.err(`byu: unknown command ${JSON.stringify(cmd)}\n\n${USAGE}`)
    return 2
  }
  try {
    const rootOpt = args.opt('--root')
    const root = rootOpt ? path.resolve(opts.cwd ?? process.cwd(), rootOpt) : findRoot(opts.cwd ?? process.cwd())
    return await run({ args, root, io })
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`byu ${cmd}: ${e.message}\n\n${USAGE}`)
      return 2
    }
    if (e instanceof ConfigError) {
      io.err(`byu: config error: ${e.message}\n`)
      return 1
    }
    throw e
  }
}
