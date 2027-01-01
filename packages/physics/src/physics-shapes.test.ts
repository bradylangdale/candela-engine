import { describe, expect, it } from "vitest";
import { PhysicsWorld } from "./physics";
import { FIXED } from "./physics-test-helpers";

describe("PhysicsWorld #217 shapes", () => {
  function dropAndRest(
    setup: (world: PhysicsWorld) => string,
    expectedY: [number, number],
  ): void {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    world.addBody("box", [20, 1, 20], { position: [0, -0.5, 0], fixed: true });
    const id = setup(world);
    for (let i = 0; i < 300; i++) world.advance(FIXED);
    expect(world.getPose(id)[1]).toBeGreaterThan(expectedY[0]);
    expect(world.getPose(id)[1]).toBeLessThan(expectedY[1]);
    expect(Math.hypot(...world.getLinvel(id))).toBeLessThan(0.2);
    world.free();
  }

  it("cylinder, cone, and round shapes spawn and rest", () => {
    dropAndRest(
      (w) => w.addBody("cylinder", [0.5, 0.5], { position: [0, 2, 0] }),
      [0.4, 0.6],
    );
    dropAndRest(
      (w) => w.addBody("round-box", [1, 1, 1, 0.1], { position: [0, 2, 0] }),
      [0.4, 0.6],
    );
    dropAndRest(
      (w) =>
        w.addBody("round-cylinder", [0.5, 0.5, 0.1], { position: [0, 2, 0] }),
      [0.4, 0.6],
    );
    // Cone point-up rests on its base; round-cone likewise.
    dropAndRest(
      (w) => w.addBody("cone", [0.5, 0.5], { position: [0, 2, 0] }),
      [0.35, 0.65],
    );
    dropAndRest(
      (w) => w.addBody("round-cone", [0.5, 0.5, 0.1], { position: [0, 2, 0] }),
      [0.35, 0.65],
    );
    expect(() => {
      const w = new PhysicsWorld();
      w.addBody("round-box", [1, 1, 1, 0.5]);
    }).toThrow(RangeError);
  });

  it("convex-hull body rests on a floor", () => {
    const points: number[] = [];
    for (const x of [-0.5, 0.5])
      for (const y of [-0.5, 0.5])
        for (const z of [-0.5, 0.5]) points.push(x, y, z);
    dropAndRest(
      (w) => w.addBody("convex-hull", [], { position: [0, 2, 0], points }),
      [0.4, 0.6],
    );
    const world = new PhysicsWorld();
    expect(() =>
      world.addBody("convex-hull", [], {
        points: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0],
      }),
    ).toThrow(RangeError); // coplanar
    world.free();
  });

  it("trimesh, heightfield, and halfspace floors hold a box", () => {
    const restOn = (addFloor: (w: PhysicsWorld) => void): void => {
      const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
      addFloor(world);
      const box = world.addBody("box", [1, 1, 1], { position: [0, 2, 0] });
      for (let i = 0; i < 300; i++) world.advance(FIXED);
      expect(world.getPose(box)[1]).toBeGreaterThan(0.4);
      expect(world.getPose(box)[1]).toBeLessThan(0.65);
      world.free();
    };
    restOn((w) =>
      w.addBody("trimesh", [], {
        fixed: true,
        vertices: [-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5],
        indices: [0, 3, 2, 0, 2, 1],
      }),
    );
    restOn((w) =>
      w.addBody("heightfield", [], {
        fixed: true,
        heights: [0, 0, 0, 0],
        rows: 2,
        cols: 2,
        scale: [10, 1, 10],
      }),
    );
    restOn((w) =>
      w.addBody("halfspace", [], { fixed: true, normal: [0, 1, 0] }),
    );
  });

  it("segment, triangle, and polyline spawn as fixed geometry", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const seg = world.addBody("segment", [], {
      fixed: true,
      a: [-2, 0, 0],
      b: [2, 0, 0],
    });
    const tri = world.addBody("triangle", [], {
      fixed: true,
      position: [0, 0, 3],
      a: [-2, 0, -2],
      b: [2, 0, -2],
      c: [0, 0, 2],
    });
    const line = world.addBody("polyline", [], {
      fixed: true,
      position: [0, 0, -3],
      vertices: [-2, 0, 0, 0, 0, 0, 2, 0, 0],
    });
    expect(world.getBodyState(seg).kind).toBe("segment");
    expect(world.getBodyState(tri).kind).toBe("triangle");
    expect(world.getBodyState(line).kind).toBe("polyline");
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getStats().bodyCount).toBe(3);
    expect(() =>
      world.addBody("trimesh", [], {
        vertices: [0, 0, 0, 1, 0, 0, 0, 0, 1],
        indices: [0, 1, 9],
      }),
    ).toThrow(RangeError);
    expect(() =>
      world.addBody("heightfield", [], {
        heights: [0, 0, 0],
        rows: 2,
        cols: 2,
      }),
    ).toThrow(RangeError);
    expect(() => world.addBody("halfspace", [], { normal: [0, 0, 0] })).toThrow(
      RangeError,
    );
    expect(() =>
      world.addBody("segment", [], { a: [0, 0, 0], b: [0, 0, 0] }),
    ).toThrow(RangeError);
    world.free();
  });

  it("clear() empties bodies and joints; ids keep counting", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    const b = world.addBody("box", [1, 1, 1], { position: [2, 0, 0] });
    world.addImpulseJoint(a, b, "spherical", { contactsEnabled: false });
    world.advance(FIXED);
    world.clear();
    expect(world.getStats().bodyCount).toBe(0);
    expect(world.getStats().jointCount).toBe(0);
    expect(world.listBodyStates()).toEqual([]);
    expect(world.listJoints()).toEqual([]);
    expect(() => world.getPose(a)).toThrow(RangeError);
    const c = world.addBody("sphere", [0.5], { position: [0, 0, 0] });
    expect(c).toBe("body-3"); // counters not reset, ids never reused
    world.advance(FIXED);
    expect(world.getPose(c)).toEqual([0, 0, 0]);
    world.free();
  });
});
