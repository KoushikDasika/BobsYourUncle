class_name Coin
extends Node

static func value(kind: String) -> int:
	return 5 if kind == "gold" else 1
