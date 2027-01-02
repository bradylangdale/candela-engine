import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createEngineRenderer,
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packPointShadowUniforms,
  packSubmissionUniforms,
  pointShadowFaceVPs,
  resolveAlphaMode,
  resolvePointShadow,
  SUBMISSION_UNIFORM_FLOATS,
  shadowCasters,
  shadowDrawCalls,
  shadowPlan,
} from "./submission";
import { GLSL_FRAG, WGSL } from "./submission-shaders";

const scene = {
  meshes: [
    { geometry: { data: new Float32Array(9), indices: new Uint16Array(3) } },
  ],
  viewProj: new Float32Array(16),
  cameraPosition: [0, 0, 5] as const,
  shading: "sh2" as const,
  shCoefficients: Float32Array.from({ length: 27 }, (_, i) => i),
};

describe("submission layer (#204)", () => {
  it("packs uniforms into the shared lane layout", () => {
    const u = packSubmissionUniforms(scene, scene.meshes[0]!);
    expect(u.length).toBe(SUBMISSION_UNIFORM_FLOATS);
    expect(u[35]).toBe(2); // sh2 mode
    expect(u[52]).toBe(0); // sh[0].x
    expect(u[56]).toBe(3); // sh[1].x, vec4 stride
    expect(u[44]).toBe(1); // default colour
  });

  it("packs the scene-level tonemap flag (#356) at slot 107", () => {
    const off = packSubmissionUniforms(scene, scene.meshes[0]!);
    expect(off[107]).toBe(0); // omitted → linear output, as before
    const on = packSubmissionUniforms(
      { ...scene, tonemap: true },
      scene.meshes[0]!,
    );
    expect(on[107]).toBe(1);
    expect(on[35]).toBe(2); // flag never changes the shading mode
    expect(on[106]).toBe(off[106]); // receiveShadow slot unmoved
  });

  it("both shader lanes gate a scene tonemap tail on the flag (#356)", () => {
    expect(WGSL).toContain("tonemap: f32"); // WGSL struct field, slot 107
    expect(WGSL).toContain("u.tonemap > 0.5");
    expect(WGSL).toContain("let sceneTonemap");
    expect(GLSL_FRAG).toContain("uniform float uTonemap;");
    expect(GLSL_FRAG).toContain("uTonemap > 0.5");
    expect(GLSL_FRAG).toContain("bool sceneTonemap");
    // 4 `combined` / 5 `pbr` / 7 `merged` keep their baked ACES:
    // flag ignored there (else exposure would apply twice, #436).
    expect(WGSL).toContain(
      "!((u.mode > 3.5 && u.mode < 5.5) || (u.mode > 6.5 && u.mode < 7.5))",
    );
    expect(GLSL_FRAG).toContain(
      "!((uMode > 3.5 && uMode < 5.5) || (uMode > 6.5 && uMode < 7.5))",
    );
  });

  it("packs scene exposure (#436) at slot 114, default 1 (exact no-op)", () => {
    const off = packSubmissionUniforms(scene, scene.meshes[0]!);
    expect(off[114]).toBe(1); // omitted -> 1, existing scenes unchanged
    const on = packSubmissionUniforms(
      { ...scene, exposure: 1.25 },
      scene.meshes[0]!,
    );
    expect(on[114]).toBe(1.25);
    expect(on[112]).toBe(off[112]); // shadowParams2 near unmoved
    expect(on[113]).toBe(off[113]); // shadowParams2 far unmoved
    expect(on[107]).toBe(off[107]); // tonemap slot unmoved
    expect(on.length).toBe(SUBMISSION_UNIFORM_FLOATS); // no layout growth
  });

  it("both shader lanes apply exposure pre-ACES (#436)", () => {
    // WGSL: shadowParams2.z in pbr + combined + merged + scene tail.
    expect(WGSL.split("u.shadowParams2.z").length - 1).toBe(4);
    // GLSL mirror: uExposure declared once, applied at the same 4 sites.
    expect(GLSL_FRAG).toContain("uniform float uExposure;");
    expect(GLSL_FRAG.split("* uExposure").length - 1).toBe(4);
    // Pre-ACES: exposure multiplies the ACES input `x`, never `aces`.
    expect(WGSL).not.toContain("aces * u.shadowParams2.z");
    expect(GLSL_FRAG).not.toContain("aces * uExposure");
  });

  it("packs gi mode + probe-grid uniforms (#234)", () => {
    const giScene = {
      ...scene,
      shading: "gi" as const,
      gi: {
        origin: [-1.75, 0.25, -1.75] as const,
        spacing: [0.5, 0.5, 0.5] as const,
        dims: [8, 6, 8] as const,
        coefficients: new Float32Array(8 * 6 * 8 * 27),
        intensity: 0.75,
      },
    };
    const u = packSubmissionUniforms(giScene, giScene.meshes[0]!);
    expect(u[35]).toBe(6); // gi mode
    expect(u[92]).toBe(-1.75); // giOrigin.x
    expect(u[95]).toBe(0.75); // giIntensity
    expect(u[96]).toBe(0.5); // giSpacing.x
    expect(u[100]).toBe(8); // giDims.x
    expect(u[101]).toBe(6); // giDims.y
  });

  it("forced WebGL2 lane throws honestly without a context", async () => {
    const canvas = { getContext: () => null, width: 4, height: 4 };
    await expect(
      createEngineRenderer(canvas, { api: "webgl2" }),
    ).rejects.toThrow("no webgl2");
  });

  it("forced WebGPU lane throws honestly without navigator.gpu", async () => {
    const canvas = { getContext: () => null, width: 4, height: 4 };
    await expect(
      createEngineRenderer(canvas, { api: "webgpu" }),
    ).rejects.toThrow(/navigator\.gpu|no adapter/);
  });

  // ---- point-light shadows (#250) ----
  const litScene = {
    ...scene,
    shading: "lit" as const,
    light: {
      position: [0, 2.5, 0] as const,
      color: [1, 1, 1] as const,
      intensity: 1,
      shadow: true,
    },
  };

  it("point shadow is opt-in with documented defaults (#250)", () => {
    expect(
      resolvePointShadow({
        ...litScene,
        light: { ...litScene.light, shadow: false },
      }),
    ).toBeNull();
    expect(resolvePointShadow(litScene)).toEqual({
      mapSize: 512,
      bias: 0.0015,
      normalBias: 0.02,
      near: 0.05,
      far: 30,
    });
    const custom = resolvePointShadow({
      ...litScene,
      light: {
        ...litScene.light,
        shadow: {
          mapSize: 1024,
          bias: 0.01,
          normalBias: 0.05,
          near: 0.2,
          far: 12,
        },
      },
    });
    expect(custom).toEqual({
      mapSize: 1024,
      bias: 0.01,
      normalBias: 0.05,
      near: 0.2,
      far: 12,
    });
    // CSM modes keep their key light; the layers are shared.
    expect(
      resolvePointShadow({ ...litScene, shading: "combined" as const }),
    ).toBeNull();
    expect(
      resolvePointShadow({ ...litScene, shading: "gi" as const }),
    ).not.toBeNull();
  });

  it("packs point-shadow params + receive flag (#250)", () => {
    const u = packSubmissionUniforms(litScene, litScene.meshes[0]!);
    expect(u[108]).toBe(1); // enabled
    expect(u[109]).toBeCloseTo(0.0015); // bias
    expect(u[110]).toBeCloseTo(0.02); // normalBias
    expect(u[111]).toBeCloseTo(1 / 512); // texel
    expect(u[112]).toBeCloseTo(0.05); // near
    expect(u[113]).toBeCloseTo(30); // far
    expect(u[106]).toBe(1); // receiveShadow default
    const off = packSubmissionUniforms(
      { ...litScene, light: { ...litScene.light, shadow: false } },
      { ...litScene.meshes[0]!, receiveShadow: false },
    );
    expect(off[108]).toBe(0);
    expect(off[106]).toBe(0);
  });

  it("cube face VPs project face-axis points to centre, depth ordered (#250)", () => {
    const project = (vp: Float32Array, p: number[]) => {
      const clip = [0, 1, 2, 3].map(
        (r) =>
          vp[r]! * p[0]! +
          vp[4 + r]! * p[1]! +
          vp[8 + r]! * p[2]! +
          vp[12 + r]!,
      );
      return clip.map((v) => v / clip[3]!);
    };
    const dirs = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    for (const remap of [false, true]) {
      const vps = pointShadowFaceVPs([0, 2.5, 0], 0.05, 30, remap);
      expect(vps).toHaveLength(6);
      dirs.forEach((d, face) => {
        const near = project(
          vps[face]!,
          d.map((v, i) => v * 1 + [0, 2.5, 0][i]!),
        );
        const far = project(
          vps[face]!,
          d.map((v, i) => v * 5 + [0, 2.5, 0][i]!),
        );
        expect(Math.abs(near[0]!)).toBeLessThan(1e-6); // centred
        expect(Math.abs(near[1]!)).toBeLessThan(1e-6);
        // Receiver depth (shader formula per lane) increases with
        // distance and stays inside the compare range.
        const depth = (ndc: number[]) =>
          remap ? ndc[2]! : ndc[2]! * 0.5 + 0.5;
        expect(depth(near)).toBeGreaterThan(0);
        expect(depth(far)).toBeGreaterThan(depth(near));
        expect(depth(far)).toBeLessThan(1);
      });
    }
    // Off-axis point inside its dominant face frustum.
    const vps = pointShadowFaceVPs([0, 0, 0], 0.05, 30, false);
    const ndc = project(vps[2]!, [0.5, 2, -0.5]); // +Y face
    expect(Math.abs(ndc[0]!)).toBeLessThan(1);
    expect(Math.abs(ndc[1]!)).toBeLessThan(1);
  });

  it("shadow plan: 6 passes only when opted in, casters filtered (#250)", () => {
    const geo = { data: new Float32Array(9), indices: new Uint16Array(3) };
    const meshes = [
      { geometry: geo },
      { geometry: geo, lines: true },
      { geometry: geo, castShadow: false },
      // BLEND writes no depth (#261), so it never casts.
      {
        geometry: geo,
        material: { metalness: 0, roughness: 1, alphaMode: "BLEND" as const },
      },
    ];
    expect(shadowCasters({ ...litScene, meshes })).toHaveLength(1);
    const plan = shadowPlan({ ...litScene, meshes }, false);
    expect(plan?.vps).toHaveLength(6);
    expect(plan?.resolution).toBe(512);
    expect(plan?.casters).toHaveLength(1);
    expect(shadowDrawCalls(plan)).toBe(6);
    expect(shadowDrawCalls(null)).toBe(0);
    const three = Array.from({ length: 3 }, () => ({
      geometry: geo,
    }));
    const plan3 = shadowPlan({ ...litScene, meshes: three }, false);
    expect(plan3?.casters).toHaveLength(3);
    expect(shadowDrawCalls(plan3)).toBe(18);
    expect(
      shadowPlan(
        {
          ...litScene,
          meshes,
          light: { ...litScene.light, shadow: false },
        },
        false,
      ),
    ).toBeNull();
    const packed = packPointShadowUniforms(litScene, true);
    expect(packed).toHaveLength(136);
    expect(packed[131]).toBeCloseTo(1 / 512);
  });
});

