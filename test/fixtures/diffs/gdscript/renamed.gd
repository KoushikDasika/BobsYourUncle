extends GdUnitTestSuite

const Cart = preload("res://scripts/cart.gd")


func test_sums_the_items() -> void:
	var basket = Cart.new()
	basket.add("tea", 3)
	basket.add("cake", 4)
	assert_int(basket.total()).is_equal(7)
	assert_int(basket.count()).is_equal(2)


func test_rejects_a_negative_quantity() -> void:
	var cart = Cart.new()
	assert_bool(cart.add("tea", -1)).is_false()
