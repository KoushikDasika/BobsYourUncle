import type { ReportFormat, TestResult } from '../core/model.js'
import { parseJunit } from './junit.js'
import { parseJestJson } from './jest-json.js'
import { parsePlaywrightJson, parsePlaywrightList } from './playwright.js'
import { parseShardTimes } from './shard-times.js'
import { noteGap } from '../core/gaps.js'
import { createHash } from 'node:crypto'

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
 * report gives them in full (JUnit) or says where they start (Playwright
 * JSON's rootDir).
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
  const results = parseFormat(text, format, suite, cwd)
  if (!results.length && claimsTests(text, format)) noteGap('ingest-loss', [format, 'no-case'], null, 'the report counts tests but no case was read')
  return results
}

function parseFormat(text: string, format: ReportFormat, suite: string, cwd?: string): TestResult[] {
  switch (format) {
    case 'junit':
      return junitResults(text, suite, cwd)
    case 'jest-json':
      return parseJestJson(text, suite, cwd)
    case 'playwright-json':
      return parsePlaywrightJson(text, suite, cwd)
    case 'playwright-list':
      return parsePlaywrightList(text, suite)
    case 'shard-times':
      return parseShardTimes(text, suite)
  }
}

/** JUnit results; elements bbyu does not read and cases without a time are ingest gaps. */
function junitResults(text: string, suite: string, cwd?: string): TestResult[] {
  const r = parseJunit(text, { suite, ...(cwd ? { cwd } : {}) })
  // The element's name is the report's, not bbyu's: the key holds its hash, the local note its name.
  for (const name of r.unknown) noteGap('ingest-loss', ['junit', 'unknown-element', createHash('sha1').update(name).digest('hex').slice(0, 8)], null, 'an element bbyu does not read', `<${name}>`)
  if (r.untimed) noteGap('ingest-loss', ['junit', 'missing-time'], null, `${r.untimed} case${r.untimed === 1 ? '' : 's'} without a time, recorded as 0 s`)
  return r.results
}

/** Whether a report says it holds tests: its own count, where the format has one. */
function claimsTests(text: string, format: ReportFormat): boolean {
  if (format === 'junit') return /<testsuites?\b[^>]*\btests="0*[1-9]/.test(text)
  if (format === 'jest-json') return Number((JSON.parse(text) as { numTotalTests?: unknown }).numTotalTests) > 0
  if (format === 'playwright-list') return /^\s*0*[1-9]\d*\s+(passed|failed|flaky)\b/m.test(text.replace(/\x1b\[[0-9;]*m/g, ''))
  if (format === 'playwright-json') {
    // The report has parsed by now, so it is JSON.
    const s = (JSON.parse(text) as { stats?: Record<string, unknown> }).stats ?? {}
    return ['expected', 'unexpected', 'flaky'].some((k) => Number(s[k]) > 0)
  }
  // shard-times has no count of its own, and a line it cannot read is an error.
  return false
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
