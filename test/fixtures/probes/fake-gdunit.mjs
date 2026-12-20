#!/usr/bin/env node
// Stands in for GdUnit4's runtest.sh in bbyu's own tests: no Godot. It fails
// unless the pollution probe set up its worktree the way Godot needs it (the
// import cache copied in, the hook copied and registered in override.cfg), and
// then plays the hook's part: one JSON line for a leaked autoload variable.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const out = process.argv[process.argv.indexOf('--out') + 1]
const hook = process.env.BBYU_POLLUTION_OUT
const problems = []
if (hook) {
  if (!existsSync('.godot/marker')) problems.push('no .godot import cache')
  if (!existsSync('.bbyu-probe/gdunit_hook.gd')) problems.push('hook not copied')
  const cfg = existsSync('override.cfg') ? readFileSync('override.cfg', 'utf8') : ''
  if (!cfg.includes('Dictionary[String, bool]({\n"res://.bbyu-probe/gdunit_hook.gd": true')) problems.push('hook not registered')
  if (!problems.length) {
    writeFileSync(hook, '')
    appendFileSync(hook, JSON.stringify({ test: { file: 'res://tests/a_test.gd', name: 'test_leaks' }, resource: { kind: 'autoload', name: 'GameState.score' } }) + '\n')
  }
}
const failure = problems.length ? `<failure message="${problems.join('; ')}"/>` : ''
writeFileSync(
  out,
  `<?xml version="1.0"?><testsuites><testsuite name="a_test" file="tests/a_test.gd"><testcase name="test_leaks" file="tests/a_test.gd" time="0.01">${failure}</testcase><testcase name="test_clean" file="tests/a_test.gd" time="0.01"/></testsuite></testsuites>\n`,
)
process.exit(problems.length ? 1 : 0)
