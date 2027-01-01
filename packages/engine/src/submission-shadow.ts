/**
 * Shadow-plan helpers for the submission layer (#256 slice 6).
 *
 * Boundary-neutral extraction from `submission.ts`: the cube-face
 * table, point-shadow VP building/packing, caster filter, and the
 * per-frame `shadowPlan` / `shadowDrawCalls` accounting, moved
 * verbatim — no face order, remap, or caster rule changed. Both
 * lanes (WebGPU / WebGL2) consume these directly; `submission.ts`
 * re-exports them so `index.ts` / `apps/web/engine.js` consumers
 * see no change. Depends only on `submission.ts` types (type-only)
 * and the uniform resolvers in `submission-uniforms.ts` — no
 * runtime cycle.
 */

import { mat4LookAt, mat4Multiply, mat4Perspective } from "./math";
import type { SubmissionMesh, SubmissionScene } from "./submission";
import { resolveAlphaMode, resolvePointShadow } from "./submission-uniforms";

/** Cube face forward/up axes, index order +X,-X,+Y,-Y,+Z,-Z. The
 *  fragment shaders pick the face by dominant axis of
 *  (receiver - light), which must match this order. */
export const POINT_SHADOW_FACES: readonly {
  dir: readonly [number, number, number];
  up: readonly [number, number, number];
}[] = [
  { dir: [1, 0, 0], up: [0, 1, 0] },
  { dir: [-1, 0, 0], up: [0, 1, 0] },
  { dir: [0, 1, 0], up: [0, 0, -1] },
  { dir: [0, -1, 0], up: [0, 0, 1] },
  { dir: [0, 0, 1], up: [0, 1, 0] },
  { dir: [0, 0, -1], up: [0, 1, 0] },
];

/**
 * Six 90-degree perspective view-projections from the light, one
 * per cube face (#250). `remapDepth` bakes the GL [-1,1] -> [0,1]
 * clip-z remap into the matrix for the WebGPU lane (whose clip
 * z is [0,w] and whose depth texture stores z/w directly); the
 * WebGL2 lane keeps GL clip space and its shader remaps. Either
 * way the stored depth and the shader's receiver depth agree,
 * and receivers closer than `near` / beyond `far` compare lit.
 */
export function pointShadowFaceVPs(
  position: readonly [number, number, number],
  near: number,
  far: number,
  remapDepth: boolean,
): Float32Array[] {
  const proj = mat4Perspective(Math.PI / 2, 1, near, far);
  if (remapDepth) {
    // z' = 0.5*z + 0.5*w (row 2 of the projection).
    proj[10] = proj[10]! * 0.5 + proj[11]! * 0.5;
    proj[14] = proj[14]! * 0.5 + proj[15]! * 0.5;
  }
  return POINT_SHADOW_FACES.map(({ dir, up }) =>
    mat4Multiply(
      proj,
      mat4LookAt(
        [position[0], position[1], position[2]],
        [position[0] + dir[0], position[1] + dir[1], position[2] + dir[2]],
        [up[0], up[1], up[2]],
      ),
    ),
  );
}

/**
 * Pack point-shadow face VPs into the CSM uniform layout (136
 * floats): the fragment shaders read `cascadeVP[face]` exactly
 * like a cascade, so no new binding is needed on either lane.
 */
export function packPointShadowUniforms(
  scene: SubmissionScene,
  remapDepth: boolean,
): Float32Array {
  const u = new Float32Array(136);
  const shadow = resolvePointShadow(scene);
  if (!shadow || !scene.light) return u;
  const vps = pointShadowFaceVPs(
    scene.light.position,
    shadow.near,
    shadow.far,
    remapDepth,
  );
  for (let i = 0; i < 6; i++) u.set(vps[i]!.subarray(0, 16), 16 + i * 16);
  u[131] = 1 / shadow.mapSize;
  return u;
}

/** Meshes that cast into a shadow map (CSM and point, #250).
 *  Triangles by default, lines never, BLEND never (writes no
 *  depth, #261), opt-out per mesh.
 */
export function shadowCasters(scene: SubmissionScene): SubmissionMesh[] {
  return scene.meshes.filter(
    (m) =>
      !m.lines && m.castShadow !== false && !resolveAlphaMode(m.material).blend,
  );
}

/**
 * The six depth passes a scene needs this frame, whichever shadow
 * system owns the layers: CSM cascades (`combined`/`pbr`) or
 * point-light cube faces (`lit`/`gi`, #250). Null = no shadow
 * passes. Recomputed per frame, so a moving light's shadow map
 * tracks it with no invalidation bookkeeping.
 */
export function shadowPlan(
  scene: SubmissionScene,
  remapDepth: boolean,
): {
  vps: Float32Array[];
  resolution: number;
  casters: SubmissionMesh[];
} | null {
  if (scene.csm) {
    // Same WebGPU depth remap as the point-shadow VPs: cascadeVPs
    // built by demos are GL-style ortho [-1, 1]; on WebGPU clip
    // z ∈ [0, w], so remap row 2 (copy — never mutate scene.csm).
    const vps = remapDepth
      ? scene.csm.cascadeVPs.map((vp) => {
          const m = vp.slice();
          m[10] = m[10]! * 0.5 + m[11]! * 0.5;
          m[14] = m[14]! * 0.5 + m[15]! * 0.5;
          return m;
        })
      : scene.csm.cascadeVPs;
    return {
      vps,
      resolution: scene.csm.resolution ?? 512,
      casters: shadowCasters(scene),
    };
  }
  const shadow = resolvePointShadow(scene);
  if (!shadow || !scene.light) return null;
  return {
    vps: pointShadowFaceVPs(
      scene.light.position,
      shadow.near,
      shadow.far,
      remapDepth,
    ),
    resolution: shadow.mapSize,
    casters: shadowCasters(scene),
  };
}

/** Shadow depth draw calls for a plan: every caster is drawn once
 *  per cube face / cascade layer (6). #364: the stats used to add
 *  a flat 6 regardless of caster count, undercounting by ~7x. */
export function shadowDrawCalls(plan: ReturnType<typeof shadowPlan>): number {
  return plan ? plan.casters.length * 6 : 0;
}
