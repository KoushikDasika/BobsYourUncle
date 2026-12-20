defmodule MyApp.SleepyTest do
  use ExUnit.Case, async: true

  test "reports when done" do
    Worker.run(self())
    Process.sleep(100)
    assert Worker.status() == :done
  end

  test "deals a card" do
    Deck.deal(Enum.shuffle(Deck.new()), 1)
  end
end
