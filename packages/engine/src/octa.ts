import type { Vec3 } from "./math";
import { fibonacciDirections } from "./probes";
import { type SDFField, sphereTrace } from "./sdf";

/**
 * Octahedral radiance cache (#318 slice 1, Tier 2 GPU probe update).
 *
 * DDGI/RTXGI shape: per probe, radiance and depth moments stored per
 * octahedral direction bin instead of the reduced 6-axis-bin moments
 * in gi.ts (#252 L1). Sampling is Chebyshev-weighted against the
 * stored depth moments — same sampling contract as the CPU grid
 * (position + normal -> irradiance + visibility), so tiers differ in
 * update path, not shading forks.
 *
 * Slice 1 is the CPU-side cache + binning + sampling core only:
 * no compute re-trace, no screen cache, no glossy/SSR. Those are
 * follow-on slices; this one must prove the binning, the Chebyshev
 * weighting, and the memory budget before any GPU work hangs off it.
 * Slice 3 (below) adds the CPU re-trace aggregation over the baked
 * SDF (`sphereTrace` + Fibonacci directions): still no GPU, no
 * screen cache, no glossy/SSR.
 *
 * Binning: classic octahedral projection. A direction first maps
 * to the L1-projected point p = (x, y) / (|x| + |y| + |z|), then
 *   uv = p                                    (front, z >= 0)
 *   uv = ((1 - |p.y|) * sign(p.x),
 *         (1 - |p.x|) * sign(p.y))            (back, z < 0, folded)
 * then quantizes to a RES x RES grid (RES = 4 -> 16 bins). The fold
 * applies to p, not to the raw unit components: on the equator
 * |p.x| + |p.y| = 1, so (1 - |p.y|) = |p.x| and the back formula
 * reduces to p — continuous across the equator (the raw-component
 * fold jumps by up to ~0.5 in uv there). Continuous except at the
 * octahedron vertices, which is acceptable for a cache bin.
 *
 * Resolution rationale (ADR-009 §3.1/3.2 specifies an 8×8 half-float
 * GPU cache): this CPU slice stores F32, so 8×8 would cost 1280
 * B/probe = 10 MiB at the 8192-probe cap, over the 8 MiB budget.
 * RES = 4 F32 costs 320 B/probe = 2.5 MiB at 8192 probes, inside the
 * cap; the GPU follow-on slice takes the 8×8 half-float form.
 *
 * Per bin: RGB radiance + depth mean + depth variance (5 floats).
 * Budget (ADR-009): <= 8192 probes, cache <= 8 MiB.
 */

/** Octahedral grid resolution: RES x RES direction bins per probe.
 * 4 (not the ADR 8×8 half-float GPU form): 4×4 F32 = 320 B/probe,
 * 2.5 MiB at 8192 probes, inside the 8 MiB cap; 8×8 F32 would be
 * 1280 B/probe = 10 MiB, over budget. */
export const OCTA_RES = 4;
/** Number of octahedral direction bins per probe (RES x RES). */
export const OCTA_BINS = OCTA_RES * OCTA_RES;
/** Floats stored per bin: RGB radiance, depth mean, depth variance. */
export const OCTA_FLOATS_PER_BIN = 5; // RGB radiance, mean, variance
/** Maximum probe count allowed by the ADR-009 cache budget. */
export const OCTA_MAX_PROBES = 8192;
/** Maximum cache size in bytes allowed by the ADR-009 budget. */
export const OCTA_MAX_BYTES = 8 * 1024 * 1024;
/** Minimum probes re-traced per frame (#318 acceptance: 256-512/frame). */
export const OCTA_UPDATE_MIN = 256;
/** Maximum probes re-traced per frame (#318 acceptance: 256-512/frame). */
export const OCTA_UPDATE_MAX = 512;
/** Rays per probe in a re-trace pass (#318 acceptance: 128 rays). */
export const OCTA_RAYS_PER_PROBE = 128;

/**
 * Round-robin probe-update planner (#318 slice 2, scheduling only).
 * Each frame the caller re-traces the batch returned by `nextBatch`
 * and stores into the cache; probes not in the batch keep their
 * previous (stale-but-valid) moments, giving hysteresis — no
 * flicker on a light teleport, lag stated not hidden. The cursor
 * persists across calls so every probe is visited once per full
 * sweep regardless of batch size. No GPU, no rays here: this only
 * decides *which* probes a re-trace pass touches.
 */
export class OctahedralUpdatePlanner {
  readonly probeCount: number;
  private cursor = 0;

