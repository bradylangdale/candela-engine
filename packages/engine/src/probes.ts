/**
 * M2-2 light probes (#143): second-order spherical harmonics (SH2),
 * manually placed, baked offline — no runtime GI solve, no dynamic
 * probes (Tier 0/1 per docs/SCOPE.md; dynamic probes are Tier 1
 * stretch only if the bake proves out).
 *
 * Pipeline:
 *   radiance sampler (offline, e.g. the #42 equirect source)
 *     -> `bakeProbe()` projects it onto the SH2 basis by least squares
 *        against the cosine-hemisphere irradiance integral
 *     -> `LightProbe` { position, coefficients[9 x RGB] } stored as
 *        half-floats (~54 bytes/probe: 9 coefficients x 3 channels x
 *        2 bytes) in a `ProbeSet`
 *     -> `ProbeSet.lookup()` picks the nearest probe and evaluates
 *        `sampleSH2()` — view-independent, no per-frame solve.
 *
 * The GPU side mirrors this in `shaders.ts` (`CANDELA_PROBES`,
 * `probeIrradiance()`): same basis, same coefficient order, same
 * `(1 - metalness) * baseColor / PI * irradiance` diffuse term.
 * Basis order (real SH, Condon–Shortley, standard normalisation):
 *   0: Y00, 1: Y1-1 (y), 2: Y10 (z), 3: Y11 (x),
 *   4: Y2^2 (x²−y²), 5: Y2^-2 (xy), 6: Y2^1 (zx), 7: Y2^-1 (yz),
 *   8: Y2^0 (3z²−1)
 */

import type { Vec3 } from "./math";

/** Hard cap on probes per scene (#143 acceptance). */
export const PROBE_CAP = 2048;
/** SH2 coefficients per probe (per channel). */
export const SH2_COEFFS = 9;
/** Bytes per probe as half-floats: 9 coefficients x 3 channels x 2 bytes. */
export const PROBE_BYTES = SH2_COEFFS * 3 * 2;

const SQRT_1_4PI = 0.28209479; // √(1/4π)
const SQRT_3_4PI = 0.48860252; // √(3/4π)
const Y2_M2 = 1.158825; // 3·√(15/32π)
const Y2_M1 = 2.31765; // 3·√(15/8π)
const Y2_0 = 0.15769568; // √(5/16π)/2

/** SH2 basis at unit direction `n` (9 values, order above). */
export function sh2Basis(n: Vec3): Float32Array {
  const [x, y, z] = n;
  return new Float32Array([
    SQRT_1_4PI,
    SQRT_3_4PI * y,
    SQRT_3_4PI * z,
    SQRT_3_4PI * x,
    Y2_M2 * (x * x - y * y),
    Y2_M1 * x * y,
    Y2_M1 * z * x,
    Y2_M1 * y * z,
    Y2_0 * (3 * z * z - 1),
  ]);
}

/** Deterministic Fibonacci-sphere directions (uniform solid angle). */
export function fibonacciDirections(count: number): Vec3[] {
  const dirs: Vec3[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    dirs.push([r * Math.cos(theta), y, r * Math.sin(theta)]);
  }
  return dirs;
}

function solveNormalEquations(a: number[][], b: number[][]): number[][] {
  // Gaussian elimination with partial pivoting, one RHS per channel.
  const n = a.length;
  const m = b[0]?.length ?? 0;
  const aug: number[][] = a.map((row, i) => [...row, ...(b[i] ?? [])]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(aug[r]?.[col] ?? 0) > Math.abs(aug[pivot]?.[col] ?? 0))
        pivot = r;
    }
    if (Math.abs(aug[pivot]?.[col] ?? 0) < 1e-12)
      throw new Error(`bakeProbe: singular normal equations at ${col}`);
    const pivotRow = aug[pivot];
    aug[pivot] = aug[col] ?? [];
    aug[col] = pivotRow ?? [];
    for (let r = col + 1; r < n; r++) {
      const row = aug[r];
      const pivRow = aug[col];
      if (!row || !pivRow) continue;
      const f = (row[col] ?? 0) / (pivRow[col] ?? 1);
      for (let k = col; k < n + m; k++)
        row[k] = (row[k] ?? 0) - f * (pivRow[k] ?? 0);
    }
  }
  const x: number[][] = Array.from({ length: n }, () => new Array(m).fill(0));
  for (let c = 0; c < n; c++) {
    for (let k = n - 1; k >= 0; k--) {
      let s = aug[k]?.[n + c] ?? 0;
      for (let j = k + 1; j < n; j++)
        s -= (aug[k]?.[j] ?? 0) * (x[j]?.[c] ?? 0);
      const xk = x[k];
      if (xk) xk[c] = s / (aug[k]?.[k] ?? 1);
    }
  }
  return x;
}

