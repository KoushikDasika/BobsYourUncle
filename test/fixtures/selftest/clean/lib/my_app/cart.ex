defmodule MyApp.Cart do
  def add(items, item), do: items ++ [item]

  def total(items), do: Enum.sum(Enum.map(items, & &1.price))
end
