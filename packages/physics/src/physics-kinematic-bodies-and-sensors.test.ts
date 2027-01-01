import { describe, expect, it } from "vitest";
import { FIXED } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

describe("PhysicsWorld #217 kinematic bodies and sensors", () => {
  it("kinematic-position body moves via setNextKinematicPose and pushes dynamic", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    world.addBody("box", [20, 1, 20], { position: [0, -0.5, 0], fixed: true });
    const ball = world.addBody("sphere", [0.5], { position: [0, 0.5, 0] });
    const pusher = world.addBody("box", [1, 1, 1], {
      position: [-2, 0.5, 0],
      bodyType: "kinematic-position",
    });
    for (let i = 1; i <= 90; i++) {
      world.setNextKinematicPose(pusher, [-2 + 0.03 * i, 0.5, 0], [0, 0, 0, 1]);
      world.advance(FIXED);
    }
    expect(world.getPose(pusher)[0]).toBeCloseTo(0.7, 4);
    expect(world.getPose(ball)[0]).toBeGreaterThan(0.8);
    world.free();
  });

  it("kinematic-velocity body moves at its set velocity", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0, 0],
      bodyType: "kinematic-velocity",
      linvel: [1, 0, 0],
    });
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    expect(world.getPose(id)[0]).toBeCloseTo(1, 3);
    expect(world.getPose(id)[1]).toBeCloseTo(0, 6); // gravity ignored
    world.free();
  });

  it("sensor fires onSensor (not onCollision) and does not block", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const zone = world.addBody("box", [4, 1, 4], {
      position: [0, 2, 0],
      fixed: true,
      sensor: true,
    });
    const ball = world.addBody("sphere", [0.5], { position: [0, 5, 0] });
    const sensorEvents: { added: boolean; bodyA: string; bodyB: string }[] = [];
    let collisions = 0;
    const off = world.onSensor((e) => sensorEvents.push(e));
    world.onCollision(() => {
      collisions += 1;
    });
    for (let i = 0; i < 180; i++) world.advance(FIXED);
    expect(sensorEvents.filter((e) => e.added)).toHaveLength(1);
    expect(sensorEvents.filter((e) => !e.added)).toHaveLength(1);
    expect(new Set([sensorEvents[0]!.bodyA, sensorEvents[0]!.bodyB])).toEqual(
      new Set([zone, ball]),
    );
    expect(collisions).toBe(0);
    expect(world.getPose(ball)[1]).toBeLessThan(0); // fell straight through
    expect(world.isSensor(zone)).toBe(true);
    off();
    world.free();
  });

  it("collision groups filter out interaction", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    world.addBody("box", [10, 1, 10], {
      position: [0, -0.5, 0],
      fixed: true,
      collisionGroups: { memberships: 0b10, filter: 0b10 },
    });
    const ghost = world.addBody("box", [1, 1, 1], {
      position: [0, 3, 0],
      collisionGroups: { memberships: 0b01, filter: 0b01 },
    });
    expect(world.getCollisionGroups(ghost)).toEqual({
      memberships: 1,
      filter: 1,
    });
    for (let i = 0; i < 120; i++) world.advance(FIXED);
    expect(world.getPose(ghost)[1]).toBeLessThan(0); // fell through floor
    expect(() =>
      world.setCollisionGroups(ghost, { memberships: 0x10000, filter: 1 }),
    ).toThrow(RangeError);
    world.setSolverGroups(ghost, { memberships: 0xffff, filter: 0xffff });
    expect(world.getSolverGroups(ghost)).toEqual({
      memberships: 0xffff,
      filter: 0xffff,
    });
    world.free();
  });
});
