/**
 * Uniform packing / layout for the submission layer (#256 slice 1).
 *
 * Boundary-neutral extraction from `submission.ts`: the three pack
 * functions plus the shared layout constant, moved verbatim — no
 * offsets, defaults, or mode mapping changed. Both lanes (WebGPU /
 * WebGL2) consume these through `submission.ts`; the module depends
 * only on the scene/mesh types re-exported from `submission.ts`
 * (type-only import, erased by the verbatim transpile in
 * `scripts/build-engine-web.mjs`, so no runtime cycle).
 */

import type {
  SubmissionCSM,
  SubmissionMesh,
  SubmissionPBR,
  SubmissionScene,
} from "./submission";

/** Column-major 4x4 identity matrix; default model transform. */
export const IDENTITY = new Float32Array([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);

function modeOf(scene: SubmissionScene): number {
  return scene.shading === "unlit"
    ? 1
    : scene.shading === "sh2"
      ? 2
      : scene.shading === "ibl"
        ? 3
        : scene.shading === "combined"
          ? 4
          : scene.shading === "pbr"
            ? 5
            : scene.shading === "gi"
              ? 6
              : scene.shading === "merged"
                ? 7
                : 0;
}

/** Uniform block layout shared by both lanes (float offsets).
 * Tail slots: 90 `texFlags` bitmask (#260: 1 baseColor, 2
 * metallicRoughness, 4 normal, 8 emissive, 16 occlusion, 32
 * tangent attribute present), 91 `normalScale`, 103
 * `occlusionStrength`, 104 `alphaMode` (#261: 0 OPAQUE, 1 MASK,
 * 2 BLEND), 105 `alphaCutoff`, 106 `receiveShadow` (#250; was
 * pad), 107 `tonemap` (#356 scene-level flag; was pad), 108-111
 * `shadowParams` (enabled, bias, normalBias, texel), 112-115
 * `shadowParams2` (near, far, exposure, -). Slot 99 (was `giPad`) is
 * `baseColorAlpha` (#428): baseColorFactor alpha, default 1.
 * Slot 114 is `scene.exposure` (#436, default 1).
 * 116-119 `sdfOrigin`+enabled, 120-123 `sdfExtent`+voxelSize,
 * 124-127 `sdfParams` (softness, maxSteps, bias, intensity) (#415).
 * Shadow rows append after the #260/#261 tail so texture/alpha
 * offsets never move. */
export const SUBMISSION_UNIFORM_FLOATS =
  16 + 16 + 4 * 5 + 9 * 4 + 4 + 12 + 4 + 8 + 12;

/** Alpha/cull state resolved from a material (#261). */
export interface AlphaState {
  /** glTF alphaMode, default OPAQUE. */
  mode: "OPAQUE" | "MASK" | "BLEND";
  /** Shader code: 0 OPAQUE, 1 MASK, 2 BLEND. */
  code: number;
  /** Cutoff for MASK (default 0.5). */
  cutoff: number;
  /** doubleSided: no cull, both faces drawn. */
  doubleSided: boolean;
  /** Cull mode: `none` when doubleSided, else back-face cull. */
  cull: "back" | "none";
  /** Depth write: true for OPAQUE/MASK, false for BLEND. */
  depthWrite: boolean;
  /** Blend state enabled (BLEND only). */
  blend: boolean;
}

/**
 * Resolve alphaMode/alphaCutoff/doubleSided with glTF defaults.
 * Unknown modes fall back to OPAQUE (never silently treated as MASK).
 */
export function resolveAlphaMode(
  material:
    | {
        alphaMode?: string;
        alphaCutoff?: number;
        doubleSided?: boolean;
      }
    | undefined,
): AlphaState {
  const mode =
    material?.alphaMode === "MASK" || material?.alphaMode === "BLEND"
      ? material.alphaMode
      : "OPAQUE";
  const doubleSided = material?.doubleSided ?? false;
  return {
    mode,
    code: mode === "MASK" ? 1 : mode === "BLEND" ? 2 : 0,
    cutoff: Math.min(1, Math.max(0, material?.alphaCutoff ?? 0.5)),
    doubleSided,
    cull: doubleSided ? "none" : "back",
    depthWrite: mode !== "BLEND",
    blend: mode === "BLEND",
  };
}

/**
 * Sign of a column-major mat4's determinant: -1 flips winding
 * (negative-scale node transforms), +1 otherwise.
 */
export function modelDeterminantSign(model: Float32Array | undefined): 1 | -1 {
  if (!model) return 1;
  // det via first column expansion (column-major: m[col*4+row]).
  const m = (c: number, r: number) => model[c * 4 + r]!;
  const det =
    m(0, 0) *
      (m(1, 1) * (m(2, 2) * m(3, 3) - m(2, 3) * m(3, 2)) -
        m(1, 2) * (m(2, 1) * m(3, 3) - m(2, 3) * m(3, 1)) +
        m(1, 3) * (m(2, 1) * m(3, 2) - m(2, 2) * m(3, 1))) -
    m(0, 1) *
      (m(1, 0) * (m(2, 2) * m(3, 3) - m(2, 3) * m(3, 2)) -
        m(1, 2) * (m(2, 0) * m(3, 3) - m(2, 3) * m(3, 0)) +
        m(1, 3) * (m(2, 0) * m(3, 2) - m(2, 2) * m(3, 0))) +
    m(0, 2) *
      (m(1, 0) * (m(2, 1) * m(3, 3) - m(2, 3) * m(3, 1)) -
        m(1, 1) * (m(2, 0) * m(3, 3) - m(2, 3) * m(3, 0)) +
        m(1, 3) * (m(2, 0) * m(3, 1) - m(2, 1) * m(3, 0))) -
    m(0, 3) *
      (m(1, 0) * (m(2, 1) * m(3, 2) - m(2, 2) * m(3, 1)) -
        m(1, 1) * (m(2, 0) * m(3, 2) - m(2, 2) * m(3, 0)) +
        m(1, 2) * (m(2, 0) * m(3, 1) - m(2, 1) * m(3, 0)));
  return det < 0 ? -1 : 1;
}

/** Normalized point-shadow options with defaults applied (#250). */
export interface ResolvedPointShadow {
  mapSize: number;
  bias: number;
  normalBias: number;
  near: number;
  far: number;
}

/**
 * Resolve `scene.light.shadow` to concrete options, or null when
 * shadows are off. Only `lit`/`gi` direct terms are shadowed;
 * `combined`/`pbr` keep their CSM key (the six depth layers are
 * shared, so the two systems are mutually exclusive per scene).
 */
export function resolvePointShadow(
  scene: SubmissionScene,
): ResolvedPointShadow | null {
  const mode = modeOf(scene);
  if (mode !== 0 && mode !== 6) return null;
  if (scene.csm) return null;
  const shadow = scene.light?.shadow;
  if (!shadow) return null;
  const opts = shadow === true ? {} : shadow;
  const near = Math.max(0.001, opts.near ?? 0.05);
  return {
    mapSize: Math.max(16, Math.floor(opts.mapSize ?? 512)),
    bias: opts.bias ?? 0.0015,
    normalBias: opts.normalBias ?? 0.02,
    near,
    far: Math.max(near + 0.01, opts.far ?? 30),
  };
}

/** Pack one mesh's uniforms into the shared lane layout. */
export function packSubmissionUniforms(
  scene: SubmissionScene,
  mesh: SubmissionMesh,
): Float32Array {
  const u = new Float32Array(SUBMISSION_UNIFORM_FLOATS);
  u.set(scene.viewProj.subarray(0, 16), 0);
  u.set((mesh.model ?? IDENTITY).subarray(0, 16), 16);
  u[32] = scene.cameraPosition[0];
  u[33] = scene.cameraPosition[1];
  u[34] = scene.cameraPosition[2];
  u[35] = modeOf(scene);
  const light = scene.light ?? {
    position: [2, 3, 2],
    color: [1, 1, 1],
    intensity: 1,
  };
  u[36] = light.position[0];
  u[37] = light.position[1];
  u[38] = light.position[2];
  u[39] = scene.ambient ?? 0.18;
  u[40] = light.color[0];
  u[41] = light.color[1];
  u[42] = light.color[2];
  u[43] = light.intensity;
  const color = mesh.color ?? [1, 1, 1];
  u[44] = color[0];
  u[45] = color[1];
  u[46] = color[2];
  // Metal/rough defaults + clamps (#435): dielectric rough surface
  // when a material omits the factors; out-of-range factors clamp
  // instead of producing negative diffuse / inverted Fresnel.
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  u[47] = clamp01(mesh.material?.roughness ?? scene.roughness ?? 0.9);
  u[88] = clamp01(mesh.material?.metalness ?? 0);
  u[89] = mesh.material?.useFaceColor ? 1 : 0;
  u[51] = scene.envChain ? scene.envChain.length - 1 : 0;
  const emissive = mesh.emissive ?? [0, 0, 0];
  u[48] = emissive[0];
  u[49] = emissive[1];
  u[50] = emissive[2];
  const sh = scene.shCoefficients;
  if (sh)
    for (let i = 0; i < 9; i++)
      u.set(sh.subarray(i * 3, i * 3 + 3), 52 + i * 4);
  const gi = scene.gi;
  if (gi) {
    u.set(gi.origin, 92);
    u[95] = gi.intensity ?? 1;
    u.set(gi.spacing, 96);
    u.set(gi.dims, 100);
  }
  // #260 texture flags: only set when a textured material is present,
  // so factor-only meshes keep the exact pre-#260 packing.
  const mat = mesh.material;
  u[99] = mat?.baseColorFactor?.[3] ?? 1;
  if (mat) {
    let flags = 0;
    if (mat.textures?.baseColor) flags |= 1;
    if (mat.textures?.metallicRoughness) flags |= 2;
    if (mat.textures?.normal) flags |= 4;
    if (mat.textures?.emissive) flags |= 8;
    if (mat.textures?.occlusion) flags |= 16;
    if (mesh.geometry.tangents) flags |= 32;
    u[90] = flags;
    u[91] = mat.normalScale ?? 1;
    u[103] = mat.occlusionStrength ?? 1;
  }
  // #261 alpha state: always packed (OPAQUE/0.5 defaults without a
  // material), so both lanes see the same tail.
  const alpha = resolveAlphaMode(mat);
  u[104] = alpha.code;
  u[105] = alpha.cutoff;
  // #250 point-light shadows: receive flag in the old pad slot,
  // params in the appended rows; all zero when not opted in, so
  // the shader's enabled check keeps unshadowed scenes exact.
  u[106] = mesh.receiveShadow === false ? 0 : 1;
  u[107] = scene.tonemap ? 1 : 0; // #356 scene-level tonemap flag
  u[114] = scene.exposure ?? 1; // #436 exposure (shadowParams2.z)
  const shadow = resolvePointShadow(scene);
  if (shadow) {
    u[108] = 1; // enabled
    u[109] = shadow.bias;
    u[110] = shadow.normalBias;
    u[111] = 1 / shadow.mapSize; // PCF texel step
    u[112] = shadow.near;
    u[113] = shadow.far;
  }
  // #415 SDF soft shadow: all zero when absent (shader enabled
  // check keeps non-SDF scenes exact).
  const sdf = scene.sdf;
  if (sdf && (sdf.intensity ?? 1) > 0) {
    u.set(sdf.field.origin, 116);
    u[119] = 1;
    const extent = sdf.field.resolution * sdf.field.voxelSize;
    u[120] = extent;
    u[121] = extent;
    u[122] = extent;
    u[123] = sdf.field.voxelSize;
    u[124] = sdf.softness ?? 8;
    u[125] = Math.min(64, Math.max(1, Math.floor(sdf.maxSteps ?? 32)));
    u[126] = sdf.bias ?? 0.05;
    u[127] = Math.min(1, sdf.intensity ?? 1);
  }
  return u;
}

/** Pack CSM uniforms into the shared lane layout (136 floats). */
export function packCSMUniforms(
  csm: SubmissionCSM | undefined,
  remapDepth = false,
): Float32Array {
  const u = new Float32Array(136);
  if (!csm) return u;
  u.set(csm.shadowView.subarray(0, 16), 0);
  for (let i = 0; i < 6; i++) {
    const vp = csm.cascadeVPs[i]!.slice();
    if (remapDepth) {
      // WebGPU clip z ∈ [0, w] (depth24plus), unlike the GL-style
      // ortho [-1, 1] the demo builds: z' = 0.5*z + 0.5*w, same
      // remap pointShadowFaceVPs applies for point shadows.
      vp[10] = vp[10]! * 0.5 + vp[11]! * 0.5;
      vp[14] = vp[14]! * 0.5 + vp[15]! * 0.5;
    }
    u.set(vp, 16 + i * 16);
  }
  u.set(csm.splits.slice(0, 7), 112);
  u.set(csm.cascadeBias.slice(0, 6), 120);
  u.set(csm.keyPosition, 128);
  u[131] = csm.texel ?? 0;
  u.set(csm.keyColor, 132);
  u[135] = csm.normalBias ?? 0.02; // was `pad` — normal bias (see SubmissionCSM)
  return u;
}

/** Pack PBR scene lighting into the shared lane layout (76 floats). */
export function packPBRUniforms(pbr: SubmissionPBR | undefined): Float32Array {
  const u = new Float32Array(76);
  if (!pbr) return u;
  pbr.pointLights.slice(0, 8).forEach((l, i) => {
    u.set(l.position, i * 4);
    u.set(l.color, 32 + i * 4);
  });
  u.set(pbr.envRadiance, 64);
  u[67] = pbr.lightRadius;
  u.set(pbr.fillPosition, 68);
  u.set(pbr.fillColor, 72);
  return u;
}
