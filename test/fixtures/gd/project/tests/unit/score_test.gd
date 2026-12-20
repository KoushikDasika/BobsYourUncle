extends GdUnitTestSuite


func test_total() -> void:
	assert_int(Score.new().total(1, 2)).is_equal(3)
