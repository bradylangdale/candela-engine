import { describe, expect, it } from "vitest";
import {
  aoCone,
  aoConeClipmap,
  assertSDFBudget,
  bakeSDF,
  boxSDF,
  buildSDFClipmap,
  clipmapBudgetReport,
  clipmapDistance,
  encodeSDFHalf,
  measureThinGeometryLeak,
  SDF_BUDGET_BYTES,
  type SDFInstance,
  sampleClipmap,
  sdfBudgetReport,
  sdfDistance,
  softShadow,
  softShadowClipmap,
  sphereTrace,
  sphereTraceClipmap,
  updateClipmapProxies,
} from "./sdf";

const unitBox: SDFInstance = {
  name: "unit",
  box: { center: [0, 0, 0], halfExtents: [1, 1, 1] },
  offset: [0, 0, 0],
};

const bounds4 = { min: [-4, -4, -4] as const, max: [4, 4, 4] as const };

describe("boxSDF", () => {
  it("is exact outside a box", () => {
    expect(boxSDF([2.5, 0, 0], unitBox.box)).toBeCloseTo(1.5, 10);
    expect(boxSDF([0, 0, 0], unitBox.box)).toBe(-1);
    expect(boxSDF([1, 0, 0], unitBox.box)).toBeCloseTo(0, 10);
  });

  it("honours instance offsets", () => {
    const shifted: SDFInstance = { ...unitBox, offset: [10, 0, 0] };
    const field = bakeSDF([shifted], { min: [8, -2, -2], max: [14, 2, 2] }, 16);
    // world point [12.5, 0, 0] is 1.5 from the shifted box face (x=11)
    expect(sdfDistance(field, [12.5, 0, 0])).toBeCloseTo(1.5, 1);
  });
});

describe("bakeSDF", () => {
  it("bakes 32^3 float32 within the ADR 16 MiB budget", () => {
    const field = bakeSDF([unitBox], bounds4);
    const report = sdfBudgetReport(field);
    expect(report.resolution).toBe(32);
    expect(report.voxels).toBe(32 ** 3);
    expect(report.bytes).toBe(32 ** 3 * 4);
    expect(report.budgetBytes).toBe(SDF_BUDGET_BYTES);
    expect(report.withinBudget).toBe(true);
    expect(() => assertSDFBudget(field)).not.toThrow();
  });

  it("is deterministic: identical inputs bake byte-identical data", () => {
    const a = bakeSDF([unitBox], bounds4, 16);
    const b = bakeSDF([unitBox], bounds4, 16);
    expect(a.data.length).toBe(b.data.length);
    for (let i = 0; i < a.data.length; i++) {
      expect(a.data[i]).toBe(b.data[i]);
    }
  });

  it("rejects an empty instance list instead of baking Infinity voxels", () => {
    expect(() => bakeSDF([], bounds4, 8)).toThrow(/at least one instance/);
  });

  it("rejects degenerate bounds and resolutions", () => {
    expect(() => bakeSDF([unitBox], bounds4, 1)).toThrow(/resolution/);
    expect(() =>
      bakeSDF([unitBox], { min: [0, 0, 0], max: [0, 1, 1] }, 8),
    ).toThrow(/bounds/);
  });

  it("rejects non-finite bounds and negative/NaN half-extents instead of baking silently", () => {
    expect(() =>
      bakeSDF([unitBox], { min: [Number.NaN, -4, -4], max: [4, 4, 4] }, 8),
    ).toThrow(/bounds/);
    expect(() =>
      bakeSDF(
        [unitBox],
        { min: [-4, -4, -4], max: [Number.POSITIVE_INFINITY, 4, 4] },
        8,
      ),
    ).toThrow(/bounds/);
    const badHalf: SDFInstance = {
      name: "bad",
      box: { center: [0, 0, 0], halfExtents: [-1, 1, 1] },
      offset: [0, 0, 0],
    };
    expect(() => bakeSDF([badHalf], bounds4, 8)).toThrow(/half-extents/);
    const nanHalf: SDFInstance = {
      name: "nan",
      box: { center: [0, 0, 0], halfExtents: [Number.NaN, 1, 1] },
      offset: [0, 0, 0],
    };
    expect(() => bakeSDF([nanHalf], bounds4, 8)).toThrow(/half-extents/);
    const infCenter: SDFInstance = {
      name: "inf",
      box: { center: [Number.POSITIVE_INFINITY, 0, 0], halfExtents: [1, 1, 1] },
      offset: [0, 0, 0],
    };
    expect(() => bakeSDF([infCenter], bounds4, 8)).toThrow(/center/);
  });

  it("samples known distances exact-ish (within a voxel)", () => {
    const field = bakeSDF([unitBox], bounds4, 32);
    expect(sdfDistance(field, [2.5, 0, 0])).toBeCloseTo(1.5, 2);
    expect(sdfDistance(field, [3.5, 0, 0])).toBeCloseTo(2.5, 2);
    const inside = sdfDistance(field, [0, 0, 0]);
    expect(inside).toBeLessThan(-0.7);
    expect(inside).toBeGreaterThan(-1.3);
  });

  it("clamps samples outside the AABB to the edge voxel, finitely", () => {
    const field = bakeSDF([unitBox], bounds4, 16);
    expect(Number.isFinite(sdfDistance(field, [100, 0, 0]))).toBe(true);
    expect(sdfDistance(field, [100, 0, 0])).toBe(sdfDistance(field, [4, 0, 0]));
  });

  it("rejects a non-finite sample point instead of returning silent NaN", () => {
    const field = bakeSDF([unitBox], bounds4, 16);
    expect(() => sdfDistance(field, [Number.NaN, 0, 0])).toThrow(/finite/);
    expect(() => sdfDistance(field, [Number.POSITIVE_INFINITY, 0, 0])).toThrow(
      /finite/,
    );
  });

  it("measures the thin-plate resolution limit instead of hiding it", () => {
    const plate: SDFInstance = {
      name: "plate",
      box: { center: [0, 0, 0], halfExtents: [1, 0.04, 1] },
      offset: [0, 0, 0],
    };
    const bounds2 = { min: [-2, -2, -2] as const, max: [2, 2, 2] as const };
    // 64^3: voxel 0.0625 > thickness 0.08? No — voxel centres at
    // ±0.03125 fall inside the plate (|y| < 0.04), so the plate is seen.
    const fine = bakeSDF([plate], bounds2, 64);
    expect(sdfDistance(fine, [0, 0, 0])).toBeLessThan(0);
    // 32^3: voxel 0.125, nearest centres at ±0.0625 miss the plate.
    const coarse = bakeSDF([plate], bounds2, 32);
    expect(sdfDistance(coarse, [0, 0, 0])).toBeGreaterThan(0);
  });
});

