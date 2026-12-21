#!/usr/bin/env node
// A fake test runner for bbyu's own tests. It reads tests/*.tests, "runs" each
// fake test by sleeping, and writes JUnit XML. No Elixir, Godot or browser.
//
// Each line of a .tests file: <case> <ms> [check:<file>=<text>] [flaky:<n>]
//   check: the test fails unless <file> (relative to this directory) holds <text>
//   flaky: the test fails on every n-th run (a counter kept in .toy-runs)
//   pollute:<key>      sets <key> in the run's in-memory state (a polluter)
//   needs-clean:<key>  fails if <key> is set (a victim of that polluter)
//   needs:<key>        fails unless <key> is set (a brittle test)
//   leaves:<file>      writes <file> (relative to this directory) and leaves it behind
//   net                opens a TCP socket to this host's own non-loopback address:
//                      fails where there is no network, sends nothing off the host
//   display            fails under --headless
//   self:<key>         fails if <key> is set, then sets it (fails on its second run in one process)
//   cpus               fails when TOY_CPUS=1 (a stand-in for a wait missed on one core)
//   quota-at-most:<n>  fails when TOY_QUOTA is set to <n> or less (a CPU quota stand-in)
//   mem                fails when TOY_MEM is set (a memory cap stand-in)
//   gpu                fails when TOY_GPU=1 (a busy-GPU stand-in)
//   tz-west            fails when the local zone is twelve hours behind UTC
//   seed-fails:<n>     fails when run with --seed <n>
//   crowd              fails when the run selects two files or more, in any order
//                      (a stand-in for a wait missed under the whole suite's load)
//   crowd-runs:<n,..>  fails as crowd does, but only on these run numbers
//   in-container       fails in a container of the fake engine (FAKE_CONTAINER=1): a tool the image lacks
//   quota              fails under a CPU quota of the fake engine (FAKE_CPUS): a pool sized from the host's cores
//   few-cores          fails under the fake engine's quota or core set (FAKE_CPUS or FAKE_CPUSET): a missed wait
//   oom                under the fake engine's memory limit (FAKE_MEMORY), the run is killed here (exit 137, no report)
//
// Options: --out <file>  --extra-ms <n> (per test)  --exit <code>  --hang  --no-report
//          --burn-ms <n> (spin the CPU first, so CPU time is measurable)
//          --only <test file>... (run only these files, in the order given)
//          --skip <file:case>... (leave these cases out, as GdUnit4's -i does)
//          --headless (no display)
//          --repeat <n> (run the selected tests n times in this one process)
//          --seed <n> (the random seed)
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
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
const onlyList = onlyAt < 0 ? [] : args.slice(onlyAt + 1).filter((a, i, all) => !all.slice(0, i + 1).some((x) => x.startsWith('--'))).map((f) => path.basename(f))
// An empty --only (a template given no files) runs everything, like a runner given no paths.
const only = onlyList.length ? onlyList : null
const repeat = Number(opt('--repeat', '1'))
const seed = opt('--seed', null)
const skipAt = args.indexOf('--skip')
const skip = new Set(skipAt < 0 ? [] : args.slice(skipAt + 1).filter((a, i, all) => !all.slice(0, i + 1).some((x) => x.startsWith('--'))))
const suites = []
let failed = 0
const state = new Set()
const all = readdirSync(dir).filter((x) => x.endsWith('.tests')).sort()
const crowded = (only ? only.filter((x) => all.includes(x)) : all).length >= 2
for (let rep = 0; rep < repeat; rep++)
for (const f of only ? only.filter((x) => all.includes(x)) : all) {
  const cases = []
  for (const line of readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    const [name, ms, ...flags] = line.trim().split(/\s+/)
    if (!name || name.startsWith('#') || skip.has(`tests/${f}:${name}`)) continue
    const t0 = process.hrtime.bigint()
    await sleep(Number(ms) + extra)
    let fail = null
    for (const flag of flags) {
      if (flag.startsWith('check:')) {
        const [file, want] = flag.slice(6).split('=')
        const got = existsSync(path.join(here, file)) ? readFileSync(path.join(here, file), 'utf8').trim() : ''
        if (got !== want) fail = `expected ${file} to hold ${want}, got ${got}`
      } else if (flag.startsWith('flaky:') && runNo % Number(flag.slice(6)) === 0) fail = 'flaked'
      else if (flag.startsWith('pollute:')) state.add(flag.slice(8))
      else if (flag.startsWith('needs-clean:') && state.has(flag.slice(12))) fail = `${flag.slice(12)} was left set`
      else if (flag.startsWith('needs:') && !state.has(flag.slice(6))) fail = `${flag.slice(6)} is not set`
      else if (flag.startsWith('leaves:')) writeFileSync(path.join(here, flag.slice(7)), 'left behind\n')
      else if (flag === 'net') fail = await connectOwnAddress()
      else if (flag === 'display' && args.includes('--headless')) fail = 'no display'
      else if (flag.startsWith('self:')) {
        if (state.has(flag.slice(5))) fail = `${flag.slice(5)} was left set by this test's last run`
        state.add(flag.slice(5))
      } else if (flag === 'cpus' && process.env.TOY_CPUS === '1') fail = 'timed out waiting for the worker'
      else if (flag === 'mem' && process.env.TOY_MEM) fail = `out of memory under MemoryMax=${process.env.TOY_MEM}`
      else if (flag === 'gpu' && process.env.TOY_GPU === '1') fail = 'frame budget missed on a busy GPU'
      else if (flag.startsWith('quota-at-most:') && process.env.TOY_QUOTA && Number(process.env.TOY_QUOTA) <= Number(flag.slice(14))) fail = `timed out at ${process.env.TOY_QUOTA}% CPU`
      else if (flag === 'tz-west' && new Date(Date.UTC(2026, 0, 1, 6)).getTimezoneOffset() >= 720) fail = 'due date is the day before'
      else if (flag.startsWith('seed-fails:') && seed === flag.slice(11)) fail = `random pick collided (seed ${seed})`
      else if (flag === 'crowd' && crowded) fail = 'timed out waiting for the worker (the suite was busy)'
      else if (flag === 'in-container' && process.env.FAKE_CONTAINER === '1') fail = 'tool not found in the image'
      else if (flag === 'quota' && process.env.FAKE_CPUS) fail = `timed out: 20 workers on ${process.env.FAKE_CPUS} CPUs of quota`
      else if (flag === 'few-cores' && (process.env.FAKE_CPUS || process.env.FAKE_CPUSET)) fail = 'timed out waiting for the worker'
      else if (flag === 'oom' && process.env.FAKE_MEMORY) process.exit(137)
      else if (flag.startsWith('crowd-runs:') && crowded && flag.slice(11).split(',').map(Number).includes(runNo)) fail = 'timed out waiting for the worker (the suite was busy)'
    }
    if (fail) failed++
    cases.push({ name, seconds: Number(process.hrtime.bigint() - t0) / 1e9, fail })
  }
  suites.push({ file: `tests/${f}`, cases })
}

/** Connect to a listener on this host's first non-loopback IPv4 address. Null when it works. */
async function connectOwnAddress() {
  const addr = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address
  if (!addr) return 'no non-loopback address'
  const server = net.createServer((c) => c.end())
  try {
    await new Promise((res, rej) => server.once('error', rej).listen(0, '0.0.0.0', res))
    const port = server.address().port
    return await new Promise((res) => {
      const c = net.connect({ host: addr, port, timeout: 2000 }, () => (c.end(), res(null)))
      c.once('error', (e) => res(`connect ${addr}: ${e.code}`))
      c.once('timeout', () => (c.destroy(), res(`connect ${addr}: timeout`)))
    })
  } catch (e) {
    return `listen: ${e.code}`
  } finally {
    server.close()
  }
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
