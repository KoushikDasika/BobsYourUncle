import type { Node } from '../lang/treesitter.js'
import { asserts, callsIn, copiedConstants, copiedMessage, fileCalls, layerViolations, literalCount, mentions, num, report, strings, taintedNames } from './common.js'
import { descendants, hooks, stringValue, testCases, type Call } from './syntax.js'
import type { Report, RuleContext, RuleImpl } from './types.js'

/** GdUnit4 rules. Files are GDScript test suites (`extends GdUnitTestSuite`) and their helpers. */

const set = (...xs: string[]) => new Set(xs)

function rule(id: string, check: (ctx: RuleContext) => Report[], valid: RuleImpl['valid'], invalid: RuleImpl['invalid']): RuleImpl {
  return { rule: id, lang: 'gdscript', check, valid, invalid }
}

const has = (file: RuleContext['file'], names: Set<string>) => fileCalls(file).filter((c) => names.has(c.callee) || names.has(`*.${c.name}`))

/** Assignments (`x = v`, `x += v`) under a node, with the assigned target's text. */
function assignments(node: Node): { target: string; node: Node }[] {
  return descendants(node, (n) => n.type === 'assignment' || n.type === 'augmented_assignment').map((n) => ({ target: (n.childForFieldName('left') ?? n.namedChildren[0])!.text.replace(/\s+/g, ''), node: n }))
}

const MUTATORS = new Set(['append', 'append_array', 'push_back', 'push_front', 'pop_back', 'pop_front', 'clear', 'erase', 'insert', 'remove_at', 'resize', 'sort', 'sort_custom', 'reverse', 'merge', 'fill', 'assign'])

function memberVars(root: Node): Set<string> {
  const out = new Set<string>()
  for (const n of root.namedChildren) if (n?.type === 'variable_statement') out.add(n.childForFieldName('name')?.text ?? '')
  out.delete('')
  return out
}

const serialOnly = rule(
  'serial-only',
  ({ file }) => {
    const members = memberVars(file.root)
    if (!members.size) return []
    const reset = new Set<string>()
    for (const h of hooks(file, ['before_test', 'after_test'])) for (const a of assignments(h.body)) reset.add(a.target)
    const out: Report[] = []
    for (const t of testCases(file)) {
      const writes = [
        ...assignments(t.body).map((a) => ({ name: a.target, node: a.node })),
        ...callsIn(file, t.body)
          .filter((c) => MUTATORS.has(c.name) && members.has(c.receiver))
          .map((c) => ({ name: c.receiver, node: c.node })),
      ]
      const seen = new Set<string>()
      for (const w of writes) {
        if (!members.has(w.name) || reset.has(w.name) || seen.has(w.name)) continue
        seen.add(w.name)
        out.push(report(w.node, `Case \`${t.name}\` changes \`${w.name}\`, a member variable no \`before_test()\` resets, so later cases depend on the order.`, `Reset \`${w.name}\` in \`before_test()\` so each case starts from the same state, whatever the order.`, `${t.name}:${w.name}`))
      }
    }
    return out
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\nvar _cart: Array\n\n\nfunc before_test() -> void:\n\t_cart = []\n\n\nfunc test_adds_an_item() -> void:\n\t_cart.append("apple")\n\tassert_array(_cart).has_size(1)\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\nvar _cart: Array = []\n\n\nfunc test_adds_an_item() -> void:\n\t_cart.append("apple")\n\tassert_array(_cart).has_size(1)\n',
      errors: [{ line: 7, message: 'Case `test_adds_an_item` changes `_cart`, a member variable no `before_test()` resets, so later cases depend on the order.' }],
    },
  ],
)

const ENGINE_WIDE = /^(Engine|ProjectSettings|InputMap|Input|PhysicsServer[23]D|RenderingServer|AudioServer)\./
const GLOBAL_CALLS = set('InputMap.add_action', 'InputMap.action_add_event', 'InputMap.action_erase_event', 'InputMap.action_erase_events', 'InputMap.erase_action', 'ProjectSettings.set_setting', 'ProjectSettings.set', 'ProjectSettings.clear')
const RESTORE_FIX = (what: string) => `Restore ${what} in \`after_test()\`, or pass the value into the code under test instead.`