  constructor(probeCount: number) {
    if (!Number.isInteger(probeCount) || probeCount < 1)
      throw new Error(
        `OctahedralUpdatePlanner: probeCount must be a positive integer, got ${probeCount}`,
      );
    this.probeCount = probeCount;
  }

  /** Probe index the next batch starts at. */
  get nextCursor(): number {
    return this.cursor;
  }

  /**
   * Return up to `budget` probe indices starting at the cursor,
   * wrapping at the end, and advance the cursor past the last
   * returned index. Budget is clamped to [1, probeCount]; a
   * non-integer or non-finite budget throws.
   */
  nextBatch(budget: number): number[] {
    if (!Number.isInteger(budget) || budget < 1)
      throw new Error(
        `OctahedralUpdatePlanner: budget must be a positive integer, got ${budget}`,
      );
    const n = Math.min(budget, this.probeCount);
    const batch: number[] = [];
    for (let i = 0; i < n; i++) batch.push((this.cursor + i) % this.probeCount);
    this.cursor = (this.cursor + n) % this.probeCount;
    return batch;
  }
}

/** Bytes a cache of `probeCount` probes occupies. */
export function octaCacheBytes(probeCount: number): number {
  if (!Number.isInteger(probeCount) || probeCount < 0)
    throw new Error(
      `octaCacheBytes: probeCount must be a non-negative integer, got ${probeCount}`,
    );
  return (
    probeCount *
    OCTA_BINS *
    OCTA_FLOATS_PER_BIN *
    Float32Array.BYTES_PER_ELEMENT
  );
}

/** True when `probeCount` fits the ADR-009 cache budget. */
export function octaWithinBudget(probeCount: number): boolean {
  if (!Number.isInteger(probeCount) || probeCount < 0) return false;
  return (
    probeCount <= OCTA_MAX_PROBES &&
    octaCacheBytes(probeCount) <= OCTA_MAX_BYTES
  );
}

/**
 * Budget report for a probe count (#318 slice 4, acceptance:
 * "probe count/memory vs ADR budgets reported"). Combines the
 * cache bytes with the per-frame update envelope so a caller can
 * state probe count, memory, and rays/frame from one call instead
 * of re-deriving the constants. Throws on a non-integer or
 * negative probe count (same contract as `octaCacheBytes`).
 */
export interface OctahedralBudgetReport {
  probeCount: number;
  bytes: number;
  bytesPerProbe: number;
  withinBudget: boolean;
  maxProbes: number;
  maxBytes: number;
  /** Rays cast per frame at the minimum update budget. */
  raysPerFrameMin: number;
  /** Rays cast per frame at the maximum update budget. */
  raysPerFrameMax: number;
}

/** Budget report: probe count, cache bytes, budget, and rays-per-frame envelope for a probe count. */
export function octahedralBudgetReport(
  probeCount: number,
): OctahedralBudgetReport {
  const bytes = octaCacheBytes(probeCount);
  return {
    probeCount,
    bytes,
    bytesPerProbe:
      OCTA_BINS * OCTA_FLOATS_PER_BIN * Float32Array.BYTES_PER_ELEMENT,
    withinBudget: octaWithinBudget(probeCount),
    maxProbes: OCTA_MAX_PROBES,
    maxBytes: OCTA_MAX_BYTES,
    raysPerFrameMin: OCTA_UPDATE_MIN * OCTA_RAYS_PER_PROBE,
    raysPerFrameMax: OCTA_UPDATE_MAX * OCTA_RAYS_PER_PROBE,
  };
}

/**
 * Octahedral bin index for a direction. Accepts any non-zero, finite
 * vector (normalized internally). Throws on a zero or non-finite
 * vector (NaN/Infinity components would otherwise normalize to NaN
 * and silently quantize to a bogus bin).
 */
export function octahedralBin(dir: readonly [number, number, number]): number {
  const [x, y, z] = dir;
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len))
    throw new Error(`octahedralBin: non-finite direction`);
  if (!(len > 0)) throw new Error(`octahedralBin: zero direction`);
  const nx = x / len;
  const ny = y / len;
  const nz = z / len;
  let u: number;
  let v: number;
  if (nz >= 0) {
    const d = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    u = nx / d;
    v = ny / d;
  } else {
    // Fold the back hemisphere onto the front: project to p first
    // (L1 norm), then (1-|p.y|)*sign(p.x), (1-|p.x|)*sign(p.y).
    // On the equator |p.x|+|p.y| = 1, so this reduces to p and is
    // continuous with the front branch (the raw-component fold was
    // not: it jumps bins for off-axis directions).
    const d = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    const px = nx / d;
    const py = ny / d;
    u = (1 - Math.abs(py)) * (px < 0 ? -1 : 1);
    v = (1 - Math.abs(px)) * (py < 0 ? -1 : 1);
  }
  const gx = Math.min(
    OCTA_RES - 1,
    Math.max(0, Math.floor(((u + 1) / 2) * OCTA_RES)),
  );
  const gy = Math.min(
    OCTA_RES - 1,
    Math.max(0, Math.floor(((v + 1) / 2) * OCTA_RES)),
  );
  return gy * OCTA_RES + gx;
}

