/**
 * Injected smells for `bbyu gap selftest` (PLAN 9.1): one text transform per
 * tier-0 rule and language. Each takes a parsed test file and returns the same
 * file with one fault planted, or null when the file has nowhere to plant it.
 * The transforms are pure: text in, text out.
 */
import type { Node } from '../lang/treesitter.js'
import { callsIn } from '../rules/common.js'
import { isPlaywright, relativeImports } from '../rules/playwright.js'
import { descendants, testCases, type Call, type TestCase } from '../rules/syntax.js'
import type { Lang, ParsedFile } from '../rules/types.js'

export interface Injection {
  rule: string
  file: string
  /** 1-based line where the fault sits, for the list of misses. */
  line: number
  /** What was planted, on one line. */
  what: string
  text: string
  /** The case the fault went into, when the rule reports per case. */
  testCase?: string
}

/** A planted fault: the edits, the line it sits on, and what it is. */
interface Plan {
  edits: Edit[]
  line: number
  what: string
  testCase?: string
}

/** What an injector knows besides the file. */
export interface InjectContext {
  /** True where the untouched file already has that rule's diagnostic on that line. */
  avoid: (rule: string, line: number) => boolean
  /** Helper functions the project index says assert: a case that calls one still checks something. */
  asserting: ReadonlySet<string>
}

type Injector = (f: ParsedFile, ctx: InjectContext) => Plan | null

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length
const lineStart = (text: string, index: number) => text.lastIndexOf('\n', index - 1) + 1
const indentAt = (text: string, index: number) => /^[ \t]*/.exec(text.slice(lineStart(text, index)))![0]

/** Statements of a case body, without comments. */
function statements(t: TestCase): Node[] {
  return t.body.namedChildren.filter((n): n is Node => !!n && n.type !== 'comment')
}

/** The first case with a statement, whose line the rule does not report already. */
function firstCase(f: ParsedFile, rule: string, avoid: (rule: string, line: number) => boolean): TestCase | null {
  return testCases(f).find((t) => statements(t).length > 0 && (f.lang !== 'javascript' || t.body.type === 'statement_block') && !avoid(rule, t.node.startPosition.row + 1)) ?? null
}

/** Insert `line` (one statement) before the first statement of the first case. */
function statement(rule: string, line: Record<Lang, string>): Injector {
  return (f, { avoid }) => {
    const t = firstCase(f, rule, avoid)
    if (!t) return null
    const at = lineStart(f.text, statements(t)[0]!.startIndex)
    const indent = indentAt(f.text, at)
    return { edits: [{ start: at, end: at, text: `${indent}${line[f.lang]}\n` }], line: lineOf(f.text, at), what: line[f.lang], testCase: t.name }
  }
}

/**
 * Insert `lines` (a few statements, nested ones indented with one more tab)
 * before the first statement of the first case; the fault sits on line `mark`
 * of them.
 */
function block(rule: string, lines: Record<Lang, string[]>, mark: Record<Lang, number>): Injector {
  return (f, { avoid }) => {
    const t = firstCase(f, rule, avoid)
    if (!t) return null
    const at = lineStart(f.text, statements(t)[0]!.startIndex)
    const indent = indentAt(f.text, at)
    const text = lines[f.lang].map((l) => `${indent}${l.replace(/^\t/, f.lang === 'gdscript' ? '\t' : '  ')}\n`).join('')
    return { edits: [{ start: at, end: at, text }], line: lineOf(f.text, at) + mark[f.lang], what: lines[f.lang][mark[f.lang]]!.trim(), testCase: t.name }
  }
}