function restoredTargets(file: RuleContext['file']): { assigned: Set<string>; calls: Set<string> } {
  const assigned = new Set<string>()
  const called = new Set<string>()
  for (const h of hooks(file, ['after_test', 'after'])) {
    for (const a of assignments(h.body)) assigned.add(a.target)
    for (const c of callsIn(file, h.body)) called.add(`${c.receiver}.${c.name}:${c.args[0]?.text ?? ''}`).add(c.receiver)
  }
  return { assigned, calls: called }
}

/** Names bound to a `load()`ed or `preload()`ed Resource, not duplicated. */
function loadedResources(root: Node): Set<string> {
  const out = new Set<string>()
  for (const n of descendants(root, (x) => x.type === 'variable_statement' || x.type === 'const_statement')) {
    const v = n.childForFieldName('value')
    const name = n.childForFieldName('name')?.text
    if (!v || !name || /duplicate\(/.test(v.text)) continue
    const m = /^(pre)?load\(\s*"([^"]+)"\s*\)/.exec(v.text)
    if (m && /\.(tres|res)$/.test(m[2])) out.add(name)
  }
  return out
}

const globalState = rule(
  'global-state',
  ({ file, index }) => {
    const restored = restoredTargets(file)
    const resources = loadedResources(file.root)
    const after = new Set(hooks(file, ['after_test', 'after']).map((h) => h.node.id))
    const out: Report[] = []
    for (const a of assignments(file.root)) {
      if ([...after].some((id) => insideId(a.node, id))) continue
      const head = a.target.split('.')[0]
      if (a.target.includes('.') && ENGINE_WIDE.test(a.target) && !restored.assigned.has(a.target)) out.push(report(a.node, `\`${a.target}\` is engine-wide and this suite never restores it.`, RESTORE_FIX(`\`${a.target}\``)))
      else if (a.target.includes('.') && index.autoloads.has(head) && !restored.assigned.has(a.target)) out.push(report(a.node, `\`${head}\` is an autoload: this write leaks into every later case.`, RESTORE_FIX(`\`${a.target}\``)))
      else if (a.target.includes('.') && resources.has(head)) out.push(report(a.node, `\`${head}\` is a loaded Resource: Godot caches and shares it, so this change leaks into every later case.`, 'Call `duplicate()` on it before changing it, or restore the value in `after_test()`.'))
    }
    for (const c of fileCalls(file)) {
      if (!GLOBAL_CALLS.has(c.callee) || [...after].some((id) => insideId(c.node, id))) continue
      const undone = c.receiver === 'InputMap' ? restored.calls.has('InputMap') : restored.calls.has(`${c.receiver}.${c.name}:${c.args[0]?.text ?? ''}`)
      if (!undone) out.push(report(c.node, `\`${c.callee}\` changes project-wide state and this suite never restores it.`, RESTORE_FIX('it')))
    }
    return out
  },
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc after_test() -> void:\n\tEngine.time_scale = 1.0\n\n\nfunc test_slow_motion_halves_speed() -> void:\n\tEngine.time_scale = 0.5\n\tassert_float(Ride.new().speed()).is_equal(5.0)\n' },
    { code: 'extends GdUnitTestSuite\n\nconst Stats = preload("res://data/stats.tres")\n\n\nfunc test_boost_raises_speed() -> void:\n\tvar stats = Stats.duplicate()\n\tstats.speed = 12.0\n\tassert_float(stats.speed).is_equal(12.0)\n' },
  ],
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_slow_motion_halves_speed() -> void:\n\tEngine.time_scale = 0.5\n\tassert_float(Ride.new().speed()).is_equal(5.0)\n', errors: [{ line: 5, message: '`Engine.time_scale` is engine-wide and this suite never restores it.' }] },
    {
      code: 'extends GdUnitTestSuite\n\nconst Stats = preload("res://data/stats.tres")\n\n\nfunc test_boost_raises_speed() -> void:\n\tStats.speed = 12.0\n\tassert_float(Stats.speed).is_equal(12.0)\n',
      errors: [{ line: 7, message: '`Stats` is a loaded Resource: Godot caches and shares it, so this change leaks into every later case.' }],
    },
  ],
)

