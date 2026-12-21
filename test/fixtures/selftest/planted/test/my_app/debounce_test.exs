defmodule MyApp.DebounceTest do
  use ExUnit.Case, async: true

  alias MyApp.Cart

  test "keeps the last item after a pause" do
    items = Cart.add([], %{name: "tea", price: 3})
    Process.sleep(50)
    assert Cart.total(items) == 3
  end
end
