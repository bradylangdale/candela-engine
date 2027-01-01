import { describe, expect, it } from "vitest";
import { FIXED } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

describe("PhysicsWorld M3-2 removal, joints, and collision response", () => {
  it("removes bodies and reports velocity", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const id = world.addBody("box", [1, 1, 1], { position: [0, 5, 0] });
    world.advance(FIXED);
    expect(world.getVelocity(id)[1]).toBeLessThan(0);
    world.removeBody(id);
    expect(world.getStats().bodyCount).toBe(0);
    expect(() => world.getPose(id)).toThrow(RangeError);
    expect(() => world.removeBody(id)).toThrow(RangeError);
    world.free();
  });

  it("prismatic impulse joint keeps two bodies joined and respects limits", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    const b = world.addBody("box", [1, 1, 1], {
      position: [1, 0, 0],
      linvel: [3, 0, 0],
    });
    // Facing-face anchors coincide in world space at x=0.5, so the
    // prismatic coordinate starts at 0 and limits bound the travel.
    const joint = world.addImpulseJoint(a, b, "prismatic", {
      axis: [1, 0, 0],
      anchor1: [0.5, 0, 0],
      anchor2: [-0.5, 0, 0],
      limits: [-0.25, 0.25],
      contactsEnabled: false,
    });
    expect(world.getStats().jointCount).toBe(1);
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    const pa = world.getPose(a);
    const pb = world.getPose(b);
    expect(pa.every(Number.isFinite)).toBe(true);
    expect(pb.every(Number.isFinite)).toBe(true);
    // Relative travel along the axis stays within limits (plus slack).
    expect(Math.abs(pb[0] - pa[0] - 1)).toBeLessThanOrEqual(0.35);
    world.removeJoint(joint);
    expect(world.getStats().jointCount).toBe(0);
    world.free();
  });

  it("multibody revolute joint holds two bodies without explosion", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    const b = world.addBody("box", [1, 1, 1], { position: [1, 0, 0] });
    // Facing-face anchors coincide at x=0.5; revolute about Z keeps
    // the anchor coincident, so the pair stays joined at separation 1.
    world.addMultibodyJoint(a, b, "revolute", {
      axis: [0, 0, 1],
      anchor1: [0.5, 0, 0],
      anchor2: [-0.5, 0, 0],
      contactsEnabled: false,
    });
    expect(world.getStats().jointCount).toBe(1);
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    const pa = world.getPose(a);
    const pb = world.getPose(b);
    expect(pa.every(Number.isFinite)).toBe(true);
    expect(pb.every(Number.isFinite)).toBe(true);
    const separation = Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
    expect(separation).toBeGreaterThan(0.5);
    expect(separation).toBeLessThan(3);
    world.free();
  });

  it("dynamic box falls onto a fixed plane and rests, deterministically", () => {
    const run = (): [number, number, number] => {
      const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
      world.addBody("box", [10, 1, 10], {
        position: [0, -0.5, 0],
        fixed: true,
      });
      const id = world.addBody("box", [1, 1, 1], { position: [0, 3, 0] });
      for (let i = 0; i < 300; i++) world.advance(FIXED);
      const pose = world.getPose(id);
      const vel = world.getVelocity(id);
      world.free();
      return [pose[1], Math.hypot(vel[0], vel[1], vel[2]), pose[0]];
    };
    const first = run();
    const second = run();
    expect(first).toEqual(second);
    // Resting on the plane top (y=0): box centre at half its height.
    expect(first[0]).toBeCloseTo(0.5, 1);
    expect(first[1]).toBeLessThan(0.1);
    expect(Math.abs(first[2])).toBeLessThan(0.1);
  });

  it("rejects joint validation errors", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    const b = world.addBody("box", [1, 1, 1], { position: [2, 0, 0] });
    expect(() => world.addImpulseJoint(a, a, "prismatic")).toThrow(RangeError);
    expect(() => world.addImpulseJoint(a, "nope", "prismatic")).toThrow(
      RangeError,
    );
    expect(() =>
      world.addImpulseJoint(a, b, "prismatic", { limits: [1, -1] }),
    ).toThrow(RangeError);
    world.free();
  });
});
