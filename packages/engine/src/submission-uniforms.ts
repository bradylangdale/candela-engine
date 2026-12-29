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
              : 0;
}

/** Uniform block layout shared by both lanes (float offsets).
 * Tail slots: 90 `texFlags` bitmask (#260: 1 baseColor, 2
 * metallicRoughness, 4 normal, 8 emissive, 16 occlusion, 32
 * tangent attribute present), 91 `normalScale`, 103
 * `occlusionStrength`. */
export const SUBMISSION_UNIFORM_FLOATS = 16 + 16 + 4 * 5 + 9 * 4 + 4 + 12;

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
  u[47] = mesh.material?.roughness ?? scene.roughness ?? 0.9;
  u[88] = mesh.material?.metalness ?? 0;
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
  return u;
}

/** Pack CSM uniforms into the shared lane layout (136 floats). */
export function packCSMUniforms(csm: SubmissionCSM | undefined): Float32Array {
  const u = new Float32Array(136);
  if (!csm) return u;
  u.set(csm.shadowView.subarray(0, 16), 0);
  for (let i = 0; i < 6; i++)
    u.set(csm.cascadeVPs[i]!.subarray(0, 16), 16 + i * 16);
  u.set(csm.splits.slice(0, 7), 112);
  u.set(csm.cascadeBias.slice(0, 6), 120);
  u.set(csm.keyPosition, 128);
  u[131] = csm.texel ?? 0;
  u.set(csm.keyColor, 132);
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
