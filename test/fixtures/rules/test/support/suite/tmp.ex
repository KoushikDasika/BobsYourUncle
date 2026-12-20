# A copy of the patterns hooray-harness allows in its test temp helper
# (test/support/suite/tmp.ex): process-local state, env reads, a guard file.
defmodule HoorayHarness.TestTmp do
  @moduledoc "A test's files: Temp directories released after the test."

  import ExUnit.Assertions, only: [assert: 1]

  @spec setup(map()) :: map() | :ok
  def setup(%{ram_dir: true}), do: %{ram_dir: mkdir!()}
  def setup(%{disk_dir: true}), do: %{disk_dir: disk_dir!()}
  def setup(_context), do: :ok

  @spec disk_dir!(map() | keyword()) :: Path.t()
  def disk_dir!(options \\ %{}) do
    base = Path.join(File.cwd!(), "tmp/test")
    File.mkdir_p!(base)
    File.write!(Path.join(base, ".git"), "gitdir: /nonexistent/hooray-test-guard\n")
    options |> Map.new() |> Map.put(:basedir, base) |> mkdir!()
  end

  @spec mkdir!(map() | keyword()) :: Path.t()
  def mkdir!(options \\ %{}) do
    case Process.get({__MODULE__, :tracker}) do
      nil ->
        tracker = Temp.track!()
        Process.unlink(tracker)
        Process.put({__MODULE__, :tracker}, tracker)
        ExUnit.Callbacks.on_exit(fn -> GenServer.stop(tracker) end)

      tracker when is_pid(tracker) ->
        :ok
    end

    options |> Map.new() |> Map.put_new(:basedir, base()) |> Temp.mkdir!()
  end

  @spec assert_home_hidden(String.t()) :: true
  def assert_home_hidden(out) do
    seen = String.split(out, "\n", trim: true)
    own = File.ls!(System.user_home!())
    assert(own != [])
    assert(own -- seen == own)
  end

  defp base do
    case System.get_env("XDG_RUNTIME_DIR") do
      dir when is_binary(dir) and dir != "" -> dir
      _unset -> System.tmp_dir!()
    end
  end
end
