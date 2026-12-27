import { describe, expect, it } from "vitest";
import {
  createIdCounter,
  decodeStatePacket,
  encodeStatePacket,
  InputRegistry,
  LoadOnceGuard,
  normalizeError,
  PhysicsRegistry,
  SceneRegistry,
  TickRegistry,
} from "./plan";
import { buildWorkerSource, PYODIDE_VERSION } from "./worker-source";

describe("SceneRegistry", () => {
  it("spawns a box at the origin by default", () => {
    const registry = new SceneRegistry();
    const obj = registry.spawn("box");
    expect(obj.kind).toBe("box");
    expect(obj.position).toEqual([0, 0, 0]);
    expect(obj.rotation).toEqual([0, 0, 0]);
  });

  it("moves and rotates a spawned object", () => {
    const registry = new SceneRegistry();
    const obj = registry.spawn("box", [1, 2, 3]);
    registry.setPosition(obj.id, [4.5, 0, -1]);
    registry.rotate(obj.id, "y", 45);
    registry.rotate(obj.id, "y", 15);
    const after = registry.get(obj.id);
    expect(after?.position).toEqual([4.5, 0, -1]);
    expect(after?.rotation).toEqual([0, 60, 0]);
  });

  it("rejects non-finite positions and unknown ids", () => {
    const registry = new SceneRegistry();
    const obj = registry.spawn("sphere");
    expect(() => registry.setPosition(obj.id, [Number.NaN, 0, 0])).toThrow(
      RangeError,
    );
    expect(() => registry.setPosition("nope", [0, 0, 0])).toThrow(
      /unknown scene object/,
    );
    expect(() => registry.rotate("nope", "x", 10)).toThrow(
      /unknown scene object/,
    );
  });
});

describe("LoadOnceGuard", () => {
  it("runs the load hook once per loadId", () => {
    const guard = new LoadOnceGuard();
    expect(guard.shouldRun("script-a")).toBe(true);
    expect(guard.shouldRun("script-a")).toBe(false);
    expect(guard.shouldRun("script-b")).toBe(true);
    expect(guard.count("script-a")).toBe(1);
    expect(guard.count("never-loaded")).toBe(0);
  });
});

describe("state packets", () => {
  it("round-trips positions and rotations through Float32Array", () => {
    const registry = new SceneRegistry();
    const a = registry.spawn("box", [1.5, 0, 0]);
    registry.rotate(a.id, "y", 45);
    registry.spawn("sphere", [-2, 3, 4]);
    const packet = encodeStatePacket(registry.list());
    expect(packet.positions).toBeInstanceOf(Float32Array);
    expect(packet.positions.length).toBe(6);
    const decoded = decodeStatePacket(packet);
    expect(decoded[0]?.position).toEqual([1.5, 0, 0]);
    expect(decoded[0]?.rotation).toEqual([0, 45, 0]);
    expect(decoded[1]?.position).toEqual([-2, 3, 4]);
  });
});

describe("protocol helpers", () => {
  it("produces unique monotonic request ids", () => {
    const nextId = createIdCounter();
    expect([nextId(), nextId(), nextId()]).toEqual([1, 2, 3]);
  });

  it("normalizes errors", () => {
    expect(normalizeError(new Error("boom"))).toBe("boom");
    expect(normalizeError("plain")).toBe("plain");
    expect(normalizeError(42)).toBe("42");
  });
});

describe("worker source", () => {
  it("pins Pyodide v0.27.4 and injects the lumen module", () => {
    const source = buildWorkerSource();
    expect(PYODIDE_VERSION).toBe("v0.27.4");
    expect(source).toContain("https://cdn.jsdelivr.net/pyodide/v0.27.4/full");
    expect(source).toContain("loadPyodide");
    expect(source).toContain("lumen = _types.SimpleNamespace");
    expect(source).toContain("def spawn");
    expect(source).toContain("Float32Array");
  });

  it("injects the M4-2 typed API: physics.add_body, input.on, animate", () => {
    const source = buildWorkerSource();
    expect(source).toContain("def add_body");
    expect(source).toContain("def on_event");
    expect(source).toContain("_LumenInput");
    expect(source).toContain("_register_animate");
    expect(source).toContain("_run_tick_counted");
    expect(source).toContain("kind === 'tick'");
    expect(source).toContain("kind === 'event'");
  });
});

