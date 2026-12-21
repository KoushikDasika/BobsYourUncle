import type { Node } from '../lang/treesitter.js'
import { asserts, callsIn, copiedConstants, copiedMessage, fileCalls, layerViolations, literalCount, mentions, num, report, resolveSpecifier, strings, taintedNames } from './common.js'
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
    return fileCalls(file)
      .filter((c) => (c.callee === 'Date.now' || (c.isNew && c.callee === 'Date' && c.args.length === 0)) && !inTemplate(c.node))
      .map((c) => report(c.node, `\`${c.isNew ? 'new Date()' : `${c.callee}()`}\` reads the real clock, so the test depends on when it runs.`, 'Fix the time with `page.clock`, for example `await page.clock.setFixedTime(new Date(\'2026-01-01\'))` before the page loads.'))
  },
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the due date', async ({ page }) => {\n  await page.clock.setFixedTime(new Date('2026-01-01T10:00:00'));\n  await page.goto('/bills');\n  await expect(page.getByText('Due tomorrow')).toBeVisible();\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\ntest('shows the due date', async ({ page }) => {\n  const due = Date.now() + 86400000;\n  await page.goto(`/bills?due=${due}`);\n  await expect(page.getByText('Due tomorrow')).toBeVisible();\n});\n",
      errors: [{ line: 4, message: '`Date.now()` reads the real clock, so the test depends on when it runs.' }],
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
    const tmp = taintedNames(file, strings(options, 'tmp', ['outputPath', 'outputDir']))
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

const sharedSetup = rule(
  'shared-setup',
  ({ file }) =>
    hooks(file, ['test.beforeAll']).flatMap((h) => {
      const c = callsIn(file, h.body).find(BUILDS)
      return c ? [report(h.node, `\`beforeAll\` builds shared state (\`${c.callee}\`) that every test in the file then changes.`, 'Give each test its own state with a test-scoped fixture from `test.extend`; keep `beforeAll` for read-only data.')] : []
    }),
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nlet prices;\n\ntest.beforeAll(() => {\n  prices = Object.freeze({ tea: 3, cake: 4 });\n});\n\ntest('shows the menu', async ({ page }) => {\n  await page.goto('/menu');\n  await expect(page.getByText(`tea ${prices.tea}`)).toBeVisible();\n});\n",
    },
  ],
  [
    {
      code: "const { test, expect } = require('@playwright/test');\n\nlet page;\n\ntest.beforeAll(async ({ browser }) => {\n  page = await browser.newPage();\n  await page.goto('/menu');\n});\n\ntest('shows the menu', async () => {\n  await expect(page.getByText('tea')).toBeVisible();\n});\n",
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

const CART_JS = "export const MAX_ITEMS = 50;\n\nexport async function fillCart(page) {\n  for (let i = 0; i < MAX_ITEMS + 1; i++) await page.getByRole('button', { name: 'Add' }).click();\n}\n"

const changeDetector = rule(
  'change-detector',
  (ctx) => copiedConstants(ctx).map((c) => report(c.assertion.node, copiedMessage(c), `Export \`${c.constant.name}\` and pass it to \`await expect(...)\` so the test follows the constant, or assert what the user sees change at the limit.`, c.constant.name)),
  [
    {
      code: "const { test, expect } = require('@playwright/test');\nconst { fillCart, MAX_ITEMS } = require('../src/cart');\n\ntest('caps the cart', async ({ page }) => {\n  await page.goto('/shop');\n  await fillCart(page);\n  await expect(page.getByTestId('cart-items')).toHaveText(String(MAX_ITEMS));\n});\n",
      files: { 'src/cart.js': CART_JS },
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

export const PLAYWRIGHT_RULES: RuleImpl[] = [serialOnly, globalState, sleep, wallClock, unseededRandom, fsOutsideTmp, network, subprocess, sharedSetup, noAssert, weakAssert, generatedCount, layerReason, layerImport, changeDetector, skipped]

export const playwrightIsAssert = isAssert
