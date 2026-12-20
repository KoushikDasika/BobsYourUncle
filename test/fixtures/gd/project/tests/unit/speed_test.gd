extends GdUnitTestSuite

const Helpers = preload("res://tests/support/helpers.gd")


func test_fast() -> void:
	# Score is mentioned only in this comment
	assert_int(Helpers.fast()).is_equal(6)
