import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tempDir } from './helpers/tmp.js'
import { parseConfig } from '../src/core/config.js'
import { redact, redactionContext, Tokens, type RedactContext } from '../src/report/redact.js'

const none: RedactContext = { secrets: [], allow: new Set() }

describe('redaction', () => {
  it('turns paths into numbered tokens that keep the extension, the same path the same token', () => {
    const t = new Tokens()
    expect(redact('read /home/ana/shop/test/cart_test.exs and test/cart_test.exs then /home/ana/shop/test/cart_test.exs', none, t)).toBe('read <file-1>.exs and <file-2>.exs then <file-1>.exs')
    expect(redact('C:\\work\\shop\\spec.ts and ~/notes/todo.md and dir/sub/', none)).toBe('<file-1>.ts and <file-2>.md and <path-3>')
    // A bare file name is a path too.
    expect(redact('the report checkout_flow.spec.ts timed out', none)).toBe('the report <file-1>.ts timed out')
  })

  it('replaces URLs and e-mail addresses, and keeps bbyu’s own frames and words', () => {
    expect(redact('see https://git.acme.io/shop/x?y=1 or git@github.com:acme/shop.git, mail ana@acme.io', none)).toBe('see <url> or <url>, mail <email>')
    const frames = 'command run; runSuite@src/runners/run.ts:512 < main@src/cli/main.ts:40'
    expect(redact(frames, none)).toBe(frames)
    // A path that only looks like bbyu's is not kept.
    expect(redact('fn@src/nowhere/secret.ts:3', none)).toBe('<file-1>.ts:3')
    expect(redact('A/B verdict, tree-sitter-elixir 1a2b3c4d5e, v26.1.0, 0.1.0', { secrets: [], allow: new Set(['A/B']) })).toBe('A/B verdict, tree-sitter-elixir 1a2b3c4d5e, v26.1.0, 0.1.0')
  })

  it('removes a word-like secret as a word, and never one the report itself uses', () => {
    const ctx: RedactContext = { secrets: ['shopcart', 'test', 'ana'], allow: new Set(['test']) }
    expect(redact('shopcart failed in shopcarts; banana by ana; a test', ctx)).toBe('<redacted> failed in shopcarts; banana by <redacted>; a test')
  })

  it('reads the project’s and the machine’s names without starting a process', () => {
    const root = tempDir('bbyu-redact-')
    const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })
    g('init', '-q', '-b', 'canary-branch-zq')
    g('remote', 'add', 'origin', 'git@github.com:canaryownerzq/canaryrepozq.git')
    g('config', 'user.name', 'Canary Personzq')
    g('config', 'user.email', 'canary@personzq.example')
    mkdirSync(path.join(root, '.git', 'refs', 'heads', 'feature'), { recursive: true })
    writeFileSync(path.join(root, '.git', 'refs', 'heads', 'feature', 'canarytopiczq'), '0'.repeat(40) + '\n')
    const config = parseConfig('suites:\n  canarysuitezq:\n    runner: command\n    run: "node canaryscriptzq.mjs"\nprofiles:\n  canaryprofilezq: { cpus: 2 }\n')
    const ctx = redactionContext(root, null, config, ['test'], { CANARY_TOKEN: 'canary-env-value-zq', SHORT: 'on', NUM: '12345678' })
    for (const s of ['canary-branch-zq', 'canaryownerzq', 'canaryrepozq', 'canaryownerzq/canaryrepozq', 'Personzq', 'canary@personzq.example', 'canarytopiczq', 'canarysuitezq', 'node canaryscriptzq.mjs', 'canaryprofilezq', 'canary-env-value-zq', root, os.homedir(), path.basename(root)])
      expect(ctx.secrets).toContain(s)
    // bbyu's enumerations, short environment values and numbers are not secrets.
    expect(ctx.secrets).not.toContain('command')
    expect(ctx.secrets).not.toContain('on')
    expect(ctx.secrets).not.toContain('12345678')
    // Longest first, so a path goes before the directory name inside it.
    const lengths = ctx.secrets.map((s) => s.length)
    expect(lengths).toEqual([...lengths].sort((a, b) => b - a))
  })

  it('follows a worktree to its branch and the main repository’s remote', () => {
    const main = tempDir('bbyu-redact-main-')
    const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'ignore' })
    g(main, 'init', '-q', '-b', 'main')
    g(main, 'remote', 'add', 'origin', 'git@github.com:canaryownerzq/canaryrepozq.git')
    g(main, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'x')
    const wt = path.join(tempDir('bbyu-redact-wt-'), 'tree')
    g(main, 'worktree', 'add', '-q', '-b', 'canary-worktree-branch-zq', wt)
    const ctx = redactionContext(wt, null, parseConfig(''), [], {})
    for (const s of ['canary-worktree-branch-zq', 'canaryownerzq', 'canaryrepozq']) expect(ctx.secrets).toContain(s)
    // A root with no git at all still gives the machine's names.
    expect(redactionContext(tempDir('bbyu-redact-nogit-'), null, parseConfig(''), [], {}).secrets).toContain(os.homedir())
  })
})
