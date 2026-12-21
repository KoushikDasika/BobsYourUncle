import type { Node } from '../lang/treesitter.js'
import { asserts, callsIn, copiedConstants, copiedMessage, fileCalls, keyword, layerViolations, literalCount, matching, mentions, num, report, strings, taintedNames } from './common.js'
import { calls, descendants, hooks, stringValue, testCases, type Call } from './syntax.js'
import type { Report, RuleContext, RuleImpl } from './types.js'

/** ExUnit rules. Files are Elixir test modules and their support files. */

const set = (...xs: string[]) => new Set(xs)
const isTestModule = (path: string) => path.endsWith('_test.exs')

function rule(id: string, check: (ctx: RuleContext) => Report[], valid: RuleImpl['valid'], invalid: RuleImpl['invalid']): RuleImpl {
  return { rule: id, lang: 'elixir', check, valid, invalid }
}

const caseTemplate = (name: string) => name === 'ExUnit.Case' || /(^|\.)\w*Case$/.test(name)

const serialOnly = rule(
  'serial-only',
  ({ file }) => {
    if (!isTestModule(file.path)) return []
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      if (c.callee === 'use' && c.args[0] && caseTemplate(c.args[0].text) && keyword(c.args, 'async') !== 'true') {
        out.push(report(c.node, `\`use ${c.args[0].text}\` without \`async: true\` runs this module alone, after the async ones.`, 'Add `async: true` and give each test its own data through an `Ecto.Adapters.SQL.Sandbox` checkout in `setup`.'))
      }
      const sandbox = c.receiver === 'Sandbox' || c.receiver.endsWith('.Sandbox')
      if (sandbox && ((c.name === 'mode' && /\{\s*:shared/.test(c.args[1]?.text ?? '')) || (c.name === 'start_owner!' && keyword(c.args, 'shared') === 'true'))) {
        out.push(report(c.node, 'A shared sandbox gives every test in the module one connection, so they cannot run beside other modules.', 'Use `async: true` with a sandbox checkout per test, and allow the processes the test starts.'))
      }
    }
    return out
  },
  [
    { code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  test "adds an item" do\n    assert Cart.add([], :apple) == [:apple]\n  end\nend\n' },
    { code: 'defmodule MyApp.OrdersTest do\n  use MyApp.DataCase, async: true\n\n  test "totals" do\n    assert Orders.total([]) == 0\n  end\nend\n' },
  ],
  [
    { code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case\n\n  test "adds an item" do\n    assert Cart.add([], :apple) == [:apple]\n  end\nend\n', errors: [{ line: 2, message: '`use ExUnit.Case` without `async: true` runs this module alone, after the async ones.' }] },
    {
      code: 'defmodule MyApp.OrdersTest do\n  use MyApp.DataCase, async: true\n\n  setup do\n    Ecto.Adapters.SQL.Sandbox.mode(MyApp.Repo, {:shared, self()})\n  end\nend\n',
      errors: [{ line: 5, message: 'A shared sandbox gives every test in the module one connection, so they cannot run beside other modules.' }],
    },
  ],
)

const GLOBAL: [Set<string>, string][] = [
  [set('Application.put_env', 'Application.put_all_env', 'Application.delete_env'), 'Application env is shared by every test on the node.'],
  [set('System.put_env', 'System.delete_env'), 'System env is shared by every test on the node.'],
  [set(':persistent_term.put', ':persistent_term.erase'), '`:persistent_term` is shared by every test on the node.'],
  [set('Process.register'), 'A registered name is shared by every test on the node.'],
  [set('set_mox_global', 'Mox.set_mox_global'), 'Global Mox mode shares the mock with every process.'],
]
const GLOBAL_FIX = 'Pass the value in as an argument, or put the dependency behind a behaviour and use a Mox mock in private mode.'

const globalState = rule(
  'global-state',
  ({ file }) => {
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      const hit = GLOBAL.find(([names]) => names.has(c.callee))
      if (hit) out.push(report(c.node, hit[1], GLOBAL_FIX))
      else if (c.callee === ':ets.new' && /:named_table\b/.test(c.args[1]?.text ?? '')) out.push(report(c.node, 'A named ETS table is shared by every test on the node.', 'Pass the table reference in, or put the store behind a behaviour and use a Mox mock in private mode.'))
      else if (c.callee === 'setup' && c.args[0]?.text === ':set_mox_global') out.push(report(c.node, GLOBAL[4][1], GLOBAL_FIX))
    }
    return out
  },
  [
    { code: 'defmodule MyApp.TrackerTest do\n  use ExUnit.Case, async: true\n\n  test "drafts a ticket" do\n    assert {:ok, %{title: "Fix"}} = Drafter.draft("Fix", tracker: FakeTracker)\n  end\nend\n' },
    { code: 'defmodule MyApp.ConfigTest do\n  use ExUnit.Case, async: true\n\n  test "reads the default" do\n    assert Application.get_env(:my_app, :limit, 10) == 10\n  end\nend\n' },
  ],
  [
    {
      code: 'defmodule MyApp.TrackerTest do\n  use ExUnit.Case, async: true\n\n  setup do\n    Application.put_env(:my_app, :tracker, FakeTracker)\n  end\nend\n',
      errors: [{ line: 5, message: 'Application env is shared by every test on the node.' }],
    },
    { code: 'defmodule MyApp.CacheTest do\n  use ExUnit.Case, async: true\n\n  test "caches" do\n    :ets.new(:cache, [:named_table, :public])\n    assert Cache.get(:a) == nil\n  end\nend\n', errors: [{ line: 5, message: 'A named ETS table is shared by every test on the node.' }] },
  ],
)

const sleep = rule(
  'sleep',
  ({ file }) =>
    matching(file, set('Process.sleep', ':timer.sleep')).map((c) =>
      report(c.node, `\`${c.callee}\` waits a fixed time instead of for the event.`, 'Wait for the message itself with `assert_receive`, or start the process with `start_supervised!` and wait on what it sends.'),
    ),
  [{ code: 'defmodule MyApp.WorkerTest do\n  use ExUnit.Case, async: true\n\n  test "reports when done" do\n    Worker.run(self())\n    assert_receive {:done, 3}\n  end\nend\n' }],
  [{ code: 'defmodule MyApp.WorkerTest do\n  use ExUnit.Case, async: true\n\n  test "reports when done" do\n    Worker.run(self())\n    Process.sleep(100)\n    assert Worker.status() == :done\n  end\nend\n', errors: [{ line: 6, message: '`Process.sleep` waits a fixed time instead of for the event.' }] }],
)

const CLOCK = set(
  'DateTime.utc_now',
  'DateTime.now',
  'DateTime.now!',
  'NaiveDateTime.utc_now',
  'NaiveDateTime.local_now',
  'Date.utc_today',
  'Time.utc_now',
  'System.os_time',
  'System.system_time',
  ':os.system_time',
  ':os.timestamp',
  ':erlang.system_time',
  ':calendar.local_time',
  ':calendar.universal_time',
)

const wallClock = rule(
  'wall-clock',
  ({ file }) => matching(file, CLOCK).map((c) => report(c.node, `\`${c.callee}\` reads the real clock, so the result depends on when the test runs.`, 'Inject the clock and pass the time in, so the test fixes it: `Billing.due(now: ~U[2026-01-01 00:00:00Z])`.')),
  [{ code: 'defmodule MyApp.BillingTest do\n  use ExUnit.Case, async: true\n\n  test "is due after thirty days" do\n    assert Billing.due?(~D[2026-01-01], today: ~D[2026-02-01])\n  end\nend\n' }],
  [
    {
      code: 'defmodule MyApp.BillingTest do\n  use ExUnit.Case, async: true\n\n  test "is due after thirty days" do\n    assert Billing.due?(~D[2026-01-01], today: Date.utc_today())\n  end\nend\n',
      errors: [{ line: 5, message: '`Date.utc_today` reads the real clock, so the result depends on when the test runs.' }],
    },
  ],
)

const RANDOM = set(':rand.uniform', ':rand.uniform_real', ':rand.normal', ':rand.bytes', 'Enum.random', 'Enum.shuffle', 'Enum.take_random')

const unseededRandom = rule(
  'unseeded-random',
  ({ file }) => {
    if (fileCalls(file).some((c) => c.callee === ':rand.seed')) return []
    return matching(file, RANDOM).map((c) => report(c.node, `\`${c.callee}\` without a seed gives a different value on each run, so a failure cannot be replayed.`, 'Seed it with `:rand.seed(:exsss, 42)` in `setup`, or write the value as data.'))
  },
  [
    { code: 'defmodule MyApp.DeckTest do\n  use ExUnit.Case, async: true\n\n  setup do\n    :rand.seed(:exsss, 42)\n    :ok\n  end\n\n  test "deals five" do\n    assert length(Deck.deal(Enum.shuffle(Deck.new()), 5)) == 5\n  end\nend\n' },
  ],
  [{ code: 'defmodule MyApp.DeckTest do\n  use ExUnit.Case, async: true\n\n  test "deals five" do\n    assert length(Deck.deal(Enum.shuffle(Deck.new()), 5)) == 5\n  end\nend\n', errors: [{ line: 5, message: '`Enum.shuffle` without a seed gives a different value on each run, so a failure cannot be replayed.' }] }],
)

const FILE_WRITES = new Set(['write', 'write!', 'mkdir', 'mkdir!', 'mkdir_p', 'mkdir_p!', 'rm', 'rm!', 'rm_rf', 'rm_rf!', 'cp', 'cp!', 'cp_r', 'cp_r!', 'rename', 'rename!', 'touch', 'touch!', 'ln_s', 'ln_s!', 'copy', 'copy!'])

const fsOutsideTmp = rule(
  'fs-outside-tmp',
  ({ file, options }) => {
    const tmp = taintedNames(file, strings(options, 'tmp', ['tmp_dir']))
    return fileCalls(file)
      .filter((c) => c.receiver === 'File' && FILE_WRITES.has(c.name))
      .filter((c) => {
        const target = c.name.startsWith('cp') || c.name.startsWith('rename') || c.name.startsWith('ln') || c.name.startsWith('copy') ? c.args[1] : c.args[0]
        return target && ![...tmp].some((t) => mentions(target.text, t))
      })
      .map((c) => report(c.node, `\`${c.callee}\` writes outside the test's \`tmp_dir\`, so the file outlives the test.`, 'Tag the test `@tag :tmp_dir` and write under the `tmp_dir` path the context holds; ExUnit gives each test its own.'))
  },
  [
    {
      code: 'defmodule MyApp.ExportTest do\n  use ExUnit.Case, async: true\n\n  @tag :tmp_dir\n  test "writes the report", %{tmp_dir: dir} do\n    path = Path.join(dir, "report.csv")\n    File.write!(path, "a,b")\n    assert Export.read(path) == [["a", "b"]]\n  end\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.ExportTest do\n  use ExUnit.Case, async: true\n\n  test "writes the report" do\n    File.write!("tmp/report.csv", "a,b")\n    assert Export.read("tmp/report.csv") == [["a", "b"]]\n  end\nend\n',
      errors: [{ line: 5, message: "`File.write!` writes outside the test's `tmp_dir`, so the file outlives the test." }],
    },
  ],
)

const HTTP_MODULES = new Set(['Req', 'HTTPoison', 'Finch', 'Tesla', ':httpc', ':hackney', 'Mint.HTTP', ':gen_tcp'])
const HTTP_CALLS = new Set(['get', 'get!', 'post', 'post!', 'put', 'put!', 'patch', 'patch!', 'delete', 'delete!', 'head', 'head!', 'request', 'request!', 'run', 'run!', 'stream', 'connect'])

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/** The remote host a call's literal URL or host argument names; null when local, dynamic or absent. */
function literalRemoteHost(c: Call): string | null {
  const url = stringValue(c.args[0]) ?? (() => {
    const v = keyword(c.args, 'url')
    return v && /^"[^"]*"$/.test(v) ? v.slice(1, -1) : null
  })()
  if (url === null) return null
  const host = c.receiver === ':gen_tcp' ? url : /^(?:https?|wss?):\/\/([^/:?#]+)/.exec(url)?.[1]
  if (!host || host.includes('#{') || LOCAL_HOSTS.has(host)) return null
  return host
}

const network = rule(
  'network',
  ({ file }) =>
    fileCalls(file)
      .filter((c) => HTTP_MODULES.has(c.receiver) && HTTP_CALLS.has(c.name))
      .filter((c) => !(c.receiver === 'Req' && keyword(c.args, 'plug') !== null))
      .flatMap((c) => {
        const host = literalRemoteHost(c)
        return host ? [report(c.node, `\`${c.callee}\` calls ${host} over the network from the test.`, 'Put the client behind a behaviour and fake it with Mox, so the test gives the answer itself.')] : []
      }),
  [
    { code: 'defmodule MyApp.WeatherTest do\n  use ExUnit.Case, async: true\n\n  import Mox\n\n  test "reads the forecast" do\n    expect(MyApp.HTTPMock, :get, fn _url -> {:ok, %{status: 200, body: "sun"}} end)\n    assert Weather.today(http: MyApp.HTTPMock) == "sun"\n  end\nend\n' },
  ],
  [
    {
      code: 'defmodule MyApp.WeatherTest do\n  use ExUnit.Case, async: true\n\n  test "reads the forecast" do\n    {:ok, resp} = Req.get("https://api.example.com/today")\n    assert resp.status == 200\n  end\nend\n',
      errors: [{ line: 5, message: '`Req.get` calls api.example.com over the network from the test.' }],
    },
  ],
)

const subprocess = rule(
  'subprocess',
  ({ file }) =>
    matching(file, set('System.cmd', 'System.shell', 'Port.open', ':os.cmd', 'MuonTrap.cmd')).map((c) =>
      report(c.node, `\`${c.callee}\` starts an OS process, which costs far more than the logic under test.`, 'Put the command behind a behaviour and fake it with Mox; run the real command in one slower test.'),
    ),
  [
    {
      code: 'defmodule MyApp.GitTest do\n  use ExUnit.Case, async: true\n\n  import Mox\n\n  test "reads the branch" do\n    expect(MyApp.ShellMock, :cmd, fn "git", _args -> {"main\\n", 0} end)\n    assert Git.branch(shell: MyApp.ShellMock) == "main"\n  end\nend\n',
    },
  ],
  [{ code: 'defmodule MyApp.GitTest do\n  use ExUnit.Case, async: true\n\n  test "reads the branch" do\n    {out, 0} = System.cmd("git", ["branch", "--show-current"])\n    assert out != ""\n  end\nend\n', errors: [{ line: 5, message: '`System.cmd` starts an OS process, which costs far more than the logic under test.' }] }],
)

function buildsState(c: Call): boolean {
  if (/^insert(!|_list|_pair)?$/.test(c.callee)) return true
  if (/(^|\.)(Repo)$/.test(c.receiver) && /^(insert|update|delete)/.test(c.name)) return true
  if (/(^|\.)Factory$/.test(c.receiver) && c.name.startsWith('insert')) return true
  if (/(^|\.)Sandbox$/.test(c.receiver) && (c.name === 'mode' || c.name === 'checkout')) return true
  if (['GenServer', 'Agent', 'Task', 'Supervisor'].includes(c.receiver) && c.name.startsWith('start')) return true
  if (c.callee === ':ets.new' || c.callee === 'Application.put_env' || c.callee === 'Code.require_file' || c.callee === 'Mix.Task.run') return true
  return c.receiver === 'File' && FILE_WRITES.has(c.name)
}

const sharedSetup = rule(
  'shared-setup',
  ({ file }) => {
    const out: Report[] = []
    for (const h of hooks(file, ['setup_all'])) {
      const c = callsIn(file, h.body).find(buildsState)
      if (c) out.push(report(h.node, `\`setup_all\` builds shared state (\`${c.callee}\`) that every test in the module can change.`, "Build each test's data in `setup` with ExMachina `insert`, inside its own sandbox checkout; keep `setup_all` for immutable data."))
    }
    return out
  },
  [
    {
      code: 'defmodule MyApp.RatesTest do\n  use ExUnit.Case, async: true\n\n  setup_all do\n    %{rates: Rates.table(:standard)}\n  end\n\n  test "looks up a rate", %{rates: rates} do\n    assert Rates.lookup(rates, :uk) == 20\n  end\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.OrdersTest do\n  use MyApp.DataCase, async: true\n\n  setup_all do\n    user = insert(:user)\n    %{user: user}\n  end\n\n  test "lists orders", %{user: user} do\n    assert Orders.for_user(user) == []\n  end\nend\n',
      errors: [{ line: 4, message: '`setup_all` builds shared state (`insert`) that every test in the module can change.' }],
    },
  ],
)

const isAssertCall = (c: Call) => /^(assert|refute)/.test(c.name) && (c.receiver === '' || c.receiver === 'ExUnit.Assertions') || ['flunk', 'catch_error', 'catch_throw', 'catch_exit'].includes(c.callee) || ((c.callee === 'expect' || c.callee === 'Mox.expect') && c.args.length >= 3)

/** A match on a pattern that is not a bare variable (`%{status: :done} = run()`) raises when it fails: an assertion. */
function matchAsserts(body: Node): boolean {
  return descendants(body, (n) => n.type === 'binary_operator' && n.childForFieldName('operator')?.text === '=' && n.childForFieldName('left')?.type !== 'identifier').some((n) => n.parent?.type !== 'arguments')
}

const isAssert = isAssertCall

const noAssert = rule(
  'no-assert',
  ({ file, index, options }) =>
    testCases(file)
      .filter((t) => !matchAsserts(t.body) && !asserts(file, t.body, index, isAssert, strings(options, 'assertions')))
      .map((t) => report(t.node, `Test "${t.name}" runs the code but checks nothing.`, 'Check the result with `ExUnit.Assertions`: `assert result == expected`, or a full pattern match.', t.name)),
  [
    { code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  test "adds an item" do\n    assert Cart.add([], :apple) == [:apple]\n  end\nend\n' },
    { code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  test "adds an item" do\n    %{items: [:apple]} = Cart.add(Cart.new(), :apple)\n  end\nend\n' },
    { code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  test "adds an item" do\n    assert_cart(Cart.add([], :apple), [:apple])\n  end\n\n  defp assert_cart(cart, items), do: assert(cart == items)\nend\n' },
  ],
  [{ code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  test "adds an item" do\n    Cart.add([], :apple)\n  end\nend\n', errors: [{ line: 4, message: 'Test "adds an item" runs the code but checks nothing.' }] }],
)

/** `assert {:ok, _} = x`, `assert %{} = x`, `assert match?({:ok, _}, x)`, `assert is_map(x)`, nil checks. */
function weak(c: Call): boolean {
  if (!/^(assert|refute)$/.test(c.callee)) return false
  const arg = c.args[0]
  if (!arg) return false
  const text = arg.text.replace(/\s+/g, ' ')
  const shapeOnly = (p: string) => /^\{:ok, _\w*\}$/.test(p) || p === '%{}' || /^_\w*$/.test(p)
  if (arg.type === 'binary_operator' && arg.childForFieldName('operator')?.text === '=') return shapeOnly(arg.childForFieldName('left')?.text.replace(/\s+/g, ' ') ?? '')
  const m = /^match\?\((.*?), /.exec(text)
  if (m) return shapeOnly(m[1])
  if (c.callee === 'assert') return /^is_\w+\(/.test(text) || /!= nil$/.test(text) || /^not is_nil\(/.test(text)
  return /^is_nil\(/.test(text) || /== nil$/.test(text)
}

const weakAssert = rule(
  'weak-assert',
  ({ file }) =>
    testCases(file).flatMap((t) => {
      const as = callsIn(file, t.body).filter(isAssert)
      return as.length && as.every(weak) ? [report(t.node, `Every assertion in "${t.name}" checks only a shape (\`${as[0].node.text.split('\n')[0]}\`), so most wrong answers pass.`, 'Match the value itself with `ExUnit.Assertions`: `assert {:ok, %{status: :done}} = result` or `assert result == expected`.', t.name)] : []
    }),
  [{ code: 'defmodule MyApp.JobTest do\n  use ExUnit.Case, async: true\n\n  test "finishes" do\n    assert {:ok, %{status: :done}} = Job.run(:report)\n  end\nend\n' }],
  [{ code: 'defmodule MyApp.JobTest do\n  use ExUnit.Case, async: true\n\n  test "finishes" do\n    assert {:ok, _} = Job.run(:report)\n  end\nend\n', errors: [{ line: 4, message: 'Every assertion in "finishes" checks only a shape (`assert {:ok, _} = Job.run(:report)`), so most wrong answers pass.' }] }],
)

/** Tests a compile-time `for` emits: product of literal generator lengths times the tests inside. */
function forCount(c: Call, file: RuleContext['file']): { count: number; factors: number[]; perRow: number } | null {
  const factors: number[] = []
  for (const g of c.args) {
    if (g.type !== 'binary_operator' || g.childForFieldName('operator')?.text !== '<-') continue
    const n = literalCount(g.childForFieldName('right'))
    if (n === null) return null
    factors.push(n)
  }
  const body = c.node.namedChildren.find((x) => x?.type === 'do_block')
  if (!factors.length || !body) return null
  let inner = 0
  for (const x of calls(body, 'elixir')) {
    if (x.callee === 'test' && !insideNestedFor(x.node, body)) inner++
  }
  const nested = calls(body, 'elixir').filter((x) => x.callee === 'for' && directChild(x.node, body))
  for (const n of nested) inner += forCount(n, file)?.count ?? 0
  return inner ? { count: factors.reduce((a, b) => a * b, 1) * inner, factors, perRow: inner } : null
}

function insideNestedFor(node: Node, body: Node): boolean {
  for (let p = node.parent; p && p.id !== body.id; p = p.parent) if (p.type === 'call' && p.childForFieldName('target')?.text === 'for') return true
  return false
}

function directChild(node: Node, body: Node): boolean {
  return !insideNestedFor(node, body)
}

const generatedCount = rule(
  'generated-count',
  ({ file, options }) => {
    const max = num(options, 'max', 10)
    const out: Report[] = []
    const all = fileCalls(file)
    for (const c of all) {
      if (c.callee !== 'for' || all.some((o) => o !== c && o.callee === 'for' && o.node.startIndex < c.node.startIndex && o.node.endIndex >= c.node.endIndex)) continue
      const r = forCount(c, file)
      if (r && r.count > max) out.push(report(c.node, `This \`for\` emits ${r.count} tests (${[...r.factors, ...(r.perRow > 1 ? [r.perRow] : [])].join(' × ')}).`, 'If the cases share costly setup, build it once in `setup_all` and return immutable data; the ledger shows what each row costs.', undefined, r.count))
    }
    for (const c of all) {
      if (c.callee !== 'use' || !c.args[0] || !caseTemplate(c.args[0].text)) continue
      const p = c.args.flatMap((a) => (a.type === 'keywords' ? (a.namedChildren as Node[]) : [])).find((x) => x?.childForFieldName('key')?.text.replace(/:\s*$/, '') === 'parameterize')
      const n = literalCount(p?.childForFieldName('value'))
      const tests = testCases(file).length
      if (n !== null && n * tests > max) out.push(report(c.node, `\`parameterize:\` runs each of the ${tests} tests ${n} times: ${n * tests} tests.`, 'If the parameter sets share costly setup, build it once in `setup_all` and return immutable data; the ledger shows what each set costs.', undefined, n * tests))
    }
    return out
  },
  [
    {
      code: 'defmodule MyApp.RoundingTest do\n  use ExUnit.Case, async: true\n\n  for {input, expected} <- [{1.4, 1}, {1.5, 2}, {-1.5, -2}] do\n    test "rounds #{input}" do\n      assert Rounding.round(unquote(input)) == unquote(expected)\n    end\n  end\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.ThemeTest do\n  use ExUnit.Case, async: true\n\n  for theme <- [:light, :dark, :contrast], page <- [:home, :settings, :board, :chat] do\n    test "#{theme} #{page} renders" do\n      assert Theme.render(unquote(theme), unquote(page)) != ""\n    end\n  end\nend\n',
      errors: [{ line: 4, message: 'This `for` emits 12 tests (3 × 4).' }],
    },
    {
      code: 'defmodule MyApp.LevelTest do\n  use ExUnit.Case, async: true\n\n  for level <- 1..11 do\n    test "level #{level} loads" do\n      assert Level.load(unquote(level)).number == unquote(level)\n    end\n  end\nend\n',
      errors: [{ line: 4, message: 'This `for` emits 11 tests (11).' }],
    },
  ],
)

const layerImport = rule(
  'layer-import',
  (ctx) => {
    const direct = fileCalls(ctx.file)
      .filter((c) => ['alias', 'import', 'use', 'require'].includes(c.callee) && c.args[0])
      .map((c) => ({ name: c.args[0].text.replace(/\s+/g, ''), node: c.node }))
    const aliased = new Set(direct.map((d) => d.name))
    for (const c of fileCalls(ctx.file)) if (/^[A-Z][\w]*(\.[A-Z]\w*)+$/.test(c.receiver) && !aliased.has(c.receiver)) direct.push({ name: c.receiver, node: c.node })
    return layerViolations(ctx, direct).map((v) =>
      report(v.node, `This ${ctx.file.layer} test reaches \`${v.reached}\`, which the ${ctx.file.layer} layer may not use${v.path.length > 1 ? ` (through ${v.path.slice(0, -1).map((p) => `\`${p}\``).join(', ')})` : ''}.`, `Fake the boundary with Mox behind a behaviour, or move the test to the layer that owns \`${v.reached}\`.`, v.reached),
    )
  },
  [{ code: 'defmodule MyApp.PriceTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.Price\n\n  test "adds tax" do\n    assert Price.with_tax(100) == 120\n  end\nend\n', layer: 'unit', options: { layers: { unit: ['MyApp.Repo'] } } }],
  [
    {
      code: 'defmodule MyApp.PriceTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.Repo\n\n  test "adds tax" do\n    assert Repo.aggregate(Price, :count) == 0\n  end\nend\n',
      layer: 'unit',
      options: { layers: { unit: ['MyApp.Repo'] } },
      errors: [{ line: 4, message: 'This unit test reaches `MyApp.Repo`, which the unit layer may not use.' }],
    },
  ],
)

const CAR_EX = 'defmodule MyApp.Car do\n  @max_speed 240\n\n  defstruct speed: 0\n\n  def top_speed, do: @max_speed\n\n  def accelerate(%__MODULE__{speed: s} = car), do: %{car | speed: min(s + 20, @max_speed)}\nend\n'

const changeDetector = rule(
  'change-detector',
  (ctx) => copiedConstants(ctx).map((c) => report(c.assertion.node, copiedMessage(c), `Assert the behaviour \`${c.constant.name}\` sets with ExUnit.Assertions, such as what happens at and past the limit, or compare with the public function that returns it.`, c.constant.name)),
  [
    {
      code: 'defmodule MyApp.CarTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.Car\n\n  test "stops accelerating at top speed" do\n    car = Car.accelerate(%Car{speed: Car.top_speed()})\n    assert car.speed == Car.top_speed()\n  end\nend\n',
      files: { 'lib/my_app/car.ex': CAR_EX },
    },
  ],
  [
    {
      code: 'defmodule MyApp.CarTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.Car\n\n  test "has a top speed" do\n    assert Car.top_speed() == 240\n  end\nend\n',
      files: { 'lib/my_app/car.ex': CAR_EX },
      errors: [{ line: 7, message: '`240` copies `@max_speed` from `lib/my_app/car.ex`: tuning that constant breaks this test though nothing is wrong.' }],
    },
  ],
)

const SKIP_TAG = /^@(module|describe)?tag\b[\s(\[]*(?::skip\b|[^\n]*\bskip:)/

const skipped = rule(
  'skipped',
  ({ file }) =>
    descendants(file.root, (n) => n.type === 'unary_operator' && SKIP_TAG.test(n.text)).map((n) => {
      const scope = SKIP_TAG.exec(n.text)![1]
      const what = scope === 'module' ? 'every test in the module' : scope === 'describe' ? 'every test in the describe block' : 'the test below it'
      return report(n, `\`${n.text.split('\n')[0]!.trim()}\` leaves ${what} out of every run.`, 'Fix the test or the code and remove the skip. A test that needs a service carries its own tag, which `ExUnit.configure(exclude: ...)` in `test_helper.exs` leaves out locally and CI includes.')
    }),
  [
    { code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  @tag :integration\n  test "totals" do\n    assert MyApp.Cart.total([3, 4]) == 7\n  end\nend\n' },
  ],
  [
    {
      code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n\n  @tag :skip\n  test "totals" do\n    assert MyApp.Cart.total([3, 4]) == 7\n  end\n\n  @tag skip: "flaky on CI"\n  test "empties" do\n    assert MyApp.Cart.total([]) == 0\n  end\nend\n',
      errors: [
        { line: 4, message: '`@tag :skip` leaves the test below it out of every run.' },
        { line: 9, message: '`@tag skip: "flaky on CI"` leaves the test below it out of every run.' },
      ],
    },
    {
      code: 'defmodule MyApp.CartTest do\n  use ExUnit.Case, async: true\n  @moduletag :skip\n\n  test "totals" do\n    assert MyApp.Cart.total([3, 4]) == 7\n  end\nend\n',
      errors: [{ line: 3, message: '`@moduletag :skip` leaves every test in the module out of every run.' }],
    },
  ],
)

export const ELIXIR_RULES: RuleImpl[] = [serialOnly, globalState, sleep, wallClock, unseededRandom, fsOutsideTmp, network, subprocess, sharedSetup, noAssert, weakAssert, generatedCount, layerImport, changeDetector, skipped]

/** For the project index: which Elixir calls assert. */
export const elixirIsAssert = isAssert

/** Elixir module names a file defines. */
export function elixirDefines(file: RuleContext['file']): string[] {
  return fileCalls(file)
    .filter((c) => c.callee === 'defmodule' && c.args[0])
    .map((c) => c.args[0].text)
}