/**
 * Chebyshev visibility weight for a sample at distance `dist` from a
 * probe whose bin stored depth `mean`/`variance`. Mirrors
 * giVisibilityWeight (gi.ts): 1 inside the mean, else
 * (var / (var + diff^2))^2. Negative mean is the absent sentinel.
 * Guarded: non-finite mean/variance/dist returns 0 (no visibility)
 * rather than propagating NaN, and negative variance is clamped to
 * 0 so the weight never exceeds 1 (var/(var+diff^2) > 1 when var < 0).
 */
export function octaChebyshevWeight(
  mean: number,
  variance: number,
  dist: number,
): number {
  if (
    !Number.isFinite(mean) ||
    !Number.isFinite(variance) ||
    !Number.isFinite(dist)
  )
    return 0;
  if (mean < 0 || dist <= mean) return 1;
  const diff = dist - mean;
  const varClamped = Math.max(0, variance);
  const cheb = varClamped / (varClamped + diff * diff);
  return cheb * cheb;
}

/**
 * Per-probe octahedral radiance cache. Flat Float32Array:
 * probe * (OCTA_BINS * 5) + bin * 5 + {0,1,2: RGB, 3: mean, 4: variance}.
 * Unwritten bins read as black radiance with absent visibility.
 */
export class OctahedralCache {
  readonly probeCount: number;
  readonly data: Float32Array;

  constructor(probeCount: number) {
    if (!Number.isInteger(probeCount) || probeCount < 1)
      throw new Error(
        `OctahedralCache: probeCount must be a positive integer, got ${probeCount}`,
      );
    if (!octaWithinBudget(probeCount))
      throw new Error(
        `OctahedralCache: ${probeCount} probes exceeds budget (<=${OCTA_MAX_PROBES} probes, <=${OCTA_MAX_BYTES} bytes)`,
      );
    this.probeCount = probeCount;
    this.data = new Float32Array(probeCount * OCTA_BINS * OCTA_FLOATS_PER_BIN);
    // Absent-visibility sentinel: mean = -1 everywhere by default.
    for (let i = 3; i < this.data.length; i += OCTA_FLOATS_PER_BIN)
      this.data[i] = -1;
  }

  private offset(probe: number, bin: number): number {
    if (!Number.isInteger(probe) || probe < 0 || probe >= this.probeCount)
      throw new Error(
        `OctahedralCache: probe ${probe} out of range [0, ${this.probeCount})`,
      );
    return (probe * OCTA_BINS + bin) * OCTA_FLOATS_PER_BIN;
  }

  /** Store RGB radiance + depth moments for `dir` at `probe`. Throws
   * on non-finite radiance/mean/variance or negative variance
   * (a NaN/negative moment would silently poison every later sample). */
  store(
    probe: number,
    dir: readonly [number, number, number],
    radiance: readonly [number, number, number],
    mean: number,
    variance: number,
  ): void {
    if (
      !Number.isFinite(radiance[0]) ||
      !Number.isFinite(radiance[1]) ||
      !Number.isFinite(radiance[2]) ||
      !Number.isFinite(mean) ||
      !Number.isFinite(variance)
    )
      throw new Error(
        `OctahedralCache: store got a non-finite radiance/mean/variance`,
      );
    if (variance < 0)
      throw new Error(
        `OctahedralCache: store variance must be >= 0, got ${variance}`,
      );
    const o = this.offset(probe, octahedralBin(dir));
    this.data[o] = radiance[0];
    this.data[o + 1] = radiance[1];
    this.data[o + 2] = radiance[2];
    this.data[o + 3] = mean;
    this.data[o + 4] = variance;
  }

  /**
   * Sample radiance for `dir` at `probe`, attenuated by the
   * Chebyshev weight at distance `dist` (distance from probe to
   * the shading point). Returns black for unwritten bins. Throws
   * on non-finite or negative `dist`.
   */
  sample(
    probe: number,
    dir: readonly [number, number, number],
    dist: number,
  ): [number, number, number] {
    if (!Number.isFinite(dist) || dist < 0)
      throw new Error(
        `OctahedralCache: sample dist must be a finite non-negative number, got ${dist}`,
      );
    const o = this.offset(probe, octahedralBin(dir));
    const w = octaChebyshevWeight(
      this.data[o + 3] ?? -1,
      this.data[o + 4] ?? 0,
      dist,
    );
    return [
      (this.data[o] ?? 0) * w,
      (this.data[o + 1] ?? 0) * w,
      (this.data[o + 2] ?? 0) * w,
    ];
  }
}

