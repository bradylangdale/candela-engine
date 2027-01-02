/**
 * Submission-layer texture plumbing (#260): pure, lane-agnostic
 * helpers the two submission lanes share.
 *
 * A `SubmissionTexture` is RGBA8 pixel data plus a glTF-style
 * sampler. Colour-space correctness is the caller's declaration:
 * `srgb: true` marks baseColor/emissive (decoded by the lane);
 * metallicRoughness/normal/occlusion stay linear. `generateMipChain`
 * box-averages the base image so both lanes can upload every level
 * (WebGL2 `generateMipmap` is not used — explicit levels keep the
 * WebGPU and WebGL2 paths identical). For `srgb` sources the average
 * is taken in linear space and re-encoded per level (#435): the lane
 * hardware decodes each stored texel before filtering, so averaging
 * encoded bytes would double-darken every mip (black/white checker:
 * encoded average 128 decodes to 0.216 linear, true average 0.5).
 */

/** Texture wrap mode for a submission sampler. */
export type SubmissionWrap = "repeat" | "clamp" | "mirror";
/** Magnification filter for a submission sampler. */
export type SubmissionMagFilter = "nearest" | "linear";
/** Minification filter for a submission sampler, including mip variants. */
export type SubmissionMinFilter =
  "nearest" | "linear" | "nearest-mipmap-nearest" | "linear-mipmap-linear";

/** Sampler state for a submission texture, lane-agnostic. */
export interface SubmissionSampler {
  wrap: SubmissionWrap;
  magFilter: SubmissionMagFilter;
  minFilter: SubmissionMinFilter;
  /** Anisotropy ceiling (1 when unset); lanes clamp to what they expose. */
  anisotropy?: number;
}

/** RGBA8 texture data plus its sampler and colour-space declaration. */
export interface SubmissionTexture {
  /** RGBA8, row-major, `width * height * 4` bytes. */
  data: Uint8Array;
  width: number;
  height: number;
  /** sRGB-encoded source (baseColor/emissive); decoded on upload. */
  srgb?: boolean;
  sampler?: SubmissionSampler;
}

/** Default submission sampler (repeat, linear, linear-mipmap-linear). */
export const DEFAULT_SAMPLER: SubmissionSampler = {
  wrap: "repeat",
  magFilter: "linear",
  minFilter: "linear-mipmap-linear",
};

/** glTF sampler enum values (KHR defaults when a sampler is absent). */
export const GLTF_SAMPLER_DEFAULTS = {
  wrap: 10497, // REPEAT
  magFilter: 9729, // LINEAR
  minFilter: 9987, // LINEAR_MIPMAP_LINEAR
};

/** Map a glTF sampler's numeric filter/wrap enums to a SubmissionSampler. */
export function mapGltfSampler(def: {
  wrapS?: number;
  wrapT?: number;
  magFilter?: number;
  minFilter?: number;
}): SubmissionSampler {
  const wrapOf = (v: number | undefined): SubmissionWrap =>
    v === 10071 ? "mirror" : v === 10068 ? "clamp" : "repeat";
  return {
    wrap: wrapOf(def.wrapS ?? GLTF_SAMPLER_DEFAULTS.wrap),
    magFilter: def.magFilter === 9728 ? "nearest" : "linear",
    minFilter:
      (def.minFilter ?? GLTF_SAMPLER_DEFAULTS.minFilter) === 9728
        ? "nearest"
        : (def.minFilter ?? GLTF_SAMPLER_DEFAULTS.minFilter) === 9986
          ? "nearest-mipmap-nearest"
          : (def.minFilter ?? GLTF_SAMPLER_DEFAULTS.minFilter) === 9985
            ? "linear"
            : "linear-mipmap-linear",
  };
}

