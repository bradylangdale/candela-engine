import { describe, expect, it } from "vitest";
import {
  BAKE_CASCADE_COUNT,
  BAKE_PROBE_CAP,
  bakeKey,
  bakeScene,
  bakeWithCache,
  loadBake,
  manifestToJSON,
  parseManifestJSON,
  payloadFromBase64,
  payloadToBase64,
} from "./bake";
import { CASCADE_COUNT, cascadeSplits } from "./csm";
import { PROBE_CAP } from "./probes";

const constantRadiance = () => [1, 1, 1] as [number, number, number];
const gradientRadiance = (dir: readonly [number, number, number]) =>
  [
    2 * Math.max(0, dir[1]),
    1.2 * Math.max(0, dir[1]),
    0.6 * Math.max(0, dir[1]),
  ] as [number, number, number];

describe("M2-5 bake (#146) — offline irradiance + shadow data", () => {
  it("locks caps to the merged engine constants (2048 / 6)", () => {
    expect(BAKE_PROBE_CAP).toBe(PROBE_CAP);
    expect(BAKE_PROBE_CAP).toBe(2048);
    expect(BAKE_CASCADE_COUNT).toBe(CASCADE_COUNT);
    expect(BAKE_CASCADE_COUNT).toBe(6);
  });

  it("bakes probes whose up-facing irradiance beats down-facing", () => {
    const { manifest, probes } = bakeScene({
      radiance: gradientRadiance,
      probePositions: [[0, 0, 0]],
    });
    expect(manifest.version).toBe(1);
    expect(manifest.probeCount).toBe(1);
    expect(manifest.cascadeCount).toBe(6);
    expect(manifest.splits).toEqual(cascadeSplits(0.1, 30, 6));
    const up = probes.lookup([0, 0, 0], [0, 1, 0]) ?? [0, 0, 0];
    const down = probes.lookup([0, 0, 0], [0, -1, 0]) ?? [0, 0, 0];
    expect(up[0]).toBeGreaterThan(down[0] * 3);
    expect(up[1]).toBeGreaterThan(down[1] * 3);
  });

  it("constant radiance bakes to π irradiance on every probe", () => {
    const { probes } = bakeScene({
      radiance: constantRadiance,
      probePositions: [
        [0, 0, 0],
        [2, 0, 0],
      ],
    });
    for (const p of probes.probes) {
      const irr = probes.lookup(p.position, [0, 1, 0]) ?? [0, 0, 0];
      for (const c of irr) expect(c).toBeCloseTo(Math.PI, 1);
    }
  });

  it("rejects too many probes and degenerate ranges by name", () => {
    expect(() =>
      bakeScene({
        radiance: constantRadiance,
        probePositions: Array.from(
          { length: BAKE_PROBE_CAP + 1 },
          (_, i) => [i, 0, 0] as [number, number, number],
        ),
      }),
    ).toThrow(
      `bake: probe count ${BAKE_PROBE_CAP + 1} exceeds cap ${BAKE_PROBE_CAP}`,
    );
    expect(() =>
      bakeScene({
        radiance: constantRadiance,
        probePositions: [[0, 0, 0]],
        near: 30,
        far: 0.1,
      }),
    ).toThrow(/cascadeSplits/);
    expect(() =>
      bakeScene({ radiance: constantRadiance, probePositions: [] }),
    ).toThrow("bake: no probe positions");
  });

  it("roundtrip: loadBake decodes probes + lightmap from the payload", () => {
    const baked = bakeScene({
      radiance: gradientRadiance,
      probePositions: [
        [0, 0, 0],
        [1, 0, 0],
      ],
    });
    const loaded = loadBake(baked.manifest, baked.payload);
    expect(loaded.probes.size).toBe(2);
    expect(loaded.lightmap.length).toBe(4 * 4 * 3);
    const up = loaded.probes.lookup([0, 0, 0], [0, 1, 0]) ?? [0, 0, 0];
    expect(up[0]).toBeGreaterThan(0);
    // Lightmap texels are finite and positive (up-facing irradiance).
    for (const v of loaded.lightmap) expect(v).toBeGreaterThan(0);
  });

  it("load fails loudly: missing, version, length, checksum, cap, splits", () => {
    const baked = bakeScene({
      radiance: constantRadiance,
      probePositions: [[0, 0, 0]],
    });
    expect(() => loadBake(undefined, baked.payload)).toThrow(
      "bake: missing bake manifest",
    );
    expect(() => loadBake(baked.manifest, undefined)).toThrow(
      "bake: missing bake payload",
    );
    expect(() =>
      loadBake({ ...baked.manifest, version: 99 as 1 }, baked.payload),
    ).toThrow("bake: unsupported version 99");
    expect(() => loadBake(baked.manifest, baked.payload.slice(0, -1))).toThrow(
      /payload length/,
    );
    const flipped = baked.payload.slice();
    flipped[20] = (flipped[20] ?? 0) ^ 0xff;
    expect(() => loadBake(baked.manifest, flipped)).toThrow(
      "bake: checksum mismatch (corrupt payload)",
    );
    expect(() =>
      loadBake({ ...baked.manifest, probeCount: 99999 }, baked.payload),
    ).toThrow(/probe count 99999 exceeds cap/);
    expect(() =>
      loadBake({ ...baked.manifest, splits: [0.1, 0.1, 30] }, baked.payload),
    ).toThrow(/cascade count 6 != splits-1/);
  });

  it("JSON manifest + base64 payload sidecar roundtrip", () => {
    const baked = bakeScene({
      radiance: constantRadiance,
      probePositions: [[0, 0, 0]],
    });
    const parsed = parseManifestJSON(manifestToJSON(baked.manifest));
    expect(parsed.checksum).toBe(baked.manifest.checksum);
    const loaded = loadBake(
      parsed,
      payloadFromBase64(payloadToBase64(baked.payload)),
    );
    expect(loaded.probes.size).toBe(1);
    expect(() => parseManifestJSON("not json")).toThrow(
      "bake: manifest is not valid JSON",
    );
    expect(() =>
      parseManifestJSON(JSON.stringify({ ...baked.manifest, version: 2 })),
    ).toThrow("bake: unsupported version 2");
  });

  it("bakeWithCache pays the bake cost once per key", () => {
    const cache = new Map<string, ReturnType<typeof bakeScene>>();
    const input = {
      radiance: constantRadiance,
      probePositions: [[0, 0, 0]] as [number, number, number][],
    };
    const key = bakeKey(input.probePositions, 0.1, 30);
    const first = bakeWithCache(cache, key, input);
    const second = bakeWithCache(cache, key, input);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.result).toBe(first.result);
    expect(cache.size).toBe(1);
  });
});
