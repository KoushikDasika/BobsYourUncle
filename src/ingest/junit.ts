import type { TestResult, TestStatus } from '../core/model.js'
import { normalizePath } from '../core/glob.js'
import { xmlEvents } from '../core/xml.js'

export interface JunitOptions {
  suite: string
  /**
   * Extension for the GdUnit4 shape, where `package` is the directory and
   * `classname` the file stem. Defaults to `.gd`, the only producer of that shape
   * among bbyu's runners.
   */
  stemExt?: string
}

export interface JunitSummary {
  suites: number
  results: TestResult[]
}

interface Frame {
  attrs: Record<string, string>
}

/**
 * Parse JUnit XML. File resolution, first match wins: `testcase@file`,
 * `testsuite@file`, GdUnit4's `package` + `classname` (+ `.gd`), a dotted
 * `classname` turned into a path, then the suite name.
 */
export function parseJunit(xml: string, opts: JunitOptions): JunitSummary {
  const r = new JunitReader(opts)
  for (const ev of xmlEvents(xml)) {
    if (ev.type === 'open') r.open(ev.name, ev.attrs)
    else if (ev.type === 'text') r.text(ev.text)
    else r.close(ev.name)
  }
  return { suites: r.suites, results: r.results }
}

const OUTCOME: Record<string, TestStatus> = { failure: 'failed', error: 'error', skipped: 'skipped' }

/** Enough of a failure body to reach its first stack frame. */
const DETAIL_MAX = 8192

class JunitReader {
  readonly results: TestResult[] = []
  suites = 0
  private readonly suiteStack: Frame[] = []
  private current: { attrs: Record<string, string>; status: TestStatus; message?: string; detail?: string; inMessage: boolean } | null = null

  constructor(private readonly opts: JunitOptions) {}

  open(name: string, attrs: Record<string, string>) {
    if (name === 'testsuite') {
      this.suiteStack.push({ attrs })
      this.suites++
    } else if (name === 'testcase') this.current = { attrs, status: 'passed', inMessage: false }
    else if (this.current && OUTCOME[name]) {
      this.current.status = OUTCOME[name]
      this.current.message = attrs.message ?? this.current.message
      this.current.inMessage = true
    }
  }

  text(t: string) {
    if (!this.current?.inMessage) return
    if (!this.current.message) this.current.message = t.trim().split('\n')[0]
    if ((this.current.detail ?? '').length < DETAIL_MAX) this.current.detail = ((this.current.detail ?? '') + t).slice(0, DETAIL_MAX)
  }

  close(name: string) {
    if (name === 'testsuite') this.suiteStack.pop()
    else if (OUTCOME[name] && this.current) this.current.inMessage = false
    else if (name === 'testcase' && this.current) this.finishCase(this.current)
  }

  private finishCase(c: NonNullable<JunitReader['current']>) {
    const seconds = Number(c.attrs.time ?? 0)
    this.results.push({
      suite: this.opts.suite,
      file: resolveFile(c.attrs, this.suiteStack.at(-1)?.attrs ?? {}, this.opts.stemExt ?? '.gd'),
      case: c.attrs.name ?? '(unnamed)',
      project: '',
      status: c.status,
      seconds: Number.isFinite(seconds) ? seconds : 0,
      attempt: 1,
      ...(c.message ? { message: c.message } : {}),
      ...(c.detail?.trim() ? { detail: c.detail.trim() } : {}),
    })
    this.current = null
  }
}

function resolveFile(tc: Record<string, string>, ts: Record<string, string>, stemExt: string): string {
  const clean = (p: string) => normalizePath(p.replace(/^res:\/\//, ''))
  if (tc.file) return clean(tc.file)
  if (ts.file) return clean(ts.file)
  const cls = tc.classname ?? ts.name ?? ''
  const pkg = ts.package ?? ''
  if (pkg && cls && !cls.includes('.') && (pkg.includes('/') || pkg.startsWith('res://') || /^tests?$/.test(pkg))) {
    return clean(`${pkg}/${cls}${stemExt}`)
  }
  if (cls.includes('.')) return cls.replace(/\./g, '/')
  return cls || ts.name || '(unknown)'
}
