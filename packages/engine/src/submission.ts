/**
 * GPU submission layer (#204): the real dual-lane scene renderer.
 *
 * Architecture principle (Brady, 2026-12-27): demos must demo the
 * engine. Before this module the engine stopped at capability/buffer
 * bookkeeping (`device.ts`) and frame planning (`renderer.ts`
 * `planFrame()`); the actual GPU submission lived inside each demo
 * page, so every demo hand-rolled both lanes (or shipped one lane).
 *
 * `createEngineRenderer(canvas)` is the whole contract a demo needs:
 * WebGPU-preferred with WebGL2 fallback (`?api=` override honoured by
 * the caller passing `api`), then `render(scene)` per frame with
 * meshes + a point light / SH2 probe + camera matrices. Lane
 * selection, pipelines, buffers, depth, and pixel readback are the
 * engine's job, not the demo's.
 *
 * Demos are plain static pages with no bundler, so this file is also
 * transpiled verbatim to `apps/web/engine.js` by
 * `scripts/build-engine-web.mjs` (generated artifact, sync-checked —
 * never hand-edit the JS twin).
 */

import {
  generateMipChain,
  resolveTexture,
  type SubmissionTexture,
} from "./textures";

export type { SubmissionTexture } from "./textures";

import {
  IDENTITY,
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packSubmissionUniforms,
  resolveAlphaMode,
  resolvePointShadow,
} from "./submission-uniforms";
import { hashFloats, type PoolStats, UniformPool } from "./uniform-pool";

export {
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packSubmissionUniforms,
  type ResolvedPointShadow,
  resolveAlphaMode,
  resolvePointShadow,
  SUBMISSION_UNIFORM_FLOATS,
} from "./submission-uniforms";
export { hashFloats, type PoolStats, UniformPool } from "./uniform-pool";

/** Render backend actually in use. */
export type SubmissionBackend = "webgpu" | "webgl2";

/** Interleaved-ready mesh geometry: position/normal/colour + indices. */
export interface SubmissionGeometry {
  /** Interleaved vertex data, 9 floats per vertex (pos3, normal3, colour3). */
  data: Float32Array;
  /** Triangle indices (or line-segment indices for `lines` meshes). */
  indices: Uint16Array | Uint32Array;
  /** Per-vertex UVs, 2 floats per vertex (#260). Separate buffer;
   *  present together with `tangents` for textured meshes. */
  uvs?: Float32Array;
  /** Per-vertex tangents, 4 floats per vertex [x, y, z, w] (#260).
   *  When absent but `uvs` present, a zero buffer is bound and the
   *  normal map uses a normal-derived tangent frame fallback. */
  tangents?: Float32Array;
}

/** One drawable mesh in a scene. */
export interface SubmissionMesh {
  /** Geometry to draw. */
  geometry: SubmissionGeometry;
  /** Column-major model matrix; identity when omitted. */
  model?: Float32Array;
  /** Base colour multiplier; white when omitted. */
  color?: readonly [number, number, number];
  /** Emissive colour added after lighting; black when omitted. */
  emissive?: readonly [number, number, number];
  /** Draw as line segments instead of triangles. */
  lines?: boolean;
  /**
   * Cast into the point-light shadow map (#250). Default true for
   * triangle meshes; `lines` meshes never cast. Set false for
   * light markers / emissive props that sit at the light.
   */
  castShadow?: boolean;
  /**
   * Receive point-light shadows (#250). Default true; set false
   * for debug overlays that must stay readable in shadow.
   */
  receiveShadow?: boolean;
  /** Geometry contents change every frame (debug lines); re-upload. */
  dynamic?: boolean;
  /** PBR material factors for `pbr` shading. */
  material?: SubmissionMaterial;
}

/** Per-mesh PBR factors (#46 smoke demo materials). */
export interface SubmissionMaterial {
  /** Metalness 0..1. */
  metalness: number;
  /** Roughness 0..1. */
  roughness: number;
  /** Use per-vertex colour as albedo instead of mesh colour. */
  useFaceColor?: boolean;
  /** Textured material slots (#260). Colour-space: baseColor and
   *  emissive are sRGB-decoded on upload; metallicRoughness, normal
   *  and occlusion stay linear. A missing map renders as a 1x1
   *  white fallback (never silently black). */
  textures?: {
    baseColor?: SubmissionTexture;
    metallicRoughness?: SubmissionTexture;
    normal?: SubmissionTexture;
    emissive?: SubmissionTexture;
    occlusion?: SubmissionTexture;
  };
  /** Normal-map strength scale (default 1). */
  normalScale?: number;
  /** Occlusion-map strength (default 1). */
  occlusionStrength?: number;
  /** glTF alphaMode (#261): OPAQUE (default, alpha ignored), MASK
   * (discard below alphaCutoff, depth-writing), BLEND (alpha
   * blend, no depth write, drawn after opaque meshes). */
  alphaMode?: "OPAQUE" | "MASK" | "BLEND";
  /** MASK cutoff threshold 0..1 (default 0.5). */
  alphaCutoff?: number;
  /** doubleSided: no face culling, both faces drawn. */
  doubleSided?: boolean;
}

/** Point light for the `lit` and `gi` shading modes. */
export interface SubmissionLight {
  /** World-space light position. */
  position: readonly [number, number, number];
  /** Light colour. */
  color: readonly [number, number, number];
  /** Light intensity multiplier. */
  intensity: number;
  /**
   * Point-light shadow mapping (#250): `true` for defaults, or an
   * options object. Opt-in — scenes without it render exactly as
   * before (no shadow passes, no extra draw calls). Applies to
   * the direct term of `lit` and `gi` (the GI probe term and
   * ambient stay unshadowed: probes already integrate occlusion).
   */
  shadow?: boolean | SubmissionPointShadow;
}

/**
 * Point-light cube shadow map options (#250).
 *
 * Design choice — cube map, not dual-paraboloid: the CSM path
 * already owns exactly the infrastructure a cube map needs (a
 * 6-layer depth array on WebGPU / six depth textures on WebGL2,
 * a depth-only pipeline, PCF4 sampling), and the modes are
 * disjoint (`combined`/`pbr` use CSM, `lit`/`gi` use the point
 * light), so the six cube faces reuse the CSM layers, bindings
 * and sampler units verbatim — zero new lane surface, identical
 * behaviour on both lanes. Dual-paraboloid would halve the depth
 * passes (2 vs 6) but needs vertex-distortion shaders, has seam
 * and tessellation artefacts on large triangles (demo floors /
 * Cornell walls are single quads — the worst case), and would be
 * a second shadow system to keep in parity. At demo scale
 * (<= ~10 casters) six depth passes are a handful of extra draw
 * calls; `mapSize` is the knob if fill ever matters.
 */
export interface SubmissionPointShadow {
  /** Cube face resolution; 512 when omitted. */
  mapSize?: number;
  /**
   * Depth bias in shadow-map depth units (0..1), subtracted from
   * the receiver depth before comparison. 0.0015 when omitted.
   */
  bias?: number;
  /**
   * Normal bias in world units: the receiver position is pushed
   * along its normal before projecting into the shadow map,
   * which kills acne on grazing surfaces without peter-panning
   * contact shadows. 0.02 when omitted.
   */
  normalBias?: number;
  /** Shadow camera near plane; 0.05 when omitted. Keep as large
   *  as the scene allows — depth precision lives near the light. */
  near?: number;
  /** Shadow camera far plane; 30 when omitted. Receivers beyond
   *  it are lit (no shadow), never clamped into shadow. */
  far?: number;
}

/** Shading mode for a scene. */
export type SubmissionShading =
  "lit" | "unlit" | "sh2" | "ibl" | "combined" | "pbr" | "gi";

/** Everything needed to submit one frame. */
export interface SubmissionScene {
  /** Meshes to draw, in order. */
  meshes: SubmissionMesh[];
  /** Column-major view-projection matrix. */
  viewProj: Float32Array;
  /** World-space camera position (specular). */
  cameraPosition: readonly [number, number, number];
  /** Clear colour RGBA. */
  clearColor?: readonly [number, number, number, number];
  /** Shading mode; `lit` when omitted. */
  shading?: SubmissionShading;
  /** Point light for `lit`/`gi` modes (shadow opt-in, #250). */
  light?: SubmissionLight;
  /** Ambient term for `lit` mode. */
  ambient?: number;
  /** SH2 probe coefficients, 27 floats, for `sh2` mode. */
  shCoefficients?: Float32Array;
  /** Prefiltered env cubemap mip chain [level][face] RGBA, for `ibl`. */
  envChain?: Uint8Array[][];
  /** Surface roughness 0..1 for `ibl` LOD selection. */
  roughness?: number;
  /**
   * Tier 1 SSAO post pass (#145): WebGPU only — scene renders to
   * colour+depth textures, then a fullscreen AO pass reconstructs
   * view-space position from depth and modulates colour. WebGL2
   * (Tier 0) ignores it and renders flat, by design. Counts as
   * +1 draw call / +1 triangle when active.
   */
  ssao?: SubmissionSSAO;
  /**
   * Cascaded shadow maps (#144) for `combined` shading: engine
   * renders one depth pass per cascade, then the scene samples
   * PCF4 from the owning cascade. Counts +1 draw per cascade and
   * +scene triangles per cascade.
   */
  csm?: SubmissionCSM;
  /** Clustered point lights + env/fill for `pbr` shading (#44/#42). */
  pbr?: SubmissionPBR;
  /** Scene-capture GI probe grid for `gi` shading (#234). */
  gi?: SubmissionGI;
}

/**
 * GI probe grid (#234 bake / dynamic relight, see gi.ts): direct
 * point light (`light`) plus trilinearly interpolated SH2 probe
 * irradiance. `coefficients` is probes x 27 floats, x-fastest;
 * the renderer packs it into a float data texture per grid object
 * and re-uploads whenever `version` changes (dynamic grids mutate
 * coefficients in place and bump `version` every relight; a static
 * bake leaves it absent and uploads once). Intensity 0 =
 * direct-only (the GI-off comparison).
 */
export interface SubmissionGI {
  /** Position of probe (0,0,0). */
  origin: readonly [number, number, number];
  /** Probe spacing per axis. */
  spacing: readonly [number, number, number];
  /** Probe counts per axis. */
  dims: readonly [number, number, number];
  /** dims.x*dims.y*dims.z probes x 27 SH2 floats. */
  coefficients: Float32Array;
  /** GI intensity multiplier; 1 when omitted. */
  intensity?: number;
  /** Coefficient version: bump after mutating `coefficients` in
   *  place so the renderer re-uploads the data texture. */
  version?: number;
}

/** PBR scene lighting: point-light cluster, env, fill directional. */
export interface SubmissionPBR {
  /** Up to 8 point lights. */
  pointLights: {
    position: readonly [number, number, number];
    color: readonly [number, number, number];
  }[];
  /** Point-light cutoff radius. */
  lightRadius: number;
  /** Uniform HDR env radiance. */
  envRadiance: readonly [number, number, number];
  /** Fill directional light position (unshadowed). */
  fillPosition: readonly [number, number, number];
  /** Fill directional light colour. */
  fillColor: readonly [number, number, number];
}

/** Cascaded shadow map parameters (6 cascades, #144). */
export interface SubmissionCSM {
  /** World-space key light position. */
  keyPosition: readonly [number, number, number];
  /** Key light colour. */
  keyColor: readonly [number, number, number];
  /** Light view matrix (cascade selection depth). */
  shadowView: Float32Array;
  /** Cascade split depths, 7 entries (near..far). */
  splits: readonly number[];
  /** Per-cascade shadow view-projection matrices (6). */
  cascadeVPs: Float32Array[];
  /** Per-cascade depth bias (6). */
  cascadeBias: readonly number[];
  /** Shadow map resolution; 512 when omitted. */
  resolution?: number;
  /** PCF texel step in UV; 1/1024 when omitted. */
  texel?: number;
}

/** SSAO post-pass parameters (kernel from `ssaoKernel` helper). */
export interface SubmissionSSAO {
  /** Hemisphere kernel, 32 vec3 (96 floats), view-space oriented. */
  kernel: Float32Array;
  /** Inverse projection matrix (view-space reconstruction). */
  invProj: Float32Array;
  /** Projection matrix (sample re-projection). */
  proj: Float32Array;
  /** View-space up vector the kernel was oriented on. */
  upView: readonly [number, number, number];
  /** Sample radius in view units. */
  radius: number;
  /** Depth bias. */
  bias: number;
  /** AO intensity 0..1. */
  intensity: number;
}

/** Options for `createEngineRenderer`. */
export interface EngineRendererOptions {
  /** Force a lane; omitted = WebGPU-preferred with WebGL2 fallback. */
  api?: SubmissionBackend;
  /**
   * WebGPU only: draw to the canvas swapchain (default true), from
   * the first frame — a visitor must see the demo without anything
   * calling sample() first.
   */
  present?: boolean;
  /**
   * WebGPU only, explicit opt-in for sample-based gates: defer
   * presentation until the first sample() completes, because any
   * getCurrentTexture() call permanently breaks later mapAsync on
   * Dawn/SwiftShader. Demos enable this only via ?sample=1, which
   * gate scripts pass when they will read pixels back; the default
   * visitor path presents immediately.
   */
  deferPresentUntilSample?: boolean;
}

/** Pixel readback result, RGBA rows top-to-bottom. */
export interface SubmissionSample {
  /** Sample width in pixels. */
  w: number;
  /** Sample height in pixels. */
  h: number;
  /** RGBA bytes, row-major from the top. */
  px: number[];
}

/** The dual-lane scene renderer demos consume. */
export interface EngineRenderer {
  /** Lane actually in use. */
  readonly backend: SubmissionBackend;
  /** Canvas colour format in use (WebGPU preferred format; WebGL2: rgba8). */
  format: string;
  /** Frames successfully presented to the canvas. */
  readonly presentCount: number;
  /**
   * Submit one frame; returns total draw calls + triangles
   * (shadow/AO passes included), main-pass-only counts, and
   * whether it was presented to the canvas.
   */
  render(scene: SubmissionScene): {
    drawCalls: number;
    triangles: number;
    mainDrawCalls: number;
    mainTriangles: number;
    presented: boolean;
  };
  /** Backend info strings (version/vendor/renderer when known). */
  info(): {
    backend: SubmissionBackend;
    version?: string;
    vendor?: string;
    renderer?: string;
  };
  /** Read back the last rendered scene's pixels. */
  sample(): Promise<SubmissionSample>;
  /** Last backend error string, or null. */
  error(): string | null;
  /**
   * Uniform/bind-group pool accounting (#257): allocations in the
   * last frame, cumulative creations, cache hits/misses, entries
   * held. WebGL2 uploads uniforms immediately (no per-draw
   * buffers/bind groups) and reports zeros.
   */
  poolStats(): PoolStats;
}

/** Sentinel key for the shared 1x1 fallback texture in WebGPU caches. */
const FALLBACK_TEX_KEY = { fallback: true };

const WGSL = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f, model: mat4x4f,
  cameraPos: vec3f, mode: f32,
  lightPos: vec3f, ambient: f32,
  lightColor: vec3f, intensity: f32,
  color: vec3f, pad0: f32,
  emissive: vec3f, pad1: f32,
  sh: array<vec4f, 9>,
  metalness: f32, useFace: f32, texFlags: f32, normalScale: f32,
  giOrigin: vec3f, giIntensity: f32,
  giSpacing: vec3f, giPad: f32,
  giDims: vec3f, occlusionStrength: f32,
  alphaMode: f32, alphaCutoff: f32, receiveShadow: f32, pad2: f32,
  shadowParams: vec4f, shadowParams2: vec4f,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var envTex: texture_cube<f32>;
