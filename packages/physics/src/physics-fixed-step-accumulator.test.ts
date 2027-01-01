import { describe, expect, it } from "vitest";
import { FIXED, fallingWorld } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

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
