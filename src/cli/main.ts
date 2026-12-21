import path from 'node:path'
import { ConfigError } from '../core/config.js'
import { findRoot } from '../engine/project.js'
import { Store } from '../store/db.js'
import { Args, UsageError } from './args.js'
import { GapError } from './gaps.js'
import { ReportError } from './report.js'
import { noteCrash, takeGaps } from '../core/gaps.js'
import { recordGaps } from '../store/gaps.js'
import { ParseError } from '../ingest/index.js'
import { RunError } from '../runners/run.js'
import { ContainerError } from '../runners/container.js'
import { ProfileError } from '../runners/profile.js'
import { SamplesError } from './sample.js'
import { AbError } from '../engine/ab.js'
import { WorktreeError } from '../runners/worktree.js'
import { MutateError } from '../mutate/generate.js'
import { SelftestError } from '../selftest/score.js'
import { ClaimsError } from '../claims/store.js'
import { ReplayError } from '../engine/replay.js'
import { ProbeError } from '../probes/common.js'
import { LintError } from '../engine/lint.js'
import { LintSourceError } from '../ingest/lint.js'
import { FindingError } from '../engine/baseline.js'
import { DiffError } from '../engine/diff.js'
import { existsSync } from 'node:fs'
import { allHelp, commandsMarkdown, commandUsage, groupHelp, GROUPS, mainHelp, ownArgs, resolve, spelling, type Command, type Group } from './commands.js'
import { line, version, type Ctx, type Io, type Live } from './ctx.js'
import { withProgress } from '../core/progress.js'

export type { Ctx, Io } from './ctx.js'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

const REPORTED = [GapError, ReportError, ParseError, RunError, ProfileError, ContainerError, AbError, WorktreeError, MutateError, LintError, LintSourceError, FindingError, DiffError, ProbeError, ReplayError, ClaimsError, SelftestError, SamplesError]

interface Opts {
  cwd?: string
  io?: Io
  stdin?: () => Promise<string>
  streams?: Ctx['streams']
  /** Someone watches the command work: the CLI itself, not the MCP server's calls. `terminal`: on a terminal. */
  watched?: { terminal: boolean }
}

/** The process's own streams. A reader that went away (`| head`) ends the printing, not the command. */
function processIo(): Io {
  const to = (s: NodeJS.WriteStream) => {
    let open = true
    if (!s.listenerCount('error'))
      s.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code !== 'EPIPE') throw e
        open = false
      })
    return (text: string) => void (open && s.write(text))
  }
  return { out: to(process.stdout), err: to(process.stderr) }
}

const clock = () => new Date().toTimeString().slice(0, 8)

/**
 * The live view of a command: its lines on stderr, so stdout holds the report
 * alone. The tests' output joins them on a terminal or with `--verbose`: a
 * command may run the suite hundreds of times, and a log or an agent wants the
 * lines, not all of that.
 */
function liveView(io: Io, terminal: boolean, verbose: boolean): Live {
  let midLine = false
  const show = (write: (s: string) => void) => (s: string) => {
    if (!s) return
    write(s)
    midLine = !s.endsWith('\n')
  }
  const note = (text: string) => {
    io.err(`${midLine ? '\n' : ''}bbyu ${clock()} ${text}\n`)
    midLine = false
  }
  return { progress: { note, ...(terminal || verbose ? { output: show(io.err) } : {}) }, onStdout: { note, output: show(io.out) } }
}

const isGroup = (w: string | undefined): w is Group => GROUPS.some((g) => g.name === w)

/** `bbyu help [<group> | --all | --markdown]`. */
function help(argv: readonly string[], io: Io): number {
  const rest = argv.filter((a) => a !== 'help')
  const [what, ...extra] = rest
  if (what === undefined) io.out(mainHelp())
  else if (what === '--all' && !extra.length) io.out(allHelp())
  else if (what === '--markdown' && !extra.length) io.out(commandsMarkdown())
  else if (isGroup(what) && !extra.length) io.out(groupHelp(what))
  else {
    io.err(`bbyu help: no group ${JSON.stringify(rest.join(' '))}; the groups are ${GROUPS.map((g) => g.name).join(', ')}\n`)
    return 2
  }
  return 0
}

/** `--help` (or `-h`) anywhere before `--`: the help of what the words name. */
function helpFor(argv: readonly string[], io: Io): number {
  const r = resolve(argv.filter((a) => a !== '--help' && a !== '-h'))
  if (r.kind === 'command' && r.via === 'current' && r.typed.includes(' ')) io.out(commandUsage(r.command))
  else if (r.kind === 'command' && r.via === 'current') io.out(groupHelp(r.command.group))
  else if (r.kind === 'command') io.out(commandUsage(r.command))
  else if (r.kind === 'group') io.out(groupHelp(r.group))
  else io.out(mainHelp())
  return 0
}

