import { describe, expect, it } from "vitest";
import { PhysicsWorld } from "./physics";
import { FIXED } from "./physics-test-helpers";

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
