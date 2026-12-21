defmodule MyApp.CartTest do
  use ExUnit.Case, async: true

  alias MyApp.Cart

  test "adds an item" do
    items = Cart.add([], %{name: "tea", price: 3})
    assert length(items) == 1
  end

  test "totals the prices" do
    items = [%{name: "tea", price: 3}, %{name: "cake", price: 4}]
    assert Cart.total(items) == 7
  end
end
