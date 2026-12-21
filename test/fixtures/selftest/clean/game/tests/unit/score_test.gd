extends GdUnitTestSuite


func test_total_adds_points() -> void:
	var points := [1, 2, 3]
	assert_int(Score.total(points)).is_equal(6)


func test_total_of_nothing_is_zero() -> void:
	assert_int(Score.total([])).is_equal(0)
