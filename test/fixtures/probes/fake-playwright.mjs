#!/usr/bin/env node
// Stands in for `npx playwright test` in bbyu's own tests. Node has already
// loaded bbyu's fixture through NODE_OPTIONS by the time this runs; the fake
// checks that the probe wired it, then writes what the fixture would write
// from inside a worker: the loaded marker and one blocked request.
import { appendFileSync, writeFileSync } from 'node:fs'

const out = process.argv[process.argv.indexOf('--out') + 1]
const wired = /--import=file:\S+\/playwright_fixture\.js/.test(process.env.NODE_OPTIONS ?? '') && process.env.BBYU_POLLUTION_OUT
if (wired) {
  appendFileSync(process.env.BBYU_POLLUTION_OUT, '{"loaded":"playwright"}\n')
  appendFileSync(process.env.BBYU_POLLUTION_OUT, JSON.stringify({ test: { file: 'tests/net.spec.js', titles: ['calls home'], project: '' }, resource: { kind: 'network', name: '192.0.2.1' } }) + '\n')
}
const failure = wired ? '' : '<failure message="fixture not wired"/>'
writeFileSync(out, `<?xml version="1.0"?><testsuites><testsuite name="tests/net.spec.js"><testcase name="calls home" classname="tests/net.spec.js" file="tests/net.spec.js" time="0.01">${failure}</testcase></testsuite></testsuites>\n`)
