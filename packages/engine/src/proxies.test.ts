import { describe, expect, it } from "vitest";
import { createGIProbeGrid } from "./gi";
import {
  deriveSponzaRig,
  measuredBoundsFromPrimitives,
  proxyContains,
  proxyCoverageReport,
  proxyDebugGeometry,
  proxyUnionBounds,
  SPONZA_GTAO_RADIUS,
  SPONZA_MEASURED_BOUNDS,
  SPONZA_PROXIES,
  SPONZA_SCENE_BOUNDS,
  toGIBoxes,
} from "./proxies";

describe("Sponza proxy set (#264) — one set, two consumers", () => {
  it("is a single frozen set of valid GIBox-shaped boxes", () => {
    expect(Object.isFrozen(SPONZA_PROXIES)).toBe(true);
    expect(SPONZA_PROXIES.length).toBe(23);
    for (const b of SPONZA_PROXIES) {
      expect(b.max[0]).toBeGreaterThan(b.min[0]);
      expect(b.max[1]).toBeGreaterThan(b.min[1]);
      expect(b.max[2]).toBeGreaterThan(b.min[2]);
      expect(b.albedo).toHaveLength(3);
      expect(typeof b.name).toBe("string");
    }
    const names = new Set(SPONZA_PROXIES.map((b) => b.name));
    expect(names.size).toBe(SPONZA_PROXIES.length);
  });

  it("toGIBoxes returns the same objects (no copy, no twin)", () => {
    const boxes = toGIBoxes(SPONZA_PROXIES);
    expect(boxes).toHaveLength(SPONZA_PROXIES.length);
    expect(boxes[0]).toBe(SPONZA_PROXIES[0]);
  });

  it("openings stay open: doorway, arcade gaps and nave crossing", () => {
    // Doorway: passable at headroom y=1.5 through the north wall plane.
    expect(proxyContains(SPONZA_PROXIES, [0, 1.5, 7.9])).toBe(false);
    // Lintel sits above the opening only.
    expect(proxyContains(SPONZA_PROXIES, [0, 4, 7.9])).toBe(true);
    // Arcade gap between piers at x=-6 and x=-4, below lintel height.
    expect(proxyContains(SPONZA_PROXIES, [-5, 2, -2])).toBe(false);
    // Piers themselves are solid.
    expect(proxyContains(SPONZA_PROXIES, [-6, 2, -2])).toBe(true);
    // Middle nave crossing between piers at x=-2 and x=2 stays open.
    expect(proxyContains(SPONZA_PROXIES, [0, 2, -2])).toBe(false);
    // Floor is solid everywhere.
    expect(proxyContains(SPONZA_PROXIES, [0, -0.1, 0])).toBe(true);
  });

  it("union bounds cover the hall envelope and stay inside scene bounds", () => {
    const u = proxyUnionBounds(SPONZA_PROXIES);
    expect(u.min).toEqual([-10, -0.2, -8]);
    expect(u.max).toEqual([10, 6.2, 8]);
    expect(u.min[0]).toBeGreaterThanOrEqual(SPONZA_SCENE_BOUNDS.min[0]);
    expect(u.max[0]).toBeLessThanOrEqual(SPONZA_SCENE_BOUNDS.max[0]);
  });

  it("coverage report: surface-based, non-degenerate, names openings per role", () => {
    const report = proxyCoverageReport(SPONZA_PROXIES);
    expect(report.count).toBe(23);
    expect(report.unionBounds.min).toEqual([-10, -0.2, -8]);
    // Surface sampling: only the doorway is uncovered on the envelope,
    // so the fraction is small and the largest region is the doorway,
    // not the whole scene (volume-centre sampling was 0.996).
    expect(report.uncoveredFraction).toBeGreaterThan(0);
    expect(report.uncoveredFraction).toBeLessThan(0.05);
    expect(report.largestUncoveredRegion).not.toBeNull();
    const r = report.largestUncoveredRegion!;
    expect(r.max[0] - r.min[0]).toBeLessThan(
      SPONZA_SCENE_BOUNDS.max[0] - SPONZA_SCENE_BOUNDS.min[0],
    );
    expect(r.max[1] - r.min[1]).toBeLessThan(
      SPONZA_SCENE_BOUNDS.max[1] - SPONZA_SCENE_BOUNDS.min[1],
    );
    expect(r.max[2]).toBe(SPONZA_SCENE_BOUNDS.max[2]);
    // Per-role volumes: 6 piers + 4 arches + 2 pedestals + floor/ceiling.
    const byRole = new Map(report.perRole.map((x) => [x.role, x]));
    expect(byRole.get("pier")!.count).toBe(6);
    expect(byRole.get("pier")!.totalVolume).toBeCloseTo(6 * 0.6 * 4.2 * 0.6, 6);
    expect(byRole.get("wall")!.count).toBe(5);
    expect(byRole.get("floor")!.totalVolume).toBeCloseTo(20 * 0.2 * 16, 6);
    expect(report.perRole.reduce((s, x) => s + x.count, 0)).toBe(23);
    // All authored openings probed open.
    expect(report.openings.map((o) => o.name)).toEqual([
      "doorway",
      "arcade-gap-1",
      "arcade-gap-2",
      "nave-crossing",
      "arcade-gap-3",
      "arcade-gap-4",
    ]);
    expect(report.openings.every((o) => o.open)).toBe(true);
  });

  it("debug geometry: one solid box per proxy, all vertices in union bounds", () => {
    const g = proxyDebugGeometry(SPONZA_PROXIES);
    expect(g.vertexCount).toBe(SPONZA_PROXIES.length * 24);
    expect(g.triangleCount).toBe(SPONZA_PROXIES.length * 12);
    const u = proxyUnionBounds(SPONZA_PROXIES);
    for (let i = 0; i < g.positions.length; i += 3) {
      // Float32 rounding of the offset positions needs a 1e-6 slack.
      expect(g.positions[i]!).toBeGreaterThanOrEqual(u.min[0] - 1e-6);
      expect(g.positions[i]!).toBeLessThanOrEqual(u.max[0] + 1e-6);
      expect(g.positions[i + 1]!).toBeGreaterThanOrEqual(u.min[1] - 1e-6);
      expect(g.positions[i + 1]!).toBeLessThanOrEqual(u.max[1] + 1e-6);
      expect(g.positions[i + 2]!).toBeGreaterThanOrEqual(u.min[2] - 1e-6);
      expect(g.positions[i + 2]!).toBeLessThanOrEqual(u.max[2] + 1e-6);
    }
  });

  it("GI capture consumes the same set directly, and refreshCapture re-uses it", () => {
    const grid = createGIProbeGrid({
      boxes: toGIBoxes(SPONZA_PROXIES),
      lights: [{ position: [0, 5, 0], color: [1, 1, 1], intensity: 1 }],
      origin: [-9, 1, -7],
      spacing: [2, 1.5, 2],
      dims: [4, 3, 4],
      bounces: 1,
      samples: 32,
    });
    expect(grid.stats.probeCount).toBe(48);
    expect(grid.stats.hitCount).toBeGreaterThan(0);
    // Dynamic crates are not baked: refresh with the same set re-raycasts.
    const refreshed = grid.refreshCapture(toGIBoxes(SPONZA_PROXIES));
    expect(refreshed.probeCount).toBe(48);
    expect(refreshed.captureMs).toBeGreaterThanOrEqual(0);
  });
});

