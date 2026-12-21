defmodule Shop.CartTest do
  use ExUnit.Case, async: true

  test "adds up the items" do
    assert Shop.Cart.total([1, 2]) == 3
  end

  test "waits for the debounce" do
    Process.sleep(50)
    assert Shop.Cart.total([]) == 0
  end
end
