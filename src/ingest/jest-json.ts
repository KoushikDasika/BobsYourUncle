import type { TestResult, TestStatus } from '../core/model.js'
import { relativeTo } from '../core/glob.js'
import { TITLE_SEP } from './playwright.js'
import { ParseError } from './shard-times.js'

interface JestCase {
  ancestorTitles?: string[]
  title?: string
  status?: string
  duration?: number | null
  failureMessages?: string[] | null
  startAt?: number | null
}
interface JestFile {
  name?: string
  status?: string
  message?: string
  startTime?: number
  assertionResults?: JestCase[]
}

const STATUS: Record<string, TestStatus> = { passed: 'passed', failed: 'failed', skipped: 'skipped', pending: 'skipped', todo: 'skipped', disabled: 'skipped' }

/** The case that stands for a file that failed before any of its tests ran (an import that throws). */
export const NOT_LOADED = '(file did not load)'

const failure = (text: string | undefined) => (text ? { message: text.trim().split('\n')[0]!, detail: text } : {})

function fileResults(f: JestFile, suite: string, cwd: string | undefined): TestResult[] {
  const file = relativeTo(f.name ?? '(unknown)', cwd)
  const cases = f.assertionResults ?? []
  if (!cases.length && f.status === 'failed') return [{ suite, file, case: NOT_LOADED, project: '', status: 'error', seconds: 0, attempt: 1, ...failure(f.message) }]
  return cases.map((c) => ({
    suite,
    file,
    case: [...(c.ancestorTitles ?? []), c.title ?? '(unnamed)'].filter(Boolean).join(TITLE_SEP),
    project: '',
    status: STATUS[c.status ?? ''] ?? 'error',
    seconds: (c.duration ?? 0) / 1000,
    attempt: 1,
    ...failure(c.failureMessages?.join('\n')),
    ...(c.startAt ? { startMs: c.startAt } : {}),
  }))
}

/** Jest's `--json` report, which Vitest's `json` reporter writes too. */
export function parseJestJson(text: string, suite: string, cwd?: string): TestResult[] {
  let doc: { testResults?: JestFile[] }
  try {
    doc = JSON.parse(text)
  } catch (e) {
    throw new ParseError(`jest-json: not JSON: ${(e as Error).message}`)
  }
  if (!doc || !Array.isArray(doc.testResults)) throw new ParseError('jest-json: no "testResults" array; is this the report of jest --json or the Vitest json reporter?')
  return doc.testResults.flatMap((f) => fileResults(f, suite, cwd))
}