function insideId(node: Node, id: number): boolean {
  for (let p: Node | null = node; p; p = p.parent) if (p.id === id) return true
  return false
}

const sleep = rule(
  'sleep',
  ({ file }) =>
    has(file, set('*.create_timer', 'create_timer', 'await_millis', 'OS.delay_msec', 'OS.delay_usec')).map((c) =>
      report(c.node, `\`${c.callee}\` waits a fixed time instead of for the event.`, 'Wait for the signal with `await_signal_on`, or advance a fixed number of frames with `simulate_frames` on the scene runner.'),
    ),
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar runner := scene_runner("res://scenes/door.tscn")\n\trunner.invoke("open")\n\tawait runner.await_signal("opened")\n\tassert_bool(runner.get_property("is_open")).is_true()\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar door = auto_free(Door.new())\n\tdoor.open()\n\tawait get_tree().create_timer(0.5).timeout\n\tassert_bool(door.is_open).is_true()\n',
      errors: [{ line: 7, message: '`get_tree().create_timer` waits a fixed time instead of for the event.' }],
    },
  ],
)

const CLOCK = set(
  'Time.get_unix_time_from_system',
  'Time.get_datetime_dict_from_system',
  'Time.get_datetime_string_from_system',
  'Time.get_date_dict_from_system',
  'Time.get_date_string_from_system',
  'Time.get_time_dict_from_system',
  'Time.get_time_string_from_system',
  'OS.get_unix_time',
  'OS.get_system_time_secs',
)

const wallClock = rule(
  'wall-clock',
  ({ file }) => has(file, CLOCK).map((c) => report(c.node, `\`${c.callee}\` reads the real clock, so the result depends on when the case runs.`, 'Drive time in fixed steps: pass the delta in, or advance the scene with `simulate_frames`.')),
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_cooldown_expires() -> void:\n\tvar gun = Gun.new()\n\tgun.fire()\n\tgun.tick(0.6)\n\tassert_bool(gun.ready()).is_true()\n' }],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_cooldown_expires() -> void:\n\tvar gun = Gun.new()\n\tgun.fire_at(Time.get_unix_time_from_system())\n\tassert_bool(gun.ready()).is_false()\n',
      errors: [{ line: 6, message: '`Time.get_unix_time_from_system` reads the real clock, so the result depends on when the case runs.' }],
    },
  ],
)

const RANDOM = set('randi', 'randf', 'randf_range', 'randi_range', 'randfn', 'randomize', '*.pick_random', '*.shuffle')

const unseededRandom = rule(
  'unseeded-random',
  ({ file }) => {
    if (fileCalls(file).some((c) => c.callee === 'seed')) return []
    const out = has(file, RANDOM).map((c) => report(c.node, `\`${c.callee}\` uses the global generator without a seed, so a failure cannot be replayed.`, 'Pass in a `RandomNumberGenerator` with a fixed `seed`, or call `seed(42)` in `before_test()`.'))
    const seeded = new Set(assignments(file.root).filter((a) => a.target.endsWith('.seed')).map((a) => a.target.split('.')[0]))
    for (const n of descendants(file.root, (x) => x.type === 'variable_statement')) {
      const name = n.childForFieldName('name')?.text ?? ''
      if (/^RandomNumberGenerator\.new\(\)/.test(n.childForFieldName('value')?.text ?? '') && !seeded.has(name)) out.push(report(n, `\`${name}\` is a \`RandomNumberGenerator\` that never gets a seed.`, `Set \`${name}.seed\` to a fixed value so the \`RandomNumberGenerator\` gives the same values on each run.`))
    }
    return out
  },
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_loot_roll_is_in_range() -> void:\n\tvar rng := RandomNumberGenerator.new()\n\trng.seed = 42\n\tassert_int(Loot.roll(rng)).is_between(1, 6)\n' }],
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_loot_roll_is_in_range() -> void:\n\tassert_int(Loot.roll_value(randi() % 6)).is_between(1, 6)\n', errors: [{ line: 5, message: '`randi` uses the global generator without a seed, so a failure cannot be replayed.' }] }],
)

