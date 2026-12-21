/**
 * `bbyu gap selftest` (PLAN 9): evidence that bbyu's own judgements are right.
 *
 * - Injected smells: the target's test files are copied to a temp directory
 *   (the target is only read). The untouched copy is the negative set: every
 *   diagnostic of a measured rule there is a false positive. Then each
 *   injector plants one fault in one file at a time (positives); the rule
 *   catches it when its diagnostic count in that file goes up. Precision and
 *   recall per rule, with the false positives and misses by file and line.
 * - Judge calibration: stored nominations against labels a person wrote, as
 *   true-positive and true-negative rates per rule, model and prompt version.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Nomination } from '../claims/nominations.js'
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { note } from '../core/progress.js'
import { freeFiles } from '../lang/source.js'
import { lintProject, lintTargets } from '../engine/lint.js'
import { buildIndex } from '../lang/index.js'
import { languageOf } from '../lang/source.js'
import { noteGap } from '../core/gaps.js'
import { listFiles } from '../mutate/generate.js'
import type { Diagnostic, ParsedFile } from '../rules/types.js'
import { INJECTED_RULES, inject, type Injection } from './inject.js'

export class SelftestError extends Error {
  override name = 'SelftestError'
}

/** Below this precision a tier-0 rule stays advisory (docs/EVALS.md). */
export const PRECISION_FLOOR = 0.9

export interface RuleScore {
  rule: string
  tp: number
  fn: number
  fp: number
  /** Null when the rule reported nothing at all. */
  precision: number | null
  /** Null when no fault could be planted for it. */
  recall: number | null
  advisory: boolean
  falsePositives: { file: string; line: number; message: string }[]
  misses: { file: string; line: number; what: string }[]
}

export interface SelftestReport {
  target: string
  /** Test files in the copy, and how many had faults planted. */
  files: number
  sampled: number
  injections: number
  floor: number
  rules: RuleScore[]
}

const SKIP_DIRS = new Set(['node_modules', 'deps', '_build', '.git', '.bbyu', '.godot', 'addons', '.elixir_ls', 'coverage', 'test-results', 'playwright-report'])
const KEEP_NAMES = new Set(['project.godot', 'bbyu.config.yaml', 'mix.exs', 'package.json'])

const keep = (rel: string) => !!languageOf(rel) || KEEP_NAMES.has(path.posix.basename(rel))

/**
 * Copy what linting reads (source files, the config and project markers) to
 * `to`: the files git lists in a repository (tracked and untracked, not
 * ignored), else every file outside dependency and build directories.
 */
function copyTree(from: string, to: string): void {
  const listed = listFiles(from)
  const files = listed.length ? listed.filter((f) => !f.split('/').some((p) => SKIP_DIRS.has(p))) : walk(from, '')
  for (const r of files.filter(keep)) {
    mkdirSync(path.dirname(path.join(to, r)), { recursive: true })
    copyFileSync(path.join(from, r), path.join(to, r))
  }
}

function walk(root: string, rel: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory() && !SKIP_DIRS.has(e.name)) out.push(...walk(root, r))
    else if (e.isFile()) out.push(r)
  }
  return out
}

/** The target's config with every measured rule switched on and no per-file overrides, so each rule sees every file. */
function measuringConfig(root: string, rules: readonly string[]): BbyuConfig {
  const { config } = loadConfig(root)
  const out: BbyuConfig = { ...config, rules: { ...config.rules }, overrides: [] }
  for (const r of rules) {
    const s = config.rules[r]
    const opts = Array.isArray(s) && s[1] ? s[1] : {}
    out.rules[r] = ['warn', opts]
  }
  return out
}

/** Every `step`-th item, so a sample spreads over the whole sorted list. */
function spread<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items
  const step = items.length / max
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]!)
}

const ratio = (a: number, b: number) => (b === 0 ? null : a / b)

