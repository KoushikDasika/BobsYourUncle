# Bbyu.Formatter: an ExUnit formatter that writes JUnit XML.
#
# bbyu loads it from outside the project, so the project needs no dependency:
#
#     BBYU_JUNIT_OUT=/tmp/report.xml \
#       elixir -r exunit_formatter.exs -S mix test \
#       --formatter Bbyu.Formatter --formatter ExUnit.CLIFormatter
#
# One <testsuite> per test module, one <testcase> per test, with the test's
# file (relative to the project), name, status and time in seconds, and
# `bbyu-start-ms`: when it started, in epoch milliseconds (its load window,
# docs/FLAKINESS.md 14). Events arrive by cast, a little late; when a
# test_started event is missing the start is its finish less its time.
#
# With BBYU_POLLUTION_OUT set (`bbyu probe pollution`), it also snapshots VM
# state after each test (Bbyu.Pollution) and writes one JSON line per resource
# a test created or changed that is still there when the suite ends.
defmodule Bbyu.Formatter do
  @moduledoc false
  use GenServer

  @impl true
  def init(_opts) do
    out = System.get_env("BBYU_JUNIT_OUT") || Path.join(System.tmp_dir!(), "bbyu-exunit.xml")
    {:ok, %{out: out, cwd: File.cwd!(), tests: [], starts: %{}, pollution: Bbyu.Pollution.init(System.get_env("BBYU_POLLUTION_OUT"))}}
  end


  @impl true
  def handle_cast({:test_started, %ExUnit.Test{} = test}, state) do
    {:noreply, %{state | starts: Map.put(state.starts, {test.module, test.name}, System.os_time(:millisecond))}}
  end

  def handle_cast({:test_finished, %ExUnit.Test{} = test}, state) do
    pollution = Bbyu.Pollution.test_finished(state.pollution, test, file_of(test, state.cwd))
    {started, starts} = Map.pop(state.starts, {test.module, test.name})
    start = started || System.os_time(:millisecond) - div(test.time, 1000)
    test = %{test | tags: Map.put(test.tags, :bbyu_start_ms, start)}
    {:noreply, %{state | tests: [test | state.tests], starts: starts, pollution: pollution}}
  end

  def handle_cast({:suite_finished, _times}, state) do
    write(state)
    Bbyu.Pollution.suite_finished(state.pollution)
    {:noreply, state}
  end

  def handle_cast(_event, state), do: {:noreply, state}

  defp write(%{out: out, cwd: cwd, tests: tests}) do
    suites =
      tests
      |> Enum.reverse()
      |> Enum.group_by(& &1.module)
      |> Enum.sort_by(fn {module, _} -> inspect(module) end)
      |> Enum.map(fn {module, cases} -> suite(module, cases, cwd) end)

    total = length(tests)
    failures = Enum.count(tests, &match?({:failed, _}, &1.state))

    xml = [
      ~s(<?xml version="1.0" encoding="UTF-8"?>\n),
      ~s(<testsuites tests="#{total}" failures="#{failures}">\n),
      suites,
      "</testsuites>\n"
    ]

    File.mkdir_p!(Path.dirname(out))
    File.write!(out, xml)
  end

  defp suite(module, cases, cwd) do
    file = cases |> List.first() |> file_of(cwd)
    time = cases |> Enum.map(& &1.time) |> Enum.sum()

    [
      ~s(  <testsuite name="#{esc(inspect(module))}" file="#{esc(file)}" tests="#{length(cases)}" time="#{seconds(time)}">\n),
      Enum.map(cases, &testcase(&1, cwd)),
      "  </testsuite>\n"
    ]
  end

  defp testcase(test, cwd) do
    open =
      ~s(    <testcase name="#{esc(to_string(test.name))}" classname="#{esc(inspect(test.module))}" ) <>
        ~s(file="#{esc(file_of(test, cwd))}" time="#{seconds(test.time)}" bbyu-start-ms="#{test.tags[:bbyu_start_ms]}")

    case test.state do
      nil ->
        [open, "/>\n"]

      {:failed, failures} ->
        failure = List.first(failures)
        message = failure_message(failure)
        body = failure_stack(failure)
        [open, ">\n", ~s(      <failure message="#{esc(message)}">#{esc(body)}</failure>\n), "    </testcase>\n"]

      {:invalid, _module} ->
        [open, ">\n", ~s(      <error message="setup_all failed"/>\n), "    </testcase>\n"]

      {reason, _} when reason in [:skipped, :excluded] ->
        [open, ">\n", "      <skipped/>\n", "    </testcase>\n"]
    end
  end

  defp failure_message({_kind, reason, _stack}) when is_exception(reason) do
    reason |> Exception.message() |> first_line()
  end

  defp failure_message({kind, reason, stack}) do
    kind |> Exception.format_banner(reason, stack) |> first_line()
  end

  defp failure_message(_), do: "failed"

  # The stacktrace lets bbyu fingerprint a failure by its first frame outside ExUnit.
  defp failure_stack({_kind, _reason, stack}) when is_list(stack), do: Exception.format_stacktrace(stack)
  defp failure_stack(_), do: ""

  defp first_line(text) do
    text |> String.split("\n") |> Enum.map(&String.trim/1) |> Enum.find("failed", &(&1 != ""))
  end

  defp file_of(%ExUnit.Test{tags: tags}, cwd) do
    case tags[:file] do
      nil -> ""
      file -> Path.relative_to(file, cwd)
    end
  end

  # ExUnit reports microseconds.
  defp seconds(us), do: :erlang.float_to_binary(us / 1_000_000, decimals: 6)

  defp esc(text) do
    text
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
  end
end

defmodule Bbyu.Pollution do
  @moduledoc false
  # VM state a test leaves behind (PLAN 6.2): named ETS tables, registered
  # names, application env keys, the persistent term count, processes still
  # alive, and, per Ecto repo, table row counts before and after the whole run.
  #
  # Formatter events arrive by cast, after later tests may already have run. A
  # resource first seen after test N finished was left by test N or one that
  # finished after it, never by one before. So each record carries `at`, N's
  # index in the last line, which lists the tests that ran in the order they
  # finished, with their lines; `bbyu probe pollution` reruns those tests from
  # N on, bisecting with `mix test file:line ...`, to credit the one that leaves
  # the resource. Only resources still there when the suite ends are written.

  def init(nil), do: nil
  def init(""), do: nil

  def init(out) do
    File.mkdir_p!(Path.dirname(out))
    File.write!(out, "")
    # Taken when ExUnit starts the formatter, before any test: suite_started
    # arrives by cast too, possibly after tests ran.
    %{out: out, last: snapshot(), seen: %{}, rows: rows(), order: []}
  end

  def test_finished(nil, _test, _file), do: nil

  # Excluded and skipped tests never ran: they take no place in the order.
  def test_finished(p, %ExUnit.Test{state: {reason, _}}, _file) when reason in [:excluded, :skipped, :invalid], do: p

  def test_finished(p, test, file) do
    now = snapshot()
    me = %{file: file, name: to_string(test.name), line: test.tags[:line]}
    at = length(p.order)

    seen =
      Enum.reduce(diff(p.last, now), p.seen, fn {key, entry}, acc ->
        Map.put_new(acc, key, Map.merge(entry, %{test: me, at: at}))
      end)

    %{p | last: now, seen: seen, order: [me | p.order]}
  end

  def suite_finished(nil), do: :ok

  def suite_finished(p) do
    final = snapshot()

    left =
      p.seen
      |> Enum.filter(fn {key, entry} -> present?(key, entry, final) end)
      |> Enum.map(fn {{kind, name}, entry} -> record(entry.test, kind, name, detail(kind, entry), entry.at) end)

    counted =
      for {table, before} <- p.rows, (after_ = Map.get(rows(), table)) != nil, after_ > before do
        record(nil, "rows", table, "#{before} -> #{after_} rows", nil)
      end

    order = Enum.map_join(Enum.reverse(p.order), ",", &test_json/1)
    File.write!(p.out, Enum.map(left ++ counted ++ [~s({"order":[#{order}]})], &[&1, "\n"]))
  end

  defp snapshot do
    env =
      for {app, _, _} <- Application.loaded_applications(), {k, v} <- Application.get_all_env(app), into: %{} do
        {"#{app}.#{k}", :erlang.phash2(v)}
      end

    %{
      ets: :ets.all() |> Enum.filter(&is_atom/1) |> MapSet.new(),
      registered: MapSet.new(Process.registered()),
      env: env,
      pterm: :persistent_term.info()[:count],
      procs: MapSet.new(Process.list())
    }
  end

  defp diff(a, b) do
    ets = for t <- MapSet.difference(b.ets, a.ets), do: {{"ets", inspect(t)}, %{ets: t}}
    reg = for n <- MapSet.difference(b.registered, a.registered), do: {{"registered", inspect(n)}, %{name: n}}

    env =
      for {k, h} <- b.env, Map.get(a.env, k) != h do
        {{"app_env", k}, %{was: Map.get(a.env, k), now: h}}
      end

    pterm = if b.pterm > a.pterm, do: [{{"persistent_term", "count"}, %{was: a.pterm, detail: "+#{b.pterm - a.pterm} terms"}}], else: []

    procs =
      b.procs
      |> MapSet.difference(a.procs)
      |> Enum.group_by(&initial_call/1)
      |> Enum.reject(fn {call, _} -> ex_unit_own?(call) end)
      |> Enum.map(fn {call, pids} -> {{"process", call}, %{pids: pids}} end)

    ets ++ reg ++ env ++ pterm ++ procs
  end

  defp present?({"ets", _}, %{ets: t}, final), do: MapSet.member?(final.ets, t)
  defp present?({"registered", _}, %{name: n}, final), do: MapSet.member?(final.registered, n)
  defp present?({"app_env", k}, %{was: was}, final), do: Map.get(final.env, k) != was
  defp present?({"persistent_term", _}, %{was: was}, final), do: final.pterm > was
  defp present?({"process", _}, %{pids: pids}, _final), do: Enum.any?(pids, &Process.alive?/1)

  # ExUnit's own processes and the other formatters start as the run does.
  defp ex_unit_own?(call) do
    formatters = Application.get_env(:ex_unit, :formatters, []) |> Enum.map(&inspect/1)
    String.starts_with?(call, "ExUnit.") or Enum.any?(formatters, &String.starts_with?(call, &1 <> "."))
  end

  defp detail("process", %{pids: pids}), do: "#{Enum.count(pids, &Process.alive?/1)} still alive"
  defp detail(_kind, entry), do: entry[:detail]

  defp initial_call(pid) do
    case Process.info(pid, [:registered_name, :dictionary]) do
      [registered_name: name, dictionary: _] when is_atom(name) and name != [] -> inspect(name)
      [registered_name: _, dictionary: dict] ->
        case dict[:"$initial_call"] do
          {m, f, a} -> "#{inspect(m)}.#{f}/#{a}"
          _ -> "a process"
        end

      _ -> "a process"
    end
  end

  # Row counts per table of each started Ecto repo (Postgres or SQLite), read
  # outside the sandbox. Anything that does not work is skipped.
  defp rows do
    for {app, _, _} <- Application.loaded_applications(),
        repo <- Application.get_env(app, :ecto_repos, []),
        Process.whereis(repo) != nil,
        {table, n} <- repo_rows(repo),
        into: %{} do
      {"#{inspect(repo)}.#{table}", n}
    end
  end

  defp repo_rows(repo) do
    sandbox = Ecto.Adapters.SQL.Sandbox

    if Code.ensure_loaded?(sandbox) do
      try do
        # apply/3: the project may not depend on Ecto, and the shim must compile anyway.
        apply(sandbox, :unboxed_run, [repo, fn -> count_rows(repo) end])
      rescue
        _ -> []
      catch
        _, _ -> []
      end
    else
      []
    end
  end

  defp count_rows(repo) do
    list =
      case repo.__adapter__() do
        Ecto.Adapters.Postgres -> "SELECT quote_ident(schemaname) || '.' || quote_ident(relname) FROM pg_stat_user_tables WHERE relname <> 'schema_migrations'"
        Ecto.Adapters.SQLite3 -> "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'"
        _ -> nil
      end

    if list do
      for [t] <- repo.query!(list).rows do
        [[n]] = repo.query!("SELECT count(*) FROM #{t}").rows
        {t, n}
      end
    else
      []
    end
  end

  defp record(test, kind, name, detail, at) do
    fields =
      [~s("test":#{if test, do: test_json(test), else: "null"}), ~s("resource":{"kind":#{json(kind)},"name":#{json(name)}})] ++
        if(detail, do: [~s("detail":#{json(detail)})], else: []) ++
        if at, do: [~s("at":#{at})], else: []

    "{" <> Enum.join(fields, ",") <> "}"
  end

  defp test_json(t), do: ~s({"file":#{json(t.file)},"name":#{json(t.name)},"line":#{t.line || "null"}})

  defp json(text) do
    escaped =
      text
      |> to_string()
      |> String.replace("\\", "\\\\")
      |> String.replace("\"", "\\\"")
      |> String.replace(~r/[\x00-\x1f]/, fn c -> "\\u" <> String.pad_leading(Integer.to_string(:binary.first(c), 16), 4, "0") end)

    ~s("#{escaped}")
  end
end
