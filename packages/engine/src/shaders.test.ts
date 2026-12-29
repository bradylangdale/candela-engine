// #244 S5: shaders.ts define matrix. The WGSL/GLSL pair generation
// was only string-checked in fragments by pbr/ibl/csm tests; the
// tonemap/LDR/IBL/probes/CSM define combinations themselves were
// untested — a swapped tonemap code or a leaked PLACEHOLDER would
// compile-fail (or silently mis-tonemap) only in a browser.
import { describe, expect, it } from "vitest";
import {
  glslPbr,
  glslPbrFor,
  type ShaderTonemapMode,
  wgslPbr,
  wgslPbrFor,
} from "./shaders";

const TONEMAPS: [ShaderTonemapMode, number][] = [
  ["aces", 0],
  ["neutral", 1],
  ["agx", 2],
];

describe("shaders define matrix (#244 S5)", () => {
  it("WGSL: tonemap mode codes 0/1/2 for aces/neutral/agx", () => {
    for (const [mode, code] of TONEMAPS) {
      const src = wgslPbrFor({ ldr: false, tonemap: mode });
      expect(src).toContain(`const LUMEN_TONEMAP: i32 = ${code};`);
    }
    // Default is ACES.
    expect(wgslPbrFor({ ldr: false })).toContain(
      "const LUMEN_TONEMAP: i32 = 0;",
    );
  });

  it("GLSL: tonemap defines, ACES is the no-define default", () => {
    expect(glslPbrFor({ ldr: false, tonemap: "aces" })).toContain(
      "LUMEN_TONEMAP_ACES (default)",
    );
    expect(glslPbrFor({ ldr: false, tonemap: "neutral" })).toContain(
      "#define LUMEN_TONEMAP_NEUTRAL",
    );
    expect(glslPbrFor({ ldr: false, tonemap: "agx" })).toContain(
      "#define LUMEN_TONEMAP_AGX",
    );
  });

  it("LDR flag bakes into both lanes, HDR leaves it off", () => {
    expect(wgslPbrFor({ ldr: true })).toContain(
      "const LUMEN_LDR: bool = true;",
    );
    expect(wgslPbrFor({ ldr: false })).toContain(
      "const LUMEN_LDR: bool = false;",
    );
    expect(glslPbrFor({ ldr: true })).toContain("#define LUMEN_LDR");
    expect(glslPbrFor({ ldr: false })).not.toContain("#define LUMEN_LDR\n");
  });

  it("IBL/probes/CSM flags and IBL max level bake into both lanes", () => {
    const opts = {
      ldr: false,
      ibl: true,
      iblMaxLevel: 4,
      probes: true,
      csm: true,
    };
    const wgsl = wgslPbrFor(opts);
    expect(wgsl).toContain("const LUMEN_IBL: bool = true;");
    expect(wgsl).toContain("const LUMEN_IBL_MAX_LEVEL: i32 = 4;");
    expect(wgsl).toContain("const LUMEN_PROBES: bool = true;");
    expect(wgsl).toContain("const LUMEN_CSM: bool = true;");
    const glsl = glslPbrFor(opts);
    expect(glsl).toContain("#define LUMEN_IBL\n#define LUMEN_IBL_MAX_LEVEL 4");
    expect(glsl).toContain("#define LUMEN_PROBES");
    expect(glsl).toContain("#define LUMEN_CSM");
    // Off by default, max level forced 0 in WGSL when IBL is off.
    const off = wgslPbrFor({ ldr: false, iblMaxLevel: 4 });
    expect(off).toContain("const LUMEN_IBL: bool = false;");
    expect(off).toContain("const LUMEN_IBL_MAX_LEVEL: i32 = 0;");
    expect(glslPbrFor({ ldr: false })).not.toContain("#define LUMEN_IBL\n");
  });

  it("no PLACEHOLDER token survives generation, any flag combination", () => {
    for (const ldr of [false, true])
      for (const [tonemap] of TONEMAPS)
        for (const ibl of [false, true]) {
          const src = wgslPbrFor({ ldr, tonemap, ibl, probes: ibl, csm: !ibl });
          expect(src).not.toContain("PLACEHOLDER");
          expect(glslPbrFor({ ldr, tonemap, ibl })).not.toContain(
            "PLACEHOLDER",
          );
        }
  });

  it("prebuilt defaults are the HDR/ACES generation", () => {
    expect(wgslPbr).toBe(wgslPbrFor({ ldr: false }));
    expect(glslPbr).toBe(glslPbrFor({ ldr: false }));
  });
});
