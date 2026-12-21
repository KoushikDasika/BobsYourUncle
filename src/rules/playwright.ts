import type { Node } from '../lang/treesitter.js'
import { asserts, callsIn, copiedConstants, copiedMessage, countingReadings, expandNames, fileCalls, floatMessage, fractionalFloat, halving, bindablePort, layerViolations, literalCount, localPort, mentions, num, report, resolveSpecifier, strings, taintedNames, tightMessage } from './common.js'
import { quarantineReports } from './quarantine.js'
import { exact, resolver } from './exact.js'
import { calls, comments, descendants, hooks, imports, stringValue, testCases, type Call } from './syntax.js'
import type { ParsedFile, Report, RuleContext, RuleImpl } from './types.js'

/** Playwright rules. Files are specs, their support modules and `playwright.config.*`. */

const CONFIG = 'playwright.config.js'

/** True for a file Playwright reads: it imports `@playwright/test`, or is a spec, e2e module or config. */
/** Test runners other than Playwright: a file that imports one is not a Playwright spec, wherever it sits. */
const OTHER_RUNNERS = new Set(['node:test', 'vitest', 'mocha', 'jest', '@jest/globals', 'ava', 'tap', 'uvu'])

export function isPlaywright(file: ParsedFile): boolean {
  const imported = imports(file)
  if (imported.some((i) => i === '@playwright/test' || i.startsWith('@playwright/'))) return true
  if (imported.some((i) => OTHER_RUNNERS.has(i))) return false
  return /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(file.path) || /\.spec\.[cm]?[jt]sx?$/.test(file.path) || /(^|\/)e2e\//.test(file.path)
}

function rule(id: string, check: (ctx: RuleContext) => Report[], valid: RuleImpl['valid'], invalid: RuleImpl['invalid']): RuleImpl {
  return { rule: id, lang: 'javascript', check: (ctx) => (isPlaywright(ctx.file) ? check(ctx) : []), valid, invalid }
}

const isConfig = (file: ParsedFile) => /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(file.path)

/** `key: value` pairs anywhere in object literals. */
function pairs(root: Node, key: string): { value: Node; node: Node }[] {
  return descendants(root, (n) => n.type === 'pair' && n.childForFieldName('key')?.text.replace(/['"]/g, '') === key).map((n) => ({ value: n.childForFieldName('value')!, node: n }))
}

const PARALLEL_FIX = 'Use `fullyParallel` and give each test its own state through fixtures, so any test can run in any worker.'

const serialOnly = rule(
  'serial-only',
  ({ file }) => {
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      if (c.callee === 'test.describe.configure' && /mode:\s*['"]serial['"]/.test(c.args[0]?.text ?? '')) out.push(report(c.node, 'Serial mode runs these tests one after another in one worker, and one failure skips the rest.', PARALLEL_FIX))
      else if (c.callee === 'test.describe.serial' || c.callee === 'test.describe.serial.only') out.push(report(c.node, '`test.describe.serial` runs these tests one after another in one worker, and one failure skips the rest.', PARALLEL_FIX))
    }
    if (isConfig(file)) {
      for (const p of pairs(file.root, 'workers')) if (p.value.text === '1') out.push(report(p.node, '`workers: 1` runs the whole suite in one worker.', PARALLEL_FIX))
      for (const p of pairs(file.root, 'fullyParallel')) if (p.value.text === 'false') out.push(report(p.node, "`fullyParallel: false` keeps each file's tests in one worker.", PARALLEL_FIX))
    }
    return out
  },
  [
    { code: "const { defineConfig } = require('@playwright/test');\n\nmodule.exports = defineConfig({\n  fullyParallel: true,\n  workers: 4,\n});\n", filename: CONFIG },
    { code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByRole('heading')).toHaveText('Notes');\n});\n" },
  ],
  [
    { code: "const { defineConfig } = require('@playwright/test');\n\nmodule.exports = defineConfig({\n  workers: 1,\n});\n", filename: CONFIG, errors: [{ line: 4, message: '`workers: 1` runs the whole suite in one worker.' }] },
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest.describe.configure({ mode: 'serial' });\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByRole('heading')).toHaveText('Notes');\n});\n",
      errors: [{ line: 3, message: 'Serial mode runs these tests one after another in one worker, and one failure skips the rest.' }],
    },
  ],
)

/** `let`/`var` names declared at the top of the module. */
function moduleLets(root: Node): Set<string> {
  const out = new Set<string>()
  for (const n of root.namedChildren) {
    if (!n || !(n.type === 'variable_declaration' || (n.type === 'lexical_declaration' && n.text.startsWith('let')))) continue
    for (const d of n.namedChildren) if (d?.type === 'variable_declarator') out.add(d.childForFieldName('name')?.text ?? '')
  }
  out.delete('')
  return out
}

const STATE_FIX = 'Keep per-test state in a fixture with `test.extend`, so each test gets its own.'

const globalState = rule(
  'global-state',
  ({ file }) => {
    const out: Report[] = []
    const lets = moduleLets(file.root)
    const bodies = [...testCases(file).map((t) => ({ name: `Test "${t.name}"`, body: t.body })), ...hooks(file, ['test.beforeEach', 'test.afterEach']).map((h) => ({ name: `\`${h.name}\``, body: h.body }))]
    for (const b of bodies) {
      for (const a of descendants(b.body, (n) => n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression' || n.type === 'update_expression')) {
        const target = (a.childForFieldName('left') ?? a.childForFieldName('argument'))?.text ?? ''
        if (lets.has(target)) out.push(report(a, `${b.name} writes \`${target}\`, a module variable every test in the worker shares.`, STATE_FIX, `${b.name}:${target}`))
        else if (target.startsWith('process.env')) out.push(report(a, `${b.name} writes \`${target}\`, which every test in the worker shares.`, STATE_FIX, `${b.name}:${target}`))
      }
    }
    if (!/\.setup\.[cm]?[jt]s$|global-setup/.test(file.path)) {
      for (const c of fileCalls(file)) if (c.name === 'storageState' && /path\s*:/.test(c.args[0]?.text ?? '')) out.push(report(c.node, 'Saving `storageState` from a test shares one login file between workers.', 'Save the login state once in a setup project, and give each test its own state through `test.extend` fixtures.'))
    }
    return out
  },
  [
    {
      code: "const { test: base, expect } = require('@playwright/test');\n\nconst test = base.extend({\n  cart: async ({}, use) => {\n    await use([]);\n  },\n});\n\ntest('adds an item', async ({ page, cart }) => {\n  cart.push('apple');\n  await page.goto('/cart');\n  await expect(page.getByRole('list')).toBeVisible();\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nlet count = 0;\n\ntest('adds an item', async ({ page }) => {\n  count += 1;\n  await page.goto(`/cart?n=${count}`);\n  await expect(page.getByRole('list')).toBeVisible();\n});\n",
      errors: [{ line: 6, message: 'Test "adds an item" writes `count`, a module variable every test in the worker shares.' }],
    },
  ],
)

const sleep = rule(
  'sleep',
  ({ file }) => {
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      if (c.name === 'waitForTimeout') out.push(report(c.node, `\`${c.callee}\` waits a fixed time instead of for the page to be ready.`, 'Wait for what the user would see with a web-first assertion (`await expect(locator).toBeVisible()`), or poll a value with `expect.poll`.'))
      else if (c.isNew && c.callee === 'Promise' && /\bsetTimeout\s*\(/.test(c.args[0]?.text ?? '')) out.push(report(c.node, 'A `setTimeout` promise waits a fixed time instead of for the page to be ready.', 'Wait for what the user would see with a web-first assertion (`await expect(locator).toBeVisible()`), or poll a value with `expect.poll`.'))
    }
    return out
  },
  [{ code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the toast', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('button', { name: 'Save' }).click();\n  await expect(page.getByRole('status')).toHaveText('Saved');\n});\n" }],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the toast', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('button', { name: 'Save' }).click();\n  await page.waitForTimeout(500);\n  await expect(page.getByRole('status')).toHaveText('Saved');\n});\n",
      errors: [{ line: 6, message: '`page.waitForTimeout` waits a fixed time instead of for the page to be ready.' }],
    },
  ],
)

