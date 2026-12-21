import { createHash } from 'node:crypto'
import type { Diagnostic, Severity } from '../rules/types.js'

/**
 * A finding is a diagnostic with a lifecycle: a stable id, a baseline, acks.
 * One finding per rule and file; its value is how many diagnostics (or, for a
 * counting rule, how much) that file has, so an ack holds until it gets worse.
 */
export interface Finding {
  id: string
  rule: string
  /** `static` from the lint rules; `measured` from a runtime probe or a conviction; `inferential` a nomination no experiment confirmed (PLAN 6.0). */
  kind: 'static' | 'measured' | 'inferential'
  subject: string
  file: string
  line: number
  /** Higher is worse. */
  value: number
  severity: Severity
  message: string
  fix: string
}

export const findingId = (rule: string, subject: string) => 'bbyu-' + createHash('sha1').update(rule + '\0' + subject).digest('hex').slice(0, 5)

const SEV: Record<Severity, number> = { high: 0, medium: 1, low: 2 }

/** Group diagnostics into findings, one per rule and file, sorted by severity then id. */
export function toFindings(diagnostics: Diagnostic[]): Finding[] {
  const groups = new Map<string, Diagnostic[]>()
  for (const d of diagnostics) {
    const key = `${d.rule}\0${d.file}`
    const g = groups.get(key)
    if (g) g.push(d)
    else groups.set(key, [d])
  }
  const out: Finding[] = []
  for (const g of groups.values()) {
    const first = g[0]
    const value = g.reduce((n, d) => n + d.value, 0)
    out.push({
      id: findingId(first.rule, first.file),
      rule: first.rule,
      kind: 'static',
      subject: first.file,
      file: first.file,
      line: first.start.line,
      value,
      severity: first.severity,
      message: g.length === 1 ? first.message : `${first.message} (and ${g.length - 1} more in this file)`,
      fix: first.fix,
    })
  }
  return out.sort((a, b) => SEV[a.severity] - SEV[b.severity] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export const blocking = (f: Finding) => f.severity === 'high' || f.severity === 'medium'
