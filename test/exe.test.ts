import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

const REPO = path.join(import.meta.dirname, '..')
// The executable is built by the Node that runs the tests, which must know how (25.5 or later).
const CAN_BUILD = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' }).stdout.includes('--build-sea')

describe.skipIf(!CAN_BUILD)('the single executable', () => {
  it('runs from anywhere with no checkout beside it, unpacking its own files once', () => {
    const tsc = spawnSync(process.execPath, [path.join(REPO, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: REPO, encoding: 'utf8' })
    expect(tsc.stdout + tsc.stderr).toBe('')
    const away = tempDir('bbyu-exe-')
    const exe = path.join(away, 'bin/bbyu')
    const built = spawnSync(process.execPath, ['scripts/build-exe.mjs', '--out', exe], { cwd: REPO, encoding: 'utf8' })
    expect(built.stderr).toBe('')
    expect(built.stdout).toMatch(/^built .*bbyu \(bbyu \d/)

    const own = path.join(away, 'own')
    const run = (cwd: string, ...argv: string[]) => spawnSync(exe, argv, { cwd, encoding: 'utf8', env: { ...process.env, BBYU_OWN_DIR: own } })
    const version = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).version as string
    expect(run(away, '--version').stdout).toBe(`${version}\n`)

    // Unpacked once: what other programs read by path, the wrapper still runnable.
    const [dir, ...more] = readdirSync(own)
    expect(more).toEqual([])
    const unpacked = path.join(own, dir!)
    expect(existsSync(path.join(unpacked, 'src/runners/exunit_formatter.exs'))).toBe(true)
    expect(statSync(path.join(unpacked, 'src/runners/wrappers/mix')).mode & 0o111).not.toBe(0)
    const stamp = statSync(path.join(unpacked, 'bbyu-manifest.json')).mtimeMs
    run(away, '--version')
    expect(statSync(path.join(unpacked, 'bbyu-manifest.json')).mtimeMs).toBe(stamp)

    // The grammars load: the same diagnostics as from the checkout.
    const rules = tempDir('bbyu-exe-rules-')
    cpSync(path.join(REPO, 'test/fixtures/rules'), rules, { recursive: true })
    const lint = run(rules, 'lint', '--format', 'json')
    expect(lint.stderr).toBe('')
    const fromCheckout = spawnSync(process.execPath, [path.join(REPO, 'bin/bbyu.js'), 'lint', '--format', 'json'], { cwd: rules, encoding: 'utf8' })
    expect(JSON.parse(lint.stdout).diagnostics.length).toBeGreaterThan(5)
    expect(lint.stdout).toBe(fromCheckout.stdout)

    // It runs a suite and reads its report.
    const toy = toyProject()
    expect(run(toy, 'suite', 'run', 'toy', '--quiet').stdout).toMatch(/^run #1 toy rep 1\/1: passed, 5 results/)
  }, 180_000)
})
