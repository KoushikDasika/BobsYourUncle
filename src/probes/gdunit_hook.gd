# bbyu pollution hook for GdUnit4 (5.1 or later): a test session hook that
# records the global state a test case changed and did not restore.
#
# `bbyu probe pollution` copies this file into a scratch worktree and registers
# it there through `override.cfg`; the project itself is never changed, and no
# test refers to it. Each case is snapshotted before and after it runs: orphan
# nodes, the script variables of every autoload, the files under `user://`
# (new or rewritten),
# `Engine.time_scale` and the InputMap. A change still there when the session
# ends is written as one JSON line to $BBYU_POLLUTION_OUT.
extends GdUnitTestSessionHook

const IGNORED_USER_DIRS := ["logs", "shader_cache", "vulkan"]

var _session: GdUnitTestSession
var _out_path := ""
var _before := {}
var _changes := {}


func _init() -> void:
	super("bbyu pollution", "Records the global state a test case leaves behind, for bbyu probe pollution.")


func startup(session: GdUnitTestSession) -> GdUnitResult:
	_out_path = OS.get_environment("BBYU_POLLUTION_OUT")
	if _out_path.is_empty():
		return GdUnitResult.success()
	var out := FileAccess.open(_out_path, FileAccess.WRITE)
	if out == null:
		return GdUnitResult.error("bbyu: cannot write %s" % _out_path)
	out.close()
	_session = session
	session.test_event.connect(_on_test_event)
	return GdUnitResult.success()


func shutdown(_session_: GdUnitTestSession) -> GdUnitResult:
	if _out_path.is_empty():
		return GdUnitResult.success()
	var final := _snapshot()
	var out := FileAccess.open(_out_path, FileAccess.WRITE)
	if out == null:
		return GdUnitResult.error("bbyu: cannot write %s" % _out_path)
	for key: String in _changes:
		var change: Dictionary = _changes[key]
		if _still_there(change, final):
			var record := {"test": change.test, "resource": {"kind": change.kind, "name": change.name}}
			if change.has("detail"):
				record["detail"] = change.detail
			out.store_line(JSON.stringify(record))
	out.close()
	return GdUnitResult.success()


func _on_test_event(event: GdUnitEvent) -> void:
	if event.type() == GdUnitEvent.TESTCASE_BEFORE:
		_before = _snapshot()
	elif event.type() == GdUnitEvent.TESTCASE_AFTER and not _before.is_empty():
		var test_case := _session.find_test_by_id(event.guid())
		var who := {}
		if test_case != null:
			who = {"file": test_case.suite_resource_path, "name": test_case.test_name}
		for change: Dictionary in _diff(_before, _snapshot()):
			var key := "%s:%s" % [change.kind, change.name]
			if not _changes.has(key):
				change["test"] = who if not who.is_empty() else null
				_changes[key] = change
		_before = {}


func _snapshot() -> Dictionary:
	var tree := Engine.get_main_loop() as SceneTree
	var autoloads := {}
	for setting in ProjectSettings.get_property_list():
		var key: String = setting.name
		if not key.begins_with("autoload/"):
			continue
		var autoload_name := key.trim_prefix("autoload/")
		var node := tree.root.get_node_or_null(NodePath(autoload_name)) if tree else null
		if node == null:
			continue
		for property in node.get_property_list():
			if property.usage & PROPERTY_USAGE_SCRIPT_VARIABLE:
				autoloads["%s.%s" % [autoload_name, property.name]] = var_to_str(node.get(property.name)).hash()
	var actions := {}
	for action in InputMap.get_actions():
		var events: Array[String] = []
		for input_event in InputMap.action_get_events(action):
			events.append(input_event.as_text())
		actions[String(action)] = ",".join(events).hash()
	return {
		"orphans": int(Performance.get_monitor(Performance.OBJECT_ORPHAN_NODE_COUNT)),
		"autoloads": autoloads,
		"user_files": _user_files("user://"),
		"time_scale": Engine.time_scale,
		"actions": actions,
	}


func _user_files(dir_path: String) -> Dictionary:
	var found := {}
	var dir := DirAccess.open(dir_path)
	if dir == null:
		return found
	for file_name in dir.get_files():
		var file_path := dir_path.path_join(file_name)
		found[file_path] = FileAccess.get_modified_time(file_path)
	for sub in dir.get_directories():
		if dir_path == "user://" and sub in IGNORED_USER_DIRS:
			continue
		found.merge(_user_files(dir_path.path_join(sub)))
	return found


func _diff(a: Dictionary, b: Dictionary) -> Array[Dictionary]:
	var changes: Array[Dictionary] = []
	if b.orphans > a.orphans:
		changes.append({"kind": "orphan_nodes", "name": "orphan nodes", "detail": "+%d" % (b.orphans - a.orphans), "was": a.orphans})
	for key: String in b.autoloads:
		if a.autoloads.get(key) != b.autoloads[key]:
			changes.append({"kind": "autoload", "name": key, "now": b.autoloads[key]})
	# A new file, or one the case rewrote: an earlier run may have left it already.
	for file_path: String in b.user_files:
		if a.user_files.get(file_path) != b.user_files[file_path]:
			changes.append({"kind": "user_file", "name": file_path})
	if b.time_scale != a.time_scale:
		changes.append({"kind": "time_scale", "name": "Engine.time_scale", "detail": "%s -> %s" % [a.time_scale, b.time_scale], "now": b.time_scale})
	for action: String in b.actions:
		if a.actions.get(action) != b.actions[action]:
			changes.append({"kind": "input_map", "name": action, "now": b.actions[action]})
	for action: String in a.actions:
		if not b.actions.has(action):
			changes.append({"kind": "input_map", "name": action, "now": null})
	return changes


func _still_there(change: Dictionary, final: Dictionary) -> bool:
	match change.kind:
		"orphan_nodes":
			return final.orphans > change.was
		"autoload":
			return final.autoloads.get(change.name) == change.now
		"user_file":
			return final.user_files.has(change.name)
		"time_scale":
			return final.time_scale == change.now
		"input_map":
			return final.actions.get(change.name) == change.now
	return false