/**
 * Hit shading for octahedral re-trace (#362 first vertical slice,
 * #318 hit-shading acceptance): on a hit, stored radiance is
 * `albedo * incoming + emissive` at the hit point; on a miss the
 * caller radiance (sky/emissive) is stored unchanged. Without
 * `hitShading` the trace is byte-identical to the pre-#362 path.
 */
export interface OctaHitShading {
  albedo: readonly [number, number, number];
  emissive?: readonly [number, number, number];
}
/** Callback returning hit shading (albedo + optional emissive) for a traced hit. */
export type OctaHitShadingFn = (
  hitPoint: Vec3,
  dir: Vec3,
  distance: number,
) => OctaHitShading;

function applyOctaHitShading(
  incoming: readonly [number, number, number],
  hit: OctaHitShading,
): [number, number, number] {
  const emis: readonly [number, number, number] = hit.emissive ?? [0, 0, 0];
  if (
    ![
      hit.albedo[0],
      hit.albedo[1],
      hit.albedo[2],
      emis[0],
      emis[1],
      emis[2],
    ].every(Number.isFinite)
  ) {
    throw new Error(
      "retraceOctahedralProbe: hitShading returned non-finite albedo/emissive",
    );
  }
  return [
    hit.albedo[0] * incoming[0] + emis[0],
    hit.albedo[1] * incoming[1] + emis[1],
    hit.albedo[2] * incoming[2] + emis[2],
  ];
}

/**
 * Re-trace one probe (#318 slice 3): cast `rays` deterministic
 * Fibonacci directions from `origin` against the baked SDF
 * (`sphereTrace`), aggregating per octahedral bin the mean
 * radiance and depth mean/variance, then storing each touched bin
 * once. A miss records `maxDist` (far moment, environment
 * radiance) so sky/emissive changes re-light without a
 * `refreshCapture`. Probes not re-traced keep their previous
 * moments (hysteresis). Returns the ray count actually cast.
 */
export function retraceOctahedralProbe(
  cache: OctahedralCache,
  probe: number,
  origin: Vec3,
  field: SDFField,
  radiance: (dir: Vec3) => readonly [number, number, number],
  options: { maxDist: number; rays?: number; hitShading?: OctaHitShadingFn } = {
    maxDist: 32,
  },
): number {
  const rays = options.rays ?? OCTA_RAYS_PER_PROBE;
  if (!Number.isInteger(rays) || rays < 2)
    throw new Error(
      `retraceOctahedralProbe: rays must be an integer >= 2, got ${rays}`,
    );
  if (!Number.isFinite(options.maxDist) || !(options.maxDist > 0))
    throw new Error(
      `retraceOctahedralProbe: maxDist must be finite and positive, got ${options.maxDist}`,
    );
  if (!origin.every((v) => Number.isFinite(v)))
    throw new Error(
      `retraceOctahedralProbe: origin must be finite, got [${origin}]`,
    );

  interface Acc {
    dir: Vec3;
    count: number;
    sumDist: number;
    sumDistSq: number;
    sumRad: [number, number, number];
  }
  const bins = new Map<number, Acc>();
  for (const dir of fibonacciDirections(rays)) {
    const hit = sphereTrace(field, origin, dir, options.maxDist);
    const dist = hit.distance >= 0 ? hit.distance : options.maxDist;
    let rad = radiance(dir);
    if (hit.distance >= 0 && options.hitShading) {
      const hp: Vec3 = [
        origin[0] + dir[0] * hit.distance,
        origin[1] + dir[1] * hit.distance,
        origin[2] + dir[2] * hit.distance,
      ];
      rad = applyOctaHitShading(
        rad as readonly [number, number, number],
        options.hitShading(hp, dir, hit.distance),
      );
    }
    const bin = octahedralBin(dir);
    let acc = bins.get(bin);
    if (!acc) {
      acc = { dir, count: 0, sumDist: 0, sumDistSq: 0, sumRad: [0, 0, 0] };
      bins.set(bin, acc);
    }
    acc.count += 1;
    acc.sumDist += dist;
    acc.sumDistSq += dist * dist;
    acc.sumRad[0] += rad[0] ?? 0;
    acc.sumRad[1] += rad[1] ?? 0;
    acc.sumRad[2] += rad[2] ?? 0;
  }
  for (const acc of bins.values()) {
    const mean = acc.sumDist / acc.count;
    const variance = Math.max(0, acc.sumDistSq / acc.count - mean * mean);
    cache.store(
      probe,
      acc.dir,
      [
        acc.sumRad[0] / acc.count,
        acc.sumRad[1] / acc.count,
        acc.sumRad[2] / acc.count,
      ],
      mean,
      variance,
    );
  }
  return rays;
}