describe("sphereTrace", () => {
  const field = bakeSDF([unitBox], bounds4, 32);

  it("hits the box face from outside", () => {
    const hit = sphereTrace(field, [3.5, 0, 0], [-1, 0, 0], 10);
    expect(hit.distance).toBeGreaterThan(2.2);
    expect(hit.distance).toBeLessThan(2.8);
  });

  it("misses away from geometry and past maxDist", () => {
    expect(sphereTrace(field, [3.5, 0, 0], [1, 0, 0], 10).distance).toBe(-1);
    expect(sphereTrace(field, [3.5, 0, 0], [-1, 0, 0], 1).distance).toBe(-1);
  });

  it("rejects non-integer or < 1 maxSteps instead of silently returning -1", () => {
    for (const maxSteps of [0, -1, Number.NaN, 2.5, Number.POSITIVE_INFINITY]) {
      expect(() =>
        sphereTrace(field, [3.5, 0, 0], [-1, 0, 0], 10, maxSteps),
      ).toThrow(/maxSteps must be an integer >= 1/);
    }
  });

  it("rejects a zero direction", () => {
    expect(() => sphereTrace(field, [3.5, 0, 0], [0, 0, 0], 10)).toThrow(
      /direction/,
    );
  });

  it("rejects non-finite or non-positive maxDist instead of marching unbounded", () => {
    for (const maxDist of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        sphereTrace(field, [3.5, 0, 0], [-1, 0, 0], maxDist),
      ).toThrow(/maxDist must be finite and positive/);
    }
  });

  it("rejects a non-finite origin", () => {
    expect(() =>
      sphereTrace(field, [Number.NaN, 0, 0], [-1, 0, 0], 10),
    ).toThrow(/origin must be finite/);
  });
});