describe("PhysicsRegistry", () => {
  it("adds a body, integrates velocity under gravity, reads position back", () => {
    const reg = new PhysicsRegistry();
    const floor = reg.addBody("box", [4, 0.2, 4], {
      position: [0, -1, 0],
      fixed: true,
    });
    expect(floor.id).toBe("body-1");
    const ball = reg.addBody("sphere", [0.5], {
      position: [0, 3, 0],
      linvel: [1.5, 0, 0],
    });
    expect(ball.id).toBe("body-2");
    reg.step(1 / 60);
    const vel = reg.getVelocity(ball.id);
    expect(vel[0]).toBeCloseTo(1.5);
    expect(vel[1]).toBeCloseTo(-9.81 / 60, 5);
    const pos = reg.getPosition(ball.id);
    expect(pos[0]).toBeCloseTo(1.5 / 60, 5);
    expect(pos[1]).toBeCloseTo(3 - (9.81 / 60) * (1 / 60), 4);
    expect(reg.stepCount).toBe(1);
  });

  it("fires collision and contact-force events on contact, then removed", () => {
    const reg = new PhysicsRegistry();
    reg.addBody("box", [4, 0.2, 4], { position: [0, -1, 0], fixed: true });
    const ball = reg.addBody("sphere", [0.5], {
      position: [0, 0.2, 0],
      linvel: [0, 0, 0],
    });
    const collisions: string[] = [];
    const forces: number[] = [];
    reg.onCollision((e) => collisions.push(`${e.added}:${e.bodyA}:${e.bodyB}`));
    reg.onContactForce((e) => forces.push(e.totalForceMagnitude));
    reg.step(1 / 60);
    expect(collisions).toContain(`true:body-1:body-2`);
    expect(forces.length).toBeGreaterThan(0);
    expect(forces[0]).toBeGreaterThan(0);
    expect(reg.getPosition(ball.id)[1]).toBeGreaterThanOrEqual(0.5 - 1e-9);
  });

  it("validates size/position and sets velocity", () => {
    const reg = new PhysicsRegistry();
    expect(() => reg.addBody("sphere", [0.5, 1])).toThrow(RangeError);
    expect(() => reg.addBody("box", [1, 0, 1])).toThrow(RangeError);
    const ball = reg.addBody("sphere", [0.5]);
    reg.setVelocity(ball.id, [2, 0, 0]);
    expect(reg.getVelocity(ball.id)).toEqual([2, 0, 0]);
    expect(() => reg.getVelocity("nope")).toThrow(/unknown body id/);
  });
});

describe("InputRegistry", () => {
  it("fires handlers on emit and counts them", () => {
    const reg = new InputRegistry();
    const seen: unknown[] = [];
    reg.on("click", (p) => seen.push(p));
    expect(reg.emit("click", { x: 1 })).toBe(1);
    expect(reg.emit("missing")).toBe(0);
    expect(seen).toEqual([{ x: 1 }]);
  });
});

describe("TickRegistry", () => {
  it("runs animate handlers every tick and reports overhead", () => {
    const reg = new TickRegistry();
    let calls = 0;
    reg.animate(() => {
      calls += 1;
    });
    const first = reg.tick(1 / 60);
    const second = reg.tick(1 / 60);
    expect(calls).toBe(2);
    expect(first.tickCount).toBe(1);
    expect(second.tickCount).toBe(2);
    expect(second.overheadMs).toBeGreaterThanOrEqual(0);
  });
});
