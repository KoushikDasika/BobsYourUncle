import type { BbyuConfig } from '../core/config.js'
import { matchAny, normalizePath } from '../core/glob.js'
import { isTestPath, releaseNodes } from '../lang/source.js'
import { settingsFor } from '../rules/engine.js'
import { coversTest, quarantineMarks, quarantineMessage, quarantineProblem, type Quarantine, type QuarantineMark } from '../rules/quarantine.js'
import { META, presetSeverity } from '../rules/registry.js'
import type { Diagnostic, ParsedFile } from '../rules/types.js'

export type { Quarantine }

/**
 * Quarantines across the project (docs/FLAKINESS.md 7): the marks in test
 * files and the config's entries, each with its suite and what is wrong with
 * it. `bbyu check` lists the valid ones and fails a suite over its budget.
 */

/** `YYYY-MM-DD` in UTC. */
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

const prefixOf = (cwd: string) => (cwd === '.' || cwd === '' ? '' : `${normalizePath(cwd).replace(/\/$/, '')}/`)

/** The suite a test file belongs to: under its cwd and matching its `tests` globs. */
export function suiteOfFile(file: string, config: BbyuConfig): string | null {
  for (const [name, s] of Object.entries(config.suites)) {
    const prefix = prefixOf(s.cwd)
    if (prefix && !file.startsWith(prefix)) continue
    const rel = file.slice(prefix.length)
    if (s.tests.length ? matchAny(s.tests, rel) : isTestPath(rel)) return name
  }
  return null
}

/** Every quarantine in the parsed files and in the config. */
export function collectQuarantines(parsed: ParsedFile[], config: BbyuConfig, today: string, configFile: string): Quarantine[] {
  const out: Quarantine[] = []
  for (const f of parsed) {
    for (const { node: _node, ...m } of quarantineMarks(f)) out.push({ ...m, suite: suiteOfFile(f.path, config), problem: quarantineProblem(m, today) })
    releaseNodes(f)
  }
  for (const [suite, s] of Object.entries(config.suites)) {
    for (const e of s.quarantine) {
      const m: QuarantineMark = { form: 'config', file: configFile, line: 1, tests: [e.test], ticket: e.ticket, until: e.until, text: `test: ${e.test}` }
      out.push({ ...m, suite, problem: quarantineProblem(m, today) })
    }
  }
  return out
}

/** The config's line that names an entry's test, for a diagnostic's position. */
function lineOf(text: string, test: string): number {
  const i = text.split('\n').findIndex((l) => l.includes(test))
  return i < 0 ? 1 : i + 1
}

function diagnostic(config: BbyuConfig, file: string, line: number, message: string, fix: string, subject: string): Diagnostic | null {
  const s = settingsFor(file, config).get('quarantine')
  if (!s || s.level === 'off') return null
  return { rule: 'quarantine', file, start: { line, column: 1 }, end: { line, column: 1 }, message, fix, level: s.level, severity: presetSeverity(config.preset, META.get('quarantine')!), subject, value: 1 }
}

/**
 * Diagnostics the per-file rule cannot give: a config entry with no ticket,
 * no date or a past one, and a suite with more open quarantines than
 * `flake.quarantine_max`.
 */
export function quarantineDiagnostics(list: Quarantine[], config: BbyuConfig, configFile: string, configText: string): Diagnostic[] {
  const out: (Diagnostic | null)[] = []
  for (const q of list.filter((x) => x.form === 'config' && x.problem)) {
    const { message, fix } = quarantineMessage(q, q.problem!)
    out.push(diagnostic(config, configFile, lineOf(configText, q.tests[0]!), message, fix, `quarantine|${configFile}|${q.suite}|${q.tests[0]}`))
  }
  const bySuite = new Map<string, Quarantine[]>()
  for (const q of list) if (q.suite) bySuite.set(q.suite, [...(bySuite.get(q.suite) ?? []), q])
  const max = config.flake.quarantine_max
  for (const [suite, qs] of [...bySuite].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (qs.length <= max) continue
    out.push(diagnostic(config, configFile, 1, `Suite \`${suite}\` has ${qs.length} open quarantines, over the budget of ${max}.`, 'Fix and verify the oldest quarantined flakes (`bbyu flake verify <id>`) before quarantining another; raise `flake.quarantine_max` only on purpose.', `quarantine|budget|${suite}`))
  }
  return out.filter((d): d is Diagnostic => d !== null)
}

/** True when a valid quarantine of `suite` covers the test `key` (`file › name`). */
export function isQuarantined(list: Quarantine[], suite: string, key: string): boolean {
  return list.some((q) => !q.problem && (q.suite === suite || q.suite === null) && coversTest(q, key))
}

/** The tests a suite's run reported that a valid quarantine covers. */
export function quarantinedKeys(list: Quarantine[], suite: string, keys: Iterable<string>): Set<string> {
  return new Set([...keys].filter((k) => isQuarantined(list, suite, k)))
}

/** One line per valid quarantine, for `bbyu check` and `bbyu lint`. */
export function formatQuarantines(list: Quarantine[]): string {
  const valid = list.filter((q) => !q.problem)
  if (!valid.length) return ''
  const L = [`quarantined: ${valid.length} (still run and recorded; their failures do not fail the gate)`]
  for (const q of valid) L.push(`  ${q.suite ?? '-'}: ${q.tests.length ? q.tests.join(', ') : q.text} (${q.file}:${q.line}) ${q.ticket} until ${q.until}`)
  return L.join('\n') + '\n'
}

/**
 * True when a measured finding is about a quarantined test: its subject is
 * `<suite>:<test>`, or `<suite>:<test>:<resource>` for pollution.
 */
export function quarantinedFinding(f: { kind: string; subject: string }, list: Quarantine[]): boolean {
  if (f.kind !== 'measured') return false
  const at = f.subject.indexOf(':')
  if (at < 0) return false
  const suite = f.subject.slice(0, at)
  const rest = f.subject.slice(at + 1)
  return list.some((q) => !q.problem && (q.suite === suite || q.suite === null) && (coversTest(q, rest) || coversTest(q, rest.split(':')[0]!)))
}

