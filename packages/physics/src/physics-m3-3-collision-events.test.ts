import { describe, expect, it } from "vitest";
import { FIXED } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

describe("PhysicsWorld M3-3 collision events", () => {
  function boxOnPlane(): { world: PhysicsWorld; box: string; plane: string } {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const plane = world.addBody("box", [10, 1, 10], {
      position: [0, -0.5, 0],
      fixed: true,
    });
    const box = world.addBody("box", [1, 1, 1], { position: [0, 3, 0] });
    return { world, box, plane };
  }

  it("fires added exactly once on impact and removed exactly once on separation", () => {
    const { world, box } = boxOnPlane();
    const events: { added: boolean }[] = [];
    world.onCollision((e) => events.push({ added: e.added }));
    // Fall until impact (rest), well past first contact.
    for (let i = 0; i < 120 && events.filter((e) => e.added).length === 0; i++)
      world.advance(FIXED);
    expect(events.filter((e) => e.added)).toHaveLength(1);
    expect(events.filter((e) => !e.added)).toHaveLength(0);
    // Separation: removing the resting body ends the contact once.
    world.removeBody(box);
    for (let i = 0; i < 5; i++) world.advance(FIXED);
    expect(events.filter((e) => e.added)).toHaveLength(1);
    expect(events.filter((e) => !e.added)).toHaveLength(1);
    world.free();
  });

  it("surfaces a contact-force event with positive magnitude for a resting box", () => {
    const { world } = boxOnPlane();
    const forces: { total: number; max: number }[] = [];
    world.onContactForce((e) =>
      forces.push({ total: e.totalForceMagnitude, max: e.maxForceMagnitude }),
    );
    for (let i = 0; i < 300; i++) world.advance(FIXED);
    expect(forces.length).toBeGreaterThan(0);
    expect(forces.every((f) => f.total > 0 && f.max > 0)).toBe(true);
    expect(Math.max(...forces.map((f) => f.total))).toBeGreaterThan(1);
    world.free();
  });

  it("multi-step frames drain in step order without loss or duplication", () => {
    const multi = boxOnPlane();
    const multiAdded: number[] = [];
    let stepAtAdded = -1;
    const before = multi.world.getStats().stepCount;
    multi.world.onCollision((e) => {
      if (e.added) {
        stepAtAdded = multi.world.getStats().stepCount;
        multiAdded.push(1);
      }
    });
    // One slow frame: several fixed steps in a single advance().
    for (let frame = 0; frame < 30 && multiAdded.length === 0; frame++)
      multi.world.advance(5 * FIXED);
    expect(multiAdded).toHaveLength(1);
    expect(stepAtAdded).toBeGreaterThan(before);
    multi.world.free();

    // Same sequence via single steps gives the same single added event.
    const single = boxOnPlane();
    let addedCount = 0;
    single.world.onCollision((e) => {
      if (e.added) addedCount += 1;
    });
    for (let i = 0; i < 120 && addedCount === 0; i++)
      single.world.advance(FIXED);
    expect(addedCount).toBe(1);
    single.world.free();
  });

  it("unsubscribe stops delivery and handler sees typed body ids", () => {
    const { world, box, plane } = boxOnPlane();
    const seen: string[][] = [];
    const off = world.onCollision((e) => seen.push([e.bodyA, e.bodyB]));
    for (let i = 0; i < 120 && seen.length === 0; i++) world.advance(FIXED);
    expect(seen).toHaveLength(1);
    expect(new Set(seen[0]).has(box) || new Set(seen[0]).has(plane)).toBe(true);
    off();
    world.removeBody(box);
    for (let i = 0; i < 5; i++) world.advance(FIXED);
    expect(seen).toHaveLength(1);
    world.free();
  });
});
