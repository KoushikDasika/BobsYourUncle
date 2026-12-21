/** `bbyu claims …` (PLAN 6.3, 6.4): the host agent reads and judges; bbyu stores and convicts. */
import { loadConfig, type BbyuConfig } from '../core/config.js'
import { convictNominations, proposeWeakOracle, type ConvictionResult } from '../claims/convict.js'
import { httpEmbedder } from '../claims/embed.js'
import { nominations } from '../claims/nominations.js'
import { answerPairs, candidatePairs, pairQuestion, PAIR_QUESTION } from '../claims/pairs.js'
import { CLAIM_FORMAT, CLAIM_PROMPT_VERSION, ClaimsError, pendingClaims, setClaims } from '../claims/store.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

export const CLAIMS_USAGE = `  claims pending|set|pairs|judge|convict|weak-oracle|nominations [--suite S] [--json]
                             semantic nominations (needs \`inference: on\`): the agent writes one claim per
                             test (pending, set --data JSON), judges similar pairs (pairs [--cross-layer]
                             [--threshold T], judge --data JSON) and proposes bugs a test should catch
                             (weak-oracle --data JSON). convict [--id N ...] runs the experiment; only a
                             confirmed nomination becomes a finding a gate sees
`

/** The yes or no questions the skill gives the agent, by step. */
export const CLAIM_QUESTIONS = {
  claim: 'Write what the test proves as given (the state it sets up), when (the one action), observable (what it checks, as behaviour a caller sees), and files (the code it pins down). Domain words, no test names.',
  pair: PAIR_QUESTION,
  weakOracle: 'Name one bug in the code under test that this test\'s name promises to catch and that its assertions might miss. Give it as {file, start, end, replacement}: the smallest edit that makes the behaviour wrong.',
}

const SUBCOMMANDS = ['pending', 'set', 'pairs', 'judge', 'convict', 'weak-oracle', 'nominations'] as const

interface Ctx {
  args: Args
  root: string
  io: { out: (s: string) => void }
  stdin: () => Promise<string>
}

function pickSuite(config: BbyuConfig, only: string | undefined): string {
  const names = Object.keys(config.suites)
  const suite = only ?? (names.length === 1 ? names[0] : undefined)
  if (!suite) throw new UsageError(`claims needs --suite (have: ${names.join(', ') || 'none'})`)
  if (!config.suites[suite]) throw new UsageError(`no suite ${suite} in config`)
  return suite
}

async function readData(data: string | undefined, stdin: () => Promise<string>): Promise<unknown> {
  const text = data ?? (await stdin())
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new ClaimsError(`expected JSON (--data or stdin): ${(e as Error).message}`)
  }
}

const fmtConviction = (r: ConvictionResult) => `nomination #${r.nomination} ${r.rule}: ${r.verdict} (conviction #${r.conviction}): ${r.reason}${Array.isArray(r.record.lost) ? `\n  lost: ${(r.record.lost as string[]).join('; ')}` : ''}`

interface Opts {
  root: string
  config: BbyuConfig
  store: Store
  only: string | undefined
  data: string | undefined
  limit: string | undefined
  threshold: string | undefined
  crossLayer: boolean
  all: boolean
  ids: string[]
  stdin: () => Promise<string>
  out: (report: unknown, text: string) => void
}

const embedderOf = (config: BbyuConfig) => (config.embeddings ? httpEmbedder(config.embeddings.url, config.embeddings.model) : null)
const refusals = (r: { refused: { reason: string }[] }, label: (x: never) => string) =>
  r.refused.length ? `; refused ${r.refused.length}:\n${r.refused.map((x) => `  ${label(x as never)}: ${x.reason}`).join('\n')}` : ''

