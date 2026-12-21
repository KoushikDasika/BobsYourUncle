defmodule MyApp.SleepyTest do
  use ExUnit.Case

  test "reports when done" do
    Application.put_env(:my_app, :mode, :fast)
    Process.sleep(100)
    result = MyApp.Worker.status()
    IO.inspect(result)
    assert result.state == :done
    assert result.count == 3
  end
end
