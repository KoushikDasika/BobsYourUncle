import type { Lang } from './types.js'

/**
 * PLAN 13.7: for each need, the construct a maintainer of each stack would
 * write, and where it is documented. Every `fix` sentence names the construct
 * listed here for its rule and language, and nothing from another stack.
 */
export interface Idiom {
  /** The exact text a fix names. */
  construct: string
  /** The idiomatic form, as PLAN 13.7 states it. */
  form: string
  docs: string
}

export type Need =
  | 'parallel'
  | 'data'
  | 'tmp'
  | 'wait'
  | 'time'
  | 'fake'
  | 'once'
  | 'params'
  | 'seed'
  | 'check'
  | 'restore'
  | 'process'
  | 'reason'
  | 'state'
  | 'select'
  | 'split'
  | 'lean'
  | 'run'
  | 'approx'
  | 'order'
  | 'port'
  | 'teardown'
  | 'quarantine'
  | 'retries'
  | 'ticks'
  | 'memory'
  | 'cores'

const HEX = 'https://hexdocs.pm'
const GD = 'https://godot-gdunit-labs.github.io/gdUnit4/latest'
const PW = 'https://playwright.dev/docs'

export const IDIOMS: Record<Need, Record<Lang, Idiom>> = {
  parallel: {
    elixir: { construct: 'async: true', form: '`use ExUnit.Case, async: true`; `Ecto.Adapters.SQL.Sandbox` checkout in `setup`', docs: `${HEX}/ex_unit/ExUnit.Case.html` },
    gdscript: { construct: 'before_test()', form: 'Suites independent of order: each case starts from state `before_test()` builds', docs: `${GD}/testing/hooks/` },
    javascript: { construct: 'fullyParallel', form: '`fullyParallel`, a fresh context per test, state through fixtures (`test.extend`)', docs: `${PW}/test-parallel` },
  },
  data: {
    elixir: { construct: 'ExMachina', form: 'ExMachina `build` and `insert` with sequences, in `setup` or the test', docs: `${HEX}/ex_machina/ExMachina.html` },
    gdscript: { construct: 'before_test()', form: 'A builder function that returns fresh objects, called from `before_test()`; `auto_free()`', docs: `${GD}/testing/hooks/` },
    javascript: { construct: 'test.extend', form: 'A test-scoped fixture (`test.extend`)', docs: `${PW}/test-fixtures` },
  },
  tmp: {
    elixir: { construct: '@tag :tmp_dir', form: '`@tag :tmp_dir`, then the `tmp_dir` the context holds', docs: `${HEX}/ex_unit/ExUnit.Case.html#module-tmp_dir` },
    gdscript: { construct: 'create_temp_dir()', form: '`create_temp_dir()`, `clean_temp_dir()`', docs: `${GD}/advanced_testing/tools/` },
    javascript: { construct: 'testInfo.outputPath()', form: '`testInfo.outputPath()`', docs: `${PW}/api/class-testinfo` },
  },
  wait: {
    elixir: { construct: 'assert_receive', form: '`assert_receive`, `start_supervised!`', docs: `${HEX}/ex_unit/ExUnit.Assertions.html#assert_receive/3` },
    gdscript: { construct: 'await_signal_on', form: '`await_signal_on`, `simulate_frames`, the scene runner', docs: `${GD}/advanced_testing/scene_runner/signals/` },
    javascript: { construct: 'web-first assertion', form: 'Web-first assertions (`await expect(locator)...`), `expect.poll`', docs: `${PW}/test-assertions` },
  },
  time: {
    elixir: { construct: 'pass the time in', form: 'Inject the clock; pass the time in as an argument', docs: `${HEX}/elixir/DateTime.html` },
    gdscript: { construct: 'simulate_frames', form: 'Fixed ticks through the scene runner (`simulate_frames`)', docs: `${GD}/advanced_testing/sceneRunner/` },
    javascript: { construct: 'page.clock', form: '`page.clock`', docs: `${PW}/clock` },
  },
  fake: {
    elixir: { construct: 'Mox', form: 'Mox or Hammox behind a behaviour, in private mode', docs: `${HEX}/mox/Mox.html` },
    gdscript: { construct: 'mock()', form: '`mock()` and `spy()`; an injected store', docs: `${GD}/advanced_testing/mock/` },
    javascript: { construct: 'page.route', form: '`page.route`', docs: `${PW}/mock` },
  },
  once: {
    elixir: { construct: 'setup_all', form: '`setup_all` returning immutable data into the context', docs: `${HEX}/ex_unit/ExUnit.Callbacks.html#setup_all/1` },
    gdscript: { construct: 'before()', form: '`before()` filling a read-only array or dictionary', docs: `${GD}/testing/hooks/` },
    javascript: { construct: 'worker-scoped fixture', form: 'A worker-scoped fixture', docs: `${PW}/test-fixtures#worker-scoped-fixtures` },
  },
  params: {
    elixir: { construct: 'parameterize:', form: '`parameterize:` on the case, or a `for` over data at compile time', docs: `${HEX}/ex_unit/ExUnit.Case.html#module-parameterized-tests` },
    gdscript: { construct: 'test_parameters', form: '`test_parameters` on the case', docs: `${GD}/advanced_testing/paramerized_tests/` },
    javascript: { construct: 'projects', form: 'A loop that emits `test(...)`, or projects', docs: `${PW}/test-parameterize` },
  },
  seed: {
    elixir: { construct: '--seed', form: "`:rand` and `Enum.random/1`, which ExUnit seeds per test from the run's `--seed`; never a hard-coded seed", docs: `${HEX}/ex_unit/ExUnit.html#configure/1` },
    gdscript: { construct: 'RandomNumberGenerator', form: 'A `RandomNumberGenerator` passed in, its `seed` taken from the run and shown on failure; never a hard-coded seed', docs: 'https://docs.godotengine.org/en/stable/classes/class_randomnumbergenerator.html' },
    javascript: { construct: 'testInfo.testId', form: 'A fixed value, or `testInfo.testId` for a unique name', docs: `${PW}/api/class-testinfo` },
  },
  check: {
    elixir: { construct: 'ExUnit.Assertions', form: '`assert` with `==` or a full pattern (`ExUnit.Assertions`)', docs: `${HEX}/ex_unit/ExUnit.Assertions.html` },
    gdscript: { construct: 'assert_that()', form: 'A typed assert (`assert_int`, `assert_str`, `assert_that()`) on the value', docs: `${GD}/testing/assert/` },
    javascript: { construct: 'await expect(', form: 'A web-first assertion on what the user sees (`await expect(locator)`)', docs: `${PW}/test-assertions` },
  },
  restore: {
    elixir: { construct: 'Mox', form: 'Pass the dependency in; Mox or Hammox behind a behaviour, in private mode', docs: `${HEX}/mox/Mox.html` },
    gdscript: { construct: 'after_test()', form: 'Restore what the case changed in `after_test()`; `duplicate()` a loaded Resource before changing it', docs: `${GD}/testing/hooks/` },
    javascript: { construct: 'test.extend', form: 'State through fixtures (`test.extend`), a fresh context per test', docs: `${PW}/test-fixtures` },
  },
  process: {
    elixir: { construct: 'Mox', form: 'The command behind a behaviour, faked with Mox', docs: `${HEX}/mox/Mox.html` },
    gdscript: { construct: 'mock()', form: 'The call behind an object the test replaces with `mock()`', docs: `${GD}/advanced_testing/mock/` },
    javascript: { construct: 'webServer', form: 'The `webServer` config, or a worker-scoped fixture that starts it once', docs: `${PW}/test-webserver` },
  },
  reason: {
    elixir: { construct: 'Mox', form: 'Fake the boundary with Mox, or move the test to the layer that owns it', docs: `${HEX}/mox/Mox.html` },
    gdscript: { construct: 'tests/integration', form: 'Scenes and the scene runner belong in `tests/integration`; a unit case builds plain objects', docs: `${GD}/testing/integration-testing/` },
    javascript: { construct: '// Browser:', form: 'A `// Browser: <reason>` line at the top of the spec says what only a browser can check (the project convention)', docs: `${PW}/best-practices` },
  },
  state: {
    elixir: { construct: 'ExMachina', form: 'A factory with the state built in (ExMachina `build` with the fields set)', docs: `${HEX}/ex_machina/ExMachina.html` },
    gdscript: { construct: 'ResourceLoader.load', form: 'A Resource file with the state built in, loaded into the scene with `ResourceLoader.load`', docs: 'https://docs.godotengine.org/en/stable/classes/class_resourceloader.html' },
    javascript: { construct: 'storageState', form: '`storageState`, or `addInitScript` for a seeded save', docs: `${PW}/auth` },
  },
  select: {
    elixir: { construct: 'mix test --stale', form: '`mix test --stale`, `--failed`, `--slowest`', docs: `${HEX}/mix/Mix.Tasks.Test.html` },
    gdscript: { construct: 'preload', form: 'The static `preload` graph from the changed scripts to the suites that load them', docs: 'https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_basics.html#preload' },
    javascript: { construct: '--only-changed', form: '`--only-changed`, `--last-failed`', docs: `${PW}/test-cli` },
  },
  split: {
    elixir: { construct: '--partitions', form: '`mix test --partitions N` with `MIX_TEST_PARTITION`', docs: `${HEX}/mix/Mix.Tasks.Test.html` },
    gdscript: { construct: 'shard script', form: "The project's shard script, fed measured times longest first", docs: `${GD}/advanced_testing/cmd/` },
    javascript: { construct: '--shard', form: '`--shard=i/n`', docs: `${PW}/test-sharding` },
  },
  run: {
    elixir: { construct: 'ExUnit.configure(exclude:', form: 'Every test runs; one that needs a service carries its own tag, which `ExUnit.configure(exclude: ...)` leaves out locally and CI includes', docs: `${HEX}/ex_unit/ExUnit.html#configure/1` },
    gdscript: { construct: 'do_skip', form: 'Every case runs: no `do_skip`, and no prefix that hides a `test_` function', docs: `${GD}/testing/test-case/` },
    javascript: { construct: 'test.skip(condition', form: 'A case that does not apply to a project skips itself at run time with a reason (`test.skip(condition, reason)`)', docs: `${PW}/api/class-test#test-skip` },
  },
  lean: {
    elixir: { construct: 'ExUnit.Case', form: 'A plain `ExUnit.Case` for pure logic, with no endpoint, Repo or app boot', docs: `${HEX}/ex_unit/ExUnit.Case.html` },
    gdscript: { construct: '--headless', form: 'Run suites that need no display under `--headless`, with no Xvfb', docs: 'https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html' },
    javascript: { construct: 'browser.newContext()', form: 'One browser per worker and a fresh `browser.newContext()` per test; `webServer` starts the app once', docs: `${PW}/browser-contexts` },
  },
  ticks: {
    elixir: { construct: 'assert_receive', form: 'Assert on the state the process reports (`assert_receive`), not on elapsed time', docs: `${HEX}/ex_unit/ExUnit.Assertions.html#assert_receive/3` },
    gdscript: { construct: 'simulate_frames', form: 'Advance a counted number of ticks with `simulate_frames`, then assert on the game state, not on frames drawn, pixels or wall time', docs: `${GD}/advanced_testing/sceneRunner/` },
    javascript: { construct: 'page.clock', form: 'Step the game with `page.clock` and assert on the state it exposes (`expect.poll`), not on pixels or frame timing', docs: `${PW}/clock` },
  },
  memory: {
    elixir: { construct: 'start_supervised!', form: 'Start processes with `start_supervised!` so ExUnit stops them after the test; keep the data small', docs: `${HEX}/ex_unit/ExUnit.Callbacks.html#start_supervised!/2` },
    gdscript: { construct: 'auto_free()', form: 'Wrap every object the case creates in `auto_free()`; keep the data small', docs: `${GD}/testing/test-case/` },
    javascript: { construct: 'context.close()', form: 'Close what the test opens (`await context.close()`), a fresh `browser.newContext()` per test, and keep the data small', docs: `${PW}/browser-contexts` },
  },
  approx: {
    elixir: { construct: 'assert_in_delta', form: '`assert_in_delta actual, expected, delta`', docs: `${HEX}/ex_unit/ExUnit.Assertions.html#assert_in_delta/4` },
    gdscript: { construct: 'is_equal_approx', form: '`assert_float(x).is_equal_approx(expected, approx)`', docs: `${GD}/testing/assert-float/` },
    javascript: { construct: 'toBeCloseTo', form: '`expect(x).toBeCloseTo(expected, digits)`', docs: `${PW}/api/class-genericassertions#generic-assertions-to-be-close-to` },
  },
  order: {
    elixir: { construct: 'Enum.sort', form: 'Sort both sides with `Enum.sort/1`, compare as a `MapSet`, or add `order_by` to the query', docs: `${HEX}/elixir/Enum.html#sort/1` },
    gdscript: { construct: 'contains_exactly_in_any_order', form: '`assert_array(x).contains_exactly_in_any_order([...])`', docs: `${GD}/testing/assert-array/` },
    javascript: { construct: '.sort()', form: 'Sort the listing with `.sort()` before comparing it with a sorted literal', docs: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort' },
  },
  port: {
    elixir: { construct: 'port: 0', form: 'Listen on `port: 0` and read the port the OS chose (`:inet.port/1`, or the server\'s own listener info)', docs: 'https://www.erlang.org/doc/apps/kernel/gen_tcp.html#listen/2' },
    gdscript: { construct: 'get_local_port()', form: 'Listen on port 0 and read the chosen port with `get_local_port()`', docs: 'https://docs.godotengine.org/en/stable/classes/class_tcpserver.html#class-tcpserver-method-get-local-port' },
    javascript: { construct: 'testInfo.parallelIndex', form: 'A port derived from `testInfo.parallelIndex`, or `listen(0)` and the port the server reports; pages reach the app through `baseURL`', docs: `${PW}/api/class-testinfo#test-info-parallel-index` },
  },
  // What a test changes, undone when it ends, so a second run or the next test starts clean (docs/FLAKINESS.md 4).
  teardown: {
    elixir: { construct: 'on_exit', form: 'Undo what the test changes in an `on_exit` callback, and start processes with `start_supervised!` so they stop with the test', docs: `${HEX}/ex_unit/ExUnit.Callbacks.html#on_exit/2` },
    gdscript: { construct: 'after_test()', form: 'Undo what the case changes in `after_test()`, and `auto_free()` the nodes it creates', docs: `${GD}/testing/hooks/` },
    javascript: { construct: 'await use(', form: 'A fixture that undoes its change after `await use(value)`, so each test gets it fresh', docs: `${PW}/test-fixtures` },
  },
  // A worker pool sized from the host's cores runs on a CPU quota throttled in every period (docs/FLAKINESS.md 14.5).
  cores: {
    elixir: { construct: 'max_cases', form: 'Leave `max_cases` at its default, which follows the schedulers online and so the CPU quota; take no value from `System.schedulers/0` and write none by hand above the quota', docs: `${HEX}/ex_unit/ExUnit.html#configure/1` },
    gdscript: { construct: 'OS.get_processor_count()', form: 'Size thread pools from a project setting, not from `OS.get_processor_count()`, which counts the host\'s cores under a quota', docs: 'https://docs.godotengine.org/en/stable/classes/class_os.html#class-os-method-get-processor-count' },
    javascript: { construct: 'workers:', form: 'A number for `workers:` in playwright.config, never a percentage or the default (half of `os.cpus().length`); in Node code, `os.availableParallelism()` in place of `os.cpus().length`', docs: `${PW}/test-parallel#limit-workers` },
  },
  quarantine: {
    elixir: { construct: '@tag quarantine:', form: 'A test that may not block the gate yet carries `@tag quarantine: "<ticket> until YYYY-MM-DD"`; it keeps running and is still recorded', docs: `${HEX}/ex_unit/ExUnit.Case.html#module-tags` },
    gdscript: { construct: '`ticket:` and `until:', form: 'GdUnit4 has no tags: list the case under `quarantine:` in the suite config with `test:`, `ticket:` and `until:`', docs: `${GD}/testing/test-case/` },
    javascript: { construct: "annotation: { type: 'quarantine'", form: "A test that may not block the gate yet carries `tag: '@quarantine'` and `annotation: { type: 'quarantine', description: '<ticket> until YYYY-MM-DD' }`", docs: `${PW}/test-annotations` },
  },
  retries: {
    elixir: { construct: '--repeat-until-failure', form: 'ExUnit has no retries: a flaky test fails the run, and `mix test --repeat-until-failure` reruns it until it fails again', docs: `${HEX}/mix/Mix.Tasks.Test.html` },
    gdscript: { construct: 'flaky_check_enable', form: 'Leave `gdunit4/settings/test/flaky_check_enable` off in the gate, so a case that fails once fails the run', docs: `${GD}/first_steps/settings/` },
    javascript: { construct: '--fail-on-flaky-tests', form: 'Keep `retries: 0` in the gate run, or run it with `--fail-on-flaky-tests` so a pass on a retry still fails', docs: `${PW}/test-retries` },
  },
}

/** Which need each rule's fix answers, per language. */
export const RULE_NEED: Record<string, Partial<Record<Lang, Need>>> = {
  'serial-only': { elixir: 'parallel', gdscript: 'parallel', javascript: 'parallel' },
  'global-state': { elixir: 'restore', gdscript: 'restore', javascript: 'restore' },
  sleep: { elixir: 'wait', gdscript: 'wait', javascript: 'wait' },
  'wall-clock': { elixir: 'time', gdscript: 'time', javascript: 'time' },
  'unseeded-random': { elixir: 'seed', gdscript: 'seed', javascript: 'seed' },
  'fs-outside-tmp': { elixir: 'tmp', gdscript: 'tmp', javascript: 'tmp' },
  network: { elixir: 'fake', gdscript: 'fake', javascript: 'fake' },
  subprocess: { elixir: 'process', gdscript: 'process', javascript: 'process' },
  'shared-setup': { elixir: 'data', gdscript: 'data', javascript: 'data' },
  'no-assert': { elixir: 'check', gdscript: 'check', javascript: 'check' },
  'weak-assert': { elixir: 'check', gdscript: 'check', javascript: 'check' },
  'generated-count': { elixir: 'once', gdscript: 'params', javascript: 'once' },
  'layer-reason': { gdscript: 'reason', javascript: 'reason' },
  'layer-import': { elixir: 'reason', gdscript: 'reason', javascript: 'fake' },
  'change-detector': { elixir: 'check', gdscript: 'check', javascript: 'check' },
  skipped: { elixir: 'run', gdscript: 'run', javascript: 'run' },
  'float-equality': { elixir: 'approx', gdscript: 'approx', javascript: 'approx' },
  'unordered-assert': { elixir: 'order', gdscript: 'order', javascript: 'order' },
  'fixed-port': { elixir: 'port', gdscript: 'port', javascript: 'port' },
  'tight-timeout': { elixir: 'wait', gdscript: 'wait', javascript: 'wait' },
  'racy-assert': { elixir: 'wait', gdscript: 'wait', javascript: 'wait' },
  quarantine: { elixir: 'quarantine', gdscript: 'quarantine', javascript: 'quarantine' },
  'retry-enabled': { elixir: 'retries', gdscript: 'retries', javascript: 'retries' },
}

/** The idiom a rule's fix names for a language. */
export function idiom(rule: string, lang: Lang): Idiom {
  const need = RULE_NEED[rule]?.[lang]
  if (!need) throw new Error(`no idiom for ${rule} in ${lang}`)
  return IDIOMS[need][lang]
}

/** Every construct listed for a language, in any need. */
export function constructs(lang: Lang): Set<string> {
  return new Set(Object.values(IDIOMS).map((row) => row[lang].construct))
}
