import { describe, expect, it } from "vitest";
import {
  eulerDegFromQuat,
  PhysicsWorld,
  quatFromEulerDeg,
  quatMultiply,
  quatSlerp,
} from "./physics";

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

  it("steps headless with no GL context: stats and candela handle agree", () => {
    const { world } = fallingWorld();
    world.advance(0.1);
    expect(world.candela).toEqual(world.getStats());
    expect(world.candela.stepCount).toBeGreaterThan(0);
    expect(world.candela.bodyCount).toBe(1);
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

describe("PhysicsWorld #217 rotation", () => {
  it("quat/euler helpers round-trip (XYZ intrinsic)", () => {
    const euler: [number, number, number] = [30, -20, 45];
    const back = eulerDegFromQuat(quatFromEulerDeg(euler));
    expect(back[0]).toBeCloseTo(30, 9);
    expect(back[1]).toBeCloseTo(-20, 9);
    expect(back[2]).toBeCloseTo(45, 9);
    // qx * qy * qz composition and slerp midpoint.
    const q = quatMultiply(
      quatFromEulerDeg([90, 0, 0]),
      quatFromEulerDeg([0, 0, 90]),
    );
    expect(q).toEqual(quatFromEulerDeg([90, 0, 90]));
    const mid = eulerDegFromQuat(
      quatSlerp([0, 0, 0, 1], quatFromEulerDeg([0, 0, 90]), 0.5),
    );
    expect(mid[2]).toBeCloseTo(45, 9);
    expect(() => quatFromEulerDeg([0, Number.NaN, 0])).toThrow(RangeError);
  });

  it("angvel integrates rotation; euler and interpolated transform follow", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0, 0],
      angvel: [0, 0, 2],
    });
    for (let i = 0; i < 30; i++) world.advance(FIXED); // 0.5s at 2 rad/s = 1 rad
    expect(world.getEulerDeg(id)[2]).toBeGreaterThan(40);
    expect(world.getEulerDeg(id)[2]).toBeLessThan(75);
    const q = world.getRotation(id);
    expect(Math.hypot(...q)).toBeCloseTo(1, 6);
    expect(world.getAngvel(id)[2]).toBeCloseTo(2, 3);
    // Half a frame of alpha: interpolated rotation sits between prev/current.
    const before = world.getEulerDeg(id)[2];
    world.advance(FIXED); // one more step
    world.advance(FIXED / 2); // alpha 0.5, no step
    const interp = eulerDegFromQuat(
      world.getInterpolatedTransform(id).rotation,
    )[2];
    expect(interp).toBeGreaterThan(before);
    expect(interp).toBeLessThan(world.getEulerDeg(id)[2]);
    world.free();
  });

  it("setPose/setEulerDeg teleport and reset interpolation origin", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("box", [1, 1, 1], { eulerDeg: [0, 0, 30] });
    expect(world.getEulerDeg(id)[2]).toBeCloseTo(30, 5);
    world.setPose(id, [1, 2, 3], quatFromEulerDeg([0, 45, 0]));
    expect(world.getPose(id)).toEqual([1, 2, 3]);
    expect(world.getEulerDeg(id)[1]).toBeCloseTo(45, 5);
    expect(world.getInterpolatedPose(id)).toEqual([1, 2, 3]);
    world.setEulerDeg(id, [10, 0, 0]);
    expect(world.getEulerDeg(id)[0]).toBeCloseTo(10, 5);
    world.setPosition(id, [0, 0, 0]);
    world.setRotation(id, [0, 0, 0, 2]); // normalized internally
    expect(world.getRotation(id)).toEqual([0, 0, 0, 1]);
    expect(() => world.setRotation(id, [0, 0, 0, 0])).toThrow(RangeError);
    world.free();
  });

  it("tumbling box settles flat on a plane", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    world.addBody("box", [20, 1, 20], { position: [0, -0.5, 0], fixed: true });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 2, 0],
      eulerDeg: [30, 20, 10],
      angvel: [1, 2, 0.5],
    });
    for (let i = 0; i < 600; i++) world.advance(FIXED);
    expect(world.getPose(id)[1]).toBeGreaterThan(0.4);
    expect(world.getPose(id)[1]).toBeLessThan(0.65);
    expect(Math.hypot(...world.getLinvel(id))).toBeLessThan(0.1);
    expect(Math.hypot(...world.getAngvel(id))).toBeLessThan(0.5);
    world.free();
  });
});

