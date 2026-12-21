/**
 * The kill matrix (PLAN 4.6, 5): every mapped test against every sampled
 * mutant, with no early stop. From it, what each test is worth: its kills, the
 * mutants only it kills, unique kills per second, its place in a greedy cover
 * by marginal kills per second, the budget curve, and dead-weight seconds.
 *
 * `analyseMatrix` is pure. A dead-weight test is reported as advisory: it adds
 * no kill in the sampled set, which says to look at it, not to drop it.
 */

export interface MatrixTest {
  id: number
  label: string
  /** Seconds per run (median of recent runs). */
  seconds: number
}

export interface MatrixMutant {
  key: string
  /** Killed (or timed out) on the mutant. */
  killed: boolean
  /** Tests that passed on the unmutated tree and failed on the mutant. */
  killers: number[]
  /** Tests that ran against the mutant. */
  ran: number[]
}

export interface TestValue {
  id: number
  label: string
  seconds: number
  kills: number
  unique: number
  uniquePerSecond: number
  /** Mutants it adds in the greedy cover, in the order the cover picks tests. */
  marginal: number
  /** 1-based place in the greedy cover; null for a test that adds nothing. */
  rank: number | null
}

export interface BudgetPoint {
  /** Share of the matrix's test time, 0..1. */
  budget: number
  /** Seconds of the greedy prefix that fits the budget. */
  seconds: number
  /** Share of credited kills that prefix keeps, 0..1; null when nothing was killed. */
  kept: number | null
}

export interface MatrixReport {
  mutants: number
  killed: number
  survived: number
  /** Killed with no test to credit (a timeout or a run that failed without a report). */
  uncredited: number
  /** Killed over killed plus survived, 0..1. */
  score: number
  subsuming: {
    /** Classes of killed mutants with the same kill set, none of whose kill set strictly contains another's. */
    classes: string[][]
    /** Subsuming classes over subsuming classes plus survivors, 0..1. */
    score: number
  }
  /** Greedy order first, then the tests that add nothing, slowest first. */
  tests: TestValue[]
  curve: BudgetPoint[]
  deadWeight: { tests: number; seconds: number }
}

export const BUDGETS = [0.25, 0.5, 0.75]
/** A floor for per-second ratios, so a test reported at 0 s does not divide by zero. */
const MIN_SECONDS = 0.001

const setKey = (s: Set<number>) => [...s].sort((a, b) => a - b).join(',')
const isSubset = (a: Set<number>, b: Set<number>) => a.size <= b.size && [...a].every((x) => b.has(x))
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Dynamic subsumption: group killed mutants by kill set, keep the groups whose set has no strict subset among the others. */
export function subsumingClasses(mutants: { key: string; killers: Set<number> }[]): string[][] {
  const groups = new Map<string, { set: Set<number>; keys: string[] }>()
  for (const m of mutants) {
    if (!m.killers.size) continue
    const k = setKey(m.killers)
    const g = groups.get(k) ?? { set: m.killers, keys: [] }
    g.keys.push(m.key)
    groups.set(k, g)
  }
  const all = [...groups.values()]
  return all
    .filter((g) => !all.some((o) => o !== g && o.set.size < g.set.size && isSubset(o.set, g.set)))
    .map((g) => g.keys.sort(cmp))
    .sort((a, b) => cmp(a[0]!, b[0]!))
}

/** Pick tests by most new kills per second; ties go to more new kills, then fewer seconds, then the label. */
function greedy(tests: MatrixTest[], killsOf: Map<number, Set<string>>): { id: number; marginal: number }[] {
  const left = new Set([...killsOf.values()].flatMap((s) => [...s]))
  const pool = [...tests]
  const order: { id: number; marginal: number }[] = []
  while (left.size && pool.length) {
    let best: { t: MatrixTest; n: number } | null = null
    for (const t of pool) {
      const n = [...(killsOf.get(t.id) ?? [])].filter((k) => left.has(k)).length
      if (!n) continue
      if (!best) {
        best = { t, n }
        continue
      }
      const a = n * Math.max(best.t.seconds, MIN_SECONDS)
      const b = best.n * Math.max(t.seconds, MIN_SECONDS)
      if (a > b || (a === b && (n > best.n || (n === best.n && (t.seconds < best.t.seconds || (t.seconds === best.t.seconds && cmp(t.label, best.t.label) < 0)))))) best = { t, n }
    }
    if (!best) break
    pool.splice(pool.indexOf(best.t), 1)
    for (const k of killsOf.get(best.t.id) ?? []) left.delete(k)
    order.push({ id: best.t.id, marginal: best.n })
  }
  return order
}

