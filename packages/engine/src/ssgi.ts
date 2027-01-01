/**
 * #315 SSGI slice 1 — half-res screen-space GI detail layer over the
 * probe GI base term (ADR-009 §10: SSGI is detail, never foundation).
 *
 * No SSGI existed in the engine before this slice (only the ADR's
 * screen-space-only caveat). Since #414 the feature is the
 * fragment pass in submission (`SSGI_WGSL`/`SSGI_FRAG` in
 * submission-shaders.ts, both lanes, Cornell + Sponza toggles);
 * this module is demoted to test oracle — the CPU reference the
 * shaders mirror, following the `gtao.ts` pattern. Demos must
 * not present this CPU march as the feature:
 *   - `ssgiHemisphereDirections()` — deterministic Fibonacci
 *     hemisphere (golden-angle, no RNG), y >= 0 in the local frame
 *     whose up axis is the surface normal
 *   - `ssgiMarch()` — view-space ray march against the half-res
 *     depth buffer through an explicit projector (slice 2 wires the
 *     real perspective projector, `ssgiPerspectiveProjector()`)
 *   - `ssgiConfidence()` — fade to the probe term at screen edges
 *     and on disocclusion (current vs previous depth delta)
 *   - `ssgiBlend()` — probe term + confidence * SSGI term; SSGI
 *     off (confidence 0) is exactly the probe image
 *   - `ssgiFeedback()` — previous-frame colour feedback blend with
 *     non-finite guards, so bounce accumulates over frames without
 *     NaN/ghosting
 *   - `ssgiCompute()` — per-pixel orchestration over the half-res
 *     buffers: march, bounce-sample the feedback buffer, blend
 *
 * Tier gate, stated not silent: both submission lanes run the
 * fragment pass (#414); there is no CPU fallback in the render
 * path. Probes remain the base term in every tier.
 *
 * Self-contained except the `Vec3` type from `./math` (type-only),
 * matching `gtao.ts`, so `scripts/build-engine-web.mjs` can
 * transpile it verbatim if a demo slice needs it.
 */

import type { Vec3 } from "./math";

/** Half-res SSGI buffer scale factor (0.5 = half resolution). */
export const SSGI_HALF_RES_SCALE = 0.5;
/** Hemisphere rays marched per half-res pixel (Tier 1 CPU reference). */
export const SSGI_RAYS = 16;
/** March steps per ray before giving up (no hit). */
export const SSGI_STEPS = 12;
/** Maximum view-space march distance (view units). */
export const SSGI_MAX_DIST = 3.0;
/** View-space offset of the ray origin along the normal. */
export const SSGI_ORIGIN_BIAS = 0.01;
/** Depth tolerance when deciding a march step has reached a surface. */
export const SSGI_HIT_BIAS = 0.01;
/** Half-res pixels from the border over which confidence fades. */
export const SSGI_EDGE_FADE_PX = 8;
/** View-depth delta above which disocclusion starts fading confidence. */
export const SSGI_DISOCCLUSION_DEPTH = 0.25;
/** Default previous-frame feedback blend weight (1 = pure history). */
export const SSGI_FEEDBACK_BLEND = 0.85;
/** Hemisphere rays per half-res pixel in the fragment pass (#414).
 *  Half the CPU oracle's 16: temporal history accumulates the
 *  rest, and 8x12 depth+colour taps is the half-res budget. */
export const SSGI_FRAGMENT_RAYS = 8;
/** Default SSGI detail gain in demos (contribution clamp). */
export const SSGI_FRAGMENT_INTENSITY = 0.7;

/** Tunable SSGI parameters; omitted fields fall back to slice-1 defaults. */
export interface SSGIOptions {
  rays?: number;
  steps?: number;
  maxDist?: number;
  edgeFadePx?: number;
  disocclusionDepth?: number;
  feedbackBlend?: number;
}

/** Maps view-space points to half-res pixel coordinates and view depth. */
export interface SSGIProjector {
  /** View-space point -> half-res pixel coords + view depth, or null. */
  project(viewPoint: readonly [number, number, number]): {
    x: number;
    y: number;
    depth: number;
  } | null;
}

