import type { ReportFormat, TestResult } from '../core/model.js'
import { parseJunit } from './junit.js'
import { parsePlaywrightJson, parsePlaywrightList } from './playwright.js'
import { parseShardTimes } from './shard-times.js'

export { ParseError } from './shard-times.js'

/** Parse any supported report into results for `suite`. */
export function parseReport(text: string, format: ReportFormat, suite: string): TestResult[] {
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
