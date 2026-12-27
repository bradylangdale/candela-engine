/**
 * M2-5 offline light-bake (#146): static irradiance + shadow data,
 * baked once (build-time / first-load, cached), consumed by the demo
 * with no runtime solve.
 *
 * Inputs (from M2-1…M2-4):
 *   - radiance sampler (the #42 equirect / IBL env source)
 *   - manually placed probe positions (#143; SH2 bake via `bakeProbe`)
 *   - key-light near/far (#144 CSM splits, PCF bias, resolution)
 *
 * Output:
 *   - `BakeManifest` (versioned JSON): version, probe/cascade counts
 *     and caps, CSM splits, bias, resolution, lightmap geometry,
 *     payload byte length and an FNV-1a checksum over the payload.
 *   - binary `payload` (Uint8Array): per probe, position as 3×float32
 *     LE followed by 27 half-float coefficients (54 bytes, the
 *     `PROBE_BYTES` layout); then the lightmap as float32 RGB texels
 *     (up-facing irradiance from the nearest probe per texel).
 *
 * Load validation is loud by name: missing manifest/payload, bad
 * version, truncated payload, checksum mismatch, probe count over
 * cap, cascade count != splits-1, non-increasing splits, and
 * non-finite coefficients all throw — never silently black.
 *
 * Caps enforced at bake time are the locked engine constants
 * (`PROBE_CAP` 2048, `CASCADE_COUNT` 6 — Brady #141 option B), not
 * the stale 1024/4 defaults that predate #143/#144.
 */

import {
  CASCADE_COUNT,
  CSM_BIAS,
  CSM_FAR,
  CSM_NEAR,
  CSM_RESOLUTION,
  cascadeSplits,
} from "./csm";
import type { Vec3 } from "./math";
import {
  bakeProbe,
  createProbe,
  fromHalfFloat,
  PROBE_CAP,
  ProbeSet,
  SH2_COEFFS,
  sampleSH2,
  toHalfFloat,
} from "./probes";

/** Bake format version. Bump on any payload-layout change. */
export const BAKE_VERSION = 1;
/** Probe cap enforced at bake time (locked `PROBE_CAP`). */
export const BAKE_PROBE_CAP = PROBE_CAP;
/** Cascade count enforced at bake time (locked `CASCADE_COUNT`). */
export const BAKE_CASCADE_COUNT = CASCADE_COUNT;
/** Default lightmap grid (texels per side) baked over the ground. */
export const BAKE_LIGHTMAP_SIZE = 4;
/** Ground half-extent the lightmap grid covers (matches demo ground). */
export const BAKE_LIGHTMAP_EXTENT = 4;

/** Inputs for one offline bake: radiance sampler, probe positions, light range. */
export interface BakeInput {
  /** Radiance sampler over unit directions (e.g. the IBL env). */
  radiance: (dir: Vec3) => [number, number, number];
  /** Manually placed probe positions, scene-space. */
  probePositions: Vec3[];
  /** Light-space near/far for CSM splits. Defaults: CSM_NEAR/CSM_FAR. */
  near?: number;
  far?: number;
  /** Lightmap grid side (texels). Default BAKE_LIGHTMAP_SIZE. */
  lightmapSize?: number;
}

/** Versioned JSON manifest describing a baked scene (see bakeScene). */
export interface BakeManifest {
  version: typeof BAKE_VERSION;
  probeCount: number;
  probeCap: number;
  cascadeCount: number;
  /** CSM split boundaries, length cascadeCount + 1. */
  splits: number[];
  bias: number;
  resolution: number;
  /** Lightmap section inside the payload: float32 RGB texels. */
  lightmap: { width: number; height: number; offset: number; floats: number };
  /** Total payload byte length (probes + lightmap). */
  payloadBytes: number;
  /** FNV-1a 32-bit checksum over the whole payload. */
  checksum: number;
}

/** A baked scene: manifest, binary payload, and decoded probe set. */
export interface BakeResult {
  manifest: BakeManifest;
  payload: Uint8Array;
  probes: ProbeSet;
}