/**
 * Real perspective projector for a half-res buffer: view space with
 * the camera looking down `-z` (depth = `-z`, positive in front),
 * vertical field of view `fovY` (radians, `(0, PI)`), aspect taken
 * from the buffer's own width/height. Points behind the camera,
 * non-finite, or outside the frustum's pixel bounds project to
 * `null` so a march step there cannot hit. Pixel coords are
 * pixel-centre based: the frustum centre maps to
 * `((width - 1) / 2, (height - 1) / 2)`, and view `+y` maps to
 * decreasing pixel `y` (screen space, y down).
 */
export function ssgiPerspectiveProjector(
  width: number,
  height: number,
  fovY: number,
): SSGIProjector {
  if (!Number.isInteger(width) || width <= 0)
    throw new Error(
      "ssgiPerspectiveProjector: width must be a positive integer",
    );
  if (!Number.isInteger(height) || height <= 0)
    throw new Error(
      "ssgiPerspectiveProjector: height must be a positive integer",
    );
  if (!Number.isFinite(fovY) || fovY <= 0 || fovY >= Math.PI)
    throw new Error("ssgiPerspectiveProjector: fovY must be in (0, PI)");
  const tanHalf = Math.tan(fovY / 2);
  const aspect = width / height;
  return {
    project: (p) => {
      const depth = -p[2];
      if (!Number.isFinite(depth) || depth <= 0) return null;
      const xNdc = p[0] / (depth * tanHalf * aspect);
      const yNdc = p[1] / (depth * tanHalf);
      if (!Number.isFinite(xNdc) || !Number.isFinite(yNdc)) return null;
      const x = (xNdc + 1) * 0.5 * width - 0.5;
      const y = (0.5 - yNdc * 0.5) * height - 0.5;
      if (x < 0 || x > width - 1 || y < 0 || y > height - 1) return null;
      return { x, y, depth };
    },
  };
}

/** Successful depth march: hit pixel coordinates and distance. */
export interface SSGIMarchHit {
  hit: true;
  /** Half-res pixel coordinates of the hit (float, bilinear-ready). */
  x: number;
  y: number;
  /** View-space distance from the origin to the hit. */
  distance: number;
}
/** Depth march that missed every pixel in the half-res depth buffer. */
export interface SSGIMarchMiss {
  hit: false;
}

/**
 * Deterministic Fibonacci hemisphere directions: unit vectors with
 * local y >= 0 (up = surface normal), uniform solid angle, golden
 * angle ordering, no RNG. `count` <= 0 throws.
 */
export function ssgiHemisphereDirections(count: number): Vec3[] {
  if (count <= 0)
    throw new Error("ssgiHemisphereDirections: count must be > 0");
  const dirs: Vec3[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    // y in (0, 1): top half of the Fibonacci sphere only.
    const y = 1 - ((i + 0.5) / count) * 1.0;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    dirs.push([r * Math.cos(theta), y, r * Math.sin(theta)]);
  }
  return dirs;
}

/**
 * Half-res buffer dimensions for a full-res `w x h` target.
 * Floors, so odd sizes shrink toward the centre; throws on
 * non-positive or non-integer inputs.
 */
export function ssgiHalfResDimensions(
  width: number,
  height: number,
): [number, number] {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error(
      "ssgiHalfResDimensions: width/height must be positive integers",
    );
  }
  const hw = Math.floor(width * SSGI_HALF_RES_SCALE);
  const hh = Math.floor(height * SSGI_HALF_RES_SCALE);
  if (hw === 0 || hh === 0) {
    throw new Error("ssgiHalfResDimensions: half-res buffer would be empty");
  }
  return [hw, hh];
}

/**
 * Bilinear sample of a half-res depth buffer at float pixel coords.
 * Outside the buffer (or a non-finite stored depth) reads as
 * `Infinity` — no surface — so a march step there cannot hit.
 */
export function ssgiSampleDepth(
  depth: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > width - 1 ||
    y > height - 1
  ) {
    return Number.POSITIVE_INFINITY;
  }
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = x - x0;
  const fy = y - y0;
  const at = (px: number, py: number): number => {
    const v = depth[py * width + px];
    return v !== undefined && Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
  };
  const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx;
  const bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
  return top * (1 - fy) + bottom * fy;
}

/**
 * March one view-space ray against the half-res depth buffer.
 * Steps from `step = maxDist / steps` (t=0 skipped — the origin
 * sits on its own surface); a step hits when the ray's view depth
 * reaches the sampled surface depth (within `SSGI_HIT_BIAS`).
 * Returns the first hit, or a miss after all steps.
 */
