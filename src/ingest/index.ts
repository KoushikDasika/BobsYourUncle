import type { ReportFormat, TestResult } from '../core/model.js'
import { parseJunit } from './junit.js'
import { parsePlaywrightJson, parsePlaywrightList } from './playwright.js'
import { parseShardTimes } from './shard-times.js'

import { ParseError } from './shard-times.js'

export { ParseError }

/** Parse any supported report into results for `suite`. */
export function parseReport(text: string, format: ReportFormat, suite: string, cwd?: string): TestResult[] {
  return parseReports([text], format, suite, undefined, cwd)
}

/**
 * Several reports of one run (a sharded suite writes one per shard) as one
 * result list, in the order given. A test in two reports keeps both results
 * as attempts, so a duplicate shows instead of one overwriting the other.
 * `cwd` is the suite's directory: file paths are made relative to it where the
 * report says where its own paths start (Playwright JSON's rootDir).
 */
export function parseReports(texts: readonly string[], format: ReportFormat, suite: string, names?: readonly string[], cwd?: string): TestResult[] {
  return numberRepeats(
    texts.flatMap((t, i) => {
      try {
        return parseRaw(t, format, suite, cwd)
      } catch (e) {
        // With several reports, say which one is malformed.
        if (e instanceof ParseError && names?.[i] && texts.length > 1) throw new ParseError(`${names[i]}: ${e.message}`)
        throw e
      }
    }),
  )
}

function parseRaw(text: string, format: ReportFormat, suite: string, cwd?: string): TestResult[] {
  switch (format) {
    case 'junit':
      return parseJunit(text, { suite }).results
    case 'playwright-json':
      return parsePlaywrightJson(text, suite, cwd)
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
