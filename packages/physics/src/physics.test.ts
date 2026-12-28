import { describe, expect, it } from "vitest";
import { PhysicsWorld, quatFromEulerDegrees } from "./physics";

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

describe("PhysicsWorld rotation (#217)", () => {
  it("spawns with orientation and angular velocity, then rotates", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const q0 = quatFromEulerDegrees(0, 0, 0);
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0, 0],
      rotation: q0,
      angvel: [0, 0, 2],
    });
    expect(world.getRotation(id)).toEqual([0, 0, 0, 1]);
    expect(world.getAngvel(id)).toEqual([0, 0, 2]);
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    const q = world.getRotation(id);
    // 0.5s at 2 rad/s about Z: w should drop below 1, z-component grow.
    expect(Math.hypot(q[0], q[1], q[2], q[3])).toBeCloseTo(1, 6);
    expect(q[3]).toBeLessThan(0.999);
    expect(Math.abs(q[2])).toBeGreaterThan(0.1);
    world.free();
  });

  it("setRotation / setAngvel / setLinvel take effect and validate", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("sphere", [0.5], { position: [0, 0, 0] });
    world.setRotation(id, quatFromEulerDegrees(0, 90, 0));
    const q = world.getRotation(id);
    expect(q[1]).toBeCloseTo(Math.SQRT1_2, 4);
    expect(q[3]).toBeCloseTo(Math.SQRT1_2, 4);
    world.setAngvel(id, [0, 1, 0]);
    expect(world.getAngvel(id)).toEqual([0, 1, 0]);
    world.setLinvel(id, [1, 2, 3]);
    expect(world.getVelocity(id)).toEqual([1, 2, 3]);
    expect(() => world.setRotation(id, [0, 0, 0, 0])).toThrow(RangeError);
    expect(() =>
      world.addBody("box", [1, 1, 1], { rotation: [0, Number.NaN, 0, 1] }),
    ).toThrow(RangeError);
    world.free();
  });

  it("torque impulse spins a free body; impulse moves it", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    world.applyTorqueImpulse(id, [0, 0, 1]);
    world.applyImpulse(id, [1, 0, 0]);
    expect(world.getAngvel(id)[2]).toBeGreaterThan(0);
    expect(world.getVelocity(id)[0]).toBeGreaterThan(0);
    world.free();
  });

  it("kinematic-position body can be driven via next-kinematic pose", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0, 0],
      kinematic: "position",
    });
    expect(world.getPose(id)).toEqual([0, 0, 0]);
    // Kinematic bodies don't integrate gravity; stepping is safe.
    world.advance(FIXED);
    expect(world.getPose(id)).toEqual([0, 0, 0]);
    world.free();
  });

  it("interpolated rotation slerps between prev and current", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0, 0],
      angvel: [0, 0, 4],
    });
    world.advance(FIXED);
    const after = world.getRotation(id);
    world.advance(FIXED / 2); // alpha 0.5
    const interp = world.getInterpolatedRotation(id);
    expect(Math.hypot(...interp)).toBeCloseTo(1, 6);
    // Halfway in angle: closer to identity than to the stepped pose.
    expect(Math.abs(interp[2])).toBeLessThan(Math.abs(after[2]));
    expect(Math.abs(interp[2])).toBeGreaterThan(0);
    world.free();
  });
});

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