/**
 * One budgeted frame of probe updates (#318 slice 3): take the
 * planner's next batch (<= `budget`, <= `OCTA_UPDATE_MAX`) and
 * re-trace each probe from `positions`. Returns the batch and the
 * total rays cast; probes outside the batch are left untouched.
 */
export function updateOctahedralBatch(
  cache: OctahedralCache,
  planner: OctahedralUpdatePlanner,
  positions: readonly Vec3[],
  field: SDFField,
  radiance: (dir: Vec3) => readonly [number, number, number],
  options: {
    budget: number;
    maxDist: number;
    rays?: number;
    hitShading?: OctaHitShadingFn;
  },
): { probes: number[]; raysTraced: number } {
  if (!Number.isInteger(options.budget) || options.budget < 1)
    throw new Error(
      `updateOctahedralBatch: budget must be a positive integer, got ${options.budget}`,
    );
  if (options.budget > OCTA_UPDATE_MAX)
    throw new Error(
      `updateOctahedralBatch: budget ${options.budget} exceeds per-frame max ${OCTA_UPDATE_MAX}`,
    );
  if (positions.length !== cache.probeCount)
    throw new Error(
      `updateOctahedralBatch: positions length ${positions.length} != probeCount ${cache.probeCount}`,
    );
  const batch = planner.nextBatch(options.budget);
  let raysTraced = 0;
  for (const probe of batch) {
    const origin = positions[probe];
    if (!origin)
      throw new Error(
        `updateOctahedralBatch: missing position for probe ${probe}`,
      );
    raysTraced += retraceOctahedralProbe(
      cache,
      probe,
      origin,
      field,
      radiance,
      {
        maxDist: options.maxDist,
        ...(options.rays === undefined ? {} : { rays: options.rays }),
        ...(options.hitShading === undefined
          ? {}
          : { hitShading: options.hitShading }),
      },
    );
  }
  return { probes: batch, raysTraced };
}

/** Probes per compute workgroup (#318 slice 5, GPU probe update).
 * Mirrors the WebGPU compute workgroup size used by the cluster
 * assignment pass (`@workgroup_size(64)` in clusters.ts). */
export const OCTA_WORKGROUP_PROBES = 64;

/**
 * GPU compute dispatch plan for one budgeted frame (#318 slice 5).
 * The planner picks *which* probes (round-robin, hysteresis);
 * this decides *how* they dispatch: one invocation per probe,
 * `OCTA_WORKGROUP_PROBES` probes per workgroup, each invocation
 * reducing `raysPerProbe` ray results into the probe's 16
 * octahedral bins. Pure: it does not advance a planner or touch
 * a cache, so the CPU `updateOctahedralBatch` remains the
 * reference the GPU result is checked against.
 */
export interface OctahedralComputeDispatch {
  /** Probe indices to update this frame, in batch order. */
  batch: number[];
  /** Workgroups to dispatch: ceil(batch.length / probesPerWorkgroup). */
  workgroupCount: number;
  /** Probes handled per workgroup. */
  probesPerWorkgroup: number;
  /** Ray results reduced per probe. */
  raysPerProbe: number;
  /** Total ray results the frame must supply: batch.length * raysPerProbe. */
  totalRays: number;
}

/** Plan a GPU compute dispatch for a probe batch: workgroups of 64 probes, 128 rays/probe. */
export function octahedralComputeDispatch(
  batch: readonly number[],
  options: { rays?: number } = {},
): OctahedralComputeDispatch {
  const rays = options.rays ?? OCTA_RAYS_PER_PROBE;
  if (!Number.isInteger(rays) || rays < 2)
    throw new Error(
      `octahedralComputeDispatch: rays must be an integer >= 2, got ${rays}`,
    );
  if (!Array.isArray(batch) || batch.length < 1)
    throw new Error(`octahedralComputeDispatch: batch must be non-empty`);
  if (batch.length > OCTA_UPDATE_MAX)
    throw new Error(
      `octahedralComputeDispatch: batch ${batch.length} exceeds per-frame max ${OCTA_UPDATE_MAX}`,
    );
  const seen = new Set<number>();
  for (const probe of batch) {
    if (!Number.isInteger(probe) || probe < 0)
      throw new Error(
        `octahedralComputeDispatch: probe must be a non-negative integer, got ${probe}`,
      );
    if (seen.has(probe))
      throw new Error(`octahedralComputeDispatch: duplicate probe ${probe}`);
    seen.add(probe);
  }
  return {
    batch: [...batch],
    workgroupCount: Math.ceil(batch.length / OCTA_WORKGROUP_PROBES),
    probesPerWorkgroup: OCTA_WORKGROUP_PROBES,
    raysPerProbe: rays,
    totalRays: batch.length * rays,
  };
}

