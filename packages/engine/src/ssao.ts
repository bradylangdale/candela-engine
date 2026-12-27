/**
 * M2-4 SSAO (#145): Tier 1 screen-space ambient occlusion, WebGPU
 * lane only. WebGL2/mobile keep Tier 0 (baked probes + lightmaps) —
 * no runtime SSAO cost on the phone lane (docs/SCOPE.md perf budget:
 * desktop ≥60 fps @1080p, mobile ≥30 fps @720p, <100 draw calls;
 * SSAO is one depth + one fullscreen pass, never a second scene
 * render).
 *
 * Pipeline (WebGPU):
 *   scene pass -> colour + depth24plus textures
 *   AO pass    -> fullscreen triangle, reconstructs view-space
 *                 position from the depth texture via the inverse
 *                 viewProj, hemisphere-kernel occlusion test against
 *                 the same depth texture, modulates the scene colour
 *
 * Kernel orientation: hemisphere around view-space "up" (the world
 * +Y axis transformed by the view rotation). No normal buffer is
 * kept — the demo scene is ground-dominant, so the up-hemisphere is
 * the occluder direction that matters; depth-gradient normal
 * estimation is a follow-up, not a Tier 1 gate.
 *
 * This module is the CPU reference the WGSL pass mirrors:
 * `ssaoKernel()` (deterministic Fibonacci hemisphere, no RNG),
 * `ssaoOcclusion()` (hit fraction -> ambient factor) and
 * `ssaoCurve()` (quadratic response + intensity blend). The demo
 * page uploads the kernel as an `array<vec3f, 32>` uniform and runs
 * the same hit rule: a kernel sample is occluded when the depth
 * sampled at its projected position is closer than the surface
 * depth minus `SSAO_BIAS`.
 */

import type { Vec3 } from "./math";

/** Kernel samples per pixel (Tier 1 fixed cost). */
export const SSAO_KERNEL_SIZE = 32;
/** Kernel radius in world units (matches the demo's occluder scale). */
export const SSAO_RADIUS = 0.6;
/** Depth bias in [0,1] depth units: self-sampling guard. */
export const SSAO_BIAS = 0.002;
/** How strongly occlusion darkens: output = mix(1, ao^2, INTENSITY). */
export const SSAO_INTENSITY = 0.85;

/**
 * Deterministic Fibonacci-hemisphere kernel around `up` (unit
 * vector): `count` directions on the upper hemisphere, unit length,
 * no RNG. Mirrors `fibonacciDirections` in probes.ts, folded onto
 * the hemisphere and re-aimed from +Y onto `up` via a basis build.
 */
export function ssaoKernel(count: number, up: Vec3): Float32Array {
  if (count <= 0) throw new Error("ssaoKernel: count must be > 0");
  const ul = Math.hypot(up[0], up[1], up[2]);
  if (ul === 0) throw new Error("ssaoKernel: zero up vector");
  const u: Vec3 = [up[0] / ul, up[1] / ul, up[2] / ul];
  // Orthonormal basis with u as the hemisphere pole.
  const ref: Vec3 = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const t: Vec3 = [
    u[1] * ref[2] - u[2] * ref[1],
    u[2] * ref[0] - u[0] * ref[2],
    u[0] * ref[1] - u[1] * ref[0],
  ];
  const tl = Math.hypot(...t);
  const t1: Vec3 = [t[0] / tl, t[1] / tl, t[2] / tl];
  const t2: Vec3 = [
    u[1] * t1[2] - u[2] * t1[1],
    u[2] * t1[0] - u[0] * t1[2],
    u[0] * t1[1] - u[1] * t1[0],
  ];
  const out = new Float32Array(count * 3);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    // Fibonacci sphere, upper hemisphere only (y >= 0 in pole frame).
    // Remap i in [0, count) onto the upper half of the sphere so the
    // full count is used instead of half the samples being discarded.
    const y = 1 - ((i + 0.5) / count) * 1.0; // (0, 1] -> [1, 0) pole->equator
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    const local: Vec3 = [r * Math.cos(theta), y, r * Math.sin(theta)];
    out[i * 3] = t1[0] * local[0] + u[0] * local[1] + t2[0] * local[2];
    out[i * 3 + 1] = t1[1] * local[0] + u[1] * local[1] + t2[1] * local[2];
    out[i * 3 + 2] = t1[2] * local[0] + u[2] * local[1] + t2[2] * local[2];
  }
  return out;
}

/** Ambient factor from a hit count: 1 = fully open, 0 = fully occluded. */
export function ssaoOcclusion(hits: number, total: number): number {
  if (total <= 0) throw new Error("ssaoOcclusion: total must be > 0");
  if (hits < 0 || hits > total)
    throw new Error(`ssaoOcclusion: hits ${hits} outside [0, ${total}]`);
  return 1 - hits / total;
}

/** Quadratic response curve blended by intensity: 1 = untouched. */
export function ssaoCurve(occlusion: number): number {
  const ao = Math.min(1, Math.max(0, occlusion));
  return 1 - (1 - ao * ao) * SSAO_INTENSITY;
}