const DIR_WRITES = new Set(['make_dir', 'make_dir_recursive', 'make_dir_absolute', 'make_dir_recursive_absolute', 'remove', 'remove_absolute', 'rename', 'rename_absolute', 'copy', 'copy_absolute'])

function writeTargets(file: RuleContext['file']): { call: Call; target: Node | undefined }[] {
  const dirs = taintedNames(file, ['DirAccess'])
  dirs.delete('DirAccess')
  const out: { call: Call; target: Node | undefined }[] = []
  for (const c of fileCalls(file)) {
    if (c.callee === 'FileAccess.open' && /WRITE/.test(c.args[1]?.text ?? '')) out.push({ call: c, target: c.args[0] })
    else if (c.callee === 'ResourceSaver.save') out.push({ call: c, target: c.args[1] })
    else if ((c.receiver === 'DirAccess' || dirs.has(c.receiver)) && DIR_WRITES.has(c.name)) out.push({ call: c, target: c.name.startsWith('copy') || c.name.startsWith('rename') ? c.args[1] : c.args[0] })
  }
  return out
}

const fsOutsideTmp = rule(
  'fs-outside-tmp',
  ({ file, options }) => {
    const tmp = taintedNames(file, strings(options, 'tmp', ['create_temp_dir']))
    return writeTargets(file)
      .filter(({ target }) => target && !([...tmp].some((t) => mentions(target.text, t)) || /^"user:\/\/tmp\//.test(target.text)))
      .map(({ call }) => report(call.node, `\`${call.callee}\` touches files outside \`create_temp_dir()\`, which every case and shard shares.`, 'Write under the path `create_temp_dir()` returns; GdUnit4 removes it with `clean_temp_dir()`.'))
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_save_round_trips() -> void:\n\tvar dir := create_temp_dir("saves")\n\tvar file := FileAccess.open(dir + "/slot1.json", FileAccess.WRITE)\n\tfile.store_string("{}")\n\tfile.close()\n\tassert_file(dir + "/slot1.json").exists()\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_save_round_trips() -> void:\n\tvar file := FileAccess.open("user://slot1.json", FileAccess.WRITE)\n\tfile.store_string("{}")\n\tfile.close()\n\tassert_file("user://slot1.json").exists()\n',
      errors: [{ line: 5, message: '`FileAccess.open` touches files outside `create_temp_dir()`, which every case and shard shares.' }],
    },
  ],
)

const network = rule(
  'network',
  ({ file }) =>
    fileCalls(file)
      .filter((c) => c.name === 'new' && ['HTTPRequest', 'HTTPClient', 'StreamPeerTCP', 'TCPServer', 'WebSocketPeer', 'PacketPeerUDP', 'ENetMultiplayerPeer'].includes(c.receiver))
      .map((c) => report(c.node, `\`${c.callee}()\` sets up a real network connection in the case.`, 'Put the request behind an object the code receives, and replace it with `mock()` in the case.')),
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_leaderboard_shows_scores() -> void:\n\tvar client = mock(ScoreClient)\n\tdo_return([10, 7]).on(client).fetch_scores()\n\tassert_array(Leaderboard.new(client).rows()).has_size(2)\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_leaderboard_shows_scores() -> void:\n\tvar http = auto_free(HTTPRequest.new())\n\tadd_child(http)\n\tassert_array(Leaderboard.new(http).rows()).has_size(2)\n',
      errors: [{ line: 5, message: '`HTTPRequest.new()` sets up a real network connection in the case.' }],
    },
  ],
)

