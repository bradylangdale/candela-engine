/**
 * Scene-capture GI (#234): SH2 probe-grid bake from scene geometry.
 *
 * The M2 probe pipeline (#143/#146) bakes SH2 from a direction-only
 * radiance sampler (the IBL env), so it can never capture colour
 * bleeding from scene surfaces — a red wall is invisible to it.
 * This module closes that gap with the smallest honest mechanism:
 *
 *   box scene (AABB albedos/emissive + point light)
 *     -> per-probe raycast capture: radiance(dir) is the outgoing
 *        radiance of the first box hit, shaded by direct light
 *        (shadow-ray occluded) plus the previous bounce iteration's
 *        probe-grid irradiance at the hit point
 *     -> projected onto the same SH2 basis as probes.ts
 *        (cosine-convolution factors per band), multi-bounce by
 *        iterating the grid bake
 *     -> `GIProbeGrid` consumed by the submission layer's `gi`
 *        shading mode with trilinear interpolation per fragment.
 *
 * Limits, stated plainly: static-scene bake (dynamic objects
 * receive GI but do not contribute until re-bake), box-shaped
 * capture geometry, SH2 angular blur, no probe visibility term
 * (light can leak through thin occluders at grid resolution).
 * Tier 2 compute GI remains the post-v1 path (ADR-003).
 *
 * Self-contained (no imports) so scripts/build-engine-web.mjs can
 * transpile it verbatim into apps/web/engine.js alongside
 * submission.ts and scene-helpers.ts.
 */

/** One capture box: axis-aligned, diffuse albedo, optional emissive. */
export interface GIBox {
  /** Minimum corner, world space. */
  min: readonly [number, number, number];
  /** Maximum corner, world space. */
  max: readonly [number, number, number];
  /** Diffuse albedo RGB 0..1. */
  albedo: readonly [number, number, number];
  /** Emissive radiance RGB added to outgoing; black when omitted. */
  emissive?: readonly [number, number, number];
}

/** Point light driving the bake's direct term. */
export interface GILight {
  /** World-space light position. */
  position: readonly [number, number, number];
  /** Light colour RGB. */
  color: readonly [number, number, number];
  /** Intensity multiplier; attenuation matches the `lit` shader. */
  intensity: number;
}

/** Inputs for one probe-grid bake. */
export interface GIBakeInput {
  /** Capture geometry. */
  boxes: GIBox[];
  /** Direct light. */
  light: GILight;
  /** Grid origin: position of probe (0,0,0). */
  origin: readonly [number, number, number];
  /** Probe spacing per axis. */
  spacing: readonly [number, number, number];
  /** Probe counts per axis, each >= 2. */
  dims: readonly [number, number, number];
  /** Bounce iterations (1 = direct capture only). Default 3. */
  bounces?: number;
  /** Fibonacci radiance samples per probe. Default 256. */
  samples?: number;
  /** Radiance for rays that miss every box. Default black. */
  envRadiance?: readonly [number, number, number];
}

/** Baked probe grid: SH2 coefficients per probe, x-fastest order. */
export interface GIProbeGrid {
  /** Position of probe (0,0,0). */
  origin: [number, number, number];
  /** Probe spacing per axis. */
  spacing: [number, number, number];
  /** Probe counts per axis. */
  dims: [number, number, number];
  /** dims.x*dims.y*dims.z probes x 27 floats (9 SH2 x RGB). */
  coefficients: Float32Array;
  /** Bounce iterations actually run. */
  bounces: number;
}

// SH2 basis, same order/normalisation as probes.ts sh2Basis.
function giBasis(x: number, y: number, z: number, out: Float32Array): void {
  out[0] = 0.28209479;
  out[1] = 0.48860252 * y;
  out[2] = 0.48860252 * z;
  out[3] = 0.48860252 * x;
  out[4] = 1.158825 * (x * x - y * y);
  out[5] = 2.31765 * x * y;
  out[6] = 2.31765 * z * x;
  out[7] = 2.31765 * y * z;
  out[8] = 0.15769568 * (3 * z * z - 1);
}

