/**
 * Claims (PLAN 6.3, 6.4): one normalised line per test, "given …; when …; then …",
 * written by the host agent and cached by the test's source hash. bbyu finds
 * each test's source and stores what the agent wrote; it asks no model itself.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { median } from '../core/stats.js'
import { freeFile, parseSource } from '../lang/source.js'
import { fileView } from '../rules/testview.js'
import type { Store } from '../store/db.js'

export class ClaimsError extends Error {
  override name = 'ClaimsError'
}

/** Bumped whenever the claim format or the questions in the skill change. */
export const CLAIM_PROMPT_VERSION = 'claim-1'

/** What the agent is asked for each pending test (also in the skill text). */
export const CLAIM_FORMAT = {
  given: 'the state the test sets up, in domain words',
  when: 'the one action it takes',
  observable: 'what it checks, as the behaviour a user or caller would see',
  files: 'the code files (relative to the suite cwd) whose behaviour it pins down',
}

export interface StoredTest {
  id: number
  suite: string
  /** Relative to the suite's cwd. */
  file: string
  name: string
  project: string
}

export const testKey = (t: Pick<StoredTest, 'file' | 'name' | 'project'>) => `${t.file} › ${t.name}${t.project ? ` [${t.project}]` : ''}`

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)

/**
 * A test's own source: the case node for the languages bbyu parses, else the
 * first line that names the case. Null when the file or the case is gone.
 */
export async function testSource(root: string, config: BbyuConfig, t: StoredTest): Promise<{ source: string; hash: string } | null> {
  const sc = config.suites[t.suite]
  if (!sc) return null
  const full = path.join(root, sc.cwd, t.file)
  if (!existsSync(full)) return null
  const text = readFileSync(full, 'utf8')
  const parsed = await parseSource(full, text)
  const title = t.name.split(' › ').pop()!
  let source: string | null = null
  if (parsed) {
    const c = fileView(parsed).cases.find((x) => x.name === t.name || x.title === title || x.name === `test ${t.name}`)
    source = c ? c.node.text : null
    freeFile(parsed)
  } else {
    source = text.split('\n').find((l) => l.split(/\s+/).includes(title)) ?? null
  }
  return source === null ? null : { source, hash: sha(source) }
}

export function storedTests(store: Store, suite: string): StoredTest[] {
  return (store.db.prepare('SELECT id, suite, file, name, project FROM tests WHERE suite=? ORDER BY file, name').all(suite) as unknown as StoredTest[]).map((t) => ({ ...t, id: Number(t.id) }))
}

export interface PendingTest {
  test: string
  test_id: number
  suite: string
  file: string
  name: string
  source_hash: string
  source: string
}

/** Tests the store knows with no claim for their current source. */
export async function pendingClaims(root: string, store: Store, config: BbyuConfig, suite: string, limit = Infinity): Promise<PendingTest[]> {
  const have = new Set((store.db.prepare('SELECT test_id, source_hash FROM claims').all() as { test_id: number; source_hash: string }[]).map((r) => `${r.test_id}:${r.source_hash}`))
  const out: PendingTest[] = []
  for (const t of storedTests(store, suite)) {
    if (out.length >= limit) break
    const src = await testSource(root, config, t)
    if (!src || have.has(`${t.id}:${src.hash}`)) continue
    out.push({ test: testKey(t), test_id: t.id, suite, file: t.file, name: t.name, source_hash: src.hash, source: src.source })
  }
  return out
}

export interface ClaimInput {
  test: string | number
  source_hash: string
  given: string
  when: string
  observable: string
  files?: string[]
  model: string
  prompt_version?: string
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/[.;]+$/, '')

/** The one stored line: `given …; when …; then …`. */
export const normaliseClaim = (c: Pick<ClaimInput, 'given' | 'when' | 'observable'>) => `given ${clean(c.given)}; when ${clean(c.when)}; then ${clean(c.observable)}`

function findTest(store: Store, suite: string, ref: string | number): StoredTest | null {
  const tests = storedTests(store, suite)
  return tests.find((t) => (typeof ref === 'number' ? t.id === ref : testKey(t) === ref)) ?? null
}

