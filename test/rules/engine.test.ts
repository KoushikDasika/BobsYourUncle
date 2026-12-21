import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { parseSource } from '../../src/lang/source.js'
import { buildIndex } from '../../src/lang/index.js'
import { lintParsed, settingsFor, unknownRules, type LintConfig } from '../../src/rules/engine.js'
import { constructs, idiom } from '../../src/rules/idioms.js'
import { IMPLS, RULES } from '../../src/rules/registry.js'
import { rulesMarkdown, runCase, runSuppressionCase, SUPPRESSION_CASES, DEFAULT_FILE } from '../../src/rules/tester.js'
import { LANGS, type Lang } from '../../src/rules/types.js'
import { formatGithub, formatSarif } from '../../src/rules/format.js'
import { lintProject } from '../../src/engine/lint.js'
import { parseConfig } from '../../src/core/config.js'
import { bbyu } from '../helpers/cli.js'
import { tempDir } from '../helpers/tmp.js'

const REPO = fileURLToPath(new URL('../..', import.meta.url))
const FIXTURES = path.join(REPO, 'test/fixtures/rules')
const config = (yaml = ''): LintConfig => parseConfig(yaml)

async function lintText(file: string, code: string, yaml = '') {
  const parsed = (await parseSource(file, code))!
  return lintParsed(parsed, config(yaml), buildIndex([parsed]))
}

describe('rule settings', () => {
  it('applies the preset, then rules, then overrides by glob, and the allow option', () => {
    const c = config('preset: strict\nrules:\n  sleep: warn\n  wall-clock: [error, { allow: ["test/legacy/**"] }]\noverrides:\n  - files: ["test/slow/**"]\n    rules: { sleep: off }\n')
    expect(settingsFor('test/a_test.exs', c).get('sleep')!.level).toBe('warn')
    expect(settingsFor('test/slow/a_test.exs', c).get('sleep')!.level).toBe('off')
    expect(settingsFor('test/a_test.exs', c).get('no-assert')!.level).toBe('error')
    expect(settingsFor('test/a_test.exs', c).get('weak-assert')!.level).toBe('warn')
    expect(settingsFor('test/legacy/a_test.exs', c).get('wall-clock')!.level).toBe('off')
    expect(settingsFor('test/a_test.exs', config()).get('layer-reason')!.level).toBe('off')
  })

  it('names unknown rule ids, so a typo fails instead of doing nothing', async () => {
    expect(unknownRules(config('rules:\n  slep: error\n'))).toEqual(['slep'])
    const root = tempDir()
    writeFileSync(path.join(root, 'bbyu.config.yaml'), 'rules:\n  slep: error\n')
    const r = await bbyu(root, 'lint')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('config names unknown rules: slep')
  })
})

describe('suppression rule examples in docs/RULES.md', () => {
  for (const [rule, byLang] of Object.entries(SUPPRESSION_CASES)) {
    for (const lang of LANGS) {
      it(`${rule} in ${lang}: the valid example gives nothing, the invalid one exactly its error`, async () => {
        expect(await runSuppressionCase(lang, byLang[lang].valid)).toEqual([])
        const got = await runSuppressionCase(lang, byLang[lang].invalid)
        expect(got.filter((d) => d.rule === rule).map((d) => ({ line: d.start.line, message: d.message }))).toEqual(byLang[lang].invalid.errors)
      })
    }
  }
})

