import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import type { Args } from './args.js'

/** What every command handler gets (PLAN 15): its arguments with the command words taken off, the root, and the streams. */

export interface Io {
  out(s: string): void
  err(s: string): void
}

/** A bbyu command line run in-process: its exit code and what it printed. */
export type Invoke = (argv: string[]) => Promise<{ code: number; out: string; err: string }>

export interface Ctx {
  args: Args
  root: string
  io: Io
  stdin: () => Promise<string>
  version: string
  /** Runs another bbyu command line in-process, with no stdin (what `bbyu harness mcp` serves). */
  invoke: Invoke
  /** The raw streams `bbyu harness mcp` serves on; process stdin and stdout by default. */
  streams?: { stdin: Readable; stdout: Writable }
}

export type Handler = (ctx: Ctx) => Promise<number> | number

export const line = (io: Pick<Io, 'out'>, s: string) => io.out(s.endsWith('\n') ? s : s + '\n')

export function version(): string {
  const pj = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  return pj.version
}
