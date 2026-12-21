import type { Node } from '../lang/treesitter.js'
import { asserts, balanced, bindablePort, callsIn, copiedConstants, copiedMessage, countingReadings, expandNames, fileCalls, floatMessage, fractionalFloat, halving, keyword, layerViolations, literalCount, localPort, matching, mentions, num, report, strings, taintedNames, tightMessage } from './common.js'
import { quarantineReports } from './quarantine.js'
import { exact, resolver } from './exact.js'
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
  ({ file }) => {
    const found = matching(file, CLOCK)
    const counting = new Set(countingReadings(file, found.map((c) => c.node)))
    return found.filter((c) => counting.has(c.node)).map((c) => report(c.node, `\`${c.callee}\` reads the real clock, so the result depends on when the test runs.`, 'Inject the clock and pass the time in, so the test fixes it: `Billing.due(now: ~U[2026-01-01 00:00:00Z])`.'))
  },
  [
    { code: 'defmodule MyApp.BillingTest do\n  use ExUnit.Case, async: true\n\n  test "is due after thirty days" do\n    assert Billing.due?(~D[2026-01-01], today: ~D[2026-02-01])\n  end\nend\n' },
    {
      // Offsets from now build an expired token and a reset time; the code compares them with its own clock.
      code: 'defmodule MyApp.TokenTest do\n  use ExUnit.Case, async: true\n\n  test "refuses an expired token" do\n    token = Token.sign(%{"exp" => System.os_time(:second) - 60})\n    reset = DateTime.utc_now() |> DateTime.add(3, :day) |> DateTime.truncate(:second)\n    assert {:error, :expired} = Token.verify(token)\n    assert Limits.blocked?(reset_at: reset)\n    assert Lease.expired?(DateTime.add(DateTime.utc_now(), -65, :minute))\n  end\nend\n',
    },
    {
      // An elapsed time the test measures itself.
      code: 'defmodule MyApp.PollTest do\n  use ExUnit.Case, async: true\n\n  test "answers within a second" do\n    began = System.system_time(:millisecond)\n    assert {:ok, _} = Poll.ask()\n    assert System.system_time(:millisecond) - began < 1000\n  end\nend\n',
    },
    {
      code: 'defmodule MyApp.ExportTest do\n  use ExUnit.Case, async: true\n\n  test "exports within five seconds" do\n    began = DateTime.utc_now()\n    assert {:ok, _} = Export.run()\n    assert DateTime.diff(DateTime.utc_now(), began) < 5\n  end\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.BillingTest do\n  use ExUnit.Case, async: true\n\n  test "is due after thirty days" do\n    assert Billing.due?(~D[2026-01-01], today: Date.utc_today())\n  end\nend\n',
      errors: [{ line: 5, message: '`Date.utc_today` reads the real clock, so the result depends on when the test runs.' }],
    },
    {
      // A start shifted into the past that the code renders as a live elapsed time: it ticks past a second.
      code: 'defmodule MyApp.ToolCardTest do\n  use ExUnit.Case, async: true\n\n  test "shows how long the tool has run" do\n    started = System.system_time(:millisecond) - 12_000\n    assert ToolCard.render(%{started: started}) =~ "12s"\n  end\nend\n',
      errors: [{ line: 5, message: '`System.system_time` reads the real clock, so the result depends on when the test runs.' }],
    },
  ],
)

// ExUnit seeds `:rand` in each test's process from the run's seed, so `:rand`, `Enum.random/1`
// and `Enum.shuffle/1` replay with `mix test --seed`. What it cannot seed is flagged.
const UNSEEDABLE = set(':crypto.strong_rand_bytes')

const unseededRandom = rule(
  'unseeded-random',
  ({ file }) =>
    matching(file, UNSEEDABLE).map((c) =>
      report(c.node, `\`${c.callee}\` cannot be seeded, so a failure cannot be replayed.`, 'Use `:rand.bytes/1` or `Enum.random/1`: ExUnit seeds `:rand` per test from the run\'s seed, so `mix test --seed <the seed it printed>` replays the values. For a unique name, use `System.unique_integer/1`. Never a hard-coded seed.'),
    ),
  [
    { code: 'defmodule MyApp.DeckTest do\n  use ExUnit.Case, async: true\n\n  test "deals five" do\n    assert length(Deck.deal(Enum.shuffle(Deck.new()), 5)) == 5\n  end\nend\n' },
  ],
  [{ code: 'defmodule MyApp.TokenTest do\n  use ExUnit.Case, async: true\n\n  test "round-trips a token" do\n    token = :crypto.strong_rand_bytes(16)\n    assert Token.decode(Token.encode(token)) == token\n  end\nend\n', errors: [{ line: 5, message: '`:crypto.strong_rand_bytes` cannot be seeded, so a failure cannot be replayed.' }] }],
)

