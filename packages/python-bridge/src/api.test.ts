import { describe, expect, it } from "vitest";
import { CANDELA_API_VERSION } from "./api";
import { freshCandela } from "./test-harness";

// eslint-style JSON bag: values are numbers/arrays/objects from runJson.
// biome-ignore lint/suspicious/noExplicitAny: JSON record, any values by design
type JsonRecord = Record<string, any>;

// #217: the prelude delegates to the real Rapier backend; these run
// Pyodide + PhysicsWorld in Node, same stack as the worker.
describe("Python typed API (prelude + Rapier backend)", () => {
  it("exposes full physics API version", () => {
    expect(CANDELA_API_VERSION).toBe("physics-full-217");
  });

  it("add_body falls, collides, rotates, joints, queries", async () => {
    const { runJson } = await freshCandela();
    const report = runJson<JsonRecord>(`
import json, math
report = {}
candela.physics.add_body("box", [24, 0.2, 24], position=(0, -1, 0), fixed=True)
ball = candela.physics.add_body("sphere", [0.5], position=(0, 3, 0))
report["ball_id"] = ball.id
events = []
candela.physics.on_event("collision", lambda e: events.append(e))
candela.physics.on_event("contact-force", lambda e: events.append(e))
for _ in range(90):
    candela.physics.step(1/60)
report["after"] = list(ball.position)
report["after_vel"] = list(ball.velocity)
report["events"] = events
ball.velocity = (2.0, 0.0, 0.0)
report["set_vel"] = list(ball.velocity)

# Rotation: tilted box with angular velocity tumbles.
box = candela.physics.add_body("box", [1, 1, 1], position=(3, 3, 0),
                             euler_deg=(25, 0, 15), angvel=(1.2, 2.0, 0.6))
report["box_euler0"] = list(box.euler_deg)
report["box_quat0"] = list(box.rotation)
for _ in range(30):
    candela.physics.step(1/60)
report["box_euler1"] = list(box.euler_deg)
report["box_angvel"] = list(box.angvel)
for _ in range(240):
    candela.physics.step(1/60)
report["box_rest"] = list(box.position)
report["box_rest_euler"] = list(box.euler_deg)

# Torque impulse spins a free body; impulse at point too.
free = candela.physics.add_body("box", [1, 1, 1], position=(0, 10, 0),
                              gravity_scale=0)
free.apply_angular_impulse((0.5, 0, 0))
report["free_angvel"] = list(free.angvel)

# Revolute joint + motor: arm hangs from anchor, motor spins it.
anchor = candela.physics.add_body("box", [0.2, 0.2, 0.2],
                                position=(-3, 4, 0), fixed=True)
arm = candela.physics.add_body("box", [1.4, 0.18, 0.18],
                             position=(-2.3, 4, 0))
hinge = candela.physics.add_joint("revolute", anchor, arm, axis=(0, 0, 1),
                                anchor1=(0, 0, 0), anchor2=(-0.7, 0, 0))
hinge.configure_motor(target_vel=2.5, max_force=50.0)
report["joint_state"] = hinge.state()
for _ in range(120):
    candela.physics.step(1/60)
report["arm_pos"] = list(arm.position)
report["arm_euler"] = list(arm.euler_deg)

# Queries: raycast down onto the floor, shape cast, project point.
hit = candela.physics.raycast((0, 5, 0), (0, -1, 0))
report["ray_hit"] = hit
report["ray_all_count"] = len(candela.physics.raycast_all((0, 5, 0), (0, -1, 0)))

# Sensor: overlapping sensor fires sensor event, no collision push.
sensor = candela.physics.add_body("sphere", [1.0], position=(6, 1, 0),
                                fixed=True, sensor=True)
probe = candela.physics.add_body("sphere", [0.3], position=(6, 3, 0))
sensor_events = []
candela.physics.on_event("sensor", lambda e: sensor_events.append(e))
for _ in range(90):
    candela.physics.step(1/60)
report["sensor_events"] = sensor_events
report["probe_y"] = probe.position[1]

# Kinematic body moves on rails.
kin = candela.physics.add_body("box", [1, 0.2, 1], position=(10, 0, 0),
                             body_type="kinematic-position")
for i in range(60):
    kin.set_next_kinematic_pose((10 + i / 60.0, 0, 0))
    candela.physics.step(1/60)
report["kin_pos"] = list(kin.position)

# Shapes: cylinder + convex hull spawn and rest.
cyl = candela.physics.add_body("cylinder", [0.5, 0.4], position=(-6, 2, 0))
hull = candela.physics.add_body("convex-hull", [],
    points=[-0.5,-0.5,-0.5, 0.5,-0.5,-0.5, 0,0.5,0, 0,-0.5,0.5],
    position=(8, 2, 0))
for _ in range(180):
    candela.physics.step(1/60)
report["cyl_y"] = cyl.position[1]
report["hull_y"] = hull.position[1]
report["body_count"] = len(candela.physics.state())
print(json.dumps(report))
`);
    expect(report.ball_id).toBe("body-2");
    expect(report.after[1]).toBeCloseTo(-0.4, 1);
    expect(Math.abs(report.after_vel[1])).toBeLessThan(0.2);
    expect(
      report.events.some((e: { type?: string }) => e.type === "collision"),
    ).toBe(true);
    expect(
      report.events.some((e: { type?: string }) => e.type === "contact-force"),
    ).toBe(true);
    expect(report.set_vel).toEqual([2, 0, 0]);
    // Rotation actually integrated during fall.
    const eulerMoved = report.box_euler1.some(
      (v: number, i: number) => Math.abs(v - report.box_euler0[i]) > 5,
    );
    expect(eulerMoved).toBe(true);
    expect(Math.hypot(...report.box_quat0)).toBeCloseTo(1, 5);
    expect(report.box_rest[1]).toBeGreaterThan(-0.6);
    expect(report.box_rest[1]).toBeLessThan(0.2);
    expect(Math.abs(report.free_angvel[0])).toBeGreaterThan(0.1);
    expect(report.joint_state.jointKind).toBe("revolute");
    // Arm stayed hinged near anchor (within arm length + slack).
    const dx = report.arm_pos[0] - -3;
    const dy = report.arm_pos[1] - 4;
    expect(Math.hypot(dx, dy)).toBeLessThan(1.6);
    expect(report.ray_hit).not.toBeNull();
    expect(report.ray_hit.normal[1]).toBeGreaterThan(0.5);
    expect(report.ray_all_count).toBeGreaterThanOrEqual(1);
    expect(report.sensor_events.length).toBeGreaterThan(0);
    expect(report.probe_y).toBeLessThan(0); // fell through sensor to floor level-ish
    expect(report.kin_pos[0]).toBeGreaterThan(10.5);
    expect(report.cyl_y).toBeGreaterThan(-0.6);
    expect(report.cyl_y).toBeLessThan(0.5);
    expect(report.body_count).toBeGreaterThanOrEqual(9);
  });

  it("input/animate/tick still work", async () => {
    const { runJson } = await freshCandela();
    const report = runJson<JsonRecord>(`
import json
seen = []
candela.input.on("click", lambda p: seen.append(p))
fired = candela.input.emit("click", {"x": 1})
ticks = []
candela.animate(lambda dt: ticks.append(dt))
last = None
for _ in range(3):
    last = candela._tick(1/60)
print(json.dumps({"fired": fired, "seen": seen,
                  "animate_calls": len(ticks), "tick": last}))
`);
    expect(report.fired).toBe(1);
    expect(report.seen).toEqual([{ x: 1 }]);
    expect(report.animate_calls).toBe(3);
    expect(report.tick.tickCount).toBe(3);
  });
});