/**
 * WebGPU compute aggregation module (#318 slice 5): one
 * invocation per probe reduces its `raysPerProbe` ray results
 * (direction, hit distance, radiance — cast against the baked
 * SDF by the caller, miss recorded at `maxDist`) into the
 * probe's RES x RES octahedral bins, writing RGB radiance +
 * depth mean/variance per touched bin into the flat cache
 * (`probe * (BINS * 5) + bin * 5 + {0,1,2: RGB, 3: mean,
 * 4: variance}` — the same layout as `OctahedralCache`).
 * Binning and moment math mirror `retraceOctahedralProbe` /
 * `octahedralBin` on the CPU, which is the reference this
 * pass is checked against; no GPU SDF texture exists yet, so
 * ray casting stays on the caller side of this slice.
 * Batch contract: the caller uploads the dispatch `batch`
 * (probe ids, cursor-contiguous, possibly wrapped) as the
 * `@binding(3)` array; `gid.x` indexes the batch, the probe
 * id is `batch[gid.x]`, and the rays buffer is batch-position
 * indexed (`gid.x * raysPerProbe + r`) — never probe-id
 * indexed, so a batch starting at cursor≠0 or wrapping
 * touches exactly the planned probes.
 */
export const OCTA_RAY_RESULT_FLOATS = 8;

/**
 * Build the packed `rays` buffer the slice-5 WGSL consumes (#318
 * slice 6, GPU probe update). For each probe in `batch` (batch
 * order — the `@binding(3)` order, so cursor≠0 / wrapping batches
 * land on the planned probes), cast `rays` deterministic Fibonacci
 * directions from `positions[probe]` against the baked SDF and
 * pack one `RayResult` per ray: unit direction, hit distance
 * (`-1` on miss — the WGSL `select(maxDist, res.dist,
 * res.dist >= 0)` turns a miss into the far moment), radiance
 * from the caller's sky/emissive callback, pad 0. This is the
 * caller side slice 5 left open: ray casting stays here because
 * no GPU SDF texture exists yet. `positions` is indexed by probe
 * id, never by batch position.
 */
export function buildOctahedralRayResults(
  batch: readonly number[],
  positions: readonly Vec3[],
  field: SDFField,
  radiance: (dir: Vec3) => readonly [number, number, number],
  options: { maxDist: number; rays?: number; hitShading?: OctaHitShadingFn } = {
    maxDist: 32,
  },
): Float32Array {
  const rays = options.rays ?? OCTA_RAYS_PER_PROBE;
  if (!Number.isInteger(rays) || rays < 2)
    throw new Error(
      `buildOctahedralRayResults: rays must be an integer >= 2, got ${rays}`,
    );
  if (!Number.isFinite(options.maxDist) || !(options.maxDist > 0))
    throw new Error(
      `buildOctahedralRayResults: maxDist must be finite and positive, got ${options.maxDist}`,
    );
  if (!Array.isArray(batch) || batch.length < 1)
    throw new Error(`buildOctahedralRayResults: batch must be non-empty`);
  if (batch.length > OCTA_UPDATE_MAX)
    throw new Error(
      `buildOctahedralRayResults: batch ${batch.length} exceeds per-frame max ${OCTA_UPDATE_MAX}`,
    );
  const seen = new Set<number>();
  for (const probe of batch) {
    if (!Number.isInteger(probe) || probe < 0)
      throw new Error(
        `buildOctahedralRayResults: probe must be a non-negative integer, got ${probe}`,
      );
    if (seen.has(probe))
      throw new Error(`buildOctahedralRayResults: duplicate probe ${probe}`);
    seen.add(probe);
  }
  const out = new Float32Array(batch.length * rays * OCTA_RAY_RESULT_FLOATS);
  let cursor = 0;
  for (const probe of batch) {
    const origin = positions[probe];
    if (!origin || !origin.every((v) => Number.isFinite(v)))
      throw new Error(
        `buildOctahedralRayResults: missing finite position for probe ${probe}`,
      );
    for (const dir of fibonacciDirections(rays)) {
      const hit = sphereTrace(field, origin, dir, options.maxDist);
      let rad = radiance(dir);
      if (hit.distance >= 0 && options.hitShading) {
        const hp: Vec3 = [
          origin[0] + dir[0] * hit.distance,
          origin[1] + dir[1] * hit.distance,
          origin[2] + dir[2] * hit.distance,
        ];
        rad = applyOctaHitShading(
          rad as readonly [number, number, number],
          options.hitShading(hp, dir, hit.distance),
        );
      }
      if (
        !Number.isFinite(rad[0]) ||
        !Number.isFinite(rad[1]) ||
        !Number.isFinite(rad[2])
      )
        throw new Error(
          `buildOctahedralRayResults: non-finite radiance for probe ${probe}`,
        );
      out[cursor] = dir[0];
      out[cursor + 1] = dir[1];
      out[cursor + 2] = dir[2];
      out[cursor + 3] = hit.distance;
      out[cursor + 4] = rad[0];
      out[cursor + 5] = rad[1];
      out[cursor + 6] = rad[2];
      out[cursor + 7] = 0;
      cursor += OCTA_RAY_RESULT_FLOATS;
    }
  }
  return out;
}

