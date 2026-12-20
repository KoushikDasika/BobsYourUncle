import type { TestResult } from '../core/model.js'
import { normalizePath } from '../core/glob.js'

export class ParseError extends Error {
  override name = 'ParseError'
}

/**
 * `tests/shard_times.txt`: one `<suite path>:<case> <seconds>` per line. The
 * file holds times only, so every case is recorded as passed.
 */
export function parseShardTimes(text: string, suite: string): TestResult[] {
  const out: TestResult[] = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const m = /^(.+?):(\S+)\s+(\d+(?:\.\d+)?)$/.exec(line)
    if (!m) throw new ParseError(`shard-times line ${i + 1}: expected "<suite path>:<case> <seconds>", got ${JSON.stringify(raw)}`)
    out.push({ suite, file: normalizePath(m[1]), case: m[2], project: '', status: 'passed', seconds: Number(m[3]), attempt: 1 })
  })
  return out
}