describe("softShadow", () => {
  const field = bakeSDF([unitBox], bounds4, 32);

  it("returns ~0 when the light path crosses the box", () => {
    expect(softShadow(field, [0, -2.5, 0], [0, 5, 0])).toBeLessThan(0.1);
  });

  it("returns ~1 in open space", () => {
    expect(softShadow(field, [3.5, 2.5, 0], [3.5, 5, 0])).toBeGreaterThan(0.9);
  });

  it("rejects a non-positive or NaN k", () => {
    for (const k of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => softShadow(field, [3.5, 2.5, 0], [3.5, 5, 0], k)).toThrow(
        /k must be finite and positive/,
      );
    }
  });

  it("rejects non-finite from/to instead of returning silent 1", () => {
    expect(() => softShadow(field, [Number.NaN, 0, 0], [3.5, 5, 0])).toThrow(
      /from must be finite/,
    );
    expect(() =>
      softShadow(field, [3.5, 2.5, 0], [Number.POSITIVE_INFINITY, 5, 0]),
    ).toThrow(/to must be finite/);
    expect(() =>
      softShadow(field, [3.5, 2.5, 0], [3.5, Number.NaN, 0]),
    ).toThrow(/to must be finite/);
  });

  it("rejects non-integer or < 1 maxSteps instead of silently returning 1", () => {
    for (const maxSteps of [0, -1, Number.NaN, 2.5, Number.POSITIVE_INFINITY]) {
      expect(() =>
        softShadow(field, [0, -2.5, 0], [0, 5, 0], 0.08, maxSteps),
      ).toThrow(/maxSteps must be an integer >= 1/);
    }
  });
});

describe("thin-geometry leak", () => {
  const bounds2 = { min: [-2, -2, -2] as const, max: [2, 2, 2] as const };
  const ray = {
    origin: [0, 1.5, 0] as const,
    direction: [0, -1, 0] as const,
    maxDist: 4,
  };

  it("reports detection and trace leak per resolution for a 0.08-thick plate", () => {
    const plate: SDFInstance = {
      name: "plate",
      box: { center: [0, 0, 0], halfExtents: [1, 0.04, 1] },
      offset: [0, 0, 0],
    };
    const report = measureThinGeometryLeak(
      plate,
      bounds2,
      [16, 32, 64, 128],
      ray,
    );
    expect(report.rows.map((r) => r.resolution)).toEqual([16, 32, 64, 128]);
    // Voxel centres at ±voxelSize/2: inside the plate only when voxelSize/2 < 0.04.
    expect(report.rows.map((r) => r.detected)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(report.rows.map((r) => r.traceDistance)).toEqual([
      -1,
      -1,
      expect.any(Number),
      expect.any(Number),
    ]);
    const hit64 = report.rows[2]!.traceDistance;
    expect(hit64).toBeGreaterThan(1.3);
    expect(hit64).toBeLessThan(1.6); // true surface at y=0.04 -> distance 1.46
    expect(report.leakRatio).toBe(0.5); // 16^3 and 32^3 leak, 64^3/128^3 hit
    for (const row of report.rows) {
      expect(row.thickness).toBeCloseTo(0.08, 10);
      expect(row.voxelSize).toBeCloseTo(4 / row.resolution, 10);
      expect(row.traceSteps).toBeGreaterThanOrEqual(1);
    }
  });

  it("pushes the detection threshold to 128 for a 0.04-thick plate", () => {
    const plate: SDFInstance = {
      name: "thin-plate",
      box: { center: [0, 0, 0], halfExtents: [1, 0.02, 1] },
      offset: [0, 0, 0],
    };
    const report = measureThinGeometryLeak(plate, bounds2, [32, 64, 128], ray);
    expect(report.rows.map((r) => r.detected)).toEqual([false, false, true]);
    expect(report.rows[0]!.traceDistance).toBe(-1);
    expect(report.leakRatio).toBeCloseTo(2 / 3, 10); // 32^3 and 64^3 leak, 128^3 hits
    expect(report.rows[2]!.traceDistance).toBeGreaterThan(1.3);
    expect(report.rows[2]!.traceDistance).toBeLessThan(1.6);
  });

  it("reports the smallest half-extent as thickness for an x-thin plate", () => {
    const plate: SDFInstance = {
      name: "x-thin-plate",
      box: { center: [0, 0, 0], halfExtents: [0.04, 1, 1] },
      offset: [0, 0, 0],
    };
    const xRay = {
      origin: [1.5, 0, 0] as const,
      direction: [-1, 0, 0] as const,
      maxDist: 4,
    };
    const report = measureThinGeometryLeak(plate, bounds2, [32, 64], xRay);
    for (const row of report.rows) {
      expect(row.thickness).toBeCloseTo(0.08, 10);
    }
    expect(report.rows.map((r) => r.detected)).toEqual([false, true]);
    expect(report.rows[0]!.traceDistance).toBe(-1);
    expect(report.rows[1]!.traceDistance).toBeGreaterThan(1.3);
    expect(report.rows[1]!.traceDistance).toBeLessThan(1.6); // true surface at x=0.04 -> distance 1.46
  });

  it("rejects empty and degenerate resolution lists", () => {
    const plate: SDFInstance = {
      name: "plate",
      box: { center: [0, 0, 0], halfExtents: [1, 0.04, 1] },
      offset: [0, 0, 0],
    };
    expect(() => measureThinGeometryLeak(plate, bounds2, [], ray)).toThrow(
      /at least one resolution/,
    );
    expect(() => measureThinGeometryLeak(plate, bounds2, [1], ray)).toThrow(
      /resolution/,
    );
    expect(() => measureThinGeometryLeak(plate, bounds2, [32.5], ray)).toThrow(
      /resolution/,
    );
  });
});

describe("aoCone", () => {
  const field = bakeSDF([unitBox], bounds4, 32);

  it("is open above the surface and enclosed inside the box", () => {
    expect(aoCone(field, [0, 1.1, 0], [0, 1, 0], 0.5)).toBe(1);
    expect(aoCone(field, [0, 0.9, 0], [0, 1, 0], 0.5)).toBe(0);
  });

  it("rejects a non-finite or non-positive radius instead of returning all-open", () => {
    for (const radius of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => aoCone(field, [0, 1.1, 0], [0, 1, 0], radius)).toThrow(
        /radius must be finite and positive/,
      );
    }
  });

  it("rejects a non-finite or non-unit normal instead of returning silent 0.5625", () => {
    expect(() => aoCone(field, [0, 1.1, 0], [Number.NaN, 1, 0], 0.5)).toThrow(
      /normal must be finite/,
    );
    expect(() => aoCone(field, [0, 1.1, 0], [0, 0, 0], 0.5)).toThrow(
      /unit vector/,
    );
    expect(() => aoCone(field, [0, 1.1, 0], [0, 2, 0], 0.5)).toThrow(
      /unit vector/,
    );
    expect(() => aoCone(field, [0, 1.1, 0], [1, 1, 0], 0.5)).toThrow(
      /unit vector/,
    );
  });

  it("rejects samples < 2 (fibonacci divide-by-(count-1))", () => {
    expect(() => aoCone(field, [0, 1.1, 0], [0, 1, 0], 0.5, 1)).toThrow(
      /samples/,
    );
    expect(() => aoCone(field, [0, 1.1, 0], [0, 1, 0], 0.5, 0)).toThrow(
      /samples/,
    );
    expect(() => aoCone(field, [0, 1.1, 0], [0, 1, 0], 0.5, 2.5)).toThrow(
      /samples/,
    );
  });
});

