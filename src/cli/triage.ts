/** `bbyu triage` (PLAN 14.1): the first-contact report. */
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { excludeLocally } from '../engine/init.js'
import { CAPABILITIES, triage, type Label, type TimeFacts, type TriageOptions, type TriageReport } from '../engine/triage.js'
import { UsageError, type Args } from './args.js'
import { reportHint } from './report.js'

export const TRIAGE_USAGE = `  triage [--run] [--selftest] [--json] [--out <file>]
                             first contact: what bbyu finds here, what it can do, where the time
                             and risk probably are, what to run next, and what it could not do.
                             Needs no config, starts no test without --run, writes only .bbyu/
`

type Io = { out: (s: string) => void }

const tag = (l: Label) => `[${l}]`
const fact = (l: Label, text: string) => `  ${tag(l)} ${text}`
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
const pct = (x: number) => `${Math.round(x * 100)}%`

/** At most `n` items, then how many more. */
function some<T>(items: readonly T[], n: number, fmt: (x: T) => string): string {
  const shown = items.slice(0, n).map(fmt).join(', ')
  return items.length > n ? `${shown}, and ${items.length - n} more (--json)` : shown
}

function ago(ms: number, now: number): string {
  const h = (now - ms) / 3_600_000
  return h < 1 ? 'under an hour old' : h < 48 ? `${Math.round(h)} h old` : `${Math.round(h / 24)} days old`
}

function byName<T extends { name: string }>(items: readonly T[]): [string, T[]][] {
  const out = new Map<string, T[]>()
  for (const x of items) out.set(x.name, [...(out.get(x.name) ?? []), x])
  return [...out]
}

function found(r: TriageReport, now: number): string[] {
  const f = r.found
  const ruled = f.stacks.filter((s) => s.grammar)
  const other = f.stacks.filter((s) => !s.grammar)
  const supported = f.frameworks.filter((x) => x.supported)
  const unsupported = f.frameworks.filter((x) => !x.supported)
  return [
    '1. What bbyu found',
    fact('static', `config: ${r.config ?? 'none'}`),
    fact('static', `stacks: ${some(ruled, 6, (s) => `${s.lang} ${s.files} files`) || 'none bbyu has rules for'}${other.length ? `; no rules for ${some(other, 4, (s) => `${s.lang} ${s.files}`)}` : ''}`),
    fact('static', `frameworks bbyu runs: ${some(supported, 6, (x) => `${x.name} (${x.evidence.file})`) || 'none'}`),
    ...(unsupported.length ? [fact('static', `frameworks bbyu cannot run: ${some(byName(unsupported), 6, ([name, all]) => `${name} (${all[0]!.evidence.file}: ${all[0]!.evidence.what}${all.length > 1 ? `; ${all.length} places` : ''})`)}`)] : []),
    ...f.suites.map((s) => fact('static', `suite ${s.name}: ${s.runner} in ${s.cwd}, ${plural(s.testFiles, 'test file')}, ${plural(s.cases, 'case')}`)),
    fact('static', `started by: ${some(f.starters, 4, (s) => `${s.command} (${s.file}${s.line ? `:${s.line}` : ''})`) || 'nothing found in CI, just, make, npm scripts or gate scripts'}`),
    fact('static', `reports on disk: ${some(f.reports, 3, (x) => `${x.file} (${x.format}, ${ago(x.mtimeMs, now)})`) || 'none'}`),
    fact('static', `native tools: ${some(f.tools, 6, (t) => `${t.name} (${t.kind}${t.ingested ? ', read by bbyu' : ', not read'})`) || 'none set up'}`),
  ]
}

function matrix(r: TriageReport): string[] {
  const w = Math.max(5, ...r.matrix.map((m) => m.suite.length))
  const L = ['2. What bbyu can do here', `  ${''.padEnd(tag('static').length)} ${'suite'.padEnd(w)}  ${CAPABILITIES.map((c) => c.padEnd(10)).join('')}`.trimEnd()]
  for (const m of r.matrix) L.push(fact('static', `${m.suite.padEnd(w)}  ${CAPABILITIES.map((c) => m.cells[c].level.padEnd(10)).join('')}`.trimEnd()))
  // The same reason for several suites is one line.
  const reasons = new Map<string, string[]>()
  for (const m of r.matrix) for (const c of CAPABILITIES) if (m.cells[c].level !== 'yes') reasons.set(`${c}: ${m.cells[c].why}`, [...(reasons.get(`${c}: ${m.cells[c].why}`) ?? []), m.suite])
  for (const [why, suites] of reasons) L.push(fact('static', `${why} (${some(suites, 3, (x) => x)})`))
  return L
}

