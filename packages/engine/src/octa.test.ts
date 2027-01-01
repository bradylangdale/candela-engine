import { describe, expect, it } from "vitest";
import {
  buildOctahedralRayResults,
  OCTA_BINS,
  OCTA_GPU_BINS,
  OCTA_GPU_MAX_PROBES,
  OCTA_GPU_RES,
  OCTA_MAX_BYTES,
  OCTA_MAX_PROBES,
  OCTA_RAY_RESULT_FLOATS,
  OCTA_RAYS_PER_PROBE,
  OCTA_UPDATE_MAX,
  OCTA_UPDATE_MIN,
  OctahedralCache,
  OctahedralUpdatePlanner,
  octaCacheBytes,
  octaChebyshevWeight,
  octaGpuCacheBytes,
  octaGpuProbeUpdateWgsl,
  octahedralBin,
  octahedralBudgetReport,
  octahedralComputeDispatch,
  octahedralProbeUpdateWgsl,
  octaWithinBudget,
  packOctaGpuBoxes,
  packOctaGpuParams,
  reduceOctahedralRayResults,
  retraceOctahedralProbe,
  updateOctahedralBatch,
} from "./octa";
import { bakeSDF, type SDFInstance } from "./sdf";

describe("#318 octahedral radiance cache (slice 1)", () => {
  it("binning is deterministic and scale-invariant", () => {
    const a = octahedralBin([1, 0.5, -0.25]);
    expect(octahedralBin([1, 0.5, -0.25])).toBe(a);
    expect(octahedralBin([10, 5, -2.5])).toBe(a);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(OCTA_BINS);
  });

  it("axis directions land in distinct bins, poles do not collide with equator", () => {
    const dirs: Array<readonly [number, number, number]> = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    const bins = dirs.map((d) => octahedralBin(d));
    expect(new Set(bins).size).toBe(dirs.length);
  });

  it("back-hemisphere fold is continuous across the equator", () => {
    const pairs: Array<
      [readonly [number, number, number], readonly [number, number, number]]
    > = [
      [
        [1, 0, 0.1],
        [1, 0, -0.1],
      ],
      [
        [0.9, 0.1, 0.1],
        [0.9, 0.1, -0.1],
      ],
      [
        [-0.9, 0.1, 0.1],
        [-0.9, 0.1, -0.1],
      ],
      [
        [0.1, -0.9, 0.1],
        [0.1, -0.9, -0.1],
      ],
    ];
    for (const [front, back] of pairs) {
      expect(octahedralBin(back)).toBe(octahedralBin(front));
    }
    // [1,0,-0.1] must land in the front bin 11, not the transposed 14.
    expect(octahedralBin([1, 0, -0.1])).toBe(11);
  });

  it("off-axis equator crossings keep the same bin (±0.001 in z)", () => {
    // The near-axis pairs above mask the fold error: the raw-unit fold
    // jumps bins for off-axis directions. Folding the L1-projected p
    // keeps front/back in the same bin.
    const pairs: Array<
      [readonly [number, number, number], readonly [number, number, number]]
    > = [
      [
        [0.5, 0.6, 0.001],
        [0.5, 0.6, -0.001],
      ],
      [
        [-0.6, 0.5, 0.001],
        [-0.6, 0.5, -0.001],
      ],
      [
        [0.7, -0.4, 0.001],
        [0.7, -0.4, -0.001],
      ],
      [
        [-0.4, -0.8, 0.001],
        [-0.4, -0.8, -0.001],
      ],
    ];
    for (const [front, back] of pairs) {
      expect(octahedralBin(back)).toBe(octahedralBin(front));
    }
  });

  it("octaWithinBudget is a predicate: invalid input returns false", () => {
    expect(octaWithinBudget(-1)).toBe(false);
    expect(octaWithinBudget(1.5)).toBe(false);
    expect(octaWithinBudget(Number.NaN)).toBe(false);
    expect(octaWithinBudget(0)).toBe(true);
  });

  it("non-finite direction throws instead of silently returning a NaN bin", () => {
    expect(() => octahedralBin([Infinity, 0, 0])).toThrow(/non-finite/);
    expect(() => octahedralBin([0, -Infinity, 0])).toThrow(/non-finite/);
    expect(() => octahedralBin([0, 0, Number.NaN])).toThrow(/non-finite/);
  });

  it("zero direction throws", () => {
    expect(() => octahedralBin([0, 0, 0])).toThrow(/zero/);
  });

  it("Chebyshev weight is 1 inside the mean and decays beyond it", () => {
    expect(octaChebyshevWeight(2, 0.5, 1)).toBe(1);
    expect(octaChebyshevWeight(2, 0.5, 2)).toBe(1);
    const far = octaChebyshevWeight(2, 0.5, 4);
    expect(far).toBeLessThan(1);
    expect(far).toBeGreaterThan(0);
    // Larger variance keeps more visibility at the same distance.
    expect(octaChebyshevWeight(2, 2, 4)).toBeGreaterThan(far);
    // Absent sentinel: no attenuation.
    expect(octaChebyshevWeight(-1, 0, 100)).toBe(1);
  });

  it("Chebyshev weight is guarded: negative variance clamps, non-finite returns 0", () => {
    // var < 0 unclamped gives weight > 1 (var/(var+diff^2) with var=-4).
    expect(octaChebyshevWeight(2, -4, 3)).toBe(0);
    expect(octaChebyshevWeight(2, 0, 3)).toBe(0);
    expect(octaChebyshevWeight(Number.NaN, 0.5, 3)).toBe(0);
    expect(octaChebyshevWeight(2, Number.NaN, 3)).toBe(0);
    expect(octaChebyshevWeight(2, 0.5, Number.NaN)).toBe(0);
    expect(octaChebyshevWeight(2, 0.5, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("store rejects non-finite radiance/moments and negative variance", () => {
    const cache = new OctahedralCache(2);
    expect(() => cache.store(0, [0, 0, 1], [Number.NaN, 1, 1], 1, 0)).toThrow(
      /non-finite/,
    );
    expect(() => cache.store(0, [0, 0, 1], [1, 1, 1], Number.NaN, 0)).toThrow(
      /non-finite/,
    );
    expect(() =>
      cache.store(0, [0, 0, 1], [1, 1, 1], 1, Number.POSITIVE_INFINITY),
    ).toThrow(/non-finite/);
    expect(() => cache.store(0, [0, 0, 1], [1, 1, 1], 1, -1)).toThrow(/>= 0/);
  });

  it("sample rejects non-finite or negative dist", () => {
    const cache = new OctahedralCache(2);
    expect(() => cache.sample(0, [0, 0, 1], Number.NaN)).toThrow(/dist/);
    expect(() => cache.sample(0, [0, 0, 1], -1)).toThrow(/dist/);
    expect(() => cache.sample(0, [0, 0, 1], Number.POSITIVE_INFINITY)).toThrow(
      /dist/,
    );
  });

  it("store/sample round-trips radiance, attenuated by Chebyshev distance", () => {
    const cache = new OctahedralCache(4);
    cache.store(1, [0, 0, 1], [2, 1, 0.5], 3, 1);
    expect(cache.sample(1, [0, 0, 1], 1)).toEqual([2, 1, 0.5]);
    const attenuated = cache.sample(1, [0, 0, 1], 5);
    expect(attenuated[0]).toBeLessThan(2);
    expect(attenuated[1]).toBeLessThan(1);
    // Unwritten probe/bin reads black.
    expect(cache.sample(2, [0, 0, 1], 1)).toEqual([0, 0, 0]);
  });

  it("non-integer probe index throws in store and sample instead of silently no-oping", () => {
    const cache = new OctahedralCache(2);
    expect(() => cache.store(1.5, [1, 0, 0], [9, 9, 9], 1, 0)).toThrow(
      /out of range/,
    );
    expect(() => cache.store(Number.NaN, [1, 0, 0], [9, 9, 9], 1, 0)).toThrow(
      /out of range/,
    );
    expect(() => cache.sample(1.5, [1, 0, 0], 1)).toThrow(/out of range/);
    expect(() => cache.sample(Number.NaN, [1, 0, 0], 1)).toThrow(
      /out of range/,
    );
  });

  it("constructor rejects out-of-range probes and over-budget counts", () => {
    expect(() => new OctahedralCache(0)).toThrow(/positive/);
    expect(() => new OctahedralCache(OCTA_MAX_PROBES + 1)).toThrow(/budget/);
    const cache = new OctahedralCache(2);
    expect(() => cache.store(2, [1, 0, 0], [1, 1, 1], 1, 0)).toThrow(
      /out of range/,
    );
  });

  it("budget: 8192 probes fit in 8 MiB; 16384 exceeds the probe cap", () => {
    expect(octaWithinBudget(OCTA_MAX_PROBES)).toBe(true);
    expect(octaCacheBytes(OCTA_MAX_PROBES)).toBe(8192 * 16 * 5 * 4); // 2.62 MiB
    expect(octaWithinBudget(16384)).toBe(false);
    expect(octaCacheBytes(16384)).toBeGreaterThan(
      octaCacheBytes(OCTA_MAX_PROBES),
    );
  });
});

describe("#318 octahedral update planner (slice 2)", () => {
  it("acceptance budget constants are 256-512 probes/frame", () => {
    expect(OCTA_UPDATE_MIN).toBe(256);
    expect(OCTA_UPDATE_MAX).toBe(512);
  });

  it("batches round-robin and wrap at the end", () => {
    const p = new OctahedralUpdatePlanner(10);
    expect(p.nextBatch(4)).toEqual([0, 1, 2, 3]);
    expect(p.nextBatch(4)).toEqual([4, 5, 6, 7]);
    expect(p.nextBatch(4)).toEqual([8, 9, 0, 1]);
    expect(p.nextCursor).toBe(2);
  });

  it("budget is clamped to probeCount; invalid budgets throw", () => {
    const p = new OctahedralUpdatePlanner(3);
    expect(p.nextBatch(99)).toEqual([0, 1, 2]);
    expect(p.nextCursor).toBe(0);
    expect(() => p.nextBatch(0)).toThrow(/positive/);
    expect(() => p.nextBatch(1.5)).toThrow(/positive/);
    expect(() => new OctahedralUpdatePlanner(0)).toThrow(/positive/);
  });

  it("every probe is visited exactly once per full sweep", () => {
    const p = new OctahedralUpdatePlanner(7);
    const seen = [...p.nextBatch(3), ...p.nextBatch(3), ...p.nextBatch(3)];
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 0, 1]);
    expect(new Set(seen.slice(0, 7)).size).toBe(7); // full sweep, no repeats
  });
});

describe("#318 octahedral re-trace (slice 3)", () => {
  const unitBox: SDFInstance = {
    name: "unit",
    box: { center: [0, 0, 0], halfExtents: [1, 1, 1] },
    offset: [0, 0, 0],
  };
  const field = bakeSDF([unitBox], { min: [-4, -4, -4], max: [4, 4, 4] }, 16);
  const sky = (dir: readonly [number, number, number]) =>
    dir[2] > 0 ? ([0, 0.2, 1] as const) : ([0.3, 0.3, 0.3] as const);

  it("acceptance constants: 128 rays/probe, 256-512 probes/frame", () => {
    expect(OCTA_RAYS_PER_PROBE).toBe(128);
    expect(OCTA_UPDATE_MIN).toBe(256);
    expect(OCTA_UPDATE_MAX).toBe(512);
  });

  it("re-trace writes every bin from real sphere traces and samples sky-weighted", () => {
    const cache = new OctahedralCache(1);
    const cast = retraceOctahedralProbe(cache, 0, [3, 0, 0], field, sky, {
      maxDist: 4,
      rays: 128,
    });
    expect(cast).toBe(128);
    // Sample in +z (sky) vs -z (ground): +z must carry blue sky radiance.
    const up = cache.sample(0, [0, 0, 1], 0.5);
    const down = cache.sample(0, [0, 0, -1], 0.5);
    expect(up[2]).toBeGreaterThan(down[2]);
    expect(up[2]).toBeGreaterThan(0);
    expect(down[0]).toBeGreaterThan(0);
    // Hysteresis shape: re-trace is deterministic — second pass same sample.
    retraceOctahedralProbe(cache, 0, [3, 0, 0], field, sky, {
      maxDist: 4,
      rays: 128,
    });
    expect(cache.sample(0, [0, 0, 1], 0.5)).toEqual(up);
  });

  it("batch updates only the planner batch, leaves other probes untouched", () => {
    const cache = new OctahedralCache(3);
    const planner = new OctahedralUpdatePlanner(3);
    const positions: Array<readonly [number, number, number]> = [
      [3, 0, 0],
      [3, 0, 0],
      [3, 0, 0],
    ];
    const res = updateOctahedralBatch(cache, planner, positions, field, sky, {
      budget: 2,
      maxDist: 4,
      rays: 16,
    });
    expect(res.probes).toEqual([0, 1]);
    expect(res.raysTraced).toBe(32);
    expect(cache.sample(0, [0, 0, 1], 0.5)[2]).toBeGreaterThan(0);
    expect(cache.sample(2, [0, 0, 1], 0.5)).toEqual([0, 0, 0]); // untouched
  });

  it("validates budget, rays and positions instead of silently no-oping", () => {
    const cache = new OctahedralCache(2);
    const planner = new OctahedralUpdatePlanner(2);
    const positions: Array<readonly [number, number, number]> = [
      [3, 0, 0],
      [3, 0, 0],
    ];
    expect(() =>
      updateOctahedralBatch(cache, planner, positions, field, sky, {
        budget: OCTA_UPDATE_MAX + 1,
        maxDist: 4,
      }),
    ).toThrow(/budget/);
    expect(() =>
      updateOctahedralBatch(cache, planner, positions, field, sky, {
        budget: 1.5,
        maxDist: 4,
      }),
    ).toThrow(/budget/);
    expect(() =>
      updateOctahedralBatch(cache, planner, positions.slice(0, 1), field, sky, {
        budget: 1,
        maxDist: 4,
      }),
    ).toThrow(/positions/);
    expect(() =>
      retraceOctahedralProbe(cache, 0, [3, 0, 0], field, sky, {
        maxDist: 4,
        rays: 1,
      }),
    ).toThrow(/rays/);
    expect(() =>
      retraceOctahedralProbe(cache, 0, [Number.NaN, 0, 0], field, sky, {
        maxDist: 4,
      }),
    ).toThrow(/origin/);
  });
});

describe("#318 octahedral budget report (slice 4)", () => {
  it("reports 8192 probes as 2.62 MiB, within budget, 320 B/probe", () => {
    const r = octahedralBudgetReport(OCTA_MAX_PROBES);
    expect(r.probeCount).toBe(8192);
    expect(r.bytes).toBe(8192 * 16 * 5 * 4); // 2,621,440 bytes
    expect(r.bytesPerProbe).toBe(320);
    expect(r.withinBudget).toBe(true);
    expect(r.maxProbes).toBe(8192);
    expect(r.maxBytes).toBe(8 * 1024 * 1024);
  });

  it("reports the per-frame rays envelope from the 256-512 x 128 budget", () => {
    const r = octahedralBudgetReport(1024);
    expect(r.raysPerFrameMin).toBe(256 * 128);
    expect(r.raysPerFrameMax).toBe(512 * 128);
    expect(r.bytes).toBe(1024 * 320);
  });

  it("flags over-cap counts and rejects invalid input", () => {
    expect(octahedralBudgetReport(16384).withinBudget).toBe(false);
    expect(octahedralBudgetReport(0).bytes).toBe(0);
    expect(octahedralBudgetReport(0).withinBudget).toBe(true);
    expect(() => octahedralBudgetReport(1.5)).toThrow(/non-negative integer/);
    expect(() => octahedralBudgetReport(-1)).toThrow(/non-negative integer/);
  });
});

describe("#318 GPU compute probe update (slice 5)", () => {
  it("dispatches 256-512 probes at 64 probes/workgroup, 128 rays/probe", () => {
    const d256 = octahedralComputeDispatch(
      Array.from({ length: 256 }, (_, i) => i),
    );
    expect(d256.workgroupCount).toBe(4);
    expect(d256.probesPerWorkgroup).toBe(64);
    expect(d256.raysPerProbe).toBe(OCTA_RAYS_PER_PROBE);
    expect(d256.totalRays).toBe(256 * 128);
    const d512 = octahedralComputeDispatch(
      Array.from({ length: 512 }, (_, i) => i),
    );
    expect(d512.workgroupCount).toBe(8);
    expect(d512.totalRays).toBe(512 * 128);
    expect(octahedralComputeDispatch([1, 2, 3]).workgroupCount).toBe(1);
    expect(
      octahedralComputeDispatch(Array.from({ length: 65 }, (_, i) => i))
        .workgroupCount,
    ).toBe(2);
  });

  it("validates batch and rays instead of silently no-oping", () => {
    expect(() => octahedralComputeDispatch([])).toThrow(/non-empty/);
    expect(() =>
      octahedralComputeDispatch(Array.from({ length: 513 }, (_, i) => i)),
    ).toThrow(/exceeds per-frame max/);
    expect(() => octahedralComputeDispatch([1, 1])).toThrow(/duplicate probe/);
    expect(() => octahedralComputeDispatch([-1])).toThrow(
      /non-negative integer/,
    );
    expect(() => octahedralComputeDispatch([1.5])).toThrow(
      /non-negative integer/,
    );
    expect(() => octahedralComputeDispatch([0], { rays: 1 })).toThrow(
      /integer >= 2/,
    );
    expect(octahedralComputeDispatch([0], { rays: 4 }).totalRays).toBe(4);
  });

  it("WGSL mirrors the CPU cache layout and binning", () => {
    const src = octahedralProbeUpdateWgsl();
    expect(src).toContain("@compute @workgroup_size(64)");
    expect(src).toContain("fn octahedralProbeUpdateMain");
    expect(src).toContain("const RES: u32 = 4u");
    expect(src).toContain("const BINS: u32 = 16u");
    expect(src).toContain("cache[base + b * 5u + 3u] = mean");
    expect(src).toContain("cache[base + b * 5u + 4u] = variance");
    expect(src).toContain("let base = probe * (BINS * 5u);");
    // Batch-index binding: probe id from batch[gid.x], rays by
    // batch position — a batch like [1,2,3] must not emit 0,1.
    expect(src).toContain(
      "@group(0) @binding(3) var<storage, read> batch: array<u32>;",
    );
    expect(src).toContain("let probe = batch[gid.x];");
    expect(src).toContain("let idx = gid.x * params.raysPerProbe + r;");
    expect(src).not.toContain("let probe = gid.x;");
    // CPU fold parity: px<0?-1:1, not sign() (0 at zero).
    expect(src).toContain("u = (1.0 - abs(py)) * select(1.0, -1.0, px < 0.0);");
    expect(src).toContain("v = (1.0 - abs(px)) * select(1.0, -1.0, py < 0.0);");
    expect(src).not.toContain("sign(px)");
    expect(src).not.toContain("sign(py)");
  });
});

describe("#318 GPU probe update (slice 6): packed ray results + reduction", () => {
  const unitBox: SDFInstance = {
    name: "unit",
    box: { center: [0, 0, 0], halfExtents: [1, 1, 1] },
    offset: [0, 0, 0],
  };
  const field = bakeSDF([unitBox], { min: [-4, -4, -4], max: [4, 4, 4] }, 16);
  const sky = (dir: readonly [number, number, number]) =>
    dir[2] > 0 ? ([0, 0.2, 1] as const) : ([0.3, 0.3, 0.3] as const);
  const positions: Array<readonly [number, number, number]> = [
    [3, 0, 0],
    [3, 0, 0],
    [3, 0, 0],
  ];

  it("packs batch-ordered RayResults matching the WGSL struct (cursor≠0)", () => {
    const packed = buildOctahedralRayResults([1, 2], positions, field, sky, {
      maxDist: 4,
      rays: 128,
    });
    expect(packed.length).toBe(2 * 128 * OCTA_RAY_RESULT_FLOATS);
    expect(packed.length / OCTA_RAY_RESULT_FLOATS).toBe(
      octahedralComputeDispatch([1, 2]).totalRays,
    );
    let misses = 0;
    for (let i = 0; i < packed.length; i += OCTA_RAY_RESULT_FLOATS) {
      expect(packed[i + 7]).toBe(0); // pad
      const len = Math.hypot(
        packed[i] ?? 0,
        packed[i + 1] ?? 0,
        packed[i + 2] ?? 0,
      );
      expect(Math.abs(len - 1)).toBeLessThan(1e-6);
      if ((packed[i + 3] ?? 0) < 0) misses++;
    }
    // Origin 3 units out, maxDist 4: some directions miss the box.
    expect(misses).toBeGreaterThan(0);
  });

  it("reduction matches retraceOctahedralProbe exactly and leaves non-batch probes stale", () => {
    const cache = new OctahedralCache(3);
    const packed = buildOctahedralRayResults([1, 2], positions, field, sky, {
      maxDist: 4,
      rays: 128,
    });
    const reduced = reduceOctahedralRayResults(cache, [1, 2], packed, {
      maxDist: 4,
      rays: 128,
    });
    expect(reduced).toBe(2 * 128);
    const reference = new OctahedralCache(3);
    retraceOctahedralProbe(reference, 1, [3, 0, 0], field, sky, {
      maxDist: 4,
      rays: 128,
    });
    expect(cache.sample(1, [0, 0, 1], 0.5)).toEqual(
      reference.sample(1, [0, 0, 1], 0.5),
    );
    expect(cache.sample(1, [0, 0, -1], 0.5)).toEqual(
      reference.sample(1, [0, 0, -1], 0.5),
    );
    // Hysteresis: probe 0 was not in the batch — still black/unwritten.
    expect(cache.sample(0, [0, 0, 1], 0.5)).toEqual([0, 0, 0]);
    expect(cache.sample(1, [0, 0, 1], 0.5)[2]).toBeGreaterThan(0);
  });

  it("validates batch, rays, buffer length and positions", () => {
    expect(() =>
      buildOctahedralRayResults([], positions, field, sky, { maxDist: 4 }),
    ).toThrow(/non-empty/);
    expect(() =>
      buildOctahedralRayResults([1, 1], positions, field, sky, {
        maxDist: 4,
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      buildOctahedralRayResults([0], positions, field, sky, {
        maxDist: 4,
        rays: 1,
      }),
    ).toThrow(/integer >= 2/);
    expect(() =>
      buildOctahedralRayResults([0], [[Number.NaN, 0, 0]], field, sky, {
        maxDist: 4,
      }),
    ).toThrow(/position/);
    const cache = new OctahedralCache(3);
    expect(() =>
      reduceOctahedralRayResults(cache, [1], new Float32Array(8), {
        maxDist: 4,
        rays: 128,
      }),
    ).toThrow(/packed length/);
    expect(() =>
      reduceOctahedralRayResults(cache, [1, 1], new Float32Array(32), {
        maxDist: 4,
        rays: 2,
      }),
    ).toThrow(/duplicate/);
  });
});

describe("#362 octahedral hit-shading (first vertical slice)", () => {
  const unitBox: SDFInstance = {
    name: "unit",
    box: { center: [0, 0, 0], halfExtents: [1, 1, 1] },
    offset: [0, 0, 0],
  };
  const field = bakeSDF([unitBox], { min: [-4, -4, -4], max: [4, 4, 4] }, 16);
  const sky = (dir: readonly [number, number, number]) =>
    dir[2] > 0 ? ([0, 0.2, 1] as const) : ([0.3, 0.3, 0.3] as const);
  // Red wall: hits store albedo * incoming + emissive; misses keep sky.
  const redWall = (
    _p: readonly [number, number, number],
    _d: readonly [number, number, number],
    _dist: number,
  ) => ({ albedo: [1, 0.1, 0.1] as const, emissive: [0, 0, 0] as const });

  it("same-direction hits store wall albedo, misses keep sky radiance", () => {
    const plain = new OctahedralCache(1);
    retraceOctahedralProbe(plain, 0, [3, 0, 0], field, sky, {
      maxDist: 4,
      rays: 128,
    });
    const shaded = new OctahedralCache(1);
    retraceOctahedralProbe(shaded, 0, [3, 0, 0], field, sky, {
      maxDist: 4,
      rays: 128,
      hitShading: redWall,
    });
    const hitPlain = plain.sample(0, [-1, 0, 0], 0.5);
    const hitShaded = shaded.sample(0, [-1, 0, 0], 0.5);
    // Toward the box the wall must desaturate the bin (albedo R=1 keeps R, G/B drop).
    expect(hitShaded[0]).toBeCloseTo(hitPlain[0], 6);
    expect(hitShaded[1]).toBeLessThan(hitPlain[1]);
    expect(hitShaded[2]).toBeLessThan(hitPlain[2]);
    // Away from the box (miss, sky) the hit callback must not fire.
    expect(shaded.sample(0, [1, 0, 0], 0.5)).toEqual(
      plain.sample(0, [1, 0, 0], 0.5),
    );
  });

  it("packed ray results apply hit-shading only on hits", () => {
    const plain = buildOctahedralRayResults([0], [[3, 0, 0]], field, sky, {
      maxDist: 4,
      rays: 128,
    });
    const shaded = buildOctahedralRayResults([0], [[3, 0, 0]], field, sky, {
      maxDist: 4,
      rays: 128,
      hitShading: redWall,
    });
    let hitDiff = 0;
    let missDiff = 0;
    for (let i = 0; i < plain.length; i += OCTA_RAY_RESULT_FLOATS) {
      const dist = plain[i + 3] ?? 0;
      const d =
        Math.abs((plain[i + 4] ?? 0) - (shaded[i + 4] ?? 0)) +
        Math.abs((plain[i + 5] ?? 0) - (shaded[i + 5] ?? 0)) +
        Math.abs((plain[i + 6] ?? 0) - (shaded[i + 6] ?? 0));
      if (dist >= 0) hitDiff += d;
      else missDiff += d;
    }
    expect(hitDiff).toBeGreaterThan(0);
    expect(missDiff).toBe(0);
  });

  it("hit-shading validates finite albedo/emissive", () => {
    const cache = new OctahedralCache(1);
    expect(() =>
      retraceOctahedralProbe(cache, 0, [3, 0, 0], field, sky, {
        maxDist: 4,
        rays: 128,
        hitShading: () => ({ albedo: [Number.NaN, 0, 0] as const }),
      }),
    ).toThrow(/hitShading/);
  });
});

describe("#416 octa GPU dispatch (RES 8, analytic boxes, hit shading)", () => {
  it("GPU form is RES 8 and probe cap keeps cache in 8 MiB", () => {
    expect(OCTA_GPU_RES).toBe(8);
    expect(OCTA_GPU_BINS).toBe(64);
    expect(octaGpuCacheBytes(OCTA_GPU_MAX_PROBES)).toBeLessThanOrEqual(
      OCTA_MAX_BYTES,
    );
    expect(octaGpuCacheBytes(OCTA_GPU_MAX_PROBES + 1)).toBeGreaterThan(
      OCTA_MAX_BYTES,
    );
    expect(octaGpuCacheBytes(384)).toBe(384 * 64 * 5 * 4);
  });

  it("packs boxes and params in the shader layout", () => {
    const boxes = packOctaGpuBoxes([
      { min: [-2, 0, -2], max: [-1.9, 3, 2], albedo: [0.75, 0.06, 0.06] },
    ]);
    expect(boxes.length).toBe(16);
    expect([...boxes.slice(0, 3)]).toEqual([-2, 0, -2]);
    expect([...boxes.slice(8, 11)]).toEqual([
      expect.closeTo(0.75),
      expect.closeTo(0.06),
      expect.closeTo(0.06),
    ]);
    expect(() =>
      packOctaGpuBoxes([{ min: [0, 0, 0], max: [0, 1, 1], albedo: [1, 1, 1] }]),
    ).toThrow(/max must exceed min/);
    const params = packOctaGpuParams({
      origin: [-1.75, 0.25, -1.75],
      spacing: [0.5, 0.5, 0.5],
      dims: [8, 6, 8],
      probeCount: 384,
      lightPosition: [0, 2.55, 0.6],
      lightColor: [1, 1, 1],
      lightIntensity: 1.05,
      sky: [0.02, 0.03, 0.05],
      intensity: 1.4,
      rays: 128,
      maxDist: 12,
      boxCount: 8,
    });
    expect(params.length).toBe(28);
    expect(params[3]).toBeCloseTo(1.4); // origin.w intensity
    expect(params[7]).toBe(384); // spacing.w probeCount
    expect(params[11]).toBe(128); // dims.w rays
    expect(params[23]).toBe(8); // sky.w boxCount
  });

  it("WGSL traces boxes and shades hits by albedo in-shader", () => {
    const src = octaGpuProbeUpdateWgsl();
    expect(src).toContain("@compute");
    expect(src).toContain("fn octaGpuProbeUpdateMain");
    expect(src).toContain("boxes[bi]");
    expect(src).toContain("bestAlbedo * octa.lightColor.xyz");
    expect(src).toContain("array<u32, 64>");
    expect(src).not.toContain("RayResult");
  });
});
