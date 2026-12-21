/**
 * The gap record (PLAN 14.2): bbyu notes its own shortcomings where it meets
 * them. A note is queued here, where any layer can reach it, and the CLI
 * writes the queue to the store when the command ends (`src/store/gaps.ts`).
 *
 * A gap's fingerprint is `<kind>:<key>` and its detail holds nothing from the
 * project: no path, test name, branch, repository, host or user name, and no
 * error message. Keys and details are built only from bbyu's own vocabulary
 * (kinds, rule ids, languages, formats, axis ids, counts, bbyu's own stack
 * frames), so the same shortcoming in two repositories is one fingerprint.
 *
 * Noting a gap never throws and never prints.
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const GAP_KINDS = [
  'unsupported-runner',
  'unsupported-language',
  'parse-error',
  'ingest-loss',
  'axis-not-measured',
  'rule-false-positive',
  'rule-miss',
  'fix-not-idiomatic',
  'crash',
  'slow',
  'other',
] as const
export type GapKind = (typeof GAP_KINDS)[number]

export const GAP_STATES = ['open', 'reported', 'dismissed'] as const
export type GapState = (typeof GAP_STATES)[number]

export interface GapNote {
  kind: GapKind
  /** bbyu's own words only: see `safeKey`. */
  key: string
  /** The language or runner it concerns, when one. */
  stack: string | null
  /** Counts, versions, rule ids, node types, bbyu's frames: never project text. */
  detail: string
  /** Words kept locally and never part of the fingerprint or detail: the reporter's (`bbyu gap add`, a false-positive reason) or a name from the project's files (an unknown report element). */
  note?: string
}

/** A key part as bbyu writes it: lower-case words, digits and `@._+-`, at most 64 characters. Anything else becomes `-`. */
export function safeKey(part: string): string {
  return (
    part
      .replace(/[^A-Za-z0-9@._+-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'none'
  )
}

export const gapFingerprint = (kind: GapKind, key: string) => `${kind}:${key}`

const pending: GapNote[] = []

/** A gap: the key's parts are joined with `:` after `safeKey`. */
export function makeGap(kind: GapKind, keyParts: readonly string[], stack: string | null = null, detail = '', note?: string): GapNote {
  return { kind, key: keyParts.map(safeKey).join(':'), stack: stack === null ? null : safeKey(stack), detail, ...(note ? { note } : {}) }
}

/** Queue a gap for the end of the command. A command that meets the same gap twice records it once. Never throws. */
export function noteGap(kind: GapKind, keyParts: readonly string[], stack: string | null = null, detail = '', note?: string): void {
  try {
    const g = makeGap(kind, keyParts, stack, detail, note)
    const i = pending.findIndex((p) => p.kind === g.kind && p.key === g.key)
    if (i < 0) pending.push(g)
    else pending[i] = { ...g, ...(g.note || !pending[i]!.note ? {} : { note: pending[i]!.note }) }
  } catch {
    /* a gap must never fail the command that met it */
  }
}

/** The gaps queued so far, leaving the queue as it is. */
export function peekGaps(): GapNote[] {
  return pending.map((g) => ({ ...g }))
}

/** Take every queued gap, emptying the queue. */
export function takeGaps(): GapNote[] {
  return pending.splice(0)
}

/** bbyu's install directory: frames outside it are the project's or Node's and are left out of a crash. */
const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * bbyu's own frames of an error's stack, as `function@file:line` relative to
 * bbyu's install directory, at most `max` of them. No message, no project path.
 */
export function ownFrames(stack: string | undefined, max = 8, root = OWN_ROOT): string[] {
  const out: string[] = []
  for (const line of (stack ?? '').split('\n')) {
    const m = /^\s*at (?:(.+?) \()?(?:file:\/\/)?([^()]+?):(\d+):\d+\)?$/.exec(line)
    if (!m) continue
    const file = m[2]!
    if (!path.isAbsolute(file) || path.relative(root, file).startsWith('..') || file.includes(`${path.sep}node_modules${path.sep}`)) continue
    const fn = (m[1] ?? '<anonymous>').replace(/^async /, '').replace(/[^\w.$<>[\] -]/g, '')
    out.push(`${fn}@${path.relative(root, file).split(path.sep).join('/')}:${m[3]}`)
    if (out.length >= max) break
  }
  return out
}

/** A crash: keyed by the error's class and a hash of bbyu's frames; the detail is the frames. */
export function noteCrash(e: unknown, command: string): void {
  try {
    const name = e instanceof Error ? e.constructor.name || e.name : typeof e
    const frames = ownFrames(e instanceof Error ? e.stack : undefined)
    const hash = createHash('sha1').update(`${name}\n${frames.join('\n')}`).digest('hex').slice(0, 10)
    noteGap('crash', [name, hash], null, `command ${safeKey(command)}; ${frames.length ? frames.join(' < ') : 'no bbyu frames'}`)
  } catch {
    /* never fail the handler */
  }
}
