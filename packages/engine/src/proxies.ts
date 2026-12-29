// biome-ignore-all lint/style/noNonNullAssertion: typed-array / bounds reads are in-bounds by construction
/**
 * Sponza shared proxy-box set (#264): ONE authored set of axis-aligned
 * boxes serving two consumers, with no twin sets to drift:
 *
 *   - GI capture: `packages/engine/src/gi.ts` `createGIProbeGrid` /
 *     `refreshCapture` take `GIBox[]` — `SPONZA_PROXIES` is already
 *     `GIBox`-shaped, so it feeds capture directly (`toGIBoxes`).
 *   - Physics: `packages/physics/src/proxies.ts` `addProxyColliders`
 *     converts the same `{min, max}` corners into Rapier fixed box
 *     colliders (centre + full extents) — same data, same transforms.
 *
 * Layout (y up, metres, hall x[-10,10] z[-8,8] height 6 — authored
 * for the Intel CC-BY derivative, #263; the Khronos asset is never
 * an input): floor + ceiling slabs, four walls (north wall split
 * around a 3 m doorway with a lintel above it), a six-pier arcade
 * row at z[-2.3,-1.7] with arch lintels bridging adjacent piers
 * (the middle nave crossing stays open), south steps + podium, and
 * two pedestals. Openings stay open in both consumers: no proxy
 * walls off the doorway or the arcade gaps.
 *
 * Dynamic crates are NOT part of this set: they receive GI but do
 * not contribute to capture until `refreshCapture` is called with
 * an updated set (stated behaviour, gi.ts header). Debug-draw uses
 * `proxyDebugGeometry` — render it only behind the debug toggle;
 * proxies are invisible in the normal render.
 */

import type { GIBox } from "./gi";
import type { GeometryData } from "./primitives";
import { createBoxGeometry } from "./primitives";

/** A proxy box: a `GIBox` plus an authoring name and role. */
export interface ProxyBox extends GIBox {
  /** Authoring name, e.g. "floor", "north-wall-east", "pier-3". */
  name: string;
  /** Structural role, for coverage/debug reporting. */
  role:
    | "floor"
    | "ceiling"
    | "wall"
    | "lintel"
    | "pier"
    | "arch"
    | "steps"
    | "pedestal";
}

const stone: readonly [number, number, number] = [0.6, 0.57, 0.52];
const wall: readonly [number, number, number] = [0.72, 0.66, 0.55];
const dark: readonly [number, number, number] = [0.48, 0.45, 0.42];

function box(
  name: string,
  role: ProxyBox["role"],
  min: [number, number, number],
  max: [number, number, number],
  albedo: readonly [number, number, number],
): ProxyBox {
  return { name, role, min, max, albedo };
}

/** The one shared Sponza proxy set (23 boxes). Frozen: authoring only. */
export const SPONZA_PROXIES: readonly ProxyBox[] = Object.freeze([
  // Envelope
  box("floor", "floor", [-10, -0.2, -8], [10, 0, 8], stone),
  box("ceiling", "ceiling", [-10, 6, -8], [10, 6.2, 8], wall),
  box("west-wall", "wall", [-10, 0, -8], [-9.8, 6, 8], wall),
  box("east-wall", "wall", [9.8, 0, -8], [10, 6, 8], wall),
  box("south-wall", "wall", [-10, 0, -8], [10, 6, -7.8], wall),
  // North wall split around the doorway (gap x[-1.5,1.5], headroom y<3)
  box("north-wall-west", "wall", [-10, 0, 7.8], [-1.5, 6, 8], wall),
  box("north-wall-east", "wall", [1.5, 0, 7.8], [10, 6, 8], wall),
  box("doorway-lintel", "lintel", [-1.5, 3, 7.8], [1.5, 6, 8], wall),
  // Arcade row: six piers, arch lintels between adjacent pairs only.
  // The middle crossing between piers at x=-2 and x=2 stays open.
  ...([-6, -4, -2, 2, 4, 6] as const).map((c, i) =>
    box(
      `pier-${i + 1}`,
      "pier",
      [c - 0.3, 0, -2.3],
      [c + 0.3, 4.2, -1.7],
      stone,
    ),
  ),
  ...(
    [
      [-6, -4],
      [-4, -2],
      [2, 4],
      [4, 6],
    ] as const
  ).map(([a, b], i) =>
    box(
      `arch-${i + 1}`,
      "arch",
      [a + 0.3, 4.2, -2.3],
      [b - 0.3, 4.8, -1.7],
      stone,
    ),
  ),
  // South steps ascending to the podium (tops 0.3 / 0.6 / 1.0)
  box("steps-low", "steps", [-3, 0, -5.5], [3, 0.3, -4.5], stone),
  box("steps-mid", "steps", [-3, 0, -6.5], [3, 0.6, -5.5], stone),
  box("podium", "steps", [-3, 0, -7.5], [3, 1.0, -6.5], dark),
  // Freestanding pedestals
  box("pedestal-west", "pedestal", [-4.5, 0, -0.6], [-3.5, 1.0, 0.4], dark),
  box("pedestal-east", "pedestal", [3.5, 0, -0.6], [4.5, 1.0, 0.4], dark),
]);

