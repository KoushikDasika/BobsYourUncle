#!/usr/bin/env node
// Stands in for GdUnit4's runtest.sh for `bbyu probe memo`: no Godot. It fails
// unless the probe set up its worktree the way Godot needs it (the memo hook
// copied and registered in override.cfg, scripts/catalog.gd's `picture`
// renamed and wrapped), and then plays the hook's part: one JSON line per call.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const out = process.argv[process.argv.indexOf('--out') + 1]
const hook = process.env.BBYU_MEMO_OUT
const problems = []
if (hook) {
  if (!existsSync('.bbyu-probe/gdunit_memo_hook.gd')) problems.push('hook not copied')
  const cfg = existsSync('override.cfg') ? readFileSync('override.cfg', 'utf8') : ''
  if (!cfg.includes('Dictionary[String, bool]({\n"res://.bbyu-probe/gdunit_memo_hook.gd": true')) problems.push('hook not registered')
  const script = readFileSync('scripts/catalog.gd', 'utf8')
  if (!script.includes('static func __bbyu_orig_picture(level: int) -> Dictionary:')) problems.push('picture not renamed')
  if (!script.includes('static func picture(level: int) -> Dictionary:') || !script.includes('__bbyu_cb.call("scripts/catalog.gd:picture", var_to_str([level]).hash()')) problems.push('picture not wrapped')
  if (!problems.length) {
    const line = (test, fn, input, output, usec) => appendFileSync(hook, JSON.stringify({ test: { file: 'res://tests/catalog_test.gd', name: test }, fn, input, output, usec }) + '\n')
    writeFileSync(hook, JSON.stringify({ loaded: 'gdunit4' }) + '\n')
    line('test_a', 'scripts/catalog.gd:picture', 11, 99, 200000)
    line('test_b', 'scripts/catalog.gd:picture', 11, 99, 150000)
    line('test_b', 'scripts/catalog.gd:picture', 12, 98, 50000)
    line('test_c', 'scripts/catalog.gd:roll', 5, 1, 10)
    line('test_d', 'scripts/catalog.gd:roll', 5, 2, 10)
    appendFileSync(hook, JSON.stringify({ test: null, fn: 'scripts/catalog.gd:picture', input: 11, output: 99, usec: 1 }) + '\n')
  }
}
const failure = problems.length ? `<failure message="${problems.join('; ')}"/>` : ''
const cases = ['test_a', 'test_b', 'test_c', 'test_d'].map((n, i) => `<testcase name="${n}" file="tests/catalog_test.gd" time="0.2">${i === 0 ? failure : ''}</testcase>`).join('')
writeFileSync(out, `<?xml version="1.0"?><testsuites><testsuite name="catalog_test" file="tests/catalog_test.gd">${cases}</testsuite></testsuites>\n`)
process.exit(problems.length ? 1 : 0)
