/**
 * `bbyu flake nominate` (docs/FLAKINESS.md 11, PLAN 6.4): with `inference: on`,
 * the agent may name a cause class for a flake no hunt could class. The
 * nomination is stored like the other nominations, as a hidden inferential
 * finding; bbyu then runs that class's perturbations on the test. Only when
 * they reproduce the failure is the class shown: the hunt's result and the
 * `flaky` finding carry it, and the nomination is confirmed. Otherwise it stays
 * hidden.
 */
import type { BbyuConfig } from '../core/config.js'
import { findingId } from '../core/findings.js'
import { convict, inputHash, recordNomination, type Nomination } from '../claims/nominations.js'
import { openHunts } from '../engine/flakes.js'
import type { Store } from '../store/db.js'
import { ProbeError } from './common.js'
import { classFix, huntFlakes, type HuntResult } from './flake.js'
import { CAUSE_CLASSES, CLASS_OF, PERTURBATIONS, type CauseClass, type PerturbName } from './perturb.js'

export const NOMINATION_PROMPT = 'flake-class/1'

export interface NominateInput {
  finding: string
  class: string
  model: string
  critique?: string
}

export interface NominateReport {
  finding: string
  suite: string
  test: string
  class: CauseClass
  model: string
  nomination: number
  /** reproduced: the class's perturbations made it fail, so the class is shown. hidden: they did not, so it stays a hidden nomination. */
  status: 'reproduced' | 'hidden' | 'already'
  perturbations: PerturbName[]
  runs: number[]
  result: HuntResult | null
}

/** The classes a hunt can reproduce: those some perturbation proves (`environment` is the sweep's alone). */
const CLASSES = CAUSE_CLASSES.filter((c) => c !== 'unknown' && PERTURBATIONS.some((p) => CLASS_OF[p] === c))

interface FlakyRow {
  subject: string
  file: string
  message: string
}

/** The open `flaky` finding and the test it names. */
function flakyFinding(store: Store, config: BbyuConfig, id: string): { suite: string; test: string; row: FlakyRow } {
  const row = store.db.prepare("SELECT subject, file, message FROM findings WHERE id=? AND rule='flaky' AND status='open'").get(id) as FlakyRow | undefined
  if (!row) throw new ProbeError(`no open flaky finding ${id}`)
  const suite = Object.keys(config.suites).find((s) => row.subject.startsWith(`${s}:`))
  if (!suite) throw new ProbeError(`finding ${id} names no configured suite`)
  return { suite, test: row.subject.slice(suite.length + 1), row }
}

/** The `--tests` spec a hunt takes for a test label: `file:name`, or the file for a whole-file target. */
function specOf(test: string, file: string): string {
  if (!test.startsWith(`${file} › `)) return file
  return `${file}:${test.slice(file.length + 3).replace(/ \[[^\]]+\]$/, '')}`
}

export async function nominateFlake(root: string, store: Store, config: BbyuConfig, input: NominateInput): Promise<NominateReport> {
  if (config.inference !== 'on') throw new ProbeError('inference is off in config: no nomination is taken, so `bbyu check` stays deterministic. Set `inference: on` to nominate a class.')
  if (!(CLASSES as readonly string[]).includes(input.class)) throw new ProbeError(`no class ${input.class}: nominate one bbyu can reproduce (${CLASSES.join(', ')})`)
  const cls = input.class as Exclude<CauseClass, 'unknown'>
  const { suite, test } = flakyFinding(store, config, input.finding)
  const known = openHunts(store, suite).get(test)
  if (known) throw new ProbeError(`a hunt already classed ${test} as ${known.class}; nominations are for unknown flakes`)
  const sc = config.suites[suite]!
  const file = test.split(' › ')[0]!
  const n = recordNomination(store, {
    rule: 'flake-class',
    suite,
    subject: test,
    inputHash: inputHash('flake-class', NOMINATION_PROMPT, suite, test, cls),
    model: input.model,
    promptVersion: NOMINATION_PROMPT,
    answer: true,
    critique: input.critique ?? null,
    data: { class: cls, finding: input.finding },
    file: sc.cwd && sc.cwd !== '.' ? `${sc.cwd.replace(/\/+$/, '')}/${file}` : file,
    message: `${cls} for ${test}${input.critique ? `: ${input.critique}` : ''}`,
    fix: classFix(sc, cls),
  }).nomination
  const perturbations = PERTURBATIONS.filter((p) => CLASS_OF[p] === cls)
  const base = { finding: input.finding, suite, test, class: cls, model: n.model, nomination: n.id, perturbations }
  if (n.status === 'confirmed') return { ...base, status: 'already', runs: [], result: null }
  const hunt = await huntFlakes(root, store, config, suite, { tests: [specOf(test, file)], only: perturbations })
  const result = hunt.results.find((r) => r.finding === input.finding) ?? hunt.results[0] ?? null
  const reproduced = result?.class === cls
  settle(store, n, reproduced, hunt.runs, result)
  return { ...base, status: reproduced ? 'reproduced' : 'hidden', runs: hunt.runs, result }
}

/** Confirm a reproduced nomination (the hunt's `flaky` finding shows the class), or keep it hidden with the reason. */
function settle(store: Store, n: Nomination, reproduced: boolean, runs: number[], result: HuntResult | null): void {
  const record = { runs, tally: result?.tally ?? null, baseline: result?.baseline ?? null, condition: result?.condition?.label ?? null }
  if (!reproduced) {
    convict(store, n, 'unmeasured', { ...record, reason: `the ${String(n.data.class)} perturbations did not make it fail more than its baseline` })
    return
  }
  // The hunt stored the class on the `flaky` finding; the nomination's own finding closes as confirmed, leaving one finding.
  convict(store, n, 'confirmed', record)
  store.db.prepare("UPDATE findings SET message = message || ? WHERE id=? AND rule='flaky'").run(`; class nominated by ${n.model}, reproduced`, findingId('flaky', `${n.suite}:${n.subject}`))
}

const pct = (x: number) => `${Math.round(x * 100)}%`

export function formatNominate(r: NominateReport): string {
  const head = `${r.test}: ${r.class} nominated by ${r.model} (nomination #${r.nomination})`
  if (r.status === 'already') return `${head}\n  already reproduced and shown\n`
  const x = r.result
  if (r.status === 'reproduced' && x) {
    return [head, `  reproduced: fails ${x.tally!.k}/${x.tally!.n} under ${x.condition!.label}, against ${x.baseline.k}/${x.baseline.n} in the baseline; the class is shown`, `  fix: ${x.fix}`, `  repro: bbyu flake repro ${r.finding}`, `  then: bbyu flake verify ${r.finding}`].join('\n') + '\n'
  }
  const seen = x ? `${x.observations} runs under ${r.perturbations.join(', ')}; a fail rate above ${pct(x.floor)} would have shown` : 'no run'
  return `${head}\n  not reproduced (${seen}): the nomination stays hidden\n`
}
