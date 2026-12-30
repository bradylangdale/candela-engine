import { describe, expect, it } from "vitest";
import {
  CASCADE_COUNT,
  CSM_BIAS,
  CSM_FAR,
  CSM_NEAR,
  CSM_RESOLUTION,
  cascadeIndexForDepth,
  cascadeNearFar,
  cascadeRenderNearFar,
  cascadeSplits,
  pcf4,
} from "./csm";
import { glslPbrFor, wgslPbrFor } from "./shaders";

describe("M2-3 CSM (#144) — split math", () => {
  it("yields 6 cascades with a 7-entry boundary array, strictly increasing", () => {
    const splits = cascadeSplits(CSM_NEAR, CSM_FAR);
    expect(splits).toHaveLength(CASCADE_COUNT + 1);
    expect(splits[0]).toBe(CSM_NEAR);
    expect(splits[splits.length - 1]).toBe(CSM_FAR);
    for (let i = 1; i < splits.length; i++)
      expect(splits[i]!).toBeGreaterThan(splits[i - 1]!);
  });

  it("blends uniform and log: interior points sit between both positions", () => {
    const near = 0.1;
    const far = 30;
    const splits = cascadeSplits(near, far);
    for (let i = 1; i < CASCADE_COUNT; i++) {
      const t = i / CASCADE_COUNT;
      const logPos = near * (far / near) ** t;
      const uniformPos = near + (far - near) * t;
      expect(splits[i]!).toBeGreaterThan(logPos);
      expect(splits[i]!).toBeLessThan(uniformPos);
    }
  });

  it("rejects degenerate ranges and bad counts", () => {
    expect(() => cascadeSplits(0, 30)).toThrow(/near/);
    expect(() => cascadeSplits(30, 30)).toThrow(/near/);
    expect(() => cascadeSplits(0.1, 30, 0)).toThrow(/count/);
  });

  it("cascadeNearFar brackets each cascade and rejects out-of-range", () => {
    const splits = cascadeSplits(CSM_NEAR, CSM_FAR);
    expect(cascadeNearFar(0, splits)).toEqual([splits[0], splits[1]]);
    expect(cascadeNearFar(CASCADE_COUNT - 1, splits)).toEqual([
      splits[CASCADE_COUNT - 1],
      splits[CASCADE_COUNT],
    ]);
    expect(() => cascadeNearFar(CASCADE_COUNT, splits)).toThrow(/index/);
    expect(() => cascadeNearFar(-1, splits)).toThrow(/index/);
  });

  it("cascadeRenderNearFar renders every cascade from the global near", () => {
    const splits = cascadeSplits(CSM_NEAR, CSM_FAR);
    // Every cascade: [splits[0], splits[i + 1]] — occluders sit
    // arbitrarily closer to the light than their receivers, so a
    // split-bounded near clips them out of the sampled map.
    for (let i = 0; i < CASCADE_COUNT; i++) {
      expect(cascadeRenderNearFar(i, splits)).toEqual([
        splits[0],
        splits[i + 1],
      ]);
    }
    // Spot-check the demo geometry: cascade 4's render range must
    // contain occluders at 6.3 (quad) through receivers at 14.9.
    const [rNear, rFar] = cascadeRenderNearFar(4, splits);
    expect(rNear).toBeLessThanOrEqual(6.3);
    expect(rFar).toBeGreaterThanOrEqual(14.9);
    expect(() => cascadeRenderNearFar(CASCADE_COUNT, splits)).toThrow(/index/);
  });

  it("cascadeIndexForDepth picks the owning cascade, clamping outside", () => {
    const splits = cascadeSplits(CSM_NEAR, CSM_FAR);
    expect(cascadeIndexForDepth(0.05, splits)).toBe(0);
    expect(cascadeIndexForDepth(999, splits)).toBe(CASCADE_COUNT - 1);
    for (let i = 0; i < CASCADE_COUNT; i++) {
      const [n, f] = cascadeNearFar(i, splits);
      expect(cascadeIndexForDepth((n + f) / 2, splits)).toBe(i);
      expect(cascadeIndexForDepth(f, splits)).toBe(
        i === CASCADE_COUNT - 1 ? CASCADE_COUNT - 1 : i + 1,
      );
    }
  });
});

describe("M2-3 CSM (#144) — PCF4 reference", () => {
  const texel = 1 / CSM_RESOLUTION;

  it("all stored depths at/behind the fragment (clear 1.0) => fully lit", () => {
    expect(pcf4(() => 1.0, [0.5, 0.5], 0.5, texel)).toBe(1);
  });

  it("all stored depths in front => unlit", () => {
    expect(pcf4(() => 0.0, [0.5, 0.5], 0.5, texel)).toBe(0);
  });

  it("two of four taps lit => 0.5, sampling exactly the ±texel offsets", () => {
    const seen: [number, number][] = [];
    const lit = pcf4(
      (uv) => {
        seen.push(uv);
        return uv[0] > 0.5 ? 1.0 : 0.0;
      },
      [0.5, 0.5],
      0.5,
      texel,
    );
    expect(lit).toBe(0.5);
    expect(seen).toHaveLength(4);
    expect(seen.map((u) => u[0]).sort()).toEqual([
      0.5 - texel,
      0.5 - texel,
      0.5 + texel,
      0.5 + texel,
    ]);
  });

  it("bias: stored within bias behind the fragment still counts lit", () => {
    expect(pcf4(() => 0.5 - CSM_BIAS / 2, [0.5, 0.5], 0.5, texel)).toBe(1);
    expect(pcf4(() => 0.5 - CSM_BIAS * 2, [0.5, 0.5], 0.5, texel)).toBe(0);
  });
});

describe("M2-3 CSM (#144) — shader twins", () => {
  it("WGSL and GLSL both define cascadeIndex + pcf4, gated by CANDELA_CSM", () => {
    const wgsl = wgslPbrFor({ ldr: false, csm: true });
    const glsl = glslPbrFor({ ldr: false, csm: true });
    expect(wgsl).toContain("fn cascadeIndex(");
    expect(wgsl).toContain("fn pcf4(");
    expect(glsl).toContain("int cascadeIndex(");
    expect(glsl).toContain("float pcf4(");
    expect(glsl).toContain("uniform float uCascadeSplits[7]");
    expect(glsl).toContain("uniform mat4 uShadowVPs[6]");
    expect(wgsl).toContain("const CANDELA_CSM: bool = true");
    expect(glsl).toContain("#define CANDELA_CSM");
    expect(wgslPbrFor({ ldr: false })).toContain(
      "const CANDELA_CSM: bool = false",
    );
    expect(glslPbrFor({ ldr: false })).not.toContain("#define CANDELA_CSM");
  });
});