describe("PhysicsWorld #217 forces and body controls", () => {
  it("torque and impulse-at-point change angular velocity", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [1, 1, 1], { position: [0, 0, 0] });
    world.applyImpulseAtPoint(a, [0, 1, 0], [0.5, 0, 0]);
    expect(world.getAngvel(a)[2]).toBeGreaterThan(0.1);
    expect(world.getLinvel(a)[1]).toBeGreaterThan(0);
    const b = world.addBody("box", [1, 1, 1], { position: [5, 0, 0] });
    world.addTorque(b, [0, 0, 5]);
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getAngvel(b)[2]).toBeGreaterThan(0.5);
    world.resetForces(b);
    const spun = world.getAngvel(b)[2];
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getAngvel(b)[2]).toBeCloseTo(spun, 3);
    // Force + angular impulse + velocity setters.
    const c = world.addBody("sphere", [0.5], { position: [-5, 0, 0] });
    world.addForce(c, [10, 0, 0]);
    world.applyAngularImpulse(c, [0, 0, 0.1]);
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getLinvel(c)[0]).toBeGreaterThan(0.5);
    expect(world.getAngvel(c)[2]).toBeGreaterThan(0);
    world.setLinvel(c, [0, 0, 0]);
    world.setAngvel(c, [0, 0, 0]);
    expect(world.getVelocity(c)).toEqual([0, 0, 0]);
    world.free();
  });

  it("gravity scale 0 floats; runtime setters and world gravity work", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const floater = world.addBody("sphere", [0.5], {
      position: [0, 10, 0],
      gravityScale: 0,
    });
    const faller = world.addBody("sphere", [0.5], { position: [2, 10, 0] });
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    expect(world.getPose(floater)[1]).toBeCloseTo(10, 6);
    expect(world.getPose(faller)[1]).toBeLessThan(9);
    world.setGravityScale(faller, 0);
    world.setLinvel(faller, [0, 0, 0]);
    const y = world.getPose(faller)[1];
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getPose(faller)[1]).toBeCloseTo(y, 6);
    expect(world.getGravity()).toEqual([0, -9.81, 0]);
    world.setGravity([0, 0, 0]);
    expect(world.getGravity()).toEqual([0, 0, 0]);
    world.free();
  });

  it("sleep/wake, damping, locks, dominance, ccd, enabled, body type", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 5, 0],
      sleeping: true,
    });
    expect(world.isSleeping(id)).toBe(true);
    world.advance(FIXED);
    expect(world.getPose(id)[1]).toBeCloseTo(5, 6);
    world.wakeUp(id);
    expect(world.isSleeping(id)).toBe(false);
    for (let i = 0; i < 30; i++) world.advance(FIXED);
    expect(world.getPose(id)[1]).toBeLessThan(5);
    world.sleep(id);
    expect(world.isSleeping(id)).toBe(true);
    world.setDamping(id, 0.1, 0.2);
    world.setCcd(id, true);
    world.setDominanceGroup(id, 3);
    world.lockRotations(id, true);
    world.setEnabledTranslations(id, [true, false, true]);
    world.setEnabledRotations(id, [false, false, false]);
    world.lockTranslations(id, false);
    expect(world.getBodyState(id).ccd).toBe(true);
    expect(() => world.setDominanceGroup(id, 200)).toThrow(RangeError);
    world.setEnabled(id, false);
    expect(world.isEnabled(id)).toBe(false);
    world.setEnabled(id, true);
    world.setBodyType(id, "fixed");
    expect(world.getBodyState(id).bodyType).toBe("fixed");
    expect(world.getBodyState(id).fixed).toBe(true);
    world.free();
  });

  it("mass/material state and setters", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [1, 2, 3],
      density: 2,
      friction: 0.9,
      restitution: 0.4,
      frictionCombine: "max",
      restitutionCombine: "min",
      contactSkin: 0.01,
    });
    const state = world.getBodyState(id);
    expect(state.kind).toBe("box");
    expect(state.bodyType).toBe("dynamic");
    expect(state.mass).toBeCloseTo(2, 4); // density 2 * volume 1
    expect(state.density).toBeCloseTo(2, 6);
    expect(state.friction).toBeCloseTo(0.9, 6);
    expect(state.restitution).toBeCloseTo(0.4, 6);
    expect(state.sensor).toBe(false);
    expect(world.listBodyStates()).toHaveLength(1);
    expect(world.getCenterOfMass(id)[0]).toBeCloseTo(1, 5);
    expect(world.getInertia(id).every((n) => n > 0)).toBe(true);
    world.setDensity(id, 5);
    expect(world.getMass(id)).toBeCloseTo(5, 4);
    world.setMass(id, 3);
    expect(world.getMass(id)).toBeCloseTo(3, 4);
    world.setAdditionalMass(id, 2);
    expect(world.getMass(id)).toBeCloseTo(5, 4);
    world.setFriction(id, 0.1);
    world.setRestitution(id, 0.2);
    world.setContactSkin(id, 0.02);
    expect(world.getFriction(id)).toBeCloseTo(0.1, 6);
    expect(world.getRestitution(id)).toBeCloseTo(0.2, 6);
    expect(() => world.setDensity(id, -1)).toThrow(RangeError);
    // Spawn-time additionalMass adds to collider mass; mass beats density.
    const heavy = world.addBody("box", [1, 1, 1], {
      position: [5, 0, 0],
      density: 1,
      additionalMass: 2,
    });
    expect(world.getMass(heavy)).toBeCloseTo(3, 4);
    const explicit = world.addBody("box", [1, 1, 1], {
      position: [7, 0, 0],
      density: 100,
      mass: 4,
    });
    expect(world.getMass(explicit)).toBeCloseTo(4, 4);
    world.setSensor(explicit, true);
    expect(world.isSensor(explicit)).toBe(true);
    world.setSensor(explicit, false);
    expect(world.isSensor(explicit)).toBe(false);
    world.free();
  });
});

