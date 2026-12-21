import type { Node } from '../lang/treesitter.js'
import { asserts, callsIn, copiedConstants, copiedMessage, countingReadings, fileCalls, floatMessage, fractionalFloat, halving, bindablePort, layerViolations, literalCount, localPort, mentions, num, report, strings, taintedNames, tightMessage } from './common.js'
import { calls, descendants, functions, hooks, stringValue, testCases, type Call } from './syntax.js'
import { exact, resolver } from './exact.js'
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

/** The statement that runs after this one: its next sibling, or, at the end of an `if` branch, the statement after the `if`. */
function nextStatement(stmt: Node): Node | null {
  for (let s: Node | null = stmt; s; ) {
    let next = s.nextNamedSibling
    while (next?.type === 'comment') next = next.nextNamedSibling
    if (next) return next.type === 'elif_clause' || next.type === 'else_clause' ? null : next
    const body: Node | null = s.parent
    const branch: Node | null = body?.type === 'body' ? body.parent : null
    if (!branch || !['if_statement', 'elif_clause', 'else_clause'].includes(branch.type)) return null
    s = branch.type === 'if_statement' ? branch : branch.parent
  }
  return null
}

/**
 * `OS.delay_msec(250)` then `await get_tree().process_frame`: a frame stalled
 * on purpose (to test that a slow frame still runs the right game time), and
 * the wait after it is for the frame, not for time.
 */
function deliberateStall(call: Node): boolean {
  const stmt = call.parent?.type === 'expression_statement' ? call.parent : call.parent?.parent?.type === 'expression_statement' ? call.parent.parent : null
  const next = stmt && nextStatement(stmt)
  const awaited = next?.type === 'expression_statement' ? next.namedChildren[0] : null
  return awaited?.type === 'await_expression' && !/\bcreate_timer\b|\bawait_millis\b/.test(awaited.text)
}

const sleep = rule(
  'sleep',
  ({ file }) =>
    has(file, set('*.create_timer', 'create_timer', 'await_millis', 'OS.delay_msec', 'OS.delay_usec'))
      .filter((c) => !(c.receiver === 'OS' && deliberateStall(c.node)))
      .map((c) =>
        report(c.node, `\`${c.callee}\` waits a fixed time instead of for the event.`, 'Wait for the signal with `await_signal_on`, or advance a fixed number of frames with `simulate_frames` on the scene runner.'),
      ),
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar runner := scene_runner("res://scenes/door.tscn")\n\trunner.invoke("open")\n\tawait runner.await_signal("opened")\n\tassert_bool(runner.get_property("is_open")).is_true()\n',
    },
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_a_slow_frame_runs_four_ticks() -> void:\n\tvar main = auto_free(Main.new())\n\tfor frame in range(3):\n\t\tif frame == 1:\n\t\t\t# Stall one frame on purpose.\n\t\t\tOS.delay_msec(250)\n\t\tawait get_tree().process_frame\n\tOS.delay_usec(500)\n\tawait main.ticked\n\tassert_int(main.tick_count).is_equal(12)\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar door = auto_free(Door.new())\n\tdoor.open()\n\tawait get_tree().create_timer(0.5).timeout\n\tassert_bool(door.is_open).is_true()\n',
      errors: [{ line: 7, message: '`get_tree().create_timer` waits a fixed time instead of for the event.' }],
    },
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar door = auto_free(Door.new())\n\tdoor.open()\n\tOS.delay_msec(500)\n\tassert_bool(door.is_open).is_true()\n\tif door.locked:\n\t\tOS.delay_msec(100)\n\telse:\n\t\tawait door.unlocked\n\tOS.delay_msec(100)\n\tawait get_tree().create_timer(0.1).timeout\n',
      errors: [
        { line: 7, message: '`OS.delay_msec` waits a fixed time instead of for the event.' },
        { line: 10, message: '`OS.delay_msec` waits a fixed time instead of for the event.' },
        { line: 13, message: '`OS.delay_msec` waits a fixed time instead of for the event.' },
        { line: 14, message: '`get_tree().create_timer` waits a fixed time instead of for the event.' },
      ],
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
  ({ file }) => {
    const found = has(file, CLOCK)
    const counting = new Set(countingReadings(file, found.map((c) => c.node)))
    return found.filter((c) => counting.has(c.node)).map((c) => report(c.node, `\`${c.callee}\` reads the real clock, so the result depends on when the case runs.`, 'Drive time in fixed steps: pass the delta in, or advance the scene with `simulate_frames`.'))
  },
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_cooldown_expires() -> void:\n\tvar gun = Gun.new()\n\tgun.fire()\n\tgun.tick(0.6)\n\tassert_bool(gun.ready()).is_true()\n' },
    // A reading shifted by an offset is a deadline the code compares with its own clock.
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_old_save_is_stale() -> void:\n\tvar save = SaveGame.new()\n\tsave.written_at = Time.get_unix_time_from_system() - 86400.0\n\tassert_bool(save.is_stale()).is_true()\n' },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_cooldown_expires() -> void:\n\tvar gun = Gun.new()\n\tgun.fire_at(Time.get_unix_time_from_system())\n\tassert_bool(gun.ready()).is_false()\n',
      errors: [{ line: 6, message: '`Time.get_unix_time_from_system` reads the real clock, so the result depends on when the case runs.' }],
    },
  ],
)