@group(0) @binding(2) var envSamp: sampler;
struct CSMUniforms {
  shadowView: mat4x4f, cascadeVP: array<mat4x4f, 6>,
  splits: array<vec4f, 2>, cascadeBias: array<vec4f, 2>,
  keyPos: vec3f, texel: f32, keyColor: vec3f, pad: f32,
}
fn splitAt(i: i32) -> f32 { return csm.splits[i / 4][i % 4]; }
fn biasAt(i: i32) -> f32 { return csm.cascadeBias[i / 4][i % 4]; }
struct PBRUniforms {
  lightPos: array<vec4f, 8>, lightColor: array<vec4f, 8>,
  envRadiance: vec3f, lightRadius: f32,
  fillPos: vec3f, pad: f32, fillColor: vec3f, pad2: f32,
}
@group(0) @binding(6) var<uniform> pbr: PBRUniforms;
@group(0) @binding(7) var giTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> csm: CSMUniforms;
@group(0) @binding(4) var shadowTex: texture_depth_2d_array;
@group(0) @binding(5) var shadowSamp: sampler;
struct VertexOut {
  @location(0) worldPos: vec3f, @location(1) normal: vec3f,
  @location(2) color: vec3f, @builtin(position) position: vec4f,
  @location(3) uv: vec2f, @location(4) tangent: vec4f,
}
@vertex fn vs(@location(0) position: vec3f, @location(1) normal: vec3f,
              @location(2) color: vec3f) -> VertexOut {
  var o: VertexOut;
  let world = u.model * vec4f(position, 1.0);
  o.worldPos = world.xyz;
  o.normal = normalize((u.model * vec4f(normal, 0.0)).xyz);
  o.color = color;
  o.position = u.viewProj * world;
  o.uv = vec2f(0.0);
  o.tangent = vec4f(0.0);
  return o;
}
// Textured entry (#260): same output, plus UV + tangent attributes.
@vertex fn vsTex(@location(0) position: vec3f, @location(1) normal: vec3f,
              @location(2) color: vec3f, @location(3) uvIn: vec2f,
              @location(4) tangentIn: vec4f) -> VertexOut {
  var o: VertexOut;
  let world = u.model * vec4f(position, 1.0);
  o.worldPos = world.xyz;
  o.normal = normalize((u.model * vec4f(normal, 0.0)).xyz);
  o.color = color;
  o.position = u.viewProj * world;
  o.uv = uvIn;
  o.tangent = tangentIn;
  return o;
}
// Per-material textures (#260): bindings 0-9 = baseColor, metallicRoughness,
// normal, emissive, occlusion (texture, sampler each). Unit map is
// documented in the PR; group(0) stays env/CSM/PBR/GI as before.
@group(1) @binding(0) var baseColorTex: texture_2d<f32>;
@group(1) @binding(1) var baseColorSamp: sampler;
@group(1) @binding(2) var mrTex: texture_2d<f32>;
@group(1) @binding(3) var mrSamp: sampler;
@group(1) @binding(4) var normalTex: texture_2d<f32>;
@group(1) @binding(5) var normalSamp: sampler;
@group(1) @binding(6) var emissiveTex: texture_2d<f32>;
@group(1) @binding(7) var emissiveSamp: sampler;
@group(1) @binding(8) var occlusionTex: texture_2d<f32>;
@group(1) @binding(9) var occlusionSamp: sampler;
fn hasTex(flag: f32) -> bool { return (i32(u.texFlags) & i32(flag)) != 0; }
fn perturbNormal(nIn: vec3f, tangentIn: vec4f, uvIn: vec2f) -> vec3f {
  let n = normalize(nIn);
  let map = textureSample(normalTex, normalSamp, uvIn).rgb * 2.0 - 1.0;
  let xy = map.xy * u.normalScale;
  var t: vec3f;
  if (hasTex(32.0)) {
    t = normalize(tangentIn.xyz - n * dot(tangentIn.xyz, n));
  } else {
    // No tangent attribute: pick any vector perpendicular to n.
    let a = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0),
      abs(n.x) > 0.9);
    t = normalize(a - n * dot(a, n));
  }
  let b = normalize(cross(n, t) * select(1.0, -1.0, hasTex(32.0) && tangentIn.w < 0.0));
  return normalize(t * xy.x + b * xy.y + n * map.z);
}
fn shIrradiance(nIn: vec3f) -> vec3f {
  let n = normalize(nIn);
  let basis = array<f32, 9>(0.28209479, 0.48860252*n.y, 0.48860252*n.z,
    0.48860252*n.x, 1.158825*(n.x*n.x - n.y*n.y), 2.31765*n.x*n.y,
    2.31765*n.z*n.x, 2.31765*n.y*n.z, 0.15769568*(3.0*n.z*n.z - 1.0));
  var irr = vec3f(0.0);
  for (var i: i32 = 0; i < 9; i = i + 1) { irr += u.sh[i].xyz * basis[i]; }
  return irr;
}
fn giIrradiance(worldPos: vec3f, nIn: vec3f) -> vec3f {
  // Trilinear SH2 probe-grid interpolation (#234); mirrors
  // sampleGIProbeGrid in gi.ts. Texture: width 9 (coefficient),
  // height probeCount, x-fastest probe order.
  let g = clamp((worldPos - u.giOrigin) / u.giSpacing,
    vec3f(0.0), u.giDims - vec3f(1.0));
  let base = min(floor(g), u.giDims - vec3f(2.0));
  let frac = g - base;
  let n = normalize(nIn);
  let basis = array<f32, 9>(0.28209479, 0.48860252*n.y, 0.48860252*n.z,
    0.48860252*n.x, 1.158825*(n.x*n.x - n.y*n.y), 2.31765*n.x*n.y,
    2.31765*n.z*n.x, 2.31765*n.y*n.z, 0.15769568*(3.0*n.z*n.z - 1.0));
  var irr = vec3f(0.0);
  for (var cz = 0; cz < 2; cz = cz + 1) {
    for (var cy = 0; cy < 2; cy = cy + 1) {
      for (var cx = 0; cx < 2; cx = cx + 1) {
        let w = select(1.0 - frac.x, frac.x, cx == 1)
          * select(1.0 - frac.y, frac.y, cy == 1)
          * select(1.0 - frac.z, frac.z, cz == 1);
        let probe = i32(base.x) + cx
          + i32(u.giDims.x) * (i32(base.y) + cy
            + i32(u.giDims.y) * (i32(base.z) + cz));
        for (var k = 0; k < 9; k = k + 1) {
          irr += w * basis[k]
            * textureLoad(giTex, vec2i(k, probe), 0).rgb;
        }
      }
    }
  }
  return max(irr, vec3f(0.0));
}
fn pointShadow(worldPos: vec3f, n: vec3f) -> f32 {
  // Cube shadow map (#250): six faces in the CSM depth array,
  // face picked by dominant axis of (receiver - light); the face
  // VPs ride in csm.cascadeVP. PCF4 diagonal taps like CSM.
  // shadowParams = (enabled, bias, normalBias, texel);
  // shadowParams2 = (near, far, -, -). Face VPs carry the
  // [0,1] clip-z remap on this lane, so receiver depth is
  // sClip.z / sClip.w directly; v flips because WebGPU texture
  // v=0 is the top row while clip y is up.
  if (u.shadowParams.x < 0.5 || u.receiveShadow < 0.5) { return 1.0; }
  let pos = worldPos + n * u.shadowParams.z;
  let dir = pos - u.lightPos;
  let ad = abs(dir);
  var face = 0;
  if (ad.x >= ad.y && ad.x >= ad.z) { face = select(1, 0, dir.x > 0.0); }
  else if (ad.y >= ad.z) { face = select(3, 2, dir.y > 0.0); }
  else { face = select(5, 4, dir.z > 0.0); }
  let sClip = csm.cascadeVP[face] * vec4f(pos, 1.0);
  if (sClip.w <= 0.0) { return 1.0; }
  let ndc = sClip.xyz / sClip.w;
  if (ndc.z <= 0.0 || ndc.z >= 1.0) { return 1.0; }
  let suv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let d = ndc.z;
  let texel = u.shadowParams.w;
  let bias = u.shadowParams.y;
  var lit = 0.0;
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), face, 0));
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), face, 0));
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), face, 0));
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), face, 0));
  return lit * 0.25;
}
@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
  // #261 alpha: MASK discards below cutoff (textured baseColor only);
  // BLEND passes texture alpha through to the framebuffer alpha.
  var outAlpha = 1.0;
  if (hasTex(1.0)) {
    let a = textureSample(baseColorTex, baseColorSamp, in.uv).a;
    if (u.alphaMode > 0.5 && u.alphaMode < 1.5 && a < u.alphaCutoff) { discard; }
    if (u.alphaMode > 1.5) { outAlpha = a; }
  }
  let base = in.color * u.color;
  var rgb = base;
  if (u.mode < 0.5) {
    let n = normalize(in.normal);
    let toLight = u.lightPos - in.worldPos;
    let dist = length(toLight);
    let l = toLight / max(dist, 0.0001);
    let diff = max(dot(n, l), 0.0);
    let atten = u.intensity / (1.0 + 0.12 * dist * dist);
    let v = normalize(u.cameraPos - in.worldPos);
    let h = normalize(l + v);
    let spec = pow(max(dot(n, h), 0.0), 48.0) * 0.35;
    let shadow = pointShadow(in.worldPos, n);
    rgb = base * (u.ambient + u.lightColor * diff * atten * shadow)
        + u.lightColor * spec * atten * shadow;
  } else if (u.mode > 4.5 && u.mode < 5.5) {
    // Textured material (#260): flags select which slots sample.
    // Factor-only meshes (flags 0) take the exact pre-#260 path.
    var n = normalize(in.normal);
    var metal = u.metalness;
    var rough = u.pad0;
    var albedo = select(base, in.color, u.useFace > 0.5);
    var occ = 1.0;
    if (hasTex(1.0)) { albedo = textureSample(baseColorTex, baseColorSamp, in.uv).rgb * u.color; }
    if (hasTex(2.0)) {
      let mr = textureSample(mrTex, mrSamp, in.uv);
      metal = u.metalness * mr.b;
      rough = u.pad0 * mr.g;
    }
    if (hasTex(4.0)) { n = perturbNormal(in.normal, in.tangent, in.uv); }
    if (hasTex(16.0)) { occ = mix(1.0, textureSample(occlusionTex, occlusionSamp, in.uv).r, u.occlusionStrength); }
    var radiance = vec3f(0.0);
    for (var i: i32 = 0; i < 8; i = i + 1) {
      let toLight = pbr.lightPos[i].xyz - in.worldPos;
      let dist = length(toLight);
      if (dist < pbr.lightRadius && dist > 0.0001) {
        let l = toLight / dist;
        let atten = pow(1.0 - dist / pbr.lightRadius, 2.0);
        let ndl = max(dot(n, l), 0.0);
        let h = normalize(l + vec3f(0.0, 0.0, -1.0));
        let spec = pow(max(dot(n, h), 0.0), mix(32.0, 4.0, rough)) * metal;
        radiance += albedo * occ * pbr.lightColor[i].xyz * ndl * atten
          + pbr.lightColor[i].xyz * spec * atten;
      }
    }
    let lPos = csm.shadowView * vec4f(in.worldPos, 1.0);
    var ci = 5;
    for (var i: i32 = 0; i < 6; i = i + 1) {
      if (-lPos.z < splitAt(i + 1)) { ci = i; break; } }
    var shadow = 1.0;
    let sClip = csm.cascadeVP[ci] * vec4f(in.worldPos, 1.0);
    if (all(abs(sClip.xy) < vec2(1.0))) {
      let suv = sClip.xy * 0.5 + 0.5;
      let d = sClip.z * 0.5 + 0.5;
      let texel = select(1.0 / 1024.0, csm.texel, csm.texel > 0.0);
      let bias = biasAt(ci);
      var lit = 0.0;
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), ci, 0));
      shadow = lit * 0.25; }
    let keyDir = normalize(csm.keyPos - in.worldPos);
    let keyNdl = max(dot(n, keyDir), 0.0);
    let kh = normalize(keyDir + vec3f(0.0, 0.0, -1.0));
    let keySpec = pow(max(dot(n, kh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * csm.keyColor * keyNdl * shadow
      + csm.keyColor * keySpec * shadow;
    let fillDir = normalize(pbr.fillPos - in.worldPos);
    let fillNdl = max(dot(n, fillDir), 0.0);
    let fh = normalize(fillDir + vec3f(0.0, 0.0, -1.0));
    let fillSpec = pow(max(dot(n, fh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * pbr.fillColor * fillNdl + pbr.fillColor * fillSpec;
    let f0 = mix(vec3f(0.04), albedo, metal);
    radiance += albedo * occ * pbr.envRadiance * (1.0 - metal)
      + f0 * pbr.envRadiance * (1.0 - rough) * (0.4 + 0.6 * max(n.y, 0.0));
    let x = max(radiance, vec3f(0.0));
    let aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14),
      vec3f(0.0), vec3f(1.0));
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3f(1.0 / 2.4)) - 0.055,
      step(vec3f(0.0031308), aces));
  } else if (u.mode > 3.5 && u.mode < 4.5) {
    let n = normalize(in.normal);
    let viewDir = normalize(in.worldPos - u.cameraPos);
    let refl = reflect(viewDir, n);
    let spec = textureSampleLevel(envTex, envSamp, refl,
      clamp(u.pad0, 0.0, 1.0) * u.pad1).rgb;
    let diff = textureSampleLevel(envTex, envSamp, n, u.pad1).rgb;
    let probe = shIrradiance(in.normal);
    let lPos = csm.shadowView * vec4f(in.worldPos, 1.0);
    var ci = 5;
    for (var i: i32 = 0; i < 6; i = i + 1) {
      if (-lPos.z < splitAt(i + 1)) { ci = i; break; } }
    var shadow = 1.0;
    let sClip = csm.cascadeVP[ci] * vec4f(in.worldPos, 1.0);
    if (all(abs(sClip.xy) < vec2(1.0))) {
      let suv = sClip.xy * 0.5 + 0.5;
      let d = sClip.z * 0.5 + 0.5;
      let texel = select(1.0 / 1024.0, csm.texel, csm.texel > 0.0);
      let bias = biasAt(ci);
      var lit = 0.0;
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), ci, 0));
      shadow = lit * 0.25; }
    let keyDir = normalize(csm.keyPos - in.worldPos);
    let key = max(dot(n, keyDir), 0.0) * shadow;
    rgb = base * (0.15 + diff * 0.3 + spec * 0.5 + probe * 0.45 / 3.14159265
        + csm.keyColor * key);
  } else if (u.mode > 2.5 && u.mode < 3.5) {
    let n = normalize(in.normal);
    let viewDir = normalize(in.worldPos - u.cameraPos);
    let refl = reflect(viewDir, n);
    let spec = textureSampleLevel(envTex, envSamp, refl,
      clamp(u.pad0, 0.0, 1.0) * u.pad1).rgb;
    let diff = textureSampleLevel(envTex, envSamp, n, u.pad1).rgb;
    rgb = base * (0.15 + diff * 0.4 + spec * 1.2);
  } else if (u.mode > 5.5) {
    // GI (#234): direct point light + baked probe-grid irradiance.
    let n = normalize(in.normal);
    let toLight = u.lightPos - in.worldPos;
    let dist = length(toLight);
    let l = toLight / max(dist, 0.0001);
    let diff = max(dot(n, l), 0.0);
    let atten = u.intensity / (1.0 + 0.12 * dist * dist);
    let v = normalize(u.cameraPos - in.worldPos);
    let h = normalize(l + v);
    let spec = pow(max(dot(n, h), 0.0), 48.0) * 0.12;
    // Direct term shadowed (#250); GI probe term unshadowed.
    let shadow = pointShadow(in.worldPos, n);
    rgb = base * (u.ambient + u.lightColor * diff * atten * shadow
        + u.giIntensity * giIrradiance(in.worldPos, n) / 3.14159265)
        + u.lightColor * spec * atten * shadow;
  } else if (u.mode > 1.5 && u.mode < 2.5) {
    rgb = base * (0.15 + shIrradiance(in.normal) / 3.14159265);
  }
  // Interleaved-gradient-noise dither (+/-0.5/255): smooth gradients
  // (point-light falloff) otherwise quantize to visible 8-bit contour
  // bands on the rgba8 canvas (Brady, 2026-12-28).
  let ign = fract(52.9829189 * fract(dot(in.position.xy,
    vec2f(0.06711056, 0.00583715))));
  let emissive = select(u.emissive, u.emissive * textureSample(emissiveTex, emissiveSamp, in.uv).rgb, hasTex(8.0));
  return vec4f(rgb + emissive + (ign - 0.5) / 255.0, outAlpha);
}`;

const AO_WGSL = /* wgsl */ `
struct AOUniforms { invVP: mat4x4f, proj: mat4x4f, upView: vec3f, resolution: vec2f, radius: f32, bias: f32, intensity: f32 }
@group(0) @binding(0) var<uniform> ao: AOUniforms;
@group(0) @binding(1) var<uniform> kernel: array<vec3f, 32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var depthSampler: sampler;
@group(0) @binding(4) var colorTex: texture_2d<f32>;
@group(0) @binding(5) var colorSampler: sampler;
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[idx], 0.0, 1.0); }
@fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let uv = position.xy / ao.resolution;
  let depth = textureSampleLevel(depthTex, depthSampler, uv, 0);
  let ndc = vec3(uv.x * 2.0 - 1.0, -(uv.y * 2.0 - 1.0), depth * 2.0 - 1.0);
  var viewPos = ao.invVP * vec4f(ndc, 1.0);
  viewPos /= viewPos.w;
  var hits = 0;
  for (var i: i32 = 0; i < 32; i = i + 1) {
    let samplePos = viewPos.xyz + kernel[i] * ao.radius;
    let clip = ao.proj * vec4f(samplePos, 1.0);
    if (clip.w <= 0.0001) { continue; }
    let suvNdc = clip.xy / clip.w * 0.5 + 0.5;
    let suv = vec2(suvNdc.x, 1.0 - suvNdc.y);
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) { continue; }
    let sampled = textureSampleLevel(depthTex, depthSampler, suv, 0);
    let depthAtSample = (clip.z / clip.w + 1.0) * 0.5;
    if (sampled < depthAtSample - ao.bias) { hits = hits + 1; } }
  let occlusion = 1.0 - f32(hits) / 32.0;
  let factor = 1.0 - (1.0 - occlusion * occlusion) * ao.intensity;
  let ign = fract(52.9829189 * fract(dot(position.xy,
    vec2f(0.06711056, 0.00583715))));
  return vec4f(textureSampleLevel(colorTex, colorSampler, uv, 0).rgb * factor
    + (ign - 0.5) / 255.0, 1.0); }`;

const GLSL_VERT = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 color;
layout(location=3) in vec2 uvIn;
layout(location=4) in vec4 tangentIn;
uniform mat4 uViewProj; uniform mat4 uModel;
out vec3 vWorld; out vec3 vNormal; out vec3 vColor;
out vec2 vUv; out vec4 vTangent;
void main() {
  vec4 world = uModel * vec4(position, 1.0);
  vWorld = world.xyz;
  vNormal = normalize(mat3(uModel) * normal);
  vColor = color;
  vUv = uvIn;
  vTangent = tangentIn;
  gl_Position = uViewProj * world;
}`;

