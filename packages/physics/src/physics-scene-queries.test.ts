import { describe, expect, it } from "vitest";
import { PhysicsWorld } from "./physics";
import { FIXED } from "./physics-test-helpers";

describe("PhysicsWorld #217 scene queries", () => {
  it("raycastHit reports toi/point/normal; raycastAll sorts; projectPoint", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const near = world.addBody("sphere", [0.5], {
      position: [0, 0, -5],
      fixed: true,
    });
    const far = world.addBody("sphere", [0.5], {
      position: [0, 0, -10],
      fixed: true,
    });
    world.advance(FIXED);
    const hit = world.raycastHit([0, 0, 0], [0, 0, -1]);
    expect(hit?.bodyId).toBe(near);
    expect(hit?.toi).toBeCloseTo(4.5, 4);
    expect(hit?.point[2]).toBeCloseTo(-4.5, 4);
    expect(hit?.normal[2]).toBeCloseTo(1, 4);
    expect(world.raycastHit([0, 0, 0], [0, 1, 0])).toBeNull();
    expect(world.raycastHit([0, 0, 0], [0, 0, -1], 4)).toBeNull();
    const all = world.raycastAll([0, 0, 0], [0, 0, -1]);
    expect(all.map((h) => h.bodyId)).toEqual([near, far]);
    expect(all).toHaveLength(2);
    expect(all[0]?.toi).toBeLessThan(all[1]?.toi ?? Number.POSITIVE_INFINITY);
    const projection = world.projectPoint([0, 2, -5]);
    expect(projection?.bodyId).toBe(near);
    expect(projection?.point[1]).toBeCloseTo(0.5, 4);
    expect(projection?.isInside).toBe(false);
    expect(world.projectPoint([0, 0, -5])?.isInside).toBe(true);
    expect(() => world.raycastHit([0, 0, 0], [0, 0, 0])).toThrow(RangeError);
    world.free();
  });

  it("castShape sweeps to a wall; intersectionsWithShape finds overlaps", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const wall = world.addBody("box", [1, 4, 4], {
      position: [5, 0, 0],
      fixed: true,
    });
    world.advance(FIXED);
    const hit = world.castShape(
      "sphere",
      [0.5],
      [0, 0, 0],
      [0, 0, 0, 1],
      [1, 0, 0],
      10,
    );
    expect(hit?.bodyId).toBe(wall);
    expect(hit?.toi).toBeCloseTo(4, 3); // wall face 4.5 minus radius 0.5
    expect(hit?.normal[0]).toBeCloseTo(-1, 3);
    expect(
      world.castShape("sphere", [0.5], [0, 0, 0], [0, 0, 0, 1], [0, 1, 0], 10),
    ).toBeNull();
    expect(
      world.intersectionsWithShape("sphere", [1], [5, 0, 0], [0, 0, 0, 1]),
    ).toEqual([wall]);
    expect(
      world.intersectionsWithShape("sphere", [1], [-5, 0, 0], [0, 0, 0, 1]),
    ).toEqual([]);
    // Option-driven kinds work as cast shapes too.
    const points: number[] = [];
    for (const x of [-0.5, 0.5])
      for (const y of [-0.5, 0.5])
        for (const z of [-0.5, 0.5]) points.push(x, y, z);
    const hullHit = world.castShape(
      "convex-hull",
      [],
      [0, 0, 0],
      [0, 0, 0, 1],
      [1, 0, 0],
      10,
      { points },
    );
    expect(hullHit?.bodyId).toBe(wall);
    expect(hullHit?.toi).toBeCloseTo(4, 3);
    world.free();
  });
});
