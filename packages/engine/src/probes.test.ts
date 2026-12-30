import { describe, expect, it } from "vitest";
import {
  bakeProbe,
  createProbe,
  fibonacciDirections,
  fromHalfFloat,
  PROBE_BYTES,
  PROBE_CAP,
  ProbeSet,
  sampleSH2,
  toHalfFloat,
} from "./probes";
import { glslPbrFor, wgslPbrFor } from "./shaders";

describe("M2-2 probes (#143) — SH2 reference", () => {
  it("constant radiance 1 bakes to irradiance π for every normal", () => {
    const coeffs = bakeProbe(() => [1, 1, 1]);
    for (const n of fibonacciDirections(12)) {
      const irr = sampleSH2(coeffs, n);
      for (const c of irr) expect(c).toBeCloseTo(Math.PI, 1);
    }
  });

  it("top-bright gradient: up-facing irradiance beats down-facing", () => {
    const coeffs = bakeProbe((dir) => {
      const t = Math.max(0, dir[1]); // bright above, dark below
      return [2 * t, 1.2 * t, 0.6 * t];
    });
    const up = sampleSH2(coeffs, [0, 1, 0]);
    const down = sampleSH2(coeffs, [0, -1, 0]);
    expect(up[0]).toBeGreaterThan(down[0] * 3);
    expect(up[1]).toBeGreaterThan(down[1] * 3);
    expect(up[2]).toBeGreaterThan(down[2] * 3);
  });

  it("sh2Basis is orthonormal-ish: constant fit uses only Y00", () => {
    const coeffs = bakeProbe(() => [1, 1, 1]);
    // Y00-only reconstruction: coeff0 * Y00(n) = coeff0 * 0.28209479 = π
    // => coeff0 ≈ π / 0.28209479 ≈ 11.14 (per channel).
    expect(coeffs[0]).toBeCloseTo(Math.PI / 0.28209479, 0);
    for (let i = 1; i < 9; i++)
      for (let c = 0; c < 3; c++) expect(coeffs[i * 3 + c]).toBeCloseTo(0, 0);
  });

  it("half-float roundtrip keeps probe precision", () => {
    for (const v of [0, 1, -1, 0.5, Math.PI, 11.14, -0.031]) {
      expect(fromHalfFloat(toHalfFloat(v))).toBeCloseTo(v, 1);
    }
    expect(PROBE_BYTES).toBe(54);
  });

  it("ProbeSet enforces the ≤2048 cap with a named error", () => {
    const set = new ProbeSet();
    const coeffs = bakeProbe(() => [1, 1, 1]);
    for (let i = 0; i < PROBE_CAP; i++)
      set.add(createProbe([i * 0.001, 0, 0], coeffs));
    expect(set.size).toBe(PROBE_CAP);
    expect(() => set.add(createProbe([0, 0, 0], coeffs))).toThrow(
      `probe count ${PROBE_CAP + 1} exceeds cap ${PROBE_CAP}`,
    );
  });

  it("nearest lookup is view-independent and picks the closest probe", () => {
    const bright = bakeProbe((d) => [2 * Math.max(0, d[1]), 0, 0]);
    const dark = bakeProbe(() => [0.1, 0.1, 0.1]);
    const set = new ProbeSet();
    set.add(createProbe([0, 0, 0], bright));
    set.add(createProbe([10, 0, 0], dark));
    expect(set.nearest([1, 0, 0])?.position).toEqual([0, 0, 0]);
    expect(set.nearest([9, 0, 0])?.position).toEqual([10, 0, 0]);
    const irr = set.lookup([0.5, 0, 0], [0, 1, 0])!;
    expect(irr[0]).toBeGreaterThan(irr[1]);
  });

  it("serialize/deserialize roundtrip preserves positions and irradiance", () => {
    const set = new ProbeSet();
    set.add(
      createProbe(
        [1, 2, 3],
        bakeProbe((d) => [1 + d[1], 0.5, 0.25]),
      ),
    );
    const restored = ProbeSet.fromJSON(
      JSON.parse(JSON.stringify(set.toJSON())),
    );
    expect(restored.size).toBe(1);
    expect(restored.probes[0]!.position).toEqual([1, 2, 3]);
    const a = sampleSH2(set.probes[0]!.coefficients, [0, 1, 0]);
    const b = sampleSH2(restored.probes[0]!.coefficients, [0, 1, 0]);
    for (let c = 0; c < 3; c++) expect(b[c]!).toBeCloseTo(a[c]!, 3);
  });

  it("empty set lookup returns null", () => {
    expect(new ProbeSet().lookup([0, 0, 0], [0, 1, 0])).toBeNull();
  });

  it("WGSL twin bakes CANDELA_PROBES and evaluates SH2 from a 9 x vec3 uniform", () => {
    const src = wgslPbrFor({ ldr: false, probes: true });
    expect(src).toContain("const CANDELA_PROBES: bool = true;");
    expect(src).toContain("fn probeIrradiance(coeffs: array<vec3f, 9>");
    expect(src).toContain("probeIrradiance(probeSH, normal)");
    expect(src).toContain("if (CANDELA_PROBES)");
    expect(wgslPbrFor({ ldr: false })).toContain(
      "const CANDELA_PROBES: bool = false;",
    );
  });

  it("GLSL twin defines CANDELA_PROBES and evaluates SH2 from uProbeSH[9]", () => {
    const src = glslPbrFor({ ldr: false, probes: true });
    expect(src).toContain("#define CANDELA_PROBES");
    expect(src).toContain("uniform vec3 uProbeSH[9];");
    expect(src).toContain("vec3 probeIrradiance(vec3 nIn)");
    expect(src).toContain("probeIrradiance(normal)");
    expect(src).toContain("#ifdef CANDELA_PROBES");
    expect(glslPbrFor({ ldr: false })).not.toContain("#define CANDELA_PROBES");
  });
});