/**
 * CPU mirror of the slice-5 WGSL reduction (#318 slice 6): consume
 * a packed buffer from `buildOctahedralRayResults` and store each
 * touched bin's RGB radiance + depth mean/variance into `cache`,
 * exactly as `octahedralProbeUpdateMain` does — batch-position
 * indexed rays, miss → `maxDist`, per-bin mean / max(0, E[d²] −
 * mean²). Probes outside `batch` are untouched (hysteresis). The
 * CPU `retraceOctahedralProbe` remains the reference; this proves
 * the packed-buffer path (the GPU input) reduces identically.
 * Returns the number of ray results reduced.
 */
export function reduceOctahedralRayResults(
  cache: OctahedralCache,
  batch: readonly number[],
  packed: Float32Array,
  options: { maxDist: number; rays?: number } = { maxDist: 32 },
): number {
  const rays = options.rays ?? OCTA_RAYS_PER_PROBE;
  if (!Number.isInteger(rays) || rays < 2)
    throw new Error(
      `reduceOctahedralRayResults: rays must be an integer >= 2, got ${rays}`,
    );
  if (!Number.isFinite(options.maxDist) || !(options.maxDist > 0))
    throw new Error(
      `reduceOctahedralRayResults: maxDist must be finite and positive, got ${options.maxDist}`,
    );
  if (!Array.isArray(batch) || batch.length < 1)
    throw new Error(`reduceOctahedralRayResults: batch must be non-empty`);
  const expected = batch.length * rays * OCTA_RAY_RESULT_FLOATS;
  if (packed.length !== expected)
    throw new Error(
      `reduceOctahedralRayResults: packed length ${packed.length} != batch*rays*${OCTA_RAY_RESULT_FLOATS} (${expected})`,
    );
  const seen = new Set<number>();
  for (const probe of batch) {
    if (!Number.isInteger(probe) || probe < 0)
      throw new Error(
        `reduceOctahedralRayResults: probe must be a non-negative integer, got ${probe}`,
      );
    if (seen.has(probe))
      throw new Error(`reduceOctahedralRayResults: duplicate probe ${probe}`);
    seen.add(probe);
  }
  interface Acc {
    dir: Vec3;
    count: number;
    sumDist: number;
    sumDistSq: number;
    sumRad: [number, number, number];
  }
  let offset = 0;
  for (const probe of batch) {
    const bins = new Map<number, Acc>();
    for (let r = 0; r < rays; r++) {
      const dir: Vec3 = [
        packed[offset] ?? 0,
        packed[offset + 1] ?? 0,
        packed[offset + 2] ?? 0,
      ];
      const dist =
        (packed[offset + 3] ?? -1) >= 0
          ? (packed[offset + 3] ?? 0)
          : options.maxDist;
      const bin = octahedralBin(dir);
      let acc = bins.get(bin);
      if (!acc) {
        acc = { dir, count: 0, sumDist: 0, sumDistSq: 0, sumRad: [0, 0, 0] };
        bins.set(bin, acc);
      }
      acc.count += 1;
      acc.sumDist += dist;
      acc.sumDistSq += dist * dist;
      acc.sumRad[0] += packed[offset + 4] ?? 0;
      acc.sumRad[1] += packed[offset + 5] ?? 0;
      acc.sumRad[2] += packed[offset + 6] ?? 0;
      offset += OCTA_RAY_RESULT_FLOATS;
    }
    for (const acc of bins.values()) {
      const mean = acc.sumDist / acc.count;
      const variance = Math.max(0, acc.sumDistSq / acc.count - mean * mean);
      cache.store(
        probe,
        acc.dir,
        [
          acc.sumRad[0] / acc.count,
          acc.sumRad[1] / acc.count,
          acc.sumRad[2] / acc.count,
        ],
        mean,
        variance,
      );
    }
  }
  return batch.length * rays;
}

