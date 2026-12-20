import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

/**
 * `bbyu mcp`: a Model Context Protocol server over stdio (newline-delimited
 * JSON-RPC 2.0). Each tool runs one bbyu command in-process and returns its
 * output as text, so the agent that hosts the server does any inference and
 * bbyu needs no model key.
 */

/** Runs a bbyu command line; returns the exit code and what it printed. */
export type Run = (argv: string[]) => Promise<{ code: number; out: string; err: string }>

interface Tool {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false }
  argv: (a: Record<string, unknown>) => string[]
}

const str = (description: string) => ({ type: 'string', description })
const schema = (properties: Record<string, unknown>, required: string[] = []): Tool['inputSchema'] => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false })
const opt = (flag: string, v: unknown) => (typeof v === 'string' && v ? [flag, v] : typeof v === 'number' ? [flag, String(v)] : [])

export const TOOLS: Tool[] = [
  {
    name: 'bbyu_prime',
    description: 'Start-of-task brief: what each suite costs, the budgets, the active test rules, top findings, and the tests that already reach the files you name.',
    inputSchema: schema({ files: { type: 'array', items: { type: 'string' }, description: 'Files you are about to change, relative to the repo root.' } }),
    argv: (a) => ['prime', ...(Array.isArray(a.files) && a.files.length ? ['--files', ...a.files.filter((f): f is string => typeof f === 'string')] : [])],
  },
  { name: 'bbyu_status', description: 'One-line summary: suites, tests, runs and open findings.', inputSchema: schema({}), argv: () => ['status'] },
  {
    name: 'bbyu_findings',
    description: 'Scan the test files and list findings. new=true lists only those above the baseline.',
    inputSchema: schema({ new: { type: 'boolean', description: 'Only findings that are new since the baseline.' } }),
    argv: (a) => ['findings', ...(a.new === true ? ['--new'] : [])],
  },
  {
    name: 'bbyu_explain',
    description: 'Explain a finding id (bbyu-xxxxx) or a rule id: what it catches, why, and the fix in this stack.',
    inputSchema: schema({ target: str('A finding id or a rule id.') }, ['target']),
    argv: (a) => ['explain', String(a.target ?? '')],
  },
  {
    name: 'bbyu_ack',
    description: 'Acknowledge a finding as intentional, with the reason. It stays hidden until it gets worse.',
    inputSchema: schema({ id: str('The finding id.'), reason: str('Why it is intentional.') }, ['id', 'reason']),
    argv: (a) => ['ack', String(a.id ?? ''), String(a.reason ?? '')],
  },
  {
    name: 'bbyu_ledger',
    description: 'Measured cost of a suite: time concentration, slowest tests and files, layers, sizes and generated-test groups.',
    inputSchema: schema({ suite: str('The suite; every suite when left out.'), top: { type: 'integer', minimum: 1, description: 'How many slowest tests and files to list.' } }),
    argv: (a) => ['ledger', ...opt('--suite', a.suite), ...opt('--top', a.top)],
  },
  {
    name: 'bbyu_diff',
    description: 'Verdict on the change against a ref (default: the merge base): seconds added, new findings, weakened tests, and what new tests kill.',
    inputSchema: schema({ ref: str('The git ref to compare against.') }),
    argv: (a) => ['diff', ...(typeof a.ref === 'string' && a.ref ? [a.ref] : [])],
  },
  {
    name: 'bbyu_ab_last',
    description: 'The last finished A/B experiment: speed-up with its confidence interval, the quality axes and the verdict.',
    inputSchema: schema({ suite: str('Only experiments on this suite.') }),
    argv: (a) => ['ab', '--last', ...opt('--suite', a.suite)],
  },
]

/** Protocol versions this server speaks; it answers in the client's when it is one of these. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const INSTRUCTIONS =
  'bbyu measures and guards this repo\'s test suite. Call bbyu_prime with the files you will change at the start of a task. Never weaken or delete a test to get green; bbyu_diff shows weakened tests. Before finishing, `bbyu check --new` must pass.'

interface Request {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/** Answer one JSON-RPC message; null for a notification. */
export async function handle(msg: Request, run: Run, version: string): Promise<object | null> {
  const id = msg.id
  if (id === undefined || id === null) return null
  const ok = (result: object) => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bbyu', version },
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === msg.params?.name)
      if (!tool) return fail(-32602, `unknown tool: ${String(msg.params?.name)}`)
      const args = (msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}) as Record<string, unknown>
      const missing = (tool.inputSchema.required ?? []).filter((k) => typeof args[k] !== 'string' || !args[k])
      if (missing.length) return ok({ content: [{ type: 'text', text: `missing argument: ${missing.join(', ')}` }], isError: true })
      try {
        const r = await run(tool.argv(args))
        const text = (r.out + (r.err ? (r.out ? '\n' : '') + r.err : '')).trim() || '(no output)'
        return ok({ content: [{ type: 'text', text }], isError: r.code !== 0 })
      } catch (e) {
        return ok({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true })
      }
    }
    default:
      return fail(-32601, `method not found: ${String(msg.method)}`)
  }
}

/** Serve until `input` ends. Messages are handled one at a time, in order. */
export async function serve(input: Readable, output: Writable, run: Run, version: string): Promise<void> {
  const send = (o: object) => output.write(JSON.stringify(o) + '\n')
  for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
    const text = raw.trim()
    if (!text) continue
    let msg: Request
    try {
      msg = JSON.parse(text) as Request
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      continue
    }
    const reply = await handle(msg, run, version)
    if (reply) send(reply)
  }
}
