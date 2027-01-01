import { describe, expect, it } from "vitest";
import { SPONZA_PROXIES } from "../../engine/src/proxies";
import { PhysicsWorld } from "./physics";
import { addProxyColliders, proxyColliderSpec } from "./proxies";

const FIXED = 1 / 60;

function run(world: PhysicsWorld, seconds: number): void {
  for (let i = 0; i < Math.round(seconds / FIXED); i++) world.advance(FIXED);
}

function speed(state: { linvel: readonly [number, number, number] }): number {
  return Math.hypot(state.linvel[0], state.linvel[1], state.linvel[2]);
}

describe("Sponza proxy colliders (#264) — same array as GI capture", () => {
  it("proxyColliderSpec round-trips floor min/max to centre + full extents", () => {
    const floor = SPONZA_PROXIES[0];
    if (!floor) throw new Error("SPONZA_PROXIES missing floor entry");
    const spec = proxyColliderSpec(floor);
    expect(spec.center).toEqual([0, -0.1, 0]);
    expect(spec.size).toEqual([20, 0.2, 16]);
  });

  it("addProxyColliders adds one fixed body per proxy, in order", () => {
    const world = new PhysicsWorld();
    const ids = addProxyColliders(world, SPONZA_PROXIES);
    expect(ids).toHaveLength(SPONZA_PROXIES.length);
    expect(new Set(ids).size).toBe(ids.length);
    world.free();
  });

  it("crate dropped in the nave settles on the proxy floor", () => {
    const world = new PhysicsWorld();
    addProxyColliders(world, SPONZA_PROXIES);
    const id = world.addBody("box", [1, 1, 1], { position: [0, 3, 0] });
    run(world, 2);
    const state = world.getBodyState(id);
    expect(state.position[1]).toBeCloseTo(0.5, 1);
    expect(speed(state)).toBeLessThan(0.15);
    world.free();
  });

  it("crate dropped on the podium settles on the ledge top (y=1.0)", () => {
    const world = new PhysicsWorld();
    addProxyColliders(world, SPONZA_PROXIES);
    const id = world.addBody("box", [1, 1, 1], { position: [0, 2.5, -7] });
    run(world, 2);
    const state = world.getBodyState(id);
    expect(state.position[1]).toBeCloseTo(1.5, 1);
    expect(speed(state)).toBeLessThan(0.15);
    world.free();
  });

  it("crate pushed through the doorway passes the north wall plane", () => {
    const world = new PhysicsWorld();
    addProxyColliders(world, SPONZA_PROXIES, { friction: 0.1 });
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 0.55, 6.5],
      linvel: [0, 0, 3],
      friction: 0.1,
    });
    run(world, 0.55); // at the crossing, before the crate leaves the floor plane
    const state = world.getBodyState(id);
    expect(state.position[2]).toBeGreaterThan(7.9);
    expect(state.position[1]).toBeCloseTo(0.5, 1);
    world.free();
  });

  it("fast crate with CCD does not tunnel through the floor", () => {
    const world = new PhysicsWorld();
    addProxyColliders(world, SPONZA_PROXIES);
    const id = world.addBody("box", [1, 1, 1], {
      position: [0, 3, 0],
      linvel: [0, -20, 0],
      ccd: true,
    });
    run(world, 1.5);
    const state = world.getBodyState(id);
    expect(state.position[1]).toBeGreaterThanOrEqual(0.45);
    world.free();
  });
});