const inTemplate = (n: Node) => {
  for (let p = n.parent; p; p = p.parent) if (p.type === 'template_substitution') return true
  return false
}

const wallClock = rule(
  'wall-clock',
  ({ file }) => {
    if (fileCalls(file).some((c) => /(^|\.)clock$/.test(c.receiver))) return []
    const found = fileCalls(file).filter((c) => (c.callee === 'Date.now' || (c.isNew && c.callee === 'Date' && c.args.length === 0)) && !inTemplate(c.node))
    const counting = new Set(countingReadings(file, found.map((c) => c.node)))
    return found
      .filter((c) => counting.has(c.node))
      .map((c) => report(c.node, `\`${c.isNew ? 'new Date()' : `${c.callee}()`}\` reads the real clock, so the test depends on when it runs.`, 'Fix the time with `page.clock`, for example `await page.clock.setFixedTime(new Date(\'2026-01-01\'))` before the page loads.'))
  },
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the due date', async ({ page }) => {\n  await page.clock.setFixedTime(new Date('2026-01-01T10:00:00'));\n  await page.goto('/bills');\n  await expect(page.getByText('Due tomorrow')).toBeVisible();\n});\n",
    },
    {
      // An offset from now builds an expired entry; the app compares it with its own clock.
      code: "const { test, expect } = require('@playwright/test');\n\ntest('drops an expired cache entry', async ({ page }) => {\n  const expired = JSON.stringify({ at: Date.now() - 2 * 60 * 60 * 1000 });\n  await page.addInitScript((v) => localStorage.setItem('cache', v), expired);\n  await page.goto('/');\n  await expect(page.getByTestId('cache-state')).toHaveText('empty');\n});\n",
    },
    {
      // A watchdog measures an elapsed time: only the difference of two readings counts.
      code: "const { test, expect } = require('@playwright/test');\n\ntest('the ride ends', async ({ page }) => {\n  await page.goto('/ride');\n  let lastChange = Date.now();\n  let last = '';\n  for (;;) {\n    const now = await page.getByTestId('distance').textContent();\n    if (now === 'END') break;\n    if (now !== last) {\n      last = now;\n      lastChange = Date.now();\n    } else if (Date.now() - lastChange > 60_000) {\n      throw new Error('the ride stalled');\n    }\n  }\n  await expect(page.getByTestId('distance')).toHaveText('END');\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows today', async ({ page }) => {\n  await page.goto('/bills');\n  await expect(page.getByTestId('today')).toHaveText(new Date().toLocaleDateString('en-US'));\n});\n",
      errors: [{ line: 5, message: '`new Date()` reads the real clock, so the test depends on when it runs.' }],
    },
  ],
)

const unseededRandom = rule(
  'unseeded-random',
  ({ file }) =>
    fileCalls(file)
      .filter((c) => c.callee === 'Math.random' || c.callee === 'crypto.randomUUID' || c.callee === 'randomUUID')
      .map((c) => report(c.node, `\`${c.callee}()\` gives a different value on each run, so a failure cannot be replayed.`, 'Use a fixed value, or `testInfo.testId` where the test needs a unique name.')),
  [{ code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }, testInfo) => {\n  const text = `note ${testInfo.testId}`;\n  await page.goto('/notes');\n  await page.getByRole('textbox').fill(text);\n  await expect(page.getByRole('textbox')).toHaveValue(text);\n});\n" }],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  const text = `note ${Math.random()}`;\n  await page.goto('/notes');\n  await page.getByRole('textbox').fill(text);\n  await expect(page.getByRole('textbox')).toHaveValue(text);\n});\n",
      errors: [{ line: 4, message: '`Math.random()` gives a different value on each run, so a failure cannot be replayed.' }],
    },
  ],
)

const FS_WRITES = new Set(['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir', 'rmSync', 'rm', 'rmdirSync', 'copyFileSync', 'copyFile', 'renameSync', 'rename', 'cpSync', 'cp', 'unlinkSync', 'unlink'])
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises'])

/** The source a `require(...)` or `import` statement loads. */
function importedFrom(n: Node): string | undefined {
  if (n.type === 'import_statement') return stringValue(n.childForFieldName('source')) ?? undefined
  return /require\(\s*['"]([^'"]+)['"]\s*\)/.exec(n.childForFieldName('value')?.text ?? '')?.[1]
}

/** Names the file binds to the fs module, and whether it destructures fs functions into bare names. */
function fsBindings(file: ParsedFile): { names: Set<string>; bare: boolean } {
  const names = new Set(['fs', 'fsp', 'fs.promises'])
  let bare = false
  for (const n of descendants(file.root, (x) => x.type === 'variable_declarator' || x.type === 'import_statement')) {
    const src = importedFrom(n)
    if (!src || !FS_MODULES.has(src)) continue
    const name = n.type === 'variable_declarator' ? n.childForFieldName('name') : null
    if (name?.type === 'identifier') names.add(name.text)
    else bare = true
  }
  return { names, bare }
}

function fsWrites(file: ParsedFile): { call: Call; target: Node | undefined }[] {
  const { names, bare } = fsBindings(file)
  const out: { call: Call; target: Node | undefined }[] = []
  for (const c of fileCalls(file)) {
    if (FS_WRITES.has(c.name) && (names.has(c.receiver) || (bare && c.receiver === ''))) out.push({ call: c, target: /^(copy|rename|cp)/.test(c.name) ? c.args[1] : c.args[0] })
    else if (c.name === 'screenshot' && c.args[0]?.type === 'object') {
      const p = pairs(c.args[0], 'path')[0]
      if (p) out.push({ call: c, target: p.value })
    }
  }
  return out
}

