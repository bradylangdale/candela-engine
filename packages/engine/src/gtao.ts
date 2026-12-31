/**
 * #314 GTAO (Jimenez et al., "Practical Realtime Strategies for
 * Large Scale Virtual Environments", Activision 2016): Tier 1
 * screen-space ambient occlusion replacing the #145 SSAO kernel
 * pass as the engine's single AO contract, both lanes.
 *
 * Where SSAO tests a Fibonacci hemisphere kernel against depth,
 * GTAO integrates the horizon angle in the tangent plane: for
 * each of `GTAO_DIRECTIONS` directions it walks
 * `GTAO_STEPS` jittered depth samples, finds the occluder with
 * the steepest horizon (Jimenez slice integration: horizon
 * angle from the occluder vector against the tangent plane,
 * with distance falloff), and takes the ambient factor from
 * the horizon angle. The result is contact darkening at
 * ~16 directions x 12 steps, no kernel upload, and (with the
 * half-res option) a bilateral-upsampled AO buffer.
 *
 * This module is the CPU reference the WGSL/GLSL passes in
 * `submission-shaders.ts` mirror:
 *   - `gtaoDirections()`  — deterministic golden-angle azimuths
 *   - `gtaoHorizonAngle()` — max occluder ratio -> horizon angle
 *   - `gtaoOccluderRatio()` — height over tangent distance
 *     (tangent ratio), with step-distance falloff
 *   - `gtaoStepDistance()` — jittered step distance per direction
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
/**
 * Jittered depth steps per direction (#314 HOLD #2: 12 steps so
 * a ring edge cannot draw a step edge on the face).
 */
export const GTAO_STEPS = 12;
/** Legacy alias: the depth steps along a slice. */
export const GTAO_RINGS = GTAO_STEPS;
/** Horizon sample radius in view units (matches SSAO occluder scale). */
export const GTAO_RADIUS = 0.6;
/** Depth bias in [0,1] depth units: self-sampling guard. */
export const GTAO_BIAS = 0.002;
/** How strongly occlusion darkens: output = mix(1, ao^2, INTENSITY). */
export const GTAO_INTENSITY = 0.85;
/** Half-res AO buffer scale factor (0.5 = half resolution). */
export const GTAO_HALF_RES_SCALE = 0.5;
/**
 * Horizon-angle gain shared by the CPU reference and both shaders.
 * The ratio is the tangent ratio (height over tangent distance,
 * see `gtaoOccluderRatio`), so the horizon is
 * `atan(maxRatio)` at scale 3. The sin ratio height/length
 * saturates near 0.4 for the crevice geometry: asin x1/x2
 * under-darkened both lanes (CI 0.8/1.5% and 3.5/5.9% vs the 15%
 * gate). The tangent ratio at x2 still fell short on SwiftShader
 * (9.6%/13.3%); x3 passes both lanes (18.4%/25.4%) with the face
 * profile intact. The WGSL/GLSL passes apply the same
 * `atan(maxRatio) * 3.0`; `gtaoHorizonAngle` mirrors it so the
 * reference predicts shader output.
 */
export const GTAO_HORIZON_SCALE = 3.0;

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
 * found along its steps. Each ratio is the tangent ratio from
 * `gtaoOccluderRatio` (height over tangent distance): positive
 * when the occluder rises above the tangent plane in this
 * direction, 0 otherwise. The horizon is the steepest
 * occluder: `atan(max ratio)` at
 * `GTAO_HORIZON_SCALE` 3 — the same form the WGSL/GLSL
 * passes apply, so the reference predicts shader output.
 * Empty / all-zero input = no horizon.
 */
export function gtaoHorizonAngle(ratios: readonly number[]): number {
  let maxRatio = 0;
  for (const r of ratios) if (r > maxRatio) maxRatio = r;
  return Math.min(
    Math.atan(Math.max(0, maxRatio)) * GTAO_HORIZON_SCALE,
    Math.PI / 2,
  );
}

/**
 * Occluder ratio for one occluder (Jimenez slice integration):
 * the tangent ratio — height above the tangent plane over the
 * tangent distance along the slice (unbounded, unlike the sin
 * ratio height/length) — with a linear falloff on the step
 * distance (`stepDistance`, the jittered step's distance along
 * the slice; defaults to the tangent distance when omitted).
 * Zero when the occluder is behind the surface point along the
 * direction or at/below the tangent plane. `normal` and `dir`
 * are unit and orthogonal (the slice basis).
 */
export function gtaoOccluderRatio(
  occluder: readonly [number, number, number],
  normal: readonly [number, number, number],
  dir: readonly [number, number, number],
  radius: number = GTAO_RADIUS,
  stepDistance?: number,
): number {
  const tangentDist =
    occluder[0] * dir[0] + occluder[1] * dir[1] + occluder[2] * dir[2];
  if (tangentDist <= 1e-6) return 0;
  const height =
    occluder[0] * normal[0] + occluder[1] * normal[1] + occluder[2] * normal[2];
  if (height <= 0) return 0;
  const falloff = 1 - 0.5 * Math.min(1, (stepDistance ?? tangentDist) / radius);
  return (height / tangentDist) * falloff;
}

/** Deterministic per-direction step jitter in [0, 1): golden
 *  ratio fractional part of the direction index, so the step
 *  lattice does not draw a stationary ring edge on the face. */
export function gtaoStepOffset(direction: number): number {
  const v = direction * 0.618033988749895;
  return v - Math.floor(v);
}

/** Distance of one jittered step along a direction: the
 *  step's centre in its `radius / steps` cell, shifted up to
 *  half a cell by the per-direction jitter. Always in
 *  (0, radius) and increasing in `step`. */
export function gtaoStepDistance(
  step: number,
  steps: number,
  direction: number,
  radius: number = GTAO_RADIUS,
): number {
  const jitter = gtaoStepOffset(direction);
  return (radius * (step + 0.5 + (jitter - 0.5) * 0.5)) / steps;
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
