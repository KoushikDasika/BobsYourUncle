import { ownFile } from '../core/own.js'
import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import type { Args } from './args.js'
import type { Progress } from '../core/progress.js'

/** What every command handler gets (PLAN 15): its arguments with the command words taken off, the root, and the streams. */

export interface Io {
  out(s: string): void
  err(s: string): void
}

/** A bbyu command line run in-process: its exit code and what it printed. */
export type Invoke = (argv: string[]) => Promise<{ code: number; out: string; err: string }>

/** Who watches: the stream progress lines go to, and whether the tests' output is wanted beside them. */
export interface Live {
  progress: Progress
  /** Shows the tests' output on stdout, for the command whose point it is. */
  onStdout: Progress
}

export interface Ctx {
  args: Args
  root: string
  io: Io
  stdin: () => Promise<string>
  version: string
  /** Runs another bbyu command line in-process, with no stdin (what `bbyu harness mcp` serves). */
  invoke: Invoke
  /** What to show while the command works; null when nobody watches (the MCP server, a hook, `--quiet`). */
  live: Live | null
  /** The raw streams `bbyu harness mcp` serves on; process stdin and stdout by default. */
  streams?: { stdin: Readable; stdout: Writable }
}

export type Handler = (ctx: Ctx) => Promise<number> | number

export const line = (io: Pick<Io, 'out'>, s: string) => io.out(s.endsWith('\n') ? s : s + '\n')

export function version(): string {
  const pj = JSON.parse(readFileSync(ownFile('package.json'), 'utf8')) as { version: string }
  return pj.version
}