describe("SDFClipmap", () => {
  const nearBounds = { min: [-2, -2, -2] as const, max: [2, 2, 2] as const };
  const farBounds = { min: [-8, -8, -8] as const, max: [8, 8, 8] as const };
  const map = buildSDFClipmap([unitBox], nearBounds, farBounds, 32, 16);

  it("bakes two cascades and reports combined budget", () => {
    expect(map.near.resolution).toBe(32);
    expect(map.far.resolution).toBe(16);
    expect(map.proxies).toEqual([]);
    expect(map.lastUpdateMs).toBe(0);
    const report = clipmapBudgetReport(map);
    expect(report.bytes).toBe(32 ** 3 * 4 + 16 ** 3 * 4);
    expect(report.budgetBytes).toBe(SDF_BUDGET_BYTES);
    expect(report.withinBudget).toBe(true);
    expect(report.nearBytes).toBe(32 ** 3 * 4);
    expect(report.farBytes).toBe(16 ** 3 * 4);
  });

  it("uses the fine near cascade inside near bounds, coarse far outside", () => {
    // Near: voxel 4/32=0.125, distance at x=2.5 (outside near? no, 2.5>2)
    // Use a point inside near bounds: x=1.5 -> exact 0.5 from unit box face.
    expect(sampleClipmap(map, [1.5, 0, 0])).toBeCloseTo(0.5, 1);
    // Outside near bounds the far cascade (voxel 1.0) is used; at x=3.5
    // trilinear interpolation is still within a voxel of the true 2.5.
    const far = sampleClipmap(map, [3.5, 0, 0]);
    expect(far).toBeGreaterThan(1.5);
    expect(far).toBeLessThan(3.5);
    expect(clipmapDistance(map, [1.5, 0, 0])).toBeCloseTo(0.5, 1);
  });

  it("sphere traces across the near/far boundary", () => {
    const hit = sphereTraceClipmap(map, [3.5, 0, 0], [-1, 0, 0], 10);
    expect(hit.distance).toBeGreaterThan(2.2);
    expect(hit.distance).toBeLessThan(2.8);
    expect(sphereTraceClipmap(map, [3.5, 0, 0], [1, 0, 0], 10).distance).toBe(
      -1,
    );
    expect(() => sphereTraceClipmap(map, [3.5, 0, 0], [0, 0, 0], 10)).toThrow(
      /direction/,
    );
    expect(() => sampleClipmap(map, [Number.NaN, 0, 0])).toThrow(/finite/);
  });

  it("re-bakes only the near cascade when proxies update", () => {
    const proxy: SDFInstance = {
      name: "proxy",
      box: { center: [0, 0, 0], halfExtents: [0.5, 0.5, 0.5] },
      offset: [1.5, 0, 0],
    };
    const before = sampleClipmap(map, [1.5, 0, 0]);
    const updated = updateClipmapProxies(map, [proxy]);
    expect(updated.far.data).toBe(map.far.data);
    expect(updated.proxies).toEqual([proxy]);
    expect(Number.isFinite(updated.lastUpdateMs)).toBe(true);
    expect(updated.lastUpdateMs).toBeGreaterThanOrEqual(0);
    // Inside the proxy (half-extent 0.5 around x=1.5): distance now negative.
    expect(sampleClipmap(updated, [1.5, 0, 0])).toBeLessThan(0);
    expect(sampleClipmap(updated, [1.5, 0, 0])).toBeLessThan(before);
    // Far cascade unchanged: outside near bounds, same value as before.
    expect(sampleClipmap(updated, [3.5, 0, 0])).toBe(
      sampleClipmap(map, [3.5, 0, 0]),
    );
  });

  it("rejects near bounds outside far bounds and empty statics", () => {
    expect(() =>
      buildSDFClipmap([unitBox], farBounds, nearBounds, 16, 16),
    ).toThrow(/near bounds/);
    expect(() => buildSDFClipmap([], nearBounds, farBounds, 16, 16)).toThrow(
      /at least one static/,
    );
  });

  it("softShadowClipmap matches the field backend: blocked and open paths", () => {
    expect(softShadowClipmap(map, [0, -2.5, 0], [0, 5, 0])).toBeLessThan(0.1);
    expect(softShadowClipmap(map, [3.5, 2.5, 0], [3.5, 5, 0])).toBeGreaterThan(
      0.9,
    );
    expect(() => softShadowClipmap(map, [0, -2.5, 0], [0, 5, 0], 0)).toThrow(
      /k must be finite and positive/,
    );
    expect(() => softShadowClipmap(map, [Number.NaN, 0, 0], [0, 5, 0])).toThrow(
      /from must be finite/,
    );
  });

  it("aoConeClipmap matches the field backend: open above, enclosed inside", () => {
    expect(aoConeClipmap(map, [0, 1.1, 0], [0, 1, 0], 0.5)).toBe(1);
    expect(aoConeClipmap(map, [0, 0.9, 0], [0, 1, 0], 0.5)).toBe(0);
    expect(() => aoConeClipmap(map, [0, 1.1, 0], [0, 2, 0], 0.5)).toThrow(
      /unit vector/,
    );
    expect(() => aoConeClipmap(map, [0, 1.1, 0], [0, 1, 0], 0.5, 1)).toThrow(
      /samples/,
    );
  });

  it("rejects nearResolution below farResolution instead of baking a coarser near cascade", () => {
    expect(() =>
      buildSDFClipmap([unitBox], nearBounds, farBounds, 16, 32),
    ).toThrow(/nearResolution/);
    expect(() =>
      buildSDFClipmap([unitBox], nearBounds, farBounds, 16, 16),
    ).not.toThrow();
  });
});

describe("encodeSDFHalf (#415 GPU upload)", () => {
  it("encodes known values as IEEE half bits", () => {
    const field = bakeSDF([unitBox], bounds4, 4);
    field.data.set([0, 1, -1, 0.5, 2, -0.25]);
    const half = encodeSDFHalf(field);
    expect([...half.subarray(0, 6)]).toEqual([
      0x0000, 0x3c00, 0xbc00, 0x3800, 0x4000, 0xb400,
    ]);
  });
});
