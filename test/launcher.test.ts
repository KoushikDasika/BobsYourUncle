import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tempDir } from './helpers/tmp.js'
import { GITHUB_REPO } from '../src/cli/install.js'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const LAUNCHER = path.join(REPO, 'plugins/claude/bin/bbyu')
const TEXT = readFileSync(LAUNCHER, 'utf8')
const VERSION = /^VERSION=(.+)$/m.exec(TEXT)![1]!
const TARGET = `${process.platform}-${process.arch}`
const HAS_CURL = spawnSync('curl', ['--version']).status === 0
/** Only the system's tools: no bbyu of the developer's is on it. */
const SYSTEM_PATH = '/usr/bin:/bin'

/** An executable that says who it is and what it was given; `--version` answers like bbyu. */
function fake(file: string, name: string, version = VERSION): string {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "${name}: $*"\n`)
  chmodSync(file, 0o755)
  return file
}

function run(args: string[], env: Record<string, string>, launcher = LAUNCHER) {
  const r = spawnSync('sh', [launcher, ...args], { encoding: 'utf8', env: { PATH: SYSTEM_PATH, ...env }, timeout: 60_000 })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** A release directory as GitHub serves it, with one archive for this machine. */
function release(opts: { sum?: string; version?: string } = {}): string {
  const base = tempDir('bbyu-release-')
  const dir = path.join(base, `v${VERSION}`)
  const stage = path.join(base, 'stage')
  fake(path.join(stage, 'bbyu'), 'released', opts.version)
  mkdirSync(dir, { recursive: true })
  const name = `bbyu-${VERSION}-${TARGET}.tar.gz`
  execFileSync('tar', ['-czf', path.join(dir, name), '-C', stage, 'bbyu'])
  const sum = opts.sum ?? createHash('sha256').update(readFileSync(path.join(dir, name))).digest('hex')
  writeFileSync(path.join(dir, 'SHA256SUMS'), `${sum}  ${name}\n`)
  return pathToFileURL(base).href
}

const fetchedExe = (home: string) => path.join(home, '.local/share/bbyu/exe', VERSION, 'bbyu')

describe('the plugin launcher', () => {
  it('is an executable sh script pinned to the version of the package and the plugin', () => {
    expect(TEXT.startsWith('#!/bin/sh\n# bbyu-plugin-launcher\n')).toBe(true)
    expect(statSync(LAUNCHER).mode & 0o111).not.toBe(0)
    expect(VERSION).toBe(JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).version)
    expect(VERSION).toBe(JSON.parse(readFileSync(path.join(REPO, 'plugins/claude/.claude-plugin/plugin.json'), 'utf8')).version)
    // It downloads from the repository that `bbyu harness install` names.
    expect(/^REPO=(.+)$/m.exec(TEXT)![1]).toBe(GITHUB_REPO)
  })

  it('runs BBYU_BIN first, and says so when it is not an executable', () => {
    const home = tempDir()
    const named = fake(path.join(home, 'named/bbyu'), 'named')
    fake(path.join(home, 'onpath/bbyu'), 'onpath')
    const env = { HOME: home, PATH: `${path.join(home, 'onpath')}:${SYSTEM_PATH}`, BBYU_NO_DOWNLOAD: '1' }
    expect(run(['suite', 'run', 'unit'], { ...env, BBYU_BIN: named }).stdout).toBe('named: suite run unit\n')
    const bad = run(['status'], { ...env, BBYU_BIN: path.join(home, 'nothing') })
    expect(bad.status).toBe(127)
    expect(bad.stderr).toContain('is not an executable file')
  })

  it('runs a bbyu from PATH, and never itself or another copy of itself', () => {
    const home = tempDir()
    // The plugin's own bin directory is on the Bash tool's PATH, and an older plugin's may be too.
    const own = path.join(home, 'plugin/bin')
    const older = path.join(home, 'older/bin')
    for (const dir of [own, older]) {
      mkdirSync(dir, { recursive: true })
      copyFileSync(LAUNCHER, path.join(dir, 'bbyu'))
      chmodSync(path.join(dir, 'bbyu'), 0o755)
    }
    fake(path.join(home, 'real/bbyu'), 'real')
    const env = { HOME: home, PATH: `${own}:${older}:${path.join(home, 'real')}:${SYSTEM_PATH}`, BBYU_NO_DOWNLOAD: '1' }
    expect(run(['lint', '--json'], env, path.join(own, 'bbyu')).stdout).toBe('real: lint --json\n')
    // With only launchers on PATH there is nothing to run, and it does not loop.
    const none = run(['lint'], { ...env, PATH: `${own}:${older}:${SYSTEM_PATH}` }, path.join(own, 'bbyu'))
    expect(none.status).toBe(127)
    expect(none.stderr).toContain('downloads are off')
  })

  it('runs the executable it fetched earlier, from the home or from the plugin data folder', () => {
    const home = tempDir()
    fake(fetchedExe(home), 'fetched')
    expect(run(['status'], { HOME: home, BBYU_NO_DOWNLOAD: '1' }).stdout).toBe('fetched: status\n')
    const data = tempDir()
    fake(path.join(data, 'exe', VERSION, 'bbyu'), 'in-data')
    expect(run(['status'], { HOME: tempDir(), CLAUDE_PLUGIN_DATA: data, BBYU_NO_DOWNLOAD: '1' }).stdout).toBe('in-data: status\n')
  })

  it('runs the executable mise installed, whichever way mise spelled the folder, and a hook finds it too', () => {
    const home = tempDir()
    const installs = path.join(home, '.local/share/mise/installs')
    // Another tool's folder, and a version of bbyu this launcher is not pinned to.
    fake(path.join(installs, 'github-jallum-beadwork', VERSION, 'bbyu'), 'not-bbyu')
    const tool = path.join(installs, 'github-koushik-dasika-bobs-your-uncle')
    fake(path.join(tool, '9.9.9/bbyu'), 'mise-newest')
    symlinkSync('9.9.9', path.join(tool, 'latest'))
    const env = { HOME: home, BBYU_NO_DOWNLOAD: '1' }
    expect(run(['status'], env).stdout).toBe('mise-newest: status\n')
    // This launcher's own version wins over the newest.
    fake(path.join(tool, VERSION, 'bbyu'), 'mise-pinned')
    expect(run(['status'], env).stdout).toBe('mise-pinned: status\n')
    expect(run(['harness', 'hook', 'post-tool', '--harness', 'claude'], env).stdout).toBe('mise-pinned: harness hook post-tool --harness claude\n')
    // MISE_DATA_DIR moves mise's data, and the folder may be spelled without the dashes.
    const data = tempDir()
    fake(path.join(data, 'installs/github-koushikdasika-bobsyouruncle', VERSION, 'bbyu'), 'mise-moved')
    expect(run(['status'], { HOME: tempDir(), MISE_DATA_DIR: data, BBYU_NO_DOWNLOAD: '1' }).stdout).toBe('mise-moved: status\n')
    // One this launcher fetched itself comes first.
    fake(fetchedExe(home), 'fetched')
    expect(run(['status'], env).stdout).toBe('fetched: status\n')
  })

  it('a hook with no executable never fails: only session-start says a line', () => {
    const env = { HOME: tempDir(), BBYU_NO_DOWNLOAD: '1' }
    for (const event of ['post-tool', 'prompt-submit', 'turn-end']) {
      expect(run(['harness', 'hook', event, '--harness', 'claude'], env)).toEqual({ status: 0, stdout: '', stderr: '' })
    }
    const start = run(['harness', 'hook', 'session-start', '--harness', 'claude'], env)
    expect(start.status).toBe(0)
    expect(start.stdout).toMatch(/^bbyu: its executable is not installed, and downloads are off \(BBYU_NO_DOWNLOAD=1\)\. .+\n$/)
    expect(start.stdout.trim().split('\n')).toHaveLength(1)
    // The old spelling of the hook command is a hook too.
    expect(run(['hook', 'post-tool', '--harness', 'claude'], env)).toEqual({ status: 0, stdout: '', stderr: '' })
    // Anything else says why and how, and fails.
    const plain = run(['status'], env)
    expect(plain.status).toBe(127)
    expect(plain.stderr).toContain('put a bbyu on PATH or set BBYU_BIN')
  })

  it('passes a hook through to the executable', () => {
    const home = tempDir()
    fake(fetchedExe(home), 'fetched')
    expect(run(['harness', 'hook', 'post-tool', '--harness', 'claude'], { HOME: home }).stdout).toBe('fetched: harness hook post-tool --harness claude\n')
  })
})

describe.skipIf(!HAS_CURL)('the plugin launcher downloading a release', () => {
  it('downloads once, checks the checksum, and runs what it fetched', () => {
    const home = tempDir()
    const env = { HOME: home, BBYU_RELEASE_BASE: release() }
    const first = run(['--version'], env)
    expect(first.stdout).toBe(`${VERSION}\n`)
    expect(first.stderr).toContain(`fetching the bbyu ${VERSION} executable`)
    expect(existsSync(fetchedExe(home))).toBe(true)
    // The second call needs no release at all.
    const second = run(['suite', 'ledger'], { HOME: home, BBYU_RELEASE_BASE: pathToFileURL(path.join(home, 'gone')).href })
    expect(second).toEqual({ status: 0, stdout: 'released: suite ledger\n', stderr: '' })
  })

  it('falls back to the plugin data folder when the home cannot be written', () => {
    const data = tempDir()
    const env = { HOME: '/proc/bbyu-no-such-home', CLAUDE_PLUGIN_DATA: data, BBYU_RELEASE_BASE: release() }
    expect(run(['--version'], env).stdout).toBe(`${VERSION}\n`)
    expect(existsSync(path.join(data, 'exe', VERSION, 'bbyu'))).toBe(true)
  })

  it('refuses a download whose checksum is wrong, and one that is another version', () => {
    for (const bad of [{ sum: '0'.repeat(64) }, { version: '9.9.9' }]) {
      const home = tempDir()
      const r = run(['--version'], { HOME: home, BBYU_RELEASE_BASE: release(bad) })
      expect(r.status).toBe(127)
      expect(r.stderr).toMatch(bad.sum ? /checksum of bbyu-.+ does not match/ : /does not run on this machine/)
      expect(existsSync(path.join(home, '.local/share/bbyu/exe', VERSION))).toBe(false)
    }
  })

  it('says so when the release has no archive, and leaves nothing behind', () => {
    const home = tempDir()
    const r = run(['status'], { HOME: home, BBYU_RELEASE_BASE: pathToFileURL(path.join(home, 'no-release')).href })
    expect(r.status).toBe(127)
    expect(r.stderr).toContain(`the download of bbyu ${VERSION} failed`)
    expect(execFileSync('ls', ['-A', path.join(home, '.local/share/bbyu/exe')], { encoding: 'utf8' })).toBe('')
  })

  it('session-start starts the download in the background and returns at once', async () => {
    const home = tempDir()
    const env = { HOME: home, BBYU_RELEASE_BASE: release() }
    const start = run(['harness', 'hook', 'session-start', '--harness', 'claude'], env)
    expect(start.status).toBe(0)
    expect(start.stdout).toBe(`bbyu: fetching its executable for first use (version ${VERSION}, once). Its checks start when that finishes.\n`)
    for (let i = 0; i < 100 && !existsSync(fetchedExe(home)); i++) await new Promise((r) => setTimeout(r, 100))
    expect(existsSync(fetchedExe(home))).toBe(true)
    // The fetch itself, asked for again, does nothing and does not run the executable.
    expect(run(['--bbyu-fetch'], env)).toEqual({ status: 0, stdout: '', stderr: '' })
  })
})
