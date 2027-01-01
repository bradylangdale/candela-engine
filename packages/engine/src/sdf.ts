/**
 * Mesh SDF bake + query API (#316, ADR-009 §3.2): the software ray
 * accelerator for probe re-trace, soft shadows and AO.
 *
 * WebGPU has no hardware RT and no mesh shaders, so Lumen traces
 * against signed distance fields (iq / Shadertoy lineage) instead.
 * This slice is the bake + query core plus the global clipmap
 * (slice 2, below). #415 wires the baked field into submission:
 * both lanes upload it as an r16float 3D texture and sphere-trace
 * an iq soft shadow in the fragment shader (see SubmissionSDF).
 *
 * Bake: voxelize a set of axis-aligned box instances (the engine's
 * capture geometry — see gi.ts) on a uniform grid of voxel centres,
 * storing the exact analytic box SDF (min over instances) as float32.
 * Pure function of inputs: no RNG, no time, no allocation order
 * dependence — the same inputs bake byte-identical data.
 *
 * Query: trilinear sampling of the baked grid, conservative
 * sphere-tracing, an iq-style soft-shadow cone, and an AO cone factor
 * from Fibonacci directions. Sampling outside the baked AABB clamps
 * to the edge voxel — stated, never silently extrapolated.
 *
 * Budget: ADR-009 caps the SDF atlas at 16 MiB. A 32³ float32 grid
 * is 128 KiB; the report makes the headroom explicit and throws
 * loudly rather than silently overrunning.
 */

import type { Vec3 } from "./math";
import { fibonacciDirections } from "./probes";

/** Default bake resolution per axis (#316 acceptance: 32³ start). */
export const SDF_DEFAULT_RESOLUTION = 32;
/** ADR-009 SDF atlas budget in bytes (<=16 MiB). */
export const SDF_BUDGET_BYTES = 16 * 1024 * 1024;
/** Bytes per voxel in the baked grid (float32). */
export const SDF_VOXEL_BYTES = 4;

/** Axis-aligned box in local space, described by centre + half extents. */
export interface SDFBox {
  center: Vec3;
  halfExtents: Vec3;
}

/**
 * One baked instance: a box in local space, placed by `offset`
 * (translation only in this slice — rotation/scale bake is a later
 * slice). The instance table is stored on the field for the clipmap
 * composer and for re-bakes.
 */
export interface SDFInstance {
  /** Stable name, unique within a bake. */
  name: string;
  box: SDFBox;
  /** Translation from local to world space. */
  offset: Vec3;
}

/** Axis-aligned bounds the bake grid covers. */
export interface SDFBounds {
  min: Vec3;
  max: Vec3;
}

/** A baked signed distance field. */
export interface SDFField {
  /** Grid resolution per axis (uniform cube in this slice). */
  resolution: number;
  /** World position of grid corner (0,0,0) voxel centre minus half a voxel. */
  origin: Vec3;
  /** Voxel edge length in world units (uniform cube). */
  voxelSize: number;
  /** Baked distances, x-fastest, voxel centres. */
  data: Float32Array;
  /** Instance table the field was baked from. */
  instances: readonly SDFInstance[];
  /** Bounds the grid covers. */
  bounds: SDFBounds;
  /** Bake time in milliseconds, measured with performance.now(). */
  bakeMs: number;
}

/** Analytic signed distance to an axis-aligned box. */
export function boxSDF(point: Vec3, box: SDFBox): number {
  const qx = Math.abs(point[0] - box.center[0]) - box.halfExtents[0];
  const qy = Math.abs(point[1] - box.center[1]) - box.halfExtents[1];
  const qz = Math.abs(point[2] - box.center[2]) - box.halfExtents[2];
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  const oz = Math.max(qz, 0);
  const outside = Math.hypot(ox, oy, oz);
  const inside = Math.min(Math.max(qx, Math.max(qy, qz)), 0);
  return outside + inside;
}

/**
 * Bake a signed distance field over `bounds` from `instances`.
 * Voxel centres at origin + (i + 0.5) * voxelSize; each voxel stores
 * the minimum analytic box SDF over all instances. Deterministic.
 */
