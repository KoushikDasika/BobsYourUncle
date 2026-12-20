extends GdUnitTestSuite


func test_door_opens() -> void:
	var door = auto_free(Door.new())
	door.open()
	await get_tree().create_timer(0.5).timeout
	assert_bool(door.is_open).is_true()


func test_loot_roll() -> void:
	print(Loot.roll_value(randi() % 6))
