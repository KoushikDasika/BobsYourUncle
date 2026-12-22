#!/usr/bin/env node
// Pack the standalone executable for a GitHub release:
//   node scripts/package-release.mjs [--out <dir>] [--tag vX.Y.Z] [--expect <os>-<arch>]
// Writes bbyu-<version>-<os>-<arch>.tar.gz and its .sha256 line. The name
// carries the words mise's `github:` backend matches (linux or darwin, x64 or
// arm64), and the plugin's launcher downloads by the same name. --tag fails
// when the tag is not this version; --expect fails on the wrong machine.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const at = (...p) => path.join(root, ...p)
const opt = (name) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? undefined : process.argv[i + 1]
}
const fail = (text) => {
  console.error(`package-release: ${text}`)
  process.exit(1)
}

const version = JSON.parse(readFileSync(at('package.json'), 'utf8')).version
const tag = opt('--tag')
if (tag && tag !== `v${version}`) fail(`the tag is ${tag} and package.json says ${version}: tag v${version}, or bump the version first`)

const target = `${{ linux: 'linux', darwin: 'darwin' }[process.platform] ?? process.platform}-${{ x64: 'x64', arm64: 'arm64' }[process.arch] ?? process.arch}`
if (!/^(linux|darwin)-(x64|arm64)$/.test(target)) fail(`no release is built for ${target}`)
const expect = opt('--expect')
if (expect && expect !== target) fail(`this machine builds ${target}, not ${expect}`)

const exe = at('dist', 'bbyu')
if (!existsSync(exe)) fail('dist/bbyu is missing: run pnpm build first')
const ran = spawnSync(exe, ['--version'], { encoding: 'utf8' })
if (ran.status !== 0 || ran.stdout.trim() !== version) fail(`dist/bbyu --version gave ${JSON.stringify(ran.stdout.trim() || ran.stderr.trim())}, expected ${version}`)

const out = path.resolve(opt('--out') ?? at('release'))
mkdirSync(out, { recursive: true })
const stage = mkdtempSync(path.join(os.tmpdir(), 'bbyu-release-'))
const members = ['bbyu', 'LICENSE', 'THIRD_PARTY.md', 'README.md']
copyFileSync(exe, path.join(stage, 'bbyu'))
for (const f of members.slice(1)) copyFileSync(at(f), path.join(stage, f))

const name = `bbyu-${version}-${target}.tar.gz`
const made = spawnSync('tar', ['-czf', path.join(out, name), '-C', stage, ...members], { encoding: 'utf8' })
rmSync(stage, { recursive: true, force: true })
if (made.status !== 0) fail(`tar failed: ${made.stderr}`)

const sum = createHash('sha256').update(readFileSync(path.join(out, name))).digest('hex')
writeFileSync(path.join(out, `${name}.sha256`), `${sum}  ${name}\n`)
console.log(`${path.relative(process.cwd(), path.join(out, name))}  ${sum}`)
