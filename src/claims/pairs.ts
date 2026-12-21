/**
 * Duplicate-claim nomination (PLAN 6.3): pairs of claims that read alike, the
 * dearer test first, then a yes or no from a judge. The judge is injected: in
 * a session it is the host agent answering over MCP, in tests a counted fake.
 */
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { matchGlob, normalizePath } from '../core/glob.js'
import type { Store } from '../store/db.js'
import { cosine, ensureEmbeddings, tokenSimilarity, type Embedder } from './embed.js'
import { inputHash, nominationByHash, recordNomination, type Nomination } from './nominations.js'
import { ClaimsError, currentClaims, medianSeconds, type Claim } from './store.js'

export const PAIR_PROMPT_VERSION = 'pair-1'

export const PAIR_QUESTION =
  'Do these two tests check the same behaviour, so that a bug that fails one would also fail the other? Answer yes or no, with a one-sentence critique that names what differs if anything does.'

export interface PairSide {
  test_id: number
  test: string
  file: string
  name: string
  project: string
  claim: string
  files: string[]
  layer: string | null
  seconds: number
}

export interface CandidatePair {
  suite: string
  /** The dearer test: the one a duplicate finding would switch off. */
  dearer: PairSide
  cheaper: PairSide
  similarity: number
  input_hash: string
}

export interface PairsReport {
  suite: string
  method: 'cosine' | 'tokens'
  model: string | null
  threshold: number
  crossLayer: boolean
  claims: number
  pairs: CandidatePair[]
}

function side(store: Store, config: BbyuConfig, c: Claim): PairSide {
  const layers = Object.entries(config.suites[c.test.suite].layers)
  return {
    test_id: c.test.id,
    test: c.key,
    file: c.test.file,
    name: c.test.name,
    project: c.test.project,
    claim: c.text,
    files: c.files,
    layer: layers.find(([, g]) => matchGlob(g, c.test.file))?.[0] ?? null,
    seconds: medianSeconds(store, c.test.id),
  }
}

export const pairHash = (a: Pick<PairSide, 'test' | 'claim'>, b: Pick<PairSide, 'test' | 'claim'>) => inputHash(PAIR_PROMPT_VERSION, ...[`${a.test}\0${a.claim}`, `${b.test}\0${b.claim}`].sort())

/** Claims above the threshold, most alike first; `crossLayer` keeps pairs whose tests sit in two different declared layers. */
export async function candidatePairs(root: string, store: Store, config: BbyuConfig, suite: string, opts: { crossLayer?: boolean; threshold?: number; embedder?: Embedder | null } = {}): Promise<PairsReport> {
  if (!config.suites[suite]) throw new ClaimsError(`no suite ${suite} in config`)
  if (opts.crossLayer && !Object.keys(config.suites[suite].layers).length) throw new ClaimsError(`suite ${suite} declares no layers; --cross-layer needs \`layers\` in its config`)
  const claims = await currentClaims(root, store, config, suite)
  const embedder = opts.embedder ?? null
  if (embedder) await ensureEmbeddings(store, claims, embedder)
  const method = embedder ? 'cosine' : 'tokens'
  const threshold = opts.threshold ?? (embedder ? config.claims.threshold : config.claims.token_threshold)
  const sides = claims.map((c) => side(store, config, c))
  const pairs: CandidatePair[] = []
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const [a, b] = [sides[i], sides[j]]
      if (opts.crossLayer && (!a.layer || !b.layer || a.layer === b.layer)) continue
      const similarity = embedder ? cosine(claims[i].embedding!, claims[j].embedding!) : tokenSimilarity(a.claim, b.claim)
      if (similarity < threshold) continue
      const [dearer, cheaper] = a.seconds > b.seconds || (a.seconds === b.seconds && a.test > b.test) ? [a, b] : [b, a]
      pairs.push({ suite, dearer, cheaper, similarity: Math.round(similarity * 10000) / 10000, input_hash: pairHash(a, b) })
    }
  }
  pairs.sort((x, y) => y.similarity - x.similarity || x.input_hash.localeCompare(y.input_hash))
  return { suite, method, model: embedder?.model ?? null, threshold, crossLayer: !!opts.crossLayer, claims: claims.length, pairs }
}

