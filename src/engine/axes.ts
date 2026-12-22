import type { TestStatus } from '../core/model.js'
import { detectionFloor, fisherUpper } from '../core/stats.js'

/** Fingerprint axes (PLAN 4.1). */
export type AxisId = 'K' | 'R' | 'O' | 'F' | 'P' | 'L'

export const AXIS_NAMES: Record<AxisId, string> = { K: 'kills', R: 'replay', O: 'outcomes', F: 'flakes', P: 'pollution', L: 'lint' }

/** One repetition's outcome per test, keyed by `testKey`. */
export type Outcomes = Map<string, TestStatus>

export interface ArmObservation {
  /** Outcomes of every repetition of the arm, cold run and flake repetitions included. */
  reps: Outcomes[]
  /** Tests that failed and then passed on a retry inside one repetition. */
  retried?: ReadonlySet<string>
  /** Tests the flake record has as flaky on this arm's tree and variant. */
  recorded?: ReadonlySet<string>
  /** Tests a valid quarantine in this arm covers: left out of O, and listed. */
  quarantined?: ReadonlySet<string>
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
  /** Why an unmeasured axis was not measured, in bbyu's words (`not-run`, `mutate-error`…): the gap record's key. */
  code?: string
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
export function mixedSet(arm: ArmObservation): string[] {
  return [...statuses(arm)].filter(([, s]) => s.has('passed') && s.has('failed')).map(([k]) => k).sort()
}

/** Why each test is flaky for an arm: mixed outcomes across repetitions, a pass on a retry, or the flake record for its tree. */
export function flakyReasons(arm: ArmObservation): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const add = (k: string, why: string) => out.set(k, [...(out.get(k) ?? []), why])
  for (const k of mixedSet(arm)) add(k, 'mixed outcomes')
  for (const k of arm.retried ?? []) add(k, 'passed on a retry')
  for (const k of arm.recorded ?? []) add(k, 'in the flake record for this tree')
  return new Map([...out].sort((x, y) => (x[0] < y[0] ? -1 : 1)))
}

/** Tests flaky for an arm, sorted. */
export function flakySet(arm: ArmObservation): string[] {
  return [...flakyReasons(arm).keys()]
}

/** O: every test present in both arms keeps its outcome. Flaky tests belong to F; quarantined ones are listed, not compared. */
export const outcomesAxis: Axis = {
  id: 'O',
  evaluate({ a, b }) {
    const sa = statuses(a)
    const sb = statuses(b)
    const flaky = new Set([...flakySet(a), ...flakySet(b)])
    const held = new Set([...(a.quarantined ?? []), ...(b.quarantined ?? [])])
    const shared = [...sa.keys()].filter((k) => sb.has(k)).sort()
    const quarantined = shared.filter((k) => held.has(k))
    const changed: string[] = []
    for (const k of shared) {
      if (flaky.has(k) || held.has(k)) continue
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
      summary: `${shared.length} tests in both arms, ${changed.length} changed outcome; ${added.length} added, ${removed.length} removed${quarantined.length ? `; ${quarantined.length} quarantined, not compared: ${quarantined.join(', ')}` : ''}`,
      items: changed,
      data: { shared: shared.length, changed, added, removed, quarantined },
    }
  },
}

/** The fewest repetitions per arm F is measured from: fewer would only show a test that flips more often than not (floor 52.7% at four). */
export const MIN_FLAKE_REPS = 5

/** An F result that more repetitions would settle: a test seen flaky in B only, without the evidence that it is new. */
export const UNPROVEN = 'flake-unproven'

/** How often a test failed over an arm's repetitions, among those that ran it. */
function failures(arm: ArmObservation, key: string): { failed: number; ran: number } {
  let failed = 0
  let ran = 0
  for (const rep of arm.reps) {
    const s = rep.get(key)
    if (s === undefined) continue
    ran++
    if (norm(s) === 'failed') failed++
  }
  return { failed, ran }
}

/**
 * F (docs/FLAKINESS.md 10): arm B has no flaky test that arm A lacks. A test
 * the change adds is a loss if it is flaky. A test both arms run, seen flaky
 * in B only, is a loss when B fails it significantly more often than A
 * (Fisher's exact test, one-sided, 0.05): seen once in B and never in A over a
 * handful of runs is as likely an old flake A's runs missed. Without that
 * evidence the axis is not measured and the verdict inconclusive, never a
 * pass, so trading one flaky test for another still does not pass. The
 * detection floor is the flip rate the repetitions run would have shown with
 * 95% probability; a lower one may hide in either arm.
 */
export const flakesAxis: Axis = {
  id: 'F',
  evaluate({ a, b }) {
    const ra = flakyReasons(a)
    const rb = flakyReasons(b)
    const reps = Math.min(a.reps.length, b.reps.length)
    const fresh = [...rb.keys()].filter((k) => !ra.has(k))
    const fixed = [...ra.keys()].filter((k) => !rb.has(k))
    const floor = detectionFloor(reps)
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`
    const data = { a: [...ra.keys()], b: [...rb.keys()], new: fresh, fixed, floor, reps }
    const base = { axis: 'F' as const, name: AXIS_NAMES.F, required: true }
    if (reps < MIN_FLAKE_REPS) {
      const why = reps < 2 ? `needs at least ${MIN_FLAKE_REPS} repetitions per arm` : `${reps} repetitions per arm would only show a flip rate above ${pct(floor)}; F needs ${MIN_FLAKE_REPS} (--reps or --flake-reps)`
      return { ...base, measured: false, ok: false, summary: why, items: fresh.map((k) => `${k}: flaky in B, not in A (${rb.get(k)!.join(', ')})`), data, code: 'too-few-repetitions' }
    }
    // A flake known only by a retry or the flake record has no count: one event.
    const evidence = fresh.map((k) => {
      const fb = failures(b, k)
      const fa = failures(a, k)
      // A test only B has is the change's own: its flake is new, whatever A's runs showed.
      const p = fa.ran ? fisherUpper(Math.max(fb.failed, 1), Math.max(fb.ran, 1), fa.failed, fa.ran) : 0
      const counts = `failed ${fb.failed} of ${fb.ran} in B, ${fa.ran ? `${fa.failed} of ${fa.ran} in A` : 'not in A'}`
      return { key: k, p, text: `${k}: flaky in B, not in A (${rb.get(k)!.join(', ')}; ${counts})` }
    })
    const proven = evidence.filter((e) => e.p < 0.05)
    const summary = `A ${ra.size} flaky, B ${rb.size} flaky; ${fresh.length} new in B, ${fixed.length} fixed; over ${reps} repetitions per arm a flip rate above ${pct(floor)} (floor ${floor.toFixed(3)}) would have shown`
    if (proven.length) return { ...base, measured: true, ok: false, summary, items: proven.map((e) => e.text), data }
    if (evidence.length) {
      const why = `${evidence.length} test${evidence.length === 1 ? '' : 's'} seen flaky in B only, not shown to be new: ${evidence.map((e) => e.text).join('; ')}. More repetitions would tell (--flake-reps)`
      return { ...base, measured: false, ok: false, summary: why, items: evidence.map((e) => e.text), data, code: UNPROVEN }
    }
    return { ...base, measured: true, ok: true, summary, items: [], data }
  },
}

/** An axis that bbyu cannot measure yet for this experiment; `code` says why in bbyu's words. */
export function unmeasuredAxis(id: AxisId, required: boolean, why: string, code?: string): Axis {
  return { id, evaluate: () => ({ axis: id, name: AXIS_NAMES[id], required, measured: false, ok: false, summary: why, items: [], ...(code ? { code } : {}) }) }
}
