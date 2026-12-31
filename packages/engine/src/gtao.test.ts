import { describe, expect, it } from "vitest";
import {
  bilateralWeight,
  GTAO_BIAS,
  GTAO_DIRECTIONS,
  GTAO_HORIZON_SCALE,
  GTAO_INTENSITY,
  GTAO_RADIUS,
  GTAO_RINGS,
  gtaoAmbient,
  gtaoCurve,
  gtaoDirections,
  gtaoHalfResScale,
  gtaoHorizonAngle,
  gtaoMultiBounce,
  gtaoVisibility,
} from "./gtao";

describe("#314 GTAO — horizon integration reference", () => {
  it("directions are deterministic, unit length, golden-angle spaced", () => {
    const a = gtaoDirections(GTAO_DIRECTIONS);
    const b = gtaoDirections(GTAO_DIRECTIONS);
    expect(a).toEqual(b);
    expect(a.length).toBe(GTAO_DIRECTIONS * 2);
    for (let i = 0; i < GTAO_DIRECTIONS; i++) {
      expect(Math.hypot(a[i * 2] ?? 0, a[i * 2 + 1] ?? 0)).toBeCloseTo(1, 6);
    }
    expect(() => gtaoDirections(0)).toThrow("count must be > 0");
  });

  it("horizon angle is the steepest occluder ratio, scaled like the shaders", () => {
    expect(gtaoHorizonAngle([])).toBe(0);
    expect(gtaoHorizonAngle([-1, -0.5])).toBe(0);
    // GTAO_HORIZON_SCALE x4: ratio 1 clamps to pi/2, 0.2 scales up.
    expect(gtaoHorizonAngle([1])).toBeCloseTo(Math.PI / 2, 6);
    expect(gtaoHorizonAngle([0.2, 1, 0.5])).toBeCloseTo(Math.PI / 2, 6);
    expect(gtaoHorizonAngle([0.2])).toBeCloseTo(Math.atan(0.2) * 4, 6);
    expect(GTAO_HORIZON_SCALE).toBe(4);
  });

  it("visibility falls smoothly from flat horizon to wall", () => {
    expect(gtaoVisibility(0)).toBe(1);
    expect(gtaoVisibility(Math.PI / 2)).toBeCloseTo(0, 6);
    expect(gtaoVisibility(Math.PI / 4)).toBeCloseTo(Math.SQRT1_2, 6);
    expect(gtaoVisibility(10)).toBeCloseTo(0, 6); // clamped
    expect(gtaoVisibility(-1)).toBe(1); // clamped
  });

  it("ambient is the mean visibility; empty is fully open", () => {
    expect(gtaoAmbient([])).toBe(1);
    expect(gtaoAmbient([0, 0])).toBe(1);
    expect(gtaoAmbient([Math.PI / 2])).toBeCloseTo(0, 6);
    expect(gtaoAmbient([0, Math.PI / 2])).toBeCloseTo(0.5, 6);
  });

  it("curve darkens occluded pixels, never below the intensity floor", () => {
    expect(gtaoCurve(1)).toBe(1);
    expect(gtaoCurve(0)).toBeCloseTo(1 - GTAO_INTENSITY, 6);
    expect(gtaoCurve(0.5)).toBeLessThan(1);
    expect(gtaoCurve(0.5)).toBeGreaterThan(gtaoCurve(0));
    expect(gtaoCurve(2)).toBe(1);
    expect(GTAO_DIRECTIONS).toBe(16);
    expect(GTAO_RINGS).toBe(3);
    expect(GTAO_RADIUS).toBe(0.6);
    expect(GTAO_BIAS).toBe(0.002);
    expect(GTAO_INTENSITY).toBe(0.85);
  });

  it("multi-bounce lifts occluded ambient, preserves open and black", () => {
    expect(gtaoMultiBounce(1, 1)).toBe(1);
    expect(gtaoMultiBounce(0, 1)).toBe(0);
    expect(gtaoMultiBounce(0.5, 0)).toBe(0.5);
    expect(gtaoMultiBounce(0.5, 1)).toBeGreaterThan(0.5);
    expect(gtaoMultiBounce(0.5, 1)).toBeLessThan(1);
    // Coloured wall (albedo 0.8) bleeds less than grey (0.2).
    expect(gtaoMultiBounce(0.4, 0.8)).toBeGreaterThan(
      gtaoMultiBounce(0.4, 0.2),
    );
    // More bounces lift further, never past 1.
    expect(gtaoMultiBounce(0.5, 0.8, 3)).toBeGreaterThan(
      gtaoMultiBounce(0.5, 0.8, 1),
    );
    expect(gtaoMultiBounce(0.9, 1, 10)).toBeLessThanOrEqual(1);
  });

  it("bilateral weight is a depth x luminance Gaussian", () => {
    expect(bilateralWeight(0, 0, 0.01, 0.1)).toBe(1);
    expect(bilateralWeight(0.01, 0, 0.01, 0.1)).toBeCloseTo(Math.exp(-0.5), 6);
    expect(bilateralWeight(0, 0.1, 0.01, 0.1)).toBeCloseTo(Math.exp(-0.5), 6);
    expect(bilateralWeight(1, 1, 0.01, 0.1)).toBeLessThan(1e-10);
    expect(() => bilateralWeight(0, 0, 0, 0.1)).toThrow("sigmas must be > 0");
  });

  it("half-res scale halves each axis, full-res is identity", () => {
    expect(gtaoHalfResScale(480, 480, true)).toEqual({
      width: 240,
      height: 240,
    });
    expect(gtaoHalfResScale(481, 333, true)).toEqual({
      width: 240,
      height: 166,
    });
    expect(gtaoHalfResScale(480, 480, false)).toEqual({
      width: 480,
      height: 480,
    });
    expect(gtaoHalfResScale(1, 1, true)).toEqual({ width: 1, height: 1 });
    expect(() => gtaoHalfResScale(0, 10, true)).toThrow("must be > 0");
  });
});
