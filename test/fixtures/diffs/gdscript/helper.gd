extends GdUnitTestSuite

const Cart = preload("res://scripts/cart.gd")


func test_totals_the_items() -> void:
	var cart = Cart.new()
	cart.add("tea", 3)
	cart.add("cake", 4)
	assert_totals(cart, 7, 2)


func assert_totals(cart, total: int, count: int) -> void:
	assert_int(cart.total()).is_equal(total)
	assert_int(cart.count()).is_equal(count)


func test_rejects_a_negative_quantity() -> void:
	var cart = Cart.new()
	assert_bool(cart.add("tea", -1)).is_false()