export interface PairQuestion {
  rule: 'duplicate-claim'
  input_hash: string
  prompt_version: string
  question: string
  /** The two tests in an order set by the input hash, so the dearer one is not always first. */
  first: { test: string; claim: string }
  second: { test: string; claim: string }
}

export function pairQuestion(p: CandidatePair): PairQuestion {
  const swap = parseInt(p.input_hash.slice(-1), 16) % 2 === 1
  const [x, y] = swap ? [p.cheaper, p.dearer] : [p.dearer, p.cheaper]
  return { rule: 'duplicate-claim', input_hash: p.input_hash, prompt_version: PAIR_PROMPT_VERSION, question: PAIR_QUESTION, first: { test: x.test, claim: x.claim }, second: { test: y.test, claim: y.claim } }
}

export interface Judge {
  model: string
  ask(q: PairQuestion): Promise<{ same: boolean; critique: string }>
}

export interface PairAnswer {
  same: boolean
  critique: string
  model: string
}

/** Store one pair's judgement (once per input hash). */
export function recordPair(store: Store, root: string, config: BbyuConfig, p: CandidatePair, a: PairAnswer): { nomination: Nomination; created: boolean } {
  const cwd = config.suites[p.suite].cwd
  const files = [...new Set([...p.dearer.files, ...p.cheaper.files])].sort()
  return recordNomination(store, {
    rule: 'duplicate-claim',
    suite: p.suite,
    subject: `${p.dearer.test} | ${p.cheaper.test}`,
    inputHash: p.input_hash,
    model: a.model,
    promptVersion: PAIR_PROMPT_VERSION,
    answer: a.same,
    critique: a.critique,
    data: { dearer: p.dearer, cheaper: p.cheaper, files, similarity: p.similarity },
    file: normalizePath(path.join(cwd, p.dearer.file)),
    message: `${p.dearer.test} (${p.dearer.seconds.toFixed(2)} s${p.dearer.layer ? `, ${p.dearer.layer}` : ''}) and ${p.cheaper.test} (${p.cheaper.seconds.toFixed(2)} s${p.cheaper.layer ? `, ${p.cheaper.layer}` : ''}) may hold the same claim: ${a.critique}`,
    fix: 'Unconfirmed. `bbyu quality claims convict` switches the dearer test off and compares the kill sets on the claim\'s code before anything is reported.',
  })
}

/** Ask the judge about each pair not judged before. Returns how many questions it was asked. */
export async function judgePairs(store: Store, root: string, config: BbyuConfig, pairs: CandidatePair[], judge: Judge): Promise<{ asked: number; nominations: Nomination[] }> {
  let asked = 0
  const out: Nomination[] = []
  for (const p of pairs) {
    const known = nominationByHash(store, p.input_hash)
    if (known) {
      out.push(known)
      continue
    }
    asked++
    const a = await judge.ask(pairQuestion(p))
    out.push(recordPair(store, root, config, p, { ...a, model: judge.model }).nomination)
  }
  return { asked, nominations: out }
}

/** Answers the host agent gives over MCP or `claims judge`, matched to current pairs by input hash. */
export function answerPairs(store: Store, root: string, config: BbyuConfig, report: PairsReport, input: unknown): { stored: number; repeated: number; refused: { input_hash: string; reason: string }[] } {
  if (!Array.isArray(input)) throw new ClaimsError('claims judge expects a JSON array of {input_hash, same, critique, model}')
  const byHash = new Map(report.pairs.map((p) => [p.input_hash, p]))
  let stored = 0
  let repeated = 0
  const refused: { input_hash: string; reason: string }[] = []
  for (const raw of input) {
    const a = raw as { input_hash?: unknown; same?: unknown; critique?: unknown; model?: unknown }
    const hash = String(a?.input_hash ?? '')
    const p = byHash.get(hash)
    const same = a?.same === true || a?.same === 'yes' ? true : a?.same === false || a?.same === 'no' ? false : null
    if (!p) refused.push({ input_hash: hash, reason: 'no current candidate pair has this input hash; list them again with claims pairs' })
    else if (same === null || typeof a.model !== 'string' || !a.model) refused.push({ input_hash: hash, reason: 'needs same (yes or no) and model' })
    else {
      const r = recordPair(store, root, config, p, { same, critique: typeof a.critique === 'string' ? a.critique : '', model: a.model })
      if (r.created) stored++
      else repeated++
    }
  }
  return { stored, repeated, refused }
}
