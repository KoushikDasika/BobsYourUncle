#!/usr/bin/env node
// Silence the node:sqlite ExperimentalWarning so agent-facing output stays clean.
const emit = process.emitWarning
process.emitWarning = function (w, ...rest) {
  const msg = typeof w === 'string' ? w : w && w.message
  if (msg && /SQLite/.test(msg)) return
  return emit.call(process, w, ...rest)
}
const [maj] = process.versions.node.split('.').map(Number)
if (maj < 26) {
  process.stderr.write(`bbyu needs Node 26 or later; this is ${process.versions.node}\n`)
  process.exit(1)
}
const { main } = await import('../dist/cli/main.js')
process.exitCode = await main(process.argv.slice(2))
