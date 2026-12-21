/**
 * Convictions (PLAN 6.3): the experiment that turns a nomination into a fact.
 *
 * duplicate-claim: kill the mutants on the claim's code with every test, then
 * again with the dearer test switched off (the runner's filter flag, or the
 * suite's `run_except`). The kill set unchanged: confirmed, with the seconds
 * the dearer test costs. Changed: dropped, with the mutants it alone kills.
 *
 * weak-oracle: the agent proposes the bug the test's name promises to catch,
 * as an explicit mutant. The test passes on the tree as it is and still passes
 * with the bug in: confirmed. It fails: nothing is reported.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { normalizePath } from '../core/glob.js'
import type { TestStatus } from '../core/model.js'
import { freezeSet, MutateError } from '../mutate/generate.js'
import { makeMutant, offsetOf, type Mutant } from '../mutate/model.js'
import { isKill, mutatedText, runKills, testLabels } from '../mutate/run.js'
import { canRunFiles, runSuite } from '../runners/run.js'
import { applyWorkingChanges, createWorktree, removeWorktree } from '../runners/worktree.js'
import type { Store } from '../store/db.js'
import { convict, inputHash, nominationById, recordNomination, type Nomination, type Verdict } from './nominations.js'
import type { PairSide } from './pairs.js'
import { ClaimsError, medianSeconds, storedTests, testKey, testSource } from './store.js'

export interface ConvictionResult {
  nomination: number
  rule: string
  verdict: Verdict
  conviction: number
  reason: string
  record: Record<string, unknown>
}

/** Switch the dearer test off and compare kill sets on the claim's code. */
export async function convictDuplicate(root: string, store: Store, config: BbyuConfig, n: Nomination): Promise<ConvictionResult> {
  const sc = config.suites[n.suite]
  if (!sc) throw new ClaimsError(`no suite ${n.suite} in config`)
  const dearer = n.data.dearer as PairSide
  const cheaper = n.data.cheaper as PairSide
  const files = n.data.files as string[]
  const done = (verdict: Verdict, reason: string, record: Record<string, unknown>, finding?: { message: string; fix: string }) => {
    const id = convict(store, n, verdict, { reason, ...record }, finding ? { ...finding, severity: 'medium' } : undefined)
    return { nomination: n.id, rule: n.rule, verdict, conviction: id, reason, record: { reason, ...record } }
  }
  if (!files.length) return done('unmeasured', 'neither claim names the code files it concerns, so there are no mutants to compare', {})
  let set
  try {
    set = await freezeSet(store, n.suite, path.join(root, sc.cwd), sc, { cap: config.mutate.cap, seed: config.mutate.seed })
  } catch (e) {
    if (e instanceof MutateError) return done('unmeasured', e.message, {})
    throw e
  }
  const mutants = set.mutants.filter((m) => files.includes(m.file))
  if (!mutants.length) return done('unmeasured', `no mutant in the frozen set touches ${files.join(', ')}`, { setId: set.id })

  const base = { suite: n.suite, config, ref: null, setId: set.id }
  const all = await runKills(root, store, { ...base, mutants, context: `conv:${n.id}:all`, exhaustive: true })
  const killed = all.filter((r) => isKill(r.outcome))
  const describe = (m: Mutant) => `${m.file}:${m.line} ${m.description ?? m.operator}`
  const alone = killed.filter((r) => r.killers.length > 0 && r.killers.every((k) => k === dearer.test_id))
  const record = { setId: set.id, mutants: mutants.length, killed: killed.length }
  if (alone.length) {
    return done('dropped', `${dearer.test} alone kills ${alone.length} mutant(s) on the claim's code`, { ...record, lost: alone.map((r) => describe(r.mutant)) })
  }
  if (!killed.length) return done('unmeasured', `no test kills any of the ${mutants.length} mutant(s) on ${files.join(', ')}; the kill sets say nothing`, record)

  let without
  try {
    without = await runKills(root, store, { ...base, mutants: killed.map((r) => r.mutant), context: `conv:${n.id}:without`, except: [{ file: dearer.file, name: dearer.name }] })
  } catch (e) {
    return done('unmeasured', `could not run the suite without ${dearer.test}: ${(e as Error).message}`, record)
  }
  const lost = without.filter((r) => !isKill(r.outcome))
  if (lost.length) return done('dropped', `${lost.length} mutant(s) survive with ${dearer.test} switched off`, { ...record, lost: lost.map((r) => describe(r.mutant)) })
  const seconds = medianSeconds(store, dearer.test_id)
  return done(
    'confirmed',
    `the kill set on ${files.join(', ')} is unchanged without ${dearer.test}`,
    { ...record, seconds, keptBy: [...new Set(without.flatMap((r) => testLabels(store, r.killers)))] },
    {
      message: `${dearer.test} and ${cheaper.test} hold the same claim, and the ${killed.length} mutant(s) on ${files.join(', ')} are killed without ${dearer.test}; switching it off saves ${seconds.toFixed(2)} s a run`,
      fix: `Keep ${cheaper.test}. Fold anything ${dearer.test} checks that the claim does not cover into it, then remove ${dearer.test} after review: the kill matrix shows nothing is lost.`,
    },
  )
}

