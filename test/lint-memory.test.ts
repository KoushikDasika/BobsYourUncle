import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../src/core/config.js'
import { lintProject } from '../src/engine/lint.js'
import { parseSource, releaseNodes } from '../src/lang/source.js'
import { walk, type Node } from '../src/lang/treesitter.js'
import type { ParsedFile } from '../src/rules/types.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'bbyu-lint-memory-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const SPEC = `import { test, expect } from '@playwright/test'
import { open } from './support/open.js'
test('opens', async ({ page }) => {
  await open(page)
  await page.waitForTimeout(500)
  expect(await page.title()).toBe('Home')
})
`

/** The nodes a file's root holds on to: web-tree-sitter caches children on each node once they are read. */
const held = (f: ParsedFile) => (f.root as unknown as { _children?: unknown[] })._children

test('releaseNodes drops the nodes read so far and keeps the tree readable', async () => {
  const f = (await parseSource('tests/a.spec.js', SPEC))!
  const types = () => {
    const out: string[] = []
    walk(f.root, (n) => void out.push(n.type))
    return out
  }
  const before = types()
  const kept: Node = f.root.child(2)!
  expect(held(f)).toBeDefined()
  releaseNodes(f)
  expect(held(f)).toBeUndefined()
  expect(kept.text).toContain("test('opens'")
  expect(types()).toEqual(before)
})

test('a lint leaves no file holding its nodes, so memory does not grow with the number of files', async () => {
  mkdirSync(path.join(dir, 'tests/support'), { recursive: true })
  for (const n of ['a', 'b', 'c']) writeFileSync(path.join(dir, `tests/${n}.spec.js`), SPEC)
  writeFileSync(path.join(dir, 'tests/support/open.js'), "export async function open(page) {\n  await page.goto('/')\n}\n")
  const cache = new Map<string, ParsedFile | null>()
  const r = await lintProject(dir, parseConfig('{}'), { cache })
  expect(r.diagnostics.filter((d) => d.rule === 'sleep').length).toBe(3)
  expect([...cache.keys()].sort()).toEqual(['tests/a.spec.js', 'tests/b.spec.js', 'tests/c.spec.js', 'tests/support/open.js'])
  for (const f of cache.values()) expect(held(f!), f!.path).toBeUndefined()
})

test('a lint frees every tree it parsed, except those in the cache the caller passes', async () => {
  mkdirSync(path.join(dir, 'tests/support'), { recursive: true })
  writeFileSync(path.join(dir, 'tests/a.spec.js'), SPEC)
  writeFileSync(path.join(dir, 'tests/support/open.js'), 'export async function open() {}\n')
  const f = (await parseSource('tests/x.spec.js', SPEC))!
  const freed = vi.spyOn(f.root.tree.constructor.prototype as { delete(): void }, 'delete')
  const config = parseConfig('{}')
  await lintProject(dir, config)
  expect(freed).toHaveBeenCalledTimes(2)
  const cache = new Map<string, ParsedFile | null>()
  await lintProject(dir, config, { cache })
  expect(freed).toHaveBeenCalledTimes(2)
  await lintProject(dir, config, { cache, sources: new Map([['tests/a.spec.js', SPEC]]) })
  expect(freed).toHaveBeenCalledTimes(3)
  expect(cache.get('tests/a.spec.js')!.root.text).toBe(SPEC)
  freed.mockRestore()
})