/** Declared scene bounds for coverage reporting (interior of the hall). */
export const SPONZA_SCENE_BOUNDS: {
  min: readonly [number, number, number];
  max: readonly [number, number, number];
} = {
  min: [-10, 0, -8],
  max: [10, 6, 8],
};

/** GI consumer entry point: the same array objects, as `GIBox[]`. */
export function toGIBoxes(boxes: readonly ProxyBox[]): GIBox[] {
  return boxes.slice() as GIBox[];
}

/** Union bounds of a box set (min of mins, max of maxes). */
export function proxyUnionBounds(boxes: readonly ProxyBox[]): {
  min: [number, number, number];
  max: [number, number, number];
} {
  if (boxes.length === 0) throw new RangeError("proxyUnionBounds: no boxes");
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, b.min[i]!);
      max[i] = Math.max(max[i]!, b.max[i]!);
    }
  }
  return { min, max };
}

/** True when `p` lies inside (or on) any proxy box. */
export function proxyContains(
  boxes: readonly ProxyBox[],
  p: readonly [number, number, number],
): boolean {
  return boxes.some(
    (b) =>
      p[0] >= b.min[0] &&
      p[0] <= b.max[0] &&
      p[1] >= b.min[1] &&
      p[1] <= b.max[1] &&
      p[2] >= b.min[2] &&
      p[2] <= b.max[2],
  );
}

/** Per-role coverage summary: how much of a set one role contributes. */
export interface RoleCoverage {
  /** Structural role. */
  role: ProxyBox["role"];
  /** Box count with this role. */
  count: number;
  /** Sum of box volumes (m^3) for this role. */
  totalVolume: number;
  /** Union bounds of this role's boxes. */
  bounds: ReturnType<typeof proxyUnionBounds>;
}

/** One authored opening, probed at a passable point. */
export interface OpeningProbe {
  /** Authoring name, e.g. "doorway" or "nave-crossing". */
  name: string;
  /** Probe point, inside the opening, below any lintel/arch. */
  point: [number, number, number];
  /** True when no proxy box contains the probe point. */
  open: boolean;
}

/** Coverage summary for a proxy set: count, union vs scene bounds, surface coverage, per-role volumes, openings. */
export interface CoverageReport {
  /** Proxy count in the set. */
  count: number;
  /** Union bounds of the proxy set. */
  unionBounds: ReturnType<typeof proxyUnionBounds>;
  /** Declared scene bounds. */
  sceneBounds: typeof SPONZA_SCENE_BOUNDS;
  /**
   * Fraction of scene-bounds *surface* sample points (grid centres on
   * the six envelope faces) inside no proxy. The envelope is shell
   * geometry (0.2 m walls), so volume sampling mostly measures air;
   * surface sampling measures whether the hall shell is represented,
   * and the only legitimately uncovered patch is an opening.
   */
  uncoveredFraction: number;
  /** Largest connected uncovered surface component (bounding box), or null if none. */
  largestUncoveredRegion: {
    min: [number, number, number];
    max: [number, number, number];
  } | null;
  /** Per-role count / total volume / union bounds, first-seen role order. */
  perRole: RoleCoverage[];
  /** Authored openings probed at passable points; all should be open. */
  openings: OpeningProbe[];
}

/**
 * Coverage report: count, union vs scene bounds, and surface coverage
 * of the scene-bounds envelope, plus per-role volumes and opening
 * probes. Openings (doorway, arcade gaps) are legitimately uncovered
 * on the surface grid — the report names them, it does not hide them.
 * A volume-centre grid is degenerate for this set (thin shell, mostly
 * air), so the primary measure is surface, not volume.
 */
