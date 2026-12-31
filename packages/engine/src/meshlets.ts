/**
 * Virtualized-geometry cluster builder — slice 1 (issue #320, ADR-009 §4.1).
 *
 * Partition a mesh into per-material meshlets of at most `maxTriangles`
 * (128, the Nanite starting target), compute AABB + bounding-sphere +
 * normal-cone bounds for each, then group meshlets into a per-material
 * DAG. Slice 1 has no simplification pass (meshoptimizer integration is
 * the next slice, per the issue's "do not hand-roll simplification"):
 * an internal node's geometry is the union of its children's triangle
 * ranges, drawn as one per-material batch (ADR §4.2 Tier 0). The node's
 * geometric error is therefore its bounding-sphere radius — a coarse
 * but monotone LOD proxy until simplify error replaces it.
 *
 * This is deliberately NOT `clusters.ts`: that module is froxel light
 * culling. Geometry clusters are meshlets.
 */

import {
  type AABB,
  aabbCenter,
  aabbFromPoints,
  type Frustum,
  frustumIntersectsSphere,
} from "./bounds";
import { type Vec3, vec3Length, vec3Normalize } from "./math";

/** One triangle's worth of geometry, indexed into shared positions. */
export interface TriangleGroup {
  /** Material id every triangle in this group shares. */
  materialId: string;
  /** Index buffer (triples of position indices), sequential. */
  indices: readonly number[];
}

/** Options for partitioning triangles into meshlets. */
export interface MeshletOptions {
  /** Max triangles per meshlet (default 128, ADR §4.1). */
  maxTriangles?: number;
}

/** A meshlet: contiguous triangle range + bounds + normal cone. */
export interface Meshlet {
  /** Stable id: `m<materialId>#<n>` in group order. */
  id: string;
  materialId: string;
  /** First triangle (index into the group's index buffer / 3). */
  triStart: number;
  triCount: number;
  bounds: AABB;
  sphere: { center: [number, number, number]; radius: number };
  /** Normal cone: unit axis + cosine of the widest half-angle. */
  cone: { axis: [number, number, number]; cosAngle: number };
}

/** A DAG node. Leaves reference a meshlet; internal nodes reference children. */
export interface DagNode {
  id: string;
  materialId: string;
  /** Child node ids (empty for leaves). */
  children: string[];
  /** Meshlet id for leaves; null for internal nodes. */
  meshletId: string | null;
  bounds: AABB;
  sphere: { center: [number, number, number]; radius: number };
  /** Monotone error: bounding-sphere radius (0 for leaves). */
  error: number;
}

function triangleNormal(
  a: Vec3,
  b: Vec3,
  c: Vec3,
): [number, number, number] | null {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const n: [number, number, number] = [
    uy * vz - uz * vy,
    uz * vx - ux * vz,
    ux * vy - uy * vx,
  ];
  const len = vec3Length(n);
  if (len === 0) return null;
  return [n[0] / len, n[1] / len, n[2] / len];
}

function sphereFromAabb(box: AABB): {
  center: [number, number, number];
  radius: number;
} {
  const center = aabbCenter(box);
  const dx = box.max[0] - box.min[0];
  const dy = box.max[1] - box.min[1];
  const dz = box.max[2] - box.min[2];
  return { center, radius: 0.5 * Math.hypot(dx, dy, dz) };
}

function unionAabb(a: AABB, b: AABB): AABB {
  return {
    min: [
      Math.min(a.min[0], b.min[0]),
      Math.min(a.min[1], b.min[1]),
      Math.min(a.min[2], b.min[2]),
    ],
    max: [
      Math.max(a.max[0], b.max[0]),
      Math.max(a.max[1], b.max[1]),
      Math.max(a.max[2], b.max[2]),
    ],
  };
}

/**
 * Partition groups into meshlets. Groups are processed in order; a
 * group's triangles are split sequentially into ranges of at most
 * `maxTriangles`. Deterministic: same input -> same ids/ranges.
 */
