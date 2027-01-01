import { describe, expect, it } from "vitest";
import {
  bilateralWeight,
  GTAO_BIAS,
  GTAO_DIRECTIONS,
  GTAO_HORIZON_SCALE,
  GTAO_VISIBILITY_GAIN,
  GTAO_INTENSITY,
  GTAO_RADIUS,
  GTAO_RINGS,
  GTAO_STEPS,
  gtaoAmbient,
  gtaoCurve,
  gtaoDirections,
  gtaoHalfResScale,
  gtaoHorizonAngle,
  gtaoMultiBounce,
  gtaoOccluderRatio,
  gtaoStepDistance,
  gtaoStepOffset,
  gtaoVisibility,
} from "./gtao";
import { AO_WGSL, GTAO_FRAG } from "./submission-shaders";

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

  it("horizon angle is the steepest occluder ratio, asin at scale x1 like the shaders", () => {
    expect(gtaoHorizonAngle([])).toBe(0);
    expect(gtaoHorizonAngle([-1, -0.5])).toBe(0);
    // Scale x1 (no x2/x4 tan gain): ratio 1 -> asin(1) = pi/2,
    // ratios above 1 clamp, 0.2 and 0.5 map through asin.
    expect(gtaoHorizonAngle([1])).toBeCloseTo(Math.PI / 2, 6);
    expect(gtaoHorizonAngle([0.2, 1, 0.5])).toBeCloseTo(Math.PI / 2, 6);
    expect(gtaoHorizonAngle([2])).toBeCloseTo(Math.PI / 2, 6);
    expect(gtaoHorizonAngle([0.2])).toBeCloseTo(Math.asin(0.2), 6);
    expect(gtaoHorizonAngle([0.5])).toBeCloseTo(Math.asin(0.5), 6);
    expect(GTAO_HORIZON_SCALE).toBe(1);
  });

  it("occluder ratio is height over occluder length (sin), with step-distance falloff", () => {
    const normal: [number, number, number] = [0, 1, 0];
    const dir: [number, number, number] = [1, 0, 0];
    // Occluder 1 along dir, 0.5 above plane, radius 10, step
    // distance 1: sin = 0.5 / sqrt(1.25) = 0.4472136, falloff
    // 1 - 0.5 * 1/10 = 0.95 -> 0.424853.
    expect(gtaoOccluderRatio([1, 0.5, 0], normal, dir, 10, 1)).toBeCloseTo(
      (0.5 / Math.sqrt(1.25)) * 0.95,
      6,
    );
    // Omitted stepDistance falls back to the tangent distance.
    expect(gtaoOccluderRatio([1, 0.5, 0], normal, dir, 10)).toBeCloseTo(
      (0.5 / Math.sqrt(1.25)) * 0.95,
      6,
    );
    // At/below the tangent plane: no horizon.
    expect(gtaoOccluderRatio([1, 0, 0], normal, dir, 10)).toBe(0);
    expect(gtaoOccluderRatio([1, -0.5, 0], normal, dir, 10)).toBe(0);
    // Behind the surface point along the direction: no horizon.
    expect(gtaoOccluderRatio([-1, 0.5, 0], normal, dir, 10)).toBe(0);
    // Far occluder (stepDistance >= radius) falls to half strength:
    // sin = 1 / sqrt(5), falloff 1 - 0.5 * min(1, 2/1) = 0.5.
    expect(gtaoOccluderRatio([2, 1, 0], normal, dir, 1, 2)).toBeCloseTo(
      (1 / Math.sqrt(5)) * 0.5,
      6,
    );
  });

  it("occluder ratio gates on the world-space height bias like the shaders (#377)", () => {
    const normal: [number, number, number] = [0, 1, 0];
    const dir: [number, number, number] = [1, 0, 0];
    // Height 0.005 < GTAO_BIAS (0.01): rejected by the default gate,
    // matching `height > ao.bias` / `height > uBias` in the passes.
    expect(gtaoOccluderRatio([1, 0.005, 0], normal, dir, 10, 1)).toBe(0);
    // Height exactly at the bias is still rejected (strict >).
    expect(gtaoOccluderRatio([1, GTAO_BIAS, 0], normal, dir, 10, 1)).toBe(0);
    // Above the bias the ratio is the plain sin * falloff.
    expect(gtaoOccluderRatio([1, 0.5, 0], normal, dir, 10, 1)).toBeCloseTo(
      (0.5 / Math.sqrt(1.25)) * 0.95,
      6,
    );
    // An explicit bias of 0 restores the tangent-plane gate.
    expect(gtaoOccluderRatio([1, 0.005, 0], normal, dir, 10, 1, 0)).toBeCloseTo(
      (0.005 / Math.sqrt(1.000025)) * 0.95,
      6,
    );
  });

  it("shader mirrors: constants, bias gate, visibility gain, IGN (#377)", () => {
    for (const src of [AO_WGSL, GTAO_FRAG]) {
      expect(src).toContain("16"); // 16 directions
      expect(src).toContain("12"); // 12 steps
      expect(src).toContain("2.39996322972865"); // golden angle pi*(3-sqrt(5))
      expect(src).toContain("0.618033988749895"); // golden-ratio jitter
      expect(src).toContain("0.85"); // GTAO_VISIBILITY_GAIN
      expect(src).toContain("0.5"); // step-distance falloff
      expect(src).toContain("52.9829189"); // IGN constant
      expect(src).toContain("0.06711056");
      expect(src).toContain("0.00583715");
    }
    expect(AO_WGSL).toContain("height > ao.bias");
    expect(GTAO_FRAG).toContain("height > uBias");
    expect(GTAO_FRAG).toContain("(ign - 0.5) / 255.0");
    expect(AO_WGSL).toContain("(ign - 0.5) / 255.0");
    expect(GTAO_DIRECTIONS).toBe(16);
    expect(GTAO_STEPS).toBe(12);
    expect(GTAO_VISIBILITY_GAIN).toBe(0.85);
  });

  it("step distances are jittered, increasing, and inside the radius", () => {
    expect(GTAO_STEPS).toBe(12);
    expect(GTAO_RINGS).toBe(GTAO_STEPS);
    for (let d = 0; d < GTAO_DIRECTIONS; d++) {
      const off = gtaoStepOffset(d);
      expect(off).toBeGreaterThanOrEqual(0);
      expect(off).toBeLessThan(1);
      let prev = 0;
      for (let s = 0; s < GTAO_STEPS; s++) {
        const dist = gtaoStepDistance(s, GTAO_STEPS, d);
        expect(dist).toBeGreaterThan(0);
        expect(dist).toBeLessThan(GTAO_RADIUS);
        expect(dist).toBeGreaterThan(prev);
        prev = dist;
      }
    }
  });

  it("visibility falls smoothly from flat horizon to wall", () => {
    expect(gtaoVisibility(0)).toBe(1);
    expect(gtaoVisibility(Math.PI / 2)).toBeCloseTo(0.15, 6);
    expect(gtaoVisibility(Math.PI / 4)).toBeCloseTo(1 - 0.85 * Math.SQRT1_2, 6);
    expect(gtaoVisibility(10)).toBeCloseTo(0.15, 6); // clamped
    expect(gtaoVisibility(-1)).toBe(1); // clamped
  });

  it("ambient is the mean visibility; empty is fully open", () => {
    expect(gtaoAmbient([])).toBe(1);
    expect(gtaoAmbient([0, 0])).toBe(1);
    expect(gtaoAmbient([Math.PI / 2])).toBeCloseTo(0.15, 6);
    expect(gtaoAmbient([0, Math.PI / 2])).toBeCloseTo(0.575, 6);
  });

  it("curve darkens occluded pixels, never below the intensity floor", () => {
    expect(gtaoCurve(1)).toBe(1);
    expect(gtaoCurve(0)).toBeCloseTo(1 - GTAO_INTENSITY, 6);
    expect(gtaoCurve(0.5)).toBeLessThan(1);
    expect(gtaoCurve(0.5)).toBeGreaterThan(gtaoCurve(0));
    expect(gtaoCurve(2)).toBe(1);
    expect(GTAO_DIRECTIONS).toBe(16);
    expect(GTAO_STEPS).toBe(12);
    expect(GTAO_RINGS).toBe(GTAO_STEPS);
    expect(GTAO_RADIUS).toBe(0.6);
    expect(GTAO_BIAS).toBe(0.01); // world units, not NDC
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
