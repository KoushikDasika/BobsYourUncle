import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { GAP_KINDS } from '../core/gaps.js'

/**
 * `bbyu harness mcp`: a Model Context Protocol server over stdio (newline-delimited
 * JSON-RPC 2.0). Each tool runs one bbyu command in-process, in its current
 * spelling (the table in cli/commands.ts), and returns its
 * output as text, so the agent that hosts the server does any inference and
 * bbyu needs no model key.
 */

/** Runs a bbyu command line; returns the exit code and what it printed. */
export type Run = (argv: string[]) => Promise<{ code: number; out: string; err: string }>

interface Tool {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false }
  argv: (a: Record<string, unknown>) => string[]
}

const str = (description: string) => ({ type: 'string', description })
const schema = (properties: Record<string, unknown>, required: string[] = []): Tool['inputSchema'] => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false })
const opt = (flag: string, v: unknown) => (typeof v === 'string' && v ? [flag, v] : typeof v === 'number' ? [flag, String(v)] : [])

export const TOOLS: Tool[] = [
  {
    name: 'bbyu_prime',
    description: 'Start-of-task brief: what each suite costs, the budgets, the active test rules, top findings, and the tests that already reach the files you name.',
    inputSchema: schema({ files: { type: 'array', items: { type: 'string' }, description: 'Files you are about to change, relative to the repo root.' } }),
    argv: (a) => ['harness', 'prime', ...(Array.isArray(a.files) && a.files.length ? ['--files', ...a.files.filter((f): f is string => typeof f === 'string')] : [])],
  },
  {
    name: 'bbyu_triage',
    description: 'First contact with a repository bbyu has not seen: frameworks and suites found (with evidence), what bbyu can do per suite, where the time and risk probably are, what to run next, and what bbyu could not do. JSON. Starts no test.',
    inputSchema: schema({}),
    argv: () => ['triage', '--json'],
  },
  { name: 'bbyu_status', description: 'One-line summary: suites, tests, runs, open findings and open gaps.', inputSchema: schema({}), argv: () => ['repo', 'status'] },
  {
    name: 'bbyu_findings',
    description: 'Scan the test files and list findings. new=true lists only those above the baseline.',
    inputSchema: schema({ new: { type: 'boolean', description: 'Only findings that are new since the baseline.' } }),
    argv: (a) => ['finding', 'list', ...(a.new === true ? ['--new'] : [])],
  },
  {
    name: 'bbyu_explain',
    description: 'Explain a finding id (bbyu-xxxxx) or a rule id: what it catches, why, and the fix in this stack.',
    inputSchema: schema({ target: str('A finding id or a rule id.') }, ['target']),
    argv: (a) => ['finding', 'explain', String(a.target ?? '')],
  },
  {
    name: 'bbyu_ack',
    description: 'Acknowledge a finding as intentional, with the reason. It stays hidden until it gets worse.',
    inputSchema: schema(
      { id: str('The finding id.'), reason: str('Why it is intentional, or why it is wrong.'), false_positive: { type: 'boolean', description: 'The finding is wrong: also record it as a rule-false-positive gap.' } },
      ['id', 'reason'],
    ),
    argv: (a) => ['finding', 'ack', ...(a.false_positive === true ? ['--false-positive'] : []), String(a.id ?? ''), String(a.reason ?? '')],
  },
  {
    name: 'bbyu_gaps',
    description: 'What bbyu could not handle here (the gap record): unsupported runners and languages, parse errors, lost report data, unmeasured axes, false positives, misses, crashes. all=true includes dismissed gaps.',
    inputSchema: schema({ all: { type: 'boolean', description: 'Include dismissed gaps.' } }),
    argv: (a) => ['gap', 'list', '--json', ...(a.all === true ? ['--all'] : [])],
  },
  {
    name: 'bbyu_report_draft',
    description:
      'Draft the redacted GitHub issue for a gap (or for the open gaps seen most): title, labels, body, a pre-filled link and a search link. JSON. It only drafts: sending an issue is for a person, with bbyu gap report --send.',
    inputSchema: schema({
      fingerprint: str('A gap fingerprint from bbyu_gaps; leave out for the open gaps seen most.'),
      snippet: str('A finding id whose flagged lines (at most 30) go in the Evidence section; only when the person asked for it.'),
    }),
    argv: (a) => ['gap', 'report', '--print', '--json', ...opt('--include-snippet', a.snippet), ...(typeof a.fingerprint === 'string' && a.fingerprint ? [a.fingerprint] : ['--all'])],
  },
  {
    name: 'bbyu_gap_add',
    description: 'Record something bbyu got wrong or could not do. rule kinds (rule-false-positive, rule-miss, fix-not-idiomatic) take the rule; unsupported-language takes the language. Your text stays local.',
    inputSchema: schema(
      {
        kind: { type: 'string', enum: [...GAP_KINDS], description: 'The kind of gap.' },
        text: str('What happened, in a sentence.'),
        rule: str('The rule id, for a rule kind.'),
        lang: str('The language: elixir, gdscript, javascript, or one bbyu does not support.'),
      },
      ['kind', 'text'],
    ),
    argv: (a) => ['gap', 'add', String(a.kind ?? ''), ...opt('--rule', a.rule), ...opt('--lang', a.lang), String(a.text ?? '')],
  },
  {
    name: 'bbyu_ledger',
    description: 'Measured cost of a suite: time concentration, slowest tests and files, layers, sizes and generated-test groups.',
    inputSchema: schema({ suite: str('The suite; every suite when left out.'), top: { type: 'integer', minimum: 1, description: 'How many slowest tests and files to list.' } }),
    argv: (a) => ['suite', 'ledger', ...opt('--suite', a.suite), ...opt('--top', a.top)],
  },
  {
    name: 'bbyu_flakes',
    description: 'The flake record from stored runs: tests that passed and failed on the same code, flip rates with 95% intervals, seconds lost, co-failure clusters and conditions, and how strong a clean result is (the detection floor). The load block says whether each flaky test or cluster fails more under the CPU, GPU or memory load sampled during its runs (an association with an AUC and a verdict, never a proven cause), and the suite’s flaky run rate by load.',
    inputSchema: schema({ suite: str('The suite; every suite when left out.') }),
    argv: (a) => ['flake', 'list', '--load', ...opt('--suite', a.suite)],
  },
  {
    name: 'bbyu_flake_hunt',
    description:
      'Rerun flaky tests under the conditions that provoke each cause class (twice in one process, order, CPU, parallel copies, zone and clock, seed, sandbox), name the class and keep a repro plus a failing and a passing log. Targets: the tests you name, the changed test files, or the open flaky findings.',
    inputSchema: schema({
      suite: str('The suite; needed when there are several.'),
      tests: { type: 'array', items: { type: 'string' }, description: 'Test files or file:name, relative to the suite directory.' },
      changed: { type: 'boolean', description: 'Hunt the test files changed against the default branch.' },
      budget: { type: 'number', exclusiveMinimum: 0, description: 'Seconds of test runs the hunt may spend.' },
    }),
    argv: (a) => ['flake', 'hunt', ...opt('--suite', a.suite), ...(Array.isArray(a.tests) && a.tests.length ? ['--tests', ...a.tests.filter((t): t is string => typeof t === 'string')] : a.changed === true ? ['--changed'] : []), ...opt('--budget', a.budget)],
  },
  {
    name: 'bbyu_flake_repro',
    description: 'Rerun the condition a hunt found for a flaky finding and print the shell command that reproduces it, with the fail rate.',
    inputSchema: schema({ id: str('The flaky finding id (bbyu-xxxxx).'), reps: { type: 'integer', minimum: 1, description: 'How many runs.' } }, ['id']),
    argv: (a) => ['flake', 'repro', String(a.id ?? ''), ...opt('--reps', a.reps)],
  },
  {
    name: 'bbyu_flake_verify',
    description:
      'After your fix: rerun the repro on the working tree until it rules out the recorded fail rate, and close the finding. Refuses a change that only hides the flake (retry, longer timeout, sleep, skip, looser assertion, serial module). Error when the flake is not confirmed fixed.',
    inputSchema: schema({ id: str('The flaky finding id.') }, ['id']),
    argv: (a) => ['flake', 'verify', String(a.id ?? '')],
  },
  {
    name: 'bbyu_flake_nominate',
    description:
      'For a flaky finding no hunt could class (needs inference: on): name the cause class you read in the failure text and the test (self-pollution, order, async-wait, concurrency, time, random, external, memory-pressure, gpu-contention). bbyu runs that class\'s perturbations; the class is shown only if they reproduce the failure, else the nomination stays hidden.',
    inputSchema: schema({ id: str('The flaky finding id.'), class: str('The cause class.'), model: str('The model that made the call.'), critique: str('Why: the line in the failure or the test that points to the class.') }, ['id', 'class', 'model']),
    argv: (a) => ['flake', 'nominate', String(a.id ?? ''), '--class', String(a.class ?? ''), '--model', String(a.model ?? ''), ...opt('--critique', a.critique)],
  },
  {
    name: 'bbyu_diff',
    description: 'Verdict on the change against a ref (default: the merge base): seconds added, new findings, weakened tests, and what new tests kill.',
    inputSchema: schema({ ref: str('The git ref to compare against.') }),
    argv: (a) => ['change', 'diff', ...(typeof a.ref === 'string' && a.ref ? [a.ref] : [])],
  },
  {
    name: 'bbyu_ab_last',
    description: 'The last finished A/B experiment: speed-up with its confidence interval, the quality axes and the verdict.',
    inputSchema: schema({ suite: str('Only experiments on this suite.') }),
    argv: (a) => ['ab', '--last', ...opt('--suite', a.suite)],
  },
  {
    name: 'bbyu_advise',
    description:
      'Hot spots mapped to speed-up strategies, slowest stake first: the tests, the seconds at stake, the native construct to use in this stack, and the bbyu ab command (with the axes it must measure) that would prove the change kept quality. A hypothesis, not a saving; it never proposes removing a test.',
    inputSchema: schema({ suite: str('The suite; every suite when left out.'), top: { type: 'integer', minimum: 1, description: 'At most this many items per suite.' } }),
    argv: (a) => ['suite', 'advise', ...opt('--suite', a.suite), ...opt('--top', a.top)],
  },
  {
    name: 'bbyu_claims_pending',
    description:
      'Tests with no claim for their current source, with that source and the claim format (needs inference: on). Read each test and answer with bbyu_claims_set: given, when, observable, and the code files it pins down.',
    inputSchema: schema({ suite: str('The suite; needed when there are several.'), limit: { type: 'integer', minimum: 1, description: 'At most this many tests.' } }),
    argv: (a) => ['quality', 'claims', 'pending', '--json', ...opt('--suite', a.suite), ...opt('--limit', a.limit)],
  },
  {
    name: 'bbyu_claims_set',
    description: 'Store claims you wrote for pending tests. Each: {test, source_hash, given, when, observable, files, model}. A claim on changed source is refused.',
    inputSchema: schema({ suite: str('The suite; needed when there are several.'), claims: { type: 'array', items: { type: 'object' }, description: 'The claims, as bbyu_claims_pending describes them.' } }, ['claims']),
    argv: (a) => ['quality', 'claims', 'set', ...opt('--suite', a.suite), '--data', JSON.stringify(a.claims ?? [])],
  },
  {
    name: 'bbyu_claims_pairs',
    description: 'Claims that read alike, the dearer test first, each with the yes or no question to answer through bbyu_claims_judge. cross_layer keeps pairs from two different layers.',
    inputSchema: schema({ suite: str('The suite; needed when there are several.'), cross_layer: { type: 'boolean', description: 'Only pairs whose tests sit in different declared layers.' } }),
    argv: (a) => ['quality', 'claims', 'pairs', '--json', ...opt('--suite', a.suite), ...(a.cross_layer === true ? ['--cross-layer'] : [])],
  },
  {
    name: 'bbyu_claims_judge',
    description: 'Your answers to pair questions: [{input_hash, same: yes|no, critique, model}]. A yes is a hidden nomination until `bbyu quality claims convict` confirms it; a pair is never judged twice.',
    inputSchema: schema({ suite: str('The suite; needed when there are several.'), answers: { type: 'array', items: { type: 'object' }, description: 'One answer per pair.' } }, ['answers']),
    argv: (a) => ['quality', 'claims', 'judge', ...opt('--suite', a.suite), '--data', JSON.stringify(a.answers ?? [])],
  },
  {
    name: 'bbyu_weak_oracle',
    description:
      'Propose the bug a test\'s name promises to catch: {test, source_hash, model, mutant: {file, start: {line, column}, end: {line, column}, replacement}}. bbyu runs the test on it; it is a finding only if the test stays green.',
    inputSchema: schema({ suite: str('The suite; needed when there are several.'), proposal: { type: 'object', description: 'The test and the bug, as above.' } }, ['proposal']),
    argv: (a) => ['quality', 'claims', 'weak-oracle', ...opt('--suite', a.suite), '--data', JSON.stringify(a.proposal ?? {})],
  },
]