export function bakeSDF(
  instances: readonly SDFInstance[],
  bounds: SDFBounds,
  resolution: number = SDF_DEFAULT_RESOLUTION,
): SDFField {
  if (instances.length === 0) {
    throw new Error("SDF bake requires at least one instance");
  }
  if (!Number.isInteger(resolution) || resolution < 2) {
    throw new Error(
      `SDF resolution must be an integer >= 2, got ${resolution}`,
    );
  }
  for (let i = 0; i < 3; i++) {
    const lo = bounds.min[i];
    const hi = bounds.max[i];
    if (
      lo === undefined ||
      hi === undefined ||
      !Number.isFinite(lo) ||
      !Number.isFinite(hi) ||
      !(hi > lo)
    ) {
      throw new Error(
        `SDF bounds must be finite and increase on every axis (axis ${i}: min ${lo} max ${hi})`,
      );
    }
  }
  for (const inst of instances) {
    for (let i = 0; i < 3; i++) {
      const h = inst.box.halfExtents[i];
      const c = inst.box.center[i];
      const o = inst.offset[i];
      if (h === undefined || !Number.isFinite(h) || !(h > 0)) {
        throw new Error(
          `SDF instance ${inst.name} half-extents must be finite and positive (axis ${i}: ${h})`,
        );
      }
      if (c === undefined || !Number.isFinite(c)) {
        throw new Error(
          `SDF instance ${inst.name} center must be finite (axis ${i}: ${c})`,
        );
      }
      if (o === undefined || !Number.isFinite(o)) {
        throw new Error(
          `SDF instance ${inst.name} offset must be finite (axis ${i}: ${o})`,
        );
      }
    }
  }
  const extent = Math.max(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  );
  const voxelSize = extent / resolution;
  const data = new Float32Array(resolution ** 3);
  const t0 = performance.now();
  for (let z = 0; z < resolution; z++) {
    for (let y = 0; y < resolution; y++) {
      for (let x = 0; x < resolution; x++) {
        const p: Vec3 = [
          bounds.min[0] + (x + 0.5) * voxelSize,
          bounds.min[1] + (y + 0.5) * voxelSize,
          bounds.min[2] + (z + 0.5) * voxelSize,
        ];
        let d = Number.POSITIVE_INFINITY;
        for (const inst of instances) {
          const local: Vec3 = [
            p[0] - inst.offset[0],
            p[1] - inst.offset[1],
            p[2] - inst.offset[2],
          ];
          const di = boxSDF(local, inst.box);
          if (di < d) d = di;
        }
        data[(z * resolution + y) * resolution + x] = d;
      }
    }
  }
  return {
    resolution,
    origin: bounds.min,
    voxelSize,
    data,
    instances,
    bounds,
    bakeMs: performance.now() - t0,
  };
}

/** Size report for a baked field against the ADR budget. */
export interface SDFBudgetReport {
  bytes: number;
  budgetBytes: number;
  withinBudget: boolean;
  resolution: number;
  voxels: number;
  voxelBytes: number;
}

/** Report a baked SDF field's atlas size against the ADR budget. */
export function sdfBudgetReport(field: SDFField): SDFBudgetReport {
  const bytes = field.data.byteLength;
  return {
    bytes,
    budgetBytes: SDF_BUDGET_BYTES,
    withinBudget: bytes <= SDF_BUDGET_BYTES,
    resolution: field.resolution,
    voxels: field.resolution ** 3,
    voxelBytes: SDF_VOXEL_BYTES,
  };
}

/** Throw loudly if the field exceeds the ADR SDF budget. */
export function assertSDFBudget(field: SDFField): SDFBudgetReport {
  const report = sdfBudgetReport(field);
  if (!report.withinBudget) {
    throw new Error(
      `SDF atlas ${report.bytes} bytes exceeds budget ${report.budgetBytes} bytes`,
    );
  }
  return report;
}

function gridIndex(field: SDFField, x: number, y: number, z: number): number {
  return (z * field.resolution + y) * field.resolution + x;
}

