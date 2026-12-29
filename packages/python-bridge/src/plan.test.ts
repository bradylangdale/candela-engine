import { describe, expect, it } from "vitest";
import {
  createIdCounter,
  decodeStatePacket,
  encodeStatePacket,
  InputRegistry,
  LoadOnceGuard,
  normalizeError,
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
  it("pins Pyodide v0.27.4 and injects the candela module", () => {
    const source = buildWorkerSource();
    expect(PYODIDE_VERSION).toBe("v0.27.4");
    expect(source).toContain("https://cdn.jsdelivr.net/pyodide/v0.27.4/full");
    expect(source).toContain("loadPyodide");
    expect(source).toContain("candela = _types.ModuleType(");
    expect(source).toContain("def spawn");
    expect(source).toContain("Float32Array");
  });

  it("injects the M4-2 typed API: physics.add_body, input.on, animate", () => {
    const source = buildWorkerSource();
    expect(source).toContain("def add_body");
    expect(source).toContain("def on_event");
    expect(source).toContain("_CandelaInput");
    expect(source).toContain("_register_animate");
    expect(source).toContain("_run_tick_counted");
    // #217: real Rapier backend injected, no fake sim.
    expect(source).toContain("createPhysicsBackend");
    expect(source).toContain("_candela_physics_backend");
    expect(source).toContain("physics.js");
    expect(source).toContain("def add_joint");
    expect(source).toContain("kind === 'tick'");
    expect(source).toContain("kind === 'event'");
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
