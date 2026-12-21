import type { TestResult, TestStatus } from '../core/model.js'
import { normalizePath, relativeTo } from '../core/glob.js'
import { xmlEvents } from '../core/xml.js'

export interface JunitOptions {
  suite: string
  /**
   * Extension for the GdUnit4 shape, where `package` is the directory and
   * `classname` the file stem. Defaults to `.gd`, the only producer of that shape
   * among bbyu's runners.
   */
  stemExt?: string
  /** The directory the suite ran in: an absolute file under it is recorded relative to it, so two worktrees name a test the same. */
  cwd?: string
}

export interface JunitSummary {
  suites: number
  results: TestResult[]
  /** Elements bbyu does not read, by name: what they held is lost. */
  unknown: string[]
  /** Cases without a `time`, recorded as 0 seconds. */
  untimed: number
}

/** The JUnit elements bbyu reads or knowingly passes over (Ant, Surefire, GdUnit4, ExUnit formatters). */
const KNOWN = new Set(['testsuites', 'testsuite', 'testcase', 'failure', 'error', 'skipped', 'system-out', 'system-err', 'properties', 'property', 'rerunFailure', 'rerunError', 'flakyFailure', 'flakyError', 'stackTrace'])

interface Frame {
  attrs: Record<string, string>
}

/**
 * Parse JUnit XML. File resolution, first match wins: `testcase@file`,
 * `testsuite@file`, GdUnit4's `package` + `classname` (+ `.gd`), a `classname`
 * that is a path already (Vitest), a dotted `classname` turned into a path,
 * then the suite name.
 */
export function parseJunit(xml: string, opts: JunitOptions): JunitSummary {
  const r = new JunitReader(opts)
  for (const ev of xmlEvents(xml)) {
    if (ev.type === 'open') r.open(ev.name, ev.attrs)
    else if (ev.type === 'text') r.text(ev.text)
    else r.close(ev.name)
  }
  return { suites: r.suites, results: r.results, unknown: [...r.unknown].sort(), untimed: r.untimed }
}

const OUTCOME: Record<string, TestStatus> = { failure: 'failed', error: 'error', skipped: 'skipped' }

/** Enough of a failure body to reach its first stack frame. */
const DETAIL_MAX = 8192

class JunitReader {
  readonly results: TestResult[] = []
  readonly unknown = new Set<string>()
  untimed = 0
  suites = 0
  private readonly suiteStack: Frame[] = []
  /** Per open suite: when its next case started (epoch ms), from its `timestamp` plus the times of the cases before. */
  private readonly clock: (number | null)[] = []
  private current: { attrs: Record<string, string>; status: TestStatus; message?: string; detail?: string; inMessage: boolean } | null = null

  constructor(private readonly opts: JunitOptions) {}

  open(name: string, attrs: Record<string, string>) {
    if (!KNOWN.has(name)) this.unknown.add(name)
    if (name === 'testsuite') {
      this.suiteStack.push({ attrs })
      this.clock.push(parseStamp(attrs.timestamp) ?? this.clock.at(-1) ?? null)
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
    if (name === 'testsuite') {
      this.suiteStack.pop()
      this.clock.pop()
    }
    else if (OUTCOME[name] && this.current) this.current.inMessage = false
    else if (name === 'testcase' && this.current) this.finishCase(this.current)
  }

  private finishCase(c: NonNullable<JunitReader['current']>) {
    if (c.attrs.time === undefined) this.untimed++
    const seconds = Number(c.attrs.time ?? 0)
    const startMs = this.startOf(c.attrs, Number.isFinite(seconds) ? seconds : 0)
    this.results.push({
      suite: this.opts.suite,
      file: resolveFile(c.attrs, this.suiteStack.at(-1)?.attrs ?? {}, this.opts.stemExt ?? '.gd', this.opts.cwd),
      case: caseName(c.attrs),
      project: '',
      status: c.status,
      seconds: Number.isFinite(seconds) ? seconds : 0,
      attempt: 1,
      ...(c.message ? { message: c.message } : {}),
      ...(c.detail?.trim() ? { detail: c.detail.trim() } : {}),
      ...(startMs === null ? {} : { startMs }),
    })
    this.current = null
  }

  /** bbyu's ExUnit shim writes `bbyu-start-ms`; otherwise the suite's clock, which this case then moves on. */
  private startOf(attrs: Record<string, string>, seconds: number): number | null {
    const own = Number(attrs['bbyu-start-ms'])
    if (attrs['bbyu-start-ms'] && Number.isFinite(own)) return own
    const at = this.clock.at(-1)
    if (at === undefined || at === null) return null
    this.clock[this.clock.length - 1] = at + seconds * 1000
    return Math.round(at)
  }
}

/**
 * A JUnit `timestamp` as epoch ms. Without a zone it is the writer's local
 * time (GdUnit4, Surefire), read here in this machine's zone: right when the
 * report was written on this machine, which `bbyu suite run` checks against the run.
 */
export function parseStamp(text: string | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text?.trim() ?? '')
  if (!m) return null
  const [, y, mo, d, h, mi, sec, frac, zone] = m
  const ms = frac ? Math.round(Number(frac) * 1000) : 0
  if (zone) {
    const t = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${sec}${frac ?? ''}${zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone}`)
    return Number.isFinite(t) ? t : null
  }
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec), ms).getTime()
}

/** A report's path, without GdUnit4's `res://` and relative to `cwd` when it lies under it. */
const cleanPath = (raw: string, cwd?: string) => relativeTo(raw.replace(/^res:\/\//, ''), cwd)

/**
 * The case's name. pytest names a method alone and puts its class in
 * `classname` (`tests.test_a.TestB`): with the class, as in pytest's own ids,
 * two classes in one file keep their tests apart.
 */
function caseName(tc: Record<string, string>): string {
  const name = tc.name ?? '(unnamed)'
  if (!tc.file?.endsWith('.py') || !tc.classname) return name
  const module = `${normalizePath(tc.file).replace(/\.py$/, '').replace(/\//g, '.')}.`
  return tc.classname.startsWith(module) ? `${tc.classname.slice(module.length).replace(/\./g, '::')}::${name}` : name
}

function resolveFile(tc: Record<string, string>, ts: Record<string, string>, stemExt: string, cwd?: string): string {
  const clean = (p: string) => cleanPath(p, cwd)
  if (tc.file) return clean(tc.file)
  if (ts.file) return clean(ts.file)
  const cls = tc.classname ?? ts.name ?? ''
  const pkg = ts.package ?? ''
  if (pkg && cls && !cls.includes('.') && (pkg.includes('/') || pkg.startsWith('res://') || /^tests?$/.test(pkg))) {
    return clean(`${pkg}/${cls}${stemExt}`)
  }
  if (cls.includes('/')) return clean(cls)
  if (cls.includes('.')) return cls.replace(/\./g, '/')
  return cls || ts.name || '(unknown)'
}
