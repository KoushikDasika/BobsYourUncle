extends GdUnitTestSuite


func test_gold_is_worth_five() -> void:
	assert_int(Coin.value("gold")).is_equal(5)


func test_copper_is_worth_one() -> void:
	assert_int(Coin.value("copper")).is_equal(1)
