/** Small, seeded statistics for bbyu. Pure; no clock, no Math.random. */

export function median(xs: readonly number[]): number {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** mulberry32: a tiny seeded PRNG returning floats in [0, 1). */
/** A Fisher-Yates shuffle with the given generator; the input is not changed. */
export function shuffled<T>(xs: readonly T[], rand: () => number): T[] {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}

export function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The q-quantile (0..1) of sorted values, linear between ranks. */
export function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return NaN
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

export interface RatioEstimate {
  /** median(a) / median(b): above 1 means b is faster. */
  ratio: number
  low: number
  high: number
  level: number
  resamples: number
  seed: number
  pairs: number
}

/**
 * Ratio of medians with a percentile bootstrap interval over paired
 * repetitions: pair i is (a[i], b[i]), and a resample draws whole pairs.
 */
export function bootstrapRatioOfMedians(a: readonly number[], b: readonly number[], opts: { seed: number; resamples?: number; level?: number }): RatioEstimate {
  const n = Math.min(a.length, b.length)
  if (n === 0) throw new Error('bootstrap needs at least one pair')
  const resamples = opts.resamples ?? 4000
  const level = opts.level ?? 0.95
  const rand = prng(opts.seed)
  const ratios: number[] = new Array(resamples)
  const ra: number[] = new Array(n)
  const rb: number[] = new Array(n)
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i++) {
      const k = Math.floor(rand() * n)
      ra[i] = a[k]
      rb[i] = b[k]
    }
    ratios[r] = median(ra) / median(rb)
  }
  ratios.sort((x, y) => x - y)
  const tail = (1 - level) / 2
  return {
    ratio: median(a.slice(0, n)) / median(b.slice(0, n)),
    low: quantile(ratios, tail),
    high: quantile(ratios, 1 - tail),
    level,
    resamples,
    seed: opts.seed,
    pairs: n,
  }
}

/** z for a two-sided 95% interval. */
const Z95 = 1.959963984540054

/** The Wilson score interval for k successes in n trials, at 95%. [0, 1] when n is 0. */
export function wilson(k: number, n: number): { low: number; high: number } {
  if (n <= 0) return { low: 0, high: 1 }
  const p = k / n
  const z2 = Z95 * Z95
  const centre = p + z2 / (2 * n)
  const spread = Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))
  const d = 1 + z2 / n
  return { low: Math.max(0, (centre - spread) / d), high: Math.min(1, (centre + spread) / d) }
}

/** The smallest flake rate that n clean runs would have shown with 95% probability: 1 − 0.05^(1/n). 1 with no runs. */
export function detectionFloor(n: number): number {
  return n > 0 ? 1 - 0.05 ** (1 / n) : 1
}

/** Runs needed to see a flake of rate p at least once with 95% probability: ceil(ln 0.05 / ln(1 − p)). */
export function runsToConfirm(p: number): number {
  if (p >= 1) return 1
  if (p <= 0) return Infinity
  return Math.ceil(Math.log(0.05) / Math.log(1 - p))
}
