// #244 S5: scene-helpers.ts is the demo-facing twin of the typed
// modules (math/probes/ssao/env) — the twin that diverged in #239.
// #240 covers cube/ground geometry; this file locks the remaining
// duplicated exports to their typed originals (or to exact
// self-consistency where no typed original exists: lookAt, invert,
// rotations, quat), so a drift in either copy reds.
import { describe, expect, it } from "vitest";
import { type CubeFace, faceToDirection } from "./env";
import { mat4Multiply, mat4Perspective, transformPoint } from "./math";
import {
  fibonacciDirections,
  fromHalfFloat as typedFromHalfFloat,
  sampleSH2 as typedSampleSH2,
  sh2Basis as typedSh2Basis,
} from "./probes";
import {
  faceDir,
  fibonacci,
  fromHalfFloat,
  invert,
  lookAt,
  modelMatrixQuat,
  multiply,
  norm,
  ortho,
  perspective,
  rotationFromQuat,
  rotationX,
  rotationY,
  rotationZ,
  SSAO_BIAS,
  SSAO_INTENSITY,
  SSAO_KERNEL_SIZE,
  SSAO_RADIUS,
  sampleSH2,
  scale,
  sh2Basis,
  ssaoKernel,
  sub,
  translation,
} from "./scene-helpers";
import {
  SSAO_BIAS as TYPED_SSAO_BIAS,
  SSAO_INTENSITY as TYPED_SSAO_INTENSITY,
  SSAO_KERNEL_SIZE as TYPED_SSAO_KERNEL_SIZE,
  SSAO_RADIUS as TYPED_SSAO_RADIUS,
  ssaoKernel as typedSsaoKernel,
} from "./ssao";

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-6) => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++)
    expect(Math.abs((a[i] ?? 0) - (b[i] ?? 0)), `index ${i}`).toBeLessThan(eps);
};

describe("scene-helpers parity with typed modules (#244 S5)", () => {
  it("multiply == mat4Multiply, perspective == mat4Perspective (GL clip)", () => {
    const a = Float32Array.from({ length: 16 }, (_, i) => Math.sin(i + 1));
    const b = Float32Array.from({ length: 16 }, (_, i) => Math.cos(i + 1));
    close(multiply(a, b), mat4Multiply(a, b));
    close(
      perspective(1.1, 16 / 9, 0.1, 100),
      mat4Perspective(1.1, 16 / 9, 0.1, 100),
    );
  });

  it("sh2Basis / sampleSH2 / fibonacci == probes originals", () => {
    for (const n of [
      [0, 1, 0],
      [0.6, 0.48, 0.64],
      [-1, 0, 0],
    ] as const) {
      close(sh2Basis(n), typedSh2Basis(n), 1e-7);
    }
    const coeffs = Float32Array.from({ length: 27 }, (_, i) => i / 10);
    close(
      sampleSH2(coeffs, [0, 1, 0]),
      typedSampleSH2(coeffs, [0, 1, 0]),
      1e-6,
    );
    const helper = fibonacci(64);
    const typed = fibonacciDirections(64);
    for (let i = 0; i < 64; i++) close(helper[i] ?? [], typed[i] ?? [], 1e-7);
  });

  it("ssao constants + kernel == ssao.ts originals", () => {
    expect(SSAO_KERNEL_SIZE).toBe(TYPED_SSAO_KERNEL_SIZE);
    expect(SSAO_RADIUS).toBe(TYPED_SSAO_RADIUS);
    expect(SSAO_BIAS).toBe(TYPED_SSAO_BIAS);
    expect(SSAO_INTENSITY).toBe(TYPED_SSAO_INTENSITY);
    close(ssaoKernel(32, [0, 1, 0]), typedSsaoKernel(32, [0, 1, 0]));
    close(
      ssaoKernel(16, [0.3, 0.9, 0.2]),
      typedSsaoKernel(16, [0.3, 0.9, 0.2]),
    );
  });

  it("fromHalfFloat == probes original across representative halves", () => {
    for (const h of [0x0000, 0x3c00, 0x4000, 0xbc00, 0x3555, 0x7bff, 0x0400]) {
      expect(fromHalfFloat(h)).toBe(typedFromHalfFloat(h));
    }
  });

  it("faceDir matches faceToDirection under per-face uv conventions", () => {
    // The helper's (u, v) texel convention vs the typed (fx, fy):
    // side faces negate both axes, top/bottom negate neither,
    // front/back negate v only. Locked per face so neither copy of
    // the cubemap convention can drift silently (#239 class).
    const flip: [number, number][] = [
      [-1, -1],
      [-1, -1],
      [1, 1],
      [1, 1],
      [1, -1],
      [1, -1],
    ];
    for (let face = 0; face < 6; face++) {
      for (const [u, v] of [
        [0, 0],
        [0.5, -0.25],
        [-0.75, 0.5],
      ] as const) {
        close(
          faceDir(face, u, v),
          faceToDirection(
            face as CubeFace,
            (flip[face]?.[0] ?? 1) * u,
            (flip[face]?.[1] ?? 1) * v,
          ),
          1e-7,
        );
      }
    }
  });
});