describe("PhysicsWorld #217 kinematic bodies and sensors", () => {
  it("kinematic-position body moves via setNextKinematicPose and pushes dynamic", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    world.addBody("box", [20, 1, 20], { position: [0, -0.5, 0], fixed: true });
    const ball = world.addBody("sphere", [0.5], { position: [0, 0.5, 0] });
    const pusher = world.addBody("box", [1, 1, 1], {
      position: [-2, 0.5, 0],
      bodyType: "kinematic-position",
    });
    for (let i = 1; i <= 90; i++) {
      world.setNextKinematicPose(pusher, [-2 + 0.03 * i, 0.5, 0], [0, 0, 0, 1]);
      world.advance(FIXED);
    }
    expect(world.getPose(pusher)[0]).toBeCloseTo(0.7, 4);
    expect(world.getPose(ball)[0]).toBeGreaterThan(0.8);
    world.free();
  });

  it("kinematic-velocity body moves at its set velocity", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0, 0],
      bodyType: "kinematic-velocity",
      linvel: [1, 0, 0],
    });
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    expect(world.getPose(id)[0]).toBeCloseTo(1, 3);
    expect(world.getPose(id)[1]).toBeCloseTo(0, 6); // gravity ignored
    world.free();
  });

  it("sensor fires onSensor (not onCollision) and does not block", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const zone = world.addBody("box", [4, 1, 4], {
      position: [0, 2, 0],
      fixed: true,
      sensor: true,
    });
    const ball = world.addBody("sphere", [0.5], { position: [0, 5, 0] });
    const sensorEvents: { added: boolean; bodyA: string; bodyB: string }[] = [];
    let collisions = 0;
    const off = world.onSensor((e) => sensorEvents.push(e));
    world.onCollision(() => {
      collisions += 1;
    });
    for (let i = 0; i < 180; i++) world.advance(FIXED);
    expect(sensorEvents.filter((e) => e.added)).toHaveLength(1);
    expect(sensorEvents.filter((e) => !e.added)).toHaveLength(1);
    expect(new Set([sensorEvents[0]!.bodyA, sensorEvents[0]!.bodyB])).toEqual(
      new Set([zone, ball]),
    );
    expect(collisions).toBe(0);
    expect(world.getPose(ball)[1]).toBeLessThan(0); // fell straight through
    expect(world.isSensor(zone)).toBe(true);
    off();
    world.free();
  });

  it("collision groups filter out interaction", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    world.addBody("box", [10, 1, 10], {
      position: [0, -0.5, 0],
      fixed: true,
      collisionGroups: { memberships: 0b10, filter: 0b10 },
    });
    const ghost = world.addBody("box", [1, 1, 1], {
      position: [0, 3, 0],
      collisionGroups: { memberships: 0b01, filter: 0b01 },
    });
    expect(world.getCollisionGroups(ghost)).toEqual({
      memberships: 1,
      filter: 1,
    });
    for (let i = 0; i < 120; i++) world.advance(FIXED);
    expect(world.getPose(ghost)[1]).toBeLessThan(0); // fell through floor
    expect(() =>
      world.setCollisionGroups(ghost, { memberships: 0x10000, filter: 1 }),
    ).toThrow(RangeError);
    world.setSolverGroups(ghost, { memberships: 0xffff, filter: 0xffff });
    expect(world.getSolverGroups(ghost)).toEqual({
      memberships: 0xffff,
      filter: 0xffff,
    });
    world.free();
  });
});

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
    expect(all[0]!.toi).toBeLessThan(all[1]!.toi);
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

