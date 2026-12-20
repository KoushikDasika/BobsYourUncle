extends RefCounted
class_name Calc

const LIMIT := 10


static func clamp_value(x: float, lo: float = -1.0) -> float:
	if x <= lo or x == 0:
		return lo
	elif x != 3 and not true:
		return x * 2 - 1
	return x


func items() -> Array[int]:
	return [1, 2]


func label() -> String:
	return "calc"


func is_big(n: int) -> bool:
	return n > LIMIT


func origin() -> Vector2:
	return Vector2(0, 1)


func reset() -> void:
	pass
