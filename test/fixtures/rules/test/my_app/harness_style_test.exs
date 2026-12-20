# The shapes hooray-harness's own tests use: an async case template, the RAM
# temp helper, an allowed sandbox process, process-local state and env reads.
defmodule HoorayHarness.NotesTest do
  use HoorayHarness.DataCase, async: true

  alias Ecto.Adapters.SQL.Sandbox

  @moduletag :ram_dir
  setup {HoorayHarness.TestTmp, :setup}

  test "a note is saved in the test's own directory", %{ram_dir: dir} do
    Process.put(:notes_seen, 0)
    limit = Application.get_env(:hooray_harness, :note_limit, 10)
    {:ok, pid} = start_supervised({Notes.Writer, dir: dir, limit: limit})
    Sandbox.allow(HoorayHarness.Repo, self(), pid)
    assert :ok = Notes.Writer.save(pid, "hello")
    assert File.read!(Path.join(dir, "hello.md")) == "hello"
  end
end
