#!/usr/bin/env node
// Build bbyu as one executable: Node itself, bbyu's code as one bundle, and
// bbyu's own files (src/core/own.ts unpacks them on first run). Run after tsc:
//   node scripts/build-exe.mjs [--out <file>]
// Needs a Node with `--build-sea` (25.5 or later); the executable is for the
// platform it is built on.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const at = (...p) => path.join(root, ...p)
const outFlag = process.argv.indexOf('--out')
const output = path.resolve(outFlag < 0 ? at('dist', process.platform === 'win32' ? 'bbyu.exe' : 'bbyu') : process.argv[outFlag + 1])
const work = `${output}.build`

const fail = (text) => {
  console.error(`build-exe: ${text}`)
  process.exit(1)
}

if (!spawnSync(process.execPath, ['--help'], { encoding: 'utf8' }).stdout.includes('--build-sea')) {
  fail(`Node ${process.versions.node} cannot build a single executable (needs 25.5 or later). bbyu still runs as \`node bin/bbyu.js\`.`)
}
if (!existsSync(at('dist/cli/exe.js'))) fail('dist/cli/exe.js is missing: run tsc first (pnpm build does)')

/** Every file under a directory of the package, as package paths. */
function under(dir, keep = () => true) {
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(at(d), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = `${d}/${e.name}`
      if (e.isDirectory()) walk(rel)
      else if (keep(rel)) out.push(rel)
    }
  }
  if (existsSync(at(dir))) walk(dir)
  return out
}

// What other programs read by path, what `harness install` points at, and the licences of what is inside.
const own = new Map(
  [
    'package.json',
    'LICENSE',
    'THIRD_PARTY.md',
    ...under('licenses'),
    ...under('grammars', (f) => f.endsWith('.wasm')),
    ...under('src/runners', (f) => f.endsWith('.exs') || f.includes('/wrappers/')),
    ...under('src/probes', (f) => /\.(gd|js)$/.test(f)),
    ...under('plugins'),
    ...under('.claude-plugin'),
  ].map((f) => [f, at(f)]),
)
// The parser's own runtime, which it would otherwise look for beside its module.
own.set('grammars/web-tree-sitter.wasm', at('node_modules/web-tree-sitter/web-tree-sitter.wasm'))

mkdirSync(work, { recursive: true })
const bundle = path.join(work, 'bbyu.cjs')
await build({
  entryPoints: [at('dist/cli/exe.js')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  legalComments: 'none',
  // CommonJS has no import.meta: modules that ask where they are (the parser's loader) get the executable.
  define: { 'import.meta.url': '__bbyuUrl' },
  banner: {
    js: [
      'const __bbyuUrl = require("node:url").pathToFileURL(__filename).href;',
      // Before any module loads: node:sqlite warns that it is experimental on older Nodes.
      'const __emit = process.emitWarning; process.emitWarning = function (w, ...rest) { const m = typeof w === "string" ? w : w && w.message; if (m && /SQLite/.test(m)) return; return __emit.call(process, w, ...rest) };',
    ].join('\n'),
  },
})

const hash = createHash('sha256').update(readFileSync(bundle))
const files = [...own.keys()].sort().map((p) => {
  hash.update(p).update('\0').update(readFileSync(own.get(p)))
  return { path: p, executable: (statSync(own.get(p)).mode & 0o111) !== 0 }
})
const manifest = path.join(work, 'bbyu-manifest.json')
writeFileSync(manifest, JSON.stringify({ id: hash.digest('hex').slice(0, 16), files }))

const config = path.join(work, 'sea-config.json')
writeFileSync(config, JSON.stringify({ main: bundle, output, disableExperimentalSEAWarning: true, assets: { 'bbyu-manifest.json': manifest, ...Object.fromEntries(own) } }))
mkdirSync(path.dirname(output), { recursive: true })
const made = spawnSync(process.execPath, [`--build-sea=${config}`], { encoding: 'utf8' })
if (made.status !== 0) fail(`node --build-sea failed:\n${made.stdout}${made.stderr}`)
chmodSync(output, 0o755)
// macOS runs only signed code: an ad-hoc signature is enough for a local build.
if (process.platform === 'darwin') spawnSync('codesign', ['--sign', '-', '--force', output], { stdio: 'inherit' })

const version = JSON.parse(readFileSync(at('package.json'), 'utf8')).version
const check = spawnSync(output, ['--version'], { encoding: 'utf8' })
if (check.status !== 0 || check.stdout.trim() !== version) fail(`${output} --version gave ${JSON.stringify(check.stdout.trim() || check.stderr.trim())}, expected ${version}`)
console.log(`built ${path.relative(process.cwd(), output) || output} (bbyu ${version}, ${Math.round(statSync(output).size / 1e6)} MB): copy it onto your PATH`)
