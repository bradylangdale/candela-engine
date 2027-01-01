import { describe, expect, it } from "vitest";
import { FIXED } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

describe("PhysicsWorld bodies and queries", () => {
  it("adds box, sphere, and capsule bodies with stable ids", () => {
    const world = new PhysicsWorld();
    const box = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    const sphere = world.addBody("sphere", [0.5], { position: [2, 0, 0] });
    const capsule = world.addBody("capsule", [0.5, 0.25], {
      position: [-2, 0, 0],
    });
    expect(new Set([box, sphere, capsule]).size).toBe(3);
    expect(world.getStats().bodyCount).toBe(3);
    expect(world.getPose(box)).toEqual([0, 0, 0]);
    expect(() => world.addBody("box", [1, -1, 1])).toThrow(RangeError);
    expect(() => world.addBody("capsule", [0.5])).toThrow(RangeError);
    world.free();
  });

  it("raycast returns the hit body id, or null on a miss", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("sphere", [0.5], {
      position: [0, 0, -5],
      fixed: true,
    });
    expect(world.raycast([0, 0, 0], [0, 1, 0])).toBeNull();
    world.advance(FIXED); // queries settle after a step
    expect(world.raycast([0, 0, 0], [0, 0, -1])).toBe(id);
    world.free();
  });

  it("debugRender returns non-empty vertex/color buffers for a scene", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    world.addBody("box", [1, 1, 1], { position: [0, 0, 0], fixed: true });
    const buffers = world.debugRender();
    expect(buffers.vertices.length).toBeGreaterThan(0);
    expect(buffers.colors.length).toBeGreaterThan(0);
    expect(buffers.vertices.length % 3).toBe(0);
    expect(buffers.colors.length % 4).toBe(0);
    world.free();
  });

  it("validates constructor options", () => {
    expect(() => new PhysicsWorld({ fixedStep: 0 })).toThrow(RangeError);
    expect(() => new PhysicsWorld({ maxStepsPerFrame: 0 })).toThrow(RangeError);
    expect(() => new PhysicsWorld({ gravity: [0, Number.NaN, 0] })).toThrow(
      RangeError,
    );
  });
});