const subprocess = rule(
  'subprocess',
  ({ file }) =>
    has(file, set('OS.execute', 'OS.execute_with_pipe', 'OS.create_process', 'OS.create_instance', 'OS.shell_open', 'OS.kill')).map((c) =>
      report(c.node, `\`${c.callee}\` starts an OS process, which costs far more than the logic under test.`, 'Put the call behind an object the code receives and replace it with `mock()`; run the real command in one slower case.'),
    ),
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_export_calls_the_packer() -> void:\n\tvar packer = mock(Packer)\n\tExporter.new(packer).export_build()\n\tverify(packer, 1).pack()\n' }],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_export_calls_the_packer() -> void:\n\tvar output := []\n\tOS.execute("zip", ["-r", "build.zip", "build"], output)\n\tassert_array(output).is_not_empty()\n',
      errors: [{ line: 6, message: '`OS.execute` starts an OS process, which costs far more than the logic under test.' }],
    },
  ],
)

function buildsObjects(c: Call): boolean {
  return (c.name === 'new' && /^[A-Z]/.test(c.receiver)) || ['instantiate', 'add_child'].includes(c.name) || ['auto_free', 'scene_runner'].includes(c.callee) || c.callee === 'FileAccess.open' || ((c.callee === 'load' || c.callee === 'preload') && /\.t?scn"$/.test(c.args[0]?.text ?? ''))
}

const sharedSetup = rule(
  'shared-setup',
  ({ file }) =>
    hooks(file, ['before']).flatMap((h) => {
      const c = callsIn(file, h.body).find(buildsObjects)
      return c ? [report(h.node, `\`before()\` builds \`${c.callee}()\` once for the whole suite, so each case starts from what the last one left.`, 'Build fresh objects in `before_test()` with a builder function; keep `before()` for read-only arrays and dictionaries.')] : []
    }),
  [
    {
      code: 'extends GdUnitTestSuite\n\nvar _table: Dictionary\n\n\nfunc before() -> void:\n\t_table = Balance.payout_table(5)\n\n\nfunc test_first_place_pays_most() -> void:\n\tassert_int(_table[1]).is_greater(_table[2])\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\nvar _ride\n\n\nfunc before() -> void:\n\t_ride = Ride.new()\n\n\nfunc test_boost_raises_speed() -> void:\n\t_ride.boost()\n\tassert_float(_ride.speed).is_greater(10.0)\n',
      errors: [{ line: 6, message: '`before()` builds `Ride.new()` once for the whole suite, so each case starts from what the last one left.' }],
    },
  ],
)

// `assert_*` counts on any receiver: a shared helper often takes the suite and calls `suite.assert_int(...)`.
const isAssert = (c: Call) => /^assert_/.test(c.name) || (c.receiver === '' && (c.name === 'fail' || c.name === 'verify' || c.name === 'verify_no_interactions' || c.name === 'verify_no_more_interactions'))

const noAssert = rule(
  'no-assert',
  ({ file, index, options }) =>
    testCases(file)
      .filter((t) => !asserts(file, t.body, index, isAssert, strings(options, 'assertions')))
      .map((t) => {
        const prints = callsIn(file, t.body).some((c) => c.callee === 'print' || c.callee === 'prints' || c.callee === 'print_debug')
        return report(t.node, `Case \`${t.name}\` runs the code but checks nothing${prints ? '; it only prints' : ''}.`, 'Check the value with a typed assert: `assert_int(score).is_equal(3)` or `assert_that()`.', t.name)
      }),
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_score_adds_up() -> void:\n\tassert_int(Score.total([1, 2])).is_equal(3)\n' },
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_score_adds_up() -> void:\n\t_check_total([1, 2], 3)\n\n\nfunc _check_total(parts: Array, expected: int) -> void:\n\tassert_int(Score.total(parts)).is_equal(expected)\n' },
  ],
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_score_adds_up() -> void:\n\tprint(Score.total([1, 2]))\n', errors: [{ line: 4, message: 'Case `test_score_adds_up` runs the code but checks nothing; it only prints.' }] }],
)