function sampleGrid(
  field: SDFField,
  gx: number,
  gy: number,
  gz: number,
): number {
  const res = field.resolution;
  const cx = Math.min(Math.max(gx, 0), res - 1);
  const cy = Math.min(Math.max(gy, 0), res - 1);
  const cz = Math.min(Math.max(gz, 0), res - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const z0 = Math.floor(cz);
  const fx = cx - x0;
  const fy = cy - y0;
  const fz = cz - z0;
  const x1 = Math.min(x0 + 1, res - 1);
  const y1 = Math.min(y0 + 1, res - 1);
  const z1 = Math.min(z0 + 1, res - 1);
  const c000 = field.data[gridIndex(field, x0, y0, z0)] ?? 0;
  const c100 = field.data[gridIndex(field, x1, y0, z0)] ?? 0;
  const c010 = field.data[gridIndex(field, x0, y1, z0)] ?? 0;
  const c110 = field.data[gridIndex(field, x1, y1, z0)] ?? 0;
  const c001 = field.data[gridIndex(field, x0, y0, z1)] ?? 0;
  const c101 = field.data[gridIndex(field, x1, y0, z1)] ?? 0;
  const c011 = field.data[gridIndex(field, x0, y1, z1)] ?? 0;
  const c111 = field.data[gridIndex(field, x1, y1, z1)] ?? 0;
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  return lerp(
    lerp(lerp(c000, c100, fx), lerp(c010, c110, fx), fy),
    lerp(lerp(c001, c101, fx), lerp(c011, c111, fx), fy),
    fz,
  );
}

/**
 * Trilinear signed distance at a world point. Points outside the
 * baked AABB clamp to the edge voxel (documented behaviour).
 */
export function sampleSDF(field: SDFField, point: Vec3): number {
  if (!point.every((v) => Number.isFinite(v))) {
    throw new Error(`sampleSDF point must be finite, got [${point}]`);
  }
  const gx = (point[0] - field.origin[0]) / field.voxelSize - 0.5;
  const gy = (point[1] - field.origin[1]) / field.voxelSize - 0.5;
  const gz = (point[2] - field.origin[2]) / field.voxelSize - 0.5;
  return sampleGrid(field, gx, gy, gz);
}

/** Alias used by callers that name the query by intent. */
export const sdfDistance = sampleSDF;

/**
 * Global SDF clipmap (#316 slice 2, ADR-009 §3.2): two cascades
 * composited from the same mesh instances. The near cascade covers a
 * small region around the focus at fine resolution; the far cascade
 * covers the whole scene coarsely. Sampling inside the near bounds
 * uses the near cascade, everything else the far cascade — the same
 * Lumen clipmap shape, without pretending one grid is both fine and
 * scene-wide. Dynamic objects enter as proxies re-baked into the
 * near cascade only (the far cascade is static-only by design).
 */
export interface SDFClipmap {
  /** Fine cascade around the focus. */
  near: SDFField;
  /** Coarse cascade covering the whole scene. */
  far: SDFField;
  /** Static instances both cascades were baked from. */
  staticInstances: readonly SDFInstance[];
  /** Dynamic proxy instances currently in the near cascade. */
  proxies: readonly SDFInstance[];
  /** Near-cascade bounds used for the last bake (focus region). */
  nearBounds: SDFBounds;
  /** Far-cascade bounds used for the last bake. */
  farBounds: SDFBounds;
  /** Near/far resolutions used for the last bake. */
  nearResolution: number;
  farResolution: number;
  /** Milliseconds spent re-baking the near cascade on the last update. */
  lastUpdateMs: number;
}

/** Combined atlas size report for a clipmap against the ADR budget. */
export interface SDFClipmapBudgetReport {
  bytes: number;
  budgetBytes: number;
  withinBudget: boolean;
  nearBytes: number;
  farBytes: number;
}

/** Sum both cascades and check the combined atlas against the budget. */
export function clipmapBudgetReport(map: SDFClipmap): SDFClipmapBudgetReport {
  const bytes = map.near.data.byteLength + map.far.data.byteLength;
  return {
    bytes,
    budgetBytes: SDF_BUDGET_BYTES,
    withinBudget: bytes <= SDF_BUDGET_BYTES,
    nearBytes: map.near.data.byteLength,
    farBytes: map.far.data.byteLength,
  };
}

/**
 * Build a two-cascade clipmap from static instances. Near bounds must
 * lie inside far bounds (a clipmap's fine region is a sub-region of
 * the coarse one); both cascades are baked deterministically.
 */
export function buildSDFClipmap(
  staticInstances: readonly SDFInstance[],
  nearBounds: SDFBounds,
  farBounds: SDFBounds,
  nearResolution: number = SDF_DEFAULT_RESOLUTION,
  farResolution: number = 16,
): SDFClipmap {
  if (staticInstances.length === 0) {
    throw new Error("SDF clipmap requires at least one static instance");
  }
  if (nearResolution < farResolution) {
    throw new Error(
      `SDF clipmap nearResolution (${nearResolution}) must be >= farResolution (${farResolution})`,
    );
  }
  for (let i = 0; i < 3; i++) {
    const nLo = nearBounds.min[i];
    const nHi = nearBounds.max[i];
    const fLo = farBounds.min[i];
    const fHi = farBounds.max[i];
    if (
      nLo === undefined ||
      nHi === undefined ||
      fLo === undefined ||
      fHi === undefined ||
      !(nLo >= fLo && nHi <= fHi)
    ) {
      throw new Error(
        `SDF clipmap near bounds must lie inside far bounds (axis ${i})`,
      );
    }
  }
  const far = bakeSDF(staticInstances, farBounds, farResolution);
  const near = bakeSDF(staticInstances, nearBounds, nearResolution);
  return {
    near,
    far,
    staticInstances,
    proxies: [],
    nearBounds,
    farBounds,
    nearResolution,
    farResolution,
    lastUpdateMs: 0,
  };
}

/**
 * Re-bake the near cascade from static instances plus `proxies`
 * (dynamic objects, translation-only as in the bake). The far
 * cascade is returned unchanged. Measures the update cost.
 */
export function updateClipmapProxies(
  map: SDFClipmap,
  proxies: readonly SDFInstance[],
): SDFClipmap {
  const t0 = performance.now();
  const near = bakeSDF(
    [...map.staticInstances, ...proxies],
    map.nearBounds,
    map.nearResolution,
  );
  return {
    ...map,
    near,
    proxies,
    lastUpdateMs: performance.now() - t0,
  };
}

/**
 * Signed distance via the clipmap: near cascade inside the near
 * bounds, far cascade elsewhere. Points outside the far bounds
 * clamp to the far edge voxel (documented, as in sampleSDF).
 */
export function sampleClipmap(map: SDFClipmap, point: Vec3): number {
  if (!point.every((v) => Number.isFinite(v))) {
    throw new Error(`sampleClipmap point must be finite, got [${point}]`);
  }
  const insideNear = point.every((v, i) => {
    const lo = map.nearBounds.min[i];
    const hi = map.nearBounds.max[i];
    return lo !== undefined && hi !== undefined && v >= lo && v <= hi;
  });
  return insideNear ? sampleSDF(map.near, point) : sampleSDF(map.far, point);
}

/** Alias used by callers that name the query by intent. */
export const clipmapDistance = sampleClipmap;

/** Sphere trace against the clipmap (near/far selection per step). */
export function sphereTraceClipmap(
  map: SDFClipmap,
  origin: Vec3,
  direction: Vec3,
  maxDist: number,
  maxSteps: number = 64,
): SphereTraceResult {
  const len = Math.hypot(direction[0], direction[1], direction[2]);
  if (!Number.isInteger(maxSteps) || maxSteps < 1)
    throw new Error(
      `sphereTraceClipmap maxSteps must be an integer >= 1, got ${maxSteps}`,
    );
  if (!Number.isFinite(maxDist) || !(maxDist > 0))
    throw new Error(
      `sphereTraceClipmap maxDist must be finite and positive, got ${maxDist}`,
    );
  if (!origin.every((v) => Number.isFinite(v)))
    throw new Error(
      `sphereTraceClipmap origin must be finite, got [${origin}]`,
    );
  if (!(len > 0) || !Number.isFinite(len))
    throw new Error(
      "sphereTraceClipmap direction must be a finite non-zero vector",
    );
  const dir: Vec3 = [
    direction[0] / len,
    direction[1] / len,
    direction[2] / len,
  ];
  let t = 0;
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    const p: Vec3 = [
      origin[0] + dir[0] * t,
      origin[1] + dir[1] * t,
      origin[2] + dir[2] * t,
    ];
    const d = sampleClipmap(map, p);
    if (d < 1e-4) return { distance: t, steps };
    t += d;
    if (t > maxDist) return { distance: -1, steps };
  }
  return { distance: -1, steps };
}

