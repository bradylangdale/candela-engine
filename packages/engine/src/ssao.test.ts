import { describe, expect, it } from "vitest";
import {
  SSAO_BIAS,
  SSAO_INTENSITY,
  SSAO_KERNEL_SIZE,
  SSAO_RADIUS,
  ssaoCurve,
  ssaoKernel,
  ssaoOcclusion,
} from "./ssao";

describe("M2-4 SSAO (#145) — kernel + occlusion reference", () => {
  it("kernel is deterministic, unit length, upper hemisphere about up", () => {
    const a = ssaoKernel(SSAO_KERNEL_SIZE, [0, 1, 0]);
    const b = ssaoKernel(SSAO_KERNEL_SIZE, [0, 1, 0]);
    expect(a).toEqual(b);
    expect(a.length).toBe(SSAO_KERNEL_SIZE * 3);
    for (let i = 0; i < SSAO_KERNEL_SIZE; i++) {
      const [x, y, z] = [a[i * 3] ?? 0, a[i * 3 + 1] ?? 0, a[i * 3 + 2] ?? 0];
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 6);
      expect(y).toBeGreaterThanOrEqual(0); // hemisphere about +Y
    }
  });

  it("kernel re-aims onto a view-space up vector", () => {
    const up: [number, number, number] = [0.3, 0.9, -0.2];
    const k = ssaoKernel(16, up);
    for (let i = 0; i < 16; i++) {
      const d =
        (k[i * 3] ?? 0) * up[0] +
        (k[i * 3 + 1] ?? 0) * up[1] +
        (k[i * 3 + 2] ?? 0) * up[2];
      expect(d).toBeGreaterThanOrEqual(-1e-6);
    }
  });

  it("rejects zero count and zero up", () => {
    expect(() => ssaoKernel(0, [0, 1, 0])).toThrow("count must be > 0");
    expect(() => ssaoKernel(4, [0, 0, 0])).toThrow("zero up vector");
  });

  it("occlusion: no hits = open, all hits = occluded", () => {
    expect(ssaoOcclusion(0, SSAO_KERNEL_SIZE)).toBe(1);
    expect(ssaoOcclusion(SSAO_KERNEL_SIZE, SSAO_KERNEL_SIZE)).toBe(0);
    expect(ssaoOcclusion(16, SSAO_KERNEL_SIZE)).toBeCloseTo(0.5, 6);
    expect(() => ssaoOcclusion(33, SSAO_KERNEL_SIZE)).toThrow("outside");
    expect(() => ssaoOcclusion(0, 0)).toThrow("total must be > 0");
  });

  it("curve darkens occluded pixels, never below the intensity floor", () => {
    expect(ssaoCurve(1)).toBe(1);
    expect(ssaoCurve(0)).toBeCloseTo(1 - SSAO_INTENSITY, 6);
    expect(ssaoCurve(0.5)).toBeLessThan(1);
    expect(ssaoCurve(0.5)).toBeGreaterThan(ssaoCurve(0));
    expect(ssaoCurve(2)).toBe(1); // clamped
    // Exact reference constants (#244 S8: >0 was vacuous; these are
    // mirrored in scene-helpers and locked there by parity test).
    expect(SSAO_KERNEL_SIZE).toBe(32);
    expect(SSAO_RADIUS).toBe(0.6);
    expect(SSAO_BIAS).toBe(0.002);
    expect(SSAO_INTENSITY).toBe(0.85);
  });
});