const GLSL_FRAG = `#version 300 es
precision highp float;
in vec3 vWorld; in vec3 vNormal; in vec3 vColor;
in vec2 vUv; in vec4 vTangent;
uniform vec3 uCameraPos; uniform float uMode;
uniform vec3 uLightPos; uniform float uAmbient;
uniform vec3 uLightColor; uniform float uIntensity;
uniform vec3 uColor; uniform vec3 uEmissive;
uniform vec3 uSh[9];
uniform sampler2D uBaseColorTex; uniform sampler2D uMrTex;
uniform sampler2D uNormalTex; uniform sampler2D uEmissiveTex;
uniform sampler2D uOcclusionTex;
uniform samplerCube uEnvTex; uniform float uRoughness; uniform float uMaxLevel;
uniform sampler2D uShadowMaps[6]; uniform mat4 uShadowVPs[6];
uniform mat4 uShadowView; uniform float uSplits[7]; uniform float uCascadeBias[6];
uniform vec3 uKeyPos; uniform vec3 uKeyColor; uniform float uTexel;
uniform float uMetalness; uniform float uUseFace;
uniform float uTexFlags; uniform float uNormalScale; uniform float uOcclusionStrength;
uniform float uAlphaMode; uniform float uAlphaCutoff;
uniform vec3 uLightPos8[8]; uniform vec3 uLightColor8[8];
uniform float uLightRadius; uniform vec3 uEnvRadiance;
uniform vec3 uFillPos; uniform vec3 uFillColor;
uniform sampler2D uGiTex;
uniform vec4 uShadowParams; uniform float uReceiveShadow;
uniform vec3 uGiOrigin; uniform float uGiIntensity;
uniform vec3 uGiSpacing; uniform vec3 uGiDims;
out vec4 fragColor;
vec3 shIrradiance(vec3 nIn) {
  vec3 n = normalize(nIn);
  float basis[9];
  basis[0] = 0.28209479; basis[1] = 0.48860252*n.y; basis[2] = 0.48860252*n.z;
  basis[3] = 0.48860252*n.x; basis[4] = 1.158825*(n.x*n.x - n.y*n.y);
  basis[5] = 2.31765*n.x*n.y; basis[6] = 2.31765*n.z*n.x;
  basis[7] = 2.31765*n.y*n.z; basis[8] = 0.15769568*(3.0*n.z*n.z - 1.0);
  vec3 irr = vec3(0.0);
  for (int i = 0; i < 9; i++) irr += uSh[i] * basis[i];
  return irr;
}
vec3 giIrradiance(vec3 worldPos, vec3 nIn) {
  // Trilinear SH2 probe-grid interpolation (#234), GLSL mirror of
  // the WGSL giIrradiance / gi.ts sampleGIProbeGrid.
  vec3 g = clamp((worldPos - uGiOrigin) / uGiSpacing,
    vec3(0.0), uGiDims - vec3(1.0));
  vec3 base = min(floor(g), uGiDims - vec3(2.0));
  vec3 frac = g - base;
  vec3 n = normalize(nIn);
  float basis[9];
  basis[0] = 0.28209479; basis[1] = 0.48860252*n.y; basis[2] = 0.48860252*n.z;
  basis[3] = 0.48860252*n.x; basis[4] = 1.158825*(n.x*n.x - n.y*n.y);
  basis[5] = 2.31765*n.x*n.y; basis[6] = 2.31765*n.z*n.x;
  basis[7] = 2.31765*n.y*n.z; basis[8] = 0.15769568*(3.0*n.z*n.z - 1.0);
  vec3 irr = vec3(0.0);
  for (int cz = 0; cz < 2; cz++)
    for (int cy = 0; cy < 2; cy++)
      for (int cx = 0; cx < 2; cx++) {
        float w = (cx == 1 ? frac.x : 1.0 - frac.x)
          * (cy == 1 ? frac.y : 1.0 - frac.y)
          * (cz == 1 ? frac.z : 1.0 - frac.z);
        int probe = int(base.x) + cx
          + int(uGiDims.x) * (int(base.y) + cy
            + int(uGiDims.y) * (int(base.z) + cz));
        for (int k = 0; k < 9; k++)
          irr += w * basis[k] * texelFetch(uGiTex, ivec2(k, probe), 0).rgb;
      }
  return max(irr, vec3(0.0));
}
float pcf4(sampler2D depthMap, vec2 uv, float d, float texel, float bias);
float pointShadow(vec3 worldPos, vec3 n) {
  // Cube shadow map (#250), GLSL mirror of the WGSL pointShadow:
  // six faces in the CSM shadow-map units, face by dominant axis,
  // face VPs in uShadowVPs. GL clip space, so receiver depth is
  // ndc.z * 0.5 + 0.5 and v needs no flip.
  // uShadowParams = (enabled, bias, normalBias, texel).
  if (uShadowParams.x < 0.5 || uReceiveShadow < 0.5) return 1.0;
  vec3 pos = worldPos + n * uShadowParams.z;
  vec3 dir = pos - uLightPos;
  vec3 ad = abs(dir);
  int face = 0;
  if (ad.x >= ad.y && ad.x >= ad.z) face = dir.x > 0.0 ? 0 : 1;
  else if (ad.y >= ad.z) face = dir.y > 0.0 ? 2 : 3;
  else face = dir.z > 0.0 ? 4 : 5;
  vec4 sClip = vec4(0.0);
  if (face == 0) sClip = uShadowVPs[0] * vec4(pos, 1.0);
  if (face == 1) sClip = uShadowVPs[1] * vec4(pos, 1.0);
  if (face == 2) sClip = uShadowVPs[2] * vec4(pos, 1.0);
  if (face == 3) sClip = uShadowVPs[3] * vec4(pos, 1.0);
  if (face == 4) sClip = uShadowVPs[4] * vec4(pos, 1.0);
  if (face == 5) sClip = uShadowVPs[5] * vec4(pos, 1.0);
  if (sClip.w <= 0.0) return 1.0;
  vec3 ndc = sClip.xyz / sClip.w;
  if (ndc.z <= -1.0 || ndc.z >= 1.0) return 1.0;
  vec2 suv = ndc.xy * 0.5 + 0.5;
  float d = ndc.z * 0.5 + 0.5;
  float texel = uShadowParams.w;
  float bias = uShadowParams.y;
  float lit = 0.0;
  if (face == 0) lit = pcf4(uShadowMaps[0], suv, d, texel, bias) * 4.0;
  if (face == 1) lit = pcf4(uShadowMaps[1], suv, d, texel, bias) * 4.0;
  if (face == 2) lit = pcf4(uShadowMaps[2], suv, d, texel, bias) * 4.0;
  if (face == 3) lit = pcf4(uShadowMaps[3], suv, d, texel, bias) * 4.0;
  if (face == 4) lit = pcf4(uShadowMaps[4], suv, d, texel, bias) * 4.0;
  if (face == 5) lit = pcf4(uShadowMaps[5], suv, d, texel, bias) * 4.0;
  return lit * 0.25;
}
float pcf4(sampler2D depthMap, vec2 uv, float d, float texel, float bias) {
  float lit = 0.0;
  lit += step(d - bias, texture(depthMap, uv + vec2(-texel, -texel)).r);
  lit += step(d - bias, texture(depthMap, uv + vec2(texel, -texel)).r);
  lit += step(d - bias, texture(depthMap, uv + vec2(-texel, texel)).r);
  lit += step(d - bias, texture(depthMap, uv + vec2(texel, texel)).r);
  return lit * 0.25;
}
bool hasTex(float flag) { return (int(uTexFlags) & int(flag)) != 0; }
vec3 perturbNormal(vec3 nIn, vec4 tangentIn, vec2 uvIn) {
  vec3 n = normalize(nIn);
  vec3 map = textureLod(uNormalTex, uvIn, 0.0).rgb * 2.0 - 1.0;
  vec2 xy = map.xy * uNormalScale;
  vec3 t;
  if (hasTex(32.0)) {
    t = normalize(tangentIn.xyz - n * dot(tangentIn.xyz, n));
  } else {
    vec3 a = abs(n.x) > 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    t = normalize(a - n * dot(a, n));
  }
  vec3 b = normalize(cross(n, t) * ((hasTex(32.0) && tangentIn.w < 0.0) ? -1.0 : 1.0));
  return normalize(t * xy.x + b * xy.y + n * map.z);
}
void main() {
  // #261 alpha: MASK discards below cutoff (textured baseColor only);
  // BLEND passes texture alpha through to the framebuffer alpha.
  float outAlpha = 1.0;
  if (hasTex(1.0)) {
    float a = textureLod(uBaseColorTex, vUv, 0.0).a;
    if (uAlphaMode > 0.5 && uAlphaMode < 1.5 && a < uAlphaCutoff) discard;
    if (uAlphaMode > 1.5) outAlpha = a;
  }
  vec3 base = vColor * uColor;
  vec3 rgb = base;
  if (uMode < 0.5) {
    vec3 n = normalize(vNormal);
    vec3 toLight = uLightPos - vWorld;
    float dist = length(toLight);
    vec3 l = toLight / max(dist, 0.0001);
    float diff = max(dot(n, l), 0.0);
    float atten = uIntensity / (1.0 + 0.12 * dist * dist);
    vec3 v = normalize(uCameraPos - vWorld);
    vec3 h = normalize(l + v);
    float spec = pow(max(dot(n, h), 0.0), 48.0) * 0.35;
    float shadow = pointShadow(vWorld, n);
    rgb = base * (uAmbient + uLightColor * diff * atten * shadow)
        + uLightColor * spec * atten * shadow;
  } else if (uMode > 3.5 && uMode < 4.5) {
    vec3 n = normalize(vNormal);
    vec3 viewDir = normalize(vWorld - uCameraPos);
    vec3 refl = reflect(viewDir, n);
    vec3 spec = textureLod(uEnvTex, refl, clamp(uRoughness, 0.0, 1.0) * uMaxLevel).rgb;
    vec3 diff = textureLod(uEnvTex, n, uMaxLevel).rgb;
    vec3 probe = shIrradiance(vNormal);
    vec4 lPos = uShadowView * vec4(vWorld, 1.0);
    int ci = 5;
    for (int i = 0; i < 6; i++) { if (-lPos.z < uSplits[i + 1]) { ci = i; break; } }
    float shadow = 1.0;
    vec4 sClip = vec4(0.0);
    if (ci == 0) sClip = uShadowVPs[0] * vec4(vWorld, 1.0);
    if (ci == 1) sClip = uShadowVPs[1] * vec4(vWorld, 1.0);
    if (ci == 2) sClip = uShadowVPs[2] * vec4(vWorld, 1.0);
    if (ci == 3) sClip = uShadowVPs[3] * vec4(vWorld, 1.0);
    if (ci == 4) sClip = uShadowVPs[4] * vec4(vWorld, 1.0);
    if (ci == 5) sClip = uShadowVPs[5] * vec4(vWorld, 1.0);
    if (all(lessThan(abs(sClip.xy), vec2(1.0)))) {
      vec2 suv = sClip.xy * 0.5 + 0.5;
      float d = sClip.z * 0.5 + 0.5;
      float texel = uTexel > 0.0 ? uTexel : 1.0 / 1024.0;
      if (ci == 0) shadow = pcf4(uShadowMaps[0], suv, d, texel, uCascadeBias[0]);
      if (ci == 1) shadow = pcf4(uShadowMaps[1], suv, d, texel, uCascadeBias[1]);
      if (ci == 2) shadow = pcf4(uShadowMaps[2], suv, d, texel, uCascadeBias[2]);
      if (ci == 3) shadow = pcf4(uShadowMaps[3], suv, d, texel, uCascadeBias[3]);
      if (ci == 4) shadow = pcf4(uShadowMaps[4], suv, d, texel, uCascadeBias[4]);
      if (ci == 5) shadow = pcf4(uShadowMaps[5], suv, d, texel, uCascadeBias[5]);
    }
    vec3 keyDir = normalize(uKeyPos - vWorld);
    float key = max(dot(n, keyDir), 0.0) * shadow;
    rgb = base * (0.15 + diff * 0.3 + spec * 0.5 + probe * 0.45 / 3.14159265
        + uKeyColor * key);
  } else if (uMode > 4.5 && uMode < 5.5) {
    // Textured material (#260): flags select which slots sample.
    vec3 n = normalize(vNormal);
    float metal = uMetalness;
    float rough = uRoughness;
    vec3 albedo = uUseFace > 0.5 ? vColor : base;
    float occ = 1.0;
    if (hasTex(1.0)) albedo = textureLod(uBaseColorTex, vUv, 0.0).rgb * uColor;
    if (hasTex(2.0)) {
      vec4 mr = textureLod(uMrTex, vUv, 0.0);
      metal = uMetalness * mr.b;
      rough = uRoughness * mr.g;
    }
    if (hasTex(4.0)) n = perturbNormal(vNormal, vTangent, vUv);
    if (hasTex(16.0)) occ = mix(1.0, textureLod(uOcclusionTex, vUv, 0.0).r, uOcclusionStrength);
    vec3 radiance = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      vec3 toLight = uLightPos8[i] - vWorld;
      float dist = length(toLight);
      if (dist < uLightRadius && dist > 0.0001) {
        vec3 l = toLight / dist;
        float atten = pow(1.0 - dist / uLightRadius, 2.0);
        float ndl = max(dot(n, l), 0.0);
        vec3 h = normalize(l + vec3(0.0, 0.0, -1.0));
        float spec = pow(max(dot(n, h), 0.0), mix(32.0, 4.0, rough)) * metal;
        radiance += albedo * occ * uLightColor8[i] * ndl * atten
          + uLightColor8[i] * spec * atten;
      }
    }
    vec4 lPos = uShadowView * vec4(vWorld, 1.0);
    int ci = 5;
    for (int i = 0; i < 6; i++) { if (-lPos.z < uSplits[i + 1]) { ci = i; break; } }
    float shadow = 1.0;
    vec4 sClip = vec4(0.0);
    if (ci == 0) sClip = uShadowVPs[0] * vec4(vWorld, 1.0);
    if (ci == 1) sClip = uShadowVPs[1] * vec4(vWorld, 1.0);
    if (ci == 2) sClip = uShadowVPs[2] * vec4(vWorld, 1.0);
    if (ci == 3) sClip = uShadowVPs[3] * vec4(vWorld, 1.0);
    if (ci == 4) sClip = uShadowVPs[4] * vec4(vWorld, 1.0);
    if (ci == 5) sClip = uShadowVPs[5] * vec4(vWorld, 1.0);
    if (all(lessThan(abs(sClip.xy), vec2(1.0)))) {
      vec2 suv = sClip.xy * 0.5 + 0.5;
      float d = sClip.z * 0.5 + 0.5;
      float texel = uTexel > 0.0 ? uTexel : 1.0 / 1024.0;
      if (ci == 0) shadow = pcf4(uShadowMaps[0], suv, d, texel, uCascadeBias[0]);
      if (ci == 1) shadow = pcf4(uShadowMaps[1], suv, d, texel, uCascadeBias[1]);
      if (ci == 2) shadow = pcf4(uShadowMaps[2], suv, d, texel, uCascadeBias[2]);
      if (ci == 3) shadow = pcf4(uShadowMaps[3], suv, d, texel, uCascadeBias[3]);
      if (ci == 4) shadow = pcf4(uShadowMaps[4], suv, d, texel, uCascadeBias[4]);
      if (ci == 5) shadow = pcf4(uShadowMaps[5], suv, d, texel, uCascadeBias[5]);
    }
    vec3 keyDir = normalize(uKeyPos - vWorld);
    float keyNdl = max(dot(n, keyDir), 0.0);
    vec3 kh = normalize(keyDir + vec3(0.0, 0.0, -1.0));
    float keySpec = pow(max(dot(n, kh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * uKeyColor * keyNdl * shadow + uKeyColor * keySpec * shadow;
    vec3 fillDir = normalize(uFillPos - vWorld);
    float fillNdl = max(dot(n, fillDir), 0.0);
    vec3 fh = normalize(fillDir + vec3(0.0, 0.0, -1.0));
    float fillSpec = pow(max(dot(n, fh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * uFillColor * fillNdl + uFillColor * fillSpec;
    vec3 f0 = mix(vec3(0.04), albedo, metal);
    radiance += albedo * occ * uEnvRadiance * (1.0 - metal)
      + f0 * uEnvRadiance * (1.0 - rough) * (0.4 + 0.6 * max(n.y, 0.0));
    vec3 x = max(radiance, vec3(0.0));
    vec3 aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3(1.0 / 2.4)) - 0.055,
      step(vec3(0.0031308), aces));
  } else if (uMode > 2.5 && uMode < 3.5) {
    vec3 n = normalize(vNormal);
    vec3 viewDir = normalize(vWorld - uCameraPos);
    vec3 refl = reflect(viewDir, n);
    vec3 spec = textureLod(uEnvTex, refl, clamp(uRoughness, 0.0, 1.0) * uMaxLevel).rgb;
    vec3 diff = textureLod(uEnvTex, n, uMaxLevel).rgb;
    rgb = base * (0.15 + diff * 0.4 + spec * 1.2);
  } else if (uMode > 5.5) {
    vec3 n = normalize(vNormal);
    vec3 toLight = uLightPos - vWorld;
    float dist = length(toLight);
    vec3 l = toLight / max(dist, 0.0001);
    float diff = max(dot(n, l), 0.0);
    float atten = uIntensity / (1.0 + 0.12 * dist * dist);
    vec3 v = normalize(uCameraPos - vWorld);
    vec3 h = normalize(l + v);
    float spec = pow(max(dot(n, h), 0.0), 48.0) * 0.12;
    float shadow = pointShadow(vWorld, n);
    rgb = base * (uAmbient + uLightColor * diff * atten * shadow
        + uGiIntensity * giIrradiance(vWorld, n) / 3.14159265)
        + uLightColor * spec * atten * shadow;
  } else if (uMode > 1.5 && uMode < 2.5) {
    rgb = base * (0.15 + shIrradiance(vNormal) / 3.14159265);
  }
  // IGN dither, matching the WebGPU lane (see WGSL fs).
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy,
    vec2(0.06711056, 0.00583715))));
  vec3 emissive = hasTex(8.0) ? uEmissive * textureLod(uEmissiveTex, vUv, 0.0).rgb : uEmissive;
  fragColor = vec4(rgb + emissive + (ign - 0.5) / 255.0, outAlpha);
}`;