const fsOutsideTmp = rule(
  'fs-outside-tmp',
  ({ file, options }) => {
    // Playwright's own per-test paths always count; `tmp` adds a project's helpers to them, it does not replace them.
    const tmp = taintedNames(file, ['outputPath', 'outputDir', ...strings(options, 'tmp')])
    return fsWrites(file)
      .filter(({ target }) => target && ![...tmp].some((t) => mentions(target.text, t)))
      .map(({ call }) => report(call.node, `\`${call.callee}\` writes outside the test's output directory, so the file outlives the test.`, 'Write under `testInfo.outputPath()`; Playwright gives each test its own directory.'))
  },
  [
    {
      code: "const fs = require('node:fs');\nconst { test, expect } = require('@playwright/test');\n\ntest('imports a file', async ({ page }, testInfo) => {\n  const file = testInfo.outputPath('notes.csv');\n  fs.writeFileSync(file, 'a,b');\n  await page.goto('/import');\n  await page.getByLabel('File').setInputFiles(file);\n  await expect(page.getByRole('row')).toHaveCount(1);\n});\n",
    },
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('renders the menu', async ({ page }, testInfo) => {\n  await page.goto('/menu');\n  await page.screenshot({ path: testInfo.outputPath('menu.png') });\n  await expect(page.getByRole('list')).toBeVisible();\n});\n",
    },
    {
      // With a project's own temp names configured, and through test.info().
      code: "const { test, expect } = require('@playwright/test');\n\ntest('passes color contrast', async ({ page }, testInfo) => {\n  await page.goto('/themes');\n  await page.screenshot({ path: testInfo.outputPath('dusk.png') });\n  const main = page.getByRole('main');\n  await main.screenshot({ path: test.info().outputPath('main.png') });\n  await expect(main).toBeVisible();\n});\n",
      options: { tmp: ['tmp_dir', 'ram_dir'] },
    },
  ],
  [
    {
      code: "const fs = require('node:fs');\nconst { test, expect } = require('@playwright/test');\n\ntest('imports a file', async ({ page }) => {\n  fs.writeFileSync('/tmp/notes.csv', 'a,b');\n  await page.goto('/import');\n  await page.getByLabel('File').setInputFiles('/tmp/notes.csv');\n  await expect(page.getByRole('row')).toHaveCount(1);\n});\n",
      errors: [{ line: 5, message: "`fs.writeFileSync` writes outside the test's output directory, so the file outlives the test." }],
    },
    {
      code: "import { expect } from '@playwright/test';\nimport { writeFileSync } from 'node:fs';\n\nexport async function exportNotes(page) {\n  writeFileSync('notes.csv', 'a,b');\n  await expect(page.getByRole('row')).toHaveCount(1);\n}\n",
      filename: 'tests/helpers/notes.js',
      errors: [{ line: 5, message: "`writeFileSync` writes outside the test's output directory, so the file outlives the test." }],
    },
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('renders the menu', async ({ page }) => {\n  await page.goto('/menu');\n  await page.screenshot({ path: 'menu.png' });\n  await expect(page.getByRole('list')).toBeVisible();\n});\n",
      errors: [{ line: 5, message: "`page.screenshot` writes outside the test's output directory, so the file outlives the test." }],
    },
  ],
)

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'])
const REQUEST_CALLS = new Set(['goto', 'get', 'post', 'put', 'patch', 'delete', 'head', 'fetch'])

function remoteHost(arg: Node | undefined, allowed: string[]): string | null {
  const v = arg && (arg.type === 'string' || arg.type === 'template_string') ? stringValue(arg) : null
  const m = v ? /^(?:https?|wss?):\/\/([^/:?#]+)/.exec(v) : null
  if (!m) return null
  return LOCAL.has(m[1]) || allowed.includes(m[1]) || m[1].includes('${') ? null : m[1]
}

const network = rule(
  'network',
  ({ file, options }) => {
    const allowed = strings(options, 'hosts')
    return fileCalls(file)
      .filter((c) => (REQUEST_CALLS.has(c.name) && /(^|\.)(page|request|context|api)$/.test(c.receiver)) || c.callee === 'fetch')
      .flatMap((c) => {
        const host = remoteHost(c.args[0], allowed)
        return host ? [report(c.node, `\`${c.callee}\` requests ${host}, off the local machine.`, 'Serve it locally, or answer the request in the test with `page.route`.')] : []
      })
  },
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the forecast', async ({ page }) => {\n  await page.route('**/api/forecast', (route) =>\n    route.fulfill({ json: { sky: 'sun' } }),\n  );\n  await page.goto('http://127.0.0.1:4000/weather');\n  await expect(page.getByText('sun')).toBeVisible();\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the forecast', async ({ page }) => {\n  await page.goto('https://weather.example.com/today');\n  await expect(page.getByText('sun')).toBeVisible();\n});\n",
      errors: [{ line: 4, message: '`page.goto` requests weather.example.com, off the local machine.' }],
    },
  ],
)

const CHILD = new Set(['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'])

