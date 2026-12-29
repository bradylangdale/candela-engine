import { describe, expect, it } from "vitest";
import { freshCandela } from "./test-harness";
import { PYTHON_MODULE } from "./worker-source";

// #266: Python module renamed lumen -> candela. `candela` is the real
// module (global + importable); `lumen` is a one-release deprecated
// alias that warns on attribute access. Removal condition: delete
// the shim in the first release after the rename release ships.
describe("Python module rename (#266)", () => {
  it("PYTHON_MODULE is candela", () => {
    expect(PYTHON_MODULE).toBe("candela");
  });

  it("import candela works and shares state with the global", async () => {
    const { runJson } = await freshCandela();
    const report = runJson<Record<string, unknown>>(`
import candela as imported
import json
imported.scene.spawn("box", position=(1.0, 0.0, 0.0))
print(json.dumps({
    "same_scene": imported.scene is candela.scene,
    "objects": len(candela.scene.state()),
}))
`);
    expect(report.same_scene).toBe(true);
    expect(report.objects).toBe(1);
  });

  it("import lumen still works but warns DeprecationWarning", async () => {
    const { runJson } = await freshCandela();
    const report = runJson<Record<string, unknown>>(`
import json, warnings
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    import lumen
    scene = lumen.scene
    scene.spawn("sphere", position=(0.0, 1.0, 0.0))
print(json.dumps({
    "warnings": [str(w.category.__name__) for w in caught],
    "messages": [str(w.message) for w in caught],
    "objects": len(candela.scene.state()),
}))
`);
    expect(report.warnings).toContain("DeprecationWarning");
    expect((report.messages as string[]).join(" ")).toContain("candela");
    expect(report.objects).toBe(1);
  });

  it("bare lumen global warns too; candela does not", async () => {
    const { runJson } = await freshCandela();
    const report = runJson<Record<string, unknown>>(`
import json, warnings
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    candela.light.set_intensity(2.0)
    clean = len(caught)
    lumen.light.set_intensity(3.0)
print(json.dumps({
    "clean": clean,
    "after_alias": len(caught),
    "intensity": candela.light.state()["intensity"],
}))
`);
    expect(report.clean).toBe(0);
    expect(report.after_alias).toBeGreaterThan(0);
    expect(report.intensity).toBe(3.0);
  });
});
