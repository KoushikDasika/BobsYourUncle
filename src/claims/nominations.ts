/**
 * Nominations (PLAN 6.4): what a model said about an input, kept with the model,
 * the prompt version and the input's hash. The same input is never judged
 * twice. A yes is stored as a hidden `inferential` finding at low severity; only
 * an experiment (a conviction) turns it into a `measured` one that a gate sees.
 */
import { createHash } from 'node:crypto'
import { findingId } from '../core/findings.js'
import type { Severity } from '../rules/types.js'
import type { Store } from '../store/db.js'

export type NominationStatus = 'nominated' | 'confirmed' | 'dropped' | 'rejected'

export interface Nomination {
  id: number
  rule: string
  suite: string
  subject: string
  inputHash: string
  model: string
  promptVersion: string
  answer: boolean
  critique: string | null
  data: Record<string, unknown>
  status: NominationStatus
  convictionId: number | null
}

export const inputHash = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24)

interface Row {
  id: number
  rule: string
  suite: string
  subject: string
  input_hash: string
  model: string
  prompt_version: string
  answer: number
  critique: string | null
  data: string
  status: NominationStatus
  conviction_id: number | null
}

const fromRow = (r: Row): Nomination => ({
  id: Number(r.id),
  rule: r.rule,
  suite: r.suite,
  subject: r.subject,
  inputHash: r.input_hash,
  model: r.model,
  promptVersion: r.prompt_version,
  answer: !!r.answer,
  critique: r.critique,
  data: JSON.parse(r.data) as Record<string, unknown>,
  status: r.status,
  convictionId: r.conviction_id === null ? null : Number(r.conviction_id),
})

export function nominationByHash(store: Store, hash: string): Nomination | null {
  const r = store.db.prepare('SELECT * FROM nominations WHERE input_hash=?').get(hash) as Row | undefined
  return r ? fromRow(r) : null
}

export function nominationById(store: Store, id: number): Nomination | null {
  const r = store.db.prepare('SELECT * FROM nominations WHERE id=?').get(id) as Row | undefined
  return r ? fromRow(r) : null
}

export function nominations(store: Store, filter: { suite?: string; rule?: string; status?: NominationStatus } = {}): Nomination[] {
  const where: string[] = []
  const args: string[] = []
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) continue
    where.push(`${k}=?`)
    args.push(v)
  }
  const rows = store.db.prepare(`SELECT * FROM nominations ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`).all(...args) as unknown as Row[]
  return rows.map(fromRow)
}

export interface NominationInput {
  rule: string
  suite: string
  subject: string
  inputHash: string
  model: string
  promptVersion: string
  answer: boolean
  critique: string | null
  data: Record<string, unknown>
  /** For the hidden finding a yes stores: the test file relative to the project root, and what it says. */
  file: string
  message: string
  fix: string
}

export const findingIdOf = (n: Pick<Nomination, 'rule' | 'suite' | 'subject'>) => findingId(n.rule, `${n.suite}:${n.subject}`)

/** Store a judgement once per input hash. A second call with the same hash changes nothing and returns the first. */
export function recordNomination(store: Store, n: NominationInput, now = Date.now()): { nomination: Nomination; created: boolean } {
  const known = nominationByHash(store, n.inputHash)
  if (known) return { nomination: known, created: false }
  store.tx(() => {
    store.db
      .prepare('INSERT INTO nominations (rule, suite, subject, input_hash, model, prompt_version, answer, critique, data, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(n.rule, n.suite, n.subject, n.inputHash, n.model, n.promptVersion, n.answer ? 1 : 0, n.critique, JSON.stringify(n.data), n.answer ? 'nominated' : 'rejected', now)
    if (!n.answer) return
    store.db
      .prepare(
        `INSERT INTO findings (id, rule, kind, subject, file, line, value, severity, message, fix, status, confirmed, first_seen, last_seen)
         VALUES (?, ?, 'inferential', ?, ?, 1, 1, 'low', ?, ?, 'open', 0, ?, ?)
         ON CONFLICT (id) DO UPDATE SET kind = 'inferential', confirmed = 0, severity = 'low', message = excluded.message, fix = excluded.fix, status = 'open', last_seen = excluded.last_seen`,
      )
      .run(findingIdOf(n), n.rule, `${n.suite}:${n.subject}`, n.file, `nominated: ${n.message}`, n.fix, now, now)
  })
  return { nomination: nominationByHash(store, n.inputHash)!, created: true }
}

export type Verdict = 'confirmed' | 'dropped' | 'unmeasured'

/**
 * Keep an experiment's outcome. Confirmed: the finding becomes `measured` and
 * names the conviction. Dropped: the finding is closed. Unmeasured: the
 * nomination stays hidden, with the reason kept in the conviction record.
 */
export function convict(store: Store, n: Nomination, verdict: Verdict, record: Record<string, unknown>, finding?: { message: string; fix: string; severity: Severity }, now = Date.now()): number {
  return store.tx(() => {
    const id = Number(store.db.prepare('INSERT INTO convictions (nomination_id, rule, verdict, record, at) VALUES (?,?,?,?,?)').run(n.id, n.rule, verdict, JSON.stringify(record), now).lastInsertRowid)
    if (verdict === 'unmeasured') return id
    store.db.prepare('UPDATE nominations SET status=?, conviction_id=? WHERE id=?').run(verdict, id, n.id)
    if (verdict === 'confirmed' && finding) {
      store.db
        .prepare("UPDATE findings SET kind='measured', confirmed=1, severity=?, message=?, fix=?, status='open', last_seen=? WHERE id=?")
        .run(finding.severity, `${finding.message} (conviction #${id})`, finding.fix, now, findingIdOf(n))
    } else store.db.prepare("UPDATE findings SET status='dropped', last_seen=? WHERE id=?").run(now, findingIdOf(n))
    return id
  })
}
