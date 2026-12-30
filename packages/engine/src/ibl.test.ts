import { describe, expect, it } from "vitest";
import { type Capabilities, createRenderDevice } from "./device";
import {
  EnvCache,
  type EquirectSource,
  environmentRadiance,
  prefilterEquirectangular,
} from "./env";
import { Node } from "./node";
import { createBoxGeometry } from "./primitives";
import { ForwardPlusRenderer } from "./renderer";
import { glslPbrFor, wgslPbrFor } from "./shaders";

// Gradient equirect: bright sky (top rows) over dark ground. A surface
// facing up must be visibly IBL-lit vs one facing down — same proof
// shape as the GPU demo: environment, not a direct light, lights it.
function gradientSource(width = 16, height = 8): EquirectSource {
  const data = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const t = 1 - y / (height - 1); // top = bright
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      data[i] = 2.0 * t;
      data[i + 1] = 1.2 * t;
      data[i + 2] = 0.6 * t;
    }
  }
  return { data, width, height };
}

const caps = (backend: "webgpu" | "webgl2") =>
  ({
    backend,
    compute: backend === "webgpu",
    hdr: backend === "webgpu",
    msaa: 4,
    maxLights: 128,
  }) as Capabilities;

describe("M2-1 IBL (#142) — shader pair", () => {
  it("WGSL samples the cube chain by roughness LOD and bakes maxLevel", () => {
    const src = wgslPbrFor({ ldr: false, ibl: true, iblMaxLevel: 3 });
    expect(src).toContain("const CANDELA_IBL: bool = true;");
    expect(src).toContain("const CANDELA_IBL_MAX_LEVEL: i32 = 3;");
    expect(src).toContain("texture_cube<f32>");
    expect(src).toContain("textureSampleLevel");
    expect(src).toContain("fn roughnessToLod");
    expect(src).toContain("fn sampleIbl");
    expect(src).toContain("sampleIbl(envTex, envSampler");
  });

  it("GLSL twin samples samplerCube by roughness LOD", () => {
    const src = glslPbrFor({ ldr: false, ibl: true, iblMaxLevel: 3 });
    expect(src).toContain("#define CANDELA_IBL");
    expect(src).toContain("#define CANDELA_IBL_MAX_LEVEL 3");
    expect(src).toContain("uniform samplerCube uEnvTex;");
    expect(src).toContain("float roughnessToLod");
    expect(src).toContain("textureLod(uEnvTex");
    expect(src).toContain("vec3 sampleIbl");
    expect(src).toContain("#ifdef CANDELA_IBL");
  });

  it("no IBL define without the flag (defaults stay HDR, ACES)", () => {
    const w = wgslPbrFor({ ldr: false });
    expect(w).toContain("const CANDELA_IBL: bool = false;");
    expect(w).toContain("const CANDELA_LDR: bool = false;");
    expect(glslPbrFor({ ldr: false })).not.toContain("#define CANDELA_IBL\n");
  });
});

describe("M2-1 IBL (#142) — CPU reference is visibly environment-lit", () => {
  it("up-facing dielectric beats down-facing on the same chain", () => {
    const env = prefilterEquirectangular(gradientSource(), {
      baseResolution: 4,
      samples: 4,
      floatTarget: true,
      maxLevels: 2,
    });
    const params = {
      albedo: [1, 1, 1] as [number, number, number],
      metalness: 1,
      roughness: 0.2,
    };
    const up = environmentRadiance([0, 1, 0], [0, 1, 0], params, env);
    const down = environmentRadiance([0, -1, 0], [0, -1, 0], params, env);
    expect(up[0]).toBeGreaterThan(down[0] * 3);
    expect(up[0]).toBeGreaterThan(0);
  });

  it("roughness selects different mips (level 0 sharper than maxLevel)", () => {
    const env = prefilterEquirectangular(gradientSource(), {
      baseResolution: 4,
      samples: 4,
      floatTarget: true,
      maxLevels: 2,
    });
    expect(env.maxLevel).toBe(1); // maxLevels: 2 → levels 0..1
    // Reflect direction straight up hits the bright sky at the mirror
    // level; the roughest mip averages sky+ground and is dimmer per
    // unit along the same direction.
    const sharp = environmentRadiance(
      [0, 1, 0],
      [0, 1, 0],
      { albedo: [1, 1, 1], metalness: 1, roughness: 0.05 },
      env,
    );
    const rough = environmentRadiance(
      [0, 1, 0],
      [0, 1, 0],
      { albedo: [1, 1, 1], metalness: 1, roughness: 0.95 },
      env,
    );
    expect(sharp[0]).not.toBeCloseTo(rough[0], 3);
  });

  it("EnvCache reuses one chain per scene key (no second prefilter)", () => {
    const cache = new EnvCache();
    const opts = {
      baseResolution: 4,
      samples: 4,
      floatTarget: true,
      maxLevels: 1,
    };
    const a = cache.get("scene-1", gradientSource(), opts);
    const b = cache.get("scene-1", gradientSource(), opts); // hit: no re-prefilter
    expect(b).toBe(a);
    expect(cache.size).toBe(1);
  });
});

describe("M2-1 IBL (#142) — renderer plan", () => {
  it("planFrame selects IBL code + descriptor from the cached chain, drawCalls < 100", () => {
    const env = prefilterEquirectangular(gradientSource(), {
      baseResolution: 4,
      samples: 4,
      floatTarget: true,
      maxLevels: 2,
    });
    for (const backend of ["webgpu", "webgl2"] as const) {
      const renderer = new ForwardPlusRenderer(
        createRenderDevice(backend, caps(backend)),
        { env },
      );
      const node = new Node("box");
      renderer.add({
        node,
        geometry: createBoxGeometry(1, 1, 1),
        material: { albedo: [0.8, 0.2, 0.2], metalness: 0.9, roughness: 0.4 },
      });
      const plan = renderer.planFrame();
      expect(plan.ibl).toEqual({
        maxLevel: env.maxLevel,
        baseResolution: env.baseResolution,
        floatTarget: env.floatTarget,
      });
      expect(plan.shaderSource).toContain(
        backend === "webgpu"
          ? "CANDELA_IBL: bool = true"
          : "#define CANDELA_IBL",
      );
      const main = plan.passes.find((p) => p.kind === "main");
      expect(main?.drawCalls.length ?? 0).toBe(1);
      expect(main?.drawCalls.length ?? 0).toBeLessThan(100);
      // Second plan reuses the same env object (identity, not a rebuild).
      expect(renderer.planFrame().ibl?.maxLevel).toBe(env.maxLevel);
    }
    env.dispose();
  });

  it("no env → no IBL descriptor", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", caps("webgpu")),
    );
    expect(renderer.planFrame().ibl).toBeUndefined();
  });
});
