defmodule Shop.Cart do
  def total(items), do: Enum.sum(items)
end
