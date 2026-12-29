import { describe, expect, it } from "vitest";
import { createGIProbeGrid } from "./gi";
import {
  proxyContains,
  proxyCoverageReport,
  proxyDebugGeometry,
  proxyUnionBounds,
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