/** Result of a sphere trace: hit distance, or -1 on miss. */
export interface SphereTraceResult {
  /** Distance from origin to the surface, or -1 when no hit. */
  distance: number;
  /** Number of marching steps taken. */
  steps: number;
}

/**
 * Conservative sphere tracing: step by the sampled distance, never
 * overshooting the surface. Returns -1 if the ray exits `maxDist`
 * or exhausts `maxSteps` without reaching the surface.
 */
export function sphereTrace(
  field: SDFField,
  origin: Vec3,
  direction: Vec3,
  maxDist: number,
  maxSteps: number = 64,
): SphereTraceResult {
  const len = Math.hypot(direction[0], direction[1], direction[2]);
  if (!Number.isInteger(maxSteps) || maxSteps < 1)
    throw new Error(
      `sphereTrace maxSteps must be an integer >= 1, got ${maxSteps}`,
    );
  if (!Number.isFinite(maxDist) || !(maxDist > 0))
    throw new Error(
      `sphereTrace maxDist must be finite and positive, got ${maxDist}`,
    );
  if (!origin.every((v) => Number.isFinite(v)))
    throw new Error(`sphereTrace origin must be finite, got [${origin}]`);
  if (!(len > 0) || !Number.isFinite(len)) {
    throw new Error("sphereTrace direction must be a finite non-zero vector");
  }
  const dir: Vec3 = [
    direction[0] / len,
    direction[1] / len,
    direction[2] / len,
  ];
  let t = 0;
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    const p: Vec3 = [
      origin[0] + dir[0] * t,
      origin[1] + dir[1] * t,
      origin[2] + dir[2] * t,
    ];
    const d = sampleSDF(field, p);
    if (d < 1e-4) return { distance: t, steps };
    t += d;
    if (t > maxDist) return { distance: -1, steps };
  }
  return { distance: -1, steps };
}