// #244 S4: every shading mode's packed mode number, the CSM/PBR
// packers, and light/material/ambient offsets. Before this, only
// sh2+gi were spot-checked — dropping/swapping a mode (the audit's
// headline mutation) survived the unit suite. Mode numbers are the
// contract with both shader lanes (WGSL `u.mode`, GLSL `uMode`
// branches in submission.ts); changing one must red here.
describe("submission packing: all shading modes (#244 S4)", () => {
  const mesh = scene.meshes[0]!;
  const modeFor = (shading?: string) =>
    packSubmissionUniforms({ ...scene, shading } as never, mesh)[35];

  it("packs the exact mode number for every shading mode", () => {
    expect(modeFor(undefined)).toBe(0); // default lit
    expect(modeFor("lit")).toBe(0);
    expect(modeFor("unlit")).toBe(1);
    expect(modeFor("sh2")).toBe(2);
    expect(modeFor("ibl")).toBe(3);
    expect(modeFor("combined")).toBe(4);
    expect(modeFor("pbr")).toBe(5);
    expect(modeFor("gi")).toBe(6);
    expect(modeFor("merged")).toBe(7);
  });

  it("mode numbers are pairwise distinct across the 8 modes", () => {
    const modes = [
      "lit",
      "unlit",
      "sh2",
      "ibl",
      "combined",
      "pbr",
      "gi",
      "merged",
    ].map((m) => modeFor(m));
    expect(new Set(modes).size).toBe(8);
  });

  it("mutation guard: merged stays 7, distinct from gi 6 (swap -> red)", () => {
    expect(modeFor("merged")).toBe(7);
    expect(modeFor("gi")).toBe(6);
    expect(modeFor("merged")).not.toBe(modeFor("gi"));
  });

  it("packs viewProj, model, camera at layout offsets 0/16/32", () => {
    const viewProj = Float32Array.from({ length: 16 }, (_, i) => i + 100);
    const model = Float32Array.from({ length: 16 }, (_, i) => i + 200);
    const u = packSubmissionUniforms(
      { ...scene, viewProj, cameraPosition: [1, 2, 3] },
      { ...mesh, model },
    );
    expect([...u.subarray(0, 16)]).toEqual([...viewProj]);
    expect([...u.subarray(16, 32)]).toEqual([...model]);
    expect([u[32], u[33], u[34]]).toEqual([1, 2, 3]);
  });

  it("defaults model to identity when omitted", () => {
    const u = packSubmissionUniforms(scene, mesh);
    expect(u[16]).toBe(1);
    expect(u[21]).toBe(1);
    expect(u[26]).toBe(1);
    expect(u[31]).toBe(1);
    expect(u[17]).toBe(0);
  });

  it("packs light position/colour/intensity and ambient (36..43)", () => {
    const u = packSubmissionUniforms(
      {
        ...scene,
        ambient: 0.42,
        light: { position: [4, 5, 6], color: [0.1, 0.2, 0.3], intensity: 2.5 },
      },
      mesh,
    );
    expect([u[36], u[37], u[38]]).toEqual([4, 5, 6]);
    expect(u[39]).toBeCloseTo(0.42);
    expect([u[40], u[41], u[42]]).toEqual([
      Math.fround(0.1),
      Math.fround(0.2),
      Math.fround(0.3),
    ]);
    expect(u[43]).toBe(2.5);
  });

  it("defaults light (2,3,2)/white/1 and ambient 0.18 when omitted", () => {
    const u = packSubmissionUniforms({ ...scene, shading: "lit" }, mesh);
    expect([u[36], u[37], u[38]]).toEqual([2, 3, 2]);
    expect(u[39]).toBeCloseTo(0.18);
    expect([u[40], u[41], u[42], u[43]]).toEqual([1, 1, 1, 1]);
  });

  it("packs colour, emissive, metalness, useFaceColor", () => {
    const u = packSubmissionUniforms(scene, {
      ...mesh,
      color: [0.25, 0.5, 0.75],
      emissive: [0.01, 0.02, 0.03],
      material: { metalness: 0.9, roughness: 0.33, useFaceColor: true },
    });
    expect([u[44], u[45], u[46]]).toEqual([0.25, 0.5, 0.75]);
    expect([u[48], u[49], u[50]]).toEqual([
      Math.fround(0.01),
      Math.fround(0.02),
      Math.fround(0.03),
    ]);
    expect(u[88]).toBeCloseTo(0.9); // metalness
    expect(u[89]).toBe(1); // useFaceColor
  });

  it("roughness precedence: material > scene > 0.9 default (offset 47)", () => {
    expect(packSubmissionUniforms(scene, mesh)[47]).toBeCloseTo(0.9);
    expect(
      packSubmissionUniforms({ ...scene, roughness: 0.6 }, mesh)[47],
    ).toBeCloseTo(0.6);
    expect(
      packSubmissionUniforms(
        { ...scene, roughness: 0.6 },
        { ...mesh, material: { metalness: 0, roughness: 0.2 } },
      )[47],
    ).toBeCloseTo(0.2);
  });

  it("packs env max level from envChain length (offset 51), 0 without", () => {
    expect(packSubmissionUniforms(scene, mesh)[51]).toBe(0);
    const chain = [[], [], [], []] as unknown as Uint8Array[][];
    expect(
      packSubmissionUniforms({ ...scene, envChain: chain }, mesh)[51],
    ).toBe(3);
  });

  it("packs all 9 SH coefficients at vec4 stride from offset 52", () => {
    const u = packSubmissionUniforms(scene, mesh);
    for (let i = 0; i < 9; i++) {
      expect([u[52 + i * 4], u[53 + i * 4], u[54 + i * 4]]).toEqual([
        i * 3,
        i * 3 + 1,
        i * 3 + 2,
      ]);
      expect(u[55 + i * 4]).toBe(0); // vec4 pad
    }
  });

  it("gi intensity defaults to 1; spacing/dims packed at 96/100", () => {
    const u = packSubmissionUniforms(
      {
        ...scene,
        shading: "gi",
        gi: {
          origin: [1, 2, 3],
          spacing: [0.25, 0.5, 0.75],
          dims: [4, 5, 6],
          coefficients: new Float32Array(4 * 5 * 6 * 27),
        },
      },
      mesh,
    );
    expect([u[92], u[93], u[94]]).toEqual([1, 2, 3]);
    expect(u[95]).toBe(1);
    expect([u[96], u[97], u[98]]).toEqual([0.25, 0.5, 0.75]);
    expect([u[100], u[101], u[102]]).toEqual([4, 5, 6]);
  });

  it("uniform block size matches the WGSL Uniforms struct (128 floats)", () => {
    // mat4+mat4 (32) + 5 vec4 rows (20) + sh array<vec4,9> (36)
    // + metalness row (4) + gi 3 vec4 rows (12) + alpha row (4)
    // + point-shadow 2 vec4 rows (8, #250) + SDF 3 vec4 rows
    // (12, #415) = 128.
    expect(SUBMISSION_UNIFORM_FLOATS).toBe(128);
  });

  it("#415 SDF packing: origin/extent/params, zero when absent", () => {
    const field = {
      resolution: 64,
      origin: [-2, 0, -2],
      voxelSize: 0.0625,
      data: new Float32Array(64 ** 3),
      instances: [],
      bounds: { min: [-2, 0, -2], max: [2, 4, 2] },
      bakeMs: 0,
    };
    const on = packSubmissionUniforms(
      { ...scene, sdf: { field, softness: 6, maxSteps: 99 } } as never,
      scene.meshes[0]!,
    );
    expect([on[116], on[117], on[118], on[119]]).toEqual([-2, 0, -2, 1]);
    expect([on[120], on[123]]).toEqual([4, 0.0625]);
    expect([on[124], on[125], on[127]]).toEqual([6, 64, 1]);
    expect(on[126]).toBeCloseTo(0.05);
    const off = packSubmissionUniforms(scene, scene.meshes[0]!);
    expect(off[119]).toBe(0);
    const zero = packSubmissionUniforms(
      { ...scene, sdf: { field, intensity: 0 } } as never,
      scene.meshes[0]!,
    );
    expect(zero[119]).toBe(0);
  });

  it("#250+#260/#261 packing composes: texFlags/alpha/receive/shadow", () => {
    // Textured MASK material in a shadowed lit scene: every tail
    // slot must land at its own offset, none clobbering another.
    const u = packSubmissionUniforms(
      {
        ...scene,
        shading: "lit",
        light: {
          position: [0, 2.5, 0],
          color: [1, 1, 1],
          intensity: 1,
          shadow: { mapSize: 1024 },
        },
      } as never,
      {
        ...scene.meshes[0]!,
        material: {
          metalness: 0,
          roughness: 0.9,
          alphaMode: "MASK",
          alphaCutoff: 0.25,
          textures: {
            baseColor: { width: 1, height: 1, data: new Uint8Array(4) },
          },
        },
      } as never,
    );
    expect(u[90]).toBe(1); // texFlags: baseColor
    expect(u[104]).toBe(1); // alphaMode MASK
    expect(u[105]).toBeCloseTo(0.25); // alphaCutoff
    expect(u[106]).toBe(1); // receiveShadow
    expect(u[108]).toBe(1); // shadow enabled
    expect(u[111]).toBeCloseTo(1 / 1024); // shadow texel
  });

  it("#261 resolveAlphaMode: modes, cull, depthWrite, cutoff clamp", () => {
    expect(resolveAlphaMode(undefined)).toMatchObject({
      mode: "OPAQUE",
      code: 0,
      cutoff: 0.5,
      cull: "back",
      depthWrite: true,
      blend: false,
    });
    expect(
      resolveAlphaMode({
        alphaMode: "MASK",
        alphaCutoff: 0.25,
        doubleSided: true,
      }),
    ).toMatchObject({
      mode: "MASK",
      code: 1,
      cutoff: 0.25,
      cull: "none",
      depthWrite: true,
    });
    expect(resolveAlphaMode({ alphaMode: "BLEND" })).toMatchObject({
      mode: "BLEND",
      code: 2,
      depthWrite: false,
      blend: true,
    });
    expect(
      resolveAlphaMode({ alphaMode: "MASK", alphaCutoff: 2 }),
    ).toMatchObject({ cutoff: 1 });
    expect(resolveAlphaMode({ alphaMode: "weird" })).toMatchObject({
      mode: "OPAQUE",
    });
  });

  it("#261 modelDeterminantSign: negative scale flips", () => {
    expect(modelDeterminantSign(undefined)).toBe(1);
    const neg = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1,
    ]);
    expect(modelDeterminantSign(neg)).toBe(-1);
    const pos = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    expect(modelDeterminantSign(pos)).toBe(1);
  });
  it("#261 alpha packing: MASK code + cutoff, BLEND, defaults", () => {
    const mesh = {
      ...scene.meshes[0]!,
      material: {
        metalness: 0,
        roughness: 0.9,
        alphaMode: "MASK",
        alphaCutoff: 0.25,
      },
    } as never;
    const u = packSubmissionUniforms(scene, mesh);
    expect(u[104]).toBe(1);
    expect(u[105]).toBeCloseTo(0.25);
    const blend = packSubmissionUniforms(scene, {
      ...scene.meshes[0]!,
      material: { metalness: 0, roughness: 0.9, alphaMode: "BLEND" },
    } as never);
    expect(blend[104]).toBe(2);
    expect(blend[105]).toBeCloseTo(0.5);
    const plain = packSubmissionUniforms(scene, scene.meshes[0]!);
    expect(plain[104]).toBe(0);
    expect(plain[105]).toBeCloseTo(0.5);
    // #428 baseColorFactor alpha in slot 99 (was giPad), default 1.
    const factored = packSubmissionUniforms(scene, {
      ...scene.meshes[0]!,
      material: {
        metalness: 0,
        roughness: 0.9,
        alphaMode: "BLEND",
        baseColorFactor: [1, 1, 1, 0.35],
      },
    } as never);
    expect(factored[99]).toBeCloseTo(0.35);
    expect(plain[99]).toBe(1);
  });
});

