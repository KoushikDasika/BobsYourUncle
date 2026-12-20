extends Node2D
class_name Rider

signal crashed(speed: int)

@export_range(0, 100) var top_speed := 40
var speed := 0.5
var alive := true


func _ready():
	set_process(true)


func accelerate(delta):
	var boost = func(v): return v + 1
	speed = min(speed + delta * 2.0, top_speed)
	if speed >= top_speed && alive:
		crashed.emit(int(speed))
	return boost.call(speed)


func grade(points: int) -> String:
	match points:
		0:
			return "none"
		_:
			return "gold" if points > 9 else "silver"


func stats() -> Dictionary:
	# counts per stage
	return {"speed": speed, "alive": alive}