/** Soft-shadow march shared by the field and clipmap backends. */
function softShadowCore(
  sample: (point: Vec3) => number,
  label: string,
  from: Vec3,
  to: Vec3,
  k: number,
  maxSteps: number,
): number {
  if (!Number.isFinite(k) || !(k > 0))
    throw new Error(`${label} k must be finite and positive, got ${k}`);
  if (!Number.isInteger(maxSteps) || maxSteps < 1)
    throw new Error(
      `${label} maxSteps must be an integer >= 1, got ${maxSteps}`,
    );
  if (!from.every((v) => Number.isFinite(v)))
    throw new Error(`${label} from must be finite, got [${from}]`);
  if (!to.every((v) => Number.isFinite(v)))
    throw new Error(`${label} to must be finite, got [${to}]`);
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 0)) return 1;
  const dir: Vec3 = [dx / len, dy / len, dz / len];
  let t = 1e-3 * len;
  let res = 1;
  for (let i = 0; i < maxSteps && t < len; i++) {
    const p: Vec3 = [
      from[0] + dir[0] * t,
      from[1] + dir[1] * t,
      from[2] + dir[2] * t,
    ];
    const d = sample(p);
    if (d < 1e-4) return 0;
    res = Math.min(res, (k * d) / t);
    t += Math.max(d, 1e-3 * len);
  }
  return Math.min(Math.max(res, 0), 1);
}

