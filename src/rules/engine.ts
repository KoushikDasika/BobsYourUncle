import { matchAny } from '../core/glob.js'
import type { RuleSetting } from '../core/config.js'
import { allows, covering } from './suppress.js'
import { ENGINE_RULES, IMPLS, META, RULES, presetLevel, presetSeverity } from './registry.js'
import { enclosingName, functions, testCases } from './syntax.js'
import type { Diagnostic, Level, ParsedFile, ProjectIndex, Report, RuleImpl } from './types.js'

/** The slice of config the linter reads. */
export interface LintConfig {
  preset: 'recommended' | 'strict'
  rules: Record<string, RuleSetting>
  overrides: { files: string[]; rules: Record<string, RuleSetting> }[]
  /** Native sources: the bbyu ids their maps name must exist. */
  lint_sources?: { map: Record<string, string> }[]
  /** Today, `YYYY-MM-DD`: rules that check a date (`quarantine`) read it as `options.today`, so they stay pure. */
  today?: string
}

export interface Setting {
  level: Level
  options: Record<string, unknown>
}

function apply(into: Map<string, Setting>, rules: Record<string, RuleSetting>): void {
  for (const [id, s] of Object.entries(rules)) {
    const prev = into.get(id) ?? { level: 'off' as Level, options: {} }
    if (typeof s === 'string') into.set(id, { ...prev, level: s })
    else into.set(id, { level: s[0], options: s.length === 2 ? s[1] : prev.options })
  }
}

/** Each rule's level and options for one file: preset, then `rules`, then matching `overrides` in order. */
export function settingsFor(path: string, config: LintConfig): Map<string, Setting> {
  const out = new Map<string, Setting>()
  for (const r of RULES) out.set(r.id, { level: presetLevel(config.preset, r), options: {} })
  apply(out, config.rules)
  for (const o of config.overrides) if (matchAny(o.files, path)) apply(out, o.rules)
  for (const [id, s] of out) {
    const allow = s.options.allow
    if (Array.isArray(allow) && matchAny(allow.filter((x): x is string => typeof x === 'string'), path)) out.set(id, { ...s, level: 'off' })
  }
  return out
}

/** Unknown rule ids in config, so a typo is an error and not a silent no-op. */
export function unknownRules(config: LintConfig): string[] {
  const ids = [config.rules, ...config.overrides.map((o) => o.rules)].flatMap((r) => Object.keys(r))
  for (const s of config.lint_sources ?? []) ids.push(...Object.values(s.map))
  return [...new Set(ids.filter((id) => !META.has(id)))].sort()
}

const firstLine = (s: string) => s.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 80)

function toDiagnostic(file: ParsedFile, rule: string, level: Exclude<Level, 'off'>, r: Report, subjectBase: string, preset: LintConfig['preset'] = 'recommended'): Diagnostic {
  return {
    rule,
    file: file.path,
    start: { line: r.node.startPosition.row + 1, column: r.node.startPosition.column + 1 },
    end: { line: r.node.endPosition.row + 1, column: r.node.endPosition.column + 1 },
    message: r.message,
    fix: r.fix,
    level,
    severity: presetSeverity(preset, META.get(rule)!),
    subject: subjectBase,
    value: r.value ?? 1,
  }
}

/** Run one rule on one file with given options: what the RuleTester and the engine share. */
export function runRule(impl: RuleImpl, file: ParsedFile, options: Record<string, unknown>, index: ProjectIndex): Report[] {
  return impl.check({ file, options, index })
}

/**
 * Lint one parsed file. Pure: the same file, config and index give the same
 * diagnostics, sorted by position and rule.
 */
export function lintParsed(file: ParsedFile, config: LintConfig, index: ProjectIndex, only?: ReadonlySet<string>): Diagnostic[] {
  const settings = settingsFor(file.path, config)
  const list = allows(file)
  const cases = testCases(file)
  const funcs = functions(file)
  const out: Diagnostic[] = []
  const seen = new Map<string, number>()
  for (const impl of IMPLS) {
    if (impl.lang !== file.lang || (only && !only.has(impl.rule))) continue
    const s = settings.get(impl.rule)!
    if (s.level === 'off') continue
    const options = config.today ? { today: config.today, ...s.options } : s.options
    for (const r of runRule(impl, file, options, index)) {
      const line = r.node.startPosition.row + 1
      const allow = covering(list, impl.rule, line)
      if (allow) {
        allow.used = true
        continue
      }
      const base = `${impl.rule}|${file.path}|${enclosingName(r.node, cases, funcs)}|${r.key ?? firstLine(r.node.text)}`
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      out.push(toDiagnostic(file, impl.rule, s.level, r, n ? `${base}#${n}` : base, config.preset))
    }
  }
  out.push(...suppressionDiagnostics(file, list, settings, only))
  return out.sort(byPosition)
}

function suppressionDiagnostics(file: ParsedFile, list: ReturnType<typeof allows>, settings: Map<string, Setting>, only?: ReadonlySet<string>): Diagnostic[] {
  const out: Diagnostic[] = []
  const emit = (rule: string, a: (typeof list)[number], message: string, fix: string) => {
    const level = settings.get(rule)!.level
    if (level === 'off' || (only && !only.has(rule))) return
    out.push(toDiagnostic(file, rule, level, { node: a.node, message, fix }, `${rule}|${file.path}|${a.line}|${a.rule}`))
  }
  for (const a of list) {
    const known = META.has(a.rule) && !ENGINE_RULES.has(a.rule)
    if (!a.rule || !known) emit('unused-allow', a, a.rule ? `\`bbyu:allow ${a.rule}\` names no bbyu rule.` : '`bbyu:allow` names no rule.', 'Name the rule it silences, or remove the comment.')
    else if (!a.reason) emit('allow-reason', a, `\`bbyu:allow ${a.rule}\` gives no reason, so it silences nothing.`, `Say why the rule does not apply here: \`bbyu:allow ${a.rule} <reason>\`.`)
    else if (!a.used && settings.get(a.rule)!.level !== 'off') emit('unused-allow', a, `\`bbyu:allow ${a.rule}\` silences nothing.`, 'Remove the comment.')
  }
  return out
}

/** Code-unit order, the same on every machine and locale. */
export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function byPosition(a: Diagnostic, b: Diagnostic): number {
  return cmp(a.file, b.file) || a.start.line - b.start.line || a.start.column - b.start.column || cmp(a.rule, b.rule) || cmp(a.message, b.message)
}
