import type { ReportFormat, TestResult } from '../core/model.js'
import { parseJunit } from './junit.js'
import { parsePlaywrightJson, parsePlaywrightList } from './playwright.js'
import { parseShardTimes } from './shard-times.js'

export { ParseError } from './shard-times.js'

/** Parse any supported report into results for `suite`. */
export function parseReport(text: string, format: ReportFormat, suite: string): TestResult[] {
  return numberRepeats(parseRaw(text, format, suite))
}

function parseRaw(text: string, format: ReportFormat, suite: string): TestResult[] {
  switch (format) {
    case 'junit':
      return parseJunit(text, { suite }).results
    case 'playwright-json':
      return parsePlaywrightJson(text, suite)
    case 'playwright-list':
      return parsePlaywrightList(text, suite)
    case 'shard-times':
      return parseShardTimes(text, suite)
  }
}

/**
 * A test that appears again in one report (`--repeat-each`, a repeated run in
 * one process, a JUnit file that lists a rerun) is numbered on from its
 * earlier attempts, so no execution overwrites another in the store.
 */
export function numberRepeats(results: TestResult[]): TestResult[] {
  const seen = new Map<string, { offset: number; max: number }>()
  return results.map((r) => {
    const key = `${r.file}\u0000${r.case}\u0000${r.project ?? ''}`
    const k = seen.get(key)
    if (!k) {
      seen.set(key, { offset: 0, max: r.attempt })
      return r
    }
    // Attempt 1 again starts a new copy; later attempts belong to the copy in progress.
    if (r.attempt === 1) k.offset = k.max
    const attempt = r.attempt + k.offset
    k.max = Math.max(k.max, attempt)
    return attempt === r.attempt ? r : { ...r, attempt }
  })
}
