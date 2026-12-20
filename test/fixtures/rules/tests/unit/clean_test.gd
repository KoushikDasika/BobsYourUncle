extends GdUnitTestSuite


func test_score_adds_up() -> void:
	assert_int(Score.total([1, 2])).is_equal(3)