const subprocess = rule(
  'subprocess',
  ({ file }) => {
    const names = taintedNames(file, [])
    for (const n of descendants(file.root, (x) => x.type === 'variable_declarator')) {
      if (!/require\(\s*['"](node:)?child_process['"]\s*\)/.test(n.childForFieldName('value')?.text ?? '')) continue
      const name = n.childForFieldName('name')
      if (name?.type === 'identifier') names.add(name.text)
      else for (const id of descendants(name!, (x) => x.type === 'shorthand_property_identifier_pattern' || x.type === 'identifier')) names.add(`bare:${id.text}`)
    }
    for (const n of descendants(file.root, (x) => x.type === 'import_statement')) {
      if (!/^(node:)?child_process$/.test(stringValue(n.childForFieldName('source')) ?? '')) continue
      for (const id of descendants(n, (x) => x.type === 'identifier')) names.add(`bare:${id.text}`).add(id.text)
    }
    return fileCalls(file)
      .filter((c) => CHILD.has(c.name) && (names.has(c.receiver) || (c.receiver === '' && names.has(`bare:${c.name}`))))
      .map((c) => report(c.node, `\`${c.callee}\` starts an OS process from the test.`, 'Start what the tests need once, with the `webServer` config or a worker-scoped fixture.'))
  },
  [
    {
      code: "const { defineConfig } = require('@playwright/test');\n\nmodule.exports = defineConfig({\n  webServer: { command: 'npm run serve', url: 'http://127.0.0.1:4000' },\n});\n",
      filename: CONFIG,
    },
  ],
  [
    {
      code: "const { execSync } = require('node:child_process');\nconst { test, expect } = require('@playwright/test');\n\ntest('lists builds', async ({ page }) => {\n  execSync('npm run seed');\n  await page.goto('/builds');\n  await expect(page.getByRole('row')).toHaveCount(3);\n});\n",
      errors: [{ line: 5, message: '`execSync` starts an OS process from the test.' }],
    },
  ],
)

const BUILDS = (c: Call) => ['newPage', 'newContext'].includes(c.name) || c.name === 'goto' || (/(^|\.)request$/.test(c.receiver) && ['post', 'put', 'patch', 'delete'].includes(c.name)) || FS_WRITES.has(c.name)

/** Calls that change a page, a context, a request context or a collection. */
const PW_WRITES = new Set(['goto', 'click', 'dblclick', 'fill', 'press', 'pressSequentially', 'type', 'check', 'uncheck', 'setChecked', 'selectOption', 'setInputFiles', 'tap', 'dragTo', 'hover', 'reload', 'goBack', 'goForward', 'setContent', 'evaluate', 'close', 'post', 'put', 'patch', 'delete', 'addCookies', 'clearCookies', 'route', 'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'set', 'add', 'clear'])

/** Module-level `let` and `var` names: the only place a `beforeAll` can leave state for the tests. */
function moduleVars(root: Node): Set<string> {
  const out = new Set<string>()
  for (const n of root.namedChildren) {
    if (n?.type !== 'lexical_declaration' && n?.type !== 'variable_declaration') continue
    if (n.type === 'lexical_declaration' && !n.text.startsWith('let')) continue
    for (const d of n.namedChildren) if (d?.type === 'variable_declarator') out.add(d.childForFieldName('name')?.text ?? '')
  }
  out.delete('')
  return out
}

const rootName = (text: string) => /^[A-Za-z_$][\w$]*/.exec(text)?.[0] ?? ''

/** True when some test changes a module variable: assigns it or a property of it, or calls a changing method through it. */
function testsWrite(file: RuleContext['file'], vars: Set<string>): boolean {
  return testCases(file).some(
    (t) =>
      descendants(t.body, (n) => n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression').some((n) => vars.has(rootName(n.childForFieldName('left')?.text ?? ''))) ||
      callsIn(file, t.body).some((c) => vars.has(rootName(c.receiver)) && PW_WRITES.has(c.name)),
  )
}

const sharedSetup = rule(
  'shared-setup',
  ({ file }) =>
    hooks(file, ['test.beforeAll']).flatMap((h) => {
      const c = callsIn(file, h.body).find(BUILDS)
      // What beforeAll built is shared only if a test then changes it.
      return c && testsWrite(file, moduleVars(file.root)) ? [report(h.node, `\`beforeAll\` builds shared state (\`${c.callee}\`) that every test in the file then changes.`, 'Give each test its own state with a test-scoped fixture from `test.extend`; keep `beforeAll` for read-only data.')] : []
    }),
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nlet prices;\n\ntest.beforeAll(() => {\n  prices = Object.freeze({ tea: 3, cake: 4 });\n});\n\ntest('shows the menu', async ({ page }) => {\n  await page.goto('/menu');\n  await expect(page.getByText(`tea ${prices.tea}`)).toBeVisible();\n});\n",
    },
    {
      // Seeded once and only read: each test uses its own page.
      code: "const { test, expect } = require('@playwright/test');\n\nlet report;\n\ntest.beforeAll(async ({ request }) => {\n  await request.post('/api/seed');\n  report = await (await request.get('/api/report')).json();\n});\n\ntest('lists every build', async ({ page }) => {\n  await page.goto('/builds');\n  await expect(page.getByRole('row')).toHaveCount(report.builds.length);\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nlet page;\n\ntest.beforeAll(async ({ browser }) => {\n  page = await browser.newPage();\n  await page.goto('/menu');\n});\n\ntest('orders tea', async () => {\n  await page.getByRole('button', { name: 'Tea' }).click();\n  await expect(page.getByText('1 item')).toBeVisible();\n});\n",
      errors: [{ line: 5, message: '`beforeAll` builds shared state (`browser.newPage`) that every test in the file then changes.' }],
    },
  ],
)

const isAssert = (c: Call) => c.callee === 'expect' || c.receiver === 'expect'

/** Names a file imports from a relative module: unknown helpers may assert, so they count as asserting. */
/** Names a file binds from relative modules: helpers bbyu may not be able to follow. */
export function relativeImports(file: ParsedFile): Set<string> {
  const out = new Set<string>()
  for (const n of descendants(file.root, (x) => x.type === 'variable_declarator' || x.type === 'import_statement')) {
    const src = n.type === 'import_statement' ? stringValue(n.childForFieldName('source')) : /require\(\s*['"]([^'"]+)['"]\s*\)/.exec(n.childForFieldName('value')?.text ?? '')?.[1]
    if (!src || !src.startsWith('.')) continue
    const target = n.type === 'import_statement' ? n : n.childForFieldName('name')
    for (const id of descendants(target!, (x) => ['identifier', 'shorthand_property_identifier_pattern'].includes(x.type))) out.add(id.text)
  }
  return out
}

const noAssert = rule(
  'no-assert',
  ({ file, index, options }) => {
    const unknown = [...relativeImports(file)].filter((n) => !index.defines.has(`fn:${n}`))
    return testCases(file)
      .filter((t) => !asserts(file, t.body, index, isAssert, [...strings(options, 'assertions'), ...unknown]))
      .map((t) => report(t.node, `Test "${t.name}" drives the page but checks nothing.`, "Check what the user sees with a web-first assertion: `await expect(page.getByRole('status')).toHaveText('Saved')`.", t.name))
  },
  [
    { code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('button', { name: 'Save' }).click();\n  await expect(page.getByRole('status')).toHaveText('Saved');\n});\n" },
    { code: "const { test } = require('@playwright/test');\nconst { saved } = require('../support/checks');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('button', { name: 'Save' }).click();\n  await saved(page);\n});\n" },
    // A node:test file under e2e/ is not a Playwright spec, whatever its path says.
    { filename: 'e2e/serve.spec.js', code: "const { test } = require('node:test');\nconst assert = require('node:assert');\n\ntest('serves the index', async () => {\n  const res = await fetch('http://localhost:4000/');\n  assert.equal(res.status, 200);\n});\n" },
  ],
  [
    {
      code: "const { test } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('button', { name: 'Save' }).click();\n  await page.screenshot();\n});\n",
      errors: [{ line: 3, message: 'Test "saves a note" drives the page but checks nothing.' }],
    },
  ],
)

/** The matcher chain after `expect(...)`: `expect(x).not.toBeNull()` gives `not.toBeNull`. */
function matcher(c: Call): string {
  const parts: string[] = []
  let n: Node | null = c.node
  while (n?.parent && n.parent.type === 'member_expression' && n.parent.childForFieldName('object')?.id === n.id) {
    parts.push(n.parent.childForFieldName('property')?.text ?? '')
    n = n.parent.parent?.type === 'call_expression' ? n.parent.parent : n.parent
  }
  return parts.join('.')
}

const WEAK = new Set(['toBeTruthy', 'toBeDefined', 'not.toBeNull', 'not.toBeUndefined', 'not.toBeFalsy'])

const weakAssert = rule(
  'weak-assert',
  ({ file }) =>
    testCases(file).flatMap((t) => {
      const ms = callsIn(file, t.body)
        .filter((c) => c.callee === 'expect')
        .map(matcher)
      return ms.length && ms.every((m) => WEAK.has(m)) ? [report(t.node, `Every assertion in "${t.name}" only checks that a value exists (\`${ms[0]}()\`), so most wrong answers pass.`, "Assert the value itself with a web-first assertion: `await expect(locator).toHaveText('Saved')`, or `toEqual` on the data.", t.name)] : []
    }),
  [{ code: "const { test, expect } = require('@playwright/test');\n\ntest('loads the profile', async ({ page }) => {\n  await page.goto('/me');\n  await expect(page.getByRole('heading')).toHaveText('Ada');\n});\n" }],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('loads the profile', async ({ page }) => {\n  await page.goto('/me');\n  const name = await page.getByRole('heading').textContent();\n  expect(name).toBeTruthy();\n});\n",
      errors: [{ line: 3, message: 'Every assertion in "loads the profile" only checks that a value exists (`toBeTruthy()`), so most wrong answers pass.' }],
    },
  ],
)

/** Top-level `const NAME = [...]` arrays, by name. */
function constArrays(root: Node): Map<string, Node> {
  const out = new Map<string, Node>()
  for (const n of root.namedChildren) {
    if (n?.type !== 'lexical_declaration' || !n.text.startsWith('const')) continue
    for (const d of n.namedChildren) {
      const v = d?.childForFieldName('value')
      if (d?.type === 'variable_declarator' && v?.type === 'array') out.set(d.childForFieldName('name')?.text ?? '', v)
    }
  }
  return out
}

/** A loop that emits tests: `for (... of [..])` or `[..].forEach(...)`, with its body and literal row count. */
function loopOf(n: Node, arrays: Map<string, Node>): { rows: number | null; body: Node } | null {
  const resolve = (x: Node | null) => (x?.type === 'identifier' ? (arrays.get(x.text) ?? null) : x)
  if (n.type === 'for_in_statement' && /\bof\b/.test(n.text.slice(0, n.childForFieldName('body')!.startIndex - n.startIndex))) return { rows: literalCount(resolve(n.childForFieldName('right'))), body: n.childForFieldName('body')! }
  if (n.type === 'call_expression') {
    const fn = n.childForFieldName('function')
    const cb = n.childForFieldName('arguments')?.namedChildren[0]
    if (fn?.type === 'member_expression' && fn.childForFieldName('property')?.text === 'forEach' && cb?.childForFieldName('body')) return { rows: literalCount(resolve(fn.childForFieldName('object'))), body: cb.childForFieldName('body')! }
  }
  return null
}

/** Tests a loop body emits, with the product that gives them: `12 × 2` for 12 rows of 2 tests. */
function emitted(body: Node, arrays: Map<string, Node>, file: ParsedFile): { count: number; expr: string } | null {
  const direct = (x: Node) => {
    for (let p = x.parent; p && p.id !== body.id; p = p.parent) if (loopOf(p, arrays)) return false
    return true
  }
  const terms: { count: number; expr: string }[] = []
  const tests = testCases({ ...file, root: body }).filter((t) => direct(t.node)).length
  if (tests) terms.push({ count: tests, expr: `${tests}` })
  for (const n of descendants(body, (x) => x.id !== body.id && loopOf(x, arrays) !== null).filter(direct)) {
    const l = loopOf(n, arrays)!
    const inner = emitted(l.body, arrays, file)
    if (l.rows === null || !inner) return null
    if (inner.count) terms.push({ count: l.rows * inner.count, expr: inner.expr === '1' ? `${l.rows}` : `${l.rows} × ${inner.expr.includes('+') ? `(${inner.expr})` : inner.expr}` })
  }
  return { count: terms.reduce((a, t) => a + t.count, 0), expr: terms.map((t) => t.expr).join(' + ') }
}

const generatedCount = rule(
  'generated-count',
  ({ file, options }) => {
    const max = num(options, 'max', 10)
    const arrays = constArrays(file.root)
    const loops = descendants(file.root, (n) => loopOf(n, arrays) !== null)
    const top = loops.filter((l) => !loops.some((o) => o.id !== l.id && o.startIndex <= l.startIndex && o.endIndex >= l.endIndex))
    return top.flatMap((l) => {
      const { rows, body } = loopOf(l, arrays)!
      const inner = emitted(body, arrays, file)
      if (rows === null || !inner || !inner.count) return []
      const count = rows * inner.count
      const expr = inner.expr === '1' ? `${rows}` : `${rows} × ${inner.expr.includes('+') ? `(${inner.expr})` : inner.expr}`
      return count > max ? [report(l, `This loop emits ${count} tests (${expr}).`, 'If the generated tests share costly setup, compute it once in a worker-scoped fixture; the ledger shows what each row costs.', undefined, count)] : []
    })
  },
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nfor (const size of ['phone', 'desktop']) {\n  test(`menu fits the ${size} screen`, async ({ page }) => {\n    await page.goto(`/menu?size=${size}`);\n    await expect(page.getByRole('navigation')).toBeVisible();\n  });\n}\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nconst themes = ['light', 'dark', 'contrast'];\nconst pages = ['home', 'notes', 'board', 'chat'];\n\nfor (const theme of themes) {\n  for (const path of pages) {\n    test(`${theme} ${path} renders`, async ({ page }) => {\n      await page.goto(`/${path}?theme=${theme}`);\n      await expect(page.locator('body')).toHaveClass(theme);\n    });\n  }\n}\n",
      errors: [{ line: 6, message: 'This loop emits 12 tests (3 × 4).' }],
    },
  ],
)

