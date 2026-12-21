// K mutants for the contrast experiment (byu-2ef.30), generated mechanically, then a
// stratified seeded sample. Usage: node contrast-mutants.cjs <harness root> <out.json> [perGroup]
const fs = require('node:fs');
const path = require('node:path');
const [root, out, per = '15'] = process.argv.slice(2);
const rel = (f) => path.relative(path.join(root, 'e2e'), f);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

// Palette: a foreground token takes the value of the surface it is drawn on.
const FG = { 'base-content': 'base-100', muted: 'base-100', 'primary-ink': 'base-100', 'primary-content': 'primary', 'secondary-content': 'secondary', 'accent-content': 'accent', 'neutral-content': 'neutral', 'info-content': 'info', 'success-content': 'success', 'warning-content': 'warning', 'error-content': 'error', error: 'base-100', warning: 'base-100', success: 'base-100', info: 'base-100', secondary: 'base-100', accent: 'base-100' };
const palette = [];
for (const f of [path.join(root, 'assets/css/app.css'), ...walk(path.join(root, 'assets/css/themes'))]) {
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  let block = null;
  lines.forEach((l, i) => {
    const name = /^\s*name:\s*"([^"]+)"/.exec(l);
    if (name) block = { name: name[1], vars: {}, at: {} };
    const v = /^(\s*--color-([a-z0-9-]+):\s*)(#[0-9a-fA-F]{3,8}|oklch\([^)]*\))\s*;/.exec(l);
    if (block && v) { block.vars[v[2]] = v[3]; block.at[v[2]] = { line: i + 1, col: v[1].length + 1, len: v[3].length }; }
    if (block && /^\}/.test(l)) {
      for (const [fg, bg] of Object.entries(FG)) {
        const a = block.at[fg];
        if (!a || !block.vars[bg]) continue;
        palette.push({ file: rel(f), start: { line: a.line, column: a.col }, end: { line: a.line, column: a.col + a.len }, replacement: block.vars[bg], description: `${block.name}: --color-${fg} takes --color-${bg} (${block.vars[bg]})` });
      }
      block = null;
    }
  });
}
// Templates: a text colour class becomes text-base-300, a faint grey on every base surface.
const templ = [];
for (const f of walk(path.join(root, 'lib/hooray_harness_web')).filter((f) => /\.(ex|heex)$/.test(f))) {
  fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/(?<![\w-])text-(muted|base-content(?:\/\d+)?|primary-ink|error|warning|success|info)(?![\w/-])/g))
      templ.push({ file: rel(f), start: { line: i + 1, column: m.index + 1 }, end: { line: i + 1, column: m.index + 1 + m[0].length }, replacement: 'text-base-300', description: `${m[0]} becomes text-base-300` });
  });
}
// Seeded shuffle (mulberry32), seed 1.
let s = 1;
const rand = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const pick = [...shuffle(palette).slice(0, +per), ...shuffle(templ).slice(0, +per)];
fs.writeFileSync(out, JSON.stringify(pick, null, 1));
console.log(`candidates: palette ${palette.length}, templates ${templ.length}; sampled ${pick.length}`);
for (const m of pick) console.log(`${m.file}:${m.start.line} ${m.description}`);