/**
 * Soft shadow factor along the segment from `from` to `to`
 * (iq / Shadertoy soft shadow): marches the segment, accumulating
 * the penumbra width `k` (smaller = harder shadow). Returns 0..1,
 * 1 = fully lit, 0 = fully shadowed. `to` should be a light position.
 */
export function softShadow(
  field: SDFField,
  from: Vec3,
  to: Vec3,
  k: number = 0.08,
  maxSteps: number = 64,
): number {
  return softShadowCore(
    (p) => sampleSDF(field, p),
    "softShadow",
    from,
    to,
    k,
    maxSteps,
  );
}

/** Soft shadow against the clipmap (near/far selection per step). */
export function softShadowClipmap(
  map: SDFClipmap,
  from: Vec3,
  to: Vec3,
  k: number = 0.08,
  maxSteps: number = 64,
): number {
  return softShadowCore(
    (p) => sampleClipmap(map, p),
    "softShadowClipmap",
    from,
    to,
    k,
    maxSteps,
  );
}

/** AO cone march shared by the field and clipmap backends. */
function aoConeCore(
  trace: (
    origin: Vec3,
    direction: Vec3,
    maxDist: number,
    maxSteps: number,
  ) => SphereTraceResult,
  label: string,
  point: Vec3,
  normal: Vec3,
  radius: number,
  samples: number,
): number {
  if (!Number.isFinite(radius) || !(radius > 0))
    throw new Error(
      `${label} radius must be finite and positive, got ${radius}`,
    );
  if (!Number.isInteger(samples) || samples < 2)
    throw new Error(`${label} samples must be an integer >= 2, got ${samples}`);
  if (!normal.every((v) => Number.isFinite(v)))
    throw new Error(`${label} normal must be finite, got [${normal}]`);
  const normalLen = Math.hypot(normal[0], normal[1], normal[2]);
  if (Math.abs(normalLen - 1) > 1e-6)
    throw new Error(
      `${label} normal must be a unit vector, got length ${normalLen}`,
    );
  let open = 0;
  for (const dir of fibonacciDirections(samples)) {
    // Bias the direction into the hemisphere around the normal:
    // reflect directions pointing away from the surface.
    const dot = dir[0] * normal[0] + dir[1] * normal[1] + dir[2] * normal[2];
    const d: Vec3 =
      dot >= 0
        ? dir
        : [
            dir[0] - 2 * dot * normal[0],
            dir[1] - 2 * dot * normal[1],
            dir[2] - 2 * dot * normal[2],
          ];
    const hit = trace(point, d, radius, 32);
    if (hit.distance < 0) open++;
  }
  return open / samples;
}

/**
 * Thin-geometry leak measurement (#316 final acceptance leg): for a
 * thin plate baked into `bounds` at each requested resolution, report
 * whether the bake *sees* the plate at all and whether a sphere trace
 * down onto it hits. A plate thinner than a voxel can fall between
 * voxel centres and vanish from the field entirely — the ray then
 * leaks straight through it, and a soft shadow / AO query sees no
 * geometry. The report states the threshold instead of hiding it:
 * detection flips when a voxel centre lands inside the plate
 * (|halfThickness| vs voxelSize / 2), not at a magic resolution.
 */
export interface ThinGeometryLeakRow {
  /** Grid resolution per axis baked for this row. */
  resolution: number;
  /** Voxel edge length in world units (max-axis extent / resolution). */
  voxelSize: number;
  /** Full plate thickness in world units (2 * halfThickness). */
  thickness: number;
  /** sampleSDF at the plate centre is negative (plate seen). */
  detected: boolean;
  /** Sampled distance at the plate centre. */
  centreSample: number;
  /** sphereTrace from `ray.origin` along `ray.direction`: hit distance, or -1 on leak. */
  traceDistance: number;
  /** Marching steps the trace took. */
  traceSteps: number;
}

