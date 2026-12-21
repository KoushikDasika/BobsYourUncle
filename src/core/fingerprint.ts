import { createHash } from 'node:crypto'

/**
 * A failure's fingerprint (docs/FLAKINESS.md section 5): the first line of its
 * message with the parts that differ between runs of the same failure replaced
 * by placeholders, plus the first stack frame outside the test framework,
 * hashed. Two failures with one cause share it; a different assertion does not.
 */

const RULES: [RegExp, string][] = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  [/#PID<\d+\.\d+\.\d+>/g, '<pid>'],
  [/#(Reference|Port)<[\d.]+>/g, '<ref>'],
  [/\bpid[ =:]+\d+/gi, 'pid <pid>'],
  // URLs and hosts with a port, before paths, so `http://localhost:4001/a` keeps its shape.
  [/\b([a-z][\w+.-]*:\/\/(\[[0-9a-f:]+\]|[^\s/:@[]+)):\d{1,5}\b/gi, '$1:<port>'],
  [/(?<![\w.-])(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d{1,5}\b/gi, '$1:<port>'],
  [/\bport[ =:]+\d+/gi, 'port <port>'],
  [/(^|[\s'"(=]|:(?!\/))(\/[^\s'"():,]+)+/g, '$1<path>'],
  [/\b[A-Za-z]:\\[^\s'"():,]+/g, '<path>'],
  [/\b\d+(\.\d+)?\s?(ms|µs|us|ns|s|sec|secs|seconds|m|min|minutes)\b/gi, '<duration>'],
  [/\b0x[0-9a-f]+\b/gi, '<hex>'],
  [/\b[0-9a-f]{8,}\b/gi, '<hex>'],
  [/\b\d+(\.\d+)?\b/g, '<n>'],
]

/** A message with run-specific values replaced by placeholders. */
export function normalizeMessage(text: string): string {
  let out = text
  for (const [re, to] of RULES) out = out.replace(re, to)
  return out.replace(/\s+/g, ' ').trim()
}

/** Stack frames from the test frameworks and runtimes themselves, which every failure shares. */
const FRAMEWORK = /node_modules[\\/]|[\\/](playwright|playwright-core|@playwright)[\\/]|\(ex_unit\b|\(elixir\b|\(stdlib\b|\(kernel\b|lib\/ex_unit\/|addons\/gdUnit4\/|\bnode:internal\b|\binternal\/|<anonymous>/

/** Lines that look like stack frames: JavaScript `at ...`, Elixir `(app) file:line:`, GDScript `at: ... (res://...)`. */
const FRAME = /^\s*(at\s+\S|\(\w[\w-]*( [\d.]+)?\)\s+\S+:\d+|\S+\.(exs?|gd|[cm]?[jt]sx?):\d+|at: )/

/** The first stack frame outside the test framework, reduced to its file name and function, or ''. */
export function firstFrame(text: string): string {
  for (const raw of text.split('\n')) {
    if (!FRAME.test(raw) || FRAMEWORK.test(raw)) continue
    // Keep the last two path segments: an absolute prefix differs between machines.
    const line = raw.trim().replace(/(?:[A-Za-z]:)?(?:[\\/][^\\/\s():]+)+[\\/]([^\\/\s():]+[\\/][^\\/\s():]+)/g, '$1')
    return normalizeMessage(line)
  }
  return ''
}

/** The first non-empty line of a message. */
function firstLine(text: string): string {
  return text.split('\n').find((l) => l.trim())?.trim() ?? ''
}

/**
 * The fingerprint of a failure from its message and its detail (a stack or the
 * full report text): 16 hex digits of a sha1, or null when there is nothing to
 * go on.
 */
export function fingerprint(message: string | null | undefined, detail?: string | null): string | null {
  const head = normalizeMessage(firstLine(message || detail || ''))
  const frame = firstFrame(detail ?? message ?? '')
  if (!head && !frame) return null
  return createHash('sha1').update(`${head}\n${frame}`).digest('hex').slice(0, 16)
}