/** Cube face forward/up axes, index order +X,-X,+Y,-Y,+Z,-Z. The
 *  fragment shaders pick the face by dominant axis of
 *  (receiver - light), which must match this order. */
export const POINT_SHADOW_FACES: readonly {
  dir: readonly [number, number, number];
  up: readonly [number, number, number];
}[] = [
  { dir: [1, 0, 0], up: [0, 1, 0] },
  { dir: [-1, 0, 0], up: [0, 1, 0] },
  { dir: [0, 1, 0], up: [0, 0, -1] },
  { dir: [0, -1, 0], up: [0, 0, 1] },
  { dir: [0, 0, 1], up: [0, 1, 0] },
  { dir: [0, 0, -1], up: [0, 1, 0] },
];

/**
 * Six 90-degree perspective view-projections from the light, one
 * per cube face (#250). `remapDepth` bakes the GL [-1,1] -> [0,1]
 * clip-z remap into the matrix for the WebGPU lane (whose clip
 * z is [0,w] and whose depth texture stores z/w directly); the
 * WebGL2 lane keeps GL clip space and its shader remaps. Either
 * way the stored depth and the shader's receiver depth agree,
 * and receivers closer than `near` / beyond `far` compare lit.
 */
export function pointShadowFaceVPs(
  position: readonly [number, number, number],
  near: number,
  far: number,
  remapDepth: boolean,
): Float32Array[] {
  const proj = matPerspective(Math.PI / 2, 1, near, far);
  if (remapDepth) {
    // z' = 0.5*z + 0.5*w (row 2 of the projection).
    proj[10] = proj[10] * 0.5 + proj[11] * 0.5;
    proj[14] = proj[14] * 0.5 + proj[15] * 0.5;
  }
  return POINT_SHADOW_FACES.map(({ dir, up }) =>
    matMul(
      proj,
      matLookAt(
        [position[0], position[1], position[2]],
        [position[0] + dir[0], position[1] + dir[1], position[2] + dir[2]],
        [up[0], up[1], up[2]],
      ),
    ),
  );
}

/**
 * Pack point-shadow face VPs into the CSM uniform layout (136
 * floats): the fragment shaders read `cascadeVP[face]` exactly
 * like a cascade, so no new binding is needed on either lane.
 */
export function packPointShadowUniforms(
  scene: SubmissionScene,
  remapDepth: boolean,
): Float32Array {
  const u = new Float32Array(136);
  const shadow = resolvePointShadow(scene);
  if (!shadow || !scene.light) return u;
  const vps = pointShadowFaceVPs(
    scene.light.position,
    shadow.near,
    shadow.far,
    remapDepth,
  );
  for (let i = 0; i < 6; i++) u.set(vps[i]!.subarray(0, 16), 16 + i * 16);
  u[131] = 1 / shadow.mapSize;
  return u;
}

/** Meshes that cast into a shadow map (CSM and point, #250).
 *  Triangles by default, lines never, BLEND never (writes no
 *  depth, #261), opt-out per mesh.
 */
export function shadowCasters(scene: SubmissionScene): SubmissionMesh[] {
  return scene.meshes.filter(
    (m) =>
      !m.lines && m.castShadow !== false && !resolveAlphaMode(m.material).blend,
  );
}

/**
 * The six depth passes a scene needs this frame, whichever shadow
 * system owns the layers: CSM cascades (`combined`/`pbr`) or
 * point-light cube faces (`lit`/`gi`, #250). Null = no shadow
 * passes. Recomputed per frame, so a moving light's shadow map
 * tracks it with no invalidation bookkeeping.
 */
export function shadowPlan(
  scene: SubmissionScene,
  remapDepth: boolean,
): {
  vps: Float32Array[];
  resolution: number;
  casters: SubmissionMesh[];
} | null {
  if (scene.csm)
    return {
      vps: scene.csm.cascadeVPs,
      resolution: scene.csm.resolution ?? 512,
      casters: shadowCasters(scene),
    };
  const shadow = resolvePointShadow(scene);
  if (!shadow || !scene.light) return null;
  return {
    vps: pointShadowFaceVPs(
      scene.light.position,
      shadow.near,
      shadow.far,
      remapDepth,
    ),
    resolution: shadow.mapSize,
    casters: shadowCasters(scene),
  };
}

class WebGL2Renderer implements EngineRenderer {
  readonly backend: SubmissionBackend = "webgl2";
  readonly format = "rgba8unorm";
  presentCount = 0;
  private gl: any;
  private canvas: any;
  private program: any;
  private uniforms = new Map<string, any>();
  private buffers = new WeakMap<
    object,
    { vbo: any; ibo: any; uvb?: any; tanb?: any }
  >();
  private envTextures = new WeakMap<object, any>();
  private giTextures = new WeakMap<object, any>();
  private giVersions = new WeakMap<object, number>();
  private dummyGi: any;
  private materialTextures = new WeakMap<object, { tex: any; sampler: any }>();
  private fallbackTex: any;
  private dummyCube: any;
  private depthProgram: any;
  private depthUniforms = new Map<string, any>();
  private shadowMaps: { tex: any; fbo: any }[] = [];
  private shadowRes = 0;
  private lastError: string | null = null;

  private envTexture(chain: Uint8Array[][] | undefined) {
    const gl = this.gl;
    if (!chain) return null;
    let tex = this.envTextures.get(chain);
    if (tex) return tex;
    tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
    chain.forEach((level, lvl) => {
      const size = Math.sqrt(level[0]!.length / 4);
      level.forEach((face, f) => {
        gl.texImage2D(
          gl.TEXTURE_CUBE_MAP_POSITIVE_X + f,
          lvl,
          gl.RGBA,
          size,
          size,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          face,
        );
      });
    });
    gl.texParameteri(
      gl.TEXTURE_CUBE_MAP,
      gl.TEXTURE_MIN_FILTER,
      gl.LINEAR_MIPMAP_LINEAR,
    );
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(
      gl.TEXTURE_CUBE_MAP,
      gl.TEXTURE_MAX_LEVEL,
      chain.length - 1,
    );
    this.envTextures.set(chain, tex);
    return tex;
  }

  /** GI probe-grid data texture (#234): 9 x probeCount RGBA32F.
   *  Cached per grid object, re-uploaded when `gi.version` changes
   *  (dynamic relight mutates coefficients in place); dummy 9x1
   *  when the scene has no GI so the sampler never shares unit 0
   *  with the env cube. */
  private giTexture(gi: SubmissionGI | undefined) {
    const gl = this.gl;
    if (!this.dummyGi) {
      this.dummyGi = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.dummyGi);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32F,
        9,
        1,
        0,
        gl.RGBA,
        gl.FLOAT,
        new Float32Array(9 * 4),
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    if (!gi) return this.dummyGi;
    let tex = this.giTextures.get(gi);
    if (tex && this.giVersions.get(gi) === (gi.version ?? 0)) return tex;
    const probeCount = gi.dims[0] * gi.dims[1] * gi.dims[2];
    const data = new Float32Array(9 * probeCount * 4);
    for (let probe = 0; probe < probeCount; probe++)
      for (let k = 0; k < 9; k++) {
        const dst = (probe * 9 + k) * 4;
        data[dst] = gi.coefficients[probe * 27 + k * 3] ?? 0;
        data[dst + 1] = gi.coefficients[probe * 27 + k * 3 + 1] ?? 0;
        data[dst + 2] = gi.coefficients[probe * 27 + k * 3 + 2] ?? 0;
        data[dst + 3] = 1;
      }
    if (!tex) tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      9,
      probeCount,
      0,
      gl.RGBA,
      gl.FLOAT,
      data,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.giTextures.set(gi, tex);
    this.giVersions.set(gi, gi.version ?? 0);
    return tex;
  }