/**
 * Bake one probe: project `radiance(dir)` onto SH2 so that
 * `sampleSH2(coeffs, n)` approximates the cosine-hemisphere
 * irradiance ∫ radiance(ω)·max(n·ω, 0) dω. Least squares over
 * Fibonacci evaluation normals against a Fibonacci quadrature of
 * the hemisphere integral — deterministic, no RNG.
 */
export function bakeProbe(
  radiance: (dir: Vec3) => [number, number, number],
  samples = 256,
  evalNormals = 128,
): Float32Array {
  const dirs = fibonacciDirections(samples);
  const evals = fibonacciDirections(evalNormals);
  const dOmega = (4 * Math.PI) / samples;
  // Target irradiance at each evaluation normal, per channel.
  const target: number[][] = evals.map((n) => {
    const acc = [0, 0, 0];
    for (const w of dirs) {
      const ndw = n[0] * w[0] + n[1] * w[1] + n[2] * w[2];
      if (ndw <= 0) continue;
      const l = radiance(w);
      for (let c = 0; c < 3; c++)
        acc[c] = (acc[c] ?? 0) + (l[c] ?? 0) * ndw * dOmega;
    }
    return acc;
  });
  // Normal equations: AᵀA c = Aᵀ t, A rows = basis at eval normals.
  const ata: number[][] = Array.from({ length: SH2_COEFFS }, () =>
    new Array(SH2_COEFFS).fill(0),
  );
  const atb: number[][] = Array.from({ length: SH2_COEFFS }, () =>
    new Array(3).fill(0),
  );
  for (let e = 0; e < evals.length; e++) {
    const evalNormal = evals[e];
    if (!evalNormal) continue;
    const basis = sh2Basis(evalNormal);
    for (let i = 0; i < SH2_COEFFS; i++) {
      const ataRow = ata[i];
      const atbRow = atb[i];
      if (!ataRow || !atbRow) continue;
      for (let j = 0; j < SH2_COEFFS; j++)
        ataRow[j] = (ataRow[j] ?? 0) + (basis[i] ?? 0) * (basis[j] ?? 0);
      for (let c = 0; c < 3; c++)
        atbRow[c] = (atbRow[c] ?? 0) + (basis[i] ?? 0) * (target[e]?.[c] ?? 0);
    }
  }
  const solved = solveNormalEquations(ata, atb);
  const coeffs = new Float32Array(SH2_COEFFS * 3);
  for (let i = 0; i < SH2_COEFFS; i++)
    for (let c = 0; c < 3; c++) coeffs[i * 3 + c] = solved[i]?.[c] ?? 0;
  return coeffs;
}

/** Evaluate baked SH2 coefficients as diffuse irradiance for normal `n`. */
export function sampleSH2(
  coeffs: Float32Array,
  n: Vec3,
): [number, number, number] {
  if (coeffs.length !== SH2_COEFFS * 3)
    throw new Error(
      `sampleSH2: need ${SH2_COEFFS * 3} coefficients, got ${coeffs.length}`,
    );
  const len = Math.hypot(n[0], n[1], n[2]);
  if (len === 0) throw new Error("sampleSH2: zero normal");
  const basis = sh2Basis([n[0] / len, n[1] / len, n[2] / len]);
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < SH2_COEFFS; i++)
    for (let c = 0; c < 3; c++)
      out[c] = (out[c] ?? 0) + (coeffs[i * 3 + c] ?? 0) * (basis[i] ?? 0);
  return out;
}

