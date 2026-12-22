import { describe, expect, it } from 'vitest'
import { fisherUpper, auc, bootstrapRatioOfMedians, detectionFloor, holm, median, normalUpper, prng, quantile, runsToConfirm, wilson } from '../src/core/stats.js'

describe('median and quantile', () => {
  it('handles odd, even and empty input', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 3, 2])).toBe(2.5)
    expect(median([])).toBeNaN()
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3)
    expect(quantile([0, 10], 0.25)).toBe(2.5)
  })
})

describe('prng', () => {
  it('is deterministic per seed and stays in [0, 1)', () => {
    const a = prng(7)
    const b = prng(7)
    const xs = Array.from({ length: 1000 }, () => a())
    expect(Array.from({ length: 1000 }, () => b())).toEqual(xs)
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true)
    expect(prng(8)()).not.toBe(xs[0])
  })
})

describe('bootstrapRatioOfMedians', () => {
  const a = [1.0, 1.02, 0.98, 1.01, 0.99, 1.03]
  const b = [0.5, 0.51, 0.49, 0.52, 0.5, 0.48]

  it('is identical across two runs with the same seed', () => {
    expect(bootstrapRatioOfMedians(a, b, { seed: 1 })).toEqual(bootstrapRatioOfMedians(a, b, { seed: 1 }))
    expect(bootstrapRatioOfMedians(a, b, { seed: 1 })).not.toEqual(bootstrapRatioOfMedians(a, b, { seed: 2 }))
  })

  it('excludes 1 when b is clearly faster', () => {
    const r = bootstrapRatioOfMedians(a, b, { seed: 1 })
    expect(r.ratio).toBeCloseTo(2, 1)
    expect(r.low).toBeGreaterThan(1.8)
    expect(r.high).toBeLessThan(2.2)
    expect(r.pairs).toBe(6)
  })

  it('includes 1 for two samples of the same noise', () => {
    const rand = prng(42)
    const noisy = () => Array.from({ length: 7 }, () => 1 + (rand() - 0.5) * 0.1)
    const r = bootstrapRatioOfMedians(noisy(), noisy(), { seed: 3 })
    expect(r.low).toBeLessThan(1)
    expect(r.high).toBeGreaterThan(1)
  })

  it('pairs only as many repetitions as the shorter arm has', () => {
    expect(bootstrapRatioOfMedians([1, 1, 1, 9], [1, 1, 1], { seed: 1 }).pairs).toBe(3)
    expect(() => bootstrapRatioOfMedians([], [1], { seed: 1 })).toThrow()
  })
})

describe('flake statistics (docs/FLAKINESS.md 3)', () => {
  it('gives the 95% Wilson interval', () => {
    // Hand-computed with z = 1.96: p = 0.2, n = 10.
    const w = wilson(2, 10)
    expect(w.low).toBeCloseTo(0.0567, 4)
    expect(w.high).toBeCloseTo(0.5098, 4)
    expect(wilson(0, 5).low).toBe(0)
    expect(wilson(0, 5).high).toBeCloseTo(0.4345, 4)
    expect(wilson(5, 5).low).toBeCloseTo(0.5655, 4)
    expect(wilson(5, 5).high).toBe(1)
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 })
  })

  it('gives the detection floor and the runs needed to confirm a rate', () => {
    expect(detectionFloor(5).toFixed(3)).toBe('0.451')
    expect(detectionFloor(59).toFixed(3)).toBe('0.050')
    expect(detectionFloor(0)).toBe(1)
    expect(runsToConfirm(0.05).toFixed(0)).toBe('59')
    expect(runsToConfirm(0.01)).toBe(299)
    expect(runsToConfirm(1)).toBe(1)
    expect(runsToConfirm(0)).toBe(Infinity)
  })
})

