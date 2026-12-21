/**
 * The strategy playbook (PLAN 13.2 to 13.4) as data: each strategy's risk
 * class, the proof its class needs, the finding rules it answers, and a
 * one-line instruction for an agent in the idiom of each stack (PLAN 13.7,
 * `src/rules/idioms.ts`). `bbyu suite advise` maps hot spots to these ids.
 */
import type { AxisId } from '../engine/axes.js'
import { IDIOMS, type Idiom, type Need } from '../rules/idioms.js'
import type { Lang } from '../rules/types.js'

export type RiskClass = 1 | 2 | 3

/** A fingerprint axis, or `miss` for class 3: the miss rate against the full run. */
export type ProofAxis = AxisId | 'miss'

export const CLASS_NAMES: Record<RiskClass, string> = {
  1: 'same tests, cheaper execution',
  2: 'same claims, fewer executions',
  3: 'fewer tests per run',
}

/** PLAN 13.1: class 1 needs O, F and P; class 2 adds K and R; class 3 needs the miss rate against the full run. */
export const CLASS_AXES: Record<RiskClass, ProofAxis[]> = {
  1: ['O', 'F', 'P'],
  2: ['O', 'F', 'P', 'K', 'R'],
  3: ['miss'],
}

export interface Strategy {
  id: string
  class: RiskClass
  title: string
  /** The PLAN 13.7 row its instruction draws on, when there is one. */
  need: Need | null
  /** The finding rule ids it answers. */
  answers: string[]
  /** One line for an agent, in the stack's idiom. */
  instruction: (lang: Lang, idiom: Idiom | null) => string
  /** Set when the change is a person's call: bbyu never makes it. */
  forPerson?: true
}

/** The idiom's form, to sit mid-sentence. */
const form = (i: Idiom | null) => (i ? i.form.replace(/^[A-Z](?=[a-z ])/, (c) => c.toLowerCase()) : '')

