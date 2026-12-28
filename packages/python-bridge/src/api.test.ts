import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LUMEN_API_VERSION } from "./api";
import { LUMEN_PYTHON_PRELUDE } from "./worker-source";

// The prelude is plain Python (no Pyodide dependency), so the typed
// API can be exercised headless with the system python3 — the same
// semantics the worker injects into Pyodide.
const SCENARIO = `
import json
report = {}
lumen.physics.add_body("box", [4, 0.2, 4], position=(0, -1, 0), fixed=True)
ball = lumen.physics.add_body("sphere", [0.5], position=(0, 3, 0), linvel=(0, 0, 0))
report["ball_id"] = ball.id
events = []
lumen.physics.on_event("collision", lambda e: events.append(e))
lumen.physics.on_event("contact-force", lambda e: events.append(e))
report["before"] = list(ball.position)
report["before_vel"] = list(ball.velocity)
for _ in range(60):
    lumen.physics.step(1/60)
report["after"] = list(ball.position)
report["after_vel"] = list(ball.velocity)
report["events"] = events
# velocity set + readback through the handle
ball.velocity = (2.0, 0.0, 0.0)
report["set_vel"] = list(ball.velocity)
# input.on fires on a synthetic event
seen = []
lumen.input.on("click", lambda p: seen.append(p))
report["input_fired"] = lumen.input.emit("click", {"x": 1})
report["input_seen"] = seen
# animate handler runs every tick; _tick reports count + overhead
ticks = []
lumen.animate(lambda dt: ticks.append(dt))
last = None
for _ in range(3):
    last = lumen._tick(1/60)
report["animate_calls"] = len(ticks)
report["tick"] = last
print(json.dumps(report))
`;

describe("Python typed API (prelude, python3 headless)", () => {
  it("exposes physics/input/animate at API version m4-2", () => {
    expect(LUMEN_API_VERSION).toBe("m4-2");
  });

  it("physics.add_body integrates, collides, and reads position back", () => {
    const out = execFileSync(
      "python3",
      ["-c", LUMEN_PYTHON_PRELUDE + SCENARIO],
      {
        encoding: "utf8",
      },
    );
    const report = JSON.parse(out.trim());
    expect(report.ball_id).toBe("body-2");
    expect(report.before).toEqual([0, 3, 0]);
    expect(report.before_vel).toEqual([0, 0, 0]);
    // 60 fixed steps: the ball fell under gravity and came to rest
    // on the fixed floor (AABB contact: floor top y=-0.9 + radius
    // 0.5, i.e. y ~= -0.4), velocity killed on contact.
    expect(report.after[0]).toBeCloseTo(0, 5);
    expect(report.after[1]).toBeCloseTo(-0.4, 1);
    expect(Math.abs(report.after_vel[1])).toBeLessThan(0.2);
    expect(
      report.events.some(
        (e: object) => (e as { type: string }).type === "collision",
      ),
    ).toBe(true);
    expect(
      report.events.some(
        (e: object) => (e as { type: string }).type === "contact-force",
      ),
    ).toBe(true);
    expect(report.set_vel).toEqual([2.0, 0.0, 0.0]);
    expect(report.input_fired).toBe(1);
    expect(report.input_seen).toEqual([{ x: 1 }]);
    expect(report.animate_calls).toBe(3);
    expect(report.tick.tickCount).toBe(3);
    expect(typeof report.tick.overheadMs).toBe("number");
    expect(report.tick.overheadMs).toBeGreaterThanOrEqual(0);
  });

  it("add_body with angvel rotates; euler helper + state readback (#217)", () => {
    const ROT_SCENARIO = `
import json
report = {}
q0 = lumen.physics.rotation_from_euler_degrees(0, 0, 0)
box = lumen.physics.add_body("box", [1, 1, 1], position=(0, 10, 0),
                             rotation=q0, angvel=(0, 0, 2))
report["initial_rotation"] = list(box.rotation)
report["initial_angvel"] = list(box.angvel)
for _ in range(30):
    lumen.physics.step(1/60)
report["rotation_after"] = list(box.rotation)
report["state"] = lumen.physics.state()
print(json.dumps(report))
`;
    const out = execFileSync(
      "python3",
      ["-c", LUMEN_PYTHON_PRELUDE + ROT_SCENARIO],
      { encoding: "utf8" },
    );
    const report = JSON.parse(out.trim());
    expect(report.initial_rotation).toEqual([0, 0, 0, 1]);
    expect(report.initial_angvel).toEqual([0, 0, 2]);
    // 0.5s at 2 rad/s about Z: z-component ~ sin(0.5) ~= 0.479, w ~ cos(0.5)
    expect(report.rotation_after[2]).toBeCloseTo(Math.sin(0.5), 2);
    expect(report.rotation_after[3]).toBeCloseTo(Math.cos(0.5), 2);
    expect(Math.hypot(...report.rotation_after)).toBeCloseTo(1, 6);
    expect(report.state[0].rotation).toEqual(report.rotation_after);
    expect(report.state[0].angvel).toEqual([0, 0, 2]);
  });
});
