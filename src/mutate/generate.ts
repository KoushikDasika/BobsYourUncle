import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { SuiteConfig } from '../core/config.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { prng, shuffled } from '../core/stats.js'
import type { Store } from '../store/db.js'
import { gdscriptMutants, gdscriptParses, isMutable } from './gdscript.js'
import { makeMutant, offsetOf, type Mutant, type MutantSource } from './model.js'

export class MutateError extends Error {
  override name = 'MutateError'
}

/** Files under `cwd` that git tracks or would track, relative to `cwd`. Falls back to nothing outside git. */
export function listFiles(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', '.'], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
    return out
      .split('\0')
      .filter(Boolean)
      .map(normalizePath)
      .filter((f) => existsSync(path.join(cwd, f)))
      .sort()
  } catch {
    return []
  }
}

/** The suite's non-test code files, relative to its cwd. */
export function codeFiles(cwd: string, suite: SuiteConfig): string[] {
  if (!suite.code.length) return []
  return listFiles(cwd).filter((f) => matchAny(suite.code, f) && !matchAny(suite.tests, f) && isMutable(f))
}

/** Hash of the code files' paths and contents: the key of a frozen mutant set. */
export function codeHash(cwd: string, files: string[]): string {
  const h = createHash('sha1')
  for (const f of [...files].sort()) h.update(f).update('\0').update(readFileSync(path.join(cwd, f))).update('\0')
  return h.digest('hex')
}

interface ListEntry {
  file: string
  start: { line: number; column: number }
  end: { line: number; column: number }
  replacement: string
  operator?: string
  description?: string
}

/**
 * An explicit mutant list (`mutants.json`): an array of `{file, start: {line, column},
 * end: {line, column}, replacement}`, 1-based like Stryker. A range outside the file
 * is kept and reported invalid at run time.
 */
export function listMutants(cwd: string, listFile: string): Mutant[] {
  const p = path.resolve(cwd, listFile)
  let entries: ListEntry[]
  try {
    entries = JSON.parse(readFileSync(p, 'utf8'))
  } catch (e) {
    throw new MutateError(`${listFile}: ${(e as Error).message}`)
  }
  if (!Array.isArray(entries)) throw new MutateError(`${listFile}: expected a JSON array`)
  return entries.map((e, i) => {
    if (!e || typeof e.file !== 'string' || typeof e.replacement !== 'string' || !e.start || !e.end) throw new MutateError(`${listFile}[${i}]: needs file, start, end and replacement`)
    const file = normalizePath(e.file)
    const text = existsSync(path.join(cwd, file)) ? readFileSync(path.join(cwd, file), 'utf8') : ''
    const start = offsetOf(text, e.start.line, e.start.column)
    const end = offsetOf(text, e.end.line, e.end.column)
    const op = e.operator ?? `list:${e.replacement}`
    if (start < 0 || end < start) {
      return { ...makeMutant(file, '', 0, 0, op, e.replacement, 'list', e.description), start: -1, end: -1, line: e.start.line, endLine: e.end.line, original: '' }
    }
    return makeMutant(file, text, start, end, op, e.replacement, 'list', e.description)
  })
}

/** Languages bbyu can parse, to drop a mutant that breaks the file. Others are assumed valid. */
export async function stillParses(file: string, text: string): Promise<boolean> {
  if (file.endsWith('.gd')) return gdscriptParses(text)
  if (file.endsWith('.json')) {
    try {
      JSON.parse(text)
      return true
    } catch {
      return false
    }
  }
  return true
}

/**
 * Stratified, seeded sample: each file's mutants are ordered extreme first, then
 * shuffled; files are visited round-robin, in an order shuffled with the same
 * seed, until the cap is reached. Path order would hand a sample smaller than
 * the file count to the files that sort first (the Overdrive pilot's 16 of 200
 * all came from `arcade.gd` to `boss_*.gd`, none from `ride.gd`).
 */
export function sampleMutants(candidates: Mutant[], cap: number, seed: number): Mutant[] {
  const rand = prng(seed)
  const byFile = new Map<string, Mutant[]>()
  for (const m of [...candidates].sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start || a.operator.localeCompare(b.operator))) {
    byFile.set(m.file, [...(byFile.get(m.file) ?? []), m])
  }
  const queues = shuffled([...byFile.keys()].sort(), rand).map((f) => {
    const ms = byFile.get(f)!
    return [...shuffled(ms.filter((m) => m.extreme), rand), ...shuffled(ms.filter((m) => !m.extreme), rand)]
  })
  const out: Mutant[] = []
  for (let round = 0; out.length < cap && queues.some((q) => q.length > round); round++) {
    for (const q of queues) if (round < q.length && out.length < cap) out.push(q[round])
  }
  return out
}

