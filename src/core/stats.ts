/** Small, seeded statistics for bbyu. Pure; no clock, no Math.random. */

export function median(xs: readonly number[]): number {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** A Fisher-Yates shuffle with the given generator; the input is not changed. */
export function shuffled<T>(xs: readonly T[], rand: () => number): T[] {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}

/** mulberry32: a tiny seeded PRNG returning floats in [0, 1). */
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
 * The fewest paired repetitions a speed verdict may rest on. With n pairs even
 * the most cautious distribution-free lower bound, the smallest pair ratio,
 * lies above the true median ratio with probability (1/2)^n: 6.3% at four,
 * 3.1% at five. Simulated (test/calibration.test.ts), the bootstrap interval
 * below covers the true ratio about 75% of the time at three pairs and 93 to
 * 94% at five.
 */
export const MIN_PAIRS = 5

/**
 * Ratio of medians with a percentile bootstrap interval over paired
 * repetitions: pair i is (a[i], b[i]), and a resample draws whole pairs.
 * Durations must be positive: a zero or a negative one is a broken
 * measurement, and would make the ratio infinite or change its sign.
 */
export function bootstrapRatioOfMedians(a: readonly number[], b: readonly number[], opts: { seed: number; resamples?: number; level?: number }): RatioEstimate {
  const n = Math.min(a.length, b.length)
  if (n === 0) throw new Error('bootstrap needs at least one pair')
  for (const x of [...a.slice(0, n), ...b.slice(0, n)]) if (!(x > 0) || !Number.isFinite(x)) throw new Error(`bootstrap needs positive durations, got ${x}`)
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

/** ln C(n, k), by summing logs: exact enough for the few dozen repetitions an experiment has. */
function logChoose(n: number, k: number): number {
  let s = 0
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i)
  return s
}

/**
 * Fisher's exact test, one-sided: the probability of at least `fb` of the
 * `fa + fb` failures falling among B's `nb` runs, if a run fails as often in B
 * as in A. Small when B fails more than chance would give it.
 */
export function fisherUpper(fb: number, nb: number, fa: number, na: number): number {
  const failures = fa + fb
  const total = na + nb
  if (nb <= 0 || na <= 0 || failures <= 0) return 1
  const all = logChoose(total, failures)
  let p = 0
  for (let k = fb; k <= Math.min(failures, nb); k++) if (failures - k <= na) p += Math.exp(logChoose(nb, k) + logChoose(na, failures - k) - all)
  return Math.min(1, p)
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

/** Mann-Whitney U of `x` over `y`: pairs where x is higher, ties counting half. */
function mannWhitneyU(x: readonly number[], y: readonly number[]): number {
  let u = 0
  for (const a of x) for (const b of y) u += a > b ? 1 : a === b ? 0.5 : 0
  return u
}

/** The standard normal upper tail, P(Z > z) (Abramowitz and Stegun 26.2.17, error below 1e-7). */
export function normalUpper(z: number): number {
  if (z < 0) return 1 - normalUpper(-z)
  const t = 1 / (1 + 0.2316419 * z)
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * poly
}

export interface AucEstimate {
  /** P(a failing observation saw higher load than a passing one), ties counting half. */
  auc: number
  low: number
  high: number
  /** One-sided p-value against "no association" (AUC 0.5): normal approximation of Mann-Whitney U with a tie correction. */
  p: number
  fail: number
  pass: number
}

/**
 * The AUC of `fail` against `pass` (Mann-Whitney), with a seeded percentile
 * bootstrap 95% interval that resamples each group on its own.
 */
export function auc(fail: readonly number[], pass: readonly number[], opts: { seed: number; resamples?: number; level?: number } = { seed: 1 }): AucEstimate {
  const n1 = fail.length
  const n2 = pass.length
  if (!n1 || !n2) throw new Error('auc needs a failing and a passing observation')
  const est = mannWhitneyU(fail, pass) / (n1 * n2)
  const resamples = opts.resamples ?? 2000
  const level = opts.level ?? 0.95
  const rand = prng(opts.seed)
  const draw = (xs: readonly number[]) => xs.map(() => xs[Math.floor(rand() * xs.length)]!)
  const boot: number[] = new Array(resamples)
  for (let r = 0; r < resamples; r++) boot[r] = mannWhitneyU(draw(fail), draw(pass)) / (n1 * n2)
  boot.sort((a, b) => a - b)
  const tail = (1 - level) / 2
  return { auc: est, low: quantile(boot, tail), high: quantile(boot, 1 - tail), p: mannWhitneyP(fail, pass), fail: n1, pass: n2 }
}

/** One-sided p of U as large as observed under no association, with the tie-corrected variance and a continuity correction. */
function mannWhitneyP(fail: readonly number[], pass: readonly number[]): number {
  const n1 = fail.length
  const n2 = pass.length
  const n = n1 + n2
  const counts = new Map<number, number>()
  for (const v of [...fail, ...pass]) counts.set(v, (counts.get(v) ?? 0) + 1)
  let ties = 0
  for (const t of counts.values()) ties += t ** 3 - t
  const variance = ((n1 * n2) / 12) * (n + 1 - ties / (n * (n - 1)))
  if (variance <= 0) return 1
  const z = (mannWhitneyU(fail, pass) - (n1 * n2) / 2 - 0.5) / Math.sqrt(variance)
  return normalUpper(z)
}

/** Holm's step-down adjustment of p-values, in the order given. */
export function holm(ps: readonly number[]): number[] {
  const m = ps.length
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p)
  const out = new Array<number>(m)
  let running = 0
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p))
    out[i] = running
  })
  return out
}