const RANDOM = set('randi', 'randf', 'randf_range', 'randi_range', 'randfn', 'randomize', '*.pick_random', '*.shuffle')

const SEED_FROM_RUN = 'an environment variable when it is set, `randi()` otherwise, shown in the failure message. Never a hard-coded seed: it checks the same values on every run'

const unseededRandom = rule(
  'unseeded-random',
  ({ file }) => {
    if (fileCalls(file).some((c) => c.callee === 'seed')) return []
    const seeds = assignments(file.root).filter((a) => a.target.endsWith('.seed'))
    // A call that draws the seed itself is how a run gets a fresh one.
    const drawsSeed = (n: Node) => seeds.some((a) => n.startIndex >= a.node.startIndex && n.endIndex <= a.node.endIndex)
    const out = has(file, RANDOM)
      .filter((c) => !drawsSeed(c.node))
      .map((c) => report(c.node, `\`${c.callee}\` uses the global generator without a seed, so a failure cannot be replayed.`, `Pass in a \`RandomNumberGenerator\` whose \`seed\` comes from the run: ${SEED_FROM_RUN}.`))
    const seeded = new Set(seeds.map((a) => a.target.split('.')[0]))
    for (const n of descendants(file.root, (x) => x.type === 'variable_statement')) {
      const name = n.childForFieldName('name')?.text ?? ''
      if (/^RandomNumberGenerator\.new\(\)/.test(n.childForFieldName('value')?.text ?? '') && !seeded.has(name)) out.push(report(n, `\`${name}\` is a \`RandomNumberGenerator\` that never gets a seed.`, `Set \`${name}.seed\` from the run: ${SEED_FROM_RUN}.`))
    }
    return out
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_loot_roll_is_in_range() -> void:\n\tvar rng := RandomNumberGenerator.new()\n\trng.seed = OS.get_environment("TEST_SEED").to_int() if OS.has_environment("TEST_SEED") else randi()\n\tassert_int(Loot.roll(rng)).override_failure_message("seed %d" % rng.seed).is_between(1, 6)\n',
    },
  ],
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
    else if (c.receiver && /^save_(png|jpg|webp|exr)$/.test(c.name)) out.push({ call: c, target: c.args[0] })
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
      .map(({ call }) => report(call.node, `\`${call.callee}\` touches files outside \`create_temp_dir()\`, which every case in the run shares, and every parallel run that shares its XDG data directory.`, 'Write under the path `create_temp_dir()` returns; GdUnit4 removes it with `clean_temp_dir()`.'))
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_save_round_trips() -> void:\n\tvar dir := create_temp_dir("saves")\n\tvar file := FileAccess.open(dir + "/slot1.json", FileAccess.WRITE)\n\tfile.store_string("{}")\n\tfile.close()\n\tassert_file(dir + "/slot1.json").exists()\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_save_round_trips() -> void:\n\tvar file := FileAccess.open("user://slot1.json", FileAccess.WRITE)\n\tfile.store_string("{}")\n\tfile.close()\n\tassert_file("user://slot1.json").exists()\n',
      errors: [{ line: 5, message: '`FileAccess.open` touches files outside `create_temp_dir()`, which every case in the run shares, and every parallel run that shares its XDG data directory.' }],
    },
    {
      // Into the project itself: a picture for a person to look at, left in res://.
      code: 'extends GdUnitTestSuite\n\n\nfunc test_boss_lineup_is_distinct() -> void:\n\tvar image := Lineup.render()\n\tassert_int(image.save_png("res://reports/boss-lineup.png")).is_equal(OK)\n',
      errors: [{ line: 6, message: '`image.save_png` touches files outside `create_temp_dir()`, which every case in the run shares, and every parallel run that shares its XDG data directory.' }],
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

/** Methods that only read a member: calling them leaves what `before()` built as it was. */
const READS = new Set(['get', 'has', 'has_all', 'keys', 'values', 'size', 'is_empty', 'find', 'rfind', 'count', 'duplicate', 'slice', 'filter', 'map', 'reduce', 'any', 'all', 'front', 'back', 'min', 'max', 'hash', 'begins_with', 'ends_with', 'contains', 'get_class', 'is_class', 'has_method', 'get_node', 'get_children', 'get_child_count', 'is_inside_tree', 'is_queued_for_deletion'])

/** The member a target or receiver starts from: `_ride.partner.speed` and `_table[1]` give `_ride` and `_table`. */
const baseName = (text: string) => /^[A-Za-z_]\w*/.exec(text)?.[0] ?? ''

/** Member variables a case writes: assigned, indexed or through a method that is not a read. Helpers the case calls in this file count too. */
function caseWrites(file: RuleContext['file'], body: Node, members: Set<string>, helpers: Map<string, Node>, seen = new Set<string>()): Set<string> {
  const out = new Set<string>()
  for (const a of assignments(body)) if (members.has(baseName(a.target))) out.add(baseName(a.target))
  for (const c of callsIn(file, body)) {
    if (c.receiver && members.has(baseName(c.receiver)) && !READS.has(c.name)) out.add(baseName(c.receiver))
    const helper = c.receiver === '' ? helpers.get(c.name) : undefined
    if (helper && !seen.has(c.name)) for (const m of caseWrites(file, helper, members, helpers, seen.add(c.name))) out.add(m)
  }
  return out
}

const sharedSetup = rule(
  'shared-setup',
  ({ file }) =>
    hooks(file, ['before']).flatMap((h) => {
      const c = callsIn(file, h.body).find(buildsObjects)
      if (!c) return []
      // What before() built is shared only if a case changes it; members before_test() resets start fresh anyway.
      const reset = new Set(hooks(file, ['before_test']).flatMap((b) => assignments(b.body).map((a) => baseName(a.target))))
      const members = new Set([...memberVars(file.root)].filter((m) => !reset.has(m)))
      const helpers = new Map(functions(file).filter((f) => !/^(test_|before|after)/.test(f.name)).map((f) => [f.name, f.body]))
      const written = testCases(file).some((t) => caseWrites(file, t.body, members, helpers).size > 0)
      return written ? [report(h.node, `\`before()\` builds \`${c.callee}()\` once for the whole suite, so each case starts from what the last one left.`, 'Build fresh objects in `before_test()` with a builder function; keep `before()` for read-only arrays and dictionaries.')] : []
    }),
  [
    {
      code: 'extends GdUnitTestSuite\n\nvar _table: Dictionary\n\n\nfunc before() -> void:\n\t_table = Balance.payout_table(5)\n\n\nfunc test_first_place_pays_most() -> void:\n\tassert_int(_table[1]).is_greater(_table[2])\n',
    },
    {
      // Compute once: before() plays one ride and keeps its records; the cases only read them.
      code: 'extends GdUnitTestSuite\n\nvar records := {}\nvar ending := ""\n\n\nfunc before() -> void:\n\tvar ride = Ride.new()\n\tride.start({}, 42, 0)\n\tfor frame in range(600):\n\t\tride.tick(1.0 / 60.0)\n\t\trecords[frame] = ride.snapshot()\n\tending = ride.state\n\n\nfunc test_the_ride_ends() -> void:\n\tassert_str(ending).is_equal("won")\n\n\nfunc test_every_record_has_health() -> void:\n\tfor frame in records.keys():\n\t\tassert_bool(records[frame].has("health")).is_true()\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\nvar _ride\n\n\nfunc before() -> void:\n\t_ride = Ride.new()\n\n\nfunc test_boost_raises_speed() -> void:\n\t_ride.boost()\n\tassert_float(_ride.speed).is_greater(10.0)\n',
      errors: [{ line: 6, message: '`before()` builds `Ride.new()` once for the whole suite, so each case starts from what the last one left.' }],
    },
    {
      // A helper the case calls changes what before() built.
      code: 'extends GdUnitTestSuite\n\nvar _ride\n\n\nfunc before() -> void:\n\t_ride = Ride.new()\n\n\nfunc test_crash_ends_the_ride() -> void:\n\tcrash()\n\tassert_str(_ride.state).is_equal("over")\n\n\nfunc crash() -> void:\n\t_ride.health = 0\n',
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

/** What generated-count needs to read a loop: the file's array constants, and whether a body asserts. */
interface LoopScope {
  consts: Map<string, number>
  asserting: (body: Node) => boolean
  maxRows: number
}

/** File-level `const NAME := [...]` arrays, by their element count. */
function arrayConsts(root: Node): Map<string, number> {
  const out = new Map<string, number>()
  for (const n of descendants(root, (x) => x.type === 'const_statement')) {
    const name = n.childForFieldName('name')?.text
    const count = literalCount(n.childForFieldName('value'))
    if (name && count !== null && n.childForFieldName('value')?.type === 'array') out.set(name, count)
  }
  return out
}

/** Iterations of a loop's `in` expression: a literal, a constant array, or `range(CONST.size())`. */
function iterations(right: Node | null, consts: Map<string, number>): number | null {
  const n = right?.type === 'integer' ? Number(right.text) : literalCount(right)
  if (n !== null || !right) return n
  if (right.type === 'identifier') return consts.get(right.text) ?? null
  const m = /^range\(\s*([A-Z][A-Z0-9_]*)\.size\(\)\s*\)$/.exec(right.text)
  return m ? (consts.get(m[1]!) ?? null) : null
}

/** `[ride, home_ride]`, `[dashboard.menu, main.touch_controls]`: an array of objects, not of values. */
function objectList(right: Node | null): boolean {
  const items = right?.type === 'array' ? (right.namedChildren as Node[]).filter((c) => c.type !== 'comment') : []
  return items.length > 0 && items.every((c) => (c.type === 'identifier' || c.type === 'attribute') && !/(^|\.)[A-Z][A-Z0-9_]*$/.test(c.text))
}

/** A loop body that is one assertion statement. */
function oneCheck(body: Node, scope: LoopScope): boolean {
  const stmts = (body.namedChildren as Node[]).filter((c) => c.type !== 'comment')
  return stmts.length === 1 && scope.asserting(stmts[0]!)
}

/**
 * Rows a case checks through literal loops: each loop over a literal array or
 * array constant, or a `range()` of at most `maxRows`, is a dimension. Nested
 * dimensions multiply, siblings add. Three kinds of loop are not dimensions
 * and are looked through: longer loops (frames, ticks), loops whose body
 * asserts nothing (they step the game or set up a pair, whatever the bound),
 * and a list of objects checked by one assertion (one property, many nodes).
 * Null when a dimension's bound is not literal.
 */
function loopRows(body: Node, scope: LoopScope): Rows | null {
  const terms: Rows[] = []
  for (const f of descendants(body, (n) => n.type === 'for_statement').filter((f) => outermost(f, body))) {
    const right = f.childForFieldName('right')
    const inner = f.childForFieldName('body')
    if (!inner || !scope.asserting(inner)) continue
    const sub = loopRows(inner, scope)
    const t = sub && loopTerm(objectList(right) && oneCheck(inner, scope) ? Infinity : iterations(right, scope.consts), right, sub, scope.maxRows)
    if (t === null) return null
    if (t.count > 0) terms.push(t)
  }
  return { count: terms.reduce((a, t) => a + t.count, 0), expr: terms.map((t) => t.expr).join(' + ') }
}

type Rows = { count: number; expr: string }

/** One loop's rows: a dimension of `n` times its body's rows, or its body's rows when it is not a dimension; null when its bound is unknowable. */
function loopTerm(n: number | null, right: Node | null, sub: Rows, maxRows: number): Rows | null {
  if (n !== null && n > 1 && n <= maxRows) {
    const wrapped = sub.expr.includes('+') ? `(${sub.expr})` : sub.expr
    return sub.count > 0 ? { count: n * sub.count, expr: `${n} × ${wrapped}` } : { count: n, expr: `${n}` }
  }
  return n === null && right?.type !== 'identifier' && right?.type !== 'attribute' && right?.type !== 'call' ? null : sub
}

function outermost(f: Node, body: Node): boolean {
  for (let p = f.parent; p && p.id !== body.id; p = p.parent) if (p.type === 'for_statement') return false
  return true
}

const generatedCount = rule(
  'generated-count',
  ({ file, index, options }) => {
    const max = num(options, 'max', 10)
    const extra = strings(options, 'assertions')
    const scope: LoopScope = { consts: arrayConsts(file.root), asserting: (b) => asserts(file, b, index, isAssert, extra), maxRows: num(options, 'max_rows', 32) }
    return testCases(file).flatMap((t) => {
      const r = loopRows(t.body, scope)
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
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_skip_works_only_on_a_replay() -> void:\n\tvar first := Ride.new()\n\tfor frame in range(30):\n\t\tfirst.step(TICK)\n\tassert_bool(first.loss.can_skip()).is_false()\n\tvar replay := Ride.new(true)\n\tfor frame in range(30):\n\t\treplay.step(TICK)\n\tassert_bool(replay.loss.can_skip()).is_true()\n',
    },
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_attract_hides_everything_pressable() -> void:\n\tvar hud := Dashboard.new()\n\thud.attract()\n\tfor node in [hud.menu, hud.footer, hud.strip, hud.warning, hud.popup, hud.touch, hud.nav, hud.nav_next, hud.progress, hud.cheats, hud.pause]:\n\t\tassert_bool(node.visible).override_failure_message(node.name).is_false()\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_gap_is_reachable() -> void:\n\tfor stage in range(3):\n\t\tfor biker in range(5):\n\t\t\tfor pattern in range(4):\n\t\t\t\tassert_bool(Ride.gap_reachable(stage, biker, pattern)).is_true()\n',
      errors: [{ line: 4, message: 'Case `test_gap_is_reachable` checks 60 rows of literal loops (3 × 5 × 4) inside one case.' }],
    },
    {
      code: 'extends GdUnitTestSuite\n\nconst SIZES := [Vector2i(440, 956), Vector2i(375, 667), Vector2i(956, 440)]\n\n\nfunc test_prompt_fits_every_phone() -> void:\n\tfor index in range(SIZES.size()):\n\t\tfor touch in [false, true]:\n\t\t\tfor inset in [false, true]:\n\t\t\t\tvar hud := Dashboard.new(SIZES[index], touch, inset)\n\t\t\t\tfor frame in range(3):\n\t\t\t\t\thud.step(1.0 / 60.0)\n\t\t\t\tassert_bool(hud.prompt_fits()).is_true()\n',
      errors: [{ line: 6, message: 'Case `test_prompt_fits_every_phone` checks 12 rows of literal loops (3 × 2 × 2) inside one case.' }],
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

const GARAGE_GD = 'class_name Garage\nextends Node\n\nconst STATE := "garage"\nconst SAVE_KEY := "hooray-overdrive-run-v1"\nconst LAUNCH_LABEL := "LAUNCH RUN"\n\n\nfunc state() -> String:\n\treturn STATE\n\n\nfunc save_key() -> String:\n\treturn SAVE_KEY\n'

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
    {
      // A state name, a storage key and displayed copy are the behaviour under test, not tuning.
      code: 'extends GdUnitTestSuite\n\n\nfunc test_starts_in_the_garage() -> void:\n\tvar garage: Garage = auto_free(Garage.new())\n\tassert_str(garage.state()).is_equal("garage")\n\tassert_str(garage.save_key()).is_equal("hooray-overdrive-run-v1")\n\tassert_str(garage.launch_label).is_equal("LAUNCH RUN")\n',
      files: { 'scripts/garage.gd': GARAGE_GD },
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

const firstLine = (n: Node) => n.text.split('\n')[0]!.trim()

interface Chain {
  /** `assert_float`, `assert_array`. */
  fn: string
  subject: Node | null
  matchers: { name: string; args: Node[]; node: Node }[]
  node: Node
}

/** Assertion chains under a node: `assert_float(x).is_equal(0.5)`. */
function chains(node: Node): Chain[] {
  const out: Chain[] = []
  for (const a of descendants(node, (x) => x.type === 'attribute' && x.namedChildren[0]?.type === 'call')) {
    const head = a.namedChildren[0]!
    const fn = head.namedChildren[0]?.text ?? ''
    if (!/^assert_/.test(fn)) continue
    const args = (n: Node) => (n.childForFieldName('arguments')?.namedChildren ?? []).filter(Boolean) as Node[]
    const matchers = (a.namedChildren.slice(1).filter((x) => x?.type === 'attribute_call') as Node[]).map((m) => ({ name: m.namedChildren[0]?.text ?? '', args: args(m), node: m }))
    out.push({ fn, subject: args(head)[0] ?? null, matchers, node: a })
  }
  return out
}

/** A float literal with a fraction. */
function fraction(n: Node | null | undefined): boolean {
  if (!n) return false
  if (n.type === 'unary_operator') return fraction(n.namedChildren[n.namedChildren.length - 1])
  return n.type === 'float' && fractionalFloat(n.text) && !halving(n.text)
}

/**
 * Float arithmetic: an operand with a fraction, or `/` with a float operand.
 * A value read back as stored (`spec.delay` is `0.16`) is exact; a result
 * computed in the test and again in the code is equal only while both compute
 * it in the same order.
 */
function floatArithmetic(n: Node | null | undefined): boolean {
  if (!n) return false
  if (n.type === 'parenthesized_expression') return floatArithmetic(n.namedChildren[0])
  if (n.type !== 'binary_operator') return false
  const [left, right] = [n.namedChildren[0], n.namedChildren[1]]
  const o = n.children.find((c) => c && !c.isNamed)?.text ?? ''
  if (!['+', '-', '*', '/'].includes(o)) return false
  return fraction(left) || fraction(right) || floatArithmetic(left) || floatArithmetic(right) || (o === '/' && (left?.type === 'float' || right?.type === 'float'))
}

const floatEquality = rule(
  'float-equality',
  ({ file, index }) => {
    const r = resolver(file, index)
    // Arithmetic that rounds nowhere (`Lob.HP * 1.5` with `HP := 30.0 * 110.0 / 24.0`) gives the same bits in any order.
    const inexact = (n: Node | null) => floatArithmetic(n) && !exact(n, 'gdscript', r)
    return chains(file.root).flatMap((c) => {
      if (c.fn !== 'assert_float' && c.fn !== 'assert_that') return []
      const m = c.matchers.find((x) => (x.name === 'is_equal' || x.name === 'is_not_equal') && (inexact(x.args[0] ?? null) || inexact(c.subject)))
      return m ? [report(c.node, floatMessage(firstLine(c.node)), 'Compare within a tolerance with `is_equal_approx(expected, approx)` on `assert_float`.')] : []
    })
  },
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_speed() -> void:\n\tvar car := Car.new()\n\tcar.accelerate(0.1)\n\tassert_float(car.speed).is_equal_approx(car.base * 1.2, 0.001)\n\tassert_float(car.x).is_equal(car.start_x - 16.0)\n\tassert_float(car.drag).is_equal(0.45)\n\tassert_int(car.gear).is_equal(2)\n' },
    {
      code: 'extends GdUnitTestSuite\n\nconst BONUS := 3.0 / 4.0\n\n\nfunc test_elite_hull() -> void:\n\tvar pod := auto_free(Pod.new())\n\tassert_float(pod.elite_hull(Lob.HP)).is_equal(Lob.HP * 1.5)\n\tassert_float(pod.bonus()).is_equal(BONUS * 1.25 + 0.5)\n',
      files: { 'scripts/core/lob.gd': 'class_name Lob\nextends Node\n\nconst HP := 30.0 * 110.0 / 24.0\n' },
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_speed() -> void:\n\tvar car := Car.new()\n\tcar.accelerate(0.1)\n\tassert_float(car.speed).is_equal(car.base * 1.2)\n',
      errors: [{ line: 7, message: floatMessage('assert_float(car.speed).is_equal(car.base * 1.2)') }],
    },
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_elite_hull() -> void:\n\tvar pod := auto_free(Pod.new())\n\tassert_float(pod.elite_hull(Lob.HP)).is_equal(Lob.HP * 1.1)\n\tassert_float(pod.elite_hull(Darter.HP)).is_equal(Darter.HP * 1.5)\n',
      files: { 'scripts/core/lob.gd': 'class_name Lob\nextends Node\n\nconst HP := 30.0 * 110.0 / 24.0\n', 'scripts/core/darter.gd': 'class_name Darter\nextends Node\n\nconst HP := 14.0 * 150.0 / 18.0\n' },
      errors: [
        { line: 6, message: floatMessage('assert_float(pod.elite_hull(Lob.HP)).is_equal(Lob.HP * 1.1)') },
        { line: 7, message: floatMessage('assert_float(pod.elite_hull(Darter.HP)).is_equal(Darter.HP * 1.5)') },
      ],
    },
  ],
)

/** Names a case fills in a `get_next()` loop: directory entries in the order the file system returns them. */
function listedNames(body: Node): Set<string> {
  const out = new Set<string>()
  for (const w of descendants(body, (x) => x.type === 'while_statement' && /\bget_next\(\)/.test(x.text))) {
    for (const c of calls(w, 'gdscript')) if ((c.name === 'append' || c.name === 'push_back') && /^\w+$/.test(c.receiver)) out.add(c.receiver)
  }
  return out
}

const unorderedAssert = rule(
  'unordered-assert',
  ({ file }) => {
    const out: Report[] = []
    for (const t of testCases(file)) {
      const listed = listedNames(t.body)
      if (!listed.size) continue
      const sorted = new Set(calls(t.body, 'gdscript').filter((c) => c.name === 'sort' || c.name === 'sort_custom').map((c) => c.receiver))
      for (const c of chains(t.body)) {
        const name = c.subject?.text ?? ''
        const m = c.matchers.find((x) => (x.name === 'is_equal' || x.name === 'contains_exactly') && x.args[0]?.type === 'array' && x.args[0].namedChildren.filter((e) => e && e.type !== 'comment').length >= 2)
        if (m && listed.has(name) && !sorted.has(name)) out.push(report(c.node, `\`${firstLine(c.node)}\` compares \`${name}\` in the order \`get_next()\` listed it, which the file system does not promise.`, 'Compare with `contains_exactly_in_any_order`, or read the directory with `get_files()`, which returns names sorted.'))
      }
    }
    return out
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_saves() -> void:\n\tvar dir := DirAccess.open(create_temp_dir("saves"))\n\tSaves.write_all(dir.get_current_dir())\n\tassert_array(Array(dir.get_files())).is_equal(["a.save", "b.save"])\n\tvar names := []\n\tdir.list_dir_begin()\n\tvar f := dir.get_next()\n\twhile f != "":\n\t\tnames.append(f)\n\t\tf = dir.get_next()\n\tassert_array(names).contains_exactly_in_any_order(["a.save", "b.save"])\n\tnames.sort()\n\tassert_array(names).is_equal(["a.save", "b.save"])\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_saves() -> void:\n\tvar dir := DirAccess.open(create_temp_dir("saves"))\n\tSaves.write_all(dir.get_current_dir())\n\tvar names := []\n\tdir.list_dir_begin()\n\tvar f := dir.get_next()\n\twhile f != "":\n\t\tnames.append(f)\n\t\tf = dir.get_next()\n\tassert_array(names).is_equal(["a.save", "b.save"])\n',
      errors: [{ line: 13, message: '`assert_array(names).is_equal(["a.save", "b.save"])` compares `names` in the order `get_next()` listed it, which the file system does not promise.' }],
    },
  ],
)

const isSuite = (file: RuleContext['file']) => file.path.endsWith('_test.gd') || /^extends\s+GdUnitTestSuite\b/m.test(file.text)
const bindable = (n: Node | undefined) => n?.type === 'integer' && bindablePort(n.text)
/** Calls that bind or reach a port, with the argument that holds it. */
const PORT_ARG: Record<string, number> = { listen: 0, create_server: 0, create_client: 1, connect_to_host: 1 }
/** Calls that open a connection to a URL. */
const URL_CALLS = new Set(['connect_to_url', 'request', 'request_raw'])

const fixedPort = rule(
  'fixed-port',
  ({ file }) => {
    if (!isSuite(file)) return []
    const fix = 'Listen on port 0 and read the port the OS chose with `get_local_port()`, so concurrent runs never collide.'
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      const i = PORT_ARG[c.name]
      if (i !== undefined && bindable(c.args[i])) out.push(report(c.node, `\`${c.callee}(${c.args.map((a) => a.text).join(', ')})\` uses a fixed port: two runs of these suites on one machine collide on it.`, fix))
    }
    for (const c of fileCalls(file)) {
      const hit = URL_CALLS.has(c.name) && c.args[0]?.type === 'string' ? localPort(c.args[0].text) : null
      if (hit) out.push(report(c.args[0]!, `\`${hit}\` expects a server on a fixed port: two runs of these suites on one machine collide on it.`, fix))
    }
    return out.sort((a, b) => a.node.startIndex - b.node.startIndex)
  },
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_lobby() -> void:\n\tvar server := TCPServer.new()\n\tassert_int(server.listen(0, "127.0.0.1")).is_equal(OK)\n\tvar lobby := Lobby.new(server.get_local_port())\n\tassert_bool(lobby.is_open()).is_true()\n\tserver.stop()\n' },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_lobby() -> void:\n\tvar server := TCPServer.new()\n\tassert_int(server.listen(8910)).is_equal(OK)\n\tvar peer := StreamPeerTCP.new()\n\tpeer.connect_to_host("127.0.0.1", 8910)\n\tvar socket := WebSocketPeer.new()\n\tsocket.connect_to_url("ws://localhost:9080")\n\tserver.stop()\n',
      errors: [
        { line: 6, message: '`server.listen(8910)` uses a fixed port: two runs of these suites on one machine collide on it.' },
        { line: 8, message: '`peer.connect_to_host("127.0.0.1", 8910)` uses a fixed port: two runs of these suites on one machine collide on it.' },
        { line: 10, message: '`localhost:9080` expects a server on a fixed port: two runs of these suites on one machine collide on it.' },
      ],
    },
  ],
)

/** Waits with a deadline in milliseconds, and the argument that holds it. */
const DEADLINE_ARG: Record<string, number> = { await_signal_on: 3, await_signal_idle_frames: 3, wait_until: 0 }

const tightTimeout = rule(
  'tight-timeout',
  ({ file, options }) => {
    const min = num(options, 'min_ms', 100)
    const out: Report[] = []
    for (const c of fileCalls(file)) {
      // A scene runner's `await_signal(signal, args, timeout)`; the suite's own `await_signal_on(source, signal, args, timeout)`.
      const i = c.name === 'await_signal' && c.receiver ? 2 : c.receiver === '' || c.name === 'wait_until' ? DEADLINE_ARG[c.name] : undefined
      const v = i === undefined ? undefined : c.args[i]
      if (v?.type === 'integer' && Number(v.text.replace(/_/g, '')) < min) out.push(report(c.node, tightMessage(`${c.name}(..., ${v.text})`, Number(v.text.replace(/_/g, ''))), 'Keep waiting on the signal with `await_signal_on` and a generous timeout, such as the default 2000 ms; never swap it for a longer timer.'))
    }
    return out
  },
  [
    { code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar door: Door = auto_free(Door.new())\n\tdoor.open()\n\tawait await_signal_on(door, "opened", [], 2000)\n\tawait assert_signal(door).wait_until(500).is_emitted("closed")\n' },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_door_opens() -> void:\n\tvar door: Door = auto_free(Door.new())\n\tdoor.open()\n\tawait await_signal_on(door, "opened", [], 50)\n',
      errors: [{ line: 7, message: '`await_signal_on(..., 50)` allows only 50 ms: a deadline is not a wait, and a loaded machine misses one this short.' }],
    },
  ],
)

const DEFERRED = new Set(['queue_free', 'call_deferred', 'set_deferred'])

const racyAssert = rule(
  'racy-assert',
  ({ file }) => {
    const out: Report[] = []
    for (const t of testCases(file)) {
      const pending = new Map<string, string>()
      for (const st of t.body.namedChildren) {
        if (!st) continue
        if (descendants(st, (x) => x.type === 'await_expression').length) {
          pending.clear()
          continue
        }
        for (const c of chains(st)) {
          if (/is_queued_for_deletion/.test(c.node.text)) continue
          for (const [name, how] of pending) {
            if (!mentions(c.node.text, name)) continue
            out.push(report(c.node, `\`${firstLine(c.node)}\` checks \`${name}\` in the same frame as \`${name}.${how}()\`, which takes effect only at the end of the frame.`, 'Wait first with `await await_idle_frame()`, or for the node\'s own signal with `await_signal_on`.'))
            pending.delete(name)
          }
        }
        for (const c of calls(st, 'gdscript')) if (DEFERRED.has(c.name) && /^[\w.]+$/.test(c.receiver)) pending.set(c.receiver, c.name)
      }
    }
    return out
  },
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_enemy_leaves() -> void:\n\tvar enemy: Node = Enemy.new()\n\tadd_child(enemy)\n\tenemy.queue_free()\n\tassert_bool(enemy.is_queued_for_deletion()).is_true()\n\tawait await_idle_frame()\n\tassert_bool(is_instance_valid(enemy)).is_false()\n',
    },
  ],
  [
    {
      code: 'extends GdUnitTestSuite\n\n\nfunc test_enemy_leaves() -> void:\n\tvar enemy: Node = Enemy.new()\n\tadd_child(enemy)\n\tenemy.queue_free()\n\tassert_bool(is_instance_valid(enemy)).is_false()\n',
      errors: [{ line: 8, message: '`assert_bool(is_instance_valid(enemy)).is_false()` checks `enemy` in the same frame as `enemy.queue_free()`, which takes effect only at the end of the frame.' }],
    },
  ],
)

export const GDSCRIPT_RULES: RuleImpl[] = [serialOnly, globalState, sleep, wallClock, unseededRandom, fsOutsideTmp, network, subprocess, sharedSetup, noAssert, weakAssert, generatedCount, layerReason, layerImport, changeDetector, skipped, floatEquality, unorderedAssert, fixedPort, tightTimeout, racyAssert]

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