/** Float32 -> IEEE 754 half-float bits. */
export function toHalfFloat(value: number): number {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  const bits = new Uint32Array(buffer)[0] ?? 0;
  const sign = (bits >> 16) & 0x8000;
  const exp = ((bits >> 23) & 0xff) - 112;
  const frac = bits & 0x7fffff;
  if (exp <= 0) return sign; // underflow -> signed zero (probe data is O(1))
  if (exp >= 31) return sign | 0x7c00; // overflow -> infinity
  return sign | (exp << 10) | (frac >> 13);
}

/** IEEE 754 half-float bits -> Float32. */
export function fromHalfFloat(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exp = (half >> 10) & 0x1f;
  const frac = half & 0x3ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return sign * (frac ? NaN : Infinity);
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

/** One light probe: manual placement + baked SH2 (9 x RGB, half-float storage). */
export interface LightProbe {
  /** Scene-space position, authored manually (scene-side list). */
  position: Vec3;
  /** 27 floats, SH2 coefficient order from `sh2Basis`, stored half-float. */
  coefficients: Float32Array;
}

/** Create a probe, storing coefficients as half-floats (~54 bytes/probe). */
export function createProbe(position: Vec3, coeffs: Float32Array): LightProbe {
  if (coeffs.length !== SH2_COEFFS * 3)
    throw new Error(
      `createProbe: need ${SH2_COEFFS * 3} coefficients, got ${coeffs.length}`,
    );
  const stored = new Float32Array(SH2_COEFFS * 3);
  for (let i = 0; i < stored.length; i++)
    stored[i] = fromHalfFloat(toHalfFloat(coeffs[i] ?? 0));
  return {
    position: [position[0], position[1], position[2]],
    coefficients: stored,
  };
}

/** Serialized probe set: versioned JSON, half-float coefficients. */
export interface ProbeSetData {
  version: 1;
  cap: number;
  probes: { position: Vec3; coefficients: number[] }[];
}

/** Manually placed, baked SH2 probes: cap-checked set with nearest lookup. */
export class ProbeSet {
  readonly probes: LightProbe[] = [];

  /** Add a probe. Throws a named error past the ≤2048 cap. */
  add(probe: LightProbe): void {
    if (this.probes.length >= PROBE_CAP)
      throw new Error(
        `probe count ${this.probes.length + 1} exceeds cap ${PROBE_CAP}`,
      );
    this.probes.push(probe);
  }

  get size(): number {
    return this.probes.length;
  }

  /** Nearest probe to `position` (view-independent lookup). */
  nearest(position: Vec3): LightProbe | null {
    let best: LightProbe | null = null;
    let bestDist = Infinity;
    for (const p of this.probes) {
      const d =
        (p.position[0] - position[0]) ** 2 +
        (p.position[1] - position[1]) ** 2 +
        (p.position[2] - position[2]) ** 2;
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }

  /** Diffuse irradiance from the nearest probe for surface normal `n`. */
  lookup(position: Vec3, n: Vec3): [number, number, number] | null {
    const probe = this.nearest(position);
    return probe ? sampleSH2(probe.coefficients, n) : null;
  }

  toJSON(): ProbeSetData {
    return {
      version: 1,
      cap: PROBE_CAP,
      probes: this.probes.map((p) => ({
        position: [...p.position],
        coefficients: Array.from(p.coefficients),
      })),
    };
  }

  static fromJSON(data: ProbeSetData): ProbeSet {
    if (data.version !== 1)
      throw new Error(`ProbeSet.fromJSON: unsupported version ${data.version}`);
    if (data.probes.length > (data.cap ?? PROBE_CAP))
      throw new Error(
        `probe count ${data.probes.length} exceeds cap ${data.cap ?? PROBE_CAP}`,
      );
    const set = new ProbeSet();
    for (const p of data.probes)
      set.add(createProbe(p.position, new Float32Array(p.coefficients)));
    return set;
  }
}
