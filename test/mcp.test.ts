import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { main } from '../src/cli/main.js'
import { handle, PROTOCOL_VERSIONS, TOOLS, type Run } from '../src/mcp/server.js'
import { tempRepo } from './helpers/tmp.js'

/** Start `bbyu mcp` on a pair of streams; send lines, read the replies. */
function server(root: string) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const done = main(['mcp'], { cwd: root, io: { out: () => {}, err: () => {} }, stdin: async () => '', streams: { stdin, stdout } })
  let buffer = ''
  const waiting: ((line: string) => void)[] = []
  const lines: string[] = []
  stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      const w = waiting.shift()
      if (w) w(line)
      else lines.push(line)
    }
  })
  const next = () => new Promise<string>((resolve) => (lines.length ? resolve(lines.shift()!) : waiting.push(resolve)))
  return {
    async call(msg: object): Promise<Record<string, unknown>> {
      stdin.write(JSON.stringify(msg) + '\n')
      return JSON.parse(await next()) as Record<string, unknown>
    },
    async raw(line: string): Promise<Record<string, unknown>> {
      stdin.write(line + '\n')
      return JSON.parse(await next()) as Record<string, unknown>
    },
    notify(msg: object) {
      stdin.write(JSON.stringify(msg) + '\n')
    },
    async close(): Promise<number> {
      stdin.end()
      return done
    },
  }
}

function project(): string {
  const root = tempRepo()
  mkdirSync(path.join(root, 'test'), { recursive: true })
  writeFileSync(path.join(root, 'bbyu.config.yaml'), 'suites:\n  unit:\n    runner: exunit\n    tests: ["test/**/*_test.exs"]\n')
  return root
}