const layerReason = rule(
  'layer-reason',
  ({ file, options }) => {
    if (!/\.spec\.[cm]?[jt]sx?$/.test(file.path)) return []
    const marker = typeof options.marker === 'string' ? options.marker : 'Browser:'
    const head = comments(file).filter((c) => c.line <= 10)
    if (head.some((c) => c.text.startsWith(marker) && c.text.slice(marker.length).trim().length > 0)) return []
    const first = file.root.namedChildren.find((n) => n && n.type !== 'comment') ?? file.root
    return [report(first, 'This spec does not say why it needs a browser.', `Add a \`// ${marker} <reason>\` line at the top naming what only a browser can check, or move the check below the browser.`)]
  },
  [
    {
      code: "// Browser: focus stays in the box while the server patches the page.\nconst { test, expect } = require('@playwright/test');\n\ntest('keeps focus while typing', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('textbox').pressSequentially('hello');\n  await expect(page.getByRole('textbox')).toBeFocused();\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('keeps focus while typing', async ({ page }) => {\n  await page.goto('/notes');\n  await page.getByRole('textbox').pressSequentially('hello');\n  await expect(page.getByRole('textbox')).toBeFocused();\n});\n",
      errors: [{ line: 1, message: 'This spec does not say why it needs a browser.' }],
    },
  ],
)

const layerImport = rule(
  'layer-import',
  (ctx) => {
    const direct: { name: string; node: Node }[] = []
    for (const n of descendants(ctx.file.root, (x) => x.type === 'import_statement')) {
      const v = stringValue(n.childForFieldName('source'))
      if (v) direct.push({ name: resolveSpecifier(ctx.file.path, v), node: n })
    }
    for (const c of fileCalls(ctx.file)) if (c.callee === 'require' && stringValue(c.args[0])) direct.push({ name: resolveSpecifier(ctx.file.path, stringValue(c.args[0])!), node: c.node })
    return layerViolations(ctx, direct).map((v) =>
      report(v.node, `This ${ctx.file.layer} spec reaches \`${v.reached}\`, which the ${ctx.file.layer} layer may not use${v.path.length > 1 ? ` (through ${v.path.slice(0, -1).map((p) => `\`${p}\``).join(', ')})` : ''}.`, `Answer the boundary in the test with \`page.route\`, or move the spec to the layer that may use \`${v.reached}\`.`, v.reached),
    )
  },
  [{ code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the menu', async ({ page }) => {\n  await page.goto('/menu');\n  await expect(page.getByRole('list')).toBeVisible();\n});\n", layer: 'smoke', options: { layers: { smoke: ['pg'] } } }],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\nconst { Client } = require('pg');\n\ntest('shows the menu', async ({ page }) => {\n  await new Client().connect();\n  await page.goto('/menu');\n  await expect(page.getByRole('list')).toBeVisible();\n});\n",
      layer: 'smoke',
      options: { layers: { smoke: ['pg'] } },
      errors: [{ line: 2, message: 'This smoke spec reaches `pg`, which the smoke layer may not use.' }],
    },
  ],
)

const LAUNCH_JS = "export const LAUNCH_LABEL = 'LAUNCH RUN';\n\nexport async function openGarage(page) {\n  await page.goto('/garage');\n}\n"

const CART_JS = "export const MAX_ITEMS = 50;\n\nexport async function fillCart(page) {\n  for (let i = 0; i < MAX_ITEMS + 1; i++) await page.getByRole('button', { name: 'Add' }).click();\n}\n"

const changeDetector = rule(
  'change-detector',
  (ctx) => copiedConstants(ctx).map((c) => report(c.assertion.node, copiedMessage(c), `Export \`${c.constant.name}\` and pass it to \`await expect(...)\` so the test follows the constant, or assert what the user sees change at the limit.`, c.constant.name)),
  [
    {
      code: "const { test, expect } = require('@playwright/test');\nconst { fillCart, MAX_ITEMS } = require('../src/cart');\n\ntest('caps the cart', async ({ page }) => {\n  await page.goto('/shop');\n  await fillCart(page);\n  await expect(page.getByTestId('cart-items')).toHaveText(String(MAX_ITEMS));\n});\n",
      files: { 'src/cart.js': CART_JS },
    },
    {
      // Displayed copy is what the user sees: the behaviour under test, not tuning.
      code: "const { test, expect } = require('@playwright/test');\nconst { openGarage } = require('../src/launch');\n\ntest('offers the launch button', async ({ page }) => {\n  await openGarage(page);\n  await expect(page.getByTestId('launch-label')).toHaveText('LAUNCH RUN');\n});\n",
      files: { 'src/launch.js': LAUNCH_JS },
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\nconst { fillCart } = require('../src/cart');\n\ntest('caps the cart', async ({ page }) => {\n  await page.goto('/shop');\n  await fillCart(page);\n  await expect(page.getByTestId('cart-items')).toHaveText('50');\n});\n",
      files: { 'src/cart.js': CART_JS },
      errors: [{ line: 7, message: '`50` copies `MAX_ITEMS` from `src/cart.js`: tuning that constant breaks this test though nothing is wrong.' }],
    },
  ],
)

const SKIP_CALLS = new Set(['test.skip', 'it.skip', 'test.fixme', 'test.only', 'it.only', 'describe.skip', 'describe.only', 'test.describe.skip', 'test.describe.only', 'test.describe.fixme', 'test.describe.serial.only'])