export function ssgiMarch(
  projector: SSGIProjector,
  depth: Float32Array,
  width: number,
  height: number,
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  options: SSGIOptions = {},
): SSGIMarchHit | SSGIMarchMiss {
  const steps = options.steps ?? SSGI_STEPS;
  const maxDist = options.maxDist ?? SSGI_MAX_DIST;
  if (steps <= 0) throw new Error("ssgiMarch: steps must be > 0");
  if (maxDist <= 0) throw new Error("ssgiMarch: maxDist must be > 0");
  const step = maxDist / steps;
  for (let s = 1; s <= steps; s++) {
    const t = s * step;
    const point: [number, number, number] = [
      origin[0] + dir[0] * t,
      origin[1] + dir[1] * t,
      origin[2] + dir[2] * t,
    ];
    const projected = projector.project(point);
    if (projected === null) continue;
    if (!Number.isFinite(projected.depth)) continue;
    const surface = ssgiSampleDepth(
      depth,
      width,
      height,
      projected.x,
      projected.y,
    );
    if (
      Number.isFinite(surface) &&
      projected.depth >= surface - SSGI_HIT_BIAS
    ) {
      return { hit: true, x: projected.x, y: projected.y, distance: t };
    }
  }
  return { hit: false };
}

/**
 * Confidence of the SSGI term at a half-res pixel: 1 in the
 * interior with matching previous depth, fading to 0 at the
 * screen edges (over `edgeFadePx` pixels from the border) and
 * on disocclusion (current vs previous view-depth delta above
 * `disocclusionDepth`). `prevDepth` may be `NaN` for frame 1 —
 * then only the edge term applies.
 */
export function ssgiConfidence(
  x: number,
  y: number,
  width: number,
  height: number,
  currentDepth: number,
  prevDepth: number,
  options: SSGIOptions = {},
): number {
  const edgeFadePx = options.edgeFadePx ?? SSGI_EDGE_FADE_PX;
  const disocclusionDepth =
    options.disocclusionDepth ?? SSGI_DISOCCLUSION_DEPTH;
  const borderDistance = Math.min(x, width - 1 - x, y, height - 1 - y);
  const edge =
    edgeFadePx <= 0 ? 1 : Math.min(1, Math.max(0, borderDistance / edgeFadePx));
  let disocclusion = 1;
  if (Number.isFinite(prevDepth) && Number.isFinite(currentDepth)) {
    const delta = Math.abs(currentDepth - prevDepth);
    if (delta > disocclusionDepth) {
      disocclusion = Math.min(
        1,
        Math.max(0, 1 - (delta - disocclusionDepth) / disocclusionDepth),
      );
    }
  }
  return edge * disocclusion;
}

/**
 * Combine probe base term with the SSGI detail term:
 * `probe + confidence * ssgi` per channel. Confidence 0 returns
 * the probe term exactly (SSGI off = today's image); confidence
 * 1 adds the full bounce. Non-finite inputs are treated as 0.
 */
export function ssgiBlend(
  probe: readonly [number, number, number],
  ssgi: readonly [number, number, number],
  confidence: number,
): [number, number, number] {
  const c = Math.min(1, Math.max(0, confidence));
  const fin = (v: number) => (Number.isFinite(v) ? v : 0);
  return [
    fin(probe[0]) + c * fin(ssgi[0]),
    fin(probe[1]) + c * fin(ssgi[1]),
    fin(probe[2]) + c * fin(ssgi[2]),
  ];
}

/**
 * Previous-frame colour feedback: `blend * prev + (1 - blend) *
 * current` per channel. Non-finite inputs read as 0, so a poisoned
 * history cell can never propagate NaN into the next frame.
 */
export function ssgiFeedback(
  prev: readonly [number, number, number],
  current: readonly [number, number, number],
  blend: number = SSGI_FEEDBACK_BLEND,
): [number, number, number] {
  const b = Math.min(1, Math.max(0, blend));
  const fin = (v: number) => (Number.isFinite(v) ? v : 0);
  return [
    b * fin(prev[0]) + (1 - b) * fin(current[0]),
    b * fin(prev[1]) + (1 - b) * fin(current[1]),
    b * fin(prev[2]) + (1 - b) * fin(current[2]),
  ];
}

