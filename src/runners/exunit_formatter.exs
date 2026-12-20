# Bbyu.Formatter: an ExUnit formatter that writes JUnit XML.
#
# bbyu loads it from outside the project, so the project needs no dependency:
#
#     BBYU_JUNIT_OUT=/tmp/report.xml \
#       elixir -r exunit_formatter.exs -S mix test \
#       --formatter Bbyu.Formatter --formatter ExUnit.CLIFormatter
#
# One <testsuite> per test module, one <testcase> per test, with the test's
# file (relative to the project), name, status and time in seconds.
defmodule Bbyu.Formatter do
  @moduledoc false
  use GenServer

  @impl true
  def init(_opts) do
    out = System.get_env("BBYU_JUNIT_OUT") || Path.join(System.tmp_dir!(), "bbyu-exunit.xml")
    {:ok, %{out: out, cwd: File.cwd!(), tests: []}}
  end

  @impl true
  def handle_cast({:test_finished, %ExUnit.Test{} = test}, state) do
    {:noreply, %{state | tests: [test | state.tests]}}
  end

  def handle_cast({:suite_finished, _times}, state) do
    write(state)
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
        ~s(file="#{esc(file_of(test, cwd))}" time="#{seconds(test.time)}")

    case test.state do
      nil ->
        [open, "/>\n"]

      {:failed, failures} ->
        message = failures |> List.first() |> failure_message()
        [open, ">\n", ~s(      <failure message="#{esc(message)}"/>\n), "    </testcase>\n"]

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
