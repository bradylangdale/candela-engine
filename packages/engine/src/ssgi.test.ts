import { describe, expect, it } from "vitest";
import {
  SSGI_DISOCCLUSION_DEPTH,
  SSGI_EDGE_FADE_PX,
  SSGI_FRAGMENT_INTENSITY,
  SSGI_FRAGMENT_RAYS,
  SSGI_HALF_RES_SCALE,
  SSGI_RAYS,
  type SSGIProjector,
  ssgiBlend,
  ssgiBounceSample,
  ssgiComposite,
  ssgiCompute,
  ssgiConfidence,
  ssgiFeedback,
  ssgiHalfResDimensions,
  ssgiHemisphereDirections,
  ssgiMarch,
  ssgiPerspectiveProjector,
  ssgiSampleDepth,
} from "./ssgi";
import {
  SSGI_COMPOSITE_FRAG,
  SSGI_COMPOSITE_WGSL,
  SSGI_FRAG,
  SSGI_WGSL,
} from "./submission-shaders";

/** Toy projector: view x/y -> pixels at 10 px per unit, depth = -z. */
const toyProjector: SSGIProjector = {
  project: (p) => ({ x: p[0] * 10, y: p[1] * 10, depth: -p[2] }),
};

describe("#315 SSGI slice 1 — hemisphere directions", () => {
  it("are deterministic, unit length, and stay in the upper hemisphere", () => {
    const a = ssgiHemisphereDirections(SSGI_RAYS);
    const b = ssgiHemisphereDirections(SSGI_RAYS);
    expect(a).toEqual(b);
    expect(a.length).toBe(SSGI_RAYS);
    for (const d of a) {
      expect(Math.hypot(d[0], d[1], d[2])).toBeCloseTo(1, 6);
      expect(d[1]).toBeGreaterThanOrEqual(0);
    }
  });

  it("throws on non-positive count", () => {
    expect(() => ssgiHemisphereDirections(0)).toThrow("count must be > 0");
  });
});

describe("#315 SSGI — half-res dimensions", () => {
  it("halves and floors, keeping odd sizes sane", () => {
    expect(SSGI_HALF_RES_SCALE).toBe(0.5);
    expect(ssgiHalfResDimensions(1920, 1080)).toEqual([960, 540]);
    expect(ssgiHalfResDimensions(1919, 1079)).toEqual([959, 539]);
    expect(() => ssgiHalfResDimensions(1, 1)).toThrow("would be empty");
    expect(() => ssgiHalfResDimensions(0, 10)).toThrow("positive integers");
  });
});