export const STRATEGIES: Strategy[] = [
  // Class 1: same tests, cheaper execution
  {
    id: 'isolate-parallel',
    class: 1,
    title: 'Each test owns its state, then run in parallel',
    need: 'parallel',
    answers: ['serial-only', 'global-state', 'shared-setup'],
    instruction: (_l, i) => `Give each test its own state (no globals, unique data, a temp dir per test), then remove the serial setting and run in parallel: ${form(i)}.`,
  },
  {
    id: 'in-memory',
    class: 1,
    title: 'In-memory files, stores and boundaries',
    need: 'tmp',
    answers: ['fs-outside-tmp', 'network'],
    instruction: (l, i) => `Keep files in a per-test temp dir (${form(i)}) and fake the network boundary (${form(IDIOMS.fake[l])}).`,
  },
  {
    id: 'no-wait',
    class: 1,
    title: 'Wait for the event, not a fixed time',
    need: 'wait',
    answers: ['sleep', 'wall-clock'],
    instruction: (l, i) => `Replace each fixed sleep with a wait for the event itself: ${form(i)}. Control time where the test needs it: ${form(IDIOMS.time[l])}.`,
  },
  {
    id: 'lean-process',
    class: 1,
    title: 'Start only what the test needs',
    need: 'lean',
    answers: ['subprocess'],
    instruction: (_l, i) => `Start only what the test needs: ${form(i)}.`,
  },
  {
    id: 'shard-by-time',
    class: 1,
    title: 'Balance shards on measured time',
    need: 'split',
    answers: [],
    instruction: (_l, i) => `Balance shards on measured time, longest first, and split a file that outgrows a shard: ${form(i)}.`,
  },
  {
    id: 'warm-ci',
    class: 1,
    title: 'Warm caches in CI',
    need: null,
    answers: [],
    instruction: (l) => `Cache ${l === 'elixir' ? '`_build` and `deps`' : l === 'gdscript' ? "Godot's `.godot` import cache" : 'the installed browsers and `node_modules`'} between CI runs, and report cold and warm time apart.`,
  },
  // Class 2: same claims, fewer executions
  {
    id: 'compute-once',
    class: 2,
    title: 'Compute an expensive deterministic result once',
    need: 'once',
    answers: ['generated-count'],
    instruction: (_l, i) => `Compute the expensive, deterministic result once per distinct input and share it read-only: ${form(i)}. Each case then asserts one property against it; nothing in it may be written.`,
  },
  {
    id: 'snapshot-start',
    class: 2,
    title: 'Start from a seeded state instead of replaying to it',
    need: 'state',
    answers: [],
    instruction: (_l, i) => `Start from the state the test needs instead of replaying to it: ${form(i)}.`,
  },
  {
    id: 'collapse-matrix',
    class: 2,
    title: 'Collapse a cross product to its distinct classes',
    need: 'params',
    answers: ['generated-count'],
    instruction: (_l, i) => `Keep one case per distinct equivalence class of the matrix, or a pairwise cover, instead of the full cross product: ${form(i)}, over the distinct inputs only.`,
  },
  {
    id: 'push-down',
    class: 2,
    title: 'Hold each claim at the cheapest layer that can see it',
    need: 'reason',
    answers: ['layer-reason', 'layer-import'],
    instruction: (_l, i) => `Hold each claim at the cheapest layer that can observe it, and keep at the dearer layer only what it alone can see: ${form(i)}.`,
  },
  {
    id: 'thin-setup',
    class: 2,
    title: 'Build the smallest input that shows the behaviour',
    need: 'data',
    answers: ['shared-setup'],
    instruction: (_l, i) => `Build plain values, not stored records, where storage is not the subject, with no cascades and the smallest input that shows the behaviour: ${form(i)}.`,
  },
  {
    id: 'fix-flake',
    class: 1,
    title: "Fix a flake's cause, then verify",
    need: null,
    answers: ['flaky', 'flaky-cluster', 'load-sensitive'],
    instruction: () =>
      "Read the class and the kept failing and passing logs, run the repro until it fails, fix the cause in the stack's idiom, then run the verify command. A retry, a longer timeout, a sleep, a skip, a looser assertion or a serial setting hides the flake and does not count.",
  },
  {
    id: 'drop-dead-weight',
    class: 2,
    title: 'Propose merging a test with no unique kill and no replay catch',
    need: null,
    answers: [],
    forPerson: true,
    instruction: () =>
      'For a person to decide, not an agent: each listed test adds no kill to the greedy cover of the sampled mutants. Check what it asserts that the others do not, sample more mutants and run the replay cases, then merge it into a test with the same setup. bbyu never removes a test.',
  },
  // Class 3: fewer tests per run
  {
    id: 'select',
    class: 3,
    title: 'Run the tests a change can affect',
    need: 'select',
    answers: [],
    instruction: (_l, i) => `In the inner loop, run only the tests a change can affect (${form(i)}), keep the full suite at merge and nightly, and track every miss.`,
  },
  {
    id: 'result-cache',
    class: 3,
    title: "Skip a hermetic test whose inputs did not change",
    need: null,
    answers: [],
    instruction: () => "Key a hermetic test's result by the hash of the files it loads and skip it on a hit; only for tests `bbyu probe hermetic` has cleared.",
  },
  {
    id: 'order',
    class: 3,
    title: 'Last-failed first, then kills per second',
    need: 'select',
    answers: [],
    instruction: (_l, i) => `Run last-failed tests first, then the highest kills per second, and stop at the first failure in the inner loop (${form(i)}).`,
  },
  {
    id: 'budget-tier',
    class: 3,
    title: 'A budget in seconds per gate',
    need: null,
    answers: [],
    instruction: () => 'Give each gate a budget in seconds: small tests in the inner loop, medium at the pull request, large and soak tests nightly, moved by measured size. Cap seconds, never the number of tests.',
  },
]

const BY_ID = new Map(STRATEGIES.map((s) => [s.id, s]))

export function strategy(id: string): Strategy {
  const s = BY_ID.get(id)
  if (!s) throw new Error(`no strategy ${id}`)
  return s
}

/** The idiom a strategy names for a language, or null when it has no PLAN 13.7 row. */
export function strategyIdiom(s: Strategy, lang: Lang): Idiom | null {
  return s.need ? IDIOMS[s.need][lang] : null
}

/** The one-line instruction for a language. */
export function instruction(s: Strategy, lang: Lang): string {
  return s.instruction(lang, strategyIdiom(s, lang))
}