describe('bbyu mcp', () => {
  it('initializes, lists its tools and answers bbyu_status over stdio', async () => {
    const s = server(project())
    const init = await s.call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    expect(init).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'bbyu' } } })
    s.notify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const list = (await s.call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as { result: { tools: { name: string; inputSchema: object }[] } }
    expect(list.result.tools.map((t) => t.name)).toEqual(['bbyu_prime', 'bbyu_triage', 'bbyu_status', 'bbyu_findings', 'bbyu_explain', 'bbyu_ack', 'bbyu_gaps', 'bbyu_report_draft', 'bbyu_gap_add', 'bbyu_ledger', 'bbyu_flakes', 'bbyu_flake_hunt', 'bbyu_flake_repro', 'bbyu_flake_verify', 'bbyu_flake_nominate', 'bbyu_diff', 'bbyu_ab_last', 'bbyu_advise', 'bbyu_claims_pending', 'bbyu_claims_set', 'bbyu_claims_pairs', 'bbyu_claims_judge', 'bbyu_weak_oracle'])
    expect(list.result.tools.every((t) => (t.inputSchema as { type: string }).type === 'object')).toBe(true)
    const status = await s.call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bbyu_status', arguments: {} } })
    expect(status).toEqual({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'bbyu: 1 suite · 0 tests · 0 runs · 0 open findings · 0 open gaps' }], isError: false } })
    const last = await s.call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bbyu_ab_last', arguments: {} } })
    expect(last).toMatchObject({ result: { content: [{ type: 'text', text: 'no finished experiment yet; run bbyu ab' }], isError: false } })
    expect(await s.close()).toBe(0)
  })

  it('reports errors the JSON-RPC way: bad JSON, an unknown method, an unknown tool, a missing argument, a failing command', async () => {
    const s = server(project())
    s.notify({})
    expect(await s.raw('{not json')).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    expect(await s.call({ jsonrpc: '2.0', id: 1, method: 'nope' })).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found: nope' } })
    expect(await s.call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bbyu_nope' } })).toEqual({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'unknown tool: bbyu_nope' } })
    expect(await s.call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bbyu_ack', arguments: { id: 'bbyu-00000' } } })).toEqual({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'missing argument: reason' }], isError: true } })
    const ack = (await s.call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bbyu_ack', arguments: { id: 'bbyu-00000', reason: 'r' } } })) as { result: { isError: boolean; content: { text: string }[] } }
    expect(ack.result.isError).toBe(true)
    expect(ack.result.content[0]!.text).toContain('bbyu-00000')
    expect(await s.call({ jsonrpc: '2.0', id: 5, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 5, result: {} })
    expect(await s.close()).toBe(0)
  })

  it('maps each tool to its command line', async () => {
    const seen: string[][] = []
    const run: Run = async (argv) => (seen.push(argv), { code: 0, out: 'ok\n', err: '' })
    const call = (name: string, args: object) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, run, '0.0.0')
    await call('bbyu_prime', { files: ['lib/a.ex', 'lib/b.ex'] })
    await call('bbyu_prime', {})
    await call('bbyu_triage', {})
    await call('bbyu_findings', { new: true })
    await call('bbyu_explain', { target: 'sleep' })
    await call('bbyu_ack', { id: 'bbyu-12345', reason: 'on purpose' })
    await call('bbyu_ack', { id: 'bbyu-12345', reason: 'not a sleep', false_positive: true })
    await call('bbyu_gaps', {})
    await call('bbyu_gaps', { all: true })
    await call('bbyu_report_draft', {})
    await call('bbyu_report_draft', { fingerprint: 'rule-false-positive:sleep:elixir', snippet: 'bbyu-12345' })
    await call('bbyu_gap_add', { kind: 'rule-miss', rule: 'sleep', lang: 'elixir', text: 'missed Process.sleep in a helper' })
    await call('bbyu_ledger', { suite: 'unit', top: 3 })
    await call('bbyu_flakes', { suite: 'unit' })
    await call('bbyu_flake_hunt', { suite: 'unit', tests: ['test/a_test.exs', 'test/b_test.exs:test works'], budget: 60 })
    await call('bbyu_flake_hunt', { changed: true })
    await call('bbyu_flake_repro', { id: 'bbyu-12345', reps: 4 })
    await call('bbyu_flake_verify', { id: 'bbyu-12345' })
    await call('bbyu_flake_nominate', { id: 'bbyu-12345', class: 'time', model: 'm', critique: 'fails near midnight' })
    await call('bbyu_diff', { ref: 'main' })
    await call('bbyu_ab_last', { suite: 'unit' })
    await call('bbyu_advise', { suite: 'unit', top: 3 })
    await call('bbyu_claims_pending', { suite: 'unit', limit: 5 })
    await call('bbyu_claims_set', { claims: [{ test: 't', given: 'g' }] })
    await call('bbyu_claims_pairs', { cross_layer: true })
    await call('bbyu_claims_judge', { suite: 'unit', answers: [{ input_hash: 'h', same: 'no' }] })
    await call('bbyu_weak_oracle', { proposal: { test: 't' } })
    const missing = (await call('bbyu_claims_set', {})) as { result: { isError: boolean; content: { text: string }[] } }
    expect(missing.result).toMatchObject({ isError: true, content: [{ text: 'missing argument: claims' }] })
    expect(seen).toEqual([
      ['harness', 'prime', '--files', 'lib/a.ex', 'lib/b.ex'],
      ['harness', 'prime'],
      ['triage', '--json'],
      ['finding', 'list', '--new'],
      ['finding', 'explain', 'sleep'],
      ['finding', 'ack', 'bbyu-12345', 'on purpose'],
      ['finding', 'ack', '--false-positive', 'bbyu-12345', 'not a sleep'],
      ['gap', 'list', '--json'],
      ['gap', 'list', '--json', '--all'],
      ['gap', 'report', '--print', '--json', '--all'],
      ['gap', 'report', '--print', '--json', '--include-snippet', 'bbyu-12345', 'rule-false-positive:sleep:elixir'],
      ['gap', 'add', 'rule-miss', '--rule', 'sleep', '--lang', 'elixir', 'missed Process.sleep in a helper'],
      ['suite', 'ledger', '--suite', 'unit', '--top', '3'],
      ['flake', 'list', '--load', '--suite', 'unit'],
      ['flake', 'hunt', '--suite', 'unit', '--tests', 'test/a_test.exs', 'test/b_test.exs:test works', '--budget', '60'],
      ['flake', 'hunt', '--changed'],
      ['flake', 'repro', 'bbyu-12345', '--reps', '4'],
      ['flake', 'verify', 'bbyu-12345'],
      ['flake', 'nominate', 'bbyu-12345', '--class', 'time', '--model', 'm', '--critique', 'fails near midnight'],
      ['change', 'diff', 'main'],
      ['ab', '--last', '--suite', 'unit'],
      ['suite', 'advise', '--suite', 'unit', '--top', '3'],
      ['quality', 'claims', 'pending', '--json', '--suite', 'unit', '--limit', '5'],
      ['quality', 'claims', 'set', '--data', '[{"test":"t","given":"g"}]'],
      ['quality', 'claims', 'pairs', '--json', '--cross-layer'],
      ['quality', 'claims', 'judge', '--suite', 'unit', '--data', '[{"input_hash":"h","same":"no"}]'],
      ['quality', 'claims', 'weak-oracle', '--data', '{"test":"t"}'],
    ])
    expect(TOOLS).toHaveLength(23)
    // No tool can send: every one that reaches report only drafts, and none passes --open or --send.
    for (const t of TOOLS) {
      const argv = t.argv({ fingerprint: 'x', snippet: 'y', id: 'x', reason: 'r', kind: 'other', text: 't', ref: 'main', suite: 's' })
      expect(argv).not.toContain('--send')
      expect(argv).not.toContain('--open')
      if (argv[1] === 'report') expect(argv).toContain('--print')
    }
    const init = (await handle({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, run, '0.0.0')) as { result: { protocolVersion: string } }
    expect(init.result.protocolVersion).toBe(PROTOCOL_VERSIONS[0])
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, run, '0.0.0')).toBeNull()
    const broken: Run = async () => {
      throw new Error('store is locked')
    }
    expect(await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bbyu_status' } }, broken, '0.0.0')).toEqual({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'store is locked' }], isError: true } })
  })
})