/** Per-probe payload record: 3×float32 position + 27 half-floats. */
const PROBE_RECORD_BYTES = 3 * 4 + SH2_COEFFS * 3 * 2;

function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Stable cache key from probe positions + light range. */
export function bakeKey(
  probePositions: Vec3[],
  near: number,
  far: number,
): string {
  const parts = probePositions.map((p) => p.map((v) => v.toFixed(4)).join(","));
  return `bake:${BAKE_VERSION}:${near.toFixed(4)}:${far.toFixed(4)}:${parts.join("|")}`;
}

/**
 * Bake one scene: SH2 probes from `radiance`, CSM splits for the
 * key light, and a static up-facing irradiance lightmap from the
 * nearest probe per texel. Throws named errors on cap/range issues.
 */
export function bakeScene(input: BakeInput): BakeResult {
  const near = input.near ?? CSM_NEAR;
  const far = input.far ?? CSM_FAR;
  if (input.probePositions.length === 0)
    throw new Error("bake: no probe positions");
  if (input.probePositions.length > BAKE_PROBE_CAP)
    throw new Error(
      `bake: probe count ${input.probePositions.length} exceeds cap ${BAKE_PROBE_CAP}`,
    );
  const splits = cascadeSplits(near, far, BAKE_CASCADE_COUNT);
  const lightmapSize = input.lightmapSize ?? BAKE_LIGHTMAP_SIZE;
  if (lightmapSize < 1)
    throw new Error(`bake: lightmapSize ${lightmapSize} < 1`);

  const probes = new ProbeSet();
  for (const position of input.probePositions) {
    const coeffs = bakeProbe(input.radiance);
    probes.add(createProbe(position, coeffs));
  }

  // Payload: probe records, then lightmap float32 RGB texels.
  const lightmapFloats = lightmapSize * lightmapSize * 3;
  const payload = new Uint8Array(
    probes.size * PROBE_RECORD_BYTES + lightmapFloats * 4,
  );
  const view = new DataView(payload.buffer);
  let offset = 0;
  for (const probe of probes.probes) {
    for (let c = 0; c < 3; c++)
      view.setFloat32(offset + c * 4, probe.position[c] ?? 0, true);
    for (let i = 0; i < SH2_COEFFS * 3; i++)
      view.setUint16(
        offset + 12 + i * 2,
        toHalfFloat(probe.coefficients[i] ?? 0),
        true,
      );
    offset += PROBE_RECORD_BYTES;
  }
  // Lightmap: up-facing irradiance from the nearest probe per texel.
  for (let ty = 0; ty < lightmapSize; ty++) {
    for (let tx = 0; tx < lightmapSize; tx++) {
      const x =
        -BAKE_LIGHTMAP_EXTENT +
        ((tx + 0.5) / lightmapSize) * BAKE_LIGHTMAP_EXTENT * 2;
      const z =
        -BAKE_LIGHTMAP_EXTENT +
        ((ty + 0.5) / lightmapSize) * BAKE_LIGHTMAP_EXTENT * 2;
      const irr = probes.lookup([x, 0, z], [0, 1, 0]) ?? [0, 0, 0];
      for (let c = 0; c < 3; c++)
        view.setFloat32(offset + c * 4, irr[c] ?? 0, true);
      offset += 12;
    }
  }

  const manifest: BakeManifest = {
    version: BAKE_VERSION,
    probeCount: probes.size,
    probeCap: BAKE_PROBE_CAP,
    cascadeCount: BAKE_CASCADE_COUNT,
    splits,
    bias: CSM_BIAS,
    resolution: CSM_RESOLUTION,
    lightmap: {
      width: lightmapSize,
      height: lightmapSize,
      offset: probes.size * PROBE_RECORD_BYTES,
      floats: lightmapFloats,
    },
    payloadBytes: payload.length,
    checksum: fnv1a(payload),
  };
  return { manifest, payload, probes };
}

/** Validated bake decoded from a manifest + payload pair. */
export interface LoadedBake {
  manifest: BakeManifest;
  probes: ProbeSet;
  /** Lightmap texels, float32 RGB, row-major. */
  lightmap: Float32Array;
}