describe("PhysicsWorld #217 motor position + locks", () => {
  it("prismatic motor drives toward target position", () => {
    const world = new PhysicsWorld({ gravity: [0, 0, 0] });
    const a = world.addBody("box", [0.5, 0.5, 0.5], {
      position: [0, 0, 0],
      fixed: true,
    });
    const b = world.addBody("box", [0.5, 0.5, 0.5], { position: [1, 0, 0] });
    const joint = world.addImpulseJoint(a, b, "prismatic", {
      axis: [1, 0, 0],
      anchor1: [0, 0, 0],
      anchor2: [-1, 0, 0],
      limits: [-2, 2],
      contactsEnabled: false,
    });
    world.configureJointMotor(joint, {
      targetPos: 1,
      stiffness: 50,
      damping: 5,
      maxForce: 10000,
      model: "acceleration",
    });
    for (let i = 0; i < 180; i++) world.advance(FIXED);
    // Joint coordinate 1 => b centre at x = 1 (anchor offset) + 1.
    expect(world.getPose(b)[0]).toBeGreaterThan(1.5);
    expect(world.getPose(b)[0]).toBeLessThan(2.5);
    expect(Math.abs(world.getPose(b)[1])).toBeLessThan(0.1);
    world.free();
  });

  it("lockRotations and enabledTranslations constrain motion", () => {
    const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 5, 0],
      angvel: [0, 0, 5],
      lockRotations: true,
      enabledTranslations: [false, true, false],
      linvel: [3, 0, 3],
    });
    for (let i = 0; i < 60; i++) world.advance(FIXED);
    expect(world.getEulerDeg(id)[2]).toBeCloseTo(0, 4);
    expect(world.getPose(id)[0]).toBeCloseTo(0, 4);
    expect(world.getPose(id)[2]).toBeCloseTo(0, 4);
    expect(world.getPose(id)[1]).toBeLessThan(5);
    world.free();
  });
});
