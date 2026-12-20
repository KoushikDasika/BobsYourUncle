import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { normalizePath } from '../core/glob.js'
import type { Store } from '../store/db.js'
import { codeHash, saveSet } from '../mutate/generate.js'
import { makeMutant, mutantId, offsetOf, type Mutant, type MutantSource } from '../mutate/model.js'
import type { KillOutcome } from '../mutate/run.js'
import { ParseError } from './shard-times.js'

export type MutationFormat = 'stryker' | 'muex'
export const MUTATION_FORMATS: readonly MutationFormat[] = ['stryker', 'muex']

/** One imported mutant with the outcome the tool recorded. */
export interface ImportedMutant {
  mutant: Mutant
  /** null when the tool's result is not a kill outcome (ignored, pending). */
  outcome: KillOutcome | null
  /** Killing tests by file and name, when the tool names them. */
  killedBy: { file: string; name: string }[]
  /** Test files the tool ran for the mutant, when it says. */
  testFiles: string[]
  waived?: string
}

export interface ImportedSet {
  engine: MutationFormat
  mutants: ImportedMutant[]
}

// ---- Stryker: mutation-testing-report-schema ----

interface StrykerLocation {
  start: { line: number; column: number }
  end: { line: number; column: number }
}
interface StrykerMutant {
  id: string
  mutatorName: string
  replacement?: string
  description?: string
  location: StrykerLocation
  status: string
  killedBy?: string[]
}
interface StrykerReport {
  files: Record<string, { source: string; mutants: StrykerMutant[] }>
  testFiles?: Record<string, { tests: { id: string; name: string }[] }>
}

const STRYKER_OUTCOME: Record<string, KillOutcome | null> = {
  Killed: 'killed',
  Timeout: 'timeout',
  Survived: 'survived',
  NoCoverage: 'survived',
  CompileError: 'invalid',
  RuntimeError: 'invalid',
  Ignored: null,
  Pending: null,
}

/** Stryker's mutation-testing-report-schema JSON, with `killedBy` resolved through `testFiles`. */
export function parseStryker(text: string): ImportedSet {
  let doc: StrykerReport
  try {
    doc = JSON.parse(text)
  } catch (e) {
    throw new ParseError(`stryker: not JSON: ${(e as Error).message}`)
  }
  if (!doc || typeof doc.files !== 'object') throw new ParseError('stryker: no "files" object; is this a mutation-testing-report-schema report?')
  const tests = new Map<string, { file: string; name: string }>()
  for (const [file, tf] of Object.entries(doc.testFiles ?? {})) for (const t of tf.tests ?? []) tests.set(t.id, { file: normalizePath(file), name: t.name })
  const out: ImportedMutant[] = []
  for (const [rawFile, f] of Object.entries(doc.files)) {
    const file = normalizePath(rawFile)
    for (const m of f.mutants ?? []) {
      const start = offsetOf(f.source, m.location.start.line, m.location.start.column)
      const end = offsetOf(f.source, m.location.end.line, m.location.end.column)
      const replacement = m.replacement ?? ''
      const mutant =
        start >= 0 && end >= start
          ? makeMutant(file, f.source, start, end, m.mutatorName, replacement, 'stryker', m.description)
          : { ...makeMutant(file, '', 0, 0, m.mutatorName, replacement, 'stryker', m.description), start: -1, end: -1, line: m.location.start.line, endLine: m.location.end.line }
      out.push({
        mutant,
        outcome: STRYKER_OUTCOME[m.status] ?? null,
        killedBy: (m.killedBy ?? []).map((id) => tests.get(id) ?? { file: '', name: id }),
        testFiles: [],
      })
    }
  }
  return { engine: 'stryker', mutants: out }
}

// ---- Muex: `mix muex --format json --output <file>` ----

interface MuexMutation {
  status: string
  mutator?: string
  description?: string
  location?: { file?: string; line?: number }
  patch?: { before?: string; after?: string } | null
  error?: string | null
  test_files?: string[]
}

const MUEX_OUTCOME: Record<string, KillOutcome | null> = { killed: 'killed', timeout: 'timeout', survived: 'survived', no_coverage: 'survived', invalid: 'invalid', equivalent: null }

/**
 * The first ExUnit failure block Muex keeps in `error` for a killed mutant
 * (Muex 0.10.0 and later): `1) test name (Module)` then `test/file.exs:12`.
 */
export function exunitFailure(error: string): { file: string; name: string } | null {
  const m = /^\s*\d+\)\s+(.+?)\s+\(([\w.]+)\)\s*\n\s*(\S+?\.exs):\d+/m.exec(error)
  return m ? { file: normalizePath(m[3]), name: m[1] } : null
}