const FILE_WRITES = new Set(['write', 'write!', 'mkdir', 'mkdir!', 'mkdir_p', 'mkdir_p!', 'rm', 'rm!', 'rm_rf', 'rm_rf!', 'cp', 'cp!', 'cp_r', 'cp_r!', 'rename', 'rename!', 'touch', 'touch!', 'ln_s', 'ln_s!', 'copy', 'copy!'])

/** A call's arguments with a piped-in value first: `dir |> File.write!("a")` writes to `dir`. */
function pipedArgs(c: Call): (Node | undefined)[] {
  const p = c.node.parent
  const piped = p?.type === 'binary_operator' && p.childForFieldName('operator')?.text === '|>' && p.childForFieldName('right')?.id === c.node.id
  return piped ? [p.childForFieldName('left') ?? undefined, ...c.args] : c.args
}

/** Roots that name the project itself, wherever they appear in a path. */
const PROJECT_ROOT = /File\.cwd!?\(\)|Application\.app_dir\(|:code\.priv_dir\(|__DIR__|Mix\.Project\.(app_path|build_path|deps_path)\(/
const PATH_BUILDERS = new Set(['Path.join', 'Path.expand', 'Path.absname', 'Path.relative_to_cwd'])

/** The last `name = value` before `use` in a block that holds it: a test's own binding. */
function boundValue(file: RuleContext['file'], use: Node): Node | null {
  let found: Node | null = null
  for (const n of descendants(file.root, (x) => x.type === 'binary_operator' && x.childForFieldName('operator')?.text === '=')) {
    const left = n.childForFieldName('left')
    if (left?.type !== 'identifier' || left.text !== use.text || n.endIndex > use.startIndex) continue
    // The binding's block must enclose the use: a binding in another test says nothing.
    let block = n.parent
    while (block && block.type !== 'do_block' && block.type !== 'stab_clause') block = block.parent
    if (block && block.startIndex <= use.startIndex && use.endIndex <= block.endIndex && (!found || n.startIndex > found.startIndex)) found = n
  }
  return found?.childForFieldName('right') ?? null
}

/** The value of module attribute `@name`, from its definition in the file. */
function attributeValue(file: RuleContext['file'], name: string): Node | null {
  for (const n of descendants(file.root, (x) => x.type === 'unary_operator' && x.text.startsWith('@'))) {
    const def = n.namedChildren[0]
    if (def?.type === 'call' && def.namedChildren[0]?.text === name) return def.childForFieldName('arguments')?.namedChildren[0] ?? def.namedChildren[1]?.namedChildren[0] ?? null
  }
  return null
}

/**
 * Whether a path is provably not a per-test directory: a literal path
 * (`"tmp/report.csv"`, `"priv/#{name}"`), one built from the project's own
 * root (`File.cwd!()`, `Application.app_dir`, `:code.priv_dir`), or a
 * binding or module attribute holding one. A path from a helper call, a
 * setup context or a function parameter is unknown, and unknown is not
 * reported: in a project with its own temp helpers it is nearly always one.
 */
function provablyShared(file: RuleContext['file'], node: Node | null | undefined, calls: Map<number, Call>, depth = 0): boolean {
  if (!node || depth > 8) return false
  if (PROJECT_ROOT.test(node.text)) return true
  const next = (n: Node | null | undefined) => provablyShared(file, n, calls, depth + 1)
  switch (node.type) {
    case 'string':
      // A literal path, or one whose literal head says where it lands.
      return node.namedChildren[0]?.type !== 'interpolation'
    case 'identifier':
      return next(boundValue(file, node))
    case 'unary_operator':
      return node.text.startsWith('@') && node.namedChildren[0]?.type === 'identifier' && next(attributeValue(file, node.namedChildren[0].text))
    case 'binary_operator':
      return node.childForFieldName('operator')?.text === '|>' && next(node.childForFieldName('left'))
    case 'list':
      return next(node.namedChildren[0])
    case 'call': {
      const c = calls.get(node.id)
      return !!c && PATH_BUILDERS.has(c.callee) && next(pipedArgs(c)[0])
    }
    default:
      return false
  }
}

const fsOutsideTmp = rule(
  'fs-outside-tmp',
  ({ file, options }) => {
    const tmp = taintedNames(file, strings(options, 'tmp', ['tmp_dir']))
    const all = fileCalls(file)
    const byId = new Map(all.map((c) => [c.node.id, c]))
    return all
      .filter((c) => c.receiver === 'File' && FILE_WRITES.has(c.name))
      .filter((c) => {
        const args = pipedArgs(c)
        const target = c.name.startsWith('cp') || c.name.startsWith('rename') || c.name.startsWith('ln') || c.name.startsWith('copy') ? args[1] : args[0]
        return target && ![...tmp].some((t) => mentions(target.text, t)) && provablyShared(file, target, byId)
      })
      .map((c) => report(c.node, `\`${c.callee}\` writes outside the test's \`tmp_dir\`, so the file outlives the test.`, 'Tag the test `@tag :tmp_dir` and write under the `tmp_dir` path the context holds; ExUnit gives each test its own.'))
  },
  [
    {
      code: 'defmodule MyApp.ExportTest do\n  use ExUnit.Case, async: true\n\n  @tag :tmp_dir\n  test "writes the report", %{tmp_dir: dir} do\n    path = Path.join(dir, "report.csv")\n    File.write!(path, "a,b")\n    assert Export.read(path) == [["a", "b"]]\n  end\nend\n',
    },
    {
      // The project's own per-test directories, reached through a helper, a setup context key and a parameter: unknown, so not reported.
      code: 'defmodule MyApp.WorkspaceTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.TestTmp\n\n  setup do\n    %{root: TestTmp.mkdir!()}\n  end\n\n  test "checkpoints the workspace", %{root: root} do\n    workspace = Path.join(root, "ws")\n    File.mkdir_p!(workspace)\n    File.write!(Path.join(workspace, "lib/a.ex"), "a2")\n    File.ln_s!(Path.join(root, "lib"), Path.join(root, "docs/out"))\n    for n <- 1..3, do: File.touch!(Path.join(root, "f#{n}.ex"))\n    seed(workspace, "AGENTS.md")\n    assert Checkpoints.list(workspace) != []\n  end\n\n  test "builds an asset" do\n    asset = TestTmp.asset!()\n    File.mkdir_p!(asset.folder)\n    File.mkdir_p!(asset.paths[:cache])\n    "#{asset.folder}/mesh.blend" |> File.write!("x")\n    assert Asset.ready?(asset)\n  end\n\n  defp seed(dir, name), do: File.write!(Path.join(dir, name), "seed")\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.ExportTest do\n  use ExUnit.Case, async: true\n\n  test "writes the report" do\n    File.write!("tmp/report.csv", "a,b")\n    assert Export.read("tmp/report.csv") == [["a", "b"]]\n  end\nend\n',
      errors: [{ line: 5, message: "`File.write!` writes outside the test's `tmp_dir`, so the file outlives the test." }],
    },
    {
      // Into the project itself: priv/ through a module attribute, the working directory, and a pipe.
      code: 'defmodule MyApp.CatalogTest do\n  use ExUnit.Case, async: true\n\n  @cache "priv/catalog"\n\n  test "caches the catalog" do\n    File.mkdir_p!(@cache)\n    out = Path.join(File.cwd!(), "catalog.json")\n    File.write!(out, "{}")\n    "test/fixtures/catalog.bin" |> File.write!("x")\n    Path.join(["priv", "static"]) |> File.mkdir_p!()\n    out |> Path.join("index") |> File.write!("[]")\n    assert Catalog.load(out) == %{}\n  end\nend\n',
      errors: [
        { line: 7, message: "`File.mkdir_p!` writes outside the test's `tmp_dir`, so the file outlives the test." },
        { line: 9, message: "`File.write!` writes outside the test's `tmp_dir`, so the file outlives the test." },
        { line: 10, message: "`File.write!` writes outside the test's `tmp_dir`, so the file outlives the test." },
        { line: 11, message: "`File.mkdir_p!` writes outside the test's `tmp_dir`, so the file outlives the test." },
        { line: 12, message: "`File.write!` writes outside the test's `tmp_dir`, so the file outlives the test." },
      ],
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

/** State that lives only in memory for the module's run: a process or a table. Rows, files and the app env outlive it. */
const inMemory = (c: Call) => c.callee === ':ets.new' || (['GenServer', 'Agent', 'Task', 'Supervisor'].includes(c.receiver) && c.name.startsWith('start'))

/** Calls through which a test changes a process or a table. */
const changesMemory = (c: Call) => /^:ets\.(insert|delete|update|take|match_delete|select_delete)/.test(c.callee) || ['Agent.update', 'Agent.get_and_update', 'Agent.cast', 'GenServer.cast', 'GenServer.call', 'Kernel.send', 'send'].includes(c.callee)

const sharedSetup = rule(
  'shared-setup',
  ({ file }) => {
    const out: Report[] = []
    const tests = testCases(file)
    for (const h of hooks(file, ['setup_all'])) {
      const built = callsIn(file, h.body).filter(buildsState)
      // A process or table the tests only read is compute-once; rows, files and env outlive the module, so they always count.
      const c = built.find((b) => !inMemory(b)) ?? (tests.some((t) => callsIn(file, t.body).some(changesMemory)) ? built[0] : undefined)
      if (c) out.push(report(h.node, `\`setup_all\` builds shared state (\`${c.callee}\`) that every test in the module can change.`, "Build each test's data in `setup` with ExMachina `insert`, inside its own sandbox checkout; keep `setup_all` for immutable data."))
    }
    return out
  },
  [
    {
      code: 'defmodule MyApp.RatesTest do\n  use ExUnit.Case, async: true\n\n  setup_all do\n    %{rates: Rates.table(:standard)}\n  end\n\n  test "looks up a rate", %{rates: rates} do\n    assert Rates.lookup(rates, :uk) == 20\n  end\nend\n',
    },
    {
      // A table built once and only read by the tests.
      code: 'defmodule MyApp.RatesTest do\n  use ExUnit.Case, async: true\n\n  setup_all do\n    table = :ets.new(:rates, [:set, :public, read_concurrency: true])\n    :ets.insert(table, Rates.table(:standard))\n    %{table: table}\n  end\n\n  test "looks up a rate", %{table: table} do\n    assert :ets.lookup(table, :uk) == [uk: 20]\n  end\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.OrdersTest do\n  use MyApp.DataCase, async: true\n\n  setup_all do\n    user = insert(:user)\n    %{user: user}\n  end\n\n  test "lists orders", %{user: user} do\n    assert Orders.for_user(user) == []\n  end\nend\n',
      errors: [{ line: 4, message: '`setup_all` builds shared state (`insert`) that every test in the module can change.' }],
    },
    {
      code: 'defmodule MyApp.CounterTest do\n  use ExUnit.Case, async: true\n\n  setup_all do\n    {:ok, pid} = Agent.start_link(fn -> 0 end)\n    %{counter: pid}\n  end\n\n  test "counts up", %{counter: pid} do\n    Agent.update(pid, &(&1 + 1))\n    assert Agent.get(pid, & &1) == 1\n  end\nend\n',
      errors: [{ line: 4, message: '`setup_all` builds shared state (`Agent.start_link`) that every test in the module can change.' }],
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

const SECRET_EX = 'defmodule MyApp.Secret do\n  @masked "{stored}"\n\n  def mask(_value), do: @masked\nend\n'

const CAR_EX = 'defmodule MyApp.Car do\n  @max_speed 240\n\n  defstruct speed: 0\n\n  def top_speed, do: @max_speed\n\n  def accelerate(%__MODULE__{speed: s} = car), do: %{car | speed: min(s + 20, @max_speed)}\nend\n'

const changeDetector = rule(
  'change-detector',
  (ctx) => copiedConstants(ctx).map((c) => report(c.assertion.node, copiedMessage(c), `Assert the behaviour \`${c.constant.name}\` sets with ExUnit.Assertions, such as what happens at and past the limit, or compare with the public function that returns it.`, c.constant.name)),
  [
    {
      code: 'defmodule MyApp.CarTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.Car\n\n  test "stops accelerating at top speed" do\n    car = Car.accelerate(%Car{speed: Car.top_speed()})\n    assert car.speed == Car.top_speed()\n  end\nend\n',
      files: { 'lib/my_app/car.ex': CAR_EX },
    },
    {
      // The masked value the API returns is a string contract, not tuning.
      code: 'defmodule MyApp.SecretTest do\n  use ExUnit.Case, async: true\n\n  alias MyApp.Secret\n\n  test "masks a stored secret" do\n    assert Secret.mask("hunter2") == "{stored}"\n  end\nend\n',
      files: { 'lib/my_app/secret.ex': SECRET_EX },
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

const firstLine = (n: Node) => n.text.split('\n')[0]!.trim()
const op = (n: Node | null | undefined) => (n?.type === 'binary_operator' ? n.childForFieldName('operator')?.text ?? '' : '')

/** A float literal with a fraction. */
function fraction(n: Node | null | undefined): boolean {
  if (!n) return false
  if (n.type === 'unary_operator') return fraction(n.namedChildren[n.namedChildren.length - 1])
  return n.type === 'float' && fractionalFloat(n.text) && !halving(n.text)
}

/**
 * Float arithmetic: `/` always yields a float, and so does an operand with a
 * fraction. A value read back as stored (`config.ratio == 0.9`) is exact; a
 * result computed in the test and again in the code is equal only while both
 * compute it in the same order.
 */
function floatArithmetic(n: Node | null | undefined): boolean {
  if (!n) return false
  if (n.type === 'block') return floatArithmetic(n.namedChildren[0])
  const o = op(n)
  if (!['+', '-', '*', '/'].includes(o)) return false
  const [left, right] = [n.childForFieldName('left'), n.childForFieldName('right')]
  return o === '/' || fraction(left) || fraction(right) || floatArithmetic(left) || floatArithmetic(right)
}

/** `Float.round(x, 2)` and its kin give the float nearest a decimal, which a literal of that decimal equals exactly. */
const rounded = (n: Node) => /^(Float\.(round|floor|ceil)\(|.*\|>\s*Float\.(round|floor|ceil)\()/s.test(n.text)

const floatEquality = rule(
  'float-equality',
  ({ file, index }) => {
    const r = resolver(file, index)
    // Arithmetic that rounds nowhere (`@hp * 1.5` with `@hp 30.0 * 110.0 / 24.0`) gives the same bits in any order.
    const inexact = (n: Node) => floatArithmetic(n) && !exact(n, 'elixir', r)
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      if ((c.callee !== 'assert' && c.callee !== 'refute') || !c.args[0]) continue
      const arg = c.args[0]
      const left = arg.childForFieldName('left')
      const right = arg.childForFieldName('right')
      if (!left || !right || !['==', '===', '!=', '!=='].includes(op(arg)) || rounded(left) || rounded(right)) continue
      if (inexact(left) || inexact(right)) out.push(report(c.node, floatMessage(firstLine(c.node)), 'Compare within a tolerance with `assert_in_delta actual, expected, delta` from ExUnit.Assertions.'))
    }
    return out
  },
  [
    { code: 'defmodule MyApp.PriceTest do\n  use ExUnit.Case, async: true\n\n  test "splits the bill" do\n    assert_in_delta Price.share(10, 3), 10 / 3, 0.01\n    assert Price.count(10, 3) == 4\n    assert Float.round(Price.share(1, 3), 2) == 0.33\n  end\nend\n' },
    { code: 'defmodule MyApp.PriceTest do\n  use ExUnit.Case, async: true\n\n  test "reads the tax rate" do\n    assert Price.tax_rate() == 0.2\n    assert Price.double(1.5) == 3.0\n    assert Price.half(7) == 7 * 0.5\n  end\nend\n' },
    { code: 'defmodule MyApp.HullTest do\n  use ExUnit.Case, async: true\n\n  @hp 30.0 * 110.0 / 24.0\n\n  test "an elite hull is half again" do\n    assert Hull.elite(@hp) == @hp * 1.5\n    assert Hull.split(10) == 10 / 4\n  end\nend\n' },
  ],
  [
    {
      code: 'defmodule MyApp.PriceTest do\n  use ExUnit.Case, async: true\n\n  test "adds tax" do\n    assert Price.with_tax(10) == 10 * 1.2\n    assert Price.ratio(1, 3) == 1 / 3\n  end\nend\n',
      errors: [
        { line: 5, message: floatMessage('assert Price.with_tax(10) == 10 * 1.2') },
        { line: 6, message: floatMessage('assert Price.ratio(1, 3) == 1 / 3') },
      ],
    },
  ],
)

/** Names a case binds once to an expression (`rows = Repo.all(Item)`), to read an assertion's subject through them. */
function caseBindings(body: Node): Map<string, string> {
  const out = new Map<string, string>()
  for (const n of descendants(body, (x) => op(x) === '=' && x.parent?.type !== 'arguments')) {
    const left = n.childForFieldName('left')
    const right = n.childForFieldName('right')
    if (left?.type === 'identifier' && right) out.set(left.text, right.text.replace(/\s+/g, ' '))
  }
  return out
}

const SORTED = /\bEnum\.sort(_by)?\b|\bMapSet\.new\b|\border_by\b|\bEnum\.frequencies\b|\bMap\.new\b/
const UNORDERED_CALLS = /\b(Map\.keys|Map\.values|MapSet\.to_list|File\.ls!?)\(|\|>\s*(Map\.keys|Map\.values|MapSet\.to_list|File\.ls!?)\(/

/** Where an unordered list comes from, in the expanded text of one side of a comparison; null when the order is defined or unknown. */
function unorderedSource(text: string): string | null {
  if (SORTED.test(text)) return null
  const call = UNORDERED_CALLS.exec(text)
  if (call) return call[1] ?? call[2]!
  if (/\bEnum\.to_list\(\s*\(?\s*%\{/.test(text)) return 'Enum.to_list'
  // Repo.all on a query the test shows in full: a schema, or a `from` or pipeline with no order_by. A query built elsewhere may be ordered.
  const at = text.search(/\bRepo\.all\(/)
  if (at >= 0) {
    const q = balanced(text, text.indexOf('(', at))?.replace(/^\s*\(+|\)+\s*$/g, '').trim() ?? ''
    if (/^[A-Z][\w.]*$/.test(q) || /^from\b/.test(q) || /^[A-Z][\w.]*\s*\|>/.test(q)) return 'Repo.all'
  }
  const pipe = /^\(*\s*([A-Z][\w.]*|from\b[^|]*)\s*(\|>.*)?\|>\s*Repo\.all\(\)/s.exec(text)
  return pipe ? 'Repo.all' : null
}

const listOf = (n: Node | null | undefined) => n?.type === 'list' && n.namedChildren.filter((c) => c && c.type !== 'comment').length >= 2

const unorderedAssert = rule(
  'unordered-assert',
  ({ file }) => {
    const out: Report[] = []
    for (const t of testCases(file)) {
      const vars = caseBindings(t.body)
      for (const c of callsIn(file, t.body)) {
        if (c.callee !== 'assert' || !['==', '==='].includes(op(c.args[0]))) continue
        const left = c.args[0]!.childForFieldName('left')
        const right = c.args[0]!.childForFieldName('right')
        const other = listOf(right) ? left : listOf(left) ? right : null
        const source = other ? unorderedSource(expandNames(other.text.replace(/\s+/g, ' '), vars)) : null
        if (source) out.push(report(c.node, `\`${firstLine(c.node)}\` compares a list in an order \`${source}\` does not promise.`, source === 'Repo.all' ? 'Add `order_by` to the query, or sort both sides with `Enum.sort/1` before comparing.' : 'Sort both sides with `Enum.sort/1`, or compare them as a `MapSet`.'))
      }
    }
    return out
  },
  [
    {
      code: 'defmodule MyApp.ItemsTest do\n  use MyApp.DataCase, async: true\n\n  import Ecto.Query\n\n  test "lists items in name order" do\n    insert(:item, name: "b")\n    insert(:item, name: "a")\n    query = from(i in Item, order_by: i.name, select: i.name)\n    assert Repo.all(query) == ["a", "b"]\n    assert Enum.sort(Map.keys(%{b: 1, a: 2})) == [:a, :b]\n  end\nend\n',
    },
    { code: 'defmodule MyApp.TagsTest do\n  use ExUnit.Case, async: true\n\n  test "one tag" do\n    assert Map.keys(%{a: 1}) == [:a]\n    assert Tags.list() |> MapSet.new() == MapSet.new([:a, :b])\n  end\nend\n' },
  ],
  [
    {
      code: 'defmodule MyApp.ItemsTest do\n  use MyApp.DataCase, async: true\n\n  test "lists items" do\n    a = insert(:item)\n    b = insert(:item)\n    ids = Item |> Repo.all() |> Enum.map(& &1.id)\n    assert ids == [a.id, b.id]\n  end\nend\n',
      errors: [{ line: 8, message: '`assert ids == [a.id, b.id]` compares a list in an order `Repo.all` does not promise.' }],
    },
    {
      code: 'defmodule MyApp.ExportTest do\n  use ExUnit.Case, async: true\n\n  @tag :tmp_dir\n  test "writes both files", %{tmp_dir: dir} do\n    Export.run(dir)\n    assert File.ls!(dir) == ["a.csv", "b.csv"]\n  end\nend\n',
      errors: [{ line: 7, message: '`assert File.ls!(dir) == ["a.csv", "b.csv"]` compares a list in an order `File.ls!` does not promise.' }],
    },
  ],
)

const LISTEN = set(':gen_tcp.listen', ':gen_udp.open', ':ssl.listen')
/** HTTP and socket clients: a localhost URL handed to one needs a server on that port. */
const CLIENTS = /^(Req|HTTPoison|Tesla|Finch|Mint\.HTTP|:httpc|:gun|WebSockex|Mint\.WebSocket)$/

/** A `port: n` keyword with a port a test could bind, in a call or child spec rather than a struct or map literal (`%URI{port: 4000}` is data). */
function portPairs(file: RuleContext['file']): Node[] {
  return descendants(file.root, (n) => n.type === 'pair' && n.childForFieldName('key')?.text.replace(/:\s*$/, '').trim() === 'port').filter((p) => {
    const v = p.childForFieldName('value')
    if (v?.type !== 'integer' || !bindablePort(v.text)) return false
    for (let up = p.parent; up; up = up.parent) if (up.type === 'map') return false
    return true
  })
}

/** A string handed straight to a call, or under a keyword in its arguments (`base_url: "..."`). */
function argumentOf(n: Node): Node | null {
  let up = n.parent
  if (up?.type === 'pair') up = up.parent?.type === 'keywords' ? up.parent.parent : null
  return up?.type === 'arguments' ? up.parent : null
}

const fixedPort = rule(
  'fixed-port',
  ({ file }) => {
    if (!isTestModule(file.path)) return []
    const fix = 'Listen on `port: 0` and read the port the OS chose with `:inet.port/1` or the server\'s listener info, then hand that port to the client, so concurrent runs never collide.'
    const out: Report[] = portPairs(file).map((p) => report(p, `\`${p.text}\` binds a fixed port: two runs of this suite on one machine collide on it.`, fix))
    for (const c of matching(file, LISTEN)) {
      const v = c.args[0]
      if (v?.type === 'integer' && bindablePort(v.text)) out.push(report(c.node, `\`${c.callee}(${v.text}, ...)\` binds a fixed port: two runs of this suite on one machine collide on it.`, fix))
    }
    const clients = new Set(fileCalls(file).filter((c) => CLIENTS.test(c.receiver)).map((c) => c.node.id))
    for (const n of descendants(file.root, (x) => x.type === 'string')) {
      const hit = localPort(n.text)
      const call = hit ? argumentOf(n) : null
      if (call && clients.has(call.id)) out.push(report(n, `\`${hit}\` expects a server on a fixed port: two runs of this suite on one machine collide on it.`, fix))
    }
    return out.sort((a, b) => a.node.startIndex - b.node.startIndex)
  },
  [
    {
      code: 'defmodule MyApp.WebhookTest do\n  use ExUnit.Case, async: true\n\n  test "posts the event" do\n    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false])\n    {:ok, port} = :inet.port(socket)\n    assert Webhook.url(port) == "http://localhost:#{port}/hook"\n    assert {:error, _} = Req.get("http://127.0.0.1:1/down", retry: false)\n    assert %URI{port: 4000} = URI.parse("http://localhost:4000")\n    assert Webhook.config()[:callback] == "http://localhost:4000/hook"\n  end\nend\n',
    },
  ],
  [
    {
      code: 'defmodule MyApp.WebhookTest do\n  use ExUnit.Case, async: true\n\n  test "posts the event" do\n    start_supervised!({Bandit, plug: MyApp.Hook, port: 4001})\n    assert {:ok, %{status: 200}} = Req.post("http://localhost:4001/hook", json: %{})\n  end\nend\n',
      errors: [
        { line: 5, message: '`port: 4001` binds a fixed port: two runs of this suite on one machine collide on it.' },
        { line: 6, message: '`localhost:4001` expects a server on a fixed port: two runs of this suite on one machine collide on it.' },
      ],
    },
  ],
)

const tightTimeout = rule(
  'tight-timeout',
  ({ file, options }) => {
    const min = num(options, 'min_ms', 100)
    return fileCalls(file)
      .filter((c) => c.callee === 'assert_receive' && c.args[1]?.type === 'integer' && Number(c.args[1].text.replace(/_/g, '')) < min)
      .map((c) => report(c.node, tightMessage(`assert_receive ..., ${c.args[1]!.text}`, Number(c.args[1]!.text.replace(/_/g, ''))), 'Keep waiting on the message with `assert_receive` and a generous deadline, such as the default or more; never swap it for a larger sleep.'))
  },
  [{ code: 'defmodule MyApp.WorkerTest do\n  use ExUnit.Case, async: true\n\n  test "replies" do\n    Worker.ping(self())\n    assert_receive :pong\n    assert_receive :done, 1_000\n  end\nend\n' }],
  [
    {
      code: 'defmodule MyApp.WorkerTest do\n  use ExUnit.Case, async: true\n\n  test "replies" do\n    Worker.ping(self())\n    assert_receive :pong, 10\n  end\nend\n',
      errors: [{ line: 6, message: '`assert_receive ..., 10` allows only 10 ms: a deadline is not a wait, and a loaded machine misses one this short.' }],
    },
  ],
)

/** Calls that hand work to another process and return before it is done. */
function handsOff(c: Call, selves: ReadonlySet<string>): boolean {
  if (c.callee === 'GenServer.cast' || c.callee === 'Process.send_after' || c.callee === 'spawn' || c.callee === 'spawn_link') return true
  if (c.receiver === 'Task' && /^(start|async|start_link)/.test(c.name)) return true
  // `send(self(), msg)`, or to a name the case bound to `self()`, puts the message in the mailbox at once.
  if (c.callee === 'send' || c.callee === 'Kernel.send') return !selves.has(c.args[0]?.text.replace(/\s+/g, '') ?? '')
  return false
}

/** The call a statement makes, when it is one that hands work off or stops a process: `GenServer.cast(...)`, `{:ok, _} = Task.start(...)`. */
function handOff(file: RuleContext['file'], st: Node, selves: ReadonlySet<string>): Call | null {
  const top = op(st) === '=' ? st.childForFieldName('right') : st
  const c = top ? callsIn(file, top).find((x) => x.node.id === top.id) : undefined
  return c && stopsLater(c, selves) ? c : null
}

/** Calls that ask a process to stop and return before it has. */
const stopsLater = (c: Call, selves: ReadonlySet<string>) => c.callee === 'Process.exit' || handsOff(c, selves)

const aliveCheck = (c: Call) => (c.callee === 'refute' || c.callee === 'assert') && /Process\.alive\?\(/.test(c.args[0]?.text ?? '')

const racyAssert = rule(
  'racy-assert',
  ({ file }) => {
    const out: Report[] = []
    for (const t of testCases(file)) {
      const statements = t.body.namedChildren.filter((n): n is Node => !!n && n.type !== 'comment')
      const selves = new Set(['self()', ...[...caseBindings(t.body)].filter(([, v]) => v === 'self()').map(([k]) => k)])
      for (const [i, st] of statements.entries()) {
        const c = callsIn(file, st).find((x) => x.node.id === st.id || (x.node.parent?.id === st.id && st.type === 'binary_operator'))
        if (!c || (c.callee !== 'assert_received' && !aliveCheck(c))) continue
        // The statement just before, past other mailbox checks: a hand-off there has had no time to land.
        let j = i - 1
        while (j >= 0 && /^(assert_received|refute_received)\b/.test(statements[j]!.text)) j--
        const h = j >= 0 ? handOff(file, statements[j]!, selves) : null
        if (!h) continue
        if (c.callee === 'assert_received' && handsOff(h, selves)) out.push(report(c.node, `\`${firstLine(c.node)}\` checks the mailbox once, right after \`${h.callee}\` handed work to another process: the message may not be there yet.`, 'Use `assert_receive`, which waits for the message up to a deadline.'))
        else if (c.callee !== 'assert_received' && stopsLater(h, selves)) out.push(report(c.node, `\`${firstLine(c.node)}\` reads the process state once, right after \`${h.callee}\` asked it to stop: it may still be running.`, 'Monitor it with `Process.monitor/1` and `assert_receive {:DOWN, ^ref, :process, _, _}`.'))
      }
    }
    return out
  },
  [
    {
      code: 'defmodule MyApp.CounterTest do\n  use ExUnit.Case, async: true\n\n  test "reports the count" do\n    pid = start_supervised!(Counter)\n    GenServer.cast(pid, {:report, self()})\n    assert_receive {:count, 0}\n    send(self(), :tick)\n    assert_received :tick\n  end\n\n  test "stops" do\n    pid = start_supervised!(Counter)\n    ref = Process.monitor(pid)\n    Process.exit(pid, :kill)\n    assert_receive {:DOWN, ^ref, :process, ^pid, :killed}\n  end\nend\n',
    },
    { code: 'defmodule MyApp.CounterTest do\n  use ExUnit.Case, async: true\n\n  test "reports in the call" do\n    pid = start_supervised!(Counter)\n    Counter.report(pid, self())\n    assert_received {:count, 0}\n  end\nend\n' },
    { code: 'defmodule MyApp.CounterTest do\n  use ExUnit.Case, async: true\n\n  test "counts ticks" do\n    parent = self()\n    pid = start_supervised!(Counter)\n    GenServer.cast(pid, :reset)\n    send(parent, {:ticks, Counter.ticks(pid)})\n    assert_received {:ticks, 0}\n  end\nend\n' },
  ],
  [
    {
      code: 'defmodule MyApp.CounterTest do\n  use ExUnit.Case, async: true\n\n  test "reports the count" do\n    pid = start_supervised!(Counter)\n    GenServer.cast(pid, {:report, self()})\n    assert_received {:count, 0}\n  end\n\n  test "stops" do\n    pid = start_supervised!(Counter)\n    Process.exit(pid, :shutdown)\n    refute Process.alive?(pid)\n  end\nend\n',
      errors: [
        { line: 7, message: '`assert_received {:count, 0}` checks the mailbox once, right after `GenServer.cast` handed work to another process: the message may not be there yet.' },
        { line: 13, message: '`refute Process.alive?(pid)` reads the process state once, right after `Process.exit` asked it to stop: it may still be running.' },
      ],
    },
  ],
)

const quarantine = rule(
  'quarantine',
  ({ file, options }) => quarantineReports(file, options),
  [
    { code: 'defmodule MyApp.SyncTest do\n  use ExUnit.Case, async: true\n\n  @tag quarantine: "APP-412 until 2027-01-15"\n  test "syncs the inbox" do\n    assert Sync.run() == :ok\n  end\nend\n', options: { today: '2026-12-01' } },
  ],
  [
    {
      code: 'defmodule MyApp.SyncTest do\n  use ExUnit.Case, async: true\n\n  @tag :quarantine\n  test "syncs the inbox" do\n    assert Sync.run() == :ok\n  end\n\n  @tag quarantine: "APP-412"\n  test "syncs the outbox" do\n    assert Sync.push() == :ok\n  end\n\n  @tag quarantine: "APP-413 until 2026-11-30"\n  test "syncs drafts" do\n    assert Sync.drafts() == :ok\n  end\nend\n',
      options: { today: '2026-12-01' },
      errors: [
        { line: 4, message: 'The quarantine `@tag :quarantine` names no ticket, so nobody owns the fix.' },
        { line: 9, message: 'The quarantine `@tag quarantine: "APP-412"` has no expiry date, so it never ends.' },
        { line: 14, message: 'The quarantine `@tag quarantine: "APP-413 until 2026-11-30"` expired on 2026-11-30.' },
      ],
    },
  ],
)

export const ELIXIR_RULES: RuleImpl[] = [serialOnly, globalState, sleep, wallClock, unseededRandom, fsOutsideTmp, network, subprocess, sharedSetup, noAssert, weakAssert, generatedCount, layerImport, changeDetector, skipped, floatEquality, unorderedAssert, fixedPort, tightTimeout, racyAssert, quarantine]

/** For the project index: which Elixir calls assert. */
export const elixirIsAssert = isAssert

/** Elixir module names a file defines. */
export function elixirDefines(file: RuleContext['file']): string[] {
  return fileCalls(file)
    .filter((c) => c.callee === 'defmodule' && c.args[0])
    .map((c) => c.args[0].text)
}
