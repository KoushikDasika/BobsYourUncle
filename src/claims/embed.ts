/**
 * Claim similarity (PLAN 7.2): embeddings from an OpenAI-compatible
 * `/v1/embeddings` endpoint when one is configured, stored in `claims.embedding`
 * and compared by brute-force cosine; token-set similarity otherwise. The
 * embedder is injected, so no test opens a socket. bbyu sends no key.
 */
import type { Store } from '../store/db.js'
import type { Claim } from './store.js'
import { ClaimsError } from './store.js'

export interface Embedder {
  model: string
  embed(texts: string[]): Promise<number[][]>
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** An embedder over an OpenAI-compatible endpoint (a local llama-server works). */
export function httpEmbedder(url: string, model: string, fetchImpl: Fetch = globalThis.fetch as unknown as Fetch): Embedder {
  return {
    model,
    async embed(texts) {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: texts }) })
      if (!res.ok) throw new ClaimsError(`embeddings endpoint ${url} answered ${res.status}`)
      const body = (await res.json()) as { data?: { index?: number; embedding?: number[] }[] }
      const data = body.data ?? []
      if (data.length !== texts.length || data.some((d) => !Array.isArray(d.embedding))) throw new ClaimsError(`embeddings endpoint ${url} returned ${data.length} vectors for ${texts.length} texts`)
      return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding!)
    },
  }
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

/** Words that every claim shares by its format, so they say nothing about meaning. */
const STOP = new Set(['given', 'when', 'then', 'the', 'a', 'an', 'and', 'or', 'of', 'to', 'is', 'it', 'its', 'in', 'on', 'with', 'for', 'be', 'are', 'that'])

export function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w && !STOP.has(w)))
}

/** Jaccard similarity of two token sets. */
export function tokenSimilarity(a: string, b: string): number {
  const x = tokens(a)
  const y = tokens(b)
  if (!x.size && !y.size) return 0
  let both = 0
  for (const w of x) if (y.has(w)) both++
  return both / (x.size + y.size - both)
}

/** Embed claims that have no embedding from this model yet, and store the vectors. */
export async function ensureEmbeddings(store: Store, claims: Claim[], embedder: Embedder): Promise<number> {
  const todo = claims.filter((c) => !c.embedding || c.embeddingModel !== embedder.model)
  if (!todo.length) return 0
  const vectors = await embedder.embed(todo.map((c) => c.text))
  const st = store.db.prepare('UPDATE claims SET embedding=?, embedding_model=? WHERE id=?')
  store.tx(() => {
    todo.forEach((c, i) => {
      const v = new Float32Array(vectors[i])
      st.run(new Uint8Array(v.buffer), embedder.model, c.claimId)
      c.embedding = v
      c.embeddingModel = embedder.model
    })
  })
  return todo.length
}