/**
 * Return the slice-5 WGSL compute pass that reduces per-probe ray
 * results (direction, hit distance, radiance) to per-bin RGB + depth
 * mean/variance in the octahedral cache.
 */
export function octahedralProbeUpdateWgsl(): string {
  return `// Octahedral probe update (#318 slice 5) — WebGPU compute pass.
// One invocation per probe, workgroup 64 probes. Ray results
// (direction, hit distance, radiance) are supplied per probe;
// the pass reduces them to per-bin RGB + depth mean/variance.
struct Params {
  raysPerProbe: u32,
  maxDist: f32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> rays: array<RayResult>;
@group(0) @binding(2) var<storage, read_write> cache: array<f32>;
@group(0) @binding(3) var<storage, read> batch: array<u32>;
struct RayResult {
  dir: vec3<f32>,
  dist: f32,
  radiance: vec3<f32>,
  pad: f32,
};
const RES: u32 = ${OCTA_RES}u;
const BINS: u32 = ${OCTA_BINS}u;
// Same L1 projection + back-hemisphere fold as octahedralBin().
fn octahedralBin(dir: vec3<f32>) -> u32 {
  let len = length(dir);
  if (len <= 0.0) { return 0u; }
  let n = dir / len;
  let d = abs(n.x) + abs(n.y) + abs(n.z);
  var u: f32;
  var v: f32;
  if (n.z >= 0.0) {
    u = n.x / d;
    v = n.y / d;
  } else {
    let px = n.x / d;
    let py = n.y / d;
    // CPU parity: px < 0 ? -1 : 1 — sign() returns 0 at zero,
    // which would zero the axis fold (octahedralBin, octa.ts:203).
    u = (1.0 - abs(py)) * (px < 0.0 ? -1.0 : 1.0);
    v = (1.0 - abs(px)) * (py < 0.0 ? -1.0 : 1.0);
  }
  let gx = clamp(u32(floor((u + 1.0) * 0.5 * f32(RES))), 0u, RES - 1u);
  let gy = clamp(u32(floor((v + 1.0) * 0.5 * f32(RES))), 0u, RES - 1u);
  return gy * RES + gx;
}
@compute @workgroup_size(${OCTA_WORKGROUP_PROBES})
fn octahedralProbeUpdateMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  // gid.x is the batch position; the probe id comes from the
  // batch binding, so cursor≠0 / wrapping batches touch the
  // planned probes only. Rays are batch-position indexed.
  if (gid.x >= arrayLength(&batch)) { return; }
  let probe = batch[gid.x];
  var counts: array<u32, ${OCTA_BINS}>;
  var sumDist: array<f32, ${OCTA_BINS}>;
  var sumDistSq: array<f32, ${OCTA_BINS}>;
  var sumRad: array<vec3<f32>, ${OCTA_BINS}>;
  for (var b: u32 = 0u; b < ${OCTA_BINS}u; b++) {
    counts[b] = 0u;
    sumDist[b] = 0.0;
    sumDistSq[b] = 0.0;
    sumRad[b] = vec3<f32>(0.0);
  }
  for (var r: u32 = 0u; r < params.raysPerProbe; r++) {
    let idx = gid.x * params.raysPerProbe + r;
    if (idx >= arrayLength(&rays)) { return; }
    let res = rays[idx];
    let dist = select(params.maxDist, res.dist, res.dist >= 0.0);
    let bin = octahedralBin(res.dir);
    counts[bin] += 1u;
    sumDist[bin] += dist;
    sumDistSq[bin] += dist * dist;
    sumRad[bin] += res.radiance;
  }
  let base = probe * (BINS * 5u);
  for (var b: u32 = 0u; b < BINS; b++) {
    if (counts[b] == 0u) { continue; }
    let n = f32(counts[b]);
    let mean = sumDist[b] / n;
    let variance = max(0.0, sumDistSq[b] / n - mean * mean);
    cache[base + b * 5u + 0u] = sumRad[b].x / n;
    cache[base + b * 5u + 1u] = sumRad[b].y / n;
    cache[base + b * 5u + 2u] = sumRad[b].z / n;
    cache[base + b * 5u + 3u] = mean;
    cache[base + b * 5u + 4u] = variance;
  }
}`;
}
