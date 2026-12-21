// K mutants for the layout experiment (byu-2ef.30): a breakpoint-prefixed class
// removed from a template, sampled per prefix with a seed. Usage:
// node layout-mutants.cjs <harness root> <out.json> [perPrefix]
const fs = require('node:fs');
const path = require('node:path');
const [root, out, per = '4'] = process.argv.slice(2);
const rel = (f) => path.relative(path.join(root, 'e2e'), f);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const byPrefix = {};
for (const f of walk(path.join(root, 'lib/hooray_harness_web')).filter((f) => /\.(ex|heex)$/.test(f))) {
  fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/(?<![\w:-])((?:max-)?(?:sm|md|lg|xl|2xl|3xl|4xl)):[^\s"'{}]+/g)) {
      // Take the space before it too, so the class list stays well formed.
      const sp = m.index > 0 && l[m.index - 1] === ' ' ? 1 : 0;
      (byPrefix[m[1]] ??= []).push({ file: rel(f), start: { line: i + 1, column: m.index + 1 - sp }, end: { line: i + 1, column: m.index + 1 + m[0].length }, replacement: '', description: `${m[0]} removed` });
    }
  });
}
let s = 7;
const rand = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const pick = Object.keys(byPrefix).sort().flatMap((p) => shuffle(byPrefix[p]).slice(0, +per));
fs.writeFileSync(out, JSON.stringify(pick, null, 1));
console.log(Object.entries(byPrefix).map(([p, l]) => `${p} ${l.length}`).join(', '), `; sampled ${pick.length}`);
for (const m of pick) console.log(`${m.file}:${m.start.line} ${m.description}`);
