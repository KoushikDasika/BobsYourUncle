#!/usr/bin/env node
// A fake test runner for bbyu's own tests. It reads tests/*.tests, "runs" each
// fake test by sleeping, and writes JUnit XML. No Elixir, Godot or browser.
//
// Each line of a .tests file: <case> <ms> [check:<file>=<text>] [flaky:<n>]
//   check: the test fails unless <file> (relative to this directory) holds <text>
//   flaky: the test fails on every n-th run (a counter kept in .toy-runs)
//
// Options: --out <file>  --extra-ms <n> (per test)  --exit <code>  --hang  --no-report
//          --burn-ms <n> (spin the CPU first, so CPU time is measurable)
//          --only <test file>... (run only these files, relative to this directory)
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const here = path.dirname(new URL(import.meta.url).pathname)
const out = opt('--out', 'junit.xml')
const extra = Number(opt('--extra-ms', '0'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

const burn = Number(opt('--burn-ms', '0'))
for (const end = Date.now() + burn; Date.now() < end; );

if (args.includes('--hang')) {
  await sleep(1e9)
}

const counterFile = path.join(here, '.toy-runs')
const runNo = (existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0) + 1
writeFileSync(counterFile, String(runNo))

const dir = path.join(here, 'tests')
const onlyAt = args.indexOf('--only')
const only = onlyAt < 0 ? null : args.slice(onlyAt + 1).filter((a, i, all) => !all.slice(0, i + 1).some((x) => x.startsWith('--'))).map((f) => path.basename(f))
const suites = []
let failed = 0
for (const f of readdirSync(dir).filter((x) => x.endsWith('.tests') && (!only || only.includes(x))).sort()) {
  const cases = []
  for (const line of readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    const [name, ms, ...flags] = line.trim().split(/\s+/)
    if (!name || name.startsWith('#')) continue
    const t0 = process.hrtime.bigint()
    await sleep(Number(ms) + extra)
    let fail = null
    for (const flag of flags) {
      if (flag.startsWith('check:')) {
        const [file, want] = flag.slice(6).split('=')
        const got = existsSync(path.join(here, file)) ? readFileSync(path.join(here, file), 'utf8').trim() : ''
        if (got !== want) fail = `expected ${file} to hold ${want}, got ${got}`
      } else if (flag.startsWith('flaky:') && runNo % Number(flag.slice(6)) === 0) fail = 'flaked'
    }
    if (fail) failed++
    cases.push({ name, seconds: Number(process.hrtime.bigint() - t0) / 1e9, fail })
  }
  suites.push({ file: `tests/${f}`, cases })
}

if (!args.includes('--no-report')) {
  const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<testsuites>']
  for (const s of suites) {
    xml.push(`  <testsuite name="${esc(s.file)}" file="${esc(s.file)}" tests="${s.cases.length}">`)
    for (const c of s.cases) {
      const open = `    <testcase name="${esc(c.name)}" file="${esc(s.file)}" time="${c.seconds.toFixed(6)}"`
      xml.push(c.fail ? `${open}><failure message="${esc(c.fail)}"/></testcase>` : `${open}/>`)
    }
    xml.push('  </testsuite>')
  }
  xml.push('</testsuites>', '')
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
  writeFileSync(out, xml.join('\n'))
}
process.exit(Number(opt('--exit', failed ? '1' : '0')))
