extends GdUnitTestSuite

const Cart = preload("res://scripts/cart.gd")


func test_totals_the_items() -> void:
	var cart = Cart.new()
	cart.add("tea", 3)
	cart.add("cake", 4)
	assert_int(cart.total()).is_equal(7)


func test_rejects_a_negative_quantity() -> void:
	var cart = Cart.new()
	assert_bool(cart.add("tea", -1)).is_false()


func test_counts_the_items() -> void:
	var cart = Cart.new()
	cart.add("tea", 3)
	cart.add("cake", 4)
	assert_int(cart.count()).is_equal(2)
