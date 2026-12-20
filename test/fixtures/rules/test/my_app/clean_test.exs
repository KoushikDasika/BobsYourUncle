defmodule MyApp.CleanTest do
  use ExUnit.Case, async: true

  test "reports when done" do
    Worker.run(self())
    assert_receive {:done, 3}
  end
end
