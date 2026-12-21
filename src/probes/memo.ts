/**
 * `bbyu probe memo` (PLAN 6.3, `repeated-setup`): cases that compute the same
 * deterministic result, each paying for it again.
 *
 * Config `probe.memo` names GDScript functions (`path/to/script.gd:function`,
 * relative to the suite's cwd). In a scratch worktree each one is renamed and
 * wrapped by a function of the same signature that times the call and hands a
 * hash of its arguments and of its result to `gdunit_memo_hook.gd`, a GdUnit4
 * session hook registered there through `override.cfg`. The project is never
 * changed and no test refers to either helper.
 *
 * One run of the suite then shows, per function and argument hash, which
 * cases made the call. Two or more cases with the same arguments and the same
 * result are a measured `repeated-setup` finding with the seconds computing it
 * once would save. The same arguments giving different results mean the
 * function is not deterministic, and nothing is reported for it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BbyuConfig } from '../core/config.js'
import { parseSource } from '../lang/source.js'
import type { Node } from '../lang/treesitter.js'
import { runSuite } from '../runners/run.js'
import { removeWorktree } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { outcomes, probeFix, ProbeError, recordMeasured, saveProbe, type MeasuredFinding, type Outcome } from './common.js'
import { gdunitHookTree, matchTest, type HelperTest } from './pollution.js'

export const GDUNIT_MEMO_HOOK = fileURLToPath(new URL('../../src/probes/gdunit_memo_hook.gd', import.meta.url))

/** One wrapped call, as the hook writes it. */
export interface MemoCall {
  test: HelperTest | null
  /** The `probe.memo` entry. */
  fn: string
  input: number
  output: number
  usec: number
}

export interface RepeatedSetup {
  fn: string
  /** Argument hashes more than one case computed. */
  inputs: number
  /** The cases that recomputed them, by label. */
  cases: string[]
  calls: number
  /** Time in those calls. */
  seconds: number
  /** Time computing each result once would save. */
  saved: number
  finding?: string
}

export interface MemoReport {
  suite: string
  runs: number[]
  functions: string[]
  calls: number
  repeated: RepeatedSetup[]
  /** Functions whose same arguments gave different results in one run. */
  nondeterministic: string[]
  /** Calls whose test bbyu could not match to the report. */
  unmatched: number
}

const WRAPPED = '__bbyu_orig_'

/** Parameter names of a GDScript `parameters` node, in order. */
function paramNames(params: Node): string[] {
  return params.namedChildren.filter((p): p is Node => !!p && p.type !== 'comment').map((p) => (p.type === 'identifier' ? p.text : (p.namedChildren.find((c) => c?.type === 'identifier')?.text ?? '')))
}

/** The indentation one level of the script uses: a tab, or its first indented line's spaces. */
function indentUnit(text: string): string {
  return /^(\t| +)\S/m.exec(text)?.[1] ?? '\t'
}

/**
 * The script with `fn` renamed and a wrapper of the same signature appended:
 * it times the original and passes the `key`, a hash of the arguments and of
 * the result, and the microseconds to the Callable in Engine meta `bbyu_memo`.
 */