const skipped = rule(
  'skipped',
  ({ file }) =>
    calls(file.root, 'javascript')
      .filter((c) => SKIP_CALLS.has(c.callee))
      // A definition (`test.skip('title', fn)`) or a bare `test.skip()`; a conditional `test.skip(cond, reason)` decides at run time.
      .filter((c) => c.args.length === 0 || ((c.args[0]?.type === 'string' || c.args[0]?.type === 'template_string') && /function|arrow_function/.test(c.args[c.args.length - 1]?.type ?? '')))
      .map((c) => report(c.node, c.callee.endsWith('.only') ? `\`${c.callee}\` stops every other test in the file from running.` : `\`${c.callee}\` leaves ${c.callee.includes('describe') ? 'every test in the block' : 'this test'} out of every run.`, "Fix the test or the code and remove the mark. A case that does not apply to a project skips itself at run time with a reason: `test.skip(condition, reason)`.")),
  [
    { code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page, isMobile }) => {\n  test.skip(isMobile, 'the editor is desktop only');\n  await page.goto('/notes');\n  await expect(page.getByRole('status')).toHaveText('Saved');\n});\n" },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest.skip('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByRole('status')).toHaveText('Saved');\n});\n\ntest.only('opens notes', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page).toHaveTitle('Notes');\n});\n",
      errors: [
        { line: 3, message: '`test.skip` leaves this test out of every run.' },
        { line: 8, message: '`test.only` stops every other test in the file from running.' },
      ],
    },
  ],
)

const firstLine = (n: Node) => n.text.split('\n')[0]!.trim()
const EXPECT_HEADS = new Set(['expect', 'expect.soft', 'expect.poll'])

interface ExpectChain {
  head: Call
  /** The outermost call of the chain: the statement's expression. */
  node: Node
  /** `toBe`, without modifiers. */
  name: string
  mods: string[]
  /** The matcher's arguments. */
  args: Node[]
}

/** Each `expect(...)...matcher(...)` in a file, from its head call. */
function expectChains(file: ParsedFile): ExpectChain[] {
  const out: ExpectChain[] = []
  for (const head of fileCalls(file)) {
    if (!EXPECT_HEADS.has(head.callee)) continue
    const parts: string[] = []
    let n: Node = head.node
    let last: Node | null = null
    while (n.parent?.type === 'member_expression' && n.parent.childForFieldName('object')?.id === n.id) {
      parts.push(n.parent.childForFieldName('property')?.text ?? '')
      const call = n.parent.parent?.type === 'call_expression' && n.parent.parent.childForFieldName('function')?.id === n.parent.id ? n.parent.parent : null
      n = call ?? n.parent
      if (call) last = call
    }
    if (!last || !parts.length) continue
    out.push({ head, node: last, name: parts[parts.length - 1]!, mods: parts.slice(0, -1), args: (last.childForFieldName('arguments')?.namedChildren ?? []).filter(Boolean) as Node[] })
  }
  return out
}

const fraction = (n: Node | null | undefined): boolean => !!n && (n.type === 'number' || n.type === 'unary_expression') && fractionalFloat(n.text) && !halving(n.text)

/**
 * Arithmetic that can yield a fraction: `/`, or an operand with one. A value
 * read back as stored (`stats.ratio` is `0.33`) is exact; a result computed in
 * the test and again in the app is equal only while both compute it in the same order.
 */
function floatArithmetic(n: Node | null | undefined): boolean {
  if (!n) return false
  if (n.type === 'parenthesized_expression') return floatArithmetic(n.namedChildren[0])
  if (n.type !== 'binary_expression') return false
  const o = n.childForFieldName('operator')?.text ?? ''
  if (!['+', '-', '*', '/'].includes(o)) return false
  const [left, right] = [n.childForFieldName('left'), n.childForFieldName('right')]
  return o === '/' || fraction(left) || fraction(right) || floatArithmetic(left) || floatArithmetic(right)
}

const floatEquality = rule(
  'float-equality',
  ({ file, index }) => {
    const r = resolver(file, index)
    // Arithmetic that rounds nowhere (`FULL * 1.5` with `const FULL = (30 * 110) / 24`) gives the same bits in any order.
    const inexact = (n: Node | null | undefined) => floatArithmetic(n) && !exact(n, 'javascript', r)
    return expectChains(file)
      .filter((e) => ['toBe', 'toEqual', 'toStrictEqual'].includes(e.name) && (inexact(e.args[0]) || inexact(e.head.args[0])))
      .map((e) => report(e.node, floatMessage(firstLine(e.node)), 'Compare within a tolerance with `toBeCloseTo(expected, digits)`.'))
  },
  [
    { code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the ratio', async ({ page }) => {\n  await page.goto('/stats');\n  const stats = await page.evaluate(() => window.stats);\n  expect(stats.ratio).toBeCloseTo(stats.hits / stats.shots, 2);\n  expect(stats.rate).toBe(0.33);\n  expect(stats.count).toBe(3);\n});\n" },
    { code: "const { test, expect } = require('@playwright/test');\n\nconst FULL = (30 * 110) / 24;\n\ntest('shows the elite hull', async ({ page }) => {\n  await page.goto('/hull');\n  const hull = await page.evaluate(() => window.hull);\n  expect(hull.elite).toBe(FULL * 1.5);\n  expect(hull.quarter).toBe(FULL / 4);\n});\n" },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the ratio', async ({ page }) => {\n  await page.goto('/stats');\n  const stats = await page.evaluate(() => window.stats);\n  expect(stats.ratio).toBe(stats.hits / stats.shots);\n});\n",
      errors: [{ line: 6, message: floatMessage('expect(stats.ratio).toBe(stats.hits / stats.shots)') }],
    },
  ],
)

/** Names a case binds once (`const files = fs.readdirSync(dir)`), with what they hold. */
function caseBindings(body: Node): Map<string, string> {
  const out = new Map<string, string>()
  for (const d of descendants(body, (x) => x.type === 'variable_declarator')) {
    const name = d.childForFieldName('name')
    const value = d.childForFieldName('value')
    if (name?.type === 'identifier' && value) out.set(name.text, value.text.replace(/\s+/g, ' '))
  }
  return out
}

