# M4-4 (#179) light playground example.
#
# Python-driven key light on the M2 scene shape: set intensity,
# color, and position from Python, then animate the light every
# tick (intensity ramps up slowly) and toggle it with an input
# event. `demo_report()` is the readback the headless gate
# asserts on.

_play = {"ticks": 0, "toggles": 0}

# Props on the scene so the light has something to fall on.
lumen.scene.spawn("box", position=(-1.0, 0.0, 0.0))
lumen.scene.spawn("box", position=(1.0, 0.0, 0.0))

# Warm key light, low and to the side.
lumen.light.set_intensity(1.0)
lumen.light.set_color((1.0, 0.8, 0.6))
lumen.light.set_position((-2.0, 3.0, 1.0))


def _animate_light(dt):
    _play["ticks"] += 1
    # Ramp intensity up by 0.05/tick, capped at 3.0.
    current = lumen.light.state()["intensity"]
    if current < 3.0:
        lumen.light.set_intensity(min(3.0, current + 0.05))


def _toggle_light(payload=None):
    _play["toggles"] += 1
    # Flip between dim (1.0) and bright (3.0).
    current = lumen.light.state()["intensity"]
    lumen.light.set_intensity(1.0 if current >= 2.0 else 3.0)


lumen.animate(_animate_light)
lumen.input.on("toggle", _toggle_light)


def demo_report():
    """JSON-serializable readback: light state, scene, counters."""
    return {
        "light": lumen.light.state(),
        "scene": lumen.scene.state(),
        "ticks": _play["ticks"],
        "toggles": _play["toggles"],
    }
