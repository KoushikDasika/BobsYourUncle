import { describe, expect, it } from 'vitest'
import { bootstrapRatioOfMedians, median, prng, quantile } from '../src/core/stats.js'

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