export const WEAK_ORACLE_PROMPT_VERSION = 'weak-oracle-1'

export interface MutantProposal {
  test: string
  source_hash: string
  mutant: { file: string; start: { line: number; column: number }; end: { line: number; column: number }; replacement: string; description?: string }
  critique?: string
  model: string
  prompt_version?: string
}

function statusOf(store: Store, runId: number, testId: number): TestStatus | null {
  const r = store.db.prepare('SELECT status FROM results WHERE run_id=? AND test_id=? ORDER BY attempt DESC LIMIT 1').get(runId, testId) as { status: TestStatus } | undefined
  return r?.status ?? null
}

/**
 * Store a weak-oracle nomination (once per input) and convict it at once: the
 * test runs on the tree, then on the proposed bug.
 */
export async function proposeWeakOracle(root: string, store: Store, config: BbyuConfig, suite: string, input: unknown): Promise<ConvictionResult | { nomination: number; rule: string; verdict: 'repeated'; reason: string }> {
  const p = input as MutantProposal
  const m = p?.mutant
  if (!p || typeof p.test !== 'string' || typeof p.source_hash !== 'string' || typeof p.model !== 'string' || !m || typeof m.file !== 'string' || typeof m.replacement !== 'string' || !m.start || !m.end) {
    throw new ClaimsError('weak-oracle expects {test, source_hash, model, mutant: {file, start: {line, column}, end: {line, column}, replacement}}')
  }
  const sc = config.suites[suite]
  if (!sc) throw new ClaimsError(`no suite ${suite} in config`)
  const t = storedTests(store, suite).find((x) => testKey(x) === p.test)
  if (!t) throw new ClaimsError(`no test ${p.test} in suite ${suite}`)
  const src = await testSource(root, config, t)
  if (!src || src.hash !== p.source_hash) throw new ClaimsError(`${p.test}: the source changed (now ${src?.hash ?? 'gone'}); read it again with claims pending`)
  const file = normalizePath(m.file)
  const hash = inputHash(p.prompt_version ?? WEAK_ORACLE_PROMPT_VERSION, p.test, p.source_hash, JSON.stringify({ file, start: m.start, end: m.end, replacement: m.replacement }))
  const { nomination, created } = recordNomination(store, {
    rule: 'weak-oracle',
    suite,
    subject: `${p.test} | ${file}:${m.start.line}:${m.start.column}`,
    inputHash: hash,
    model: p.model,
    promptVersion: p.prompt_version ?? WEAK_ORACLE_PROMPT_VERSION,
    answer: true,
    critique: p.critique ?? null,
    data: { test: { test_id: t.id, test: p.test, file: t.file, name: t.name }, mutant: { ...m, file } },
    file: normalizePath(path.join(sc.cwd, t.file)),
    message: `${p.test} may pass with ${m.description ?? `${file}:${m.start.line} replaced by ${JSON.stringify(m.replacement)}`}`,
    fix: 'Unconfirmed until the test is run on the proposed bug.',
  })
  if (!created) return { nomination: nomination.id, rule: 'weak-oracle', verdict: 'repeated', reason: `this proposal was judged before (nomination #${nomination.id}, ${nomination.status})` }
  return convictWeakOracle(root, store, config, nomination)
}