/**
 * Muex's JSON report. Muex names the test files it ran (`test_files`) and, for a
 * killed mutant, the first ExUnit failure in `error`; there is no killed-by field.
 * Mutant ranges are found by locating `patch.before` on `location.line` of the
 * file in `cwd`, so import on the tree Muex ran on.
 */
export function parseMuex(text: string, cwd: string): ImportedSet {
  let doc: { mutations?: MuexMutation[] }
  try {
    doc = JSON.parse(text)
  } catch (e) {
    throw new ParseError(`muex: not JSON: ${(e as Error).message}`)
  }
  if (!doc || !Array.isArray(doc.mutations)) throw new ParseError('muex: no "mutations" array; run mix muex --format json --output <file>')
  const sources = new Map<string, string>()
  const source = (f: string) => {
    if (!sources.has(f)) sources.set(f, existsSync(path.join(cwd, f)) ? readFileSync(path.join(cwd, f), 'utf8') : '')
    return sources.get(f)!
  }
  const out: ImportedMutant[] = doc.mutations.map((x, i) => {
    const file = normalizePath(x.location?.file ?? '')
    const line = x.location?.line ?? 0
    const before = x.patch?.before ?? ''
    const after = x.patch?.after ?? ''
    const op = `${x.mutator ?? 'muex'}:${before}->${after}`
    const src = source(file)
    const lineStart = line > 0 ? offsetOf(src, line, 1) : -1
    const lineEnd = lineStart < 0 ? -1 : src.indexOf('\n', lineStart) < 0 ? src.length : src.indexOf('\n', lineStart)
    const at = lineStart >= 0 && before ? src.slice(lineStart, lineEnd).indexOf(before) : -1
    const mutant: Mutant =
      at >= 0
        ? makeMutant(file, src, lineStart + at, lineStart + at + before.length, op, after, 'muex', x.description)
        : { id: mutantId(file, -1 - i, line, op), file, start: -1, end: -1, line, endLine: line, operator: op, description: x.description ?? op, original: before, replacement: after, source: 'muex' as MutantSource, extreme: false }
    const killer = x.error ? exunitFailure(x.error) : null
    return {
      mutant,
      outcome: MUEX_OUTCOME[x.status] ?? null,
      killedBy: killer ? [killer] : [],
      testFiles: (x.test_files ?? []).map(normalizePath),
      ...(x.status === 'equivalent' ? { waived: 'equivalent (muex)' } : {}),
    }
  })
  return { engine: 'muex', mutants: out }
}

/** The kill context for an imported report. */
export function importContext(engine: MutationFormat, reportText: string): string {
  return `import:${engine}:${createHash('sha1').update(reportText).digest('hex').slice(0, 12)}`
}

/**
 * Store an imported set: a mutant set keyed by the hash of the referenced files
 * in `cwd`, and its kills under an `import:` context, with killing tests linked.
 */
export function storeImported(store: Store, suite: string, cwd: string, set: ImportedSet, reportText: string): { setId: number; context: string; mutants: number; kills: number; linked: number } {
  const files = [...new Set(set.mutants.map((m) => m.mutant.file))].filter((f) => existsSync(path.join(cwd, f)))
  const treeHash = codeHash(cwd, files)
  const unique = new Map(set.mutants.map((m) => [m.mutant.id, m]))
  const setId = saveSet(store, suite, treeHash, 0, unique.size, set.engine, [...unique.values()].map((m) => m.mutant))
  const context = importContext(set.engine, reportText)
  let kills = 0
  let linked = 0
  store.tx(() => {
    const idOf = store.db.prepare('SELECT id FROM mutants WHERE set_id=? AND key=?')
    const ins = store.db.prepare('INSERT INTO kills(mutant_id, test_id, context, killed, outcome, detail, at) VALUES(?,?,?,?,?,?,?)')
    const waive = store.db.prepare('UPDATE mutants SET waived_reason=? WHERE id=?')
    const invalid = store.db.prepare('UPDATE mutants SET invalid_reason=? WHERE id=?')
    for (const m of unique.values()) {
      const row = idOf.get(setId, m.mutant.id) as { id: number }
      if (m.waived) waive.run(m.waived, row.id)
      if (m.outcome === 'invalid') invalid.run(`${set.engine}: invalid`, row.id)
      if (!m.outcome) continue
      const killed = m.outcome === 'killed' || m.outcome === 'timeout' ? 1 : 0
      kills += killed
      const detail = m.testFiles.length ? `ran ${m.testFiles.join(', ')}` : null
      if (m.killedBy.length) {
        for (const k of m.killedBy) {
          const testId = k.file ? store.upsertTest({ suite, file: k.file, case: k.name, project: '' }) : null
          if (testId !== null) linked++
          ins.run(row.id, testId, context, killed, m.outcome, detail, Date.now())
        }
      } else ins.run(row.id, null, context, killed, m.outcome, detail, Date.now())
    }
  })
  return { setId, context, mutants: unique.size, kills, linked }
}