describe("packCSMUniforms / packPBRUniforms (#244 S4)", () => {
  it("CSM: undefined packs 136 zeros", () => {
    const u = packCSMUniforms(undefined);
    expect(u.length).toBe(136);
    expect(u.every((v) => v === 0)).toBe(true);
  });

  it("CSM: shadowView, 6 cascade VPs, splits, bias, key light offsets", () => {
    const seq = (base: number) =>
      Float32Array.from({ length: 16 }, (_, i) => base + i);
    const u = packCSMUniforms({
      keyPosition: [7, 8, 9],
      keyColor: [0.7, 0.8, 0.9],
      shadowView: seq(0),
      splits: [1, 2, 3, 4, 5, 6, 7],
      cascadeVPs: [seq(100), seq(200), seq(300), seq(400), seq(500), seq(600)],
      cascadeBias: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06],
      texel: 0.001,
    });
    expect([...u.subarray(0, 16)]).toEqual([...seq(0)]);
    for (let c = 0; c < 6; c++) {
      expect(u[16 + c * 16]).toBe((c + 1) * 100);
      expect(u[16 + c * 16 + 15]).toBe((c + 1) * 100 + 15);
    }
    expect([...u.subarray(112, 119)]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect([...u.subarray(120, 126)]).toEqual(
      [0.01, 0.02, 0.03, 0.04, 0.05, 0.06].map(Math.fround),
    );
    expect([u[128], u[129], u[130]]).toEqual([7, 8, 9]);
    expect(u[131]).toBeCloseTo(0.001); // texel
    expect([u[132], u[133], u[134]]).toEqual([0.7, 0.8, 0.9].map(Math.fround));
    expect(u[135]).toBeCloseTo(0.02); // normalBias default
  });

  it("CSM: explicit normalBias lands at 135", () => {
    const u = packCSMUniforms({
      keyPosition: [0, 0, 0],
      keyColor: [1, 1, 1],
      shadowView: new Float32Array(16),
      splits: [0, 0, 0, 0, 0, 0, 0],
      cascadeVPs: Array.from({ length: 6 }, () => new Float32Array(16)),
      cascadeBias: [0, 0, 0, 0, 0, 0],
      normalBias: 0.05,
    });
    expect(u[135]).toBeCloseTo(0.05);
  });

  it("WebGL2: every loc() uniform has a resolved location", () => {
    // Regression: uNormalBias was uploaded via loc() but missing from
    // the constructor's location list, so loc() returned undefined and
    // gl.uniform1f silently no-opped — CSM normal bias never reached
    // the WebGL2 lane (golden diff 0) while WebGPU moved. Any future
    // loc("uX") must be resolvable or this fails.
    const src = readFileSync(
      new URL("./submission-webgl2.ts", import.meta.url),
      "utf8",
    );
    const used = new Set(
      [...src.matchAll(/loc\("([A-Za-z0-9_]+)"\)/g)].map((m) => m[1]),
    );
    const listBlock =
      /for \(const name of \[([\s\S]*?)\]\)/.exec(src)?.[1] ?? "";
    const resolved = new Set(
      [...listBlock.matchAll(/"([A-Za-z0-9_]+)"/g)].map((m) => m[1]),
    );
    expect(used.size).toBeGreaterThan(0);
    expect([...used].filter((n) => !resolved.has(n))).toEqual([]);
    expect(resolved.has("uNormalBias")).toBe(true);
  });

  it("CSM: texel defaults to 0 (shader substitutes 1/1024)", () => {
    const u = packCSMUniforms({
      keyPosition: [0, 0, 0],
      keyColor: [1, 1, 1],
      shadowView: new Float32Array(16),
      splits: [0, 0, 0, 0, 0, 0, 0],
      cascadeVPs: Array.from({ length: 6 }, () => new Float32Array(16)),
      cascadeBias: [0, 0, 0, 0, 0, 0],
    });
    expect(u[131]).toBe(0);
  });

  it("PBR: undefined packs 76 zeros", () => {
    const u = packPBRUniforms(undefined);
    expect(u.length).toBe(76);
    expect(u.every((v) => v === 0)).toBe(true);
  });

  it("PBR: light positions at vec4 stride 0.., colours at 32.., env/fill", () => {
    const u = packPBRUniforms({
      pointLights: [
        { position: [1, 2, 3], color: [0.1, 0.2, 0.3] },
        { position: [4, 5, 6], color: [0.4, 0.5, 0.6] },
      ],
      lightRadius: 12,
      envRadiance: [0.11, 0.22, 0.33],
      fillPosition: [7, 8, 9],
      fillColor: [0.7, 0.8, 0.9],
    });
    expect([u[0], u[1], u[2]]).toEqual([1, 2, 3]);
    expect([u[4], u[5], u[6]]).toEqual([4, 5, 6]);
    expect([u[32], u[33], u[34]]).toEqual([0.1, 0.2, 0.3].map(Math.fround));
    expect([u[36], u[37], u[38]]).toEqual([0.4, 0.5, 0.6].map(Math.fround));
    expect([u[64], u[65], u[66]]).toEqual([0.11, 0.22, 0.33].map(Math.fround));
    expect(u[67]).toBe(12); // lightRadius
    expect([u[68], u[69], u[70]]).toEqual([7, 8, 9]);
    expect([u[72], u[73], u[74]]).toEqual([0.7, 0.8, 0.9].map(Math.fround));
  });

  it("PBR: more than 8 point lights are truncated, not overflowing", () => {
    const u = packPBRUniforms({
      pointLights: Array.from({ length: 10 }, (_, i) => ({
        position: [i, i, i] as const,
        color: [1, 1, 1] as const,
      })),
      lightRadius: 1,
      envRadiance: [0, 0, 0],
      fillPosition: [0, 0, 0],
      fillColor: [0, 0, 0],
    });
    expect(u[7 * 4]).toBe(7); // 8th light present
    expect(u[64]).toBe(0); // envRadiance not clobbered by 9th light
  });
});