describe('auc', () => {
  it('is 1 for fully separated groups, 0.5 for identical ones, and matches a hand count on a mixed one', () => {
    expect(auc([5, 6, 7], [1, 2, 3], { seed: 1 }).auc).toBe(1)
    expect(auc([1, 2, 3], [5, 6, 7], { seed: 1 }).auc).toBe(0)
    expect(auc([2, 2, 2], [2, 2, 2], { seed: 1 }).auc).toBe(0.5)
    expect(auc([1, 2, 3, 4], [1, 2, 3, 4], { seed: 1 }).auc).toBe(0.5)
    // Fail [3, 5, 7] against pass [2, 4, 5, 6]: 3 beats 1, 5 beats 2 and ties 1, 7 beats 4: (1 + 2.5 + 4) / 12.
    expect(auc([3, 5, 7], [2, 4, 5, 6], { seed: 1 }).auc).toBeCloseTo(7.5 / 12, 12)
  })

  it('gives the same bootstrap interval for one seed, an interval around the estimate, and a small p only for separation', () => {
    const f = [0.3, 0.5, 0.55, 0.7, 0.9]
    const p = [0.1, 0.2, 0.35, 0.4, 0.5, 0.6]
    const x = auc(f, p, { seed: 7 })
    expect(auc(f, p, { seed: 7 })).toEqual(x)
    expect(auc(f, p, { seed: 8 }).low).not.toBe(x.low)
    expect(x.low).toBeLessThanOrEqual(x.auc)
    expect(x.high).toBeGreaterThanOrEqual(x.auc)
    expect(auc([8, 9, 10, 11], [1, 2, 3, 4, 5, 6], { seed: 1 }).p).toBeCloseTo(0.0071, 3)
    expect(auc([1, 2, 3], [1, 2, 3], { seed: 1 }).p).toBeGreaterThan(0.5)
    expect(() => auc([], [1], { seed: 1 })).toThrow()
  })

  it('has a normal tail and a Holm step-down that match tables', () => {
    expect(normalUpper(1.959963984540054)).toBeCloseTo(0.025, 6)
    expect(normalUpper(0)).toBeCloseTo(0.5, 6)
    expect(normalUpper(-1)).toBeCloseTo(0.841345, 5)
    // Sorted 0.01, 0.02, 0.04 with m = 3: 0.03, max(0.03, 0.04), max(0.04, 0.04).
    expect(holm([0.04, 0.01, 0.02])).toEqual([0.04, 0.03, 0.04])
    expect(holm([0.5, 0.9])).toEqual([1, 1])
  })
})

describe('guards and the exact test', () => {
  it('refuses a duration that is zero, negative or not a number', () => {
    for (const bad of [0, -1, NaN, Infinity]) expect(() => bootstrapRatioOfMedians([1, 2], [1, bad], { seed: 1 })).toThrow(/positive durations/)
  })

  it("gives Fisher's one-sided p, against values worked by hand", () => {
    // 1 failure among 12 runs, 6 in each arm: it falls in B half the time.
    expect(fisherUpper(1, 6, 0, 6)).toBeCloseTo(0.5, 10)
    // All 3 failures in B: C(6,3) / C(12,3) = 20 / 220.
    expect(fisherUpper(3, 6, 0, 6)).toBeCloseTo(20 / 220, 10)
    // All 4: C(6,4) / C(12,4) = 15 / 495; all 5: C(6,5) / C(12,5) = 6 / 792.
    expect(fisherUpper(4, 6, 0, 6)).toBeCloseTo(15 / 495, 10)
    expect(fisherUpper(5, 6, 0, 6)).toBeCloseTo(6 / 792, 10)
    // 2 of 3 failures in B, or all 3: (C(6,2)·C(6,1) + C(6,3)) / C(12,3) = 110 / 220.
    expect(fisherUpper(2, 6, 1, 6)).toBeCloseTo(0.5, 10)
    expect(fisherUpper(0, 6, 0, 6)).toBe(1)
  })
})