describe('suppression', () => {
  const ex = (comment: string) => `defmodule MyApp.WorkerTest do\n  use ExUnit.Case, async: true\n\n  test "waits" do\n    ${comment}\n    Process.sleep(10)\n    assert Worker.done?()\n  end\nend\n`

  it('silences one diagnostic with a reason, on the line above or the same line', async () => {
    expect(await lintText('test/w_test.exs', ex('# bbyu:allow sleep the fake clock needs real time to pass'))).toEqual([])
    const same = await lintText('test/w_test.exs', 'defmodule A do\n  use ExUnit.Case, async: true\n\n  test "w" do\n    Process.sleep(10) # bbyu:allow sleep waits for the OS timer\n    assert true\n  end\nend\n')
    expect(same).toEqual([])
    const two = await lintText('test/w_test.exs', 'defmodule A do\n  use ExUnit.Case, async: true\n\n  test "w" do\n    # bbyu:allow sleep only the first\n    Process.sleep(10)\n    Process.sleep(20)\n    assert true\n  end\nend\n')
    expect(two.map((d) => [d.rule, d.start.line])).toEqual([['sleep', 7]])
  })

  it('reports an allow without a reason, and keeps the diagnostic', async () => {
    const d = await lintText('test/w_test.exs', ex('# bbyu:allow sleep'))
    expect(d.map((x) => [x.rule, x.start.line, x.message])).toEqual([
      ['allow-reason', 5, '`bbyu:allow sleep` gives no reason, so it silences nothing.'],
      ['sleep', 6, '`Process.sleep` waits a fixed time instead of for the event.'],
    ])
  })

  it('reports an allow that silences nothing, or names no rule', async () => {
    const d = await lintText('test/w_test.exs', 'defmodule A do\n  use ExUnit.Case, async: true\n\n  # bbyu:allow sleep nothing sleeps here\n  test "w" do\n    assert true\n  end\n\n  # bbyu:allow nap a typo\nend\n')
    expect(d.map((x) => [x.rule, x.start.line, x.message])).toEqual([
      ['unused-allow', 4, '`bbyu:allow sleep` silences nothing.'],
      ['unused-allow', 9, '`bbyu:allow nap` names no bbyu rule.'],
    ])
  })

  it('reads each language comment syntax', async () => {
    const gd = 'extends GdUnitTestSuite\n\n\nfunc test_w() -> void:\n\t# bbyu:allow sleep the tween needs wall time\n\tawait get_tree().create_timer(0.1).timeout\n\tassert_bool(true).is_true()\n'
    expect(await lintText('tests/unit/w_test.gd', gd)).toEqual([])
    const js = "const { test, expect } = require('@playwright/test');\n\ntest('w', async ({ page }) => {\n  // bbyu:allow sleep the third-party widget has no ready signal\n  await page.waitForTimeout(100);\n  await expect(page).toHaveTitle('x');\n});\n"
    expect(await lintText('e2e/w.spec.js', js, 'rules:\n  layer-reason: off\n')).toEqual([])
  })
})

describe('idioms in fixes', () => {
  for (const impl of IMPLS) {
    it(`${impl.rule} (${impl.lang}) names its own stack's construct and no other stack's`, async () => {
      const own = idiom(impl.rule, impl.lang).construct
      const mine = constructs(impl.lang)
      const foreign = LANGS.filter((l) => l !== impl.lang).flatMap((l) => [...constructs(l)]).filter((c) => !mine.has(c))
      for (const c of impl.invalid) {
        for (const d of await runCase(impl, c)) {
          expect(d.fix.length).toBeGreaterThan(0)
          expect(d.fix).toContain(own)
          for (const f of foreign) expect(d.fix, `${impl.rule}/${impl.lang} fix names ${f}`).not.toContain(f)
          expect(d.fix).not.toMatch(/bbyu/i)
        }
      }
      for (const c of impl.valid) expect(c.code).not.toMatch(/bbyu/i)
    })
  }
})

/** The ecosystem formatter for a language, when it is on PATH. Prettier runs with Playwright's documented style: single quotes, semicolons. */
function formatter(lang: Lang): { name: string; check: (code: string, file: string) => boolean } | null {
  const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0
  if (lang === 'elixir' && has('mix')) return { name: 'mix format', check: (code) => spawnSync('mix', ['format', '-'], { input: code, encoding: 'utf8' }).stdout === code }
  if (lang === 'gdscript' && has('gdformat')) return { name: 'gdformat', check: (code) => spawnSync('gdformat', ['-'], { input: code, encoding: 'utf8' }).stdout === code }
  if (lang === 'javascript' && has('prettier')) return { name: 'prettier', check: (code, file) => spawnSync('prettier', ['--no-config', '--single-quote', '--check', '--stdin-filepath', file], { input: code }).status === 0 }
  if (lang === 'javascript' && has('biome')) return { name: 'biome', check: (code, file) => spawnSync('biome', ['format', `--stdin-file-path=${file}`], { input: code, encoding: 'utf8' }).stdout === code }
  return null
}

describe('valid snippets are formatted the way their ecosystem formats them', () => {
  it('passes every formatter on PATH, and at least one ran', { timeout: 120_000 }, () => {
    const ran: string[] = []
    const skipped: string[] = []
    for (const lang of LANGS) {
      const f = formatter(lang)
      if (!f) {
        skipped.push(lang)
        continue
      }
      ran.push(f.name)
      for (const impl of IMPLS.filter((i) => i.lang === lang)) {
        for (const c of impl.valid) expect(f.check(c.code, c.filename ?? DEFAULT_FILE[lang]), `${impl.rule}/${lang}:\n${c.code}`).toBe(true)
      }
      for (const [rule, byLang] of Object.entries(SUPPRESSION_CASES)) {
        for (const c of [byLang[lang].valid, byLang[lang].invalid]) expect(f.check(c.code, DEFAULT_FILE[lang]), `${rule}/${lang}:\n${c.code}`).toBe(true)
      }
    }
    console.log(`formatters run: ${ran.join(', ') || 'none'}; no formatter on PATH for: ${skipped.join(', ') || 'none'}`)
    expect(ran.length).toBeGreaterThan(0)
  })
})