/**
 * Bounce sample from the previous-frame feedback buffer at a
 * march hit: bilinear RGB scaled by the cosine factor and a
 * `1 / (1 + distance)` falloff. Non-finite feedback reads as 0.
 */
export function ssgiBounceSample(
  feedback: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
  distance: number,
  cosine: number,
): [number, number, number] {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return [0, 0, 0];
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = x - x0;
  const fy = y - y0;
  const scale = Math.max(0, cosine) / (1 + Math.max(0, distance));
  const out: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const at = (px: number, py: number): number => {
      const v = feedback[py * width * 3 + px * 3 + ch];
      return v !== undefined && Number.isFinite(v) ? v : 0;
    };
    const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx;
    const bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
    out[ch] = (top * (1 - fy) + bottom * fy) * scale;
  }
  return out;
}

/** Per-frame half-res inputs for the SSGI detail-layer computation. */
export interface SSGIComputeInput {
  /** Half-res buffer width/height. */
  width: number;
  height: number;
  /** Half-res view-space depth buffer (positive, front of camera). */
  depth: Float32Array;
  /** Previous-frame depth buffer, same shape; NaN allowed (frame 1). */
  prevDepth?: Float32Array;
  /** Previous-frame RGB feedback buffer (width*height*3); zeros if omitted. */
  prevFeedback?: Float32Array;
  /** Per-pixel view-space origin positions (width*height*3). */
  origins: Float32Array;
  /** Per-pixel view-space normals (width*height*3). */
  normals: Float32Array;
  projector: SSGIProjector;
  /** Probe base term per pixel (width*height*3); zeros if omitted. */
  probeTerm?: Float32Array;
  options?: SSGIOptions;
}

/** SSGI output: indirect RGB term and per-pixel confidence. */
export interface SSGIComputeResult {
  /** Half-res RGB indirect term: probe + confidence * bounce. */
  indirect: Float32Array;
  /** Per-pixel confidence used for the blend. */
  confidence: Float32Array;
  /** Total march hits across all pixels and rays. */
  hits: number;
}

function tangentBasis(normal: readonly [number, number, number]): {
  t1: Vec3;
  t2: Vec3;
} {
  const len = Math.hypot(normal[0], normal[1], normal[2]);
  if (!(len > 0)) throw new Error("ssgiCompute: normal must be non-zero");
  const n: Vec3 = [normal[0] / len, normal[1] / len, normal[2] / len];
  const seed: Vec3 = Math.abs(n[1]) < 0.999 ? [0, 1, 0] : [1, 0, 0];
  const tx = seed[1] * n[2] - seed[2] * n[1];
  const ty = seed[2] * n[0] - seed[0] * n[2];
  const tz = seed[0] * n[1] - seed[1] * n[0];
  const tl = Math.hypot(tx, ty, tz) || 1;
  const t1: Vec3 = [tx / tl, ty / tl, tz / tl];
  // t2 = n x t1
  const t2: Vec3 = [
    n[1] * t1[2] - n[2] * t1[1],
    n[2] * t1[0] - n[0] * t1[2],
    n[0] * t1[1] - n[1] * t1[0],
  ];
  return { t1, t2 };
}

/**
 * Slice-1 orchestration: for every half-res pixel, march the
 * hemisphere directions from the origin (biased along the normal)
 * through the projector, bounce-sample hits from the previous-frame
 * feedback buffer, average over rays, and blend with the probe
 * base term under the pixel's confidence. Output is always finite:
 * degenerate normals throw before any output is produced.
 */