describe("Sponza rig derivation (#434) — measured bounds, legacy control", () => {
  it("measuredBoundsFromPrimitives excludes zero-thickness swatch strips", () => {
    const bounds = measuredBoundsFromPrimitives([
      { min: [-16.246, -1.131, -9.402], max: [20.001, 18.757, 10.395] },
      // Flat master_material-style strip past the building.
      { min: [-15.8, 0, 13.36], max: [17.39, 0, 14.36] },
    ]);
    expect(bounds.max[2]).toBeCloseTo(10.395, 6);
    expect(() =>
      measuredBoundsFromPrimitives([{ min: [0, 0, 0], max: [1, 0, 1] }]),
    ).toThrow(RangeError);
  });

  it("measured rig fits the real hall: grid height, CSM, GTAO, sun", () => {
    const rig = deriveSponzaRig(SPONZA_MEASURED_BOUNDS);
    expect(rig.mode).toBe("measured");
    // Interior hall ~23 x 15.7 x 12.3 m, not the authored 20x6x16.
    expect(
      rig.interiorBounds.max[1] - rig.interiorBounds.min[1],
    ).toBeGreaterThan(14);
    expect(rig.interiorBounds.min[1]).toBeCloseTo(0, 1);
    // Probes reach the upper hall (legacy stopped at y=4.5).
    const topProbe =
      rig.grid.origin[1] + rig.grid.spacing[1] * (rig.grid.dims[1] - 1);
    expect(topProbe).toBeGreaterThan(13);
    expect(rig.grid.dims[1]).toBeGreaterThanOrEqual(9);
    expect(rig.grid.probeCount).toBe(
      rig.grid.dims[0] * rig.grid.dims[1] * rig.grid.dims[2],
    );
    // No probe origin inside the floor/wall proxies.
    expect(rig.grid.origin[1]).toBeGreaterThan(rig.interiorBounds.min[1]);
    // CSM covers the interior diagonal and targets its centre.
    const size = rig.interiorBounds.max.map(
      (v, i) => v - rig.interiorBounds.min[i]!,
    );
    expect(rig.csmHalfExtent).toBeCloseTo(Math.hypot(...size) / 2, 6);
    expect(rig.csmHalfExtent).toBeGreaterThan(12);
    expect(rig.csmTarget[1]).toBeGreaterThan(6);
    expect(rig.csmFar).toBeGreaterThan(rig.csmHalfExtent * 2);
    // Sun direction is the asset SUN node's: steep, from -x.
    expect(Math.hypot(...rig.sunDir)).toBeCloseTo(1, 3);
    expect(rig.sunDir[1]).toBeGreaterThan(0.8);
    expect(rig.sunDir[0]).toBeLessThan(-0.5);
    expect(rig.keyPosition[1]).toBeGreaterThan(rig.interiorBounds.max[1]);
    // GTAO at Sponza indirect scale.
    expect(rig.gtaoRadius).toBe(SPONZA_GTAO_RADIUS);
    expect(rig.gtaoRadius).toBeGreaterThanOrEqual(2);
    expect(rig.gtaoRadius).toBeLessThanOrEqual(3);
    // Proxies: envelope + two arcade rows, skylight open at centre,
    // arcade gaps open below the arch bands, piers solid.
    expect(rig.proxies.length).toBeGreaterThan(SPONZA_PROXIES.length);
    const cz = (rig.interiorBounds.min[2] + rig.interiorBounds.max[2]) / 2;
    expect(
      proxyContains(rig.proxies, [0, rig.interiorBounds.max[1] + 0.1, cz]),
    ).toBe(false);
    expect(
      proxyContains(rig.proxies, [
        0,
        rig.interiorBounds.max[1] + 0.1,
        rig.interiorBounds.max[2] - 0.5,
      ]),
    ).toBe(true);
    const rowZ = cz + size[2]! / 4;
    expect(proxyContains(rig.proxies, [-6, 2, rowZ])).toBe(false);
    const pier = rig.proxies.find((b) => b.name === "pier-north-3")!;
    expect(
      proxyContains(rig.proxies, [
        (pier.min[0] + pier.max[0]) / 2,
        2,
        (pier.min[2] + pier.max[2]) / 2,
      ]),
    ).toBe(true);
    // Proxy union tracks the interior, not the authored hall.
    const u = proxyUnionBounds(rig.proxies);
    expect(u.max[1]).toBeGreaterThan(15);
    expect(u.min[0]).toBeLessThan(-11);
  });

  it("legacy mode reproduces the pre-#434 constants exactly (negative control)", () => {
    const rig = deriveSponzaRig(SPONZA_MEASURED_BOUNDS, "legacy");
    expect(rig.mode).toBe("legacy");
    expect(rig.grid).toEqual({
      origin: [-10, 0, -8],
      spacing: [1.5, 1.5, 1.5],
      dims: [14, 4, 11],
      probeCount: 616,
    });
    expect(rig.proxies).toBe(SPONZA_PROXIES);
    expect(rig.keyPosition).toEqual([-14, 12, -14]);
    expect(rig.csmTarget).toEqual([0, 2, 0]);
    expect(rig.csmHalfExtent).toBe(12);
    expect(rig.csmFar).toBe(30);
    expect(rig.gtaoRadius).toBe(0.6);
    expect(rig.lightPosition).toEqual([0, 3.2, 0]);
    // And it differs from measured where the hallway was wrong.
    const measured = deriveSponzaRig(SPONZA_MEASURED_BOUNDS);
    expect(measured.grid.dims).not.toEqual(rig.grid.dims);
    expect(measured.csmHalfExtent).not.toBe(rig.csmHalfExtent);
    expect(measured.gtaoRadius).not.toBe(rig.gtaoRadius);
  });

  it("rig scales with the measured bounds (fractions, not metres)", () => {
    const doubled = deriveSponzaRig({
      min: SPONZA_MEASURED_BOUNDS.min.map((v) => v * 2) as [
        number,
        number,
        number,
      ],
      max: SPONZA_MEASURED_BOUNDS.max.map((v) => v * 2) as [
        number,
        number,
        number,
      ],
    });
    const base = deriveSponzaRig(SPONZA_MEASURED_BOUNDS);
    expect(doubled.csmHalfExtent).toBeCloseTo(base.csmHalfExtent * 2, 6);
    expect(doubled.grid.dims).toEqual(base.grid.dims);
    expect(() => deriveSponzaRig({ min: [0, 0, 0], max: [0, 1, 1] })).toThrow(
      RangeError,
    );
  });
});
