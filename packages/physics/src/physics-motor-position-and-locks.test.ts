import { describe, expect, it } from "vitest";
import { FIXED } from "./physics-test-helpers";
import { PhysicsWorld } from "./physics";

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
