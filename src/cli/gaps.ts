/** `bbyu gaps`, `bbyu gap add` and `bbyu gap dismiss` (PLAN 14.2). */
import { createHash } from 'node:crypto'
import { GAP_KINDS, gapFingerprint, makeGap, type GapKind } from '../core/gaps.js'
import { META } from '../rules/registry.js'
import { dismissGap, listGaps, recordGaps, type GapRow } from '../store/gaps.js'
import { Store } from '../store/db.js'
import { UsageError, type Args } from './args.js'

export const GAPS_USAGE = `  gaps [--all] [--json]      what bbyu could not handle here, by kind, with counts and dates;
                             --all adds dismissed ones. Fingerprints hold nothing from the project
  gap add <kind> [--rule R] [--lang L] <text>
                             record one by hand: ${GAP_KINDS.join(', ')}
  gap dismiss <fingerprint> <reason>
                             close a gap for this repository
`

export class GapError extends Error {
  override name = 'GapError'
}

type Io = { out: (s: string) => void }

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function formatGaps(rows: GapRow[]): string {
  if (!rows.length) return 'no gaps recorded: bbyu has met nothing here it could not handle\n'
  const open = rows.filter((r) => r.state !== 'dismissed').length
  const L = [`${open} open gap${open === 1 ? '' : 's'}${rows.length > open ? `, ${rows.length - open} dismissed` : ''}`]
  for (const kind of GAP_KINDS) {
    const of = rows.filter((r) => r.kind === kind)
    if (!of.length) continue
    L.push('', kind)
    for (const r of of) {
      L.push(`  ${r.fingerprint}  ×${r.count}  ${day(r.first_seen)}…${day(r.last_seen)}${r.state === 'open' ? '' : `  ${r.state}`}`)
      if (r.issue_url) L.push(`    issue: ${r.issue_url}`)
      if (r.detail) L.push(`    ${r.detail}`)
      if (r.note) L.push(`    note: ${r.note}`)
    }
  }
  return L.join('\n') + '\n'
}

export function gapsCommand({ args, root, io }: { args: Args; root: string; io: Io }): number {
  const all = args.flag('--all')
  const json = args.flag('--json')
  args.done()
  const store = new Store(root)
  try {
    const rows = listGaps(store, all)
    io.out(json ? JSON.stringify(rows, null, 2) + '\n' : formatGaps(rows))
  } finally {
    store.close()
  }
  return 0
}

const RULE_KINDS: ReadonlySet<GapKind> = new Set(['rule-false-positive', 'rule-miss', 'fix-not-idiomatic'])

/** The key of a gap added by hand: bbyu's words (a rule id, a language), else a hash of the text, which stays in the note. */
export function manualKey(kind: GapKind, text: string, rule: string | undefined, lang: string | undefined): string[] {
  if (rule !== undefined && !META.has(rule)) throw new UsageError(`no bbyu rule ${rule}`)
  if (RULE_KINDS.has(kind)) {
    if (!rule && kind !== 'rule-miss') throw new UsageError(`gap add ${kind} needs --rule`)
    return [rule ?? 'new', lang ?? 'any']
  }
  if (kind === 'unsupported-language') {
    if (!lang) throw new UsageError('gap add unsupported-language needs --lang')
    return [lang]
  }
  return ['manual', createHash('sha1').update(text).digest('hex').slice(0, 8)]
}

export function gapCommand({ args, root, io, version }: { args: Args; root: string; io: Io; version: string }): number {
  const rule = args.opt('--rule')
  const lang = args.opt('--lang')
  const [sub, first, ...rest] = args.positionals()
  if (sub === 'add') {
    if (!first || !(GAP_KINDS as readonly string[]).includes(first)) throw new UsageError(`gap add takes a kind: ${GAP_KINDS.join(', ')}`)
    const text = rest.join(' ').trim()
    if (!text) throw new UsageError('gap add needs a sentence saying what happened')
    const kind = first as GapKind
    const note = makeGap(kind, manualKey(kind, text, rule, lang), lang ?? null, rule ? `rule ${rule}` : '', text)
    const store = new Store(root)
    try {
      recordGaps(store, [note], version)
    } finally {
      store.close()
    }
    io.out(`recorded ${gapFingerprint(note.kind, note.key)}\n`)
    return 0
  }
  if (sub === 'dismiss') {
    if (rule || lang) throw new UsageError('--rule and --lang go with gap add')
    const reason = rest.join(' ').trim()
    if (!first || !reason) throw new UsageError('gap dismiss takes a fingerprint and a reason')
    const store = new Store(root)
    try {
      if (!dismissGap(store, first, reason)) throw new GapError(`no gap ${first}; bbyu gaps --all lists them`)
    } finally {
      store.close()
    }
    io.out(`dismissed ${first} for this repository\n`)
    return 0
  }
  throw new UsageError('gap takes add or dismiss')
}