export async function convictWeakOracle(root: string, store: Store, config: BbyuConfig, n: Nomination): Promise<ConvictionResult> {
  const sc = config.suites[n.suite]
  const test = n.data.test as { test_id: number; test: string; file: string; name: string }
  const spec = n.data.mutant as MutantProposal['mutant']
  const done = (verdict: Verdict, reason: string, record: Record<string, unknown>, finding?: { message: string; fix: string }) => {
    const id = convict(store, n, verdict, { reason, ...record }, finding ? { ...finding, severity: 'medium' } : undefined)
    return { nomination: n.id, rule: n.rule, verdict, conviction: id, reason, record: { reason, ...record } }
  }
  const tree = createWorktree(root, 'HEAD', `conv-${n.id}`)
  try {
    applyWorkingChanges(root, tree)
    const cwd = path.join(tree, sc.cwd)
    let text: string
    try {
      text = readFileSync(path.join(cwd, spec.file), 'utf8')
    } catch {
      return done('unmeasured', `${spec.file} does not exist`, {})
    }
    const start = offsetOf(text, spec.start.line, spec.start.column)
    const end = offsetOf(text, spec.end.line, spec.end.column)
    if (start < 0 || end < start) return done('unmeasured', `the range ${spec.start.line}:${spec.start.column}-${spec.end.line}:${spec.end.column} is outside ${spec.file}`, {})
    const mutant = makeMutant(spec.file, text, start, end, `proposed:${spec.replacement}`, spec.replacement, 'list', spec.description)
    const mutated = await mutatedText(cwd, mutant)
    if (!mutated.ok) return done('unmeasured', `the proposed bug is not valid code: ${mutated.reason}`, {})
    const files = canRunFiles(sc) ? [test.file] : undefined
    const before = await runSuite(root, config, n.suite, store, { tree, files, purpose: 'baseline' })
    const s0 = statusOf(store, before.runId, test.test_id)
    if (s0 !== 'passed') return done('unmeasured', `${test.test} does not pass on the tree as it is (${s0 ?? 'not run'}), so the bug cannot be judged against it`, { baselineRun: before.runId })
    writeFileSync(path.join(cwd, spec.file), mutated.text)
    const after = await runSuite(root, config, n.suite, store, { tree, files, purpose: 'mutant' })
    const s1 = statusOf(store, after.runId, test.test_id)
    const record = { baselineRun: before.runId, mutantRun: after.runId, mutant: `${spec.file}:${spec.start.line}:${spec.start.column} → ${JSON.stringify(spec.replacement)}` }
    if (s1 === 'passed') {
      return done('confirmed', `${test.test} stays green with the bug in`, record, {
        message: `${test.test} passes with ${spec.description ?? `${spec.file}:${spec.start.line} replaced by ${JSON.stringify(spec.replacement)}`}: its assertions would not notice that bug`,
        fix: 'Assert the exact value or state the bug changes, with the native assertion for the stack, so the test fails on it.',
      })
    }
    return done('dropped', s1 === null ? `${test.test} did not run with the bug in (${after.status})` : `${test.test} fails with the bug in (${s1})`, record)
  } finally {
    removeWorktree(root, tree)
  }
}

/** Convict one nomination by id, or every one still nominated. */
export async function convictNominations(root: string, store: Store, config: BbyuConfig, ids: number[]): Promise<ConvictionResult[]> {
  const out: ConvictionResult[] = []
  for (const id of ids) {
    const n = nominationById(store, id)
    if (!n) throw new ClaimsError(`no nomination #${id}`)
    if (n.status !== 'nominated') throw new ClaimsError(`nomination #${id} is ${n.status}; only a yes still waiting can be convicted`)
    if (n.rule === 'duplicate-claim') out.push(await convictDuplicate(root, store, config, n))
    else if (n.rule === 'weak-oracle') out.push(await convictWeakOracle(root, store, config, n))
    else throw new ClaimsError(`nomination #${id}: rule ${n.rule} is convicted by its own probe`)
  }
  return out
}