describe("#315 SSGI — depth sampling", () => {
  it("bilinearly interpolates and reads Infinity outside / on non-finite", () => {
    const depth = new Float32Array([1, 2, 3, 4]);
    expect(ssgiSampleDepth(depth, 2, 2, 0, 0)).toBe(1);
    expect(ssgiSampleDepth(depth, 2, 2, 0.5, 0)).toBeCloseTo(1.5, 6);
    expect(ssgiSampleDepth(depth, 2, 2, 0.5, 0.5)).toBeCloseTo(2.5, 6);
    expect(ssgiSampleDepth(depth, 2, 2, 2, 0)).toBe(Number.POSITIVE_INFINITY);
    expect(ssgiSampleDepth(depth, 2, 2, -0.1, 0)).toBe(
      Number.POSITIVE_INFINITY,
    );
    const poisoned = new Float32Array([Number.NaN, 2, 3, 4]);
    expect(ssgiSampleDepth(poisoned, 2, 2, 0, 0)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe("#315 SSGI — depth march", () => {
  it("hits a plane at the sampled depth and misses along empty space", () => {
    // 21x21 half-res buffer: a wall plane at depth 5 everywhere.
    const depth = new Float32Array(21 * 21).fill(5);
    const hit = ssgiMarch(toyProjector, depth, 21, 21, [0, 0, 0], [0, 0, -1], {
      steps: 12,
      maxDist: 6,
    });
    expect(hit.hit).toBe(true);
    if (hit.hit) {
      expect(hit.distance).toBeCloseTo(5, 6);
      expect(hit.x).toBeCloseTo(0, 6);
      expect(hit.y).toBeCloseTo(0, 6);
    }
    const miss = ssgiMarch(toyProjector, depth, 21, 21, [0, 0, 0], [1, 0, 0], {
      steps: 12,
      maxDist: 6,
    });
    expect(miss.hit).toBe(false);
  });

  it("validates steps / maxDist", () => {
    const depth = new Float32Array(4);
    expect(() =>
      ssgiMarch(toyProjector, depth, 2, 2, [0, 0, 0], [0, 0, -1], { steps: 0 }),
    ).toThrow("steps must be > 0");
    expect(() =>
      ssgiMarch(toyProjector, depth, 2, 2, [0, 0, 0], [0, 0, -1], {
        maxDist: 0,
      }),
    ).toThrow("maxDist must be > 0");
  });
});

describe("#315 SSGI — confidence fade", () => {
  it("is 1 in the interior, 0 at the border, and fades on disocclusion", () => {
    const w = 32;
    const h = 32;
    expect(ssgiConfidence(16, 16, w, h, 5, 5)).toBe(1);
    expect(ssgiConfidence(0, 16, w, h, 5, 5)).toBe(0);
    expect(
      ssgiConfidence(16, 16, w, h, 5, 5 + SSGI_DISOCCLUSION_DEPTH * 2),
    ).toBe(0);
    expect(
      ssgiConfidence(16, 16, w, h, 5, 5 + SSGI_DISOCCLUSION_DEPTH / 2),
    ).toBe(1);
    // Frame 1: no previous depth — edge term only, interior stays 1.
    expect(ssgiConfidence(16, 16, w, h, 5, Number.NaN)).toBe(1);
    // Edge fade spans SSGI_EDGE_FADE_PX pixels from the border.
    expect(ssgiConfidence(SSGI_EDGE_FADE_PX, 16, w, h, 5, 5)).toBe(1);
    expect(ssgiConfidence(SSGI_EDGE_FADE_PX / 2, 16, w, h, 5, 5)).toBeCloseTo(
      0.5,
      6,
    );
  });
});

describe("#315 SSGI — blend and feedback", () => {
  it("blend at confidence 0 returns the probe term exactly; 1 adds the bounce", () => {
    expect(ssgiBlend([0.2, 0.3, 0.4], [1, 1, 1], 0)).toEqual([0.2, 0.3, 0.4]);
    expect(ssgiBlend([0.2, 0.3, 0.4], [1, 1, 1], 1)).toEqual([1.2, 1.3, 1.4]);
    expect(ssgiBlend([0.2, Number.NaN, 0.4], [1, 1, 1], 1)).toEqual([
      1.2, 1, 1.4,
    ]);
  });

  it("feedback blends history and current, and never propagates NaN", () => {
    const blended = ssgiFeedback([1, 0, 0], [0, 1, 0], 0.85);
    expect(blended[0]).toBeCloseTo(0.85, 6);
    expect(blended[1]).toBeCloseTo(0.15, 6);
    expect(blended[2]).toBe(0);
    expect(ssgiFeedback([Number.NaN, 1, 1], [0, 0, 0], 0.85)).toEqual([
      0, 0.85, 0.85,
    ]);
  });

  it("feedback converges over N frames toward the steady state, no ghosting", () => {
    let prev: [number, number, number] = [0, 0, 0];
    const current: [number, number, number] = [1, 0.5, 0];
    for (let frame = 0; frame < 50; frame++) {
      prev = ssgiFeedback(prev, current, 0.85);
      for (const v of prev) expect(Number.isFinite(v)).toBe(true);
    }
    expect(prev[0]).toBeCloseTo(1, 3);
    expect(prev[1]).toBeCloseTo(0.5, 3);
  });
});

describe("#315 SSGI — bounce sampling", () => {
  it("samples feedback bilinearly with cosine and distance falloff", () => {
    const feedback = new Float32Array(4 * 2 * 3); // width*height*3
    feedback[1 * 4 * 3 + 1 * 3] = 2; // pixel (1,1), red channel
    const s = ssgiBounceSample(feedback, 4, 2, 1, 1, 1, 0.5);
    expect(s[0]).toBeCloseTo((2 * 0.5) / 2, 6);
    expect(s[1]).toBe(0);
    expect(ssgiBounceSample(feedback, 4, 2, 99, 1, 1, 1)).toEqual([0, 0, 0]);
  });
});

describe("#315 SSGI — compute (slice 1 orchestration)", () => {
  it("adds bounce over a probe base, fades at edges, and stays finite", () => {
    const w = 20;
    const h = 20;
    const pixels = w * h;
    // Floor plane at depth 5 in the toy projector; origins on the
    // floor looking up-normal, feedback holds a red emissive source.
    const depth = new Float32Array(pixels).fill(5);
    const origins = new Float32Array(pixels * 3);
    const normals = new Float32Array(pixels * 3);
    for (let i = 0; i < pixels; i++) {
      normals[i * 3 + 1] = 1; // up normal
    }
    // Feedback holds a red emissive source over the whole frame:
    // any march hit samples red, so the centre pixel's bounce is
    // unambiguously above the probe term.
    const prevFeedback = new Float32Array(pixels * 3);
    for (let i = 0; i < pixels; i++) prevFeedback[i * 3] = 3;
    const probeTerm = new Float32Array(pixels * 3).fill(0.1);
    // Scale-1 projector: hits stay inside the 12x12 buffer (the
    // scale-10 toy projector pushes every hit out of frame).
    const computeProjector: SSGIProjector = {
      project: (p) => ({ x: p[0], y: p[1], depth: -p[2] }),
    };
    const result = ssgiCompute({
      width: w,
      height: h,
      depth,
      prevFeedback,
      origins,
      normals,
      projector: computeProjector,
      probeTerm,
      options: { rays: 16, steps: 12, maxDist: 6 },
    });
    expect(result.hits).toBeGreaterThan(0);
    for (const v of result.indirect) expect(Number.isFinite(v)).toBe(true);
    // Centre pixel: confidence 1, bounce adds red above the probe term.
    const centre = 10 * w + 10;
    expect(result.confidence[centre]).toBe(1);
    expect(result.indirect[centre * 3]).toBeGreaterThan(0.1);
    expect(result.indirect[centre * 3 + 1]).toBeCloseTo(0.1, 6);
    // Border pixel: confidence 0 -> exactly the probe term (SSGI off).
    expect(result.confidence[0]).toBe(0);
    expect(result.indirect[0]).toBeCloseTo(0.1, 6);
  });

  it("throws on undersized buffers and zero normals", () => {
    const base = {
      width: 2,
      height: 2,
      depth: new Float32Array(4).fill(5),
      origins: new Float32Array(12),
      normals: new Float32Array(12).fill(0),
      projector: toyProjector,
    };
    expect(() => ssgiCompute(base)).toThrow("normal must be non-zero");
    expect(() => ssgiCompute({ ...base, depth: new Float32Array(3) })).toThrow(
      "depth buffer too small",
    );
  });
});

describe("#315 SSGI slice 2 — perspective projector", () => {
  const fovY = Math.PI / 3; // 60 degrees
  const proj = ssgiPerspectiveProjector(21, 11, fovY);
  const tanHalf = Math.tan(fovY / 2);

  it("maps the frustum centre to the buffer centre with depth = -z", () => {
    const p = proj.project([0, 0, -5]);
    expect(p).not.toBeNull();
    expect(p!.x).toBeCloseTo((21 - 1) / 2, 6);
    expect(p!.y).toBeCloseTo((11 - 1) / 2, 6);
    expect(p!.depth).toBe(5);
  });

  it("scales by depth and flips view +y to decreasing pixel y", () => {
    const depth = 4;
    // Half the vertical frustum extent at this depth: yNdc = 0.5.
    const up = proj.project([0, 0.5 * depth * tanHalf, -depth]);
    const down = proj.project([0, -0.5 * depth * tanHalf, -depth]);
    expect(up!.y).toBeLessThan(down!.y);
    expect(up!.y).toBeCloseTo(2.25, 6);
    expect(down!.y).toBeCloseTo(7.75, 6);
    // Doubling depth halves the NDC offset (perspective, not orthographic).
    const near = proj.project([0, 0.5 * 2 * tanHalf, -2]);
    expect(near!.y).toBeCloseTo(up!.y, 6);
  });

  it("uses the buffer aspect for the horizontal frustum", () => {
    const depth = 4;
    const right = proj.project([depth * tanHalf * (21 / 11), 0, -depth]);
    expect(right).toBeNull(); // exactly on the edge: pixel width - 0.5 > width - 1
    const inside = proj.project([0.9 * depth * tanHalf * (21 / 11), 0, -depth]);
    expect(inside).not.toBeNull();
    expect(inside!.x).toBeGreaterThan((21 - 1) / 2);
  });

  it("returns null behind the camera, at z = 0, and off-frame", () => {
    expect(proj.project([0, 0, 1])).toBeNull();
    expect(proj.project([0, 0, 0])).toBeNull();
    expect(proj.project([0, 10 * tanHalf, -1])).toBeNull();
    expect(proj.project([Number.NaN, 0, -1])).toBeNull();
  });

  it("validates width, height, and fovY", () => {
    expect(() => ssgiPerspectiveProjector(0, 10, fovY)).toThrow(
      "positive integer",
    );
    expect(() => ssgiPerspectiveProjector(10, 1.5, fovY)).toThrow(
      "positive integer",
    );
    expect(() => ssgiPerspectiveProjector(10, 10, 0)).toThrow("(0, PI)");
    expect(() => ssgiPerspectiveProjector(10, 10, Math.PI)).toThrow("(0, PI)");
  });

  it("drives a march hit against a constant-depth floor", () => {
    const w = 21;
    const h = 11;
    const depth = new Float32Array(w * h).fill(5);
    // Origin at depth 4, ray forward-and-down: depth grows past the
    // floor's 5 within the march budget.
    const hit = ssgiMarch(proj, depth, w, h, [0, 0, -4], [0, -0.5, -1], {
      steps: 12,
      maxDist: 3,
    });
    expect(hit.hit).toBe(true);
    if (hit.hit) {
      expect(hit.distance).toBeGreaterThan(0);
      expect(hit.x).toBeCloseTo((w - 1) / 2, 6);
    }
    // Ray away from the floor (straight up) never reaches depth 5.
    const miss = ssgiMarch(proj, depth, w, h, [0, 0, -4], [0, 1, 0], {
      steps: 12,
      maxDist: 3,
    });
    expect(miss.hit).toBe(false);
  });
});

describe("#315 SSGI slice 3 — final-image composite", () => {
  it("returns direct exactly with a zero indirect term and no history", () => {
    const direct = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
    const { composite, deltaMean, deltaMax } = ssgiComposite(
      new Float32Array(6),
      2,
      1,
      direct,
      2,
      1,
    );
    expect([...composite]).toEqual([...direct]);
    expect(deltaMean).toBe(0);
    expect(deltaMax).toBe(0);
  });

  it("adds a constant indirect term to every full-res pixel", () => {
    const indirect = new Float32Array(6);
    for (let i = 0; i < 2; i++) {
      indirect[i * 3] = 0.2;
      indirect[i * 3 + 1] = 0.4;
      indirect[i * 3 + 2] = 0.6;
    }
    const { composite, deltaMean, deltaMax } = ssgiComposite(
      indirect,
      2,
      1,
      new Float32Array(12),
      2,
      2,
    );
    for (let px = 0; px < 4; px++) {
      expect(composite[px * 3]).toBeCloseTo(0.2, 6);
      expect(composite[px * 3 + 1]).toBeCloseTo(0.4, 6);
      expect(composite[px * 3 + 2]).toBeCloseTo(0.6, 6);
    }
    expect(deltaMean).toBeCloseTo(0.6, 6);
    expect(deltaMax).toBeCloseTo(0.6, 6);
  });

  it("upscales a 2x2 half-res gradient with left red, right green", () => {
    const indirect = new Float32Array(12);
    // Row 0: left red, right green. Row 1: same.
    for (const row of [0, 1]) {
      indirect[row * 6] = 1; // left red
      indirect[row * 6 + 3 + 1] = 1; // right green
    }
    const { composite } = ssgiComposite(
      indirect,
      2,
      2,
      new Float32Array(48),
      4,
      4,
    );
    expect(composite[0] ?? 0).toBeGreaterThan(composite[1] ?? 0);
    expect(composite[15 * 3 + 1] ?? 0).toBeGreaterThan(composite[15 * 3] ?? 0);
  });

  it("never propagates NaN/Infinity from either buffer", () => {
    const indirect = new Float32Array([
      Number.NaN,
      0.1,
      Number.POSITIVE_INFINITY,
      0,
      0,
      0,
    ]);
    const direct = new Float32Array([Number.NaN, 0.5, 0.25, 0.1, 0.2, 0.3]);
    const { composite } = ssgiComposite(indirect, 2, 1, direct, 2, 1);
    for (const v of composite) expect(Number.isFinite(v)).toBe(true);
    expect(composite[0]).toBe(0);
    expect(composite[1]).toBeCloseTo(0.6, 6);
    expect(composite[2]).toBeCloseTo(0.25, 6);
  });

  it("blends toward prevComposite with the default feedback weight", () => {
    const prev = new Float32Array([1, 1, 1, 1, 1, 1]);
    const { composite } = ssgiComposite(
      new Float32Array(6),
      2,
      1,
      new Float32Array(6),
      2,
      1,
      { prevComposite: prev },
    );
    for (const v of composite) expect(v).toBeCloseTo(0.85, 6);
  });

  it("validates dimensions and buffer sizes", () => {
    expect(() =>
      ssgiComposite(new Float32Array(12), 2, 2, new Float32Array(12), 1, 2),
    ).toThrow("full-res grid must be >= half-res grid");
    expect(() =>
      ssgiComposite(new Float32Array(3), 2, 1, new Float32Array(6), 2, 1),
    ).toThrow("indirect buffer too small");
    expect(() =>
      ssgiComposite(new Float32Array(6), 2, 1, new Float32Array(3), 2, 1),
    ).toThrow("direct buffer too small");
  });
});

describe("#414 SSGI fragment pass shader contract", () => {
  it("both lanes march 8 Fibonacci rays with history + edge confidence", () => {
    expect(SSGI_FRAGMENT_RAYS).toBe(8);
    for (const src of [SSGI_WGSL, SSGI_FRAG]) {
      expect(src).toContain("ray < 8");
      expect(src).toContain("2.39996322972865"); // golden angle
      expect(src).toContain("border / 8.0"); // edge confidence
      expect(src).toContain("disocclusion");
      expect(src).toContain("abs(hitPos.z - samplePos.z) < 0.75");
    }
    // steps=0 negative control: march loop breaks immediately.
    expect(SSGI_WGSL).toContain("if (step > steps) { break; }");
    expect(SSGI_FRAG).toContain("if (step > steps) break;");
  });

  it("composite clamps contribution to intensity (upper bound)", () => {
    expect(SSGI_FRAGMENT_INTENSITY).toBeGreaterThan(0);
    expect(SSGI_COMPOSITE_WGSL).toContain("vec3f(comp.intensity)");
    expect(SSGI_COMPOSITE_FRAG).toContain("vec3(uIntensity)");
    // Albedo modulation from receiver chromaticity, both lanes.
    expect(SSGI_COMPOSITE_WGSL).toContain("albedo * indirect");
    expect(SSGI_COMPOSITE_FRAG).toContain("albedo * indirect");
  });
});