export async function wrapMemo(script: string, text: string, fn: string, key: string): Promise<string> {
  const file = await parseSource(script, text)
  if (!file) throw new ProbeError(`probe.memo: cannot parse ${script}`)
  const def = file.root.namedChildren.find((n) => n?.type === 'function_definition' && n.childForFieldName('name')?.text === fn)
  if (!def) throw new ProbeError(`probe.memo: ${script} has no top-level func ${fn}`)
  const name = def.childForFieldName('name')!
  const params = def.childForFieldName('parameters')!
  const ret = def.childForFieldName('return_type') ?? def.namedChildren.find((c) => c?.type === 'type') ?? null
  if (/\.\.\./.test(params.text)) throw new ProbeError(`probe.memo: ${script}:${fn} takes variadic arguments, which the wrapper cannot pass on`)
  const names = paramNames(params).join(', ')
  const isVoid = ret?.text === 'void'
  const i = indentUnit(text)
  const isStatic = def.namedChildren.some((c) => c?.type === 'static_keyword')
  const wrapper = [
    `${isStatic ? 'static ' : ''}func ${fn}${params.text}${ret ? ` -> ${ret.text}` : ''}:`,
    `${i}var __bbyu_t := Time.get_ticks_usec()`,
    `${i}${isVoid ? '' : 'var __bbyu_r: Variant = '}${WRAPPED}${fn}(${names})`,
    `${i}if Engine.has_meta("bbyu_memo"):`,
    `${i}${i}var __bbyu_cb: Callable = Engine.get_meta("bbyu_memo")`,
    `${i}${i}__bbyu_cb.call(${JSON.stringify(key)}, var_to_str([${names}]).hash(), ${isVoid ? '0' : 'var_to_str(__bbyu_r).hash()'}, Time.get_ticks_usec() - __bbyu_t)`,
    ...(isVoid ? [] : [`${i}return __bbyu_r`]),
  ]
  const renamed = text.slice(0, name.startIndex) + WRAPPED + fn + text.slice(name.endIndex)
  return `${renamed.replace(/\n*$/, '\n')}\n\n${wrapper.join('\n')}\n`
}

/** The calls the hook wrote; null when it did not load. */
export function readMemo(file: string): MemoCall[] | null {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as MemoCall | { loaded: string })
  if (!lines.some((l) => 'loaded' in l)) return null
  return lines.filter((l): l is MemoCall => !('loaded' in l))
}

interface Group {
  outputs: Set<number>
  byCase: Map<string, { calls: number; usec: number; cheapest: number }>
}

/** Per function and argument hash, the cases that made the call; repeated when two or more cases got one result. */
export function repeatedSetup(calls: MemoCall[], tests: Outcome[]): { repeated: RepeatedSetup[]; nondeterministic: string[]; unmatched: number } {
  const groups = new Map<string, Map<number, Group>>()
  let unmatched = 0
  for (const c of calls) {
    const t = c.test ? matchTest(tests, c.test) : null
    if (!t) {
      unmatched++
      continue
    }
    const byInput = groups.get(c.fn) ?? new Map<number, Group>()
    groups.set(c.fn, byInput)
    const g = byInput.get(c.input) ?? { outputs: new Set(), byCase: new Map() }
    byInput.set(c.input, g)
    g.outputs.add(c.output)
    const k = g.byCase.get(t.label) ?? { calls: 0, usec: 0, cheapest: Infinity }
    g.byCase.set(t.label, { calls: k.calls + 1, usec: k.usec + c.usec, cheapest: Math.min(k.cheapest, c.usec) })
  }
  const repeated: RepeatedSetup[] = []
  const nondeterministic: string[] = []
  for (const [fn, byInput] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if ([...byInput.values()].some((g) => g.outputs.size > 1)) {
      nondeterministic.push(fn)
      continue
    }
    const shared = [...byInput.values()].filter((g) => g.byCase.size > 1)
    if (!shared.length) continue
    const cases = new Set<string>()
    let usec = 0
    let saved = 0
    let n = 0
    for (const g of shared) {
      const per = [...g.byCase.values()]
      const total = per.reduce((a, x) => a + x.usec, 0)
      usec += total
      saved += total - Math.min(...per.map((x) => x.cheapest))
      n += per.reduce((a, x) => a + x.calls, 0)
      for (const label of g.byCase.keys()) cases.add(label)
    }
    repeated.push({ fn, inputs: shared.length, cases: [...cases].sort(), calls: n, seconds: usec / 1e6, saved: saved / 1e6 })
  }
  return { repeated, nondeterministic, unmatched }
}

const secs = (s: number) => (s >= 0.1 ? s.toFixed(2) : s.toFixed(3))

