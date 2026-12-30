import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { freshCandela } from "./test-harness";

// M4-4 (#179) gate proof, headless (python3, same semantics as the
// Pyodide worker): both example scripts load through the prelude,
// tick/step, and report JSON. Bodies move, collision + contact-force
// counters increment on real draws, the light ramps via animate and
// toggles via input, and a hot reload (clear-handlers + v2) leaves
// exactly one handler of each kind.
const here = dirname(fileURLToPath(import.meta.url));
const examplesDir = join(here, "..", "..", "..", "examples");

// #217: examples run on real Pyodide + Rapier backend (test-harness),
// same stack as the worker — no fake sim.
async function runPython(scenario: string): Promise<Record<string, unknown>> {
  const { runJson } = await freshCandela();
  return runJson(scenario);
}

describe("M4 demo gate examples (#179)", () => {
  it("physics sandbox: bodies move, events counted on ticks, spawn on input", async () => {
    const src = readFileSync(join(examplesDir, "physics-sandbox.py"), "utf8");
    const report = (await runPython(
      `exec(${JSON.stringify(src)})
for _ in range(120): candela._tick(1/60)
fired = candela.input.emit("spawn")
for _ in range(30): candela._tick(1/60)
import json
print(json.dumps({"report": demo_report(), "spawn_fired": fired}))`,
    )) as { report: Record<string, unknown>; spawn_fired: number };
    const r = report.report as Record<string, unknown>;
    expect(r.body_count).toBe(5); // floor + 3 dropped + 1 input spawn
    expect(r.ticks).toBe(150);
    expect(r.spawns).toBe(1);
    expect(report.spawn_fired).toBe(1);
    expect(Number(r.collisions)).toBeGreaterThan(0);
    expect(Number(r.forces)).toBeGreaterThan(0);
    const bodies = r.bodies as Array<{
      id: string;
      kind: string;
      position: number[];
      fixed: boolean;
    }>;
    expect(bodies).toHaveLength(5);
    const fixed = bodies.find((b) => b.fixed);
    expect(fixed?.kind).toBe("box");
    // Dynamic bodies left their spawn heights (gravity integrated).
    const dropped = bodies.filter((b) => !b.fixed);
    expect(dropped.every((b) => (b.position[1] ?? 99) < 4.0)).toBe(true);
  });

  it("light playground: light state set from Python, ramps on ticks, toggles on input", async () => {
    const src = readFileSync(join(examplesDir, "light-playground.py"), "utf8");
    // The example print()s on load (demo output area); keep stdout
    // clean for the JSON readback.
    const report = (await runPython(
      `import contextlib, io
with contextlib.redirect_stdout(io.StringIO()):
    exec(${JSON.stringify(src)})
initial = demo_report()
for _ in range(10): candela._tick(1/60)
mid = demo_report()
candela.input.emit("toggle")
final = demo_report()
import json
print(json.dumps({"initial": initial, "mid": mid, "final": final}))`,
    )) as Record<string, Record<string, unknown>>;
    const initial = report.initial as Record<string, unknown>;
    const mid = report.mid as Record<string, unknown>;
    const final = report.final as Record<string, unknown>;
    expect(initial.light).toEqual({
      intensity: 1.0,
      color: [1.0, 0.8, 0.6],
      position: [-2.0, 3.0, 1.0],
    });
    expect(Array.isArray(initial.scene)).toBe(true);
    expect((initial.scene as unknown[]).length).toBe(2);
    expect(mid.ticks).toBe(10);
    expect(
      Number((mid.light as Record<string, unknown>).intensity),
    ).toBeCloseTo(1.5, 10);
    expect(Number((final.light as Record<string, unknown>).intensity)).toBe(
      3.0,
    );
    expect(final.toggles).toBe(1);
  });

  it("light guards reject out-of-range intensity", async () => {
    expect(
      await runPython(
        `import json
try:
    candela.light.set_intensity(99)
    print(json.dumps({"ok": True}))
except ValueError:
    print(json.dumps({"ok": False}))`,
      ),
    ).toEqual({ ok: false });
  });

  it("m5 dynamic lighting: physics box drops+settles, light orbits, clear+rerun does not stack (#202)", async () => {
    const src = readFileSync(
      join(examplesDir, "m5-dynamic-lighting.py"),
      "utf8",
    );
    // The example print()s on load (demo output area); keep stdout
    // clean for the JSON readback.
    const report = (await runPython(
      `import contextlib, io
with contextlib.redirect_stdout(io.StringIO()):
    exec(${JSON.stringify(src)})
initial = demo_report()
for _ in range(30): candela._tick(1/60)
moved = demo_report()
for _ in range(150): candela._tick(1/60)
settled = demo_report()
# Re-run leg: clear handlers + spawned objects, load again — the
# scene must hold exactly one box, not the previous run's too.
candela._clear_handlers()
candela.scene.clear()
candela.physics.clear()
with contextlib.redirect_stdout(io.StringIO()):
    exec(${JSON.stringify(src)})
rerun = demo_report()
for _ in range(5): candela._tick(1/60)
after = demo_report()
import json
print(json.dumps({"initial": initial, "moved": moved,
                  "settled": settled, "rerun": rerun, "after": after}))`,
    )) as Record<string, Record<string, unknown>>;
    const initial = report.initial as Record<string, unknown>;
    const moved = report.moved as Record<string, unknown>;
    const settled = report.settled as Record<string, unknown>;
    const rerun = report.rerun as Record<string, unknown>;
    const after = report.after as Record<string, unknown>;
    // Floor body + dropped box body; nothing scene-spawned.
    const dyn = (r: Record<string, unknown>) =>
      (r.bodies as Array<Record<string, unknown>>).filter((b) => !b.fixed);
    expect((initial.bodies as unknown[]).length).toBe(2);
    expect(dyn(initial)).toHaveLength(1);
    expect(dyn(initial)[0]?.kind).toBe("box");
    expect(((dyn(initial)[0]?.position ?? []) as number[])[1]).toBe(2.5);
    // Falling after 30 ticks, settled on the ground (centre y=0)
    // after 180, velocity killed.
    expect(((dyn(moved)[0]?.position ?? []) as number[])[1]).toBeLessThan(2.5);
    expect(
      Math.abs(((dyn(settled)[0]?.position ?? []) as number[])[1] ?? 99),
    ).toBeLessThan(0.1);
    // #217: the box tumbles — euler orientation changes during fall.
    const euler0 = (dyn(initial)[0]?.eulerDeg ?? []) as number[];
    const euler1 = (dyn(moved)[0]?.eulerDeg ?? []) as number[];
    expect(euler1.some((v, i) => Math.abs(v - (euler0[i] ?? 0)) > 5)).toBe(
      true,
    );
    expect(
      Math.abs(((dyn(settled)[0]?.velocity ?? []) as number[])[1] ?? 99),
    ).toBeLessThan(0.1);
    expect(moved.ticks).toBe(30);
    // The orbit handler actually moved the light across ticks.
    expect((moved.light as Record<string, unknown>).position).not.toEqual(
      (initial.light as Record<string, unknown>).position,
    );
    // Re-run cleared bodies too: floor + one box again, not stacked.
    expect((rerun.bodies as unknown[]).length).toBe(2);
    expect(dyn(rerun)).toHaveLength(1);
    expect(((dyn(rerun)[0]?.position ?? []) as number[])[1]).toBe(2.5);
    // Only the second run's animate handler fires after the clear.
    expect(after.ticks).toBe(5);
  });

  it("hot reload leg: clear-handlers then v2 leaves exactly one handler each", async () => {
    const src = readFileSync(join(examplesDir, "physics-sandbox.py"), "utf8");
    const report = (await runPython(
      `exec(${JSON.stringify(src)})
candela._tick(1/60)
before = demo_report()["ticks"]
candela._clear_handlers()
# v2: same example reloaded — handlers rebind once, ticks keep
# counting from the fresh registry.
exec(${JSON.stringify(src)})
for _ in range(5): candela._tick(1/60)
fired = candela.input.emit("spawn")
import json
print(json.dumps({"before": before, "after": demo_report(), "fired": fired}))`,
    )) as { before: number; after: Record<string, unknown>; fired: number };
    expect(report.before).toBe(1);
    expect(report.after.ticks).toBe(5); // fresh registry: only v2 ticks
    expect(report.fired).toBe(1); // exactly one input handler after reload
  });
});
