import path from 'node:path'
import { note } from '../core/progress.js'
import type { BbyuConfig } from '../core/config.js'
import type { Axis, AxisResult } from '../engine/axes.js'
import { AXIS_NAMES } from '../engine/axes.js'
import type { Store } from '../store/db.js'
import { codeHash, freezeSet, loadMutants, type MutantSet } from './generate.js'
import type { Mutant } from './model.js'
import { isKill, runKills, storedKills, testLabels, treeContext, type KillResult } from './run.js'

export interface ArmSource {
  label: 'A' | 'B'
  ref: string | null
  variant: string | null
  /** A checked-out copy of the arm, to hash and to build the mutant set from. */
  tree: string
  config: BbyuConfig
}

export interface KillsForArm {
  set: MutantSet
  context: string
  results: Map<string, KillResult>
}

/** Imported sets (Stryker, Muex) whose referenced files are unchanged in `cwd`, newest first per engine. */
export function applicableImports(store: Store, suite: string, cwd: string): { setId: number; engine: string; context: string; mutants: Mutant[] }[] {
  const sets = store.db.prepare("SELECT id, engine, tree_hash FROM mutant_sets WHERE suite=? AND engine IN ('stryker','muex') ORDER BY id DESC").all(suite) as { id: number; engine: string; tree_hash: string }[]
  const out: { setId: number; engine: string; context: string; mutants: Mutant[] }[] = []
  const engines = new Set<string>()
  for (const s of sets) {
    if (engines.has(s.engine)) continue
    const mutants = loadMutants(store, Number(s.id)).filter((m) => m.start >= 0)
    const files = [...new Set(mutants.map((m) => m.file))]
    let hash: string
    try {
      hash = codeHash(cwd, files)
    } catch {
      continue
    }
    if (hash !== s.tree_hash) continue
    const ctx = store.db.prepare("SELECT DISTINCT k.context FROM kills k JOIN mutants m ON m.id = k.mutant_id WHERE m.set_id=? AND k.context LIKE 'import:%' LIMIT 1").get(s.id) as { context: string } | undefined
    if (!ctx) continue
    engines.add(s.engine)
    out.push({ setId: Number(s.id), engine: s.engine, context: ctx.context, mutants })
  }
  return out
}

const waived = (store: Store, setId: number) =>
  new Set((store.db.prepare('SELECT key FROM mutants WHERE set_id=? AND waived_reason IS NOT NULL').all(setId) as { key: string }[]).map((r) => r.key))

/** Arm A's kills on the frozen set: reuse stored results for the same tree and variant, run the rest. */
export async function killsForArm(root: string, store: Store, suite: string, arm: ArmSource, opts: { cap: number; seed: number; since?: string[] }): Promise<KillsForArm> {
  const sc = arm.config.suites[suite]
  const cwd = path.join(arm.tree, sc.cwd)
  const set = await freezeSet(store, suite, cwd, sc, opts)
  const context = treeContext(arm.tree, sc.cwd, arm.variant)
  const known = storedKills(store, set.id, context)
  const skip = waived(store, set.id)
  const todo = set.mutants.filter((m) => !known.has(m.id) && !skip.has(m.id))
  if (todo.length) note(`kills: ${todo.length} mutant${todo.length === 1 ? '' : 's'} to run`)
  if (todo.length) await runKills(root, store, { suite, config: arm.config, ref: arm.ref, variant: arm.variant, setId: set.id, mutants: todo, context })
  const live = loadMutants(store, set.id).filter((m) => !skip.has(m.id))
  const stored = storedKills(store, set.id, context)
  const results = new Map<string, KillResult>()
  for (const m of live) {
    const k = stored.get(m.id)
    if (k) results.set(m.id, { mutant: m, outcome: k.outcome, killers: k.killers, ...(k.detail ? { detail: k.detail } : {}) })
  }
  return { set: { ...set, mutants: live }, context, results }
}

/** A's kills from imported reports (Stryker, Muex) that still apply; a kill by unreliable tests only cannot be re-run here, so it does not count. */
function importedSets(store: Store, suite: string, a: ArmSource, unreliable: ReadonlySet<number>): { setId: number; label: string; killedA: Map<string, KillResult>; total: number }[] {
  return applicableImports(store, suite, path.join(a.tree, a.config.suites[suite].cwd)).map((imp) => {
    const skip = waived(store, imp.setId)
    const stored = storedKills(store, imp.setId, imp.context)
    const killedA = new Map<string, KillResult>()
    for (const m of imp.mutants) {
      const k = stored.get(m.id)
      if (!k || !isKill(k.outcome) || skip.has(m.id)) continue
      if (k.killers.length && k.killers.every((id) => unreliable.has(id))) continue
      killedA.set(m.id, { mutant: m, outcome: k.outcome, killers: k.killers.filter((id) => !unreliable.has(id)) })
    }
    return { setId: imp.setId, label: imp.engine, killedA, total: imp.mutants.length }
  })
}

