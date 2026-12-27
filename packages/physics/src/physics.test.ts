import { describe, expect, it } from "vitest";
import { PhysicsWorld } from "./physics";

const FIXED = 1 / 60;

function fallingWorld(): { world: PhysicsWorld; id: string } {
  const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
  const id = world.addBody("sphere", [0.5], { position: [0, 10, 0] });
  return { world, id };
}

describe("PhysicsWorld fixed-step accumulator", () => {
  it("steps only in whole fixed steps and exposes step count / accumulator", () => {
    const { world, id } = fallingWorld();
    expect(world.advance(FIXED / 2)).toBe(0);
    expect(world.getStats().stepCount).toBe(0);
    expect(world.getStats().accumulator).toBeCloseTo(FIXED / 2, 12);
    expect(world.advance(FIXED / 2)).toBe(1);
    expect(world.getStats().stepCount).toBe(1);
    expect(world.getStats().accumulator).toBeCloseTo(0, 12);
    expect(world.getPose(id)[1]).toBeLessThan(10);
    world.free();
  });

  it("is deterministic: same input sequence gives identical positions", () => {
    const a = fallingWorld();
    const b = fallingWorld();
    const frames = [0.016, 0.016, 0.033, 0.008, 0.05, 0.016];
    for (const dt of frames) {
      a.world.advance(dt);
      b.world.advance(dt);
    }
    expect(a.world.getPose(a.id)).toEqual(b.world.getPose(b.id));
    expect(a.world.getStats().stepCount).toBe(b.world.getStats().stepCount);
    expect(a.world.getStats().stepCount).toBeGreaterThan(0);
    a.world.free();
    b.world.free();
  });

  it("caps catch-up steps and drops excess time instead of spiralling", () => {
    const { world } = fallingWorld();
    const steps = world.advance(10); // 10s spike: capped at maxStepsPerFrame
    expect(steps).toBe(world.maxStepsPerFrame);
    expect(world.getStats().stepCount).toBe(world.maxStepsPerFrame);
    expect(world.getStats().accumulator).toBe(0);
    expect(world.getStats().droppedTime).toBeGreaterThan(0);
    expect(world.getStats().alpha).toBe(0);
    world.free();
  });

  it("rejects negative and non-finite frame times", () => {
    const { world } = fallingWorld();
    expect(() => world.advance(-0.016)).toThrow(RangeError);
    expect(() => world.advance(Number.NaN)).toThrow(RangeError);
    world.free();
  });

  it("honours configurable gravity", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("sphere", [0.5], { position: [0, 10, 0] });
    world.advance(FIXED);
    expect(world.getPose(id)[1]).toBeCloseTo(10, 10);
    world.free();
  });
});

describe("PhysicsWorld interpolation", () => {
  it("interpolates between prev and current state with accumulator alpha", () => {
    const { world, id } = fallingWorld();
    world.advance(FIXED); // one step; accumulator back to 0
    const afterStep = world.getPose(id);
    world.advance(FIXED / 2); // no step yet: alpha 0.5
    expect(world.getStats().alpha).toBeCloseTo(0.5, 12);
    const interp = world.getInterpolatedPose(id);
    // Halfway between the pre-step pose (y=10, untouched by gravity
    // before the first step) and the current pose.
    expect(interp[1]).toBeCloseTo((10 + afterStep[1]) / 2, 9);
    expect(interp[1]).toBeLessThan(10);
    expect(interp[1]).toBeGreaterThan(afterStep[1]);
    world.free();
  });

  it("no teleport on frame-time spike: interpolated pose stays between prev and current", () => {
    const { world, id } = fallingWorld();
    const frames = [0.016, 0.016, 0.25, 0.016, 0.016];
    for (const dt of frames) {
      world.advance(dt);
      const interp = world.getInterpolatedPose(id);
      const current = world.getPose(id);
      // Falling: prev >= interp >= current (alpha 0 => interp is prev).
      expect(interp[1]).toBeGreaterThanOrEqual(current[1] - 1e-9);
      expect(interp[1]).toBeLessThanOrEqual(10 + 1e-9);
    }
    expect(world.getStats().stepCount).toBeGreaterThan(0);
    world.free();
  });

  it("steps headless with no GL context: stats and lumen handle agree", () => {
    const { world } = fallingWorld();
    world.advance(0.1);
    expect(world.lumen).toEqual(world.getStats());
    expect(world.lumen.stepCount).toBeGreaterThan(0);
    expect(world.lumen.bodyCount).toBe(1);
    world.free();
  });
});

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