export function analyseMatrix(tests: MatrixTest[], mutants: MatrixMutant[]): MatrixReport {
  const ran = new Set(mutants.flatMap((m) => m.ran))
  const exercised = tests.filter((t) => ran.has(t.id))
  const killers = mutants.map((m) => ({ key: m.key, killed: m.killed, killers: new Set(m.killers.filter((id) => ran.has(id))) }))
  const killed = killers.filter((m) => m.killed)
  const credited = killed.filter((m) => m.killers.size)
  const survived = mutants.length - killed.length

  const killsOf = new Map<number, Set<string>>(exercised.map((t) => [t.id, new Set<string>()]))
  for (const m of credited) for (const id of m.killers) killsOf.get(id)?.add(m.key)
  const uniqueOf = new Map<number, number>()
  for (const m of credited) if (m.killers.size === 1) uniqueOf.set([...m.killers][0]!, (uniqueOf.get([...m.killers][0]!) ?? 0) + 1)

  const order = greedy(exercised, killsOf)
  const rankOf = new Map(order.map((o, i) => [o.id, { rank: i + 1, marginal: o.marginal }]))
  const value = (t: MatrixTest): TestValue => {
    const unique = uniqueOf.get(t.id) ?? 0
    const r = rankOf.get(t.id)
    return { id: t.id, label: t.label, seconds: t.seconds, kills: killsOf.get(t.id)?.size ?? 0, unique, uniquePerSecond: unique / Math.max(t.seconds, MIN_SECONDS), marginal: r?.marginal ?? 0, rank: r?.rank ?? null }
  }
  const byId = new Map(exercised.map((t) => [t.id, t]))
  const chosen = order.map((o) => value(byId.get(o.id)!))
  const idle = exercised.filter((t) => !rankOf.has(t.id)).map(value).sort((a, b) => b.seconds - a.seconds || cmp(a.label, b.label))

  const total = exercised.reduce((s, t) => s + t.seconds, 0)
  const curve = BUDGETS.map((budget) => {
    let seconds = 0
    let covered = 0
    for (const t of chosen) {
      if (seconds + t.seconds > budget * total + 1e-9) break
      seconds += t.seconds
      covered += t.marginal
    }
    return { budget, seconds, kept: credited.length ? covered / credited.length : null }
  })

  const classes = subsumingClasses(credited)
  return {
    mutants: mutants.length,
    killed: killed.length,
    survived,
    uncredited: killed.length - credited.length,
    score: killed.length + survived ? killed.length / (killed.length + survived) : 0,
    subsuming: { classes, score: classes.length + survived ? classes.length / (classes.length + survived) : 0 },
    tests: [...chosen, ...idle],
    curve,
    deadWeight: { tests: idle.length, seconds: idle.reduce((s, t) => s + t.seconds, 0) },
  }
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`
const secs = (x: number) => `${x.toFixed(2)} s`

/** The advisory line for a test that adds no kill in the sampled set. */
export function deadWeightMessage(t: TestValue): string {
  return t.kills
    ? `\`${t.label}\` adds no kill in the sampled mutant set: every mutant it kills, a test earlier in the cover kills too (${secs(t.seconds)} per run).`
    : `\`${t.label}\` kills none of the sampled mutants it ran against (${secs(t.seconds)} per run).`
}

export const DEAD_WEIGHT_FIX = 'Advisory: sample more mutants, or check what the test asserts that the others do not, before you change it; merging it into a test that runs the same setup keeps its checks.'