export function partitionMeshlets(
  positions: readonly Vec3[],
  groups: readonly TriangleGroup[],
  options: MeshletOptions = {},
): Meshlet[] {
  const maxTriangles = options.maxTriangles ?? 128;
  if (!Number.isInteger(maxTriangles) || maxTriangles <= 0)
    throw new RangeError(
      `maxTriangles must be a positive integer, got ${maxTriangles}`,
    );
  const out: Meshlet[] = [];
  for (const group of groups) {
    if (group.indices.length % 3 !== 0)
      throw new RangeError(
        `group ${group.materialId}: index count ${group.indices.length} is not a multiple of 3`,
      );
    const triTotal = group.indices.length / 3;
    // Validate before any bounds work: an out-of-range index must throw
    // RangeError, not a raw TypeError from an undefined position, and a
    // non-finite position must not silently poison bounds/sphere with NaN.
    for (const idx of group.indices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= positions.length)
        throw new RangeError(
          `group ${group.materialId}: index ${idx} out of range (0..${positions.length - 1})`,
        );
      const p = positions[idx]!;
      if (p.length !== 3 || p.some((c) => !Number.isFinite(c)))
        throw new RangeError(
          `group ${group.materialId}: position ${idx} is not a finite Vec3`,
        );
    }
    let n = 0;
    for (let start = 0; start < triTotal; start += maxTriangles) {
      const count = Math.min(maxTriangles, triTotal - start);
      const pts: Vec3[] = [];
      const normals: [number, number, number][] = [];
      for (let t = start; t < start + count; t++) {
        const a = positions[group.indices[t * 3]!]!;
        const b = positions[group.indices[t * 3 + 1]!]!;
        const c = positions[group.indices[t * 3 + 2]!]!;
        pts.push(a, b, c);
        const nrm = triangleNormal(a, b, c);
        if (nrm) normals.push(nrm);
      }
      const bounds = aabbFromPoints(pts);
      // Normal cone: pick the axis maximising the minimum dot with every
      // face normal (maximin), so a cancelling sum — opposite normals
      // summing to ~0 — cannot masquerade as a tight cone. Candidates:
      // the normalised sum (when it survives) plus each face normal and
      // its negation; the winner's min dot is the cone's cosAngle.
      let coneAxis: [number, number, number] = [0, 0, 1];
      let cosAngle = 1;
      if (normals.length > 0) {
        const sum: [number, number, number] = [0, 0, 0];
        for (const nrm of normals) {
          sum[0] += nrm[0];
          sum[1] += nrm[1];
          sum[2] += nrm[2];
        }
        const candidates: [number, number, number][] = [];
        if (vec3Length(sum) > 0) {
          const normed = vec3Normalize(sum);
          candidates.push([normed[0], normed[1], normed[2]]);
        }
        for (const nrm of normals) {
          candidates.push(nrm);
          candidates.push([-nrm[0], -nrm[1], -nrm[2]]);
        }
        let bestScore = -Infinity;
        for (const cand of candidates) {
          let score = Infinity;
          for (const nrm of normals)
            score = Math.min(
              score,
              nrm[0] * cand[0] + nrm[1] * cand[1] + nrm[2] * cand[2],
            );
          if (score > bestScore) {
            bestScore = score;
            coneAxis = cand;
          }
        }
        cosAngle = Math.max(-1, Math.min(1, bestScore));
      }
      out.push({
        id: `m${group.materialId}#${n++}`,
        materialId: group.materialId,
        triStart: start,
        triCount: count,
        bounds,
        sphere: sphereFromAabb(bounds),
        cone: { axis: coneAxis, cosAngle },
      });
    }
  }
  return out;
}

/**
 * Build a per-material DAG from meshlets. Greedy pairing of the
 * closest bounding-sphere centres (same material only), repeated
 * until one node per material remains. Internal error is the
 * bounding-sphere radius of the merged bounds, so parent error >=
 * every child error (monotonic, ADR §4.1).
 */
export function buildDag(meshlets: readonly Meshlet[]): DagNode[] {
  const nodes: DagNode[] = [];
  const leaves: DagNode[] = meshlets.map((m) => ({
    id: `n${m.id}`,
    materialId: m.materialId,
    children: [],
    meshletId: m.id,
    bounds: m.bounds,
    sphere: m.sphere,
    error: 0,
  }));
  const byMaterial = new Map<string, DagNode[]>();
  for (const leaf of leaves) {
    const list = byMaterial.get(leaf.materialId) ?? [];
    list.push(leaf);
    byMaterial.set(leaf.materialId, list);
  }
  let counter = 0;
  for (const [materialId, pool] of byMaterial) {
    let current = pool;
    while (current.length > 1) {
      // Closest pair by centre distance (deterministic tie-break:
      // earlier node in the pool first).
      let bi = 0;
      let bj = 1;
      let best = Infinity;
      for (let i = 0; i < current.length; i++) {
        for (let j = i + 1; j < current.length; j++) {
          const a = current[i]!.sphere.center;
          const b = current[j]!.sphere.center;
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          if (d < best) {
            best = d;
            bi = i;
            bj = j;
          }
        }
      }
      const bounds = unionAabb(current[bi]!.bounds, current[bj]!.bounds);
      const sphere = sphereFromAabb(bounds);
      const parent: DagNode = {
        id: `d${materialId}#${counter++}`,
        materialId,
        children: [current[bi]!.id, current[bj]!.id],
        meshletId: null,
        bounds,
        sphere,
        error: sphere.radius,
      };
      nodes.push(parent);
      current = current.filter((_, k) => k !== bi && k !== bj);
      current.push(parent);
    }
  }
  return [...leaves, ...nodes];
}

