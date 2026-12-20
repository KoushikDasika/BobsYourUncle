extends RefCounted

const Speed = preload("res://scripts/speed.gd")


static func fast() -> int:
	return Speed.new().doubled(3)