describe("unified shading composition (#355)", () => {
  // Extract one mode's block: from its guard to the next `} else if`
  // (or end of main). Guards are unique per lane.
  function modeBlock(src: string, guard: string): string {
    const start = src.indexOf(guard);
    expect(start, `guard ${guard} present`).toBeGreaterThanOrEqual(0);
    const next = src.indexOf("\n  } else if", start);
    return next < 0 ? src.slice(start) : src.slice(start, next);
  }

  it("merged (7) carries the mode-5 env/fill term in both lanes", () => {
    const wgsl = modeBlock(WGSL, "u.mode > 6.5 && u.mode < 7.5");
    expect(wgsl).toContain("pbr.envRadiance * (1.0 - metal)");
    // #435: roughness-aware env Fresnel on n.v, not the up-facing fake.
    expect(wgsl).toContain("fEnv * pbr.envRadiance * (1.0 - rough)");
    expect(wgsl).not.toContain("0.4 + 0.6 * max(n.y, 0.0)");
    const glsl = modeBlock(GLSL_FRAG, "uMode > 6.5 && uMode < 7.5");
    expect(glsl).toContain("uEnvRadiance * (1.0 - metal)");
    expect(glsl).toContain("fEnv * uEnvRadiance * (1.0 - rough)");
    expect(glsl).not.toContain("0.4 + 0.6 * max(n.y, 0.0)");
  });

  it("combined (4) runs the ACES + sRGB tail in both lanes", () => {
    const wgsl = modeBlock(WGSL, "u.mode > 3.5 && u.mode < 4.5");
    expect(wgsl).toContain("2.51 * x + 0.03");
    expect(wgsl).toContain("pow(aces, vec3f(1.0 / 2.4))");
    // #357 filmic retune: unshadowed floor x0.4, key x1.5.
    expect(wgsl).toContain(
      "0.06 + diff * 0.12 + spec * 0.2 + probe * 0.18 / 3.14159265",
    );
    expect(wgsl).toContain("csm.keyColor * key * 1.5");
    const glsl = modeBlock(GLSL_FRAG, "uMode > 3.5 && uMode < 4.5");
    expect(glsl).toContain("2.51 * x + 0.03");
    expect(glsl).toContain("step(0.0031308, aces)");
    expect(glsl).toContain(
      "0.06 + diff * 0.12 + spec * 0.2 + probe * 0.18 / 3.14159265",
    );
    expect(glsl).toContain("uKeyColor * key * 1.5");
  });

  it("no mode still claims the deferred env term", () => {
    expect(WGSL).not.toContain("no env/fill");
    expect(GLSL_FRAG).not.toContain("no env/fill");
  });
});

