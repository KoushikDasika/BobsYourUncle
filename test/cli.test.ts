import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { bbyu } from './helpers/cli.js'
import { tempDir, tempRepo } from './helpers/tmp.js'
import { parseConfig } from '../src/core/config.js'

describe('bbyu CLI', () => {
  it('exits 2 with the usage text on an unknown command', async () => {
    const r = await bbyu(tempDir(), 'nonsense')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('unknown command "nonsense"; did you mean')
    expect(r.stderr).toContain('Usage: bbyu <group> <command>')
  })

  it('exits 2 on an unknown option', async () => {
    const r = await bbyu(tempDir(), 'status', '--bogus')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('unknown option --bogus')
  })

  it('prints help and version', async () => {
    expect((await bbyu(tempDir(), '--help')).stdout).toContain('Usage: bbyu')
    const v = await bbyu(tempDir(), '--version')
    expect(v.code).toBe(0)
    expect(v.stdout.trim()).toBe(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
  })

  it('init writes a config that doctor accepts, and excludes .bbyu/', async () => {
    const repo = tempRepo()
    const init = await bbyu(repo, 'init')
    expect(init.code).toBe(0)
    expect(existsSync(path.join(repo, 'bbyu.config.yaml'))).toBe(true)
    expect(readFileSync(path.join(repo, '.git/info/exclude'), 'utf8').split('\n')).toContain('.bbyu/')
    const doc = await bbyu(repo, 'doctor')
    expect(doc.stdout).not.toContain('FAIL')
    expect(doc.code).toBe(0)
    // What the load sampler can read here; the test sandbox has no /proc and no GPU tool.
    expect(doc.stdout).toMatch(/load GPU utilisation, memory and per-process use \(nvidia-smi\): not measured: BBYU_NVIDIA_SMI=none/)
    expect(doc.stdout).toMatch(/load CPU busy \(\/proc\/stat\): not measured: no \/proc\/stat/)
  })

  it('init detects an ExUnit project and doctor accepts it', async () => {
    const repo = tempRepo()
    mkdirSync(path.join(repo, 'app/test'), { recursive: true })
    writeFileSync(path.join(repo, 'app/mix.exs'), 'defmodule App.MixProject do\nend\n')
    const init = await bbyu(repo, 'init')
    expect(init.stdout).toContain('suite app-unit: exunit in app')
    const cfg = parseConfig(readFileSync(path.join(repo, 'bbyu.config.yaml'), 'utf8'))
    expect(cfg.suites['app-unit']).toMatchObject({ runner: 'exunit', cwd: 'app' })
    expect((await bbyu(repo, 'doctor')).code).toBe(0)
  })

  it('init refuses to overwrite without --force and adds .bbyu/ only once', async () => {
    const repo = tempRepo()
    await bbyu(repo, 'init')
    expect((await bbyu(repo, 'init')).code).toBe(1)
    expect((await bbyu(repo, 'init', '--force')).code).toBe(0)
    const lines = readFileSync(path.join(repo, '.git/info/exclude'), 'utf8').split('\n')
    expect(lines.filter((l) => l === '.bbyu/')).toHaveLength(1)
  })

  it('doctor fails on a missing suite cwd and on a bad config', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  u: { runner: command, cwd: nowhere }\n')
    const r = await bbyu(root, 'doctor')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAIL suite u: cwd nowhere does not exist')

    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  u: { runner: command, colour: blue }\n')
    const bad = await bbyu(root, 'doctor')
    expect(bad.code).toBe(1)
    expect(bad.stdout).toContain('suites.u.colour: unknown key')
  })

  it('status prints one line', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  u: { runner: command }\n')
    const r = await bbyu(root, 'status')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('bbyu: 1 suite · 0 tests · 0 runs · 0 open findings · 0 open gaps\n')
  })

  it('a config error exits 1 with the key', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'nope: 1\n')
    const r = await bbyu(root, 'status')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('bbyu.config.yaml: nope: unknown key')
  })
})