/** Root node ids (nodes never referenced as a child). */
export function dagRoots(nodes: readonly DagNode[]): DagNode[] {
  const childIds = new Set(nodes.flatMap((n) => n.children));
  return nodes.filter((n) => !childIds.has(n.id));
}

/** Check monotonic error, bounds containment, and material purity. */
export function validateDag(nodes: readonly DagNode[]): boolean {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const node of nodes) {
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (!child || child.materialId !== node.materialId) return false;
      if (node.error < child.error) return false;
      if (
        node.bounds.min[0] > child.bounds.min[0] ||
        node.bounds.min[1] > child.bounds.min[1] ||
        node.bounds.min[2] > child.bounds.min[2] ||
        node.bounds.max[0] < child.bounds.max[0] ||
        node.bounds.max[1] < child.bounds.max[1] ||
        node.bounds.max[2] < child.bounds.max[2]
      )
        return false;
    }
  }
  return true;
}

/** Camera and error-threshold options for DAG cut selection. */
export interface CutOptions {
  /** Camera position in world space. */
  cameraPosition: Vec3;
  /** Vertical FOV in radians. */
  fovY: number;
  /** Viewport height in pixels (for projected error). */
  viewportHeight: number;
  /** Error threshold in pixels; parent chosen when projected <= this. */
  errorThresholdPx: number;
}

/**
 * CPU DAG-cut selection: frustum-cull by bounding sphere, then pick
 * the coarsest node whose projected bounding-sphere radius is under
 * the pixel threshold, descending otherwise. Emitted nodes partition
 * the leaves (each leaf under exactly one emitted node) and carry
 * only triangles from one material.
 */
export function selectCut(
  nodes: readonly DagNode[],
  frustum: Frustum,
  options: CutOptions,
): DagNode[] {
  if (!(options.fovY > 0 && options.fovY < Math.PI))
    throw new RangeError(`fovY must be in (0, pi), got ${options.fovY}`);
  if (!(options.viewportHeight > 0))
    throw new RangeError(
      `viewportHeight must be > 0, got ${options.viewportHeight}`,
    );
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const emitted: DagNode[] = [];
  const visit = (node: DagNode): void => {
    if (
      !frustumIntersectsSphere(frustum, node.sphere.center, node.sphere.radius)
    )
      return;
    const dist = Math.hypot(
      node.sphere.center[0] - options.cameraPosition[0],
      node.sphere.center[1] - options.cameraPosition[1],
      node.sphere.center[2] - options.cameraPosition[2],
    );
    const projectedPx =
      dist > 0
        ? (node.sphere.radius / dist) *
          (options.viewportHeight / (2 * Math.tan(options.fovY / 2)))
        : Infinity;
    if (node.children.length === 0 || projectedPx <= options.errorThresholdPx) {
      emitted.push(node);
      return;
    }
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (child) visit(child);
    }
  };
  for (const root of dagRoots(nodes)) visit(root);
  return emitted;
}

/** Expand emitted cut nodes to the leaf meshlet ids they cover. */
export function cutLeaves(
  nodes: readonly DagNode[],
  cut: readonly DagNode[],
): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  const collect = (node: DagNode): void => {
    if (node.children.length === 0) {
      if (node.meshletId) out.push(node.meshletId);
      return;
    }
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (child) collect(child);
    }
  };
  for (const node of cut) collect(node);
  return out;
}

/** Triangle-count distribution over meshlets (builder report, ADR §4.1). */
export function meshletReport(
  meshlets: readonly Meshlet[],
  cap: number,
): {
  meshletCount: number;
  triangleTotal: number;
  minTriangles: number;
  maxTriangles: number;
  meanTriangles: number;
  atCap: number;
} {
  if (meshlets.length === 0)
    throw new Error("meshletReport: need at least one meshlet");
  if (!Number.isInteger(cap) || cap <= 0)
    throw new RangeError(
      `meshletReport: cap must be a positive integer, got ${cap}`,
    );
  let total = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const m of meshlets) {
    total += m.triCount;
    min = Math.min(min, m.triCount);
    max = Math.max(max, m.triCount);
  }
  // `atCap` counts meshlets at the cap actually used. The cap is a
  // required argument: inferring it from the largest observed triCount
  // reported a lone sub-cap meshlet as atCap: 1 under a cap of 128.
  const atCap = meshlets.filter((m) => m.triCount === cap).length;
  return {
    meshletCount: meshlets.length,
    triangleTotal: total,
    minTriangles: min,
    maxTriangles: max,
    meanTriangles: total / meshlets.length,
    atCap,
  };
}
