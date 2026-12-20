import type { Node } from '../lang/treesitter.js'
import { comments } from './syntax.js'
import type { ParsedFile } from './types.js'

/** One `bbyu:allow <rule> <reason>` comment. */
export interface Allow {
  rule: string
  reason: string
  /** The comment's line; it covers diagnostics that start on this line or the next. */
  line: number
  node: Node
  used: boolean
}

const ALLOW = /^bbyu:allow(?:\s+([\w-]+))?(?:\s+(.*))?$/

/** Suppression comments in a file, in each language's own comment syntax. */
export function allows(file: ParsedFile): Allow[] {
  const out: Allow[] = []
  for (const c of comments(file)) {
    for (const [i, raw] of c.text.split('\n').entries()) {
      const m = ALLOW.exec(raw.replace(/^\s*\*?\s*/, '').trim())
      if (m) out.push({ rule: m[1] ?? '', reason: (m[2] ?? '').trim(), line: c.line + i, node: c.node, used: false })
    }
  }
  return out
}

/** The allow that covers a diagnostic of `rule` starting on `line`, if one with a reason does. */
export function covering(list: Allow[], rule: string, line: number): Allow | undefined {
  return list.find((a) => a.rule === rule && a.reason && (a.line === line || a.line + 1 === line))
}
