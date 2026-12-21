import { describe, expect, it } from 'vitest'
import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { toyProject } from './helpers/toy.js'
import { loadConfig } from '../src/core/config.js'
import { leftovers } from '../src/runners/container.js'
import { hostMachine, resolveProfile } from '../src/runners/profile.js'
import { runSuite } from '../src/runners/run.js'
import { Store } from '../src/store/db.js'

/**
 * The container backend against a real engine (docs/FLAKINESS.md 14.5). It
 * runs only with BBYU_TEST_IMAGE naming a local image that has /bin/sh, dd,
 * cat and seq (alpine or busybox will do), on a host whose Docker uses
 * cgroup v2:
 *
 *   BBYU_TEST_IMAGE=alpine:latest pnpm vitest run test/container.integration.test.ts
 *
 * Every other bbyu test uses the fake engine; this one checks that the flags
 * do what bbyu says they do.
 */
const IMAGE = process.env.BBYU_TEST_IMAGE ?? ''
const ENGINE = process.env.BBYU_TEST_ENGINE ?? 'docker'
const SKIP = IMAGE ? null : 'BBYU_TEST_IMAGE is not set: name a local image with /bin/sh to check the limits on a real engine'

/** The real cgroup and /proc: the sandbox of test/setup-env.ts is for the other tests. */
function realHost<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { proc: process.env.BBYU_PROC_ROOT, cg: process.env.BBYU_CGROUP_ROOT }
  delete process.env.BBYU_PROC_ROOT
  delete process.env.BBYU_CGROUP_ROOT
  return fn().finally(() => {
    process.env.BBYU_PROC_ROOT = saved.proc
    process.env.BBYU_CGROUP_ROOT = saved.cg
  })
}

/** A project whose one suite runs `script` in the image, under these profiles. */
function project(script: string, profiles: string): string {
  const root = toyProject()
  for (const f of readdirSync(path.join(root, 'tests'))) rmSync(path.join(root, 'tests', f))
  writeFileSync(path.join(root, 'probe.sh'), script)
  writeFileSync(
    path.join(root, 'bbyu.config.yaml'),
    [
      'suites:',
      '  it:',
      '    runner: command',
      '    run: "sh probe.sh {report_dir}"',
      '    report: "{report_dir}/junit.xml"',
      '    format: junit',
      '    timeout: 120',
      'hardware:',
      '  backend: container',
      `  container: { engine: ${JSON.stringify(ENGINE)}, image: ${JSON.stringify(IMAGE)}, network: none }`,
      `profiles:\n${profiles}`,
      'ab: { max_load: 1000 }',
      '',
    ].join('\n'),
  )
  return root
}

/** A JUnit report of one passing case, so a run that reaches its end parses. */
const JUNIT = `printf '<testsuite><testcase classname="it" name="ran" time="0"/></testsuite>' > "$1/junit.xml"`

async function run(root: string, profile: string) {
  const { config } = loadConfig(root)
  const store = new Store(root)
  try {
    const p = resolveProfile(profile, config, hostMachine(() => null), root, root)
    const r = await runSuite(root, config, 'it', store, { profile: p })
    return { r, row: store.getRun(r.runId)! }
  } finally {
    store.close()
  }
}

describe.skipIf(SKIP !== null)(`the container backend on ${ENGINE}${SKIP ? ` (skipped: ${SKIP})` : ` with ${IMAGE}`}`, () => {
  it('applies the CPU, memory, pids and shm limits the profile names, as the container sees them', async () => {
    const root = project(`cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/pids.max > "$1/limits"; df -k /dev/shm | tail -1 >> "$1/limits"\n${JUNIT}\n`, '  box: { cpu_quota: 150, memory: 256M, pids: 128, shm: 64M }\n')
    const { r, row } = await realHost(() => run(root, 'box'))
    expect(r.status).toBe('passed')
    const limits = readFileSync(path.join(r.reportDir, 'limits'), 'utf8').trim().split('\n')
    expect(limits[0]).toBe('150000 100000')
    expect(limits[1]).toBe(String(256 * 1024 * 1024))
    expect(limits[2]).toBe('0')
    expect(limits[3]).toBe('128')
    expect(limits[4]).toMatch(/\s65536\s/)
    expect(row).toMatchObject({ backend: 'container', limits: JSON.stringify({ cpus: '1.5', memory: '256M', 'shm-size': '64M', 'pids-limit': '128' }) })
    expect(row.image_id).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(row.container_start_ms).toBeGreaterThan(0)
    expect(leftovers(ENGINE)).toEqual([])
  })

  it('calls a run that outgrows its memory limit out-of-memory', async () => {
    // The runner itself reads a 256 MB line under a 128M limit with no swap, and is killed before it writes a report.
    const root = project(`mkfifo /tmp/line; head -c 268435456 /dev/zero | tr '\\0' 'a' > /tmp/line & exec sort /tmp/line > /dev/null\n${JUNIT}\n`, '  small: { memory: 128M }\n')
    const { r, row } = await realHost(() => run(root, 'small'))
    expect(r.status).toBe('out-of-memory')
    expect(row.status).toBe('out-of-memory')
    // It died within a second, before the sampler's first reading of its cgroup: no peak is claimed.
    expect(row.mem_peak_mb === null || row.mem_peak_mb > 100).toBe(true)
    expect(leftovers(ENGINE)).toEqual([])
  })

  it('measures a quota throttled in most of its periods: four busy loops under one CPU', async () => {
    const root = project(`for i in 1 2 3 4; do (end=$(($(date +%s) + 4)); while [ "$(date +%s)" -lt "$end" ]; do :; done) & done; wait\n${JUNIT}\n`, '  one: { cpus: 1 }\n')
    const { r, row } = await realHost(() => run(root, 'one'))
    expect(r.status).toBe('passed')
    expect(row.throttled_share).toBeGreaterThan(0.5)
    expect(row.mem_peak_mb).toBeGreaterThan(0)
    expect(r.environment.throttledShare).toBe(row.throttled_share)
  })

  it('holds writes to the IO limit within a factor of two', async () => {
    // 40 MB, written past the page cache, at 10 MB/s: about 4 s.
    const root = project(`start=$(date +%s); dd if=/dev/zero of=/work/big bs=1M count=40 oflag=direct 2>/dev/null; end=$(date +%s); rm -f /work/big; echo $((end - start)) > "$1/secs"\n${JUNIT}\n`, '  disk: { io: { write_bps: 10M } }\n')
    const { config } = loadConfig(root)
    const applied = resolveProfile('disk', config, hostMachine(() => null), root, root)
    if (applied.skipped.length) throw new Error(`the IO limit cannot apply here: ${applied.skipped.map((s) => s.reason).join('; ')}`)
    const { r } = await realHost(() => run(root, 'disk'))
    expect(r.status).toBe('passed')
    const secs = Number(readFileSync(path.join(r.reportDir, 'secs'), 'utf8').trim())
    expect(secs).toBeGreaterThanOrEqual(2)
    expect(secs).toBeLessThanOrEqual(8)
  })
})

describe('the container integration test', () => {
  it('says why it was skipped', () => {
    if (SKIP) appendFileSync(process.stderr.fd, `container integration: skipped: ${SKIP}\n`)
    expect(SKIP === null || SKIP.startsWith('BBYU_TEST_IMAGE is not set')).toBe(true)
  })
})