const curveText = (curve: BudgetPoint[]) => curve.map((p) => `${Math.round(p.budget * 100)}% of the time keeps ${p.kept === null ? 'n/a' : pct(p.kept)} of kills`).join('; ')

export function formatMatrix(r: MatrixReport, head: string, top = 20): string {
  const L: string[] = [head]
  L.push(`  ${r.killed} killed${r.uncredited ? ` (${r.uncredited} with no test to credit)` : ''}, ${r.survived} survived; score ${pct(r.score)}`)
  const n = r.subsuming.classes.length
  L.push(`  subsuming mutants: ${n} class${n === 1 ? '' : 'es'} of ${r.killed - r.uncredited} credited kills; score on them ${pct(r.subsuming.score)}`)
  if (r.tests.length) {
    L.push('  tests in greedy order (most new kills per second first):')
    L.push(`    ${'rank'.padStart(4)} ${'seconds'.padStart(8)} ${'kills'.padStart(5)} ${'unique'.padStart(6)} ${'unique/s'.padStart(9)} ${'adds'.padStart(4)}  test`)
    for (const t of r.tests.slice(0, top)) {
      L.push(`    ${(t.rank === null ? '-' : String(t.rank)).padStart(4)} ${t.seconds.toFixed(2).padStart(8)} ${String(t.kills).padStart(5)} ${String(t.unique).padStart(6)} ${t.uniquePerSecond.toFixed(2).padStart(9)} ${String(t.marginal).padStart(4)}  ${t.label}`)
    }
    if (r.tests.length > top) L.push(`    … ${r.tests.length - top} more (--json)`)
  }
  L.push('  budget curve: ' + curveText(r.curve))
  L.push(`  dead weight: ${r.deadWeight.tests} test${r.deadWeight.tests === 1 ? '' : 's'}, ${secs(r.deadWeight.seconds)} per run add no kill in the sampled set`)
  for (const t of r.tests.filter((x) => x.rank === null).slice(0, top)) L.push(`    dead-weight (advisory): ${deadWeightMessage(t)}`)
  return L.join('\n') + '\n'
}

/**
 * The `bbyu suite ledger --value` section: kills, unique kills, unique kills per second
 * and marginal kills for the ledger's slowest tests, then the curve and dead weight.
 */
export function formatValue(r: (MatrixReport & { setId: number }) | null, slowest: { file: string; case: string; project: string }[], top = 10): string {
  if (!r) return '  value: no kill matrix yet (bbyu quality mutate --matrix)\n'
  const L = [`  value (kill matrix, set #${r.setId}, ${r.mutants} mutants): subsuming score ${pct(r.subsuming.score)}, raw score ${pct(r.score)}`]
  const byLabel = new Map(r.tests.map((t) => [t.label, t]))
  const rows = slowest.map((t) => byLabel.get(`${t.file} › ${t.case}${t.project ? ` [${t.project}]` : ''}`)).filter((t): t is TestValue => !!t)
  if (rows.length) {
    L.push(`    ${'seconds'.padStart(8)} ${'kills'.padStart(5)} ${'unique'.padStart(6)} ${'unique/s'.padStart(9)} ${'adds'.padStart(4)}  slowest tests`)
    for (const t of rows.slice(0, top)) L.push(`    ${t.seconds.toFixed(2).padStart(8)} ${String(t.kills).padStart(5)} ${String(t.unique).padStart(6)} ${t.uniquePerSecond.toFixed(2).padStart(9)} ${String(t.marginal).padStart(4)}  ${t.label}`)
  }
  L.push('    budget curve: ' + curveText(r.curve))
  L.push(`    dead weight: ${r.deadWeight.tests} test${r.deadWeight.tests === 1 ? '' : 's'}, ${secs(r.deadWeight.seconds)} per run`)
  for (const t of r.tests.filter((x) => x.rank === null).slice(0, top)) L.push(`    dead-weight (advisory): ${deadWeightMessage(t)}`)
  return L.join('\n') + '\n'
}