function timeLine(t: TimeFacts): string {
  const from = t.source === 'report' ? `report ${some(t.reports, 1, (x) => x)}` : t.source === 'run' ? 'bbyu triage --run' : 'runs in the store'
  return fact('measured', `${t.suite}: ${t.tests} tests, ${t.seconds!.toFixed(1)} s (${from}); slowest 1% hold ${pct(t.top1Share!)}; slowest files ${some(t.slowestFiles, 3, (f) => `${f.file} ${f.seconds.toFixed(1)} s`)}`)
}

/** Measured suites one line each; suites not measured for the same reason share a line. */
function timeLines(r: TriageReport): string[] {
  const L = r.time.filter((t) => t.label === 'measured').map(timeLine)
  const unmeasured = new Map<string, string[]>()
  for (const t of r.time.filter((x) => x.label !== 'measured')) unmeasured.set(t.why ?? '', [...(unmeasured.get(t.why ?? '') ?? []), t.suite])
  for (const [why, suites] of unmeasured) L.push(fact('not measured', `${some(suites, 3, (x) => x)}: ${why}; measure with bbyu triage --run, or bbyu init then bbyu run --suite <suite>`))
  for (const a of r.advice) L.push(fact('measured', `${a.suite}: ${a.strategy}${a.secondsAtStake === null ? '' : `, ${a.secondsAtStake.toFixed(1)} s at stake`}; prove with ${a.command}`))
  return L
}

function staticLines(r: TriageReport): string[] {
  const s = r.static
  const L = [fact('static', `rules (recommended) on ${plural(s.files, 'test file')}: ${plural(s.findings, 'finding')}${s.findings ? ` by category ${some(Object.entries(s.byCategory), 6, ([k, n]) => `${k} ${n}`)}` : ''}${s.cut ? `; ${s.cut}` : ''}`)]
  if (s.findings) L.push(fact('static', `by rule: ${some(Object.entries(s.byRule), 8, ([k, n]) => `${k} ${n}`)}`))
  for (const f of s.topFiles) L.push(fact('static', `${String(f.findings).padStart(4)}  ${f.file}`))
  if (s.parseErrors.length) L.push(fact('static', `parse errors in ${plural(s.parseErrors.length, 'file')}: ${some(s.parseErrors, 3, (x) => x)}`))
  if (r.selftest) L.push(fact('measured', `selftest on this repository: ${some(r.selftest, 8, (x) => `${x.rule} precision ${x.precision?.toFixed(2) ?? '-'} recall ${x.recall?.toFixed(2) ?? '-'}`)}`))
  return L
}

function risk(r: TriageReport): string[] {
  return ['3. Where the time and the risk probably are', ...timeLines(r), ...staticLines(r)]
}

function next(r: TriageReport): string[] {
  return ['4. What to run next', ...r.ladder.map((x) => fact(x.label, `${x.step}. ${x.command}: ${x.does} (${x.cost})`))]
}

/** The closing line when gaps are open: how to report them. */
function hint(r: TriageReport): string[] {
  const h = reportHint(r.gaps.filter((g) => g.state === 'open').length)
  return h ? ['', h] : []
}

function gaps(r: TriageReport): string[] {
  if (!r.gaps.length) return ['5. What bbyu could not do here', '  nothing recorded']
  return ['5. What bbyu could not do here (bbyu gaps)', ...r.gaps.slice(0, 8).map((g) => `  ${g.fingerprint}${g.detail ? `: ${g.detail}` : ''}`), ...(r.gaps.length > 8 ? [`  and ${r.gaps.length - 8} more (bbyu gaps)`] : [])]
}

/** The report as text: five parts in order; every line about the suite says whether it is static, measured or not measured. */
export function formatTriage(r: TriageReport, now = Date.now()): string {
  return [`bbyu triage: ${path.basename(r.root)} (static pass ${r.static.seconds.toFixed(1)} s)`, '', ...found(r, now), '', ...matrix(r), '', ...risk(r), '', ...next(r), '', ...gaps(r), ...hint(r)].join('\n') + '\n'
}

export async function triageCommand({ args, root, io, deps }: { args: Args; root: string; io: Io; deps?: TriageOptions }): Promise<number> {
  const run = args.flag('--run')
  const withSelftest = args.flag('--selftest')
  const json = args.flag('--json')
  const out = args.opt('--out')
  if (args.positionals().length) throw new UsageError('triage takes no arguments')
  // .bbyu/ is all triage writes; keep it out of git like init does.
  excludeLocally(root)
  const r = await triage(root, { ...deps, run, selftest: withSelftest })
  const text = formatTriage(r)
  if (out) writeFileSync(path.resolve(root, out), text)
  io.out(json ? JSON.stringify(r, null, 2) + '\n' : out ? `wrote ${out}\n` : text)
  return 0
}
