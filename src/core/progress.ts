import { closeSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

/**
 * What a command shows while it works (docs/COMMANDS.md, "While it runs").
 * The CLI sets it per command; a library call, the MCP server and the hooks
 * have none, so nothing here prints for them.
 */
export interface Progress {
  /** One line about what happens now. */
  note(text: string): void
  /** The tests' own output, as it comes; absent when it is not wanted. */
  output?: (chunk: string) => void
}

let current: Progress | null = null
let running = 0

/** Run `fn` with `p` as the progress every step below it reports to. */
export async function withProgress<T>(p: Progress | null, fn: () => Promise<T> | T): Promise<T> {
  const before = current
  current = p
  try {
    return await fn()
  } finally {
    current = before
  }
}

/** Say what happens now, when someone listens. */
export const note = (text: string): void => current?.note(text)

/** How long, for a person: `0.4 s`, `48 s`, `1 min 31 s`, `12 min`, `1 h 40 min`. */
export function span(seconds: number): string {
  if (seconds < 9.95) return `${seconds.toFixed(1)} s`
  if (seconds < 90) return `${Math.round(seconds)} s`
  // Under ten minutes the seconds still matter.
  if (seconds < 600) return `${Math.floor(Math.round(seconds) / 60)} min${Math.round(seconds) % 60 ? ` ${Math.round(seconds) % 60} s` : ''}`
  const min = Math.round(seconds / 60)
  return min < 90 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`
}

/** `; about 12 min left`, from the steps done so far; empty when there is nothing to go by or nothing left. Counts the steps it is given only: what comes after them (the kills of an experiment) is not in it. */
export function timeLeft(doneSeconds: readonly number[], left: number): string {
  if (!doneSeconds.length || left < 1) return ''
  return `; about ${span((doneSeconds.reduce((a, b) => a + b, 0) / doneSeconds.length) * left)} left`
}

const FOLLOW_MS = 100

/**
 * Pass on what is written to `file` until the returned function is called,
 * which passes on the rest. The run writes to a file and bbyu reads that file:
 * a pipe would stay open for as long as any server the run left behind.
 * Runs side by side are not followed: their lines would mix.
 */
export function followOutput(file: string): () => void {
  const sink = current?.output
  if (!sink || running > 0) return () => {}
  running++
  const decoder = new StringDecoder('utf8')
  const buf = Buffer.alloc(64 * 1024)
  let fd: number | null = null
  let at = 0
  const read = () => {
    try {
      fd ??= openSync(file, 'r')
    } catch {
      return // not written yet
    }
    for (let n = readSync(fd, buf, 0, buf.length, at); n > 0; n = readSync(fd, buf, 0, buf.length, at)) {
      at += n
      sink(decoder.write(buf.subarray(0, n)))
    }
  }
  const timer = setInterval(read, FOLLOW_MS)
  return () => {
    clearInterval(timer)
    read()
    const rest = decoder.end()
    if (rest) sink(rest)
    if (fd !== null) closeSync(fd)
    running--
  }
}