describe('bbyu lint', () => {
  it('gives byte-identical JSON on two runs of the same tree', async () => {
    const a = await bbyu(REPO, 'lint', 'test/fixtures/rules', '--format', 'json')
    const b = await bbyu(REPO, 'lint', 'test/fixtures/rules', '--format', 'json')
    expect(a.code).toBe(1)
    expect(a.stdout).toBe(b.stdout)
    const parsed = JSON.parse(a.stdout) as { files: number; diagnostics: { rule: string; file: string }[] }
    expect(parsed.files).toBe(10)
    expect(parsed.diagnostics.map((d) => `${d.file.replace('test/fixtures/rules/', '')} ${d.rule}`)).toEqual([
      'e2e/notes.spec.js unseeded-random',
      'e2e/notes.spec.js sleep',
      'e2e/skipped.spec.js skipped',
      'playwright.config.js serial-only',
      'test/my_app/sleepy_test.exs sleep',
      'test/my_app/sleepy_test.exs no-assert',
      'test/my_app/sleepy_test.exs unseeded-random',
      'test/support/suite/tmp.ex fs-outside-tmp',
      'test/support/suite/tmp.ex fs-outside-tmp',
      'tests/unit/ride_test.gd sleep',
      'tests/unit/ride_test.gd no-assert',
      'tests/unit/ride_test.gd unseeded-random',
    ])
  })

  it('fires no global-state or serial-only on the harness allowed patterns', async () => {
    const r = await lintProject(REPO, parseConfig(''), { paths: ['test/fixtures/rules/test/support/suite/tmp.ex', 'test/fixtures/rules/test/my_app/harness_style_test.exs'] })
    expect(r.files).toBe(2)
    expect(r.diagnostics.filter((d) => d.rule === 'global-state' || d.rule === 'serial-only')).toEqual([])
    const allowed = await lintProject(REPO, parseConfig('rules:\n  fs-outside-tmp: [warn, { allow: ["**/test/support/suite/tmp.ex"], tmp: [ram_dir] }]\n'), { paths: ['test/fixtures/rules/test/support/suite/tmp.ex', 'test/fixtures/rules/test/my_app/harness_style_test.exs'] })
    expect(allowed.diagnostics).toEqual([])
  })

  it('runs in a directory with no .bbyu and creates none', async () => {
    const root = tempDir()
    mkdirSync(path.join(root, 'test'))
    writeFileSync(path.join(root, 'test/a_test.exs'), 'defmodule ATest do\n  use ExUnit.Case\n\n  test "a" do\n    assert 1 == 1\n  end\nend\n')
    const r = await bbyu(root, 'lint')
    expect(r.stdout).toContain('test/a_test.exs:2:3  warn  serial-only')
    expect(r.code).toBe(0)
    expect(existsSync(path.join(root, '.bbyu'))).toBe(false)
    expect(readdirSync(root)).toEqual(['test'])
  })

  it('lints stdin as the named file', async () => {
    const root = tempDir()
    const code = 'extends GdUnitTestSuite\n\n\nfunc test_a() -> void:\n\tOS.delay_msec(5)\n\tassert_bool(true).is_true()\n'
    const r = await bbyu.withStdin(root, code, 'lint', '--stdin', '--stdin-filename', 'tests/unit/a_test.gd', '--format', 'json')
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout).diagnostics.map((d: { rule: string; file: string }) => [d.rule, d.file])).toEqual([['sleep', 'tests/unit/a_test.gd']])
  })

  it('lints only changed test files with --changed', async () => {
    const root = tempDir()
    const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@example.com')
    git('config', 'user.name', 't')
    mkdirSync(path.join(root, 'tests'))
    writeFileSync(path.join(root, 'tests/old_test.gd'), 'extends GdUnitTestSuite\n\n\nfunc test_a() -> void:\n\tOS.delay_msec(5)\n')
    git('add', '.')
    git('commit', '-qm', 'one')
    git('checkout', '-qb', 'work')
    writeFileSync(path.join(root, 'tests/new_test.gd'), 'extends GdUnitTestSuite\n\n\nfunc test_b() -> void:\n\tassert_int(randi()).is_greater(-1)\n')
    const r = await bbyu(root, 'lint', '--changed', '--format', 'json')
    expect(JSON.parse(r.stdout).diagnostics.map((d: { file: string; rule: string }) => `${d.file} ${d.rule}`)).toEqual(['tests/new_test.gd unseeded-random'])
  })

  it('rejects bad usage', async () => {
    const root = tempDir()
    expect((await bbyu(root, 'lint', '--format', 'xml')).code).toBe(2)
    expect((await bbyu(root, 'lint', '--stdin')).code).toBe(2)
    expect((await bbyu(root, 'lint', 'missing')).code).toBe(1)
  })
})

