import { describe, expect, it } from "vitest";
import { FIXED, fallingWorld } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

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

  it("steps headless with no GL context: stats and candela handle agree", () => {
    const { world } = fallingWorld();
    world.advance(0.1);
    expect(world.candela).toEqual(world.getStats());
    expect(world.candela.stepCount).toBeGreaterThan(0);
    expect(world.candela.bodyCount).toBe(1);
    world.free();
  });
});