// Cosine-convolution factor per SH band: irradiance coefficients =
// radiance coefficients x A_l (Ramamoorthi & Hanrahan).
const GI_CONVOLUTION = [
  Math.PI,
  (2 * Math.PI) / 3,
  (2 * Math.PI) / 3,
  (2 * Math.PI) / 3,
  Math.PI / 4,
  Math.PI / 4,
  Math.PI / 4,
  Math.PI / 4,
  Math.PI / 4,
];

interface GIHit {
  t: number;
  box: GIBox;
  normal: [number, number, number];
}

/** Ray vs AABB slab test; null on miss. Origin inside counts as miss
 *  for that box (probes inside geometry are neighbour-filled). */
function giRayBox(
  o: readonly [number, number, number],
  d: readonly [number, number, number],
  box: GIBox,
): GIHit | null {
  let tMin = 0;
  let tMax = Infinity;
  let axis = -1;
  let sign = 0;
  for (let i = 0; i < 3; i++) {
    const oi = o[i] ?? 0;
    const di = d[i] ?? 0;
    const lo = box.min[i] ?? 0;
    const hi = box.max[i] ?? 0;
    if (Math.abs(di) < 1e-9) {
      if (oi < lo || oi > hi) return null;
      continue;
    }
    let t1 = (lo - oi) / di;
    let t2 = (hi - oi) / di;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      axis = i;
      sign = s;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }
  if (axis < 0 || tMin <= 1e-6) return null;
  const normal: [number, number, number] = [0, 0, 0];
  normal[axis] = sign;
  return { t: tMin, box, normal };
}

function giRaycast(
  o: readonly [number, number, number],
  d: readonly [number, number, number],
  boxes: GIBox[],
): GIHit | null {
  let best: GIHit | null = null;
  for (const box of boxes) {
    const hit = giRayBox(o, d, box);
    if (hit && (!best || hit.t < best.t)) best = hit;
  }
  return best;
}

/** Direct irradiance at a surface point, shadow-ray occluded.
 *  Attenuation matches the submission `lit` shader exactly so the
 *  bake and the direct term agree. */
function giDirectIrradiance(
  p: [number, number, number],
  n: [number, number, number],
  light: GILight,
  boxes: GIBox[],
): [number, number, number] {
  const toLight: [number, number, number] = [
    light.position[0] - p[0],
    light.position[1] - p[1],
    light.position[2] - p[2],
  ];
  const dist = Math.hypot(toLight[0], toLight[1], toLight[2]);
  if (dist < 1e-6) return [0, 0, 0];
  const l: [number, number, number] = [
    toLight[0] / dist,
    toLight[1] / dist,
    toLight[2] / dist,
  ];
  const ndl = n[0] * l[0] + n[1] * l[1] + n[2] * l[2];
  if (ndl <= 0) return [0, 0, 0];
  const origin: [number, number, number] = [
    p[0] + n[0] * 1e-4,
    p[1] + n[1] * 1e-4,
    p[2] + n[2] * 1e-4,
  ];
  const occluder = giRaycast(origin, l, boxes);
  if (occluder && occluder.t < dist - 1e-4) return [0, 0, 0];
  const atten = (light.intensity * ndl) / (1 + 0.12 * dist * dist);
  return [
    light.color[0] * atten,
    light.color[1] * atten,
    light.color[2] * atten,
  ];
}

function giProbePosition(
  grid: { origin: readonly number[]; spacing: readonly number[] },
  ix: number,
  iy: number,
  iz: number,
): [number, number, number] {
  return [
    (grid.origin[0] ?? 0) + ix * (grid.spacing[0] ?? 1),
    (grid.origin[1] ?? 0) + iy * (grid.spacing[1] ?? 1),
    (grid.origin[2] ?? 0) + iz * (grid.spacing[2] ?? 1),
  ];
}

function giInsideBox(
  p: readonly [number, number, number],
  box: GIBox,
): boolean {
  return (
    p[0] > box.min[0] &&
    p[0] < box.max[0] &&
    p[1] > box.min[1] &&
    p[1] < box.max[1] &&
    p[2] > box.min[2] &&
    p[2] < box.max[2]
  );
}

/**
 * Bake a probe grid from scene geometry. Each bounce iteration
 * re-captures radiance with hit shading = direct + previous grid
 * irradiance, so colour bleeding compounds bounce over bounce
 * (iteration 1 already bleeds: red wall lit directly, seen by
 * probes near the floor). Deterministic Fibonacci sampling.
 */
