# bbyu memo hook for GdUnit4 (5.1 or later): a test session hook that records
# each call to the functions `bbyu probe memo` wrapped, with the test case it
# ran in.
#
# `bbyu probe memo` copies this file into a scratch worktree, registers it
# through `override.cfg`, and rewrites each function named in `probe.memo` in
# that worktree only: the original is renamed and a wrapper of the same
# signature times it and calls the Callable this hook leaves in Engine meta
# `bbyu_memo`. The project itself is never changed, and no test refers to
# either. Calls outside a test case (suite `before()`) are already computed
# once and are not recorded. Each recorded call is one JSON line in
# $BBYU_MEMO_OUT: the function, a hash of its arguments and of its result,
# and the microseconds it took.
extends GdUnitTestSessionHook

var _session: GdUnitTestSession
var _out_path := ""
var _current := ""
var _calls: Array[Dictionary] = []
var _tests := {}


func _init() -> void:
	super("bbyu memo", "Records the input of each call to the functions bbyu probe memo wraps.")


func startup(session: GdUnitTestSession) -> GdUnitResult:
	_out_path = OS.get_environment("BBYU_MEMO_OUT")
	if _out_path.is_empty():
		return GdUnitResult.success()
	_session = session
	session.test_event.connect(_on_test_event)
	Engine.set_meta("bbyu_memo", _record)
	return GdUnitResult.success()


func shutdown(_session_: GdUnitTestSession) -> GdUnitResult:
	if _out_path.is_empty():
		return GdUnitResult.success()
	Engine.remove_meta("bbyu_memo")
	var out := FileAccess.open(_out_path, FileAccess.WRITE)
	if out == null:
		return GdUnitResult.error("bbyu: cannot write %s" % _out_path)
	out.store_line(JSON.stringify({"loaded": "gdunit4"}))
	for call: Dictionary in _calls:
		var record := call.duplicate()
		record["test"] = _tests.get(call.case)
		record.erase("case")
		out.store_line(JSON.stringify(record))
	out.close()
	return GdUnitResult.success()


func _on_test_event(event: GdUnitEvent) -> void:
	if event.type() == GdUnitEvent.TESTCASE_BEFORE:
		_current = event.guid()._guid
	elif event.type() == GdUnitEvent.TESTCASE_AFTER:
		var test_case := _session.find_test_by_id(event.guid())
		if test_case != null:
			_tests[event.guid()._guid] = {"file": test_case.suite_resource_path, "name": test_case.test_name}
		_current = ""


func _record(fn: String, input: int, output: int, usec: int) -> void:
	if _current.is_empty():
		return
	_calls.append({"case": _current, "fn": fn, "input": input, "output": output, "usec": usec})