export function proxyCoverageReport(
  boxes: readonly ProxyBox[],
  divisions = 8,
): CoverageReport {
  const { min, max } = SPONZA_SCENE_BOUNDS;
  // Six envelope faces: [normal axis, at-min?, tangential axes].
  // Points sit exactly on the face coordinate; proxyContains is
  // boundary-inclusive, so a 0.2 m slab touching the face covers it.
  const faces: { axis: 0 | 1 | 2; atMin: boolean; axes: [number, number] }[] = [
    { axis: 1, atMin: true, axes: [0, 2] },
    { axis: 1, atMin: false, axes: [0, 2] },
    { axis: 0, atMin: true, axes: [1, 2] },
    { axis: 0, atMin: false, axes: [1, 2] },
    { axis: 2, atMin: true, axes: [0, 1] },
    { axis: 2, atMin: false, axes: [0, 1] },
  ];
  let uncovered = 0;
  let total = 0;
  let largest: CoverageReport["largestUncoveredRegion"] = null;
  let largestCells = 0;
  for (const face of faces) {
    // 2D grid over this face; flood-fill uncovered cells (4-neighbour).
    const inside = new Uint8Array(divisions * divisions);
    for (let a = 0; a < divisions; a++) {
      for (let b = 0; b < divisions; b++) {
        const p: [number, number, number] = [0, 0, 0];
        p[face.axis] = face.atMin ? min[face.axis]! : max[face.axis]!;
        p[face.axes[0]] =
          min[face.axes[0]]! +
          ((a + 0.5) / divisions) * (max[face.axes[0]]! - min[face.axes[0]]!);
        p[face.axes[1]] =
          min[face.axes[1]]! +
          ((b + 0.5) / divisions) * (max[face.axes[1]]! - min[face.axes[1]]!);
        total++;
        if (!proxyContains(boxes, p)) {
          inside[a * divisions + b] = 1;
          uncovered++;
        }
      }
    }
    const seen = new Uint8Array(inside.length);
    for (let start = 0; start < inside.length; start++) {
      if (!inside[start] || seen[start]) continue;
      const stack = [start];
      seen[start] = 1;
      const cells: number[] = [];
      while (stack.length) {
        const c = stack.pop()!;
        cells.push(c);
        const ca = Math.floor(c / divisions);
        const cb = c % divisions;
        for (const [na, nb] of [
          [ca - 1, cb],
          [ca + 1, cb],
          [ca, cb - 1],
          [ca, cb + 1],
        ] as const) {
          if (na < 0 || nb < 0 || na >= divisions || nb >= divisions) continue;
          const nIdx = na * divisions + nb;
          if (inside[nIdx] && !seen[nIdx]) {
            seen[nIdx] = 1;
            stack.push(nIdx);
          }
        }
      }
      if (cells.length > largestCells) {
        largestCells = cells.length;
        const lo: [number, number, number] = [Infinity, Infinity, Infinity];
        const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
        lo[face.axis] = face.atMin ? min[face.axis]! : max[face.axis]!;
        hi[face.axis] = face.atMin ? min[face.axis]! : max[face.axis]!;
        for (const c of cells) {
          const ca = Math.floor(c / divisions);
          const cb = c % divisions;
          const a0 = face.axes[0];
          const b0 = face.axes[1];
          lo[a0] = Math.min(
            lo[a0]!,
            min[a0]! + (ca / divisions) * (max[a0]! - min[a0]!),
          );
          hi[a0] = Math.max(
            hi[a0]!,
            min[a0]! + ((ca + 1) / divisions) * (max[a0]! - min[a0]!),
          );
          lo[b0] = Math.min(
            lo[b0]!,
            min[b0]! + (cb / divisions) * (max[b0]! - min[b0]!),
          );
          hi[b0] = Math.max(
            hi[b0]!,
            min[b0]! + ((cb + 1) / divisions) * (max[b0]! - min[b0]!),
          );
        }
        largest = { min: lo, max: hi };
      }
    }
  }
  const perRole: RoleCoverage[] = [];
  for (const role of new Set(boxes.map((b) => b.role))) {
    const group = boxes.filter((b) => b.role === role);
    perRole.push({
      role,
      count: group.length,
      totalVolume: group.reduce(
        (s, b) =>
          s +
          (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]),
        0,
      ),
      bounds: proxyUnionBounds(group),
    });
  }
  const probes: [string, [number, number, number]][] = [
    ["doorway", [0, 1.5, 7.9]],
    ["arcade-gap-1", [-5, 2, -2]],
    ["arcade-gap-2", [-3, 2, -2]],
    ["nave-crossing", [0, 2, -2]],
    ["arcade-gap-3", [3, 2, -2]],
    ["arcade-gap-4", [5, 2, -2]],
  ];
  return {
    count: boxes.length,
    unionBounds: proxyUnionBounds(boxes),
    sceneBounds: SPONZA_SCENE_BOUNDS,
    uncoveredFraction: uncovered / total,
    largestUncoveredRegion: largest,
    perRole,
    openings: probes.map(([name, point]) => ({
      name,
      point,
      open: !proxyContains(boxes, point),
    })),
  };
}

/**
 * Debug-draw geometry: one solid box per proxy, merged (24 vertices /
 * 12 triangles each, offset by the proxy centre). Render behind a
 * debug toggle only; normal rendering never draws proxies.
 */
export function proxyDebugGeometry(boxes: readonly ProxyBox[]): GeometryData {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const b of boxes) {
    const w = b.max[0] - b.min[0];
    const h = b.max[1] - b.min[1];
    const d = b.max[2] - b.min[2];
    const g = createBoxGeometry(w, h, d);
    const cx = (b.min[0] + b.max[0]) / 2;
    const cy = (b.min[1] + b.max[1]) / 2;
    const cz = (b.min[2] + b.max[2]) / 2;
    const base = positions.length / 3;
    for (let i = 0; i < g.positions.length; i += 3) {
      positions.push(
        g.positions[i]! + cx,
        g.positions[i + 1]! + cy,
        g.positions[i + 2]! + cz,
      );
    }
    for (const v of g.normals) normals.push(v);
    for (const v of g.uvs) uvs.push(v);
    for (const idx of g.indices) indices.push(idx + base);
  }
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
  };
}
