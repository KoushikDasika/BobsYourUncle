import type { TestStatus } from '../core/model.js'

/** Fingerprint axes (PLAN 4.1). */
export type AxisId = 'K' | 'R' | 'O' | 'F' | 'P' | 'L'

export const AXIS_NAMES: Record<AxisId, string> = { K: 'kills', R: 'replay', O: 'outcomes', F: 'flakes', P: 'pollution', L: 'lint' }

/** One repetition's outcome per test, keyed by `testKey`. */
export type Outcomes = Map<string, TestStatus>

export interface ArmObservation {
  /** Outcomes of every repetition of the arm, cold run included. */
  reps: Outcomes[]
}

export interface AxisContext {
  suite: string
  a: ArmObservation
  b: ArmObservation
}

export interface AxisResult {
  axis: AxisId
  name: string
  required: boolean
  measured: boolean
  /** Meaningful only when measured: true means arm B is no worse than A on this axis. */
  ok: boolean
  summary: string
  /** Items that broke the rule, for the report (lost mutants, changed tests…). */
  items: string[]
  data?: Record<string, unknown>
}

export interface Axis {
  id: AxisId
  evaluate(ctx: AxisContext): AxisResult
}

export function testKey(file: string, name: string, project = ''): string {
  return project ? `${file} › ${name} [${project}]` : `${file} › ${name}`
}

const norm = (s: TestStatus) => (s === 'error' ? 'failed' : s)

/** Each test's statuses across an arm's repetitions. */
function statuses(arm: ArmObservation): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const rep of arm.reps) {
    for (const [k, s] of rep) {
      const set = out.get(k) ?? new Set<string>()
      set.add(norm(s))
      out.set(k, set)
    }
  }
  return out
}

/** Tests that both passed and failed across one arm's repetitions. */
export function flakySet(arm: ArmObservation): string[] {
  return [...statuses(arm)].filter(([, s]) => s.has('passed') && s.has('failed')).map(([k]) => k).sort()
}

/** O: every test present in both arms keeps its outcome. Flaky tests belong to F. */
export const outcomesAxis: Axis = {
  id: 'O',
  evaluate({ a, b }) {
    const sa = statuses(a)
    const sb = statuses(b)
    const flaky = new Set([...flakySet(a), ...flakySet(b)])
    const shared = [...sa.keys()].filter((k) => sb.has(k)).sort()
    const changed: string[] = []
    for (const k of shared) {
      if (flaky.has(k)) continue
      const x = [...sa.get(k)!].join('/')
      const y = [...sb.get(k)!].join('/')
      if (x !== y) changed.push(`${k}: ${x} → ${y}`)
    }
    const added = [...sb.keys()].filter((k) => !sa.has(k)).sort()
    const removed = [...sa.keys()].filter((k) => !sb.has(k)).sort()
    const measured = a.reps.length > 0 && b.reps.length > 0
    return {
      axis: 'O',
      name: AXIS_NAMES.O,
      required: true,
      measured,
      ok: measured && changed.length === 0,
      summary: `${shared.length} tests in both arms, ${changed.length} changed outcome; ${added.length} added, ${removed.length} removed`,
      items: changed,
      data: { shared: shared.length, changed, added, removed },
    }
  },
}

/** F: arm B has no more flaky tests than arm A. */
export const flakesAxis: Axis = {
  id: 'F',
  evaluate({ a, b }) {
    const fa = flakySet(a)
    const fb = flakySet(b)
    const measured = a.reps.length >= 2 && b.reps.length >= 2
    const fresh = fb.filter((k) => !fa.includes(k))
    return {
      axis: 'F',
      name: AXIS_NAMES.F,
      required: true,
      measured,
      ok: measured && fb.length <= fa.length,
      summary: measured ? `A ${fa.length} flaky, B ${fb.length} flaky` : 'needs at least two repetitions per arm',
      items: fb.length > fa.length ? fresh.map((k) => `${k}: flaky in B`) : [],
      data: { a: fa, b: fb },
    }
  },
}

/** An axis that bbyu cannot measure yet for this experiment. */
export function unmeasuredAxis(id: AxisId, required: boolean, why: string): Axis {
  return { id, evaluate: () => ({ axis: id, name: AXIS_NAMES[id], required, measured: false, ok: false, summary: why, items: [] }) }
}
