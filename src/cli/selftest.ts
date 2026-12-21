/** `bbyu selftest --target <repo>` and `bbyu selftest judge` (PLAN 9). */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { nominations } from '../claims/nominations.js'
import { testKey } from '../claims/store.js'
import { formatJudge, formatSelftest, parseLabels, scoreJudge, selftest, SelftestError, type RuleScore } from '../selftest/score.js'
import { Store } from '../store/db.js'
import { loadConfig } from '../core/config.js'
import { noteGap } from '../core/gaps.js'
import { languageOf } from '../lang/source.js'
import { UsageError, type Args } from './args.js'

export const SELFTEST_USAGE = `  selftest --target <repo> [--rules a,b] [--max-files N] [--json]
                             plant one smell at a time in a temp copy of the repo's tests: precision
                             and recall per static rule; the target is only read
  selftest judge [--labels <file>] [--json]
                             stored nominations against hand labels (eval/labels/pairs.jsonl):
                             true-positive and true-negative rates per rule, model and prompt
`

type Io = { out: (s: string) => void }

export async function selftestCommand({ args, root, io }: { args: Args; root: string; io: Io }): Promise<number> {
  const json = args.flag('--json')
  const opts = { target: args.opt('--target'), rules: args.opt('--rules'), maxFiles: args.opt('--max-files'), labels: args.opt('--labels') }
  const [sub, ...extra] = args.positionals()
  if (extra.length || (sub !== undefined && sub !== 'judge')) throw new UsageError('selftest takes --target <repo>, or judge')
  const out = (report: unknown, text: string) => io.out(json ? JSON.stringify(report, null, 2) + '\n' : text)
  if (sub === 'judge') judge(root, opts, out)
  else await injected(root, opts, out)
  return 0
}

type Opts = { target: string | undefined; rules: string | undefined; maxFiles: string | undefined; labels: string | undefined }
type Out = (report: unknown, text: string) => void

/** `selftest judge`: stored nominations against a label file. */
function judge(root: string, { target, rules, maxFiles, labels }: Opts, out: Out): void {
  if (target || rules || maxFiles) throw new UsageError('selftest judge takes --labels and --json')
  const file = path.resolve(root, labels ?? 'eval/labels/pairs.jsonl')
  const shown = path.relative(root, file) || file
  if (!existsSync(file)) throw new SelftestError(`no label file ${shown}`)
  const parsed = parseLabels(readFileSync(file, 'utf8'), shown)
  const store = new Store(root)
  try {
    const rows = store.db.prepare('SELECT DISTINCT t.file, t.name, t.project FROM claims c JOIN tests t ON t.id = c.test_id').all() as { file: string; name: string; project: string }[]
    const r = scoreJudge(nominations(store), new Set(rows.map(testKey)), parsed)
    out(r, formatJudge(r))
  } finally {
    store.close()
  }
}

/** `selftest --target`: planted smells in a temp copy of the target. */
async function injected(root: string, { target, rules, maxFiles, labels }: Opts, out: Out): Promise<void> {
  if (labels) throw new UsageError('--labels goes with selftest judge')
  if (!target) throw new UsageError('selftest needs --target <repo>')
  const n = maxFiles === undefined ? undefined : Number(maxFiles)
  if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw new UsageError('--max-files expects a whole number of at least 1')
  const list = rules?.split(',').map((x) => x.trim()).filter(Boolean)
  const r = { ...(await selftest(path.resolve(root, target), { ...(list ? { rules: list } : {}), ...(n ? { maxFiles: n } : {}) })), target }
  noteMisses(r.rules, loadConfig(root).config.feedback.min_recall)
  out(r, formatSelftest(r))
}

/** A rule whose recall on planted faults is under `feedback.min_recall` is a rule-miss gap, per language it missed in. */
function noteMisses(rules: readonly RuleScore[], minRecall: number): void {
  for (const s of rules) {
    if (s.recall === null || s.recall >= minRecall) continue
    const langs = new Set(s.misses.map((m) => languageOf(m.file)?.lang ?? 'unknown'))
    for (const lang of langs) noteGap('rule-miss', [s.rule, lang], lang, `selftest recall ${s.recall.toFixed(2)} (${s.tp} of ${s.tp + s.fn} planted faults), under min_recall ${minRecall}`)
  }
}
