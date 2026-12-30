# M4-4 (#179) physics sandbox example.
#
# Drop three spheres onto a fixed floor through the `candela` API,
# count real collision / contact-force events, and let animate
# handlers observe every tick. Load this script, then tick the
# bridge (candela._tick / bridge.tick); `demo_report()` is the
# readback the headless gate asserts on. `candela.input.emit("spawn")`
# drops one more sphere mid-run.

_sandbox = {"collisions": 0, "forces": 0, "ticks": 0, "spawns": 0}

# Fixed floor: top surface at y = -0.9.
candela.physics.add_body("box", [4, 0.2, 4], position=(0, -1, 0), fixed=True)

# Three spheres dropped from different heights / with a push.
for _x, _y, _vx in ((-0.8, 3.0, 0.5), (0.0, 4.0, 0.0), (0.8, 2.5, -0.5)):
    candela.physics.add_body(
        "sphere", [0.5], position=(_x, _y, 0), linvel=(_vx, 0, 0)
    )


def _count_collision(event):
    _sandbox["collisions"] += 1


def _count_force(event):
    _sandbox["forces"] += 1


def _observe_tick(dt):
    _sandbox["ticks"] += 1


def _spawn_extra(payload=None):
    candela.physics.add_body(
        "sphere", [0.4], position=(1.2, 2.0, 0), linvel=(0, 0, 0)
    )
    _sandbox["spawns"] += 1


candela.physics.on_event("collision", _count_collision)
candela.physics.on_event("contact-force", _count_force)
candela.animate(_observe_tick)
candela.input.on("spawn", _spawn_extra)


def demo_report():
    """JSON-serializable readback: bodies, counters, event totals."""
    return {
        "bodies": candela.physics.state(),
        "collisions": _sandbox["collisions"],
        "forces": _sandbox["forces"],
        "ticks": _sandbox["ticks"],
        "spawns": _sandbox["spawns"],
        "body_count": len(candela.physics.state()),
    }