export function ssgiCompute(input: SSGIComputeInput): SSGIComputeResult {
  const { width, height } = input;
  if (width <= 0 || height <= 0)
    throw new Error("ssgiCompute: width/height must be > 0");
  const pixels = width * height;
  if (input.depth.length < pixels)
    throw new Error("ssgiCompute: depth buffer too small");
  if (input.origins.length < pixels * 3)
    throw new Error("ssgiCompute: origins buffer too small");
  if (input.normals.length < pixels * 3)
    throw new Error("ssgiCompute: normals buffer too small");
  const rays = input.options?.rays ?? SSGI_RAYS;
  const localDirs = ssgiHemisphereDirections(rays);
  const indirect = new Float32Array(pixels * 3);
  const confidence = new Float32Array(pixels);
  let hits = 0;
  for (let idx = 0; idx < pixels; idx++) {
    const px = idx % width;
    const py = Math.floor(idx / width);
    const normal: Vec3 = [
      input.normals[idx * 3] ?? 0,
      input.normals[idx * 3 + 1] ?? 0,
      input.normals[idx * 3 + 2] ?? 0,
    ];
    const { t1, t2 } = tangentBasis(normal);
    const nLen = Math.hypot(normal[0], normal[1], normal[2]);
    const nUnit: Vec3 = [normal[0] / nLen, normal[1] / nLen, normal[2] / nLen];
    const origin: [number, number, number] = [
      (input.origins[idx * 3] ?? 0) + nUnit[0] * SSGI_ORIGIN_BIAS,
      (input.origins[idx * 3 + 1] ?? 0) + nUnit[1] * SSGI_ORIGIN_BIAS,
      (input.origins[idx * 3 + 2] ?? 0) + nUnit[2] * SSGI_ORIGIN_BIAS,
    ];
    const bounce: [number, number, number] = [0, 0, 0];
    for (const local of localDirs) {
      const dir: Vec3 = [
        local[0] * t1[0] + local[1] * nUnit[0] + local[2] * t2[0],
        local[0] * t1[1] + local[1] * nUnit[1] + local[2] * t2[1],
        local[0] * t1[2] + local[1] * nUnit[2] + local[2] * t2[2],
      ];
      const result = ssgiMarch(
        input.projector,
        input.depth,
        width,
        height,
        origin,
        dir,
        input.options,
      );
      if (result.hit) {
        hits++;
        const sample: [number, number, number] = input.prevFeedback
          ? ssgiBounceSample(
              input.prevFeedback,
              width,
              height,
              result.x,
              result.y,
              result.distance,
              local[1],
            )
          : [0, 0, 0];
        const [sr, sg, sb] = sample;
        bounce[0] += sr;
        bounce[1] += sg;
        bounce[2] += sb;
      }
    }
    const avg: [number, number, number] = [
      bounce[0] / rays,
      bounce[1] / rays,
      bounce[2] / rays,
    ];
    const prevDepth = input.prevDepth?.[idx];
    const conf = ssgiConfidence(
      px,
      py,
      width,
      height,
      input.depth[idx] ?? Number.NaN,
      prevDepth ?? Number.NaN,
      input.options,
    );
    confidence[idx] = conf;
    const probe: [number, number, number] = input.probeTerm
      ? [
          input.probeTerm[idx * 3] ?? 0,
          input.probeTerm[idx * 3 + 1] ?? 0,
          input.probeTerm[idx * 3 + 2] ?? 0,
        ]
      : [0, 0, 0];
    const blended = ssgiBlend(probe, avg, conf);
    indirect[idx * 3] = blended[0];
    indirect[idx * 3 + 1] = blended[1];
    indirect[idx * 3 + 2] = blended[2];
  }
  return { indirect, confidence, hits };
}

/** Options for the final-image composite (slice 3). */
export interface SSGICompositeOptions {
  /** Previous-frame full-res composite, for temporal feedback. */
  prevComposite?: Float32Array;
  /** Feedback weight toward `prevComposite`; defaults to
   * SSGI_FEEDBACK_BLEND when a previous frame is supplied. */
  feedbackBlend?: number;
}

/** Result of compositing the half-res SSGI term into a full-res image. */
export interface SSGICompositeResult {
  /** Full-res RGB: direct + upscaled SSGI indirect, feedback-blended. */
  composite: Float32Array;
  /** Mean per-pixel max-channel |composite - direct| (0 = SSGI off). */
  deltaMean: number;
  /** Max per-pixel max-channel |composite - direct|. */
  deltaMax: number;
}

function sampleHalfResRgb(
  buf: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): [number, number, number] {
  const cx = Math.min(Math.max(x, 0), width - 1);
  const cy = Math.min(Math.max(y, 0), height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const out: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const at = (px: number, py: number): number => {
      const v = buf[py * width * 3 + px * 3 + ch];
      return v !== undefined && Number.isFinite(v) ? v : 0;
    };
    const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx;
    const bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
    out[ch] = top * (1 - fy) + bottom * fy;
  }
  return out;
}

