import { describe, expect, it } from "vitest";
import { cubeGeometry, groundGeometry } from "./scene-helpers";

// Regression: Brady (2026-12-29) saw a missing triangle on the unit
// box's bottom face. cubeGeometry's -Y corners were not in perimeter
// order ([h,-h,-h],[h,-h,h],[-h,-h,-h],[-h,-h,h]), so the face's
// second triangle crossed +Y against its stored [0,-1,0] normal and
// was backface-culled viewed from below (the two triangles also
// overlapped, leaving a gap). primitives.ts createBoxGeometry always
// had the correct order and a winding test (#116); cubeGeometry —
// the geometry the demos actually draw — had neither.

type Vec3 = [number, number, number];

interface InterleavedGeometry {
  data: Float32Array;
  indices: Uint16Array;
}

// scene-helpers.ts is @ts-nocheck (moved verbatim, #204); pin the
// interleaved pos3+normal3+colour3 layout the demos consume.
const cube = cubeGeometry(0.5) as InterleavedGeometry;
const ground = groundGeometry() as InterleavedGeometry;

const STRIDE = 9;
const position = (geo: InterleavedGeometry, vertex: number): Vec3 => [
  geo.data[vertex * STRIDE] ?? 0,
  geo.data[vertex * STRIDE + 1] ?? 0,
  geo.data[vertex * STRIDE + 2] ?? 0,
];
const normal = (geo: InterleavedGeometry, vertex: number): Vec3 => [
  geo.data[vertex * STRIDE + 3] ?? 0,
  geo.data[vertex * STRIDE + 4] ?? 0,
  geo.data[vertex * STRIDE + 5] ?? 0,
];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

interface TriangleAudit {
  storedNormal: Vec3;
  geometricCross: Vec3;
  area: number;
}

function auditTriangles(geo: InterleavedGeometry): TriangleAudit[] {
  const audits: TriangleAudit[] = [];
  for (let t = 0; t < geo.indices.length / 3; t++) {
    const [i0, i1, i2] = [
      geo.indices[t * 3] ?? 0,
      geo.indices[t * 3 + 1] ?? 0,
      geo.indices[t * 3 + 2] ?? 0,
    ];
    const geometricCross = cross(
      sub(position(geo, i1), position(geo, i0)),
      sub(position(geo, i2), position(geo, i0)),
    );
    audits.push({
      storedNormal: normal(geo, i0),
      geometricCross,
      area: Math.hypot(...geometricCross) / 2,
    });
  }
  return audits;
}

describe("cubeGeometry", () => {
  it("produces 24 vertices and 12 triangles", () => {
    expect(cube.data.length).toBe(24 * STRIDE);
    expect(cube.indices.length).toBe(36);
    for (const index of cube.indices) expect(index).toBeLessThan(24);
  });

  it("winds every triangle CCW from outside: cross aligns with stored normal", () => {
    const audits = auditTriangles(cube);
    expect(audits).toHaveLength(12);
    for (const { storedNormal, geometricCross } of audits) {
      expect(dot(geometricCross, storedNormal)).toBeGreaterThan(0);
    }
    const facesSeen = new Set(audits.map((a) => a.storedNormal.join(",")));
    expect(facesSeen.size).toBe(6);
  });

  it("covers each face exactly: per-face triangle area sums to the full face", () => {
    // Unit cube (h = 0.5): each face is 1x1, so its two triangles
    // must sum to area 1 — no overlap/gap pair can fake this together
    // with the alignment check above.
    const areaByFace = new Map<string, number>();
    for (const { storedNormal, area } of auditTriangles(cube)) {
      const key = storedNormal.join(",");
      areaByFace.set(key, (areaByFace.get(key) ?? 0) + area);
    }
    expect(areaByFace.size).toBe(6);
    for (const area of areaByFace.values()) expect(area).toBeCloseTo(1);
  });

  it("bottom (-Y) face: both triangles cross -Y, matching the stored normal", () => {
    const bottom = auditTriangles(cube).filter(
      (a) => a.storedNormal.join(",") === "0,-1,0",
    );
    expect(bottom).toHaveLength(2);
    for (const { geometricCross } of bottom) {
      expect(geometricCross[0]).toBeCloseTo(0);
      expect(geometricCross[1]).toBeLessThan(0);
      expect(geometricCross[2]).toBeCloseTo(0);
    }
  });
});

describe("groundGeometry", () => {
  it("winds both triangles CCW from above (+Y)", () => {
    const audits = auditTriangles(ground);
    expect(audits).toHaveLength(2);
    for (const { storedNormal, geometricCross } of audits) {
      expect(storedNormal).toEqual([0, 1, 0]);
      expect(dot(geometricCross, storedNormal)).toBeGreaterThan(0);
    }
  });
});