/** Store claims the agent wrote. Each must name a current source hash: a claim on old source is refused. */
export async function setClaims(root: string, store: Store, config: BbyuConfig, suite: string, input: unknown, now = Date.now()): Promise<{ stored: number; refused: { test: string; reason: string }[] }> {
  if (!Array.isArray(input)) throw new ClaimsError('claims set expects a JSON array of claims')
  const refused: { test: string; reason: string }[] = []
  const rows: { t: StoredTest; c: ClaimInput; text: string; files: string[] }[] = []
  for (const [i, raw] of input.entries()) {
    const c = raw as ClaimInput
    const label = String(c?.test ?? `#${i}`)
    const missing = ['given', 'when', 'observable', 'model', 'source_hash'].filter((k) => typeof (c as unknown as Record<string, unknown>)?.[k] !== 'string' || !(c as unknown as Record<string, string>)[k].trim())
    if (missing.length) {
      refused.push({ test: label, reason: `needs ${missing.join(', ')}` })
      continue
    }
    const t = findTest(store, suite, c.test)
    if (!t) {
      refused.push({ test: label, reason: `no test ${label} in suite ${suite}` })
      continue
    }
    const src = await testSource(root, config, t)
    if (!src) {
      refused.push({ test: label, reason: 'its source is no longer found' })
      continue
    }
    if (src.hash !== c.source_hash) {
      refused.push({ test: label, reason: `the source changed (now ${src.hash}); read it again with claims pending` })
      continue
    }
    const files = Array.isArray(c.files) ? c.files.filter((f): f is string => typeof f === 'string' && !!f).map((f) => f.replace(/^\.\//, '')) : []
    rows.push({ t, c, text: normaliseClaim(c), files })
  }
  const prompt = (c: ClaimInput) => c.prompt_version ?? CLAIM_PROMPT_VERSION
  const upsert = store.db.prepare(`
    INSERT INTO claims (test_id, source_hash, text, model, prompt_version, input_hash, files, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (test_id, source_hash) DO UPDATE SET
      embedding = CASE WHEN claims.text = excluded.text THEN claims.embedding ELSE NULL END,
      embedding_model = CASE WHEN claims.text = excluded.text THEN claims.embedding_model ELSE NULL END,
      text = excluded.text, model = excluded.model, prompt_version = excluded.prompt_version,
      input_hash = excluded.input_hash, files = excluded.files, created_at = excluded.created_at`)
  store.tx(() => {
    for (const r of rows) upsert.run(r.t.id, r.c.source_hash, r.text, r.c.model, prompt(r.c), sha(`${prompt(r.c)}\0${r.c.source_hash}`), JSON.stringify(r.files), now)
  })
  return { stored: rows.length, refused }
}

export interface Claim {
  claimId: number
  test: StoredTest
  key: string
  text: string
  files: string[]
  embedding: Float32Array | null
  embeddingModel: string | null
}

/** Claims whose source hash is still the test's current one. */
export async function currentClaims(root: string, store: Store, config: BbyuConfig, suite: string): Promise<Claim[]> {
  const rows = store.db
    .prepare(
      `SELECT c.id, c.test_id, c.source_hash, c.text, c.files, c.embedding, c.embedding_model, t.file, t.name, t.project
       FROM claims c JOIN tests t ON t.id = c.test_id WHERE t.suite = ? ORDER BY c.test_id, c.id`,
    )
    .all(suite) as {
    id: number
    test_id: number
    source_hash: string
    text: string
    files: string
    embedding: Uint8Array | null
    embedding_model: string | null
    file: string
    name: string
    project: string
  }[]
  const out: Claim[] = []
  for (const r of rows) {
    const test: StoredTest = { id: Number(r.test_id), suite, file: r.file, name: r.name, project: r.project }
    const src = await testSource(root, config, test)
    if (!src || src.hash !== r.source_hash) continue
    const embedding = r.embedding ? new Float32Array(r.embedding.buffer.slice(r.embedding.byteOffset, r.embedding.byteOffset + r.embedding.byteLength)) : null
    out.push({ claimId: Number(r.id), test, key: testKey(test), text: r.text, files: JSON.parse(r.files) as string[], embedding, embeddingModel: r.embedding_model })
  }
  return out
}

/** A test's median seconds over the results the store holds. */
export function medianSeconds(store: Store, testId: number): number {
  const xs = (store.db.prepare("SELECT r.seconds FROM results r JOIN runs u ON u.id = r.run_id WHERE r.test_id=? AND u.purpose IN ('suite','baseline','experiment') ORDER BY r.seconds").all(testId) as { seconds: number }[]).map((r) => r.seconds)
  return xs.length ? median(xs) : 0
}