  constructor(canvas: any) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true });
    if (!gl) throw new Error("no webgl2");
    this.gl = gl;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS))
        throw new Error(`shader: ${gl.getShaderInfoLog(sh)}`);
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, GLSL_VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, GLSL_FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
      throw new Error(`link: ${gl.getProgramInfoLog(prog)}`);
    this.program = prog;
    for (const name of [
      "uViewProj",
      "uModel",
      "uCameraPos",
      "uMode",
      "uLightPos",
      "uAmbient",
      "uLightColor",
      "uIntensity",
      "uColor",
      "uEmissive",
      "uSh",
      "uEnvTex",
      "uRoughness",
      "uMaxLevel",
      "uShadowView",
      "uSplits",
      "uCascadeBias",
      "uKeyPos",
      "uKeyColor",
      "uTexel",
      "uMetalness",
      "uUseFace",
      "uLightRadius",
      "uEnvRadiance",
      "uFillPos",
      "uFillColor",
      "uGiTex",
      "uGiOrigin",
      "uGiIntensity",
      "uGiSpacing",
      "uGiDims",
      "uBaseColorTex",
      "uMrTex",
      "uNormalTex",
      "uEmissiveTex",
      "uOcclusionTex",
      "uTexFlags",
      "uNormalScale",
      "uOcclusionStrength",
      "uAlphaMode",
      "uAlphaCutoff",
      "uShadowParams",
      "uReceiveShadow",
    ])
      this.uniforms.set(name, gl.getUniformLocation(prog, name));
    for (let i = 0; i < 6; i++) {
      this.uniforms.set(
        `uShadowVPs[${i}]`,
        gl.getUniformLocation(prog, `uShadowVPs[${i}]`),
      );
      this.uniforms.set(
        `uShadowMaps[${i}]`,
        gl.getUniformLocation(prog, `uShadowMaps[${i}]`),
      );
    }
    for (let i = 0; i < 8; i++) {
      this.uniforms.set(
        `uLightPos8[${i}]`,
        gl.getUniformLocation(prog, `uLightPos8[${i}]`),
      );
      this.uniforms.set(
        `uLightColor8[${i}]`,
        gl.getUniformLocation(prog, `uLightColor8[${i}]`),
      );
    }
    // Depth-only program for CSM shadow passes (#261: uv location 3,
    // baseColor texture on unit 16, MASK discard at alphaCutoff).
    const dProg = gl.createProgram();
    gl.attachShader(
      dProg,
      compile(
        gl.VERTEX_SHADER,
        `#version 300 es
layout(location=0) in vec3 position;
layout(location=3) in vec2 uvIn;
uniform mat4 uShadowVP; uniform mat4 uModel;
out vec2 vUv;
void main() { vUv = uvIn; gl_Position = uShadowVP * uModel * vec4(position, 1.0); }`,
      ),
    );
    gl.attachShader(
      dProg,
      compile(
        gl.FRAGMENT_SHADER,
        `#version 300 es
precision highp float; out vec4 fragColor;
in vec2 vUv;
uniform sampler2D uBaseColorTex;
uniform float uAlphaMode; uniform float uAlphaCutoff; uniform float uHasTex;
void main() {
  if (uHasTex > 0.5 && uAlphaMode > 0.5 && uAlphaMode < 1.5 &&
      textureLod(uBaseColorTex, vUv, 0.0).a < uAlphaCutoff) discard;
  fragColor = vec4(1.0); }`,
      ),
    );
    gl.linkProgram(dProg);
    if (!gl.getProgramParameter(dProg, gl.LINK_STATUS))
      throw new Error(`depth link: ${gl.getProgramInfoLog(dProg)}`);
    this.depthProgram = dProg;
    for (const name of [
      "uShadowVP",
      "uModel",
      "uBaseColorTex",
      "uAlphaMode",
      "uAlphaCutoff",
      "uHasTex",
    ])
      this.depthUniforms.set(name, gl.getUniformLocation(dProg, name));
  }

  private ensureShadowMaps(resolution: number) {
    const gl = this.gl;
    if (this.shadowRes === resolution && this.shadowMaps.length === 6) return;
    for (const { tex, fbo } of this.shadowMaps) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
    }
    this.shadowMaps = [];
    this.shadowRes = resolution;
    for (let i = 0; i < 6; i++) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.DEPTH_COMPONENT16,
        resolution,
        resolution,
        0,
        gl.DEPTH_COMPONENT,
        gl.UNSIGNED_SHORT,
        null,
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.DEPTH_ATTACHMENT,
        gl.TEXTURE_2D,
        tex,
        0,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.shadowMaps.push({ tex, fbo });
    }
  }

  /** Material texture upload (#260): mip chain from generateMipChain,
   *  sRGB internal format for baseColor/emissive, sampler params from
   *  the texture's SubmissionSampler (anisotropy where the lane has
   *  the extension, clamped to 4). Units: 16 baseColor, 17 MR,
   *  18 normal, 19 emissive, 20 occlusion. */
  private materialTexture(
    tex: SubmissionTexture | undefined,
    slot: string,
  ): { tex: any; sampler: any } {
    const gl = this.gl;
    if (!tex) {
      if (!this.fallbackTex) {
        this.fallbackTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.fallbackTex);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          1,
          1,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          new Uint8Array([255, 255, 255, 255]),
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
      return { tex: this.fallbackTex, sampler: null };
    }
    const resolved = resolveTexture(tex, slot);
    if (resolved.warning) console.warn(`[submission] ${resolved.warning}`);
    const src = resolved.texture;
    let entry = this.materialTextures.get(src);
    if (entry) return entry;
    const chain = generateMipChain(src);
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    const srgbExt = gl.getExtension("SRGB8_ALPHA8_EXT");
    const internal = src.srgb && srgbExt ? gl.SRGB8_ALPHA8_EXT : gl.RGBA8;
    chain.forEach((level, lvl) => {
      gl.texImage2D(
        gl.TEXTURE_2D,
        lvl,
        internal,
        level.width,
        level.height,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        level.data,
      );
    });
    const samp = src.sampler ?? {
      wrap: "repeat",
      magFilter: "linear",
      minFilter: "linear-mipmap-linear",
    };
    const wrap =
      samp.wrap === "mirror"
        ? gl.MIRRORED_REPEAT
        : samp.wrap === "clamp"
          ? gl.CLAMP_TO_EDGE
          : gl.REPEAT;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MAG_FILTER,
      samp.magFilter === "nearest" ? gl.NEAREST : gl.LINEAR,
    );
    const minFilter =
      samp.minFilter === "nearest"
        ? gl.NEAREST
        : samp.minFilter === "nearest-mipmap-nearest"
          ? gl.NEAREST_MIPMAP_NEAREST
          : samp.minFilter === "linear"
            ? gl.LINEAR
            : gl.LINEAR_MIPMAP_LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    if (aniso && samp.anisotropy)
      gl.texParameterf(
        gl.TEXTURE_2D,
        aniso.TEXTURE_MAX_ANISOTROPY_EXT,
        Math.min(4, samp.anisotropy),
      );
    entry = { tex: t, sampler: null };
    this.materialTextures.set(src, entry);
    return entry;
  }

  /** 1x1 white 2D fallback for shadow units not yet rendered. */
  private dummy2d(): any {
    const gl = this.gl;
    if (!this.fallbackTex) {
      this.fallbackTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.fallbackTex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([255, 255, 255, 255]),
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    return this.fallbackTex;
  }

  private bufferFor(geo: SubmissionGeometry, dynamic = false) {
    let entry = this.buffers.get(geo);
    const gl = this.gl;
    if (entry && dynamic) {
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, geo.data, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, entry.ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices, gl.DYNAMIC_DRAW);
      return entry;
    }
    if (entry) return entry;
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, geo.data, gl.STATIC_DRAW);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices, gl.STATIC_DRAW);
    entry = { vbo, ibo } as { vbo: any; ibo: any; uvb?: any; tanb?: any };
    if (geo.uvs) {
      const uvb = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, uvb);
      gl.bufferData(gl.ARRAY_BUFFER, geo.uvs, gl.STATIC_DRAW);
      entry.uvb = uvb;
      const tanb = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, tanb);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        geo.tangents ?? new Float32Array((geo.data.length / 9) * 4),
        gl.STATIC_DRAW,
      );
      entry.tanb = tanb;
    }
    this.buffers.set(geo, entry);
    return entry;
  }

  render(scene: SubmissionScene) {
    const gl = this.gl;
    const clear = scene.clearColor ?? [0.02, 0.04, 0.12, 1];
    let shadowTriangles = 0;
    const plan = shadowPlan(scene, false);
    if (plan) {
      const res = plan.resolution;
      this.ensureShadowMaps(res);
      gl.useProgram(this.depthProgram);
      gl.enable(gl.DEPTH_TEST);
      gl.viewport(0, 0, res, res);
      for (let ci = 0; ci < 6; ci++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowMaps[ci]!.fbo);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.uniformMatrix4fv(
          this.depthUniforms.get("uShadowVP"),
          false,
          plan.vps[ci]!,
        );
        for (const mesh of plan.casters) {
          // #261: MASK uses the same cull state as the main pass
          // (BLEND/lines/castShadow:false already out via casters).
          const alpha = resolveAlphaMode(mesh.material);
          if (alpha.cull === "none") gl.disable(gl.CULL_FACE);
          else {
            gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.BACK);
            gl.frontFace(modelDeterminantSign(mesh.model) < 0 ? gl.CW : gl.CCW);
          }
          gl.uniformMatrix4fv(
            this.depthUniforms.get("uModel"),
            false,
            mesh.model ?? IDENTITY,
          );
          const { vbo, ibo, uvb } = this.bufferFor(mesh.geometry, mesh.dynamic);
          const hasTex = !!(uvb && mesh.material?.textures?.baseColor);
          gl.uniform1f(this.depthUniforms.get("uHasTex"), hasTex ? 1 : 0);
          gl.uniform1f(
            this.depthUniforms.get("uAlphaMode"),
            alpha.mode === "MASK" ? 1 : 0,
          );
          gl.uniform1f(this.depthUniforms.get("uAlphaCutoff"), alpha.cutoff);
          gl.activeTexture(gl.TEXTURE0 + 16);
          gl.bindTexture(
            gl.TEXTURE_2D,
            this.materialTexture(
              mesh.material?.textures?.baseColor,
              "baseColor",
            ).tex,
          );
          gl.uniform1i(this.depthUniforms.get("uBaseColorTex"), 16);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
          gl.enableVertexAttribArray(0);
          gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 36, 0);
          if (uvb) {
            gl.bindBuffer(gl.ARRAY_BUFFER, uvb);
            gl.enableVertexAttribArray(3);
            gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 0, 0);
          } else gl.disableVertexAttribArray(3);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
          gl.drawElements(
            gl.TRIANGLES,
            mesh.geometry.indices.length,
            mesh.geometry.indices instanceof Uint32Array
              ? gl.UNSIGNED_INT
              : gl.UNSIGNED_SHORT,
            0,
          );
          shadowTriangles += mesh.geometry.indices.length / 3;
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(clear[0], clear[1], clear[2], clear[3]);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.program);
    const loc = (n: string) => this.uniforms.get(n);
    // Scene-level blocks are identical for every draw in a frame:
    // pack once here instead of per mesh (#257; WebGL2 uploads are
    // immediate, so there are no buffers to pool — this only avoids
    // redundant packing).
    const framePbr = scene.pbr ? packPBRUniforms(scene.pbr) : null;
    // CSM cascades or point-shadow cube faces (#250) share the
    // six layers and this uniform block; pack whichever owns them.
    const frameShadow = plan
      ? scene.csm
        ? packCSMUniforms(scene.csm)
        : packPointShadowUniforms(scene, false)
      : null;
    let triangles = 0;
    // #261: opaque/MASK first, BLEND second (no depth write, alpha
    // blend) — stable scene order within each pass.
    const orderedMeshes = [
      ...scene.meshes.filter((m) => !resolveAlphaMode(m.material).blend),
      ...scene.meshes.filter((m) => resolveAlphaMode(m.material).blend),
    ];
    for (const mesh of orderedMeshes) {
      const u = packSubmissionUniforms(scene, mesh);
      // #261 per-mesh raster state: cull (doubleSided off), winding
      // flip on negative determinant, depth-write / blend for BLEND.
      const alpha = resolveAlphaMode(mesh.material);
      if (alpha.cull === "none") gl.disable(gl.CULL_FACE);
      else {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        gl.frontFace(modelDeterminantSign(mesh.model) < 0 ? gl.CW : gl.CCW);
      }
      gl.depthMask(alpha.depthWrite);
      if (alpha.blend) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else gl.disable(gl.BLEND);
      gl.uniform1f(loc("uAlphaMode"), u[104]);
      gl.uniform1f(loc("uAlphaCutoff"), u[105]);
      gl.uniformMatrix4fv(loc("uViewProj"), false, u.subarray(0, 16));
      gl.uniformMatrix4fv(loc("uModel"), false, u.subarray(16, 32));
      gl.uniform3fv(loc("uCameraPos"), u.subarray(32, 35));
      gl.uniform1f(loc("uMode"), u[35]);
      gl.uniform3fv(loc("uLightPos"), u.subarray(36, 39));
      gl.uniform1f(loc("uAmbient"), u[39]);
      gl.uniform3fv(loc("uLightColor"), u.subarray(40, 43));
      gl.uniform1f(loc("uIntensity"), u[43]);
      gl.uniform3fv(loc("uColor"), u.subarray(44, 47));
      gl.uniform3fv(loc("uEmissive"), u.subarray(48, 51));
      gl.uniform1f(loc("uMetalness"), u[88]);
      gl.uniform1f(loc("uUseFace"), u[89]);
      gl.uniform4fv(loc("uShadowParams"), u.subarray(108, 112));
      gl.uniform1f(loc("uReceiveShadow"), u[106]);
      if (scene.pbr && framePbr) {
        const pb = framePbr;
        for (let i = 0; i < 8; i++) {
          gl.uniform3fv(loc(`uLightPos8[${i}]`), pb.subarray(i * 4, i * 4 + 3));
          gl.uniform3fv(
            loc(`uLightColor8[${i}]`),
            pb.subarray(32 + i * 4, 35 + i * 4),
          );
        }
        gl.uniform3fv(loc("uEnvRadiance"), pb.subarray(64, 67));
        gl.uniform1f(loc("uLightRadius"), pb[67]);
        gl.uniform3fv(loc("uFillPos"), pb.subarray(68, 71));
        gl.uniform3fv(loc("uFillColor"), pb.subarray(72, 75));
      }
      const sh = new Float32Array(27);
      for (let i = 0; i < 9; i++)
        sh.set(u.subarray(52 + i * 4, 55 + i * 4), i * 3);
      gl.uniform3fv(loc("uSh"), sh);
      gl.uniform1f(loc("uRoughness"), u[47]);
      gl.uniform1f(loc("uMaxLevel"), u[51]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.envTexture(scene.envChain));
      gl.uniform1i(loc("uEnvTex"), 0);
      gl.uniform3fv(loc("uGiOrigin"), u.subarray(92, 95));
      gl.uniform1f(loc("uGiIntensity"), u[95]);
      gl.uniform3fv(loc("uGiSpacing"), u.subarray(96, 99));
      gl.uniform3fv(loc("uGiDims"), u.subarray(100, 103));
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, this.giTexture(scene.gi));
      gl.uniform1i(loc("uGiTex"), 7);
      gl.activeTexture(gl.TEXTURE0);
      // Shadow sampler uniforms default to unit 0; leaving them there
      // when the scene has no CSM puts sampler2D and samplerCube on the
      // same unit -> GL_INVALID_OPERATION on every draw. Always assign.
      for (let i = 0; i < 6; i++) gl.uniform1i(loc(`uShadowMaps[${i}]`), 1 + i);
      if (plan && frameShadow) {
        const c = frameShadow;
        gl.uniformMatrix4fv(loc("uShadowView"), false, c.subarray(0, 16));
        for (let i = 0; i < 6; i++) {
          gl.uniformMatrix4fv(
            loc(`uShadowVPs[${i}]`),
            false,
            c.subarray(16 + i * 16, 32 + i * 16),
          );
          gl.activeTexture(gl.TEXTURE1 + i);
          gl.bindTexture(gl.TEXTURE_2D, this.shadowMaps[i]!.tex);
          gl.uniform1i(loc(`uShadowMaps[${i}]`), 1 + i);
        }
        gl.uniform1fv(loc("uSplits"), c.subarray(112, 119));
        gl.uniform1fv(loc("uCascadeBias"), c.subarray(120, 126));
        gl.uniform3fv(loc("uKeyPos"), c.subarray(128, 131));
        gl.uniform1f(loc("uTexel"), c[131]);
        gl.uniform3fv(loc("uKeyColor"), c.subarray(132, 135));
        gl.activeTexture(gl.TEXTURE0);
      }
      // #260 material textures: uniforms + units 16-20.
      gl.uniform1f(loc("uTexFlags"), u[90]);
      gl.uniform1f(loc("uNormalScale"), u[91]);
      gl.uniform1f(loc("uOcclusionStrength"), u[103]);
      const slots: [number, string, SubmissionTexture | undefined][] = [
        [16, "baseColor", mesh.material?.textures?.baseColor],
        [17, "metallicRoughness", mesh.material?.textures?.metallicRoughness],
        [18, "normal", mesh.material?.textures?.normal],
        [19, "emissive", mesh.material?.textures?.emissive],
        [20, "occlusion", mesh.material?.textures?.occlusion],
      ];
      const texUniforms = [
        "uBaseColorTex",
        "uMrTex",
        "uNormalTex",
        "uEmissiveTex",
        "uOcclusionTex",
      ];
      slots.forEach(([unit, slot, tex], i) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, this.materialTexture(tex, slot).tex);
        gl.uniform1i(loc(texUniforms[i]!), unit);
      });
      // Every sampler unit must hold a texture of matching type before
      // draw: SwiftShader flags a cube sampler and a 2D sampler sharing
      // an unbound unit ("Two textures of different types use the same
      // sampler location") even when their uniform values differ.
      if (!this.dummyCube) {
        this.dummyCube = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.dummyCube);
        for (let f = 0; f < 6; f++)
          gl.texImage2D(
            gl.TEXTURE_CUBE_MAP_POSITIVE_X + f,
            0,
            gl.RGBA8,
            1,
            1,
            0,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            new Uint8Array([255, 255, 255, 255]),
          );
        gl.texParameteri(
          gl.TEXTURE_CUBE_MAP,
          gl.TEXTURE_MAG_FILTER,
          gl.NEAREST,
        );
        gl.texParameteri(
          gl.TEXTURE_CUBE_MAP,
          gl.TEXTURE_MIN_FILTER,
          gl.NEAREST,
        );
      }
      gl.activeTexture(gl.TEXTURE0);
      // Unit 0 is the env cube when a chain exists — rebind it (the
      // bind above only covers the no-chain case) so the dummyCube
      // fallback doesn't clobber the prefiltered mip chain.
      gl.bindTexture(
        gl.TEXTURE_CUBE_MAP,
        this.envTexture(scene.envChain) ?? this.dummyCube,
      );
      for (let i = 0; i < 6; i++) {
        gl.activeTexture(gl.TEXTURE1 + i);
        gl.bindTexture(
          gl.TEXTURE_2D,
          this.shadowMaps[i]?.tex ?? this.dummy2d(),
        );
      }
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, this.giTexture(scene.gi));
      gl.activeTexture(gl.TEXTURE0);
      gl.activeTexture(gl.TEXTURE0);
      const { vbo, ibo, uvb, tanb } = this.bufferFor(
        mesh.geometry,
        mesh.dynamic,
      );
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      for (let a = 0; a < 3; a++) {
        gl.enableVertexAttribArray(a);
        gl.vertexAttribPointer(a, 3, gl.FLOAT, false, 36, a * 12);
      }
      if (uvb && tanb) {
        gl.bindBuffer(gl.ARRAY_BUFFER, uvb);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, tanb);
        gl.enableVertexAttribArray(4);
        gl.vertexAttribPointer(4, 4, gl.FLOAT, false, 0, 0);
      } else {
        gl.disableVertexAttribArray(3);
        gl.disableVertexAttribArray(4);
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      const type =
        mesh.geometry.indices instanceof Uint32Array
          ? gl.UNSIGNED_INT
          : gl.UNSIGNED_SHORT;
      gl.drawElements(
        mesh.lines ? gl.LINES : gl.TRIANGLES,
        mesh.geometry.indices.length,
        type,
        0,
      );
      if (!mesh.lines) triangles += mesh.geometry.indices.length / 3;
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    const err = gl.getError();
    this.lastError = err === gl.NO_ERROR ? null : `0x${err.toString(16)}`;
    this.presentCount++;
    return {
      drawCalls: scene.meshes.length + (plan ? 6 : 0),
      triangles: triangles + shadowTriangles,
      mainDrawCalls: scene.meshes.length,
      mainTriangles: triangles,
      presented: true,
    };
  }

  async sample(): Promise<SubmissionSample> {
    const gl = this.gl;
    const w = this.canvas.width,
      h = this.canvas.height;
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const px = new Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * w * 4;
      for (let i = 0; i < w * 4; i++) px[y * w * 4 + i] = raw[src + i];
    }
    return { w, h, px };
  }

  info() {
    const gl = this.gl;
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      backend: this.backend,
      version: gl.getParameter(gl.VERSION),
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : undefined,
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : undefined,
    };
  }

  error(): string | null {
    return this.lastError;
  }

  poolStats(): PoolStats {
    // Immediate uniform uploads: no per-draw buffers/bind groups.
    return {
      frameAllocations: 0,
      totalBuffersCreated: 0,
      totalBindGroupsCreated: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheSize: 0,
    };
  }
}

class WebGPURenderer implements EngineRenderer {
  readonly backend: SubmissionBackend = "webgpu";
  presentCount = 0;
  private canvas: any;
  private device: any;
  private context: any;
  format: string;
  private presentEnabled = true;
  // Dawn/SwiftShader: any getCurrentTexture() call permanently breaks
  // every later mapAsync ("valid external Instance reference no longer
  // exists" — probed: second call, re-configure, and 200ms wait all
  // still fail). So presentation and readback are mutually exclusive
  // per context lifetime. Default: present from the first frame (the
  // visitor path). Sample gates opt into deferring presentation
  // until their first sample() completes via deferPresentUntilSample.
  private hasSampled = false;
  private deferPresentUntilSample = false;
  // Canvas size the offscreen textures were last created at; render()
  // recreates them (and reconfigures the context) when demo.html
  // resizes the canvas, so depthTex never mismatches the swapchain.
  private texW = 0;
  private texH = 0;
  // True while a popErrorScope promise from the last render() is
  // still pending — guards against overlapping scopes (Dawn reports
  // "Instance dropped in popErrorScope" on a second push).
  private errorScopePending = false;
  private pipelines = new Map<string, any>();
  private mkPipeline!: (
    topology: string,
    tex: boolean,
    cull: "back" | "none",
    depthWrite: boolean,
    flip: boolean,
  ) => any;
  private layout: any;
  private texLayout: any;
  private materialTextures = new WeakMap<object, { tex: any; sampler: any }>();
  private depthTex: any;
  private frameTex: any;
  private sceneTex: any;
  private aoPipeline: any;
  private depthPipeline: any;
  private depthTexPipeline: any;
  private depthLayout: any;
  private depthTexLayout: any;
  private depthTexGroup1Layout: any;
  private shadowTex: any;
  private shadowRes = 0;
  // Bumped when shadowTex is recreated (resolution change): pooled
  // bind groups hold a view of the old texture, so the bind key
  // must change or receivers sample stale depth (#250/#257).
  private shadowTexGen = 0;
  private dummyShadow: any;
  private aoLayout: any;
  private buffers = new WeakMap<object, { vbo: any; ibo: any }>();
  private envTextures = new WeakMap<object, any>();
  private envSampler: any;
  private dummyEnv: any;
  private giTextures = new WeakMap<object, any>();
  private giVersions = new WeakMap<object, number>();
  private dummyGi: any;
  private lastScene: SubmissionScene | null = null;
  private lastError: string | null = null;
  // Pauses render() while sample() copies/maps: Dawn on the
  // SwiftShader-Vulkan lane breaks every later mapAsync once
  // getCurrentTexture() is called, so a racing RAF render submit
  // aborts the map with "A valid external Instance reference no
  // longer exists".
  private sampling = false;
  // #257 pooling: content-keyed uniform/bind-group caches. Reset
  // per frameAllocations only for the frame counter; pools persist
  // across frames so a steady scene allocates ~0 per frame.
  private uniformPool = new UniformPool<any>();
  private bindGroupPool = new UniformPool<any>();
  private depthPool = new UniformPool<any>();
  private frameAllocations = 0;
  private totalBuffersCreated = 0;
  private totalBindGroupsCreated = 0;

  private constructor(canvas: any) {
    this.canvas = canvas;
    this.format = "bgra8unorm";
  }

