import type { Quarantine } from './quarantine.js'
import { idiom } from './idioms.js'
import { ENGINE_RULES, RULES } from './registry.js'
import type { Diagnostic, Lang } from './types.js'

/** Output formats for `bbyu lint`. Pure: diagnostics in, text out, nothing that changes between runs. */

export type LintFormat = 'text' | 'json' | 'sarif' | 'github'
export const LINT_FORMATS: readonly LintFormat[] = ['text', 'json', 'sarif', 'github']

export interface LintResult {
  files: number
  diagnostics: Diagnostic[]
  /** One line per native source: mapped and dropped counts, or why it could not be used. */
  native?: string[]
  /** Every quarantine mark and config entry, when the whole project was linted. */
  quarantines?: Quarantine[]
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

export function formatText(r: LintResult): string {
  const lines: string[] = []
  for (const d of r.diagnostics) {
    lines.push(`${d.file}:${d.start.line}:${d.start.column}  ${d.level}  ${d.rule}  ${d.message}${d.source ? `  [${d.source} ${d.native}]` : ''}`, `    fix: ${d.fix}`)
  }
  const errors = r.diagnostics.filter((d) => d.level === 'error').length
  lines.push(`${plural(r.files, 'file')} checked: ${plural(r.diagnostics.length, 'problem')} (${plural(errors, 'error')}, ${plural(r.diagnostics.length - errors, 'warning')})`, ...(r.native ?? []))
  return lines.join('\n') + '\n'
}

export function formatJson(r: LintResult): string {
  const diagnostics = r.diagnostics.map((d) => ({ rule: d.rule, level: d.level, severity: d.severity, file: d.file, start: d.start, end: d.end, message: d.message, fix: d.fix, ...(d.source ? { source: d.source, native: d.native } : {}) }))
  return JSON.stringify({ version: 1, files: r.files, diagnostics, ...(r.native ? { native: r.native } : {}) }, null, 2) + '\n'
}

const LANG_OF_EXT = (file: string): Lang | null => (/\.exs?$/.test(file) ? 'elixir' : /\.gd$/.test(file) ? 'gdscript' : /\.[cm]?[jt]sx?$/.test(file) ? 'javascript' : null)

/** SARIF 2.1.0, one run, every registered rule in the driver. */
export function formatSarif(r: LintResult, version: string): string {
  const rules = RULES.map((m) => ({
    id: m.id,
    name: m.id,
    shortDescription: { text: m.rationale },
    defaultConfiguration: { level: m.level === 'error' ? 'error' : m.level === 'warn' ? 'warning' : 'none' },
    properties: { category: m.category, severity: m.severity },
  }))
  const index = new Map(rules.map((x, i) => [x.id, i]))
  const results = r.diagnostics.map((d) => {
    const lang = LANG_OF_EXT(d.file)
    const help = !ENGINE_RULES.has(d.rule) && lang ? idiom(d.rule, lang).docs : null
    return {
      ruleId: d.rule,
      ruleIndex: index.get(d.rule)!,
      level: d.level === 'error' ? 'error' : 'warning',
      message: { text: `${d.message} ${d.fix}` },
      locations: [{ physicalLocation: { artifactLocation: { uri: d.file }, region: { startLine: d.start.line, startColumn: d.start.column, endLine: d.end.line, endColumn: d.end.column } } }],
      partialFingerprints: { bbyuSubject: d.subject },
      ...(help ? { properties: { fix: d.fix, docs: help } } : { properties: { fix: d.fix } }),
    }
  })
  const log = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'bbyu', version, rules } }, results }],
  }
  return JSON.stringify(log, null, 2) + '\n'
}

/** GitHub Actions workflow commands: one `::error` or `::warning` line per diagnostic. */
export function formatGithub(r: LintResult): string {
  const data = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  const prop = (s: string) => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
  return r.diagnostics
    .map((d) => `::${d.level === 'error' ? 'error' : 'warning'} file=${prop(d.file)},line=${d.start.line},col=${d.start.column},endLine=${d.end.line},endColumn=${d.end.column},title=${prop(`bbyu ${d.rule}`)}::${data(`${d.message} ${d.fix}`)}`)
    .map((l) => l + '\n')
    .join('')
}

export function formatLint(r: LintResult, format: LintFormat, version: string): string {
  switch (format) {
    case 'json':
      return formatJson(r)
    case 'sarif':
      return formatSarif(r, version)
    case 'github':
      return formatGithub(r)
    default:
      return formatText(r)
  }
}