const unorderedAssert = rule(
  'unordered-assert',
  ({ file }) => {
    const out: Report[] = []
    for (const t of testCases(file)) {
      const vars = caseBindings(t.body)
      const sorted = new Set(callsIn(file, t.body).filter((c) => c.name === 'sort').map((c) => c.receiver))
      for (const e of expectChains(file)) {
        if (e.node.startIndex < t.body.startIndex || e.node.endIndex > t.body.endIndex) continue
        const subject = e.head.args[0]
        const list = e.args[0]
        if (!subject || !['toEqual', 'toStrictEqual'].includes(e.name) || e.mods.includes('not') || list?.type !== 'array' || list.namedChildren.filter((x) => x && x.type !== 'comment').length < 2) continue
        const text = expandNames(subject.text, vars)
        if (/\breaddir(Sync)?\(/.test(text) && !/\.(sort|toSorted)\(/.test(text) && !sorted.has(subject.text)) {
          out.push(report(e.node, `\`${firstLine(e.node)}\` compares a directory listing in an order \`readdir\` does not promise.`, 'Sort the listing with `.sort()` before comparing it with a sorted literal.'))
        }
      }
    }
    return out
  },
  [
    { code: "const fs = require('node:fs');\nconst { test, expect } = require('@playwright/test');\n\ntest('exports both files', async ({ page }, testInfo) => {\n  const dir = testInfo.outputPath('export');\n  await page.goto('/export');\n  await page.getByRole('button', { name: 'Export' }).click();\n  await expect(page.getByRole('status')).toHaveText('Done');\n  const files = fs.readdirSync(dir);\n  files.sort();\n  expect(files).toEqual(['a.csv', 'b.csv']);\n  expect(fs.readdirSync(dir).toSorted()).toEqual(['a.csv', 'b.csv']);\n});\n" },
  ],
  [
    {
      code: "const fs = require('node:fs');\nconst { test, expect } = require('@playwright/test');\n\ntest('exports both files', async ({ page }, testInfo) => {\n  const dir = testInfo.outputPath('export');\n  await page.goto('/export');\n  await page.getByRole('button', { name: 'Export' }).click();\n  await expect(page.getByRole('status')).toHaveText('Done');\n  expect(fs.readdirSync(dir)).toEqual(['a.csv', 'b.csv']);\n});\n",
      errors: [{ line: 9, message: "`expect(fs.readdirSync(dir)).toEqual(['a.csv', 'b.csv'])` compares a directory listing in an order `readdir` does not promise." }],
    },
  ],
)

const isSpec = (file: ParsedFile) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(file.path) || testCases(file).length > 0
const bindable = (n: Node | null | undefined) => n?.type === 'number' && bindablePort(n.text)

const fixedPort = rule(
  'fixed-port',
  ({ file }) => {
    if (isConfig(file) || !isSpec(file)) return []
    const fix = 'Reach the app through the `baseURL` in the config with a relative path; give a server the test starts a port derived from `testInfo.parallelIndex`, or `listen(0)` and the port it reports.'
    const out: Report[] = []
    for (const c of fileCalls(file)) if (c.name === 'listen' && bindable(c.args[0])) out.push(report(c.node, `\`${c.callee}(${c.args[0]!.text})\` binds a fixed port: two workers or two runs on one machine collide on it.`, fix))
    for (const p of pairs(file.root, 'port')) {
      const inCall = (() => {
        for (let up = p.node.parent; up; up = up.parent) if (up.type === 'arguments') return true
        return false
      })()
      if (inCall && bindable(p.value)) out.push(report(p.node, `\`${p.node.text}\` binds a fixed port: two workers or two runs on one machine collide on it.`, fix))
    }
    for (const c of fileCalls(file)) {
      const url = c.args[0]
      const hit = (REQUEST_CALLS.has(c.name) || c.name === 'WebSocket') && (url?.type === 'string' || url?.type === 'template_string') ? localPort(url.text) : null
      if (hit) out.push(report(url!, `\`${hit}\` expects a server on a fixed port: two workers or two runs on one machine collide on it.`, fix))
    }
    return out.sort((a, b) => a.node.startIndex - b.node.startIndex)
  },
  [
    { code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByRole('heading')).toHaveText('Notes');\n});\n" },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('http://localhost:3000/notes');\n  await expect(page.getByRole('heading')).toHaveText('Notes');\n});\n",
      errors: [{ line: 4, message: '`localhost:3000` expects a server on a fixed port: two workers or two runs on one machine collide on it.' }],
    },
  ],
)

const SET_TIMEOUT = new Set(['test.setTimeout', 'setDefaultTimeout', 'setDefaultNavigationTimeout'])

const tightTimeout = rule(
  'tight-timeout',
  ({ file, options }) => {
    const min = num(options, 'min_ms', 1000)
    // 0 turns a Playwright timeout off: it waits as long as the test may.
    const tight = (n: Node | null | undefined) => n?.type === 'number' && Number(n.text) > 0 && Number(n.text) < min
    const fix = 'Keep waiting on the condition with a web-first assertion and a generous timeout, such as the configured default; never swap it for a fixed wait.'
    const out: Report[] = pairs(file.root, 'timeout')
      .filter((p) => tight(p.value))
      .map((p) => report(p.node, tightMessage(p.node.text, Number(p.value.text)), fix))
    for (const c of fileCalls(file)) if ((SET_TIMEOUT.has(c.callee) || SET_TIMEOUT.has(c.name)) && tight(c.args[0])) out.push(report(c.node, tightMessage(`${c.callee}(${c.args[0]!.text})`, Number(c.args[0]!.text)), fix))
    return out.sort((a, b) => a.node.startIndex - b.node.startIndex)
  },
  [
    { code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByText('Saved')).toBeVisible({ timeout: 10_000 });\n  await page.getByRole('link').click({ timeout: 0 });\n});\n" },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByText('Saved')).toBeVisible({ timeout: 200 });\n});\n",
      errors: [{ line: 5, message: '`timeout: 200` allows only 200 ms: a deadline is not a wait, and a loaded machine misses one this short.' }],
    },
  ],
)