const HANDLERS: Record<(typeof SUBCOMMANDS)[number], (o: Opts) => Promise<number>> = {
  async pending(o) {
    const suite = pickSuite(o.config, o.only)
    const n = o.limit === undefined ? Infinity : Number(o.limit)
    if (!(n >= 1)) throw new UsageError('--limit expects a whole number of at least 1')
    const tests = await pendingClaims(o.root, o.store, o.config, suite, n)
    const text = tests.length ? tests.map((t) => `${t.test} [${t.source_hash}]`).join('\n') + `\n${tests.length} test(s) without a claim; --json gives their source` : 'every known test has a claim for its current source'
    o.out({ prompt_version: CLAIM_PROMPT_VERSION, question: CLAIM_QUESTIONS.claim, format: CLAIM_FORMAT, tests }, text)
    return 0
  },
  async set(o) {
    const r = await setClaims(o.root, o.store, o.config, pickSuite(o.config, o.only), await readData(o.data, o.stdin))
    o.out(r, `stored ${r.stored} claim(s)${refusals(r, (x: { test: string }) => x.test)}`)
    return r.refused.length ? 1 : 0
  },
  async pairs(o) {
    const suite = pickSuite(o.config, o.only)
    const t = o.threshold === undefined ? undefined : Number(o.threshold)
    if (t !== undefined && !(t >= 0 && t <= 1)) throw new UsageError('--threshold expects a number from 0 to 1')
    const r = await candidatePairs(o.root, o.store, o.config, suite, { crossLayer: o.crossLayer, ...(t !== undefined ? { threshold: t } : {}), embedder: embedderOf(o.config) })
    const judged = new Set(nominations(o.store, { suite, rule: 'duplicate-claim' }).map((x) => x.inputHash))
    const pairs = r.pairs.map((p) => ({ ...p, judged: judged.has(p.input_hash), question: pairQuestion(p) }))
    const side = (x: { test: string; seconds: number; layer: string | null }) => `${x.test} (${x.seconds.toFixed(2)} s${x.layer ? `, ${x.layer}` : ''})`
    const head = `${r.pairs.length} candidate pair(s) over ${r.claims} claim(s) (${r.method}${r.model ? ` ${r.model}` : ''} ≥ ${r.threshold}${r.crossLayer ? ', cross-layer' : ''})`
    o.out({ ...r, pairs }, [head, ...pairs.map((p) => `  ${p.similarity.toFixed(3)} ${side(p.dearer)} ~ ${side(p.cheaper)} ${p.judged ? '[judged]' : `[${p.input_hash}]`}`)].join('\n'))
    return 0
  },
  async judge(o) {
    const report = await candidatePairs(o.root, o.store, o.config, pickSuite(o.config, o.only), { embedder: embedderOf(o.config) })
    const r = answerPairs(o.store, o.root, o.config, report, await readData(o.data, o.stdin))
    o.out(r, `stored ${r.stored} judgement(s)${r.repeated ? `; ${r.repeated} already judged, unchanged` : ''}${refusals(r, (x: { input_hash: string }) => x.input_hash)}`)
    return r.refused.length ? 1 : 0
  },
  async 'weak-oracle'(o) {
    const r = await proposeWeakOracle(o.root, o.store, o.config, pickSuite(o.config, o.only), await readData(o.data, o.stdin))
    o.out(r, r.verdict === 'repeated' ? `nomination #${r.nomination}: ${r.reason}` : fmtConviction(r))
    return 0
  },
  async convict(o) {
    if (!o.all && !o.ids.length) throw new UsageError('claims convict needs --id N or --all')
    const waiting = () => nominations(o.store, { status: 'nominated', ...(o.only ? { suite: o.only } : {}) }).filter((n) => n.rule === 'duplicate-claim' || n.rule === 'weak-oracle')
    const targets = o.all ? waiting().map((n) => n.id) : o.ids.map(Number)
    if (targets.some((x) => !Number.isInteger(x))) throw new UsageError('--id expects a nomination number')
    const r = await convictNominations(o.root, o.store, o.config, targets)
    o.out(r, r.length ? r.map(fmtConviction).join('\n') : 'no nomination is waiting for a conviction')
    return 0
  },
  async nominations(o) {
    const list = nominations(o.store, o.only ? { suite: o.only } : {})
    o.out(list, list.length ? list.map((n) => `#${n.id} ${n.rule} ${n.status} ${n.subject} (${n.model}, ${n.promptVersion})`).join('\n') : 'no nominations')
    return 0
  },
}

export async function claimsCommand({ args, root, io, stdin }: Ctx): Promise<number> {
  const only = args.opt('--suite')
  const json = args.flag('--json')
  const data = args.opt('--data')
  const limit = args.opt('--limit')
  const threshold = args.opt('--threshold')
  const crossLayer = args.flag('--cross-layer')
  const all = args.flag('--all')
  const ids = args.opts('--id')
  const [sub, ...extra] = args.positionals()
  if (!sub || !(SUBCOMMANDS as readonly string[]).includes(sub)) throw new UsageError(`claims takes one of: ${SUBCOMMANDS.join(', ')}`)
  if (extra.length) throw new UsageError(`unexpected argument ${extra[0]}`)
  const { config } = loadConfig(root)
  if (config.inference !== 'on') throw new ClaimsError('inference is off in config: no claim or pair tool runs, so `bbyu check` stays deterministic. Set `inference: on` to use claims.')
  const out = (report: unknown, text: string) => io.out(json ? JSON.stringify(report, null, 2) + '\n' : text.endsWith('\n') ? text : text + '\n')
  const store = new Store(root)
  try {
    return await HANDLERS[sub as (typeof SUBCOMMANDS)[number]]({ root, config, store, only, data, limit, threshold, crossLayer, all, ids, stdin, out })
  } finally {
    store.close()
  }
}