describe('output formats', () => {
  it('writes SARIF that validates against the SARIF 2.1.0 schema', async () => {
    const r = await lintProject(REPO, parseConfig(''), { paths: ['test/fixtures/rules'] })
    const sarif = JSON.parse(formatSarif(r, '0.1.0'))
    const require = createRequire(import.meta.url)
    const Ajv = require('ajv-draft-04') as new (o: object) => { compile(s: object): ((d: unknown) => boolean) & { errors?: unknown } }
    const addFormats = require('ajv-formats') as (a: unknown) => void
    const ajv = new Ajv({ allErrors: true, strict: false })
    addFormats(ajv)
    const validate = ajv.compile(JSON.parse(readFileSync(path.join(REPO, 'test/fixtures/sarif/sarif-schema-2.1.0.json'), 'utf8')))
    const ok = validate(sarif)
    expect(validate.errors ?? null).toBeNull()
    expect(ok).toBe(true)
    expect(sarif.runs[0].results).toHaveLength(r.diagnostics.length)
    expect(sarif.runs[0].tool.driver.rules.map((x: { id: string }) => x.id)).toEqual(RULES.map((x) => x.id))
  })

  it('writes one ::error or ::warning line per diagnostic for GitHub', async () => {
    const r = await lintProject(REPO, parseConfig(''), { paths: ['test/fixtures/rules'] })
    const lines = formatGithub(r).trimEnd().split('\n')
    expect(lines).toHaveLength(r.diagnostics.length)
    expect(lines.every((l) => /^::(error|warning) file=[^,]+,line=\d+,col=\d+,endLine=\d+,endColumn=\d+,title=bbyu [\w-]+::\S/.test(l))).toBe(true)
    expect(lines.filter((l) => l.startsWith('::error'))).toHaveLength(r.diagnostics.filter((d) => d.level === 'error').length)
  })
})

describe('docs/RULES.md', () => {
  it('is what bbyu lint --print-docs prints', async () => {
    const r = await bbyu(REPO, 'lint', '--print-docs')
    expect(r.stdout).toBe(rulesMarkdown())
    expect(readFileSync(path.join(REPO, 'docs/RULES.md'), 'utf8'), 'docs/RULES.md is stale: run node bin/bbyu.js lint --print-docs > docs/RULES.md').toBe(rulesMarkdown())
  })

  it('lists every rule, with one valid and one invalid example for each language it covers', () => {
    const md = rulesMarkdown()
    for (const r of RULES) expect(md).toContain(`## ${r.id}\n`)
    for (const impl of IMPLS) {
      expect(impl.valid.length, `${impl.rule}/${impl.lang}`).toBeGreaterThan(0)
      expect(impl.invalid.length, `${impl.rule}/${impl.lang}`).toBeGreaterThan(0)
      expect(md).toContain(impl.invalid[0].code.trimEnd())
      expect(md).toContain(impl.valid[0].code.trimEnd())
    }
  })
})

describe('the static rule contract', () => {
  const files = readdirSync(path.join(REPO, 'src/rules')).filter((f) => f.endsWith('.ts'))

  it('keeps src/rules free of the store, claims, MCP, network, clock and randomness', () => {
    for (const f of files) {
      const text = readFileSync(path.join(REPO, 'src/rules', f), 'utf8')
      const imports = [...text.matchAll(/^(?:import|export)\b[^;'"]*?from '([^']+)'/gm)].map((m) => m[1])
      expect(imports.length, `${f} has imports the check can see`).toBeGreaterThan(0)
      for (const i of imports) expect(i, `${f} imports ${i}`).not.toMatch(/\/(store|claims|mcp)\/|^node:(net|http|https|dgram|child_process|fs|os|worker_threads)$|^(ws|undici)$/)
      const code = text.replace(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"/g, "''")
      expect(code, `${f} reads the clock or randomness`).not.toMatch(/Date\.now\(|new Date\(|Math\.random\(|performance\.now\(|process\.env|fetch\(/)
    }
  })

  it('declares needsIndex for the rules that read the project index', () => {
    expect(RULES.filter((r) => r.needsIndex).map((r) => r.id)).toEqual(['global-state', 'no-assert', 'layer-import', 'change-detector', 'float-equality'])
  })
})