/** Reads that return the page's state once, without waiting for it. */
const ONE_SHOT = new Set(['isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isChecked', 'isEditable', 'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'count', 'allTextContents', 'allInnerTexts'])
/** Matchers that retry until the page matches, and must be awaited. */
const WEB_FIRST = new Set(['toBeAttached', 'toBeChecked', 'toBeDisabled', 'toBeEditable', 'toBeEmpty', 'toBeEnabled', 'toBeFocused', 'toBeHidden', 'toBeInViewport', 'toBeOK', 'toBeVisible', 'toContainText', 'toContainClass', 'toHaveAccessibleDescription', 'toHaveAccessibleErrorMessage', 'toHaveAccessibleName', 'toHaveAttribute', 'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty', 'toHaveRole', 'toHaveScreenshot', 'toHaveText', 'toHaveTitle', 'toHaveURL', 'toHaveValue', 'toHaveValues', 'toMatchAriaSnapshot'])
/** Page and locator actions: each returns a promise. */
const ACTIONS = new Set(['click', 'dblclick', 'fill', 'press', 'pressSequentially', 'type', 'check', 'uncheck', 'setChecked', 'hover', 'tap', 'focus', 'selectOption', 'setInputFiles', 'dragTo', 'goto', 'reload', 'goBack', 'goForward', 'waitForURL', 'waitForSelector', 'waitForLoadState', 'waitForResponse', 'waitForRequest', 'dispatchEvent', 'clear'])
const PAGE_LIKE = /(^|\.)(page|frame|popup)$|(^|\.)(page|frame)\.|getBy\w+\(|locator\(|frameLocator\(|(^|\.)(first|last)\(\)$|\.nth\(/
const WEB_FIRST_FIX = 'Use a web-first assertion, which retries until the page matches: `await expect(locator).toBeVisible()`, `toHaveText`, `toHaveCount`.'

/** The one-shot read an expectation asserts on: `expect(await loc.isVisible())`, or a name bound to one in the case. */
function oneShotRead(subject: Node | undefined, vars: ReadonlyMap<string, string>): string | null {
  if (!subject) return null
  const text = subject.type === 'identifier' ? vars.get(subject.text) ?? '' : subject.text
  const m = /^await\s+[\s\S]*\.(\w+)\([^()]*\)$/.exec(text.trim())
  return m && ONE_SHOT.has(m[1]!) ? m[1]! : null
}

const unawaited = (n: Node) => n.parent?.type === 'expression_statement'

const racyAssert = rule(
  'racy-assert',
  ({ file }) => {
    const out: Report[] = []
    const cases = testCases(file)
    const varsAt = (n: Node) => caseBindings(cases.find((t) => n.startIndex >= t.body.startIndex && n.endIndex <= t.body.endIndex)?.body ?? file.root)
    for (const e of expectChains(file)) {
      const read = e.head.callee === 'expect.poll' ? null : oneShotRead(e.head.args[0], varsAt(e.node))
      if (read) out.push(report(e.node, `\`${firstLine(e.node)}\` asserts on one \`${read}()\` read of the page, which may be taken before the page settles.`, WEB_FIRST_FIX))
      const retries = WEB_FIRST.has(e.name) || e.head.callee === 'expect.poll' || e.mods.includes('resolves') || e.mods.includes('rejects')
      if (retries && !read && unawaited(e.node)) out.push(report(e.node, `\`${firstLine(e.node)}\` is not awaited: it never waits, and its failure lands after the test has moved on.`, `Await it: ${WEB_FIRST_FIX.charAt(0).toLowerCase()}${WEB_FIRST_FIX.slice(1)}`))
    }
    for (const c of fileCalls(file)) {
      if (c.name === 'waitForLoadState' && stringValue(c.args[0]) === 'networkidle') out.push(report(c.node, "`waitForLoadState('networkidle')` waits for the network to go quiet, which depends on timing rather than on what the test needs.", WEB_FIRST_FIX))
      if (!ACTIONS.has(c.name) || !PAGE_LIKE.test(c.receiver)) continue
      if (unawaited(c.node)) out.push(report(c.node, `\`${firstLine(c.node)}\` is not awaited: the next line runs before the action is done.`, `Await the action, then check the result with a web-first assertion: \`await expect(locator).toBeVisible()\`.`))
      for (const a of c.args.filter((x) => x.type === 'object')) {
        for (const p of a.namedChildren.filter((x): x is Node => x?.type === 'pair')) {
          const key = p.childForFieldName('key')?.text.replace(/['"]/g, '')
          const value = p.childForFieldName('value')
          if (key === 'force' && value?.text === 'true') out.push(report(p, `\`force: true\` on \`${c.name}\` skips the actionability checks, so the action can land before the element is ready.`, `Drop \`force\` and wait for the element with a web-first assertion first: \`await expect(locator).toBeVisible()\`.`))
          if (key === 'waitUntil' && stringValue(value) === 'networkidle') out.push(report(p, "`waitUntil: 'networkidle'` waits for the network to go quiet, which depends on timing rather than on what the test needs.", WEB_FIRST_FIX))
        }
      }
    }
    return out.sort((a, b) => a.node.startIndex - b.node.startIndex)
  },
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('opens the menu', async ({ page }) => {\n  await page.goto('/');\n  await page.getByRole('button', { name: 'Menu' }).click();\n  await expect(page.getByRole('menu')).toBeVisible();\n  await expect.poll(() => page.evaluate(() => window.menuOpens)).toBe(1);\n  const items = await page.getByRole('menuitem').allTextContents();\n  expect(items.length).toBeGreaterThan(0);\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('opens the menu', async ({ page }) => {\n  await page.goto('/', { waitUntil: 'networkidle' });\n  page.getByRole('button', { name: 'Menu' }).click({ force: true });\n  expect(await page.getByRole('menu').isVisible()).toBe(true);\n  expect(page.getByRole('menuitem')).toHaveCount(3);\n  await page.waitForLoadState('networkidle');\n});\n",
      errors: [
        { line: 4, message: "`waitUntil: 'networkidle'` waits for the network to go quiet, which depends on timing rather than on what the test needs." },
        { line: 5, message: "`page.getByRole('button', { name: 'Menu' }).click({ force: true })` is not awaited: the next line runs before the action is done." },
        { line: 5, message: '`force: true` on `click` skips the actionability checks, so the action can land before the element is ready.' },
        { line: 6, message: '`expect(await page.getByRole(\'menu\').isVisible()).toBe(true)` asserts on one `isVisible()` read of the page, which may be taken before the page settles.' },
        { line: 7, message: "`expect(page.getByRole('menuitem')).toHaveCount(3)` is not awaited: it never waits, and its failure lands after the test has moved on." },
        { line: 8, message: "`waitForLoadState('networkidle')` waits for the network to go quiet, which depends on timing rather than on what the test needs." },
      ],
    },
  ],
)

const quarantine = rule(
  'quarantine',
  ({ file, options }) => quarantineReports(file, options),
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest(\n  'syncs the inbox',\n  {\n    tag: '@quarantine',\n    annotation: { type: 'quarantine', description: 'APP-412 until 2027-01-15' },\n  },\n  async ({ page }) => {\n    await page.goto('/inbox');\n    await expect(page.getByRole('status')).toHaveText('Synced');\n  },\n);\n",
      options: { today: '2026-12-01' },
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('syncs the inbox', { tag: '@quarantine' }, async ({ page }) => {\n  await page.goto('/inbox');\n  await expect(page.getByRole('status')).toHaveText('Synced');\n});\n\ntest('syncs drafts', { tag: ['@quarantine'], annotation: { type: 'quarantine', description: 'APP-413 until 2026-11-30' } }, async ({ page }) => {\n  await page.goto('/drafts');\n  await expect(page.getByRole('status')).toHaveText('Synced');\n});\n",
      options: { today: '2026-12-01' },
      errors: [
        { line: 3, message: "The quarantine `test('syncs the inbox')` names no ticket, so nobody owns the fix." },
        { line: 8, message: "The quarantine `test('syncs drafts')` expired on 2026-11-30." },
      ],
    },
  ],
)

/** A retry count above zero, or a branch of one (`process.env.CI ? 2 : 0`). */
function retryCount(value: Node): number {
  const nums = [value, ...descendants(value, (x) => x.type === 'number')].filter((x) => x.type === 'number').map((x) => Number(x.text))
  return Math.max(0, ...nums.filter(Number.isFinite))
}

const retryEnabled = rule(
  'retry-enabled',
  ({ file }) => {
    const config = isConfig(file)
    const out: Report[] = []
    for (const p of descendants(file.root, (x) => x.type === 'pair')) {
      const value = p.childForFieldName('value')
      if (p.childForFieldName('key')?.text.replace(/['"]/g, '') !== 'retries' || !value || retryCount(value) <= 0) continue
      // In a test file only `test.describe.configure({ retries })` sets the runner's retries.
      const call = p.parent?.parent
      if (!config && !(call?.parent?.type === 'call_expression' && /describe\.configure$/.test(call.parent.childForFieldName('function')?.text ?? ''))) continue
      out.push(report(p, `\`${p.text.replace(/\s+/g, ' ')}\` reruns a failed test, so a flaky one passes the gate and shows only as \`flaky\` in the report.`, 'Keep `retries: 0` in the gate run, or run it with `--fail-on-flaky-tests` so a pass on a retry still fails it.'))
    }
    return out
  },
  [
    { code: "const { defineConfig } = require('@playwright/test');\n\nmodule.exports = defineConfig({\n  testDir: './e2e',\n  retries: 0,\n});\n", filename: CONFIG },
  ],
  [
    {
      code: "const { defineConfig } = require('@playwright/test');\n\nmodule.exports = defineConfig({\n  testDir: './e2e',\n  retries: process.env.CI ? 2 : 0,\n});\n",
      filename: CONFIG,
      errors: [{ line: 5, message: '`retries: process.env.CI ? 2 : 0` reruns a failed test, so a flaky one passes the gate and shows only as `flaky` in the report.' }],
    },
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest.describe.configure({ retries: 1 });\n\ntest('saves a note', async ({ page }) => {\n  await page.goto('/notes');\n  await expect(page.getByRole('status')).toHaveText('Saved');\n});\n",
      errors: [{ line: 3, message: '`retries: 1` reruns a failed test, so a flaky one passes the gate and shows only as `flaky` in the report.' }],
    },
  ],
)

export const PLAYWRIGHT_RULES: RuleImpl[] = [serialOnly, globalState, sleep, wallClock, unseededRandom, fsOutsideTmp, network, subprocess, sharedSetup, noAssert, weakAssert, generatedCount, layerReason, layerImport, changeDetector, skipped, floatEquality, unorderedAssert, fixedPort, tightTimeout, racyAssert, quarantine, retryEnabled]

export const playwrightIsAssert = isAssert
