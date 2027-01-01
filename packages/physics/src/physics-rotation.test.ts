import { describe, expect, it } from "vitest";
import {
  eulerDegFromQuat,
  PhysicsWorld,
  quatFromEulerDeg,
  quatMultiply,
  quatSlerp,
} from "./physics";
import { FIXED } from "./physics-test-helpers";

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
