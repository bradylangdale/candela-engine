import { describe, expect, it } from "vitest";
import { FIXED } from "./physics-test-helpers";
import { PhysicsWorld, quatFromEulerDeg } from "./physics";

describe("PhysicsWorld #217 joints: motor, rope, spring, generic", () => {
  it("revolute joint holds distance and its motor spins the arm", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const hub = world.addBody("box", [0.5, 0.5, 0.5], {
      position: [0, 0, 0],
      fixed: true,
    });
    const arm = world.addBody("box", [1, 0.25, 0.25], {
      position: [1.5, 0, 0],
    });
    const joint = world.addImpulseJoint(hub, arm, "revolute", {
      axis: [0, 0, 1],
      anchor1: [0, 0, 0],
      anchor2: [-1.5, 0, 0],
      contactsEnabled: false,
    });
    expect(world.getJointState(joint)).toEqual({
      id: joint,
      kind: "impulse",
      jointKind: "revolute",
      bodyA: hub,
      bodyB: arm,
      contactsEnabled: false,
    });
    expect(world.listJoints()).toHaveLength(1);
    world.configureJointMotor(joint, {
      targetVel: 3,
      damping: 10,
      maxForce: 10000,
    });
    for (let i = 0; i < 120; i++) world.advance(FIXED);
    const pose = world.getPose(arm);
    expect(Math.hypot(pose[0], pose[1])).toBeGreaterThan(1.2);
    expect(Math.hypot(pose[0], pose[1])).toBeLessThan(1.8);
    expect(Math.abs(Math.atan2(pose[1], pose[0]))).toBeGreaterThan(0.5);
    world.free();
  });

  it("rope joint caps the anchor distance", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const anchor = world.addBody("sphere", [0.25], {
      position: [0, 0, 0],
      fixed: true,
    });
    const bob = world.addBody("sphere", [0.25], {
      position: [1, 0, 0],
      linvel: [5, 0, 0],
    });
    world.addImpulseJoint(anchor, bob, "rope", {
      length: 2,
      contactsEnabled: false,
    });
    for (let i = 0; i < 120; i++) world.advance(FIXED);
    const pose = world.getPose(bob);
    expect(Math.hypot(...pose)).toBeLessThanOrEqual(2.2);
    expect(Math.hypot(...pose)).toBeGreaterThan(1.5);
    expect(() =>
      world.addMultibodyJoint(anchor, bob, "rope", { length: 1 }),
    ).toThrow(RangeError);
    expect(() => world.addImpulseJoint(anchor, bob, "rope")).toThrow(
      RangeError,
    );
    world.free();
  });

  it("spring joint pulls bodies toward rest length", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const anchor = world.addBody("sphere", [0.25], {
      position: [0, 0, 0],
      fixed: true,
    });
    const bob = world.addBody("sphere", [0.25], { position: [3, 0, 0] });
    world.addImpulseJoint(anchor, bob, "spring", {
      restLength: 1,
      stiffness: 50,
      damping: 1,
      contactsEnabled: false,
    });
    let minDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 120; i++) {
      world.advance(FIXED);
      minDistance = Math.min(minDistance, Math.hypot(...world.getPose(bob)));
    }
    expect(minDistance).toBeLessThan(1.8);
    expect(world.getPose(bob).every(Number.isFinite)).toBe(true);
    world.free();
  });

  it("generic joint locks masked axes; fixed joint takes frame quats", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [0.5, 0.5, 0.5], {
      position: [0, 0, 0],
      fixed: true,
    });
    const b = world.addBody("box", [0.5, 0.5, 0.5], {
      position: [1, 0, 0],
      linvel: [0, 3, 0],
    });
    // Lock all linear axes (1|2|4), rotation free: b stays at the anchor.
    world.addImpulseJoint(a, b, "generic", {
      axesMask: 0b000111,
      anchor1: [0, 0, 0],
      anchor2: [-1, 0, 0],
      contactsEnabled: false,
    });
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    expect(Math.hypot(...world.getPose(b))).toBeGreaterThan(0.7);
    expect(Math.hypot(...world.getPose(b))).toBeLessThan(1.3);
    expect(() => world.addImpulseJoint(a, b, "generic")).toThrow(RangeError);
    expect(() =>
      world.configureJointMotor("joint-999", { targetVel: 1 }),
    ).toThrow(RangeError);
    const c = world.addBody("box", [0.5, 0.5, 0.5], { position: [3, 0, 0] });
    const fixed = world.addImpulseJoint(a, c, "fixed", {
      anchor1: [3, 0, 0],
      anchor2: [0, 0, 0],
      frame1: quatFromEulerDeg([0, 0, 0]),
      frame2: quatFromEulerDeg([0, 0, 0]),
      contactsEnabled: false,
    });
    expect(() => world.configureJointMotor(fixed, { targetVel: 1 })).toThrow(
      RangeError,
    );
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getPose(c)[0]).toBeCloseTo(3, 3);
    world.free();
  });
});