function toFinding(sc: BbyuConfig['suites'][string], r: RepeatedSetup): MeasuredFinding {
  const [script, fn] = [r.fn.slice(0, r.fn.lastIndexOf(':')), r.fn.slice(r.fn.lastIndexOf(':') + 1)]
  const file = path.posix.join(sc.cwd === '.' ? '' : sc.cwd, script)
  return {
    rule: 'repeated-setup',
    subject: r.fn,
    file,
    severity: 'low',
    message: `\`${fn}()\` in ${file} computed the same result for ${r.cases.length} cases (${r.inputs} input${r.inputs === 1 ? '' : 's'}, ${r.calls} calls): computing each once would save ${secs(r.saved)} s a run`,
    fix: probeFix(sc, 'once', 'Compute the result once per suite and share it read-only.'),
  }
}

export async function probeMemo(root: string, store: Store, config: BbyuConfig, suite: string): Promise<MemoReport> {
  const sc = config.suites[suite]
  if (sc.runner !== 'gdunit4') throw new ProbeError(`probe memo records GDScript calls: suite ${suite} runs ${sc.runner}, not gdunit4`)
  const memo = config.probe.memo
  if (!memo.length) throw new ProbeError('probe memo needs probe.memo in config: the functions to record, as path/to/script.gd:function relative to the suite cwd')
  const dir = path.join(root, '.bbyu', 'probes', `memo-${Date.now()}-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const out = path.join(dir, 'memo.jsonl')
  const scripts = new Map<string, string[]>()
  for (const m of memo) {
    const at = m.lastIndexOf(':')
    scripts.set(m.slice(0, at), [...(scripts.get(m.slice(0, at)) ?? []), m.slice(at + 1)])
  }
  for (const s of scripts.keys()) if (!existsSync(path.join(root, sc.cwd, s))) throw new ProbeError(`probe.memo: no script ${path.posix.join(sc.cwd, s)}`)
  const tree = gdunitHookTree(root, sc, `probe-memo-${suite.replace(/[^A-Za-z0-9._-]/g, '')}`, GDUNIT_MEMO_HOOK, 'memo')
  try {
    for (const [script, fns] of scripts) {
      const abs = path.join(tree, sc.cwd, script)
      let text = readFileSync(abs, 'utf8')
      for (const fn of fns) text = await wrapMemo(script, text, fn, `${script}:${fn}`)
      writeFileSync(abs, text)
    }
    const r = await runSuite(root, config, suite, store, { purpose: 'probe', tree, env: { BBYU_MEMO_OUT: out } })
    if (r.status === 'timeout' || r.status === 'error') throw new ProbeError(`the memo run ${r.status === 'timeout' ? 'timed out' : `produced no report (${r.reportError})`}; see ${r.reportDir}/output.log`)
    const calls = readMemo(out)
    if (!calls) throw new ProbeError(`the GdUnit4 memo hook did not load (GdUnit4 5.1 or later registers session hooks); see ${r.reportDir}/output.log`)
    const found = repeatedSetup(calls, [...outcomes(store, r.runId).values()])
    const ids = recordMeasured(store, suite, ['repeated-setup'], found.repeated.map((x) => toFinding(sc, x)))
    const report: MemoReport = { suite, runs: [r.runId], functions: memo, calls: calls.length, ...found, repeated: found.repeated.map((x, i) => ({ ...x, finding: ids[i]!.id })) }
    saveProbe(store, 'memo', suite, report)
    return report
  } finally {
    removeWorktree(root, tree)
  }
}

export function formatMemo(r: MemoReport): string {
  const L = [`${r.suite}: memo probe: ${r.calls} calls to ${r.functions.length} function${r.functions.length === 1 ? '' : 's'} in ${r.runs.length} run`]
  if (!r.repeated.length) L.push('  no case recomputed a result another case had')
  for (const x of r.repeated) L.push(`  ${x.finding} repeated-setup ${x.fn}: ${x.cases.length} cases, ${x.inputs} input${x.inputs === 1 ? '' : 's'}, ${secs(x.seconds)} s in ${x.calls} calls; once each would save ${secs(x.saved)} s`)
  for (const fn of r.nondeterministic) L.push(`  ${fn}: the same arguments gave different results, so it is not reported`)
  if (r.unmatched) L.push(`  ${r.unmatched} call${r.unmatched === 1 ? '' : 's'} named a test bbyu could not match to the report`)
  return L.join('\n') + '\n'
}
