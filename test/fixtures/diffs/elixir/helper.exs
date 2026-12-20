defmodule MyApp.CartTest do
  use ExUnit.Case, async: true

  alias MyApp.Cart

  test "totals the items" do
    cart = Cart.new() |> Cart.add(:tea, 3) |> Cart.add(:cake, 4)
    assert_totals(cart, 7, 2)
  end

  defp assert_totals(cart, total, count) do
    assert Cart.total(cart) == total
    assert Cart.count(cart) == count
  end

  test "rejects a negative quantity" do
    assert {:error, _reason} = Cart.add(Cart.new(), :tea, -1)
  end
end