/** The matcher names chained on a bare `assert_*(...)` call: `assert_that(x).is_not_null()` gives `is_not_null`. */
function matchers(c: Call): string[] {
  const parent = c.node.parent
  if (!parent || parent.type !== 'attribute') return []
  return (parent.namedChildren as Node[]).filter((n) => n.type === 'attribute_call').map((n) => n.namedChildren[0]?.text ?? '')
}

const WEAK = new Set(['is_not_null', 'is_not_empty'])

const weakAssert = rule(
  'weak-assert',
  ({ file }) =>
    testCases(file).flatMap((t) => {
      const as = callsIn(file, t.body).filter((c) => c.receiver === '' && /^assert_/.test(c.name))
      const ms = as.map(matchers)
      return as.length && ms.every((m) => m.length > 0 && m.every((x) => WEAK.has(x))) ? [report(t.node, `Every assertion in \`${t.name}\` only checks that a value exists (\`${ms[0].join('().')}()\`), so most wrong answers pass.`, 'Assert the value itself: `assert_int(ride.score).is_equal(120)`, or `assert_that()` with `is_equal`.', t.name)] : []
    }),
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_ride_has_a_boss() -> void:\n\tassert_str(Ride.new().boss_name()).is_equal("Warden")\n' }],
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_ride_has_a_boss() -> void:\n\tassert_that(Ride.new().boss()).is_not_null()\n', errors: [{ line: 4, message: 'Every assertion in `test_ride_has_a_boss` only checks that a value exists (`is_not_null()`), so most wrong answers pass.' }] }],
)

/**
 * Rows a case checks through literal loops: each loop over a literal array, or
 * a `range()` of at most `maxRows`, is a dimension. Nested dimensions multiply,
 * siblings add. Longer loops are steps (frames, ticks), not rows: they are
 * looked through, not counted. Null when a dimension's bound is not literal.
 */
function loopRows(body: Node, maxRows: number): { count: number; expr: string } | null {
  const terms: { count: number; expr: string }[] = []
  for (const f of descendants(body, (n) => n.type === 'for_statement').filter((f) => outermost(f, body))) {
    const right = f.childForFieldName('right')
    const n = right?.type === 'integer' ? Number(right.text) : literalCount(right)
    const inner = f.childForFieldName('body')
    const sub = inner ? loopRows(inner, maxRows) : { count: 0, expr: '' }
    if (!sub) return null
    if (n !== null && n <= maxRows) {
      const wrapped = sub.expr.includes('+') ? `(${sub.expr})` : sub.expr
      terms.push(sub.count > 0 ? { count: n * sub.count, expr: `${n} × ${wrapped}` } : { count: n, expr: `${n}` })
    } else if (n === null && right?.type !== 'identifier' && right?.type !== 'attribute' && right?.type !== 'call') return null
    else if (sub.count > 0) terms.push(sub)
  }
  return { count: terms.reduce((a, t) => a + t.count, 0), expr: terms.map((t) => t.expr).join(' + ') }
}

function outermost(f: Node, body: Node): boolean {
  for (let p = f.parent; p && p.id !== body.id; p = p.parent) if (p.type === 'for_statement') return false
  return true
}

const generatedCount = rule(
  'generated-count',
  ({ file, options }) => {
    const max = num(options, 'max', 10)
    const maxRows = num(options, 'max_rows', 32)
    return testCases(file).flatMap((t) => {
      const r = loopRows(t.body, maxRows)
      return r && r.count > max ? [report(t.node, `Case \`${t.name}\` checks ${r.count} rows of literal loops (${r.expr}) inside one case.`, 'Split the rows into cases with `test_parameters`, so each one reports, shards and shows in the ledger on its own.', t.name, r.count)] : []
    })
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_every_stage_has_a_boss(stage: int, test_parameters := [[0], [1], [2]]) -> void:\n\tassert_str(Ride.new().boss_name(stage)).is_not_empty()\n',
    },
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_boss_stays_in_bounds() -> void:\n\tfor stage in range(2):\n\t\tvar ride = Ride.new()\n\t\tfor frame in range(600):\n\t\t\tride.step(1.0 / 60.0)\n\t\t\tassert_float(ride.boss_x).is_between(-6.0, 6.0)\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_gap_is_reachable() -> void:\n\tfor stage in range(3):\n\t\tfor biker in range(5):\n\t\t\tfor pattern in range(4):\n\t\t\t\tassert_bool(Ride.gap_reachable(stage, biker, pattern)).is_true()\n',
      errors: [{ line: 4, message: 'Case `test_gap_is_reachable` checks 60 rows of literal loops (3 × 5 × 4) inside one case.' }],
    },
  ],
)