  static async create(
    canvas: any,
    knownAdapter?: any,
    present = true,
    deferPresentUntilSample = false,
  ): Promise<WebGPURenderer> {
    const nav = (globalThis as any).navigator;
    if (!nav?.gpu) throw new Error("no navigator.gpu");
    let adapter = knownAdapter ?? null;
    // Cold SwiftShader/Dawn ICD enumeration in CI can return null for
    // several seconds. Retry with capped backoff until a 60s deadline
    // instead of a fixed 3 attempts — a null adapter is cold start, not "no GPU".
    if (!adapter) {
      const deadline = Date.now() + 60000;
      let delay = 500;
      while (!adapter && Date.now() < deadline) {
        try {
          adapter = await nav.gpu.requestAdapter();
        } catch {
          adapter = null;
        }
        if (!adapter && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, Math.min(delay, 2000)));
        delay *= 2;
      }
    }
    if (!adapter) throw new Error("no adapter");
    const r = new WebGPURenderer(canvas);
    r.presentEnabled = present;
    r.deferPresentUntilSample = deferPresentUntilSample;
    r.device = await adapter.requestDevice();
    r.device.addEventListener("uncapturederror", (e: any) => {
      r.lastError = e.error?.message ?? "uncapturederror";
    });
    r.context = canvas.getContext("webgpu");
    r.format = nav.gpu.getPreferredCanvasFormat?.() ?? "bgra8unorm";
    r.context.configure({
      device: r.device,
      format: r.format,
      size: [canvas.width, canvas.height],
      alphaMode: "opaque",
    });
    const module = r.device.createShaderModule({ code: WGSL });
    r.layout = r.device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 0x1 | 0x2, // VERTEX | FRAGMENT
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: 0x2, // FRAGMENT
          texture: { sampleType: "float", viewDimension: "cube" },
        },
        {
          binding: 2,
          visibility: 0x2, // FRAGMENT
          sampler: { type: "filtering" },
        },
        {
          binding: 3,
          visibility: 0x2, // FRAGMENT
          buffer: { type: "uniform" },
        },
        {
          binding: 4,
          visibility: 0x2, // FRAGMENT
          texture: { sampleType: "depth", viewDimension: "2d-array" },
        },
        {
          binding: 5,
          visibility: 0x2, // FRAGMENT
          sampler: { type: "non-filtering" },
        },
        {
          binding: 6,
          visibility: 0x2, // FRAGMENT
          buffer: { type: "uniform" },
        },
        {
          binding: 7,
          visibility: 0x2, // FRAGMENT
          texture: { sampleType: "unfilterable-float", viewDimension: "2d" },
        },
      ],
    });
    const pipelineLayout = r.device.createPipelineLayout({
      bindGroupLayouts: [r.layout],
    });
    // #260 textured pipeline: same group(0), plus @group(1) material
    // textures (bindings 0-9: baseColor/MR/normal/emissive/occlusion
    // texture+sampler each) and UV+tangent vertex buffers.
    r.texLayout = r.device.createBindGroupLayout({
      entries: Array.from({ length: 10 }, (_, i) => ({
        binding: i,
        visibility: 0x2, // FRAGMENT
        ...(i % 2 === 0
          ? { texture: { sampleType: "float", viewDimension: "2d" } }
          : { sampler: { type: "filtering" } }),
      })),
    });
    const texPipelineLayout = r.device.createPipelineLayout({
      bindGroupLayouts: [r.layout, r.texLayout],
    });
    // #261: variants by cull / depthWrite (BLEND) / winding flip.
    const mkPipeline = (
      topology: string,
      tex: boolean,
      cull: "back" | "none",
      depthWrite: boolean,
      flip: boolean,
    ) =>
      r.device.createRenderPipeline({
        layout: texPipelineLayout,
        vertex: {
          module,
          entryPoint: tex ? "vsTex" : "vs",
          buffers: tex
            ? [
                {
                  arrayStride: 36,
                  attributes: [
                    { format: "float32x3", offset: 0, shaderLocation: 0 },
                    { format: "float32x3", offset: 12, shaderLocation: 1 },
                    { format: "float32x3", offset: 24, shaderLocation: 2 },
                  ],
                },
                {
                  arrayStride: 8,
                  attributes: [
                    { format: "float32x2", offset: 0, shaderLocation: 3 },
                  ],
                },
                {
                  arrayStride: 16,
                  attributes: [
                    { format: "float32x4", offset: 0, shaderLocation: 4 },
                  ],
                },
              ]
            : [
                {
                  arrayStride: 36,
                  attributes: [
                    { format: "float32x3", offset: 0, shaderLocation: 0 },
                    { format: "float32x3", offset: 12, shaderLocation: 1 },
                    { format: "float32x3", offset: 24, shaderLocation: 2 },
                  ],
                },
              ],
        },
        fragment: {
          module,
          entryPoint: "fs",
          targets: [
            depthWrite
              ? { format: r.format }
              : {
                  format: r.format,
                  blend: {
                    color: {
                      srcFactor: "src-alpha",
                      dstFactor: "one-minus-src-alpha",
                      operation: "add",
                    },
                    alpha: {
                      srcFactor: "one",
                      dstFactor: "one",
                      operation: "add",
                    },
                  },
                },
          ],
        },
        primitive: {
          topology,
          cullMode: cull,
          frontFace: flip ? "cw" : "ccw",
        },
        depthStencil: {
          format: "depth24plus",
          depthWriteEnabled: depthWrite,
          depthCompare: "less",
        },
      });
    r.mkPipeline = mkPipeline;
    for (const topology of ["triangle-list", "line-list"]) {
      r.pipelines.set(
        `${topology}-std`,
        mkPipeline(topology, false, "back", true, false),
      );
      r.pipelines.set(
        `${topology}-tex-std`,
        mkPipeline(topology, true, "back", true, false),
      );
    }
    r.depthTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: "depth24plus",
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING (SSAO)
    });
    r.frameTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: r.format,
      usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
    });
    r.sceneTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: r.format,
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
    });
    const aoModule = r.device.createShaderModule({ code: AO_WGSL });
    r.aoLayout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 2, visibility: 0x2, texture: { sampleType: "depth" } },
        { binding: 3, visibility: 0x2, sampler: { type: "non-filtering" } },
        { binding: 4, visibility: 0x2, texture: { sampleType: "float" } },
        { binding: 5, visibility: 0x2, sampler: { type: "filtering" } },
      ],
    });
    r.aoPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [r.aoLayout] }),
      vertex: { module: aoModule, entryPoint: "vs" },
      fragment: {
        module: aoModule,
        entryPoint: "fs",
        targets: [{ format: r.format }],
      },
      primitive: { topology: "triangle-list" },
    });
    const depthModule = r.device.createShaderModule({
      code: `
struct Uniforms { shadowVP: mat4x4f, model: mat4x4f, alphaMode: f32, alphaCutoff: f32, hasTex: f32, pad: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
@vertex fn vs(@location(0) position: vec3f) -> @builtin(position) vec4f {
  return u.shadowVP * u.model * vec4f(position, 1.0); }`,
    });
    const depthTexModule = r.device.createShaderModule({
      code: `
struct Uniforms { shadowVP: mat4x4f, model: mat4x4f, alphaMode: f32, alphaCutoff: f32, hasTex: f32, pad: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var baseColorTex: texture_2d<f32>;
@group(1) @binding(1) var baseColorSamp: sampler;
struct DepthOut { @builtin(position) pos: vec4f, @location(3) uv: vec2f }
@vertex fn vs(@location(0) position: vec3f, @location(3) uvIn: vec2f) -> DepthOut {
  return DepthOut(u.shadowVP * u.model * vec4f(position, 1.0), uvIn); }
@fragment fn fs(in: DepthOut) -> @location(0) vec4f {
  if (u.hasTex > 0.5 && u.alphaMode > 0.5 && u.alphaMode < 1.5 &&
      textureSample(baseColorTex, baseColorSamp, in.uv).a < u.alphaCutoff) { discard; }
  return vec4f(1.0); }`,
    });
    r.depthLayout = r.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 0x1, buffer: { type: "uniform" } }],
    });
    r.depthTexLayout = r.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 0x3, buffer: { type: "uniform" } }],
    });
    r.depthTexGroup1Layout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x2, texture: { sampleType: "float" } },
        { binding: 1, visibility: 0x2, sampler: { type: "filtering" } },
      ],
    });
    r.depthPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({
        bindGroupLayouts: [r.depthLayout],
      }),
      vertex: {
        module: depthModule,
        entryPoint: "vs",
        buffers: [
          {
            arrayStride: 36,
            attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }],
          },
        ],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less",
      },
    });
    r.depthTexPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({
        bindGroupLayouts: [r.depthTexLayout, r.depthTexGroup1Layout],
      }),
      vertex: {
        module: depthTexModule,
        entryPoint: "vs",
        buffers: [
          {
            arrayStride: 36,
            attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }],
          },
          {
            arrayStride: 8,
            attributes: [{ format: "float32x2", offset: 0, shaderLocation: 3 }],
          },
        ],
      },
      fragment: { module: depthTexModule, entryPoint: "fs", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less",
      },
    });
    r.dummyShadow = r.device.createTexture({
      size: [1, 1, 6],
      format: "depth24plus",
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
    });
    return r;
  }

  private bufferFor(geo: SubmissionGeometry, dynamic = false) {
    let entry: { vbo: any; ibo: any; uvb?: any; tanb?: any } | undefined =
      this.buffers.get(geo);
    if (entry && dynamic) {
      if (
        entry.vbo.size >= geo.data.byteLength &&
        entry.ibo.size >= geo.indices.length * 4
      ) {
        this.device.queue.writeBuffer(entry.vbo, 0, geo.data);
        this.device.queue.writeBuffer(
          entry.ibo,
          0,
          geo.indices instanceof Uint32Array
            ? geo.indices
            : new Uint32Array(geo.indices),
        );
        return entry;
      }
      entry = undefined;
    }
    if (entry) return entry;
    const usage = { VERTEX: 0x20, INDEX: 0x10, COPY_DST: 0x08 };
    const vbo = this.device.createBuffer({
      size: geo.data.byteLength,
      usage: usage.VERTEX | usage.COPY_DST,
    });
    this.device.queue.writeBuffer(vbo, 0, geo.data);
    const indexData =
      geo.indices instanceof Uint32Array
        ? geo.indices
        : new Uint32Array(geo.indices);
    const ibo = this.device.createBuffer({
      size: indexData.byteLength,
      usage: usage.INDEX | usage.COPY_DST,
    });
    this.device.queue.writeBuffer(ibo, 0, indexData);
    entry = { vbo, ibo };
    if (geo.uvs) {
      const uvb = this.device.createBuffer({
        size: geo.uvs.byteLength,
        usage: usage.VERTEX | usage.COPY_DST,
      });
      this.device.queue.writeBuffer(uvb, 0, geo.uvs);
      entry.uvb = uvb;
      const tangents =
        geo.tangents ?? new Float32Array((geo.data.length / 9) * 4);
      const tanb = this.device.createBuffer({
        size: tangents.byteLength,
        usage: usage.VERTEX | usage.COPY_DST,
      });
      this.device.queue.writeBuffer(tanb, 0, tangents);
      entry.tanb = tanb;
    }
    this.buffers.set(geo, entry);
    return entry;
  }

  /** Material texture upload (#260): full mip chain, sRGB format for
   *  baseColor/emissive, sampler from the texture's SubmissionSampler
   *  (anisotropy clamped to 16). */
  private materialTexture(
    tex: SubmissionTexture | undefined,
    slot: string,
  ): { tex: any; sampler: any } {
    if (!tex) {
      let entry = this.materialTextures.get(FALLBACK_TEX_KEY);
      if (!entry) {
        const t = this.device.createTexture({
          size: [1, 1],
          format: "rgba8unorm",
          usage: 0x04 | 0x02,
        });
        this.device.queue.writeTexture(
          { texture: t },
          new Uint8Array([255, 255, 255, 255]),
          { bytesPerRow: 4, rowsPerImage: 1 },
          [1, 1, 1],
        );
        entry = {
          tex: t,
          sampler: this.device.createSampler({}),
        };
        this.materialTextures.set(FALLBACK_TEX_KEY, entry);
      }
      return entry;
    }
    const resolved = resolveTexture(tex, slot);
    if (resolved.warning) console.warn(`[submission] ${resolved.warning}`);
    const src = resolved.texture;
    let entry = this.materialTextures.get(src);
    if (entry) return entry;
    const chain = generateMipChain(src);
    const t = this.device.createTexture({
      size: [src.width, src.height],
      mipLevelCount: chain.length,
      format: src.srgb ? "rgba8unorm-srgb" : "rgba8unorm",
      usage: 0x04 | 0x02,
    });
    chain.forEach((level, lvl) => {
      this.device.queue.writeTexture(
        { texture: t, mipLevel: lvl },
        level.data,
        { bytesPerRow: level.width * 4, rowsPerImage: level.height },
        [level.width, level.height, 1],
      );
    });
    const samp = src.sampler ?? {
      wrap: "repeat",
      magFilter: "linear",
      minFilter: "linear-mipmap-linear",
    };
    const sampler = this.device.createSampler({
      addressModeU:
        samp.wrap === "mirror"
          ? "repeat-mirrored"
          : samp.wrap === "clamp"
            ? "clamp-to-edge"
            : "repeat",
      addressModeV:
        samp.wrap === "mirror"
          ? "repeat-mirrored"
          : samp.wrap === "clamp"
            ? "clamp-to-edge"
            : "repeat",
      magFilter: samp.magFilter === "nearest" ? "nearest" : "linear",
      minFilter: samp.minFilter === "nearest" ? "nearest" : "linear",
      mipmapFilter:
        samp.minFilter === "nearest-mipmap-nearest"
          ? "nearest"
          : samp.minFilter === "nearest" || samp.minFilter === "linear"
            ? "nearest"
            : "linear",
      anisotropy: Math.min(16, samp.anisotropy ?? 1),
    });
    entry = { tex: t, sampler };
    this.materialTextures.set(src, entry);
    return entry;
  }

  private materialBindGroup(mesh: SubmissionMesh) {
    const slots: [string, SubmissionTexture | undefined][] = [
      ["baseColor", mesh.material?.textures?.baseColor],
      ["metallicRoughness", mesh.material?.textures?.metallicRoughness],
      ["normal", mesh.material?.textures?.normal],
      ["emissive", mesh.material?.textures?.emissive],
      ["occlusion", mesh.material?.textures?.occlusion],
    ];
    return this.device.createBindGroup({
      layout: this.texLayout,
      entries: slots.flatMap(([slot, tex], i) => {
        const { tex: t, sampler } = this.materialTexture(tex, slot);
        return [
          { binding: i * 2, resource: t.createView() },
          { binding: i * 2 + 1, resource: sampler },
        ];
      }),
    });
  }

  private envTexture(chain: Uint8Array[][] | undefined) {
    if (!this.envSampler) {
      this.envSampler = this.device.createSampler({
        magFilter: "linear",
        minFilter: "linear",
        mipmapFilter: "linear",
      });
      const tex = this.device.createTexture({
        size: [1, 1, 6],
        format: "rgba8unorm",
        usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
      });
      for (let f = 0; f < 6; f++)
        this.device.queue.writeTexture(
          { texture: tex, origin: [0, 0, f] },
          new Uint8Array([0, 0, 0, 255]),
          { bytesPerRow: 4, rowsPerImage: 1 },
          [1, 1, 1],
        );
      this.dummyEnv = tex;
    }
    if (!chain) return this.dummyEnv;
    let tex = this.envTextures.get(chain);
    if (tex) return tex;
    const base = Math.sqrt(chain[0]![0]!.length / 4);
    tex = this.device.createTexture({
      size: [base, base, 6],
      mipLevelCount: chain.length,
      format: "rgba8unorm",
      usage: 0x04 | 0x02,
    });
    chain.forEach((level, lvl) => {
      const size = Math.sqrt(level[0]!.length / 4);
      level.forEach((face, f) => {
        this.device.queue.writeTexture(
          { texture: tex, mipLevel: lvl, origin: [0, 0, f] },
          face,
          { bytesPerRow: size * 4, rowsPerImage: size },
          [size, size, 1],
        );
      });
    });
    this.envTextures.set(chain, tex);
    return tex;
  }

  /** GI probe-grid data texture (#234): 9 x probeCount rgba32float,
   *  cached per grid object, re-uploaded when `gi.version` changes
   *  (dynamic relight); dummy 9x1 without GI. */
  private giTexture(gi: SubmissionGI | undefined) {
    if (!this.dummyGi) {
      this.dummyGi = this.device.createTexture({
        size: [9, 1],
        format: "rgba32float",
        usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: this.dummyGi },
        new Float32Array(9 * 4),
        { bytesPerRow: 9 * 16, rowsPerImage: 1 },
        [9, 1, 1],
      );
    }
    if (!gi) return this.dummyGi;
    let tex = this.giTextures.get(gi);
    if (tex && this.giVersions.get(gi) === (gi.version ?? 0)) return tex;
    const probeCount = gi.dims[0] * gi.dims[1] * gi.dims[2];
    const data = new Float32Array(9 * probeCount * 4);
    for (let probe = 0; probe < probeCount; probe++)
      for (let k = 0; k < 9; k++) {
        const dst = (probe * 9 + k) * 4;
        data[dst] = gi.coefficients[probe * 27 + k * 3] ?? 0;
        data[dst + 1] = gi.coefficients[probe * 27 + k * 3 + 1] ?? 0;
        data[dst + 2] = gi.coefficients[probe * 27 + k * 3 + 2] ?? 0;
        data[dst + 3] = 1;
      }
    if (!tex)
      tex = this.device.createTexture({
        size: [9, probeCount],
        format: "rgba32float",
        usage: 0x04 | 0x02,
      });
    this.device.queue.writeTexture(
      { texture: tex },
      data,
      { bytesPerRow: 9 * 16, rowsPerImage: probeCount },
      [9, probeCount, 1],
    );
    this.giTextures.set(gi, tex);
    this.giVersions.set(gi, gi.version ?? 0);
    return tex;
  }

  private draw(scene: SubmissionScene, target: any): any {
    this.frameAllocations = 0;
    const allocBuf = (size: number) => {
      this.frameAllocations++;
      this.totalBuffersCreated++;
      return this.device.createBuffer({
        size,
        usage: 0x40 | 0x08, // UNIFORM | COPY_DST
      });
    };
    const allocBindGroup = (layout: any, entries: any[]) => {
      this.frameAllocations++;
      this.totalBindGroupsCreated++;
      return this.device.createBindGroup({ layout, entries });
    };
    const clear = scene.clearColor ?? [0.02, 0.04, 0.12, 1];
    const encoder = this.device.createCommandEncoder();
    let shadowTriangles = 0;
    const plan = shadowPlan(scene, true);
    if (plan) {
      const res = plan.resolution;
      if (this.shadowRes !== res || !this.shadowTex) {
        this.shadowRes = res;
        this.shadowTexGen++;
        this.shadowTex = this.device.createTexture({
          size: [res, res, 6],
          format: "depth24plus",
          usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
        });
      }
      for (let ci = 0; ci < 6; ci++) {
        const pass = encoder.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: this.shadowTex.createView({
              dimension: "2d-array",
              baseArrayLayer: ci,
              arrayLayerCount: 1,
            }),
            depthClearValue: 1.0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
        });
        pass.setPipeline(this.depthPipeline);
        for (const mesh of plan.casters) {
          // #261: MASK with UVs uses the tex depth pipeline
          // (discard below cutoff); BLEND/lines/castShadow:false
          // are already out via casters. plan.vps is CSM cascades
          // or point-shadow cube faces (#250), whichever owns the
          // layers — scene.csm is undefined in the point case.
          const alpha = resolveAlphaMode(mesh.material);
          const { vbo, ibo, uvb } = this.bufferFor(mesh.geometry, mesh.dynamic);
          const useTex = !!(uvb && mesh.material?.textures?.baseColor);
          const data = new Float32Array(36);
          data.set(plan.vps[ci]!.subarray(0, 16), 0);
          data.set((mesh.model ?? IDENTITY).subarray(0, 16), 16);
          data[32] = alpha.mode === "MASK" ? 1 : 0;
          data[33] = alpha.cutoff;
          data[34] = useTex ? 1 : 0;
          const buf = this.device.createBuffer({
            size: data.byteLength,
            usage: 0x40 | 0x08, // UNIFORM | COPY_DST
          });
          this.device.queue.writeBuffer(buf, 0, data);
          if (useTex) {
            pass.setPipeline(this.depthTexPipeline);
            pass.setBindGroup(
              0,
              this.device.createBindGroup({
                layout: this.depthTexLayout,
                entries: [{ binding: 0, resource: { buffer: buf } }],
              }),
            );
            pass.setBindGroup(
              1,
              this.device.createBindGroup({
                layout: this.depthTexGroup1Layout,
                entries: [
                  {
                    binding: 0,
                    resource: this.materialTexture(
                      mesh.material!.textures!.baseColor,
                      "baseColor",
                    ).tex.createView(),
                  },
                  {
                    binding: 1,
                    resource: this.materialTexture(
                      mesh.material!.textures!.baseColor,
                      "baseColor",
                    ).sampler,
                  },
                ],
              }),
            );
            pass.setVertexBuffer(0, vbo);
            pass.setVertexBuffer(1, uvb);
          } else {
            pass.setPipeline(this.depthPipeline);
            pass.setBindGroup(
              0,
              this.device.createBindGroup({
                layout: this.depthLayout,
                entries: [{ binding: 0, resource: { buffer: buf } }],
              }),
            );
            pass.setVertexBuffer(0, vbo);
          }
          pass.setIndexBuffer(ibo, "uint32");
          pass.drawIndexed(mesh.geometry.indices.length, 1, 0);
          shadowTriangles += mesh.geometry.indices.length / 3;
        }
        pass.end();
      }
    }
    const sceneTarget = scene.ssao ? this.sceneTex : target;
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: sceneTarget.createView(),
          loadOp: "clear",
          clearValue: { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: this.depthTex.createView(),
        depthClearValue: 1.0,
        depthLoadOp: "clear",
        depthStoreOp: scene.ssao ? "store" : "discard",
      },
    });
    let triangles = 0;
    // Scene-level resources are computed once per frame, not per
    // draw (#257): CSM/PBR blocks are identical for every mesh, and
    // env/GI/shadow views + the shadow sampler are frame constants.
    // Binding 3 carries CSM cascades or point-shadow cube faces
    // (#250) in the same 136-float layout; hashing the packed
    // block keys the pool, so a moving point light re-keys it.
    const csmData = scene.csm
      ? packCSMUniforms(scene.csm)
      : packPointShadowUniforms(scene, true);
    const pbrData = packPBRUniforms(scene.pbr);
    const csmHash = csmData ? hashFloats(csmData) : "none";
    const pbrHash = pbrData ? hashFloats(pbrData) : "none";
    const envView = this.envTexture(scene.envChain).createView({
      dimension: "cube",
    });
    const giView = this.giTexture(scene.gi).createView();
    const shadowView = (
      plan && this.shadowTex ? this.shadowTex : this.dummyShadow
    ).createView({ dimension: "2d-array" });
    const shadowSampler = this.device.createSampler({});
    this.frameAllocations++; // one shared shadow sampler per frame
    const sharedCsmBuffer = (() => {
      let buf = this.uniformPool.get(`csm:${csmHash}`);
      if (!buf) {
        buf = allocBuf(csmData.byteLength);
        this.device.queue.writeBuffer(buf, 0, csmData);
        this.uniformPool.set(`csm:${csmHash}`, buf);
      }
      return buf;
    })();
    const sharedPbrBuffer = (() => {
      let buf = this.uniformPool.get(`pbr:${pbrHash}`);
      if (!buf) {
        buf = allocBuf(pbrData.byteLength);
        this.device.queue.writeBuffer(buf, 0, pbrData);
        this.uniformPool.set(`pbr:${pbrHash}`, buf);
      }
      return buf;
    })();
    // #261: opaque/MASK first, BLEND second (no depth write, alpha
    // blend) — stable scene order within each pass.
    const orderedMeshes = [
      ...scene.meshes.filter((m) => !resolveAlphaMode(m.material).blend),
      ...scene.meshes.filter((m) => resolveAlphaMode(m.material).blend),
    ];
    for (const mesh of orderedMeshes) {
      const uniforms = packSubmissionUniforms(scene, mesh);
      const mainHash = hashFloats(uniforms);
      const bindKey = `${mainHash}|${csmHash}|${pbrHash}|${scene.gi?.version ?? 0}|${this.shadowTexGen}`;
      let bindGroup = this.bindGroupPool.get(bindKey);
      if (!bindGroup) {
        let uniformBuffer = this.uniformPool.get(`main:${mainHash}`);
        if (!uniformBuffer) {
          uniformBuffer = allocBuf(uniforms.byteLength);
          this.device.queue.writeBuffer(uniformBuffer, 0, uniforms);
          this.uniformPool.set(`main:${mainHash}`, uniformBuffer);
        }
        bindGroup = allocBindGroup(this.layout, [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: envView },
          { binding: 2, resource: this.envSampler },
          {
            binding: 3,
            resource: { buffer: sharedCsmBuffer },
          },
          { binding: 4, resource: shadowView },
          { binding: 5, resource: shadowSampler },
          { binding: 7, resource: giView },
          {
            binding: 6,
            resource: { buffer: sharedPbrBuffer },
          },
        ]);
        this.bindGroupPool.set(bindKey, bindGroup);
      }
      const { vbo, ibo, uvb, tanb } = this.bufferFor(
        mesh.geometry,
        mesh.dynamic,
      );
      const tex = !!mesh.geometry.uvs;
      // #261: lazy pipeline variant by cull / depthWrite / winding flip.
      const alpha = resolveAlphaMode(mesh.material);
      const flip = modelDeterminantSign(mesh.model) < 0;
      const pkey = `${mesh.lines ? "line-list" : "triangle-list"}${tex ? "-tex" : ""}-${alpha.cull}-${alpha.depthWrite}-${flip ? "flip" : "std"}`;
      let pipeline = this.pipelines.get(pkey);
      if (!pipeline) {
        pipeline = this.mkPipeline(
          mesh.lines ? "line-list" : "triangle-list",
          tex,
          alpha.cull,
          alpha.depthWrite,
          flip,
        );
        this.pipelines.set(pkey, pipeline);
      }
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setBindGroup(1, this.materialBindGroup(mesh));
      pass.setVertexBuffer(0, vbo);
      if (uvb && tanb) {
        pass.setVertexBuffer(1, uvb);
        pass.setVertexBuffer(2, tanb);
      }
      pass.setIndexBuffer(ibo, "uint32");
      pass.drawIndexed(mesh.geometry.indices.length, 1, 0);
      if (!mesh.lines) triangles += mesh.geometry.indices.length / 3;
    }
    pass.end();
    if (scene.ssao) {
      const ao = scene.ssao;
      const aoData = new Float32Array(44);
      aoData.set(ao.invProj.subarray(0, 16), 0);
      aoData.set(ao.proj.subarray(0, 16), 16);
      aoData.set(ao.upView, 32);
      aoData[36] = this.canvas.width;
      aoData[37] = this.canvas.height;
      aoData[38] = ao.radius;
      aoData[39] = ao.bias;
      aoData[40] = ao.intensity;
      const kernelPadded = new Float32Array(32 * 4);
      for (let i = 0; i < 32; i++)
        kernelPadded.set(ao.kernel.subarray(i * 3, i * 3 + 3), i * 4);
      const mkUniform = (data: Float32Array) => {
        const buf = allocBuf(data.byteLength);
        this.device.queue.writeBuffer(buf, 0, data);
        return buf;
      };
      const bindGroup = allocBindGroup(this.aoLayout, [
        { binding: 0, resource: { buffer: mkUniform(aoData) } },
        { binding: 1, resource: { buffer: mkUniform(kernelPadded) } },
        { binding: 2, resource: this.depthTex.createView() },
        { binding: 3, resource: this.device.createSampler({}) },
        { binding: 4, resource: this.sceneTex.createView() },
        {
          binding: 5,
          resource: this.device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
          }),
        },
      ]);
      const aoPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: target.createView(),
            loadOp: "clear",
            clearValue: { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
            storeOp: "store",
          },
        ],
      });
      aoPass.setPipeline(this.aoPipeline);
      aoPass.setBindGroup(0, bindGroup);
      aoPass.draw(3);
      aoPass.end();
      triangles += 1;
    }
    return { encoder, triangles: triangles + shadowTriangles, plan };
  }

  render(scene: SubmissionScene) {
    this.lastScene = scene;
    const w = this.canvas.width,
      h = this.canvas.height;
    if ((w && w !== this.texW) || (h && h !== this.texH)) {
      this.texW = w;
      this.texH = h;
      this.depthTex = this.device.createTexture({
        size: [w, h],
        format: "depth24plus",
        usage: 0x10 | 0x04,
      });
      this.frameTex = this.device.createTexture({
        size: [w, h],
        format: this.format,
        usage: 0x10 | 0x01,
      });
      this.sceneTex = this.device.createTexture({
        size: [w, h],
        format: this.format,
        usage: 0x10 | 0x04,
      });
      this.context.configure({
        device: this.device,
        format: this.format,
        size: [w, h],
        alphaMode: "opaque",
      });
    }
    if (this.sampling)
      return {
        drawCalls: 0,
        triangles: 0,
        mainDrawCalls: 0,
        mainTriangles: 0,
        presented: false,
      };

    // Present to the swapchain from the first frame by default.
    // Only when deferPresentUntilSample is set (sample gates) draw
    // to the offscreen frameTex until the first sample() completes:
    // sample() re-draws frameTex and copies it without touching the
    // swapchain, so the Dawn/SwiftShader mapAsync poison (any
    // getCurrentTexture() breaks all later mapAsync) only bites
    // after readback is done.
    // Presentation draws directly to getCurrentTexture(): a
    // copyTextureToTexture blit composites as solid white in this
    // Dawn build (no present() on GPUCanvasContext, Chrome 159),
    // so only a direct render target flushes the surface.
    let presentTarget = null;
    if (
      this.presentEnabled &&
      (this.hasSampled || !this.deferPresentUntilSample)
    ) {
      try {
        presentTarget = this.context.getCurrentTexture();
      } catch (e) {
        this.lastError = String(e instanceof Error ? e.message : e);
      }
    }
    const { encoder, triangles, plan } = this.draw(
      scene,
      presentTarget ?? this.frameTex,
    );
    // Capture validation errors without overlapping scopes: push/pop
    // are fire-and-forget, and a second push while a previous pop is
    // still pending makes Dawn report "Instance dropped in
    // popErrorScope" as a spurious page error. Only scope when the
    // previous pop has resolved.
    if (!this.errorScopePending) {
      this.device.pushErrorScope("validation");
      this.device.queue.submit([encoder.finish()]);
      this.errorScopePending = true;
      this.device
        .popErrorScope()
        .then((e: any) => {
          if (e) this.lastError = e.message ?? String(e);
        })
        .catch(() => {})
        .finally(() => {
          this.errorScopePending = false;
        });
    } else {
      this.device.queue.submit([encoder.finish()]);
    }
    if (presentTarget) this.presentCount++;
    return {
      drawCalls: scene.meshes.length + (plan ? 6 : 0) + (scene.ssao ? 1 : 0),
      triangles,
      mainDrawCalls: scene.meshes.length,
      mainTriangles:
        triangles -
        (scene.ssao ? 1 : 0) -
        (plan
          ? plan.casters.reduce(
              (a: number, m: SubmissionMesh) =>
                a + m.geometry.indices.length / 3,
              0,
            ) * 6
          : 0),
      presented: presentTarget !== null,
    };
  }

  async sample(): Promise<SubmissionSample> {
    if (!this.lastScene) throw new Error("sample before render");
    this.sampling = true;
    try {
      const result = await this.sampleInner();
      this.hasSampled = true;
      return result;
    } finally {
      this.sampling = false;
    }
  }

  private async sampleInner(): Promise<SubmissionSample> {
    const scene = this.lastScene!;
    const w = this.canvas.width,
      h = this.canvas.height;
    const { encoder } = this.draw(scene, this.frameTex);
    const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
    const buffer = this.device.createBuffer({
      size: bytesPerRow * h,
      usage: 0x08 | 0x01, // COPY_DST | MAP_READ
    });
    encoder.copyTextureToBuffer(
      { texture: this.frameTex, mipLevel: 0 },
      { buffer, bytesPerRow, rowsPerImage: h },
      [w, h, 1],
    );
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(0x01, 0, buffer.size); // MAP_READ
    const src = new Uint8Array(buffer.getMappedRange());
    const px = new Array(w * h * 4);
    const bgra = this.format.startsWith("bgra");
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const si = y * bytesPerRow + x * 4,
          di = (y * w + x) * 4;
        px[di] = src[si + (bgra ? 2 : 0)];
        px[di + 1] = src[si + 1];
        px[di + 2] = src[si + (bgra ? 0 : 2)];
        px[di + 3] = src[si + 3];
      }
    buffer.unmap();
    return { w, h, px };
  }

  info() {
    return { backend: this.backend, version: "WebGPU" };
  }

  error(): string | null {
    return this.lastError;
  }

  poolStats(): PoolStats {
    return {
      frameAllocations: this.frameAllocations,
      totalBuffersCreated: this.totalBuffersCreated,
      totalBindGroupsCreated: this.totalBindGroupsCreated,
      cacheHits:
        this.uniformPool.hits + this.bindGroupPool.hits + this.depthPool.hits,
      cacheMisses:
        this.uniformPool.misses +
        this.bindGroupPool.misses +
        this.depthPool.misses,
      cacheSize:
        this.uniformPool.size + this.bindGroupPool.size + this.depthPool.size,
    };
  }
}
/**
 * Create the engine renderer for a canvas: WebGPU-preferred with
 * WebGL2 fallback, or the forced lane when `options.api` is set
 * (gates use this; a forced lane that is unavailable throws instead
 * of silently falling back, so lane claims stay honest).
 */
