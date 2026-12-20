import { createHash } from 'node:crypto'

/** Where a mutant came from. */
export type MutantSource = 'gdscript' | 'list' | 'stryker' | 'muex'

/** One small deliberate bug in non-test code. Offsets are UTF-16 indices into the file. */
export interface Mutant {
  /** Stable: a hash of file, range and operator. */
  id: string
  /** Relative to the suite's cwd, forward slashes. */
  file: string
  start: number
  end: number
  line: number
  endLine: number
  operator: string
  description: string
  original: string
  replacement: string
  source: MutantSource
  /** True for the extreme mutants (a whole body replaced), which run first. */
  extreme: boolean
}

export function mutantId(file: string, start: number, end: number, operator: string): string {
  return 'm' + createHash('sha1').update(`${file}\0${start}\0${end}\0${operator}`).digest('hex').slice(0, 11)
}

export function lineOf(text: string, offset: number): number {
  let n = 1
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) n++
  return n
}

/** Offset of 1-based line and column. Returns -1 when out of range. */
export function offsetOf(text: string, line: number, column: number): number {
  let off = 0
  for (let l = 1; l < line; l++) {
    const nl = text.indexOf('\n', off)
    if (nl < 0) return -1
    off = nl + 1
  }
  const end = text.indexOf('\n', off)
  const lineLen = (end < 0 ? text.length : end) - off
  if (column < 1 || column - 1 > lineLen) return -1
  return off + column - 1
}

export type ApplyResult = { ok: true; text: string } | { ok: false; reason: string }

/** Apply a mutant to the file text it was made for. */
export function applyMutant(text: string, m: Pick<Mutant, 'start' | 'end' | 'original' | 'replacement'>): ApplyResult {
  if (m.start < 0 || m.end < m.start || m.end > text.length) return { ok: false, reason: 'range outside the file' }
  if (text.slice(m.start, m.end) !== m.original) return { ok: false, reason: 'the file no longer holds the original text' }
  return { ok: true, text: text.slice(0, m.start) + m.replacement + text.slice(m.end) }
}

export function makeMutant(file: string, text: string, start: number, end: number, operator: string, replacement: string, source: MutantSource, description?: string, extreme = false): Mutant {
  const original = text.slice(start, end)
  return {
    id: mutantId(file, start, end, operator),
    file,
    start,
    end,
    line: lineOf(text, start),
    endLine: lineOf(text, end),
    operator,
    description: description ?? `${JSON.stringify(original.length > 40 ? original.slice(0, 37) + '...' : original)} → ${JSON.stringify(replacement)}`,
    original,
    replacement,
    source,
    extreme,
  }
}