/** sRGB byte -> linear (IEC 61966-2-1), for mip averaging (#435). */
export function srgbByteToLinear(b: number): number {
  const c = b / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Linear -> sRGB byte (IEC 61966-2-1), inverse of srgbByteToLinear. */
export function linearToSrgbByte(c: number): number {
  const v = Math.min(1, Math.max(0, c));
  const e = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.round(e * 255);
}

/**
 * Box-filter downsample of an RGBA8 image by 2x (edges clamp).
 * `srgb` sources average RGB in linear space and re-encode (#435);
 * alpha is always linear. Linear sources average bytes directly.
 */
export function downsample2x(
  data: Uint8Array,
  width: number,
  height: number,
  srgb = false,
): { data: Uint8Array; width: number; height: number } {
  const w = Math.max(1, width >> 1);
  const h = Math.max(1, height >> 1);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let r = 0,
        g = 0,
        b = 0,
        a = 0,
        n = 0;
      for (let dy = 0; dy < 2; dy++)
        for (let dx = 0; dx < 2; dx++) {
          const sx = Math.min(width - 1, x * 2 + dx);
          const sy = Math.min(height - 1, y * 2 + dy);
          const i = (sy * width + sx) * 4;
          if (srgb) {
            r += srgbByteToLinear(data[i] ?? 0);
            g += srgbByteToLinear(data[i + 1] ?? 0);
            b += srgbByteToLinear(data[i + 2] ?? 0);
          } else {
            r += data[i] ?? 0;
            g += data[i + 1] ?? 0;
            b += data[i + 2] ?? 0;
          }
          a += data[i + 3] ?? 0;
          n++;
        }
      const o = (y * w + x) * 4;
      if (srgb) {
        out[o] = linearToSrgbByte(r / n);
        out[o + 1] = linearToSrgbByte(g / n);
        out[o + 2] = linearToSrgbByte(b / n);
      } else {
        out[o] = Math.round(r / n);
        out[o + 1] = Math.round(g / n);
        out[o + 2] = Math.round(b / n);
      }
      out[o + 3] = Math.round(a / n);
    }
  return { data: out, width: w, height: h };
}

/**
 * Mip chain for a texture: level 0 is the source, then 2x box
 * averages down to 1x1. A 1x1 source yields a single level.
 */
export function generateMipChain(
  tex: SubmissionTexture,
): { data: Uint8Array; width: number; height: number }[] {
  const levels: { data: Uint8Array; width: number; height: number }[] = [
    { data: tex.data, width: tex.width, height: tex.height },
  ];
  let cur = { data: tex.data, width: tex.width, height: tex.height };
  while (cur.width > 1 || cur.height > 1) {
    cur = downsample2x(cur.data, cur.width, cur.height, tex.srgb ?? false);
    levels.push(cur);
  }
  return levels;
}

/** 1x1 fallback texture (white, opaque) for a missing/corrupt map. */
export function fallbackTexture(): SubmissionTexture {
  return {
    data: new Uint8Array([255, 255, 255, 255]),
    width: 1,
    height: 1,
  };
}

/**
 * Validate a texture definition; returns a fallback + warning
 * instead of letting a bad map render black.
 */
export function resolveTexture(
  tex: SubmissionTexture | undefined,
  slot: string,
): { texture: SubmissionTexture; warning?: string } {
  if (!tex) return { texture: fallbackTexture() };
  if (
    tex.width < 1 ||
    tex.height < 1 ||
    tex.data.length !== tex.width * tex.height * 4
  )
    return {
      texture: fallbackTexture(),
      warning: `${slot}: corrupt texture (${tex.width}x${tex.height}, ${tex.data.length} bytes) — 1x1 fallback`,
    };
  return { texture: tex };
}

/**
 * Dedupe uploads: the same pixel buffer referenced by several slots
 * uploads once. Keyed by the Uint8Array identity (WeakMap), so a
 * texture's lifetime is the caller's; `uploads` counts real uploads.
 */
export class TextureCache {
  private byData = new WeakMap<Uint8Array, SubmissionTexture>();
  uploads = 0;

  /** Register a texture; returns the canonical instance for its data. */
  register(tex: SubmissionTexture): SubmissionTexture {
    const existing = this.byData.get(tex.data);
    if (existing) return existing;
    this.byData.set(tex.data, tex);
    this.uploads++;
    return tex;
  }

  has(data: Uint8Array): boolean {
    return this.byData.has(data);
  }
}
