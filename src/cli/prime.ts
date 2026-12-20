import { existsSync } from 'node:fs'
import path from 'node:path'
import type { BbyuConfig } from '../core/config.js'
import { acked, isNew, storedFindings } from '../engine/baseline.js'
import { testsFor } from '../engine/diff.js'
import { buildLedger, loadLedgerTests } from '../engine/ledger.js'
import { settingsFor } from '../rules/engine.js'
import { Store } from '../store/db.js'

/** One representative test path per language, to read the rule levels a test file gets. */
const SAMPLE_PATHS = ['test/sample_test.exs', 'tests/sample_test.gd', 'e2e/sample.spec.ts']
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const
const pct = (x: number) => `${Math.round(x * 100)}%`

function suiteLines(config: BbyuConfig, store: Store | null): string[] {
  const names = Object.keys(config.suites).sort()
  if (!names.length) return ['  none configured (bbyu init)']
  return names.map((name) => {
    const s = config.suites[name]!
    const { runs, tests } = store ? loadLedgerTests(store, name, 1) : { runs: [], tests: [] }
    if (!runs.length) return `  ${name} (${s.runner}): no runs yet`
    const r = buildLedger(tests, { suite: name, runs, budgets: config.budgets, layers: s.layers, top: 1 })
    const slow = r.slowest[0]
    return (
      `  ${name} (${s.runner}): ${r.tests} tests, ${r.seconds.toFixed(1)} s; slowest 1% hold ${pct(r.concentration.top1.share)} of the time` +
      (slow ? `; slowest ${slow.file} › ${slow.case} ${slow.seconds.toFixed(1)} s` : '')
    )
  })
}

function ruleLines(config: BbyuConfig): string[] {
  const levels = new Map<string, string>()
  for (const p of SAMPLE_PATHS) {
    for (const [id, s] of settingsFor(p, config)) {
      if (s.level === 'off') continue
      if (s.level === 'error' || !levels.has(id)) levels.set(id, s.level)
    }
  }
  const at = (level: string) => [...levels].filter(([, l]) => l === level).map(([id]) => id).sort()
  const out = [`rules (${config.preset}):`]
  if (at('error').length) out.push(`  error: ${at('error').join(', ')}`)
  if (at('warn').length) out.push(`  warn: ${at('warn').join(', ')}`)
  return out
}

function findingLines(store: Store | null, top: number): string[] {
  const open = store ? storedFindings(store).filter((f) => f.status === 'open' && !acked(f)) : []
  if (!open.length) return ['findings: none open']
  const fresh = open.filter(isNew).length
  const sorted = [...open].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.value - a.value || (a.id < b.id ? -1 : 1))
  return [
    `findings: ${open.length} open, ${fresh} new since the baseline`,
    ...sorted.slice(0, top).map((f) => `  ${f.id} ${f.severity} ${f.rule} ${f.file}:${f.line} (${f.value})`),
  ]
}

function fileLines(root: string, config: BbyuConfig, files: string[]): string[] {
  if (!files.length) return []
  const rel = files.map((f) => path.relative(root, path.resolve(root, f)).split(path.sep).join('/'))
  const map = testsFor(root, config, rel)
  return [
    'tests that already reach these files:',
    ...rel.map((f) => {
      const tests = map.get(f) ?? []
      if (!tests.length) return `  ${f}: none found`
      return `  ${f}: ${tests.slice(0, 5).join(', ')}${tests.length > 5 ? ` and ${tests.length - 5} more` : ''}`
    }),
  ]
}

/**
 * The brief an agent reads at the start of a task: suites and their measured
 * cost, budgets, active rules, top findings, and for the named files the tests
 * that already reach them. Reads the store; never writes it.
 */
export function prime(root: string, config: BbyuConfig, opts: { files?: string[]; top?: number } = {}): string {
  const store = existsSync(path.join(root, '.bbyu', 'bbyu.db')) ? new Store(root) : null
  try {
    const b = config.budgets
    return [
      'bbyu prime: what the test suite costs and the rules new tests meet',
      'suites:',
      ...suiteLines(config, store),
      `budgets: a small test runs in ≤${b.small_ms} ms, a medium one in ≤${b.medium_ms} ms; slower is large`,
      ...ruleLines(config),
      ...findingLines(store, opts.top ?? 5),
      ...fileLines(root, config, opts.files ?? []),
      'before you finish: `bbyu check --new` must pass; `bbyu diff` gives the verdict on your change, weakened tests included.',
    ].join('\n') + '\n'
  } finally {
    store?.close()
  }
}
