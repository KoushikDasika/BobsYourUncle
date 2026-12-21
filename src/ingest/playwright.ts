import path from 'node:path'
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
  /** ISO time the attempt started. */
  startTime?: string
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

/**
 * A spec file as the suite's cwd sees it. The JSON reporter names files
 * relative to `config.rootDir` (the test directory); the list reporter names
 * them relative to where Playwright ran. Resolving against the rootDir gives
 * both the same path. A rootDir outside the cwd (a report from another
 * machine) leaves the file as the report gives it.
 */
function specPath(file: string, rootDir: string | undefined, cwd: string | undefined): string {
  if (!rootDir || !cwd || !path.isAbsolute(rootDir)) return normalizePath(file)
  const rel = path.relative(cwd, path.resolve(rootDir, file))
  return rel.startsWith('..') || path.isAbsolute(rel) ? normalizePath(file) : normalizePath(rel)
}

/** Playwright's JSON reporter. One result per attempt; `retry` 0 is attempt 1. `cwd`: the suite's directory, for file paths. */
export function parsePlaywrightJson(text: string, suite: string, cwd?: string): TestResult[] {
  let doc: { suites?: PwSuite[]; config?: { rootDir?: string } }
  try {
    doc = JSON.parse(text)
  } catch (e) {
    throw new ParseError(`playwright-json: not JSON: ${(e as Error).message}`)
  }
  if (!doc || !Array.isArray(doc.suites)) throw new ParseError('playwright-json: no "suites" array; is this the JSON reporter output?')
  const out: TestResult[] = []
  const walk = (s: PwSuite, file: string, titles: string[]) => {
    for (const spec of s.specs ?? []) out.push(...specResults(spec, suite, specPath(spec.file ?? file, doc.config?.rootDir, cwd), [...titles, spec.title].join(TITLE_SEP)))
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
        ...(startMs(r.startTime) ?? {}),
      }
    }),
  )
}

function startMs(at: string | undefined): { startMs: number } | null {
  const t = at ? Date.parse(at) : NaN
  return Number.isFinite(t) ? { startMs: t } : null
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

/** `  1) [project] › file:line:col › title ───`: the head of a failure's block after the results. */
const BLOCK_HEAD = /^\s*\d+\)\s+(?:\[([^\]]+)\]\s+›\s+)?(\S+?):\d+:\d+\s+›\s+(.*?)\s*─*\s*$/
/** `Retry #1 ───`: the next attempt's error inside a block. */
const RETRY_HEAD = /^\s*Retry #(\d+)\s*─*\s*$/
/** The summary after the blocks: `  1 failed`, `  2 passed (2.8m)`. */
const SUMMARY = /^\s*\d+\s+(failed|passed|flaky|skipped|did not run|interrupted)\b/
/** The error's own line: `Error: ...`, `TimeoutError: ...`; not `Error Context:`. */
const ERROR_LINE = /^\s*(?!Error Context:)[A-Za-z]*Error\b[^:]*:/

interface ListFailure {
  file: string
  case: string
  project: string
  attempt: number
  lines: string[]
}

/** The failure blocks: per test and attempt, the lines up to the next block, retry or summary. */
function failureBlocks(lines: string[]): ListFailure[] {
  const out: ListFailure[] = []
  let cur: ListFailure | undefined
  for (const line of lines) {
    const head = BLOCK_HEAD.exec(line)
    const retry = cur && RETRY_HEAD.exec(line)
    if (head) {
      cur = { file: normalizePath(head[2]!), case: head[3]!, project: head[1] ?? '', attempt: 1, lines: [] }
      out.push(cur)
    } else if (cur && retry) {
      cur = { file: cur.file, case: cur.case, project: cur.project, attempt: Number(retry[1]) + 1, lines: [] }
      out.push(cur)
    } else if (SUMMARY.test(line)) cur = undefined
    else cur?.lines.push(line)
  }
  return out
}

/** A block's message (its error line, else its first line) and detail (the text before the attachments). */
function blockError(b: ListFailure): { message?: string; detail?: string } {
  const end = b.lines.findIndex((l) => /^\s*(attachment #\d+:|Error Context:)/.test(l))
  const body = (end < 0 ? b.lines : b.lines.slice(0, end)).map((l) => l.trimEnd())
  const message = (body.find((l) => ERROR_LINE.test(l)) ?? body.find((l) => l.trim()))?.trim()
  const detail = body.join('\n').trim()
  return { ...(message ? { message } : {}), ...(detail ? { detail } : {}) }
}

/**
 * Playwright's `list` reporter log: ANSI codes stripped, `[WebServer]` and other
 * lines ignored. Reads `✓ n [project] › file:line:col › title (345ms|1.2s|1.8m)`,
 * and gives each failed result the error of its numbered failure block.
 */
export function parsePlaywrightList(text: string, suite: string): TestResult[] {
  const out: TestResult[] = []
  const lines = text.split(/\r?\n/).map((raw) => raw.replace(ANSI, '').replace(/\r/g, ''))
  for (const line of lines) {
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
  for (const b of failureBlocks(lines)) {
    const hit = out.find((r) => r.status === 'failed' && r.file === b.file && r.case === b.case && (r.project ?? '') === b.project && r.attempt === b.attempt && !r.message)
    if (hit) Object.assign(hit, blockError(b))
  }
  return out
}