describe("scene-helpers self-consistency (#244 S5)", () => {
  it("sub/norm are exact", () => {
    expect(sub([3, 2, 1], [1, 1, 1])).toEqual([2, 1, 0]);
    close(norm([3, 4, 0]), [0.6, 0.8, 0]);
  });

  it("lookAt: eye maps to origin, target maps to -Z at its distance", () => {
    const eye = [3, 2, 5] as const;
    const target = [0, 1, 0] as const;
    const view = lookAt(eye, target, [0, 1, 0]);
    close(transformPoint(view, eye), [0, 0, 0], 1e-5);
    const dist = Math.hypot(3, 1, 5);
    close(transformPoint(view, target), [0, 0, -dist], 1e-5);
  });

  it("invert undoes multiply (M * M^-1 = I) and ortho maps box corners", () => {
    const m = multiply(translation(1, 2, 3), rotationY(0.7));
    const product = multiply(m, invert(m));
    for (let i = 0; i < 16; i++)
      expect(Math.abs((product[i] ?? 0) - (i % 5 === 0 ? 1 : 0))).toBeLessThan(
        1e-5,
      );
    const o = ortho(-2, 2, -1, 1, 0.5, 10);
    close(transformPoint(o, [-2, -1, -0.5]), [-1, -1, -1], 1e-6);
    close(transformPoint(o, [2, 1, -10]), [1, 1, 1], 1e-6);
  });

  it("rotations rotate the right axes; quat identity/90°-Y agree", () => {
    close(transformPoint(rotationY(Math.PI / 2), [1, 0, 0]), [0, 0, -1], 1e-6);
    close(transformPoint(rotationX(Math.PI / 2), [0, 1, 0]), [0, 0, 1], 1e-6);
    close(transformPoint(rotationZ(Math.PI / 2), [1, 0, 0]), [0, 1, 0], 1e-6);
    close(
      transformPoint(rotationFromQuat([0, 0, 0, 1]), [1, 2, 3]),
      [1, 2, 3],
      1e-6,
    );
    const s = Math.SQRT1_2;
    close(
      transformPoint(rotationFromQuat([0, s, 0, s]), [1, 0, 0]),
      transformPoint(rotationY(Math.PI / 2), [1, 0, 0]),
      1e-6,
    );
  });

  it("translation/scale/modelMatrixQuat compose as T * R * S", () => {
    close(transformPoint(translation(1, 2, 3), [4, 5, 6]), [5, 7, 9]);
    close(transformPoint(scale(2, 3, 4), [1, 1, 1]), [2, 3, 4]);
    const m = modelMatrixQuat([10, 0, 0], [0, 0, 0, 1], [2, 2, 2]);
    close(transformPoint(m, [1, 0, 0]), [12, 0, 0], 1e-6);
  });
});
