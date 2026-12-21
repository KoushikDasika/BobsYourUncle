import { existsSync } from 'node:fs'
import path from 'node:path'
import type { LintSourceConfig } from '../core/config.js'
import { LintSourceError, runCheckIn, runFormatIn, runLintIn, shellExec, type Exec } from '../ingest/lint.js'
import { AXIS_NAMES, unmeasuredAxis, type Axis } from './axes.js'

/**
 * L, lint (PLAN 4.1): the project's own linters and formatters on the test
 * files that differ between two trees. A diagnostic B has and A does not is a
 * loss. Required once a source is configured; with none, not measured and
 * outside the verdict.
 */

/** One diagnostic from a native source, whether a linter or a formatter. */
export interface LintItem {
  source: string
  rule: string
  file: string
  line: number
  message: string
}

/** One side of the comparison: a tree and the changed test files to check in it, relative to the tree. */
export interface LintSide {
  dir: string
  files: string[]
}

/** Every native diagnostic on `files` in `dir`. Throws LintSourceError when a source cannot run or its output does not parse. */
export function lintSnapshot(dir: string, sources: LintSourceConfig[], files: string[], exec: Exec): LintItem[] {
  const present = files.filter((f) => existsSync(path.join(dir, f)))
  if (!present.length) return []
  const out: LintItem[] = []
  for (const s of sources) {
    if (!s.run) throw new LintSourceError(`${s.tool}: no run command configured, so it cannot run in each tree`)
    if (s.kind === 'format') for (const d of runFormatIn(dir, s, present, exec)) out.push({ source: s.tool, rule: 'format', file: d.file, line: 1, message: d.message })
    else if (s.kind === 'check') for (const d of runCheckIn(dir, s, present, exec)) out.push({ source: s.tool, rule: 'check', file: '(the whole check)', line: 1, message: d.message })
    else for (const d of runLintIn(dir, s, present, exec)) out.push({ source: d.tool, rule: d.rule, file: d.file, line: d.start.line, message: d.message })
  }
  return out
}

/** Diagnostics in `b` beyond those in `a`, matched by file, source, rule and message; line numbers shift with any edit, so they are not compared. */
export function newItems(a: LintItem[], b: LintItem[]): LintItem[] {
  const key = (x: LintItem) => `${x.file}\0${x.source}\0${x.rule}\0${x.message}`
  const left = new Map<string, number>()
  for (const x of a) left.set(key(x), (left.get(key(x)) ?? 0) + 1)
  const out: LintItem[] = []
  for (const x of b) {
    const n = left.get(key(x)) ?? 0
    if (n > 0) left.set(key(x), n - 1)
    else out.push(x)
  }
  return out
}

export const formatItem = (x: LintItem) => `${x.file}:${x.line} ${x.source} ${x.rule}: ${x.message}`

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

/** The L axis from A's and B's trees. */
export function measureLintAxis(sources: LintSourceConfig[], a: LintSide, b: LintSide, exec: Exec = shellExec): Axis {
  if (!sources.length) return unmeasuredAxis('L', false, 'not measured: no lint_sources configured')
  const names = sources.map((s) => s.tool).join(', ')
  const files = [...new Set([...a.files, ...b.files])]
  if (!files.length) return lintResult(true, `${names}: no test file differs between the arms`, [])
  let found: LintItem[]
  try {
    found = newItems(lintSnapshot(a.dir, sources, a.files, exec), lintSnapshot(b.dir, sources, b.files, exec))
  } catch (e) {
    if (!(e instanceof LintSourceError)) throw e
    return unmeasuredAxis('L', true, `not measured: ${e.message}`, 'lint-error')
  }
  const summary = found.length ? `${plural(found.length, 'new diagnostic')} from ${names} on ${plural(files.length, 'changed test file')}` : `${names}: no new diagnostic on ${plural(files.length, 'changed test file')}`
  return lintResult(!found.length, summary, found)
}

function lintResult(ok: boolean, summary: string, found: LintItem[]): Axis {
  return { id: 'L', evaluate: () => ({ axis: 'L', name: AXIS_NAMES.L, required: true, measured: true, ok, summary, items: found.map(formatItem), data: { diagnostics: found } }) }
}