export async function selftest(target: string, opts: { rules?: string[]; maxFiles?: number } = {}): Promise<SelftestReport> {
  const abs = path.resolve(target)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new SelftestError(`no directory ${target}`)
  const rules = opts.rules?.length ? opts.rules : INJECTED_RULES
  const unknown = rules.filter((r) => !INJECTED_RULES.includes(r))
  if (unknown.length) throw new SelftestError(`no injector for ${unknown.join(', ')} (have: ${INJECTED_RULES.join(', ')})`)
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'bbyu-selftest-'))
  const cache = new Map<string, ParsedFile | null>()
  try {
    copyTree(abs, tmp)
    if (existsSync(path.join(abs, '.bbyu', 'config.yaml'))) {
      mkdirSync(path.join(tmp, '.bbyu'))
      copyFileSync(path.join(abs, '.bbyu', 'config.yaml'), path.join(tmp, '.bbyu', 'config.yaml'))
    }
    const config = measuringConfig(tmp, rules)
    const measured = new Set(rules)
    const clean = (await lintProject(tmp, config, { cache })).diagnostics.filter((d) => measured.has(d.rule))
    const files = lintTargets(tmp, config, {})
    const sampled = spread(files, opts.maxFiles ?? 40)
    const scores = new Map(rules.map((r) => [r, { rule: r, tp: 0, fn: 0, fp: 0, falsePositives: [] as RuleScore['falsePositives'], misses: [] as RuleScore['misses'] }]))
    for (const d of clean) {
      const s = scores.get(d.rule)!
      s.fp++
      s.falsePositives.push({ file: d.file, line: d.start.line, message: d.message })
    }
    // The helpers that assert, from every file the clean lint indexed, as the project index sees them.
    const indexed = buildIndex([...cache.values()].filter((f): f is ParsedFile => !!f))
    const asserting = new Set(Object.values(indexed.asserting).flatMap((s) => [...s]))
    let injections = 0
    // The clean lint parsed every target into the cache.
    for (const [i, parsed] of sampled.map((f) => cache.get(f)).filter((f): f is ParsedFile => !!f).entries()) {
      const file = parsed.path
      note(`selftest: file ${i + 1} of ${sampled.length}: ${file}`)
      const before = clean.filter((d) => d.file === file)
      const avoid = (rule: string, line: number) => before.some((d) => d.rule === rule && d.start.line === line)
      for (const inj of inject(parsed, rules, { avoid, asserting })) {
        injections++
        const after = (await lintProject(tmp, config, { sources: new Map([[file, inj.text]]), cache })).diagnostics
        record(scores.get(inj.rule)!, inj, count(before, inj.rule), count(after, inj.rule))
      }
    }
    return {
      target,
      files: files.length,
      sampled: sampled.length,
      injections,
      floor: PRECISION_FLOOR,
      rules: [...scores.values()].map((s) => {
        const precision = ratio(s.tp, s.tp + s.fp)
        return { ...s, precision, recall: ratio(s.tp, s.tp + s.fn), advisory: precision !== null && precision < PRECISION_FLOOR }
      }),
    }
  } finally {
    freeFiles(cache.values())
    rmSync(tmp, { recursive: true, force: true })
  }
}

const count = (ds: Diagnostic[], rule: string) => ds.filter((d) => d.rule === rule).length

function record(s: Omit<RuleScore, 'precision' | 'recall' | 'advisory'>, inj: Injection, before: number, after: number): void {
  if (after > before) s.tp++
  else {
    s.fn++
    s.misses.push({ file: inj.file, line: inj.line, what: inj.what })
  }
}

const fmt = (x: number | null) => (x === null ? '   -' : x.toFixed(2))

export function formatSelftest(r: SelftestReport): string {
  const w = Math.max(...r.rules.map((s) => s.rule.length), 4)
  const L = [`selftest on ${r.target}: ${r.files} test files, faults planted in ${r.sampled}, ${r.injections} injections`, '', `${'rule'.padEnd(w)}   TP   FN   FP  precision  recall`]
  for (const s of r.rules) L.push(`${s.rule.padEnd(w)} ${String(s.tp).padStart(4)} ${String(s.fn).padStart(4)} ${String(s.fp).padStart(4)}       ${fmt(s.precision)}    ${fmt(s.recall)}${s.advisory ? '  advisory' : ''}`)
  const fps = r.rules.flatMap((s) => s.falsePositives.map((f) => `  ${s.rule} ${f.file}:${f.line} ${f.message}`))
  const misses = r.rules.flatMap((s) => s.misses.map((m) => `  ${s.rule} ${m.file}:${m.line} ${m.what}`))
  if (fps.length) L.push('', 'false positives (diagnostics on the untouched copy):', ...fps)
  if (misses.length) L.push('', 'missed faults:', ...misses)
  const advisory = r.rules.filter((s) => s.advisory).map((s) => s.rule)
  L.push('', `below precision ${r.floor.toFixed(2)}, advisory: ${advisory.join(', ') || 'none'}`)
  return L.join('\n') + '\n'
}

// ---------------------------------------------------------------- judge calibration

export type Label = { kind: 'pair'; a: string; b: string; label: 'duplicate' | 'distinct' } | { kind: 'oracle'; test: string; label: 'strong' | 'weak' }

/** Labels, one JSON object a line; blank lines and lines starting with `#` are skipped. */
export function parseLabels(text: string, source = 'labels'): Label[] {
  const out: Label[] = []
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const where = `${source}:${i + 1}`
    let v: Record<string, unknown>
    try {
      v = JSON.parse(line) as Record<string, unknown>
    } catch (e) {
      throw new SelftestError(`${where}: not JSON (${(e as Error).message})`)
    }
    if (v.kind === 'pair' && typeof v.a === 'string' && typeof v.b === 'string' && (v.label === 'duplicate' || v.label === 'distinct')) out.push({ kind: 'pair', a: v.a, b: v.b, label: v.label })
    else if (v.kind === 'oracle' && typeof v.test === 'string' && (v.label === 'strong' || v.label === 'weak')) out.push({ kind: 'oracle', test: v.test, label: v.label })
    else throw new SelftestError(`${where}: expected {"kind":"pair","a":…,"b":…,"label":"duplicate"|"distinct"} or {"kind":"oracle","test":…,"label":"strong"|"weak"}`)
  })
  return out
}