export function bakeGIProbeGrid(input: GIBakeInput): GIProbeGrid {
  const [dx, dy, dz] = input.dims;
  if (dx < 2 || dy < 2 || dz < 2)
    throw new Error(`bakeGIProbeGrid: dims must be >= 2, got ${input.dims}`);
  if (input.boxes.length === 0)
    throw new Error("bakeGIProbeGrid: no capture boxes");
  const bounces = Math.max(1, Math.floor(input.bounces ?? 3));
  const samples = Math.max(16, Math.floor(input.samples ?? 256));
  const env = input.envRadiance ?? [0, 0, 0];
  const probeCount = dx * dy * dz;

  // Fibonacci directions + SH basis, shared by every probe.
  const dirs: [number, number, number][] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < samples; i++) {
    const y = 1 - (i / (samples - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    dirs.push([r * Math.cos(theta), y, r * Math.sin(theta)]);
  }
  const basis = new Float32Array(samples * 9);
  const tmpBasis = new Float32Array(9);
  dirs.forEach((d, i) => {
    giBasis(d[0], d[1], d[2], tmpBasis);
    basis.set(tmpBasis, i * 9);
  });
  const dOmega = (4 * Math.PI) / samples;

  const gridShape = { origin: input.origin, spacing: input.spacing };
  let coefficients = new Float32Array(probeCount * 27);
  let previous: GIProbeGrid | null = null;

  for (let bounce = 0; bounce < bounces; bounce++) {
    const next = new Float32Array(probeCount * 27);
    const inside = new Uint8Array(probeCount);
    for (let iz = 0; iz < dz; iz++)
      for (let iy = 0; iy < dy; iy++)
        for (let ix = 0; ix < dx; ix++) {
          const index = ix + dx * (iy + dy * iz);
          const pos = giProbePosition(gridShape, ix, iy, iz);
          if (input.boxes.some((b) => giInsideBox(pos, b))) {
            inside[index] = 1;
            continue;
          }
          const acc = new Float64Array(27);
          for (let s = 0; s < samples; s++) {
            const dir = dirs[s] as [number, number, number];
            const hit = giRaycast(pos, dir, input.boxes);
            let radiance: [number, number, number];
            if (!hit) {
              radiance = [env[0], env[1], env[2]];
            } else {
              const p: [number, number, number] = [
                pos[0] + dir[0] * hit.t,
                pos[1] + dir[1] * hit.t,
                pos[2] + dir[2] * hit.t,
              ];
              const direct = giDirectIrradiance(
                p,
                hit.normal,
                input.light,
                input.boxes,
              );
              const indirect = previous
                ? sampleGIProbeGrid(previous, p, hit.normal)
                : [0, 0, 0];
              const emissive = hit.box.emissive ?? [0, 0, 0];
              radiance = [0, 1, 2].map(
                (c) =>
                  ((hit.box.albedo[c] ?? 0) / Math.PI) *
                    ((direct[c] ?? 0) + (indirect[c] ?? 0)) +
                  (emissive[c] ?? 0),
              ) as [number, number, number];
            }
            for (let k = 0; k < 9; k++) {
              const w = (basis[s * 9 + k] ?? 0) * dOmega;
              for (let c = 0; c < 3; c++)
                acc[k * 3 + c] = (acc[k * 3 + c] ?? 0) + (radiance[c] ?? 0) * w;
            }
          }
          for (let k = 0; k < 9; k++)
            for (let c = 0; c < 3; c++)
              next[index * 27 + k * 3 + c] =
                (acc[k * 3 + c] ?? 0) * (GI_CONVOLUTION[k] ?? 0);
        }
    // Probes inside geometry: fill from valid face neighbours so
    // trilinear interpolation near surfaces stays sane.
    for (let iz = 0; iz < dz; iz++)
      for (let iy = 0; iy < dy; iy++)
        for (let ix = 0; ix < dx; ix++) {
          const index = ix + dx * (iy + dy * iz);
          if (!inside[index]) continue;
          const neighbours: number[] = [];
          const offsets: [number, number, number][] = [
            [1, 0, 0],
            [-1, 0, 0],
            [0, 1, 0],
            [0, -1, 0],
            [0, 0, 1],
            [0, 0, -1],
          ];
          for (const [ox, oy, oz] of offsets) {
            const nx = ix + ox;
            const ny = iy + oy;
            const nz = iz + oz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= dx || ny >= dy || nz >= dz)
              continue;
            const nIndex = nx + dx * (ny + dy * nz);
            if (!inside[nIndex]) neighbours.push(nIndex);
          }
          if (neighbours.length === 0) continue;
          for (let i = 0; i < 27; i++) {
            let sum = 0;
            for (const nIndex of neighbours) sum += next[nIndex * 27 + i] ?? 0;
            next[index * 27 + i] = sum / neighbours.length;
          }
        }
    coefficients = next;
    previous = {
      origin: [input.origin[0], input.origin[1], input.origin[2]],
      spacing: [input.spacing[0], input.spacing[1], input.spacing[2]],
      dims: [dx, dy, dz],
      coefficients,
      bounces: bounce + 1,
    };
  }

  return {
    origin: [input.origin[0], input.origin[1], input.origin[2]],
    spacing: [input.spacing[0], input.spacing[1], input.spacing[2]],
    dims: [dx, dy, dz],
    coefficients,
    bounces,
  };
}