/** Thin-geometry leak report: one row per requested resolution. */
export interface ThinGeometryLeakReport {
  /** Rows in the order resolutions were requested. */
  rows: ThinGeometryLeakRow[];
  /** Fraction of rows whose sphere trace missed the plate (`traceDistance < 0`). */
  leakRatio: number;
  /** The plate instance each row was baked from. */
  plate: SDFInstance;
  /** Bounds each row was baked over. */
  bounds: SDFBounds;
}

/** Measures thin-plate geometry leak per resolution: bakes the plate at each requested resolution and traces the ray against each bake. */
export function measureThinGeometryLeak(
  plate: SDFInstance,
  bounds: SDFBounds,
  resolutions: readonly number[],
  ray: { origin: Vec3; direction: Vec3; maxDist: number },
): ThinGeometryLeakReport {
  if (resolutions.length === 0)
    throw new Error("measureThinGeometryLeak requires at least one resolution");
  for (const resolution of resolutions) {
    if (!Number.isInteger(resolution) || resolution < 2)
      throw new Error(
        `measureThinGeometryLeak resolution must be an integer >= 2, got ${resolution}`,
      );
  }
  const extent = Math.max(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  );
  const rows: ThinGeometryLeakRow[] = [];
  for (const resolution of resolutions) {
    const field = bakeSDF([plate], bounds, resolution);
    const centre: Vec3 = [
      plate.box.center[0] + plate.offset[0],
      plate.box.center[1] + plate.offset[1],
      plate.box.center[2] + plate.offset[2],
    ];
    const centreSample = sampleSDF(field, centre);
    const trace = sphereTrace(field, ray.origin, ray.direction, ray.maxDist);
    rows.push({
      resolution,
      voxelSize: extent / resolution,
      thickness: 2 * Math.min(...plate.box.halfExtents),
      detected: centreSample < 0,
      centreSample,
      traceDistance: trace.distance,
      traceSteps: trace.steps,
    });
  }
  const leaks = rows.filter((r) => r.traceDistance < 0).length;
  return { rows, leakRatio: leaks / rows.length, plate, bounds };
}

/**
 * AO cone factor at a surface point: fraction of Fibonacci
 * directions (hemisphere biased toward `normal`) that travel
 * `radius` without hitting geometry. 1 = open, 0 = fully enclosed.
 * `normal` must be a unit vector.
 */
export function aoCone(
  field: SDFField,
  point: Vec3,
  normal: Vec3,
  radius: number,
  samples: number = 16,
): number {
  return aoConeCore(
    (origin, direction, maxDist, maxSteps) =>
      sphereTrace(field, origin, direction, maxDist, maxSteps),
    "aoCone",
    point,
    normal,
    radius,
    samples,
  );
}

/** AO cone against the clipmap (near/far selection per step). */
export function aoConeClipmap(
  map: SDFClipmap,
  point: Vec3,
  normal: Vec3,
  radius: number,
  samples: number = 16,
): number {
  return aoConeCore(
    (origin, direction, maxDist, maxSteps) =>
      sphereTraceClipmap(map, origin, direction, maxDist, maxSteps),
    "aoConeClipmap",
    point,
    normal,
    radius,
    samples,
  );
}

/** Encode baked distances as IEEE-754 half floats for GPU upload
 * (#415): r16float is filterable in core WebGPU (r32float needs
 * the float32-filterable feature), and half precision (~3 decimal
 * digits) is far finer than a voxel at demo resolutions. */
export function encodeSDFHalf(field: SDFField): Uint16Array {
  const out = new Uint16Array(field.data.length);
  const buf = new DataView(new ArrayBuffer(4));
  for (let i = 0; i < field.data.length; i++) {
    buf.setFloat32(0, field.data[i] ?? 0);
    const bits = buf.getUint32(0);
    const sign = (bits >> 16) & 0x8000;
    const exp = ((bits >> 23) & 0xff) - 112;
    const frac = bits & 0x7fffff;
    if (exp >= 31) out[i] = sign | 0x7c00;
    else if (exp <= 0) out[i] = sign;
    else out[i] = sign | (exp << 10) | (frac >> 13);
  }
  return out;
}
