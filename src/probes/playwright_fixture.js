// bbyu pollution fixture for Playwright Test.
//
// `bbyu probe pollution` loads this module into every Playwright process with
// NODE_OPTIONS=--import=<this file>; no project file refers to it. It makes
// `import { test } from '@playwright/test'` (or `require`) in the project's own
// files return `test` extended with one automatic fixture, which
//   - aborts any request to a host that is not loopback, records it, and fails
//     the test, and
//   - records a change to the storage of a browser context the test did not
//     create (one shared through a worker fixture or `beforeAll`): the state
//     the next test in that worker starts from.
// Records go, one JSON line each, to $BBYU_POLLUTION_OUT. A
// `{"loaded":"playwright"}` line says the fixture ran in a worker.
import { appendFileSync } from 'node:fs'
import { register } from 'node:module'
import Module from 'node:module'
import { isLoopback } from './playwright_net.js'

const SPECIFIER = '@playwright/test'
const WRAPPER = 'bbyu-playwright-wrapper:'
const out = process.env.BBYU_POLLUTION_OUT

/** Only the project's own files get the extended `test`; Playwright's packages keep theirs. */
const fromProject = (parent) => !!parent && !parent.includes('/node_modules/') && !parent.startsWith(WRAPPER)

const write = (record) => out && appendFileSync(out, JSON.stringify(record) + '\n')
const who = (testInfo) => ({ file: testInfo.titlePath[0], titles: testInfo.titlePath.slice(1), project: testInfo.project.name })

let announced = false

/** `test` with the probe's automatic fixture. */
export function extendTest(test) {
  return test.extend({
    _bbyuProbe: [
      async ({ context, browser }, use, testInfo) => {
        if (!announced) {
          announced = true
          write({ loaded: 'playwright' })
        }
        const blocked = new Set()
        await context.route(
          (url) => !isLoopback(url.href),
          (route) => {
            blocked.add(new URL(route.request().url()).host)
            return route.abort('blockedbyclient')
          },
        )
        const shared = browser.contexts().filter((c) => c !== context)
        const state = async (c) => JSON.stringify(await c.storageState().catch(() => null))
        const before = new Map()
        for (const c of shared) before.set(c, await state(c))
        await use()
        for (const host of blocked) write({ test: who(testInfo), resource: { kind: 'network', name: host } })
        for (const c of shared) {
          if ((await state(c)) === before.get(c)) continue
          write({ test: who(testInfo), resource: { kind: 'storage', name: 'shared browser context' }, detail: 'cookies or localStorage changed in a context other tests use' })
        }
        if (blocked.size) throw new Error(`bbyu probe pollution: this test requested a non-loopback host (${[...blocked].join(', ')}); the request was aborted`)
      },
      { auto: true },
    ],
  })
}

// ES modules: send the project's `@playwright/test` imports to a wrapper that
// re-exports everything with `test` replaced.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
const WRAPPER = ${JSON.stringify(WRAPPER)}
const FIXTURE = ${JSON.stringify(import.meta.url)}
const fromProject = ${fromProject.toString()}
export async function resolve(specifier, context, next) {
  if (specifier === ${JSON.stringify(SPECIFIER)} && fromProject(context.parentURL)) {
    const real = await next(specifier, context)
    return { url: WRAPPER + encodeURIComponent(real.url), format: 'module', shortCircuit: true }
  }
  return next(specifier, context)
}
export async function load(url, context, next) {
  if (!url.startsWith(WRAPPER)) return next(url, context)
  const real = JSON.stringify(decodeURIComponent(url.slice(WRAPPER.length)))
  const source = 'import * as real from ' + real + '; import { extendTest } from ' + JSON.stringify(FIXTURE) + ';' +
    'export * from ' + real + '; export const test = extendTest(real.test); export default test;'
  return { format: 'module', source, shortCircuit: true }
}
`),
  import.meta.url,
)

// CommonJS (and Playwright's transpiled TypeScript): the same, through require.
const load = Module._load
const wrapped = new Map()
Module._load = function (request, parent, isMain) {
  const real = load.call(this, request, parent, isMain)
  if (request !== SPECIFIER || !fromProject(parent?.filename)) return real
  if (!wrapped.has(real)) wrapped.set(real, { ...real, test: extendTest(real.test), default: undefined })
  const w = wrapped.get(real)
  w.default = w.test
  return w
}