const SCENE = (c: Call) => ((c.callee === 'load' || c.callee === 'preload') && /\.t?scn"$/.test(c.args[0]?.text ?? '')) || c.callee === 'scene_runner' || c.name === 'instantiate'

const layerReason = rule(
  'layer-reason',
  ({ file, options }) => {
    const unit = strings(options, 'unit', ['unit'])
    const inUnit = file.layer ? unit.includes(file.layer) : /(^|\/)unit\//.test(file.path)
    if (!inUnit) return []
    const c = fileCalls(file).find(SCENE)
    return c ? [report(c.node, `This unit suite loads a scene (\`${c.node.text.split('\n')[0]}\`), which makes it an integration test.`, 'Move it to `tests/integration`, or test the script on plain objects without the scene.')] : []
  },
  [{ code: 'extends GdUnitTestSuite\n\nconst Ride = preload("res://scripts/core/ride.gd")\n\n\nfunc test_boost_raises_speed() -> void:\n\tvar ride = Ride.new()\n\tride.boost()\n\tassert_float(ride.speed).is_greater(10.0)\n' }],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_boost_raises_speed() -> void:\n\tvar runner := scene_runner("res://scenes/ride.tscn")\n\trunner.invoke("boost")\n\tassert_float(runner.get_property("speed")).is_greater(10.0)\n',
      errors: [{ line: 5, message: 'This unit suite loads a scene (`scene_runner("res://scenes/ride.tscn")`), which makes it an integration test.' }],
    },
  ],
)

const layerImport = rule(
  'layer-import',
  (ctx) => {
    const direct: { name: string; node: Node }[] = []
    for (const c of fileCalls(ctx.file)) {
      if ((c.callee === 'preload' || c.callee === 'load') && stringValue(c.args[0])) direct.push({ name: stringValue(c.args[0])!, node: c.node })
      else if (/^[A-Z]\w*$/.test(c.receiver)) direct.push({ name: c.receiver, node: c.node })
    }
    for (const n of descendants(ctx.file.root, (x) => x.type === 'extends_statement')) {
      const s = n.namedChildren[0]
      if (s) direct.push({ name: stringValue(s) ?? s.text, node: n })
    }
    const seen = new Set<string>()
    return layerViolations(ctx, direct)
      .filter((v) => !seen.has(v.reached) && seen.add(v.reached))
      .map((v) => report(v.node, `This ${ctx.file.layer} suite reaches \`${v.reached}\`, which the ${ctx.file.layer} layer may not use${v.path.length > 1 ? ` (through ${v.path.slice(0, -1).map((p) => `\`${p}\``).join(', ')})` : ''}.`, `Move it to \`tests/integration\`, or test without \`${v.reached}\`.`, v.reached))
  },
  [{ code: 'extends GdUnitTestSuite\n\nconst Ride = preload("res://scripts/core/ride.gd")\n\n\nfunc test_boost_raises_speed() -> void:\n\tassert_float(Ride.new().speed).is_equal(10.0)\n', layer: 'unit', options: { layers: { unit: ['res://scenes/**'] } } }],
  [
    {
      code: 'extends GdUnitTestSuite\n\nconst Level = preload("res://scenes/level.tscn")\n\n\nfunc test_level_has_a_boss() -> void:\n\tassert_object(Level.instantiate().boss).is_not_null()\n',
      layer: 'unit',
      options: { layers: { unit: ['res://scenes/**'] } },
      errors: [{ line: 3, message: 'This unit suite reaches `res://scenes/level.tscn`, which the unit layer may not use.' }],
    },
  ],
)

