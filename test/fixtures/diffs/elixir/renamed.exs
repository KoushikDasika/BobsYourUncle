defmodule MyApp.CartTest do
  use ExUnit.Case, async: true

  alias MyApp.Cart

  test "sums the items" do
    basket = Cart.new() |> Cart.add(:tea, 3) |> Cart.add(:cake, 4)
    assert Cart.total(basket) == 7
    assert Cart.count(basket) == 2
  end

  test "rejects a negative quantity" do
    assert {:error, _reason} = Cart.add(Cart.new(), :tea, -1)
  end
end
