import net from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { implsFor } from '../../src/rules/registry.js'
import { runCase } from '../../src/rules/tester.js'
import type { Lang } from '../../src/rules/types.js'

/** Every rule for a language: each invalid snippet gives exactly its expected diagnostics, each valid one none. */
export function ruleCases(lang: Lang): void {
  // Rules are pure: deny the network so any socket or fetch fails the case.
  beforeAll(() => {
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('rule tests run with the network denied')
    })
    vi.stubGlobal('fetch', () => {
      throw new Error('rule tests run with the network denied')
    })
  })
  afterAll(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  for (const impl of implsFor(lang)) {
    describe(impl.rule, () => {
      impl.valid.forEach((c, i) => {
        it(`valid ${i + 1}`, async () => {
          expect(await runCase(impl, c)).toEqual([])
        })
      })
      impl.invalid.forEach((c, i) => {
        it(`invalid ${i + 1}`, async () => {
          const got = await runCase(impl, c)
          expect(got.map((d) => ({ line: d.start.line, message: d.message }))).toEqual(c.errors)
          expect(got.every((d) => d.rule === impl.rule && d.fix.length > 0)).toBe(true)
        })
      })
    })
  }
}
