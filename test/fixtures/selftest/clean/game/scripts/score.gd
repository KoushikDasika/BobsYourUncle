class_name Score
extends RefCounted


static func total(points: Array) -> int:
	var sum := 0
	for p in points:
		sum += p
	return sum
