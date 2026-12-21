import type { TestResult, TestStatus } from '../core/model.js'
import { normalizePath } from '../core/glob.js'
import { ParseError } from './shard-times.js'

/** Playwright joins describe titles and the test title with this in its reporters. */
export const TITLE_SEP = ' › '

function mapStatus(s: string): TestStatus {
  switch (s) {
    case 'passed':
      return 'passed'
    case 'skipped':
      return 'skipped'
    case 'failed':
    case 'timedOut':
    case 'interrupted':
      return 'failed'
    default:
      return 'error'
  }
}

interface PwResult {
  status?: string
  duration?: number
  retry?: number
  error?: { message?: string; stack?: string }
}
interface PwTest {
  projectName?: string
  results?: PwResult[]
}
interface PwSpec {
  title: string
  file?: string
  tests?: PwTest[]
}
interface PwSuite {
  title?: string
  file?: string
  specs?: PwSpec[]
  suites?: PwSuite[]
}

/** Playwright's JSON reporter. One result per attempt; `retry` 0 is attempt 1. */
export function parsePlaywrightJson(text: string, suite: string): TestResult[] {
  let doc: { suites?: PwSuite[] }
  try {
    doc = JSON.parse(text)
  } catch (e) {
    throw new ParseError(`playwright-json: not JSON: ${(e as Error).message}`)
  }
  if (!doc || !Array.isArray(doc.suites)) throw new ParseError('playwright-json: no "suites" array; is this the JSON reporter output?')
  const out: TestResult[] = []
  const walk = (s: PwSuite, file: string, titles: string[]) => {
    for (const spec of s.specs ?? []) out.push(...specResults(spec, suite, normalizePath(spec.file ?? file), [...titles, spec.title].join(TITLE_SEP)))
    for (const child of s.suites ?? []) walk(child, child.file ?? file, [...titles, child.title ?? ''])
  }
  // Root suites are files; their title is the file path, not a describe block.
  for (const root of doc.suites) walk(root, root.file ?? root.title ?? '', [])
  return out
}

function specResults(spec: PwSpec, suite: string, file: string, name: string): TestResult[] {
  return (spec.tests ?? []).flatMap((t) =>
    (t.results ?? []).map((r) => {
      const msg = r.error?.message?.split('\n')[0]
      const detail = r.error?.stack ?? r.error?.message
      return {
        suite,
        file,
        case: name,
        project: t.projectName ?? '',
        status: mapStatus(r.status ?? ''),
        seconds: (r.duration ?? 0) / 1000,
        attempt: (r.retry ?? 0) + 1,
        ...(msg ? { message: msg } : {}),
        ...(detail ? { detail } : {}),
      }
    }),
  )
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g

const LIST_LINE =
  /^\s*(✓|✔|ok|✘|✗|×|x|-|°|±)\s+(\d+)\s+(?:\[([^\]]+)\]\s+›\s+)?(\S+?):(\d+):(\d+)\s+›\s+(.*?)(?:\s+\(retry #(\d+)\))?(?:\s+\((\d+(?:\.\d+)?)(ms|s|m|h)\))?\s*$/

const UNIT: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 }

function listStatus(mark: string): TestStatus {
  if (mark === '✓' || mark === '✔' || mark === 'ok' || mark === '±' || mark === '°') return mark === '°' ? 'skipped' : 'passed'
  if (mark === '-') return 'skipped'
  return 'failed'
}

/**
 * Playwright's `list` reporter log: ANSI codes stripped, `[WebServer]` and other
 * lines ignored. Reads `✓ n [project] › file:line:col › title (345ms|1.2s|1.8m)`.
 */
export function parsePlaywrightList(text: string, suite: string): TestResult[] {
  const out: TestResult[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(ANSI, '').replace(/\r/g, '')
    if (line.startsWith('[WebServer]')) continue
    const m = LIST_LINE.exec(line)
    if (!m) continue
    const [, mark, , project, file, , , title, retry, amount, unit] = m
    out.push({
      suite,
      file: normalizePath(file),
      case: title,
      project: project ?? '',
      status: listStatus(mark),
      seconds: amount ? Number(amount) * UNIT[unit] : 0,
      attempt: retry ? Number(retry) + 1 : 1,
    })
  }
  return out
}
