import type { Lang, Level, RuleImpl, RuleMeta } from './types.js'
import { ELIXIR_RULES } from './elixir.js'
import { GDSCRIPT_RULES } from './gdscript.js'
import { PLAYWRIGHT_RULES } from './playwright.js'

const meta = (id: string, category: RuleMeta['category'], severity: RuleMeta['severity'], level: Level, rationale: string, needsIndex = false, strict?: RuleMeta['severity']): RuleMeta => ({
  id,
  kind: 'static',
  category,
  severity,
  level,
  rationale,
  ...(needsIndex ? { needsIndex } : {}),
  ...(strict ? { strict } : {}),
})

/** Every static rule, in the order docs and output list them. */
export const RULES: readonly RuleMeta[] = [
  meta('serial-only', 'isolation', 'medium', 'warn', 'A test that cannot run beside others makes the whole suite wait for it.'),
  meta('global-state', 'isolation', 'high', 'error', "One test's write to shared state is another test's flake.", true),
  meta('sleep', 'determinism', 'high', 'error', 'A fixed sleep is too long on a fast machine and too short on a loaded one.'),
  meta('wall-clock', 'determinism', 'medium', 'warn', 'Reading the real clock makes the result depend on when the test runs.'),
  meta('unseeded-random', 'determinism', 'medium', 'warn', 'An unseeded random value makes a failure impossible to replay.'),
  meta('fs-outside-tmp', 'isolation', 'medium', 'warn', 'Files written outside the test framework\'s temp directory outlive the test and collide with others.'),
  meta('network', 'isolation', 'high', 'error', 'A real network call is slow, flaky and depends on a service the suite does not own.'),
  meta('subprocess', 'cost', 'medium', 'warn', 'Starting an OS process costs far more than the logic under test.'),
  meta('shared-setup', 'isolation', 'medium', 'warn', 'State built once for a whole suite and then changed couples every test to the ones before it.'),
  meta('no-assert', 'oracle', 'high', 'error', 'A test that checks nothing passes whatever the code does.', true),
  meta('weak-assert', 'oracle', 'low', 'warn', 'An assertion that only checks a shape passes on most wrong answers.'),
  meta('generated-count', 'cost', 'low', 'warn', 'Literal loops multiply cases; the count says what each extra row costs.'),
  meta('layer-reason', 'layer', 'low', 'off', 'A test in a costly layer says why it cannot run in a cheaper one.'),
  meta('layer-import', 'layer', 'medium', 'warn', 'A test that reaches a module its layer may not use is in the wrong layer.', true),
  meta('change-detector', 'oracle', 'low', 'warn', 'An expected value copied from a constant in the code under test fails whenever the constant is tuned, and checks nothing the constant does.', true),
  meta('skipped', 'oracle', 'medium', 'warn', 'A skipped or focused test checks nothing while it looks like coverage, and the run that skips it stays green.'),
  meta('float-equality', 'determinism', 'medium', 'warn', 'An exact comparison of floats fails on a difference in the last bit that no user would see.', true),
  meta('unordered-assert', 'determinism', 'medium', 'warn', 'A list compared in an order its source does not promise passes or fails by chance.'),
  meta('fixed-port', 'isolation', 'medium', 'warn', 'A fixed port collides with any other run of the suite on the same machine.'),
  meta('tight-timeout', 'determinism', 'medium', 'warn', 'A deadline shorter than a loaded machine needs fails the test while the code is fine.'),
  meta('quarantine', 'suppression', 'high', 'error', 'A quarantine with no ticket or no end date hides a flaky test for good; an expired one already has.'),
  meta('retry-enabled', 'suppression', 'low', 'warn', 'A retry turns a flaky failure into a pass, so the gate never sees the flake.', false, 'high'),
  meta('racy-assert', 'determinism', 'high', 'error', 'An assertion that reads the state once, before the work it checks has finished, passes or fails by timing.'),
  meta('allow-reason', 'suppression', 'medium', 'warn', 'A suppression records why the rule does not apply.'),
  meta('unused-allow', 'suppression', 'low', 'warn', 'A suppression that silences nothing hides the next real diagnostic.'),
]

export const META = new Map(RULES.map((r) => [r.id, r]))

export interface InferentialMeta {
  id: string
  kind: 'inferential'
  category: RuleMeta['category']
  /** Once an experiment confirms it; unconfirmed nominations are always low. */
  severity: RuleMeta['severity']
  rationale: string
}

/** Rules a model nominates and an experiment convicts (PLAN 6.3). They never run in `bbyu lint`. */
export const INFERENTIAL_RULES: readonly InferentialMeta[] = [
  { id: 'duplicate-claim', kind: 'inferential', category: 'cost', severity: 'medium', rationale: 'Two tests that prove the same behaviour at different layers pay twice for one answer.' },
  { id: 'weak-oracle', kind: 'inferential', category: 'oracle', severity: 'medium', rationale: 'A test that stays green when the behaviour its name promises breaks guards nothing.' },
  { id: 'repeated-setup', kind: 'inferential', category: 'cost', severity: 'low', rationale: 'Cases that compute the same deterministic result each pay for it again.' },
]
export const INFERENTIAL_META = new Map(INFERENTIAL_RULES.map((r) => [r.id, r]))

/** Rules the engine reports itself, about suppressions, with no per-language implementation. */
export const ENGINE_RULES = new Set(['allow-reason', 'unused-allow'])

export const IMPLS: readonly RuleImpl[] = [...ELIXIR_RULES, ...GDSCRIPT_RULES, ...PLAYWRIGHT_RULES]

export function implsFor(lang: Lang): RuleImpl[] {
  return IMPLS.filter((i) => i.lang === lang)
}

/** The level a preset gives a rule before the project's own settings. */
export function presetLevel(preset: 'recommended' | 'strict', rule: RuleMeta): Level {
  if (preset === 'recommended') return rule.level
  return presetSeverity(preset, rule) === 'low' ? 'warn' : 'error'
}

/** The severity a preset gives a rule: `strict` raises the few rules that say so (`retry-enabled`). */
export function presetSeverity(preset: 'recommended' | 'strict', rule: RuleMeta): RuleMeta['severity'] {
  return preset === 'strict' && rule.strict ? rule.strict : rule.severity
}