describe("sRGB decode + mip sampling + Fresnel specular (#435)", () => {
  it("GLSL material maps use implicit LOD, never textureLod(...,0)", () => {
    for (const sampler of [
      "uBaseColorTex",
      "uMrTex",
      "uNormalTex",
      "uOcclusionTex",
      "uEmissiveTex",
    ]) {
      expect(GLSL_FRAG).not.toContain(`textureLod(${sampler}`);
      expect(GLSL_FRAG).toContain(`texture(${sampler}`);
    }
  });

  it("no fake -Z view half-vector; Schlick Fresnel in both lanes", () => {
    expect(WGSL).not.toContain("vec3f(0.0, 0.0, -1.0)");
    expect(GLSL_FRAG).not.toContain("vec3(0.0, 0.0, -1.0)");
    expect(WGSL).toContain("fn schlickFresnel");
    expect(GLSL_FRAG).toContain("vec3 schlickFresnel");
    // Dielectric F0 and (1-metal) diffuse in modes 5 and 7.
    expect(WGSL).toContain("mix(vec3f(0.04), albedo, metal)");
    expect(GLSL_FRAG).toContain("mix(vec3(0.04), albedo, metal)");
    expect(WGSL).not.toContain("* metal;\n        radiance");
  });

  it("material factor defaults are dielectric/rough and clamp to [0,1]", () => {
    const bare = packSubmissionUniforms(scene, {
      ...scene.meshes[0]!,
      material: {},
    });
    expect(bare[88]).toBe(0); // metalness default
    expect(bare[47]).toBeCloseTo(0.9); // roughness default
    const over = packSubmissionUniforms(scene, {
      ...scene.meshes[0]!,
      material: { metalness: 2, roughness: -1 },
    });
    expect(over[88]).toBe(1);
    expect(over[47]).toBe(0);
  });
});