/**
 * Trilinear probe-grid irradiance for a surface point + normal.
 * Mirrors the submission `gi` shader exactly (same clamp, same
 * interpolation), so CPU checks predict GPU pixels.
 */
export function sampleGIProbeGrid(
  grid: GIProbeGrid,
  position: readonly [number, number, number],
  normal: readonly [number, number, number],
): [number, number, number] {
  const [dx, dy] = grid.dims;
  const g = [0, 1, 2].map((i) => {
    const dim = grid.dims[i] ?? 2;
    const raw =
      ((position[i] ?? 0) - (grid.origin[i] ?? 0)) / (grid.spacing[i] ?? 1);
    return Math.min(Math.max(raw, 0), dim - 1);
  });
  const base = g.map((v, i) =>
    Math.min(Math.floor(v), (grid.dims[i] ?? 2) - 2),
  );
  const frac = g.map((v, i) => v - (base[i] ?? 0));
  const coeffs = new Float64Array(27);
  for (let cz = 0; cz < 2; cz++)
    for (let cy = 0; cy < 2; cy++)
      for (let cx = 0; cx < 2; cx++) {
        const w =
          (cx ? (frac[0] ?? 0) : 1 - (frac[0] ?? 0)) *
          (cy ? (frac[1] ?? 0) : 1 - (frac[1] ?? 0)) *
          (cz ? (frac[2] ?? 0) : 1 - (frac[2] ?? 0));
        if (w === 0) continue;
        const index =
          (base[0] ?? 0) +
          cx +
          dx * ((base[1] ?? 0) + cy + dy * ((base[2] ?? 0) + cz));
        for (let i = 0; i < 27; i++)
          coeffs[i] =
            (coeffs[i] ?? 0) + w * (grid.coefficients[index * 27 + i] ?? 0);
      }
  const len = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const basis = new Float32Array(9);
  giBasis(normal[0] / len, normal[1] / len, normal[2] / len, basis);
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 9; k++)
    for (let c = 0; c < 3; c++)
      out[c] = (out[c] ?? 0) + (coeffs[k * 3 + c] ?? 0) * (basis[k] ?? 0);
  return [Math.max(out[0], 0), Math.max(out[1], 0), Math.max(out[2], 0)];
}

/**
 * Pack grid coefficients for the submission data texture:
 * width 9 (SH coefficient), height probeCount, RGBA float32.
 */
export function packGIProbeTexture(grid: GIProbeGrid): Float32Array {
  const probeCount = grid.dims[0] * grid.dims[1] * grid.dims[2];
  const data = new Float32Array(9 * probeCount * 4);
  for (let p = 0; p < probeCount; p++)
    for (let k = 0; k < 9; k++) {
      const dst = (p * 9 + k) * 4;
      data[dst] = grid.coefficients[p * 27 + k * 3] ?? 0;
      data[dst + 1] = grid.coefficients[p * 27 + k * 3 + 1] ?? 0;
      data[dst + 2] = grid.coefficients[p * 27 + k * 3 + 2] ?? 0;
      data[dst + 3] = 1;
    }
  return data;
}