const CAR_GD = 'class_name Car\nextends Node\n\nconst MAX_SPEED := 240\n\nvar speed := 0\n\n\nfunc top_speed() -> int:\n\treturn MAX_SPEED\n\n\nfunc accelerate() -> void:\n\tspeed = mini(speed + 20, MAX_SPEED)\n'

/** How a test names a constant of the script it reached: `Car.MAX_SPEED`, or through `preload` for a script with no `class_name`. */
const gdConstant = (via: string, name: string) => (via.startsWith('res://') ? `preload("${via}").${name}` : `${via}.${name}`)

const changeDetector = rule(
  'change-detector',
  (ctx) => copiedConstants(ctx).map((c) => report(c.assertion.node, copiedMessage(c), `Compare with \`${gdConstant(c.via, c.constant.name)}\` in assert_that() so the test follows the constant, or assert the behaviour it sets.`, c.constant.name)),
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_stops_at_top_speed() -> void:\n\tvar car: Car = auto_free(Car.new())\n\tfor i in 50:\n\t\tcar.accelerate()\n\tassert_that(car.speed).is_equal(Car.MAX_SPEED)\n',
      files: { 'scripts/car.gd': CAR_GD },
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_top_speed() -> void:\n\tvar car: Car = auto_free(Car.new())\n\tassert_int(car.top_speed()).is_equal(240)\n',
      files: { 'scripts/car.gd': CAR_GD },
      errors: [{ line: 6, message: '`240` copies `MAX_SPEED` from `scripts/car.gd`: tuning that constant breaks this test though nothing is wrong.' }],
    },
  ],
)

const SKIP_FIX = 'Fix the case or the code and remove `do_skip`; every case is a `test_` function the runner finds.'

const skipped = rule(
  'skipped',
  ({ file }) => {
    const out: Report[] = []
    for (const f of descendants(file.root, (x) => x.type === 'function_definition')) {
      const name = f.childForFieldName('name')
      if (name && /^skip_test/.test(name.text)) out.push(report(name, `\`${name.text}\` is a test the runner never finds: its \`skip_\` prefix hides it.`, SKIP_FIX))
      for (const p of f.childForFieldName('parameters')?.namedChildren ?? []) {
        if (!p || (p.type !== 'default_parameter' && p.type !== 'typed_default_parameter')) continue
        if (p.namedChildren[0]?.text === 'do_skip' && p.namedChildren[p.namedChildren.length - 1]?.type === 'true') out.push(report(p, `\`do_skip = true\` leaves \`${name?.text ?? 'this case'}\` out of every run.`, SKIP_FIX))
      }
    }
    return out
  },
  [{ code: 'extends GdUnitTestSuite\n\n\nfunc test_score_adds() -> void:\n\tassert_int(Score.add(3, 4)).is_equal(7)\n' }],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_score_adds(do_skip := true, skip_reason := "flaky") -> void:\n\tassert_int(Score.add(3, 4)).is_equal(7)\n\n\nfunc skip_test_score_resets() -> void:\n\tassert_int(Score.reset()).is_equal(0)\n',
      errors: [
        { line: 4, message: '`do_skip = true` leaves `test_score_adds` out of every run.' },
        { line: 8, message: '`skip_test_score_resets` is a test the runner never finds: its `skip_` prefix hides it.' },
      ],
    },
  ],
)

export const GDSCRIPT_RULES: RuleImpl[] = [serialOnly, globalState, sleep, wallClock, unseededRandom, fsOutsideTmp, network, subprocess, sharedSetup, noAssert, weakAssert, generatedCount, layerReason, layerImport, changeDetector, skipped]

export const gdscriptIsAssert = isAssert

/** What a GDScript file defines: its `class_name` and its `res://` path under the Godot project root. */
export function gdscriptDefines(file: RuleContext['file'], resPath: string | null): string[] {
  const out: string[] = []
  for (const n of descendants(file.root, (x) => x.type === 'class_name_statement')) {
    const name = n.namedChildren[0]?.text
    if (name) out.push(name)
  }
  if (resPath) out.push(resPath)
  return out
}