/**
 * A's kills without unreliable killers. Stored kills stop at the first failing
 * file group, so a mutant whose only killers are unreliable is run again on A
 * with them ignored: a reliable test in a later group may still kill it.
 */
async function reliableKills(root: string, store: Store, suite: string, expId: number, a: ArmSource, setId: number, killed: Map<string, KillResult>, unreliable: ReadonlySet<number>): Promise<Map<string, KillResult>> {
  if (!unreliable.size) return killed
  const only = [...killed.values()].filter((r) => r.killers.length && r.killers.every((id) => unreliable.has(id)))
  const out = new Map([...killed].map(([id, r]) => [id, { ...r, killers: r.killers.filter((t) => !unreliable.has(t)) }]))
  if (!only.length) return out
  for (const r of only) out.delete(r.mutant.id)
  const again = await runKills(root, store, { suite, config: a.config, ref: a.ref, variant: a.variant, setId, mutants: only.map((r) => r.mutant), context: `exp:${expId}:A-reliable`, unreliable })
  for (const r of again) if (isKill(r.outcome)) out.set(r.mutant.id, r)
  return out
}

/**
 * The K axis (PLAN 4.2): arm B must kill every mutant arm A killed. A kill that
 * B loses is re-run on A once; one A no longer makes is reported as unstable and
 * left out, so a flaky test cannot fake a loss.
 */
export async function measureKillAxis(root: string, store: Store, suite: string, expId: number, a: ArmSource, b: ArmSource, opts: { cap: number; seed: number; unreliable?: ReadonlySet<number> }): Promise<Axis> {
  const sets: { setId: number; label: string; killedA: Map<string, KillResult>; total: number }[] = []
  const unreliable = opts.unreliable ?? new Set<number>()
  const kA = await killsForArm(root, store, suite, a, opts)
  if (kA.set.mutants.length) {
    const killed = new Map([...kA.results].filter(([, r]) => isKill(r.outcome)))
    sets.push({ setId: kA.set.id, label: 'bbyu', killedA: await reliableKills(root, store, suite, expId, a, kA.set.id, killed, unreliable), total: kA.set.mutants.length })
  }
  sets.push(...importedSets(store, suite, a, unreliable))
  if (!sets.length) {
    const why = 'not measured: no mutants (the suite has no GDScript code globs, no mutants list and no imported Stryker or Muex report for this code)'
    return { id: 'K', evaluate: () => ({ axis: 'K', name: AXIS_NAMES.K, required: true, measured: false, ok: false, summary: why, items: [], code: 'no-mutants' }) }
  }

  const lost: string[] = []
  const unstable: string[] = []
  let killedTotal = 0
  let total = 0
  for (const s of sets) {
    total += s.total
    const mutants = [...s.killedA.values()].map((r) => r.mutant)
    if (!mutants.length) continue
    note(`kills: arm B on the ${mutants.length} arm A killed`)
    const resB = await runKills(root, store, { suite, config: b.config, ref: b.ref, variant: b.variant, setId: s.setId, mutants, context: `exp:${expId}:B`, unreliable })
    const survivors = resB.filter((r) => !isKill(r.outcome)).map((r) => r.mutant)
    let confirmed = new Set(survivors.map((m) => m.id))
    if (survivors.length) {
      note(`kills: arm A again on the ${survivors.length} B lost, to rule out a flake`)
      const again = await runKills(root, store, { suite, config: a.config, ref: a.ref, variant: a.variant, setId: s.setId, mutants: survivors, context: `exp:${expId}:A-confirm`, unreliable })
      confirmed = new Set(again.filter((r) => isKill(r.outcome)).map((r) => r.mutant.id))
    }
    for (const m of mutants) {
      const r = s.killedA.get(m.id)!
      const where = `${m.file}:${m.line} ${m.description} [${s.label} ${m.id}]`
      if (survivors.some((x) => x.id === m.id)) {
        if (confirmed.has(m.id)) lost.push(`${where}: killed in A by ${r.killers.length ? testLabels(store, r.killers).join(', ') : r.outcome === 'timeout' ? 'a timeout' : 'a failing run'}; survives in B`)
        else unstable.push(`${where}: A's kill did not repeat`)
      }
    }
    killedTotal += mutants.length - (survivors.length - confirmed.size)
  }
  const result: AxisResult = {
    axis: 'K',
    name: AXIS_NAMES.K,
    required: true,
    measured: true,
    ok: lost.length === 0,
    summary: `A kills ${killedTotal} of ${total} mutants; B keeps ${killedTotal - lost.length}${unstable.length ? `; ${unstable.length} unstable kill(s) left out` : ''}`,
    items: lost,
    data: { lost, unstable, killedA: killedTotal, total },
  }
  return { id: 'K', evaluate: () => result }
}