export async function createEngineRenderer(
  canvas: any,
  options: EngineRendererOptions = {},
): Promise<EngineRenderer> {
  if (options.api === "webgl2") return new WebGL2Renderer(canvas);
  if (options.api === "webgpu")
    return WebGPURenderer.create(
      canvas,
      undefined,
      options.present ?? true,
      options.deferPresentUntilSample ?? false,
    );
  // Probe for an adapter before claiming the canvas: once a canvas
  // has a WebGPU context it can never vend a WebGL2 one, so fallback
  // must be decided before getContext('webgpu').
  const nav = (globalThis as any).navigator;
  const adapter = nav?.gpu
    ? await nav.gpu.requestAdapter().catch(() => null)
    : null;
  if (!adapter) return new WebGL2Renderer(canvas);
  return WebGPURenderer.create(
    canvas,
    adapter,
    options.present ?? true,
    options.deferPresentUntilSample ?? false,
  );
}

/**
 * WebGPU adapter probe (#93): adapter truth + error honesty.
 * requestAdapter() null is retried (cold-start GPU process), then
 * fails with an explicit reason. Moved from the M1 demo page into
 * the engine (#204) — demos must not hand-roll lane code.
 */
export async function probeWebGPU(): Promise<any> {
  const navigator: any = (globalThis as any).navigator;
  const GPUBufferUsage: any = (globalThis as any).GPUBufferUsage;
  const GPUMapMode: any = (globalThis as any).GPUMapMode;
  if (!("gpu" in navigator))
    return { present: false, reason: "navigator.gpu missing" };
  const powerPreference = "high-performance";
  let adapter = null;
  for (let attempt = 1; attempt <= 3 && !adapter; attempt++) {
    try {
      adapter = await navigator.gpu.requestAdapter({ powerPreference });
    } catch (e: any) {
      adapter = null;
    }
    if (!adapter && attempt < 3) await new Promise((r) => setTimeout(r, 250));
  }
  if (!adapter)
    return {
      present: false,
      powerPreference,
      reason: `requestAdapter() returned null after 3 attempts — cold-start GPU process, missing Vulkan loader/ICD, or missing --enable-unsafe-webgpu / --use-webgpu-adapter flags (not "no WebGPU")`,
    };
  const info = adapter.info ?? {};
  const summary = {
    present: true,
    powerPreference,
    vendor: info.vendor ?? null,
    device: info.device ?? null,
    architecture: info.architecture ?? null,
    isFallbackAdapter: adapter.isFallbackAdapter ?? null,
  };
  let device: any;
  try {
    device = await adapter.requestDevice();
  } catch (e: any) {
    return { ...summary, device: false, error: `requestDevice: ${e.message}` };
  }
  const errors = [];
  let lostReason = null;
  device.lost.then((info: any) => {
    lostReason = info.reason ?? "device lost";
  });
  device.addEventListener("uncaptured-error", (e: any) =>
    errors.push(`uncaptured-error: ${e.error.message}`),
  );
  device.pushErrorScope("validation");
  let buffer: any;
  try {
    buffer = device.createBuffer({
      size: 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buffer, 0, new Uint8Array([1, 2, 3, 4]));
  } catch (e: any) {
    errors.push(`setup: ${e.message}`);
  }
  const scopeError = await device.popErrorScope();
  if (scopeError) errors.push(`validation: ${scopeError.message}`);
  let readback = null;
  if (buffer && !errors.length) {
    try {
      await device.queue.onSubmittedWorkDone();
      await buffer.mapAsync(GPUMapMode.READ);
      readback = [...new Uint8Array(buffer.getMappedRange())];
      buffer.unmap();
    } catch (e: any) {
      errors.push(`readback: ${e.message}`);
    }
  }
  if (buffer) buffer.destroy();
  return { ...summary, device: true, errors, readback, deviceLost: lostReason };
}
/**
 * WebGPU shadow proof (#144): renders ground + occluder cube
 * through the engine WGSL shadow path into an offscreen target
 * (depth texture shadow pass, PCF4 sample on the ground), copies
 * back and counts shadowed/lit/cube pixels. Moved from the M1
 * demo page into the engine (#204).
 */

function matMul(a: any, b: any): any {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = v;
    }
  return o;
}
function matLookAt(eye: number[], target: number[], up: number[]): any {
  const sub = (a: number[], b: number[]) => a.map((v, i) => v - b[i]!);
  const norm = (v: number[]) => {
    const l = Math.hypot(...v);
    return v.map((x) => x / l);
  };
  const f = norm(sub(target, eye));
  const r = norm([
    f[1]! * up[2]! - f[2]! * up[1]!,
    f[2]! * up[0]! - f[0]! * up[2]!,
    f[0]! * up[1]! - f[1]! * up[0]!,
  ]);
  const u = [
    r[1]! * f[2]! - r[2]! * f[1]!,
    r[2]! * f[0]! - r[0]! * f[2]!,
    r[0]! * f[1]! - r[1]! * f[0]!,
  ];
  const m = new Float32Array(16);
  m[0] = r[0]!;
  m[4] = r[1]!;
  m[8] = r[2]!;
  m[1] = u[0]!;
  m[5] = u[1]!;
  m[9] = u[2]!;
  m[2] = -f[0]!;
  m[6] = -f[1]!;
  m[10] = -f[2]!;
  m[12] = -(r[0]! * eye[0]! + r[1]! * eye[1]! + r[2]! * eye[2]!);
  m[13] = -(u[0]! * eye[0]! + u[1]! * eye[1]! + u[2]! * eye[2]!);
  m[14] = f[0]! * eye[0]! + f[1]! * eye[1]! + f[2]! * eye[2]!;
  m[15] = 1;
  return m;
}
function matPerspective(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): any {
  const f = 1 / Math.tan(fovY / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}
function boxPositions(h: number): { data: Float32Array; indices: Uint16Array } {
  const faces: [number[], number[][]][] = [
    [
      [0, 0, 1],
      [
        [-h, -h, h],
        [h, -h, h],
        [h, h, h],
        [-h, h, h],
      ],
    ],
    [
      [0, 0, -1],
      [
        [h, -h, -h],
        [-h, -h, -h],
        [-h, h, -h],
        [h, h, -h],
      ],
    ],
    [
      [1, 0, 0],
      [
        [h, -h, h],
        [h, -h, -h],
        [h, h, -h],
        [h, h, h],
      ],
    ],
    [
      [-1, 0, 0],
      [
        [-h, -h, -h],
        [-h, -h, h],
        [-h, h, h],
        [-h, h, -h],
      ],
    ],
    [
      [0, 1, 0],
      [
        [-h, h, h],
        [h, h, h],
        [h, h, -h],
        [-h, h, -h],
      ],
    ],
    [
      [0, -1, 0],
      // Perimeter order, CCW from below — same -Y fix as
      // scene-helpers cubeGeometry (non-perimeter order wound the
      // second triangle +Y, backface-culled from below).
      [
        [-h, -h, -h],
        [h, -h, -h],
        [h, -h, h],
        [-h, -h, h],
      ],
    ],
  ];
  const pos: number[] = [],
    idx: number[] = [];
  for (const [, corners] of faces) {
    const base = pos.length / 3;
    for (const c of corners) pos.push(...c);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { data: new Float32Array(pos), indices: new Uint16Array(idx) };
}
export async function webgpuShadowProof(): Promise<any> {
  const navigator: any = (globalThis as any).navigator;
  const GPUBufferUsage: any = (globalThis as any).GPUBufferUsage;
  const GPUMapMode: any = (globalThis as any).GPUMapMode;
  const GPUShaderStage: any = (globalThis as any).GPUShaderStage;
  const GPUTextureUsage: any = (globalThis as any).GPUTextureUsage;
  if (!("gpu" in navigator))
    return { present: false, reason: "navigator.gpu missing" };
  let adapter = null;
  for (let attempt = 1; attempt <= 3 && !adapter; attempt++) {
    try {
      adapter = await navigator.gpu.requestAdapter({
        powerPreference: "high-performance",
      });
    } catch (e: any) {
      adapter = null;
    }
    if (!adapter && attempt < 3) await new Promise((r) => setTimeout(r, 250));
  }
  if (!adapter)
    return {
      present: false,
      reason: "requestAdapter() returned null after 3 attempts",
    };
  const info = adapter.info ?? {};
  let device: any;
  try {
    device = await adapter.requestDevice();
  } catch (e: any) {
    return {
      present: true,
      device: false,
      error: `requestDevice: ${e.message}`,
    };
  }
  const errors = [];
  device.addEventListener("uncaptured-error", (e: any) =>
    errors.push(`uncaptured-error: ${e.error.message}`),
  );
  device.pushErrorScope("validation");
  try {
    const W = 256,
      H = 144,
      SHADOW_RES = 256;
    const orthoLocal = (
      l: number,
      r: number,
      b: number,
      t: number,
      n: number,
      f: number,
    ) => {
      const m = new Float32Array(16);
      m[0] = 2 / (r - l);
      m[5] = 2 / (t - b);
      m[10] = -2 / (f - n);
      m[12] = -(r + l) / (r - l);
      m[13] = -(t + b) / (t - b);
      m[14] = -(f + n) / (f - n);
      m[15] = 1;
      return m;
    };
    const identity = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    const translation = (x: number, y: number, z: number) => {
      const m = identity.slice();
      m[12] = x;
      m[13] = y;
      m[14] = z;
      return m;
    };
    const flipY = (m: any) => {
      const o = m.slice();
      for (const i of [1, 5, 9, 13]) o[i] = -o[i];
      return o;
    };
    const shadowVP = matMul(
      orthoLocal(-5, 5, -5, 5, 0.1, 20),
      matLookAt([4, 6, 4], [0, 0, 0], [0, 1, 0]),
    );
    const viewProj = flipY(
      matMul(
        matPerspective(Math.PI / 3, W / H, 0.1, 100),
        matLookAt([0, 4.5, 7], [0, 0, 0], [0, 1, 0]),
      ),
    );
    // Positions-only cube (cubeGeometry from shared.js is interleaved
    // pos+normal+faceColor, stride 9 — .data alias).
    const box = boxPositions(0.7);
    const cubePos = box.data;
    const groundPos = new Float32Array([
      -4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4,
    ]);
    const groundIdx = new Uint16Array([0, 2, 1, 0, 3, 2]);
    const mkBuf = (data: any, usage: any) =>
      device.createBuffer({
        size: data.byteLength,
        usage,
        mappedAtCreation: true,
      });
    const put = (buf: any, data: any) =>
      new Float32Array(buf.getMappedRange()).set(data);
    const cubeVB = mkBuf(
      cubePos,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    put(cubeVB, cubePos);
    cubeVB.unmap();
    const groundVB = mkBuf(
      groundPos,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    put(groundVB, groundPos);
    groundVB.unmap();
    const cubeIB = mkBuf(
      new Uint16Array(box.indices),
      GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    );
    new Uint8Array(cubeIB.getMappedRange()).set(
      new Uint8Array(new Uint16Array(box.indices).buffer),
    );
    cubeIB.unmap();
    const groundIB = mkBuf(
      groundIdx,
      GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    );
    new Uint8Array(groundIB.getMappedRange()).set(
      new Uint8Array(groundIdx.buffer),
    );
    groundIB.unmap();
    const uniformBuffer = (
      viewProjMat: any,
      shadowVPMat: any,
      model: any,
      isShadow: any,
    ) => {
      const data = new Float32Array(52); // padded to a multiple of 16 bytes
      data.set(viewProjMat, 0);
      data.set(shadowVPMat, 16);
      data.set(model, 32);
      data[48] = isShadow ? 1 : 0;
      const buf = device.createBuffer({
        size: 208,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      });
      new Float32Array(buf.getMappedRange()).set(data);
      buf.unmap();
      return buf;
    };
    const shadowUniforms = uniformBuffer(
      shadowVP,
      shadowVP,
      translation(0, 0.7, 0),
      true,
    );
    const groundUniforms = uniformBuffer(viewProj, shadowVP, identity, false);
    const cubeUniforms = uniformBuffer(
      viewProj,
      shadowVP,
      translation(0, 0.7, 0),
      false,
    );
    const vs = `
      struct Uniforms { viewProj: mat4x4f, shadowVP: mat4x4f, model: mat4x4f, isShadow: f32 };
      @group(0) @binding(0) var<uniform> u: Uniforms;
      struct VOut { @builtin(position) clipPos: vec4<f32>, @location(0) world: vec3<f32>, @location(1) shadowDepth: f32 };
      @vertex fn vs(@location(0) position: vec3<f32>) -> VOut {
        let w = (u.model * vec4<f32>(position, 1.0)).xyz;
        let sdRaw = (u.shadowVP * vec4<f32>(w, 1.0)).z;
        let sd = sdRaw * 0.5 + 0.5; // GL ortho z is [-1,1]; WebGPU clip z is [0,1]
        var clip = u.viewProj * vec4<f32>(w, 1.0);
        clip.z = mix(clip.z, clip.z * 0.5 + 0.5, u.isShadow);
        return VOut(clip, w, sd);
      }`;
    const depthFs = `
      struct VOut { @builtin(position) clipPos: vec4<f32>, @location(0) world: vec3<f32>, @location(1) shadowDepth: f32 };
      @fragment fn depthFS(v: VOut) -> @location(0) vec4<f32> { return vec4<f32>(v.shadowDepth, 0.0, 0.0, 1.0); }`;
    const groundFs = `
      struct Uniforms { viewProj: mat4x4f, shadowVP: mat4x4f, model: mat4x4f, isShadow: f32 };
      @group(0) @binding(0) var<uniform> u: Uniforms;
      @group(0) @binding(1) var shadowTex: texture_2d<f32>;
      @group(0) @binding(2) var shadowSampler: sampler;
      struct VOut { @builtin(position) clipPos: vec4<f32>, @location(0) world: vec3<f32>, @location(1) shadowDepth: f32 };
      @fragment fn groundFS(v: VOut) -> @location(0) vec4<f32> {
        let clip = (u.shadowVP * vec4<f32>(v.world, 1.0)).xyz;
        let uv = clip.xy * 0.5 + 0.5;
        var lit = 1.0;
        if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
          // textureLoad: sampling from non-uniform varying control flow is
          // not allowed for textureSample in WGSL; texel coords are exact.
          let base = vec2<i32>(vec2<f32>(uv * 256.0));
          var acc = 0.0;
          for (var k = 0; k < 4; k++) {
            let off = vec2<i32>(select(-1, 1, k % 2 == 1), select(-1, 1, k >= 2));
            let tc = clamp(base + off, vec2<i32>(0), vec2<i32>(255));
            let d = textureLoad(shadowTex, tc, 0).r;
            acc += select(1.0, 0.0, d < clip.z * 0.5 + 0.5 - 0.002);
          }
          lit = acc / 4.0;
        }
        let litCol = vec4<f32>(0.2, 0.8, 0.2, 1.0);
        let shadCol = vec4<f32>(0.05, 0.2, 0.05, 1.0);
        return mix(shadCol, litCol, lit);
      }`;
    const cubeFs = `@fragment fn cubeFS() -> @location(0) vec4<f32> { return vec4<f32>(0.9, 0.2, 0.2, 1.0); }`;
    const vertexState = {
      module: device.createShaderModule({ code: vs }),
      entryPoint: "vs",
      buffers: [
        {
          arrayStride: 12,
          attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }],
        },
      ],
    };
    const depthLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: {},
        },
      ],
    });
    const groundLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: {},
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    const depthPipeline = device.createRenderPipeline({
      label: "depth",
      layout: device.createPipelineLayout({ bindGroupLayouts: [depthLayout] }),
      vertex: vertexState,
      fragment: {
        module: device.createShaderModule({ code: depthFs }),
        entryPoint: "depthFS",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    const groundPipeline = device.createRenderPipeline({
      label: "ground",
      layout: device.createPipelineLayout({ bindGroupLayouts: [groundLayout] }),
      vertex: vertexState,
      fragment: {
        module: device.createShaderModule({ code: groundFs }),
        entryPoint: "groundFS",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    const cubePipeline = device.createRenderPipeline({
      label: "cube",
      layout: device.createPipelineLayout({ bindGroupLayouts: [depthLayout] }),
      vertex: vertexState,
      fragment: {
        module: device.createShaderModule({ code: cubeFs }),
        entryPoint: "cubeFS",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    const shadowTex = device.createTexture({
      size: { width: SHADOW_RES, height: SHADOW_RES },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const target = device.createTexture({
      size: { width: W, height: H },
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const sampler = device.createSampler({
      magFilter: "nearest",
      minFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    const shadowGroup = device.createBindGroup({
      layout: depthLayout,
      entries: [{ binding: 0, resource: { buffer: shadowUniforms } }],
    });
    const groundGroup = device.createBindGroup({
      layout: groundLayout,
      entries: [
        { binding: 0, resource: { buffer: groundUniforms } },
        { binding: 1, resource: shadowTex.createView() },
        { binding: 2, resource: sampler },
      ],
    });
    const cubeGroup = device.createBindGroup({
      layout: depthLayout,
      entries: [{ binding: 0, resource: { buffer: cubeUniforms } }],
    });
    const enc = device.createCommandEncoder();
    const shadowPass = enc.beginRenderPass({
      label: "shadow",
      colorAttachments: [
        {
          view: shadowTex.createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: [1, 0, 0, 1],
        },
      ],
    });
    shadowPass.setPipeline(depthPipeline);
    shadowPass.setBindGroup(0, shadowGroup);
    shadowPass.setVertexBuffer(0, cubeVB);
    shadowPass.setIndexBuffer(cubeIB, "uint16");
    shadowPass.drawIndexed(36, 1, 0);
    shadowPass.end();
    const mainPass = enc.beginRenderPass({
      label: "main",
      colorAttachments: [
        {
          view: target.createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: [0, 0, 0, 1],
        },
      ],
    });
    mainPass.setPipeline(groundPipeline);
    mainPass.setBindGroup(0, groundGroup);
    mainPass.setVertexBuffer(0, groundVB);
    mainPass.setIndexBuffer(groundIB, "uint16");
    mainPass.drawIndexed(6, 1, 0);
    mainPass.setPipeline(cubePipeline);
    mainPass.setBindGroup(0, cubeGroup);
    mainPass.setVertexBuffer(0, cubeVB);
    mainPass.setIndexBuffer(cubeIB, "uint16");
    mainPass.drawIndexed(36, 1, 0);
    mainPass.end();
    const readback = device.createBuffer({
      size: W * H * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    enc.copyTextureToBuffer(
      { texture: target, mipLevel: 0 },
      {
        buffer: readback,
        offset: 0,
        bytesPerRow: W * 4,
        rowsPerBlock: 1,
        rowsPerImage: H,
        dataLayout: {
          offset: 0,
          bytesPerRow: W * 4,
          rowsPerBlock: 1,
          rowsPerImage: H,
        },
      },
      { width: W, height: H },
    );
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readback.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(readback.getMappedRange());
    const near = (a: number, b: number, t: number) => Math.abs(a - b) <= t;
    let shadowed = 0,
      lit = 0,
      cubePx = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (
        near(px[i]!, 13, 3) &&
        near(px[i + 1]!, 51, 3) &&
        near(px[i + 2]!, 13, 3)
      )
        shadowed++;
      else if (
        near(px[i]!, 51, 3) &&
        near(px[i + 1]!, 204, 3) &&
        near(px[i + 2]!, 51, 3)
      )
        lit++;
      else if (
        near(px[i]!, 229, 3) &&
        near(px[i + 1]!, 51, 3) &&
        near(px[i + 2]!, 51, 3)
      )
        cubePx++;
    }
    readback.unmap();
    readback.destroy();
    const scopeError = await device.popErrorScope();
    if (scopeError) errors.push(`validation: ${scopeError.message}`);
    return {
      present: true,
      device: true,
      vendor: info.vendor ?? null,
      architecture: info.architecture ?? null,
      isFallbackAdapter: adapter.isFallbackAdapter ?? null,
      width: W,
      height: H,
      shadowedPixels: shadowed,
      litPixels: lit,
      cubePixels: cubePx,
      shadowedFraction: +(shadowed / (W * H)).toFixed(4),
      litFraction: +(lit / (W * H)).toFixed(4),
      errors,
    };
  } catch (e: any) {
    try {
      const se = await device.popErrorScope();
      if (se) errors.push(`validation: ${se.message}`);
    } catch (_) {}
    return { present: true, device: true, error: String(e), errors };
  }
}
