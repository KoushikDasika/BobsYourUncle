defmodule MyApp.CartTest do
  use ExUnit.Case, async: true

  alias MyApp.Cart

  test "totals the items" do
    cart = Cart.new() |> Cart.add(:tea, 3) |> Cart.add(:cake, 4)
    assert Cart.total(cart) == 7
  end

  test "counts the items" do
    cart = Cart.new() |> Cart.add(:tea, 3) |> Cart.add(:cake, 4)
    assert Cart.count(cart) == 2
  end

  test "rejects a negative quantity" do
    assert {:error, _reason} = Cart.add(Cart.new(), :tea, -1)
  end
end