/** After the module's `use` line (Elixir), the `extends` line (GDScript) or the last top-level require or import (JavaScript). */
function topAnchor(f: ParsedFile): number | null {
  const lines = f.text.split('\n')
  const re = f.lang === 'elixir' ? /^\s*use\s+[\w.]+/ : f.lang === 'gdscript' ? /^extends\s/ : /^(const|let|var|import)\b.*(require\(|from\s+['"])/
  let found = -1
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) {
      found = i
      if (f.lang !== 'javascript') break
    }
  }
  if (found < 0) return null
  return lines.slice(0, found + 1).join('\n').length + 1
}

/** A top-level block (`top`) plus, optionally, a statement in the first case that uses it. */
function topLevel(rule: string, top: Record<Lang, string>, inCase: Partial<Record<Lang, string>>, skipIf?: Partial<Record<Lang, RegExp>>, markTop = false): Injector {
  return (f, { avoid }) => {
    if (skipIf?.[f.lang]?.test(f.text)) return null
    const at = topAnchor(f)
    if (at === null || at > f.text.length) return null
    const edits = [{ start: at, end: at, text: `${top[f.lang]}\n` }]
    const stmt = inCase[f.lang]
    const atTop = { line: lineOf(f.text, at) + (top[f.lang].match(/^\n*/)![0].length), what: top[f.lang].trim().split('\n')[0]! }
    if (!stmt) return { edits, ...atTop }
    const t = firstCase(f, rule, avoid)
    if (!t) return null
    const s = lineStart(f.text, statements(t)[0]!.startIndex)
    edits.push({ start: s, end: s, text: `${indentAt(f.text, s)}${stmt}\n` })
    return markTop ? { edits, ...atTop } : { edits, line: lineOf(f.text, s) + top[f.lang].split('\n').length, what: stmt, testCase: t.name }
  }
}

type Edit = { start: number; end: number; text: string }
/** An edit for one call: null when it is not an assertion, 'stop' when it is one the transform cannot rewrite. */
type AssertEdit = (c: Call, as: (subject: string) => string) => Edit | null | 'stop'

const ELIXIR_COMPARE = new Set(['==', '===', '=~', '!=', '<', '>', '<=', '>=', 'in'])

const ASSERT_EDIT: Record<Lang, AssertEdit> = {
  elixir: (c, as) => {
    if (/^(assert|refute)_/.test(c.callee) || c.callee === 'flunk') return 'stop'
    if ((c.callee !== 'assert' && c.callee !== 'refute') || c.receiver) return null
    const arg = c.args[0]
    if (!arg) return 'stop'
    const op = arg.type === 'binary_operator' ? arg.childForFieldName('operator')?.text : null
    const subject = op === '=' ? arg.childForFieldName('right') : op && ELIXIR_COMPARE.has(op) ? arg.childForFieldName('left') : arg
    const text = subject!.type === 'binary_operator' || subject!.text.includes('\n') ? `(${subject!.text})` : subject!.text
    return { start: c.node.startIndex, end: c.node.endIndex, text: as(text) }
  },
  gdscript: (c, as) => {
    if (c.receiver !== '' || !/^assert_/.test(c.name)) return null
    const chain = c.node.parent?.type === 'attribute' ? c.node.parent : null
    return chain && c.args[0] ? { start: chain.startIndex, end: chain.endIndex, text: as(c.args[0].text) } : 'stop'
  },
  javascript: (c, as) => {
    if (c.callee !== 'expect') return null
    let n: Node = c.node
    while (n.parent?.type === 'member_expression' && n.parent.childForFieldName('object')?.id === n.id) n = n.parent.parent?.type === 'call_expression' ? n.parent.parent : n.parent
    return c.args[0] && n.id !== c.node.id ? { start: n.startIndex, end: n.endIndex, text: as(c.args[0].text) } : 'stop'
  },
}

/** The case's assertions, each with the text a transform puts in its place; null when one cannot be rewritten. */
function assertions(f: ParsedFile, t: TestCase, as: (subject: string) => string): Edit[] | null {
  const out: Edit[] = []
  for (const c of callsIn(f, t.body)) {
    const e = ASSERT_EDIT[f.lang](c, as)
    if (e === 'stop') return null
    if (e) out.push(e)
  }
  return out.length ? out : null
}

/** True when the case may still check something once `edits` are made: an asserting helper, a helper imported from the project (JavaScript), or an Elixir match on a pattern. */
function stillChecks(f: ParsedFile, t: TestCase, edits: Edit[], asserting: ReadonlySet<string>): boolean {
  const replaced = (n: Node) => edits.some((e) => n.startIndex >= e.start && n.endIndex <= e.end)
  const imported = f.lang === 'javascript' ? relativeImports(f) : new Set<string>()
  if (callsIn(f, t.body).some((c) => !replaced(c.node) && (asserting.has(c.name) || asserting.has(c.callee) || imported.has(c.callee)))) return true
  if (f.lang !== 'elixir') return false
  return descendants(t.body, (n) => n.type === 'binary_operator' && n.childForFieldName('operator')?.text === '=' && !replaced(n)).some((n) => n.childForFieldName('left')?.type !== 'identifier')
}

/**
 * Rewrite every assertion of the first case that has some: loosened to a
 * shape check, or replaced by a no-op. With `removes`, a case that would still
 * check something through a helper or a pattern match is passed over: taking
 * its assertions out does not make it a test that checks nothing.
 */
function rewriteAsserts(rule: string, as: Record<Lang, (subject: string) => string>, what: string, removes = false): Injector {
  return (f, { avoid, asserting }) => {
    for (const t of testCases(f)) {
      if (avoid(rule, t.node.startPosition.row + 1)) continue
      const edits = assertions(f, t, as[f.lang])
      if (edits && !(removes && stillChecks(f, t, edits, asserting))) return { edits, line: lineOf(f.text, edits[0]!.start), what, testCase: t.name }
    }
    return null
  }
}

/** A module binding in the file's own style: `require` in CommonJS specs, `import` in ES modules. */
const jsImport = (f: ParsedFile, name: string, mod: string) => (/\brequire\(/.test(f.text) ? `const ${name} = require('${mod}');` : `import * as ${name} from '${mod}';`)

/** Every injector, by rule. Rules that need config or the index to fire (layers, constants) are not injected. */
export const INJECTORS: Record<string, Injector> = {
  'serial-only': (f, ctx) => {
    if (f.lang === 'elixir') {
      const m = /^([ \t]*use[ \t]+[\w.]+),[ \t]*async:[ \t]*true[ \t]*$/m.exec(f.text)
      return m ? { edits: [{ start: m.index, end: m.index + m[0].length, text: m[1]! }], line: lineOf(f.text, m.index), what: 'async: true removed' } : null
    }
    if (f.lang === 'gdscript') return topLevel('serial-only', { elixir: '', gdscript: '\nvar _bbyu_selftest_runs := 0', javascript: '' }, { gdscript: '_bbyu_selftest_runs += 1' })(f, ctx)
    return topLevel('serial-only', { elixir: '', gdscript: '', javascript: "\ntest.describe.configure({ mode: 'serial' });" }, {})(f, ctx)
  },
  'global-state': (f, ctx) =>
    f.lang === 'javascript'
      ? topLevel('global-state', { elixir: '', gdscript: '', javascript: '\nlet bbyuSelftestRuns = 0;' }, { javascript: 'bbyuSelftestRuns += 1;' })(f, ctx)
      : statement('global-state', { elixir: 'Application.put_env(:bbyu_selftest, :flag, true)', gdscript: 'Engine.time_scale = 0.5', javascript: '' })(f, ctx),
  sleep: statement('sleep', { elixir: 'Process.sleep(10)', gdscript: 'await get_tree().create_timer(0.1).timeout', javascript: 'await page.waitForTimeout(100);' }),
  'wall-clock': statement('wall-clock', { elixir: '_bbyu_now = DateTime.utc_now()', gdscript: 'var _bbyu_now := Time.get_unix_time_from_system()', javascript: 'const bbyuNow = Date.now();' }),
  'unseeded-random': statement('unseeded-random', { elixir: '_bbyu_bytes = :crypto.strong_rand_bytes(4)', gdscript: 'var _bbyu_roll := randi()', javascript: 'const bbyuRoll = Math.random();' }),
  'fs-outside-tmp': (f, ctx) =>
    f.lang === 'javascript'
      ? topLevel('fs-outside-tmp', { elixir: '', gdscript: '', javascript: jsImport(f, 'bbyuFs', 'node:fs') }, { javascript: "bbyuFs.writeFileSync('bbyu-selftest.txt', 'x');" })(f, ctx)
      : statement('fs-outside-tmp', { elixir: 'File.write!("bbyu_selftest.txt", "x")', gdscript: 'var _bbyu_file := FileAccess.open("user://bbyu_selftest.txt", FileAccess.WRITE)', javascript: '' })(f, ctx),
  network: statement('network', { elixir: 'Req.get("https://api.example.com/bbyu")', gdscript: 'var _bbyu_http := HTTPRequest.new()', javascript: "await page.goto('https://bbyu.example.com/');" }),
  subprocess: (f, ctx) =>
    f.lang === 'javascript'
      ? topLevel('subprocess', { elixir: '', gdscript: '', javascript: jsImport(f, 'bbyuChild', 'node:child_process') }, { javascript: "bbyuChild.execSync('true');" })(f, ctx)
      : statement('subprocess', { elixir: 'System.cmd("true", [])', gdscript: 'OS.execute("true", [])', javascript: '' })(f, ctx),
  'shared-setup': topLevel(
    'shared-setup',
    {
      elixir: '\n  setup_all do\n    {:ok, pid} = Agent.start_link(fn -> %{} end)\n    %{bbyu_store: pid}\n  end',
      gdscript: '\nvar _bbyu_shared\n\n\nfunc before() -> void:\n\t_bbyu_shared = RefCounted.new()\n',
      javascript: '\nlet bbyuShared;\n\ntest.beforeAll(async ({ browser }) => {\n  bbyuShared = await browser.newPage();\n});',
    },
    // A case changes what the hook built: state only read is compute-once, which the rule leaves alone.
    { elixir: 'Agent.update(:bbyu_store, & &1)', gdscript: '_bbyu_shared = RefCounted.new()', javascript: 'bbyuShared = null;' },
    { elixir: /^\s*setup_all\b/m, gdscript: /^func before\(/m, javascript: /test\.beforeAll\(/ },
    true,
  ),
  'no-assert': rewriteAsserts('no-assert', { elixir: () => ':ok', gdscript: () => 'pass', javascript: () => 'void 0' }, 'every assertion in the case removed', true),
  'weak-assert': rewriteAsserts('weak-assert', { elixir: (s) => `assert ${s} != nil`, gdscript: (s) => `assert_that(${s}).is_not_null()`, javascript: (s) => `expect(${s}).toBeTruthy()` }, 'every assertion in the case loosened to a shape check'),
  'float-equality': statement('float-equality', { elixir: 'assert 0.1 + 0.2 == 0.3', gdscript: 'assert_float(0.1 + 0.2).is_equal(0.3)', javascript: 'expect(0.1 + 0.2).toBe(0.3);' }),
  'unordered-assert': block(
    'unordered-assert',
    {
      elixir: ['assert Map.keys(%{bbyu_a: 1, bbyu_b: 2}) == [:bbyu_a, :bbyu_b]'],
      gdscript: ['var _bbyu_names := []', 'var _bbyu_dir := DirAccess.open("res://")', '_bbyu_dir.list_dir_begin()', 'var _bbyu_f := _bbyu_dir.get_next()', 'while _bbyu_f != "":', '\t_bbyu_names.append(_bbyu_f)', '\t_bbyu_f = _bbyu_dir.get_next()', 'assert_array(_bbyu_names).is_equal(["a", "b"])'],
      javascript: ["expect(require('node:fs').readdirSync('.')).toEqual(['a', 'b']);"],
    },
    { elixir: 0, gdscript: 7, javascript: 0 },
  ),
  'fixed-port': statement('fixed-port', { elixir: '{:ok, _bbyu_socket} = :gen_tcp.listen(4001, [])', gdscript: 'var _bbyu_listening := TCPServer.new().listen(9080)', javascript: "require('node:http').createServer().listen(3000);" }),
  'tight-timeout': statement('tight-timeout', { elixir: 'assert_receive :bbyu_done, 10', gdscript: 'await await_signal_on(self, "bbyu_done", [], 50)', javascript: "await expect(page.locator('body')).toBeVisible({ timeout: 100 });" }),
  'racy-assert': block(
    'racy-assert',
    {
      elixir: ['Task.start(fn -> send(self(), :bbyu_done) end)', 'assert_received :bbyu_done'],
      gdscript: ['var _bbyu_node := Node.new()', '_bbyu_node.queue_free()', 'assert_bool(is_instance_valid(_bbyu_node)).is_false()'],
      javascript: ["expect(await page.locator('body').isVisible()).toBe(true);"],
    },
    { elixir: 1, gdscript: 2, javascript: 0 },
  ),
}

export const INJECTED_RULES = Object.keys(INJECTORS)

/** Apply edits (non-overlapping) from the end of the text backwards. */
function apply(text: string, edits: Plan['edits']): string {
  let out = text
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return out
}

/**
 * One injection per rule for a file. JavaScript files that are not Playwright
 * specs get none: the Playwright rules do not apply to them.
 */
export function inject(f: ParsedFile, rules: readonly string[], ctx: Partial<InjectContext> = {}): Injection[] {
  if (f.lang === 'javascript' && !isPlaywright(f)) return []
  const full: InjectContext = { avoid: ctx.avoid ?? (() => false), asserting: ctx.asserting ?? new Set() }
  const out: Injection[] = []
  for (const rule of rules) {
    const plan = INJECTORS[rule]?.(f, full)
    if (plan) out.push({ rule, file: f.path, line: plan.line, what: plan.what, text: apply(f.text, plan.edits), ...(plan.testCase !== undefined ? { testCase: plan.testCase } : {}) })
  }
  return out
}