/** The one line an old spelling prints on stderr; never with --json, for a shortcut, or for a command whose streams a harness reads. */
function oldNote(argv: readonly string[], typed: string, command: Command, io: Io): void {
  if (command.quiet || ownArgs(argv).includes('--json')) return
  io.err(`bbyu: \`bbyu ${typed}\` is now \`${spelling(command)}\` (the old spelling works until 1.0)\n`)
}

/** Run the CLI. Returns the exit code; never calls process.exit. */
export async function main(argv: readonly string[], opts: Opts = {}): Promise<number> {
  const io: Io = opts.io ?? processIo()
  const watched = opts.watched ?? (opts.io ? undefined : { terminal: !!process.stderr.isTTY })
  const own = ownArgs(argv)
  const first = own.find((a) => !a.startsWith('--'))
  if (first === 'version' || (first === undefined && own.includes('--version'))) {
    line(io, version())
    return 0
  }
  if (first === 'help') return help(own, io)
  if (own.includes('--help') || own.includes('-h')) return helpFor(argv, io)
  const r = resolve(argv)
  if (r.kind === 'none') {
    io.out(mainHelp())
    return 0
  }
  if (r.kind === 'unknown') {
    io.err(`bbyu: unknown command ${JSON.stringify(r.typed)}; did you mean \`${r.nearest}\`?\n\n${mainHelp()}`)
    return 2
  }
  if (r.kind === 'group') {
    if (r.argv.length) {
      io.err(`bbyu ${r.group}: name a command: ${GROUPS.find((g) => g.name === r.group)!.question}\n\n${groupHelp(r.group)}`)
      return 2
    }
    io.out(groupHelp(r.group))
    return 0
  }
  if (r.via === 'old') oldNote(argv, r.typed, r.command, io)
  return run(r.command, r.via === 'shortcut' ? `bbyu ${r.command.name}` : spelling(r.command), r.argv, io, { ...opts, ...(watched ? { watched } : {}) })
}

async function run(command: Command, spelled: string, argv: string[], io: Io, opts: Opts): Promise<number> {
  const args = new Args(argv)
  // Gaps queued outside a command (a library call) are not this command's.
  takeGaps()
  let root: string | null = null
  try {
    const rootOpt = args.opt('--root')
    root = rootOpt ? path.resolve(opts.cwd ?? process.cwd(), rootOpt) : findRoot(opts.cwd ?? process.cwd())
    const here = root
    // Not what follows `--`: that is another program's command line.
    const own = ownArgs(argv)
    const quiet = own.includes('--quiet') && args.flag('--quiet')
    const verbose = own.includes('--verbose') && args.flag('--verbose')
    const live = opts.watched && !quiet && !command.quiet ? liveView(io, opts.watched.terminal, verbose) : null
    const invoke: Ctx['invoke'] = async (a) => {
      let out = ''
      let err = ''
      const code = await main(a, { cwd: here, io: { out: (s) => (out += s), err: (s) => (err += s) }, stdin: async () => '' })
      return { code, out, err }
    }
    const ctx: Ctx = { args, root, io, stdin: opts.stdin ?? readStdin, version: version(), invoke, live, ...(opts.streams ? { streams: opts.streams } : {}) }
    return await withProgress(live?.progress ?? null, () => command.run(ctx))
  } catch (e) {
    return failed(e, command, spelled, io)
  } finally {
    flushGaps(root, command.setsUp)
  }
}

/** Write the gaps this command met to the store. Never fails the command, never prints. */
function flushGaps(root: string | null, create: boolean): void {
  const notes = takeGaps()
  // A directory bbyu was never set up in gets no .bbyu from a gap.
  if (!root || !notes.length || (!create && !existsSync(path.join(root, '.bbyu')))) return
  try {
    const store = new Store(root)
    try {
      recordGaps(store, notes, version())
    } finally {
      store.close()
    }
  } catch {
    /* a gap must never fail the command that met it */
  }
}

/** The exit for an error: usage 2, the user's to fix 1; anything else is a crash, recorded as a gap and thrown on. */
function failed(e: unknown, command: Command, spelled: string, io: Io): number {
  if (e instanceof UsageError) {
    io.err(`${spelled}: ${e.message}\n\n${commandUsage(command)}`)
    return 2
  }
  if (e instanceof Error && REPORTED.some((E) => e instanceof E)) {
    io.err(`${spelled}: ${e.message}\n`)
    return 1
  }
  if (e instanceof ConfigError) {
    io.err(`bbyu: config error: ${e.message}\n`)
    return 1
  }
  noteCrash(e, `${command.group} ${command.name}`)
  throw e
}
