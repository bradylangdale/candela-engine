/**
 * #314 GTAO (Jimenez et al., "Practical Realtime Strategies for
 * Large Scale Virtual Environments", Activision 2016): Tier 1
 * screen-space ambient occlusion replacing the #145 SSAO kernel
 * pass as the engine's single AO contract, both lanes.
 *
 * Where SSAO tests a Fibonacci hemisphere kernel against depth,
 * GTAO integrates the horizon angle in the tangent plane: for
 * each of `GTAO_DIRECTIONS` directions it walks
 * `GTAO_RINGS` depth samples, finds the occluder with the
 * steepest horizon, and takes the ambient factor from the
 * horizon angle. The result is exact contact darkening at
 * ~16 directions x 3 rings, no kernel upload, and (with the
 * half-res option) a bilateral-upsampled AO buffer.
 *
 * This module is the CPU reference the WGSL/GLSL passes in
 * `submission-shaders.ts` mirror:
 *   - `gtaoDirections()`  — deterministic golden-angle azimuths
 *   - `gtaoHorizonAngle()` — max occluder ratio -> horizon angle
 *   - `gtaoVisibility()`   — horizon angle -> per-direction visibility
 *   - `gtaoAmbient()`      — mean visibility over directions
 *   - `gtaoCurve()`        — quadratic response + intensity blend
 *   - `gtaoMultiBounce()`  — Jimenez multi-bounce correction
 *   - `bilateralWeight()`  — half-res -> full-res upsample weights
 *   - `gtaoHalfResScale()` — half-res resolution factor
 */

import type { Vec3 } from "./math";

/** Directions in the tangent plane per pixel (Jimenez default 16). */
export const GTAO_DIRECTIONS = 16;
/** Depth rings per direction (Jimenez default 3). */
export const GTAO_RINGS = 3;
/** Horizon sample radius in view units (matches SSAO occluder scale). */
export const GTAO_RADIUS = 0.6;
/** Depth bias in [0,1] depth units: self-sampling guard. */
export const GTAO_BIAS = 0.002;
/** How strongly occlusion darkens: output = mix(1, ao^2, INTENSITY). */
export const GTAO_INTENSITY = 0.85;
/** Half-res AO buffer scale factor (0.5 = half resolution). */
export const GTAO_HALF_RES_SCALE = 0.5;
/** Horizon-angle gain shared by the CPU reference and both shaders:
 *  depth differences at this scene scale are small, so a wall hit
 *  must read as steep to darken a contact point. The WGSL/GLSL
 *  passes apply `atan(maxRatio) * GTAO_HORIZON_SCALE` clamped to
 *  [0, pi/2]; `gtaoHorizonAngle` applies the same gain so the
 *  reference predicts shader output. */
export const GTAO_HORIZON_SCALE = 4.0;

/**
 * Deterministic golden-angle azimuths in the tangent plane:
 * `count` unit 2-vectors (cos, sin), no RNG. Mirrors the
 * Fibonacci ordering used by `ssaoKernel`, folded onto the
 * tangent plane instead of a hemisphere.
 */
export function gtaoDirections(count: number): Float32Array {
  if (count <= 0) throw new Error("gtaoDirections: count must be > 0");
  const out = new Float32Array(count * 2);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const theta = golden * i;
    out[i * 2] = Math.cos(theta);
    out[i * 2 + 1] = Math.sin(theta);
  }
  return out;
}

/**
 * Horizon angle for one direction from the occluder ratios
 * found along its rings. Each ratio is
 * `(occluderZ - expectedZ) / screenDistance` measured in view
 * space: positive when the occluder is closer than the tangent
 * plane point at that ring, negative (or absent) otherwise.
 * The horizon is the steepest occluder: `atan(max ratio)` scaled
 * by `GTAO_HORIZON_SCALE` and clamped to [0, pi/2] — the same
 * gain the WGSL/GLSL passes apply, so the reference predicts
 * shader output. Empty / all-negative input = no horizon.
 */
export function gtaoHorizonAngle(ratios: readonly number[]): number {
  let maxRatio = 0;
  for (const r of ratios) if (r > maxRatio) maxRatio = r;
  return Math.min(Math.PI / 2, Math.atan(maxRatio) * GTAO_HORIZON_SCALE);
}

/**
 * Per-direction visibility from a horizon angle: 1 when the
 * horizon is flat (no occluder), 0 when the horizon reaches
 * the surface normal (wall touching the surface). `cos` gives
 * the smooth Jimenez-style falloff.
 */
export function gtaoVisibility(horizon: number): number {
  const h = Math.min(Math.PI / 2, Math.max(0, horizon));
  return Math.cos(h);
}

/**
 * Ambient factor from the horizon angles over all directions:
 * the mean per-direction visibility. Empty input is fully open.
 */
export function gtaoAmbient(horizons: readonly number[]): number {
  if (horizons.length === 0) return 1;
  let sum = 0;
  for (const h of horizons) sum += gtaoVisibility(h);
  return sum / horizons.length;
}

/** Quadratic response curve blended by intensity: 1 = untouched. */
export function gtaoCurve(ambient: number): number {
  const ao = Math.min(1, Math.max(0, ambient));
  return 1 - (1 - ao * ao) * GTAO_INTENSITY;
}

/**
 * Multi-bounce correction (Jimenez): ambient light that was
 * bounced off the surrounding surfaces returns coloured light
 * into the crevice, so a single-bounce AO factor greys out
 * coloured walls. Iterate the bounce return
 * `ao += (1 - ao) * albedo * ao` — the returned light is
 * proportional to the ambient that already got in — for
 * `iterations` bounces (default 2). `albedo` is the surface
 * bounce colour in [0, 1] (luminance); albedo 0 leaves AO
 * untouched, and fully-open AO stays 1.
 */
export function gtaoMultiBounce(
  ambient: number,
  albedo: number,
  iterations = 2,
): number {
  const ao0 = Math.min(1, Math.max(0, ambient));
  const a = Math.min(1, Math.max(0, albedo));
  let ao = ao0;
  for (let i = 0; i < iterations; i++) ao += (1 - ao) * a * ao;
  return Math.min(1, Math.max(0, ao));
}

/**
 * Bilateral upsample weight for one half-res AO sample: the
 * product of a depth Gaussian and a colour-luminance Gaussian.
 * Returns 1 when both deltas are zero, 0 when either delta is
 * far beyond its sigma. Sigmas must be > 0.
 */
export function bilateralWeight(
  depthDiff: number,
  lumDiff: number,
  sigmaDepth: number,
  sigmaLum: number,
): number {
  if (sigmaDepth <= 0 || sigmaLum <= 0)
    throw new Error("bilateralWeight: sigmas must be > 0");
  const d = depthDiff / sigmaDepth;
  const l = lumDiff / sigmaLum;
  return Math.exp(-0.5 * (d * d + l * l));
}

/**
 * AO buffer resolution for a draw of `width` x `height`:
 * half-res means half the pixels per axis (quarter the pixels).
 * Returns the buffer size, never larger than the draw.
 */
export function gtaoHalfResScale(
  width: number,
  height: number,
  halfRes: boolean,
): { width: number; height: number } {
  if (width <= 0 || height <= 0)
    throw new Error("gtaoHalfResScale: width/height must be > 0");
  if (!halfRes) return { width, height };
  return {
    width: Math.max(1, Math.floor(width * GTAO_HALF_RES_SCALE)),
    height: Math.max(1, Math.floor(height * GTAO_HALF_RES_SCALE)),
  };
}

/** Re-export guard: Vec3 is used by callers building tangent bases. */
export type { Vec3 };