export interface MutantSet {
  id: number
  suite: string
  treeHash: string
  seed: number
  cap: number
  mutants: Mutant[]
  /** True when an existing frozen set was reused. */
  reused: boolean
}

/** Generate candidates for the suite: explicit list first (all kept), then GDScript mutants, sampled to the cap. */
export async function generateCandidates(cwd: string, suite: SuiteConfig, files: string[], cap: number, seed: number): Promise<Mutant[]> {
  const explicit = suite.mutants ? listMutants(cwd, suite.mutants) : []
  const generated: Mutant[] = []
  for (const f of files.filter((x) => x.endsWith('.gd'))) generated.push(...(await gdscriptMutants(f, readFileSync(path.join(cwd, f), 'utf8'))))
  return [...explicit, ...sampleMutants(generated, Math.max(0, cap - explicit.length), seed)]
}

/** Build the frozen set for this code tree, or return the existing one for the same hash, seed and cap. */
export async function freezeSet(store: Store, suiteName: string, cwd: string, suite: SuiteConfig, opts: { cap: number; seed: number; since?: string[] }): Promise<MutantSet> {
  let files = codeFiles(cwd, suite)
  if (opts.since) files = files.filter((f) => opts.since!.includes(f))
  const listText = suite.mutants && existsSync(path.resolve(cwd, suite.mutants)) ? readFileSync(path.resolve(cwd, suite.mutants), 'utf8') : ''
  const treeHash = createHash('sha1').update(codeHash(cwd, files)).update('\0list\0').update(listText).digest('hex')
  const engine = 'bbyu'
  const existing = store.db.prepare('SELECT id FROM mutant_sets WHERE suite=? AND tree_hash=? AND seed=? AND engine=? AND cap=?').get(suiteName, treeHash, opts.seed, engine, opts.cap) as { id: number } | undefined
  if (existing) return { id: Number(existing.id), suite: suiteName, treeHash, seed: opts.seed, cap: opts.cap, mutants: loadMutants(store, Number(existing.id)), reused: true }
  const mutants = await generateCandidates(cwd, suite, files, opts.cap, opts.seed)
  const id = saveSet(store, suiteName, treeHash, opts.seed, opts.cap, engine, mutants)
  return { id, suite: suiteName, treeHash, seed: opts.seed, cap: opts.cap, mutants, reused: false }
}

export function saveSet(store: Store, suite: string, treeHash: string, seed: number, cap: number, engine: string, mutants: Mutant[]): number {
  return store.tx(() => {
    store.db.prepare('DELETE FROM mutant_sets WHERE suite=? AND tree_hash=? AND seed=? AND engine=?').run(suite, treeHash, seed, engine)
    const id = Number(
      store.db.prepare('INSERT INTO mutant_sets(suite, tree_hash, seed, cap, engine, created_at) VALUES(?,?,?,?,?,?)').run(suite, treeHash, seed, cap, engine, Date.now()).lastInsertRowid,
    )
    const st = store.db.prepare(
      'INSERT OR IGNORE INTO mutants(set_id, key, file, line, end_line, operator, description, original, replacement, start_offset, end_offset, source, extreme) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    for (const m of mutants) st.run(id, m.id, m.file, m.line, m.endLine, m.operator, m.description, m.original, m.replacement, m.start, m.end, m.source, Number(m.extreme))
    return id
  })
}

export function loadMutants(store: Store, setId: number, opts: { includeInvalid?: boolean } = {}): Mutant[] {
  const rows = store.db
    .prepare(`SELECT * FROM mutants WHERE set_id=? ${opts.includeInvalid ? '' : 'AND invalid_reason IS NULL'} ORDER BY id`)
    .all(setId) as Record<string, unknown>[]
  return rows.map((r) => ({
    id: String(r.key),
    file: String(r.file),
    start: Number(r.start_offset),
    end: Number(r.end_offset),
    line: Number(r.line),
    endLine: Number(r.end_line),
    operator: String(r.operator),
    description: String(r.description ?? ''),
    original: String(r.original ?? ''),
    replacement: String(r.replacement ?? ''),
    source: (r.source ?? 'list') as MutantSource,
    extreme: Number(r.extreme) === 1,
  }))
}

export function markInvalid(store: Store, setId: number, key: string, reason: string) {
  store.db.prepare('UPDATE mutants SET invalid_reason=? WHERE set_id=? AND key=?').run(reason, setId, key)
}