/**
 * Slice 3 — composite the half-res SSGI indirect term (from
 * `ssgiCompute`) into a full-res final image: bilinearly upscale
 * the indirect term to the full-res grid, add it to the full-res
 * direct term, and optionally blend toward the previous frame's
 * composite with `ssgiFeedback` (non-finite entries read as 0, so
 * the output is always finite). With a zero indirect term and no
 * previous frame the composite equals `direct` exactly — SSGI off
 * is today's image. `deltaMean`/`deltaMax` measure the SSGI
 * contribution per pixel (max-channel absolute difference from
 * `direct`), the pixel/temporal gate leg that can fail: zero when
 * SSGI contributes nothing, positive when it bounces. The full-res
 * grid must be at least as large as the half-res grid in both axes.
 */
export function ssgiComposite(
  indirect: Float32Array,
  halfWidth: number,
  halfHeight: number,
  direct: Float32Array,
  fullWidth: number,
  fullHeight: number,
  options: SSGICompositeOptions = {},
): SSGICompositeResult {
  if (!Number.isInteger(halfWidth) || halfWidth <= 0)
    throw new Error("ssgiComposite: halfWidth must be a positive integer");
  if (!Number.isInteger(halfHeight) || halfHeight <= 0)
    throw new Error("ssgiComposite: halfHeight must be a positive integer");
  if (!Number.isInteger(fullWidth) || fullWidth <= 0)
    throw new Error("ssgiComposite: fullWidth must be a positive integer");
  if (!Number.isInteger(fullHeight) || fullHeight <= 0)
    throw new Error("ssgiComposite: fullHeight must be a positive integer");
  if (fullWidth < halfWidth || fullHeight < halfHeight)
    throw new Error("ssgiComposite: full-res grid must be >= half-res grid");
  if (indirect.length < halfWidth * halfHeight * 3)
    throw new Error("ssgiComposite: indirect buffer too small");
  if (direct.length < fullWidth * fullHeight * 3)
    throw new Error("ssgiComposite: direct buffer too small");
  const prev = options.prevComposite;
  if (prev !== undefined && prev.length < fullWidth * fullHeight * 3)
    throw new Error("ssgiComposite: prevComposite buffer too small");
  const blend = options.feedbackBlend ?? SSGI_FEEDBACK_BLEND;
  if (prev !== undefined && !Number.isFinite(blend))
    throw new Error("ssgiComposite: feedbackBlend must be finite");
  const composite = new Float32Array(fullWidth * fullHeight * 3);
  const fin = (v: number) => (Number.isFinite(v) ? v : 0);
  let deltaSum = 0;
  let deltaMax = 0;
  for (let idx = 0; idx < fullWidth * fullHeight; idx++) {
    const fx = idx % fullWidth;
    const fy = Math.floor(idx / fullWidth);
    const hx = (fx + 0.5) * (halfWidth / fullWidth) - 0.5;
    const hy = (fy + 0.5) * (halfHeight / fullHeight) - 0.5;
    const up = sampleHalfResRgb(indirect, halfWidth, halfHeight, hx, hy);
    const d: [number, number, number] = [
      fin(direct[idx * 3] ?? 0),
      fin(direct[idx * 3 + 1] ?? 0),
      fin(direct[idx * 3 + 2] ?? 0),
    ];
    const sum: [number, number, number] = [
      d[0] + up[0],
      d[1] + up[1],
      d[2] + up[2],
    ];
    const out =
      prev === undefined
        ? sum
        : ssgiFeedback(
            [
              fin(prev[idx * 3] ?? 0),
              fin(prev[idx * 3 + 1] ?? 0),
              fin(prev[idx * 3 + 2] ?? 0),
            ],
            sum,
            blend,
          );
    composite[idx * 3] = out[0];
    composite[idx * 3 + 1] = out[1];
    composite[idx * 3 + 2] = out[2];
    const diff = Math.max(
      Math.abs(out[0] - d[0]),
      Math.abs(out[1] - d[1]),
      Math.abs(out[2] - d[2]),
    );
    deltaSum += diff;
    if (diff > deltaMax) deltaMax = diff;
  }
  return {
    composite,
    deltaMean: deltaSum / (fullWidth * fullHeight),
    deltaMax,
  };
}