/**
 * Validate and decode a bake. Every failure names the field at fault:
 * missing manifest/payload, version, length, checksum, cap, cascade
 * count, split ordering, or a non-finite coefficient.
 */
export function loadBake(
  manifest: BakeManifest | null | undefined,
  payload: Uint8Array | null | undefined,
): LoadedBake {
  if (!manifest) throw new Error("bake: missing bake manifest");
  if (manifest.version !== BAKE_VERSION)
    throw new Error(`bake: unsupported version ${manifest.version}`);
  if (!payload) throw new Error("bake: missing bake payload");
  if (payload.length !== manifest.payloadBytes)
    throw new Error(
      `bake: payload length ${payload.length} != manifest ${manifest.payloadBytes}`,
    );
  if (fnv1a(payload) !== manifest.checksum)
    throw new Error("bake: checksum mismatch (corrupt payload)");
  if (manifest.probeCount > manifest.probeCap)
    throw new Error(
      `bake: probe count ${manifest.probeCount} exceeds cap ${manifest.probeCap}`,
    );
  if (manifest.cascadeCount !== manifest.splits.length - 1)
    throw new Error(
      `bake: cascade count ${manifest.cascadeCount} != splits-1 (${manifest.splits.length - 1})`,
    );
  for (let i = 1; i < manifest.splits.length; i++)
    if (!((manifest.splits[i] ?? 0) > (manifest.splits[i - 1] ?? 0)))
      throw new Error("bake: splits not strictly increasing");

  const view = new DataView(payload.buffer);
  const probes = new ProbeSet();
  for (let p = 0; p < manifest.probeCount; p++) {
    const base = p * PROBE_RECORD_BYTES;
    const position: Vec3 = [
      view.getFloat32(base, true),
      view.getFloat32(base + 4, true),
      view.getFloat32(base + 8, true),
    ];
    const coeffs = new Float32Array(SH2_COEFFS * 3);
    for (let i = 0; i < coeffs.length; i++)
      coeffs[i] = fromHalfFloat(view.getUint16(base + 12 + i * 2, true));
    for (let i = 0; i < coeffs.length; i++)
      if (!Number.isFinite(coeffs[i] ?? NaN))
        throw new Error(`bake: non-finite coefficient ${i} in probe ${p}`);
    probes.add(createProbe(position, coeffs));
  }
  const lightmap = new Float32Array(manifest.lightmap.floats);
  for (let i = 0; i < lightmap.length; i++)
    lightmap[i] = view.getFloat32(manifest.lightmap.offset + i * 4, true);
  return { manifest, probes, lightmap };
}

/** Serialize a manifest to JSON (the on-disk manifest half). */
export function manifestToJSON(manifest: BakeManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Parse a manifest from JSON, validating shape and version. */
export function parseManifestJSON(text: string): BakeManifest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("bake: manifest is not valid JSON");
  }
  const m = data as Partial<BakeManifest>;
  if (m.version !== BAKE_VERSION)
    throw new Error(`bake: unsupported version ${m.version}`);
  if (!Array.isArray(m.splits) || !m.lightmap || typeof m.checksum !== "number")
    throw new Error("bake: manifest missing splits/lightmap/checksum");
  return data as BakeManifest;
}

/** Base64-encode a payload for a JSON sidecar (`{ manifest, payloadBase64 }`). */
export function payloadToBase64(payload: Uint8Array): string {
  let binary = "";
  for (const b of payload) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Decode a base64 payload from a JSON sidecar. */
export function payloadFromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Bake through a cache: a repeat bake with the same key returns the
 * first result (identical object, `cached: true`) — bake cost is
 * paid once per scene, never per frame.
 */
export function bakeWithCache(
  cache: Map<string, BakeResult>,
  key: string,
  input: BakeInput,
): { result: BakeResult; cached: boolean } {
  const hit = cache.get(key);
  if (hit) return { result: hit, cached: true };
  const result = bakeScene(input);
  cache.set(key, result);
  return { result, cached: false };
}

export { sampleSH2 };