/** Protocol versions this server speaks; it answers in the client's when it is one of these. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const INSTRUCTIONS =
  'bbyu measures and guards this repo\'s test suite. Call bbyu_prime with the files you will change at the start of a task. Never weaken or delete a test to get green; bbyu_diff shows weakened tests. A flaky test is fixed at its cause: bbyu_flake_repro, fix in the idiom, then bbyu_flake_verify. Before finishing, `bbyu check --new` must pass.'

interface Request {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/** Answer one JSON-RPC message; null for a notification. */
export async function handle(msg: Request, run: Run, version: string): Promise<object | null> {
  const id = msg.id
  if (id === undefined || id === null) return null
  const ok = (result: object) => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bbyu', version },
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === msg.params?.name)
      if (!tool) return fail(-32602, `unknown tool: ${String(msg.params?.name)}`)
      const args = (msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}) as Record<string, unknown>
      const missing = (tool.inputSchema.required ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '')
      if (missing.length) return ok({ content: [{ type: 'text', text: `missing argument: ${missing.join(', ')}` }], isError: true })
      try {
        const r = await run(tool.argv(args))
        const text = (r.out + (r.err ? (r.out ? '\n' : '') + r.err : '')).trim() || '(no output)'
        return ok({ content: [{ type: 'text', text }], isError: r.code !== 0 })
      } catch (e) {
        return ok({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true })
      }
    }
    default:
      return fail(-32601, `method not found: ${String(msg.method)}`)
  }
}

/** Serve until `input` ends. Messages are handled one at a time, in order. */
export async function serve(input: Readable, output: Writable, run: Run, version: string): Promise<void> {
  const send = (o: object) => output.write(JSON.stringify(o) + '\n')
  for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
    const text = raw.trim()
    if (!text) continue
    let msg: Request
    try {
      msg = JSON.parse(text) as Request
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      continue
    }
    const reply = await handle(msg, run, version)
    if (reply) send(reply)
  }
}