export interface JudgeScore {
  rule: 'duplicate-claim' | 'weak-oracle'
  model: string
  promptVersion: string
  tp: number
  fn: number
  tn: number
  fp: number
  /** Of the labelled positives (duplicate, weak) the judge saw, the share it called positive. */
  tpr: number | null
  /** Of the labelled negatives (distinct, strong) the judge saw, the share it called negative. */
  tnr: number | null
  /** Labels this judge gave no answer for. */
  unjudged: number
}

export interface JudgeReport {
  labels: { pairs: number; oracle: number }
  scores: JudgeScore[]
}

const pairKey = (a: string, b: string) => [a, b].sort().join('\0')

/**
 * Pair labels are scored against `duplicate-claim` nominations: the judge's
 * answer is its yes or no. Oracle labels are scored against `weak-oracle`
 * nominations: a proposed bug says weak; a test with a stored claim and no
 * proposal from that judge says strong (the agent read it and proposed
 * nothing); any other test is unjudged.
 */
export function scoreJudge(noms: Nomination[], claimed: ReadonlySet<string>, labels: Label[]): JudgeReport {
  const pairs = labels.filter((l): l is Extract<Label, { kind: 'pair' }> => l.kind === 'pair')
  const oracle = labels.filter((l): l is Extract<Label, { kind: 'oracle' }> => l.kind === 'oracle')
  const groups = new Map<string, Nomination[]>()
  for (const n of noms) {
    if (n.rule !== 'duplicate-claim' && n.rule !== 'weak-oracle') continue
    const k = `${n.rule}\0${n.model}\0${n.promptVersion}`
    groups.set(k, [...(groups.get(k) ?? []), n])
  }
  const scores: JudgeScore[] = []
  for (const [k, ns] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const [rule, model, promptVersion] = k.split('\0') as [JudgeScore['rule'], string, string]
    const s = rule === 'duplicate-claim' ? tallyPairs(ns, pairs) : tallyOracle(ns, oracle, claimed)
    if (s.tp + s.fn + s.tn + s.fp) scores.push({ rule, model, promptVersion, ...s, tpr: ratio(s.tp, s.tp + s.fn), tnr: ratio(s.tn, s.tn + s.fp) })
  }
  return { labels: { pairs: pairs.length, oracle: oracle.length }, scores }
}

type Tally = { tp: number; fn: number; tn: number; fp: number; unjudged: number }

/** Count one answer against one label. */
function tally(t: Tally, positive: boolean | null, labelled: boolean): void {
  if (positive === null) t.unjudged++
  else if (labelled) positive ? t.tp++ : t.fn++
  else positive ? t.fp++ : t.tn++
}

function tallyPairs(ns: Nomination[], pairs: Extract<Label, { kind: 'pair' }>[]): Tally {
  const t = { tp: 0, fn: 0, tn: 0, fp: 0, unjudged: 0 }
  const answer = new Map(ns.map((n) => [pairKey(...(n.subject.split(' | ') as [string, string])), n.answer]))
  for (const l of pairs) tally(t, answer.get(pairKey(l.a, l.b)) ?? null, l.label === 'duplicate')
  return t
}

function tallyOracle(ns: Nomination[], oracle: Extract<Label, { kind: 'oracle' }>[], claimed: ReadonlySet<string>): Tally {
  const t = { tp: 0, fn: 0, tn: 0, fp: 0, unjudged: 0 }
  const weak = new Set(ns.map((n) => n.subject.split(' | ')[0]!))
  for (const l of oracle) tally(t, weak.has(l.test) ? true : claimed.has(l.test) ? false : null, l.label === 'weak')
  return t
}

export function formatJudge(r: JudgeReport): string {
  const L = [`judge calibration: ${r.labels.pairs} pair labels, ${r.labels.oracle} oracle labels`]
  if (!r.scores.length) L.push('  no stored nomination answers a label')
  const rate = (x: number | null, a: number, b: number) => `${fmt(x).trim()} (${a}/${b})`
  for (const s of r.scores) L.push(`  ${s.rule} ${s.model} ${s.promptVersion}: TPR ${rate(s.tpr, s.tp, s.tp + s.fn)}, TNR ${rate(s.tnr, s.tn, s.tn + s.fp)}, unjudged ${s.unjudged}`)
  return L.join('\n') + '\n'
}

/** A rule whose recall on planted faults is under `feedback.min_recall` is a rule-miss gap, per language it missed in. */
export function noteRuleMisses(rules: readonly RuleScore[], minRecall: number): void {
  for (const s of rules) {
    if (s.recall === null || s.recall >= minRecall) continue
    const langs = new Set(s.misses.map((m) => languageOf(m.file)?.lang ?? 'unknown'))
    for (const lang of langs) noteGap('rule-miss', [s.rule, lang], lang, `selftest recall ${s.recall.toFixed(2)} (${s.tp} of ${s.tp + s.fn} planted faults), under min_recall ${minRecall}`)
  }
}
