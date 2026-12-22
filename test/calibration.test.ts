import { describe, expect, it } from 'vitest'
import { bootstrapRatioOfMedians, fisherUpper, MIN_PAIRS, prng } from '../src/core/stats.js'
import { flakesAxis, MIN_FLAKE_REPS, type Outcomes } from '../src/engine/axes.js'

/**
 * How often bbyu ab's verdict is wrong, measured by simulation: the functions
 * the verdict rests on are run on thousands of made-up experiments whose truth
 * is known. Seeded, so the rates below are the same on every run. The rates
 * found when this was written (1,500 experiments per row, 1,000 resamples):
 *
 *   pairs  false "faster" on identical arms  interval covers the truth
 *     3            up to 5.6%                       about 75%
 *     5            at most 1.0%                     93 to 94%
 *    10            at most 0.3%                     95 to 98%
 *
 * which is why a speed verdict needs MIN_PAIRS pairs.
 */

const SIMS = 600
const BAR = 1.05

/** Run-to-run noise as a share of the run time, drift a pair of runs shares, and how often a run is half as slow again. */
const NOISE = [
  { name: 'quiet host: 1% noise', sigma: 0.01, drift: 0, outlier: 0 },
  { name: '3% noise', sigma: 0.03, drift: 0, outlier: 0 },
  { name: 'busy host: 10% noise', sigma: 0.1, drift: 0, outlier: 0 },
  { name: '3% noise, load drifting 10% between pairs', sigma: 0.03, drift: 0.1, outlier: 0 },
  { name: '3% noise, one run in ten half as slow again', sigma: 0.03, drift: 0, outlier: 0.1 },
  { name: 'all of it: 10% noise, drift and slow runs', sigma: 0.1, drift: 0.1, outlier: 0.1 },
] as const

function simulate(pairs: number, noise: (typeof NOISE)[number], ratio: number, seed: number) {
  const rand = prng(seed)
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())
  let faster = 0
  let above = 0
  let covered = 0
  for (let s = 0; s < SIMS; s++) {
    const a: number[] = []
    const b: number[] = []
    for (let i = 0; i < pairs; i++) {
      const shared = Math.exp(noise.drift * gauss())
      const run = (mean: number) => mean * shared * Math.exp(noise.sigma * gauss()) * (rand() < noise.outlier ? 1.5 : 1)
      a.push(run(100 * ratio))
      b.push(run(100))
    }
    const e = bootstrapRatioOfMedians(a, b, { seed: s + 1, resamples: 1000 })
    if (e.low > BAR * ratio) faster++
    if (e.low > ratio) above++
    if (e.low <= ratio && e.high >= ratio) covered++
  }
  return { faster: faster / SIMS, above: above / SIMS, covered: covered / SIMS }
}

describe('the speed verdict, calibrated', () => {
  it.each(NOISE)('calls identical arms faster in at most 5% of experiments at the least pairs it accepts ($name)', (noise) => {
    const r = simulate(MIN_PAIRS, noise, 1, 11)
    expect(r.faster).toBeLessThanOrEqual(0.05)
  })

  it.each(NOISE)('puts the lower bound above the true ratio in at most 5% of experiments, and covers it in at least 90% ($name)', (noise) => {
    // B really 20% faster: the claim "at least this much faster" is wrong when the lower bound is above 1.2.
    const r = simulate(MIN_PAIRS, noise, 1.2, 23)
    expect(r.above).toBeLessThanOrEqual(0.05)
    expect(r.covered).toBeGreaterThanOrEqual(0.9)
  })

  it('shows why three pairs are refused: the "95%" interval covers the truth far less often', () => {
    const r = simulate(3, NOISE[2], 1, 11)
    expect(r.covered).toBeLessThan(0.85)
    expect(r.above).toBeGreaterThan(0.05)
  })
})

describe('the flake axis, calibrated', () => {
  const REPS = 6
  /** One test with the same flip rate in both arms: how often F calls it a regression, and how often it stays undecided. */
  function sameFlake(rate: number, seed: number) {
    const rand = prng(seed)
    const arm = (): Outcomes[] => Array.from({ length: REPS }, () => new Map([['t › shared', rand() < rate ? ('failed' as const) : ('passed' as const)]]))
    let lost = 0
    let oldRule = 0
    const N = 4000
    for (let i = 0; i < N; i++) {
      const a = arm()
      const b = arm()
      const r = flakesAxis.evaluate({ suite: 's', a: { reps: a }, b: { reps: b } })
      if (r.measured && !r.ok) lost++
      // The rule before: any test flaky in B and not in A is a loss.
      if ((r.data as { new: string[] }).new.length) oldRule++
    }
    return { lost: lost / N, oldRule: oldRule / N }
  }

  it.each([0.05, 0.2, 0.5, 0.8])('blames B for a flake both arms share in at most 5% of experiments (flip rate %f)', (rate) => {
    expect(REPS).toBeGreaterThanOrEqual(MIN_FLAKE_REPS)
    expect(sameFlake(rate, 7).lost).toBeLessThanOrEqual(0.05)
  })

  it('where the set rule it replaced blamed B in about one experiment in five', () => {
    const r = sameFlake(0.2, 7)
    expect(r.oldRule).toBeGreaterThan(0.15)
    expect(r.lost).toBeLessThan(0.01)
  })

  it('still sees a flake the change causes: B failing five of six where A never fails is a loss', () => {
    expect(fisherUpper(5, 6, 0, 6)).toBeLessThan(0.05)
    const reps = (fails: number): Outcomes[] => Array.from({ length: 6 }, (_, i) => new Map([['t › shared', i < fails ? ('failed' as const) : ('passed' as const)]]))
    expect(flakesAxis.evaluate({ suite: 's', a: { reps: reps(0) }, b: { reps: reps(5) } })).toMatchObject({ measured: true, ok: false })
  })
})
