/**
 * M1-3 PBR shader pair (issue #41): WGSL for WebGPU (Tier 1) and
 * GLSL ES 3.0 for WebGL2 (Tier 0 fallback). Same structure, same
 * uniforms, same GGX/colour pipeline as the CPU reference in `pbr.ts`:
 *
 *   decode sRGB -> linear -> GGX direct lighting -> tonemap -> sRGB
 *
 * Tonemap is a compile-time define (ACES default; Neutral/AgX behind a
 * debug flag). Render-target mode is also a define:
 *   - `CANDELA_OUTPUT_HDR`: float target (rgba16float / float RT) — the
 *     shader outputs linear HDR radiance; tonemap + sRGB encode happen
 *     at display/composer stage.
 *   - otherwise (rgba8unorm): tonemap + sRGB encode baked into the
 *     fragment shader (`resolveColorTarget` in `pbr.ts` decides).
 *
 * Textures: baseColorTex (sRGB), normalTex (tangent-space), roughnessTex,
 * metalnessTex, aoTex. Vertex shader passes world position, world
 * normal, world tangent, and UV; fragment perturbs the normal from the
 * normal map. No clearcoat / transmission in M1.
 */

/** Tonemap mode baked into a shader: aces, neutral, or agx. */
export type ShaderTonemapMode = "aces" | "neutral" | "agx";

/** Options for generating PBR shaders (LDR baking, tonemap, IBL). */
export interface PBRShaderOptions {
  /** rgba8unorm fallback: bake tonemap + sRGB encode into the shader. */
  ldr: boolean;
  /** Debug-flag tonemap; ACES unless explicitly selected. */
  tonemap?: ShaderTonemapMode;
  /**
   * M2-1 (#142): sample the #42 prefiltered cubemap mip chain as IBL
   * (specular by roughness LOD, diffuse from the roughest mip), mirroring
   * `environmentRadiance` in `env.ts`. The chain is uploaded once per
   * scene (EnvCache) — this only selects the sampling code, never a
   * per-frame prefilter pass.
   */
  ibl?: boolean;
  /** Mip-chain maxLevel baked into the IBL code. Default 5. */
  iblMaxLevel?: number;
  /**
   * M2-2 (#143): baked SH2 light probes as diffuse irradiance
   * (view-independent, no per-frame solve). Coefficients arrive as a
   * 9 x vec3 uniform array in the same basis/order as `probes.ts`
   * (`sh2Basis`); the shader only evaluates `probeIrradiance()`.
   */
  probes?: boolean;
  /**
   * M2-3 (#144): cascaded shadow maps — 6 depth-range cascades with
   * PCF4 filtering. Boundaries come from `cascadeSplits()` in
   * `csm.ts` (uniform+log blend); the shader only selects the
   * owning cascade and filters. Uniform arrays are sized for the
   * locked 6 cascades / 7 boundaries.
   */
  csm?: boolean;
}

const WGSL_COMMON = `
const CANDELA_LDR_PLACEHOLDER: bool = false;
const CANDELA_TONEMAP_PLACEHOLDER: i32 = 0; // 0=ACES 1=Neutral 2=AgX
const CANDELA_IBL_PLACEHOLDER: bool = false;
const CANDELA_IBL_MAX_LEVEL_PLACEHOLDER: i32 = 0;
const CANDELA_PROBES_PLACEHOLDER: bool = false;
const CANDELA_CSM_PLACEHOLDER: bool = false;
const MAX_LIGHTS: i32 = 16;

struct Light {
  direction: vec3f, // toward the light source
  color: vec3f,     // linear irradiance, includes intensity
  intensity: f32,
  pad: f32,
};

struct Material {
  baseColorFactor: vec4f, // linear; alpha unused in M1
  metalnessFactor: f32,
  roughnessFactor: f32,
  aoFactor: f32,
  pad: f32,
};

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) worldNormal: vec3f,
  @location(2) worldTangent: vec3f,
  @location(3) uv: vec2f,
};

@vertex
fn vs_main(@location(0) position: vec3f, @location(1) normal: vec3f,
           @location(2) tangent: vec3f, @location(3) uv: vec2f,
           @group(0) @binding(0) viewProj: mat4x4f,
           @group(0) @binding(1) model: mat4x4f) -> VertexOutput {
  var out: VertexOutput;
  let world = model * vec4f(position, 1.0);
  out.position = viewProj * world;
  out.worldPos = world.xyz;
  out.worldNormal = normalize((model * vec4f(normal, 0.0)).xyz);
  out.worldTangent = normalize((model * vec4f(tangent, 0.0)).xyz);
  out.uv = uv;
  return out;
}

fn srgbToLinearChannel(c: f32) -> f32 {
  return select(c / 12.92, pow((c + 0.055) / 1.055, 2.4), c > 0.04045);
}
fn linearToSrgbChannel(c: f32) -> f32 {
  return select(c * 12.92, 1.055 * pow(max(c, 0.0), 1.0 / 2.4) - 0.055, c > 0.0031308);
}
fn srgbToLinear(rgb: vec3f) -> vec3f {
  return vec3f(srgbToLinearChannel(rgb.x), srgbToLinearChannel(rgb.y), srgbToLinearChannel(rgb.z));
}
fn linearToSrgb(rgb: vec3f) -> vec3f {
  return vec3f(linearToSrgbChannel(rgb.x), linearToSrgbChannel(rgb.y), linearToSrgbChannel(rgb.z));
}
fn acesFilm(c: f32) -> f32 {
  let v = max(c, 0.0);
  return (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14);
}
fn neutralTonemap(c: f32) -> f32 {
  if (c <= 0.5) { return c; }
  return 0.5 + (c - 0.5) / (1.0 + (c - 0.5));
}
fn agxTonemap(c: f32) -> f32 {
  let t = clamp((log2(max(c, 0.0) + 0.0001) + 15.0) / 15.0, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
fn applyTonemap(rgb: vec3f) -> vec3f {
  if (CANDELA_TONEMAP_PLACEHOLDER == 1) {
    return vec3f(neutralTonemap(rgb.x), neutralTonemap(rgb.y), neutralTonemap(rgb.z));
  }
  if (CANDELA_TONEMAP_PLACEHOLDER == 2) {
    return vec3f(agxTonemap(rgb.x), agxTonemap(rgb.y), agxTonemap(rgb.z));
  }
  return vec3f(acesFilm(rgb.x), acesFilm(rgb.y), acesFilm(rgb.z));
}
fn ggxDistribution(nDotH: f32, alpha: f32) -> f32 {
  let a = max(alpha, 0.0001);
  let d = nDotH * nDotH * (a * a - 1.0) + 1.0;
  return (a * a) / (3.14159265 * d * d);
}
fn ggxSmithG1(nDotX: f32, alpha: f32) -> f32 {
  let a = max(alpha, 0.0001);
  return 1.0 / (nDotX + sqrt(a * a * (1.0 - nDotX * nDotX) + nDotX * nDotX));
}
fn schlickFresnel(f0: f32, vDotH: f32) -> f32 {
  return f0 + (1.0 - f0) * pow(1.0 - clamp(vDotH, 0.0, 1.0), 5.0);
}
// M2-1 (#142): roughness -> cube-mip LOD, inverse of lodToRoughness in
// env.ts (level 0 = mirror, maxLevel = roughness 1). Float LOD lets the
// GPU interpolate between mips; the CPU reference rounds the same map.
fn roughnessToLod(roughness: f32) -> f32 {
  return clamp(roughness, 0.0, 1.0) * f32(CANDELA_IBL_MAX_LEVEL);
}
// IBL from the cached #42 prefiltered chain: specular reflects the view
// direction about the normal and samples by roughness; diffuse samples
// the roughest mip along the normal, scaled (1-metalness)*albedo/PI.
// Mirrors environmentRadiance() in env.ts (AO applied by the caller).
fn sampleIbl(envTex: texture_cube<f32>, envSampler: sampler,
             normal: vec3f, viewDir: vec3f, baseColor: vec3f,
             metalness: f32, roughness: f32) -> vec3f {
  let ndv = max(dot(normal, viewDir), 0.0);
  let reflectDir = normalize(-viewDir + 2.0 * ndv * normal);
  let specular = textureSampleLevel(envTex, envSampler, reflectDir, roughnessToLod(roughness)).rgb;
  let diffuse = textureSampleLevel(envTex, envSampler, normal, f32(CANDELA_IBL_MAX_LEVEL)).rgb;
  let f0 = baseColor * metalness + vec3f(0.04) * (1.0 - metalness);
  let spec = specular * vec3f(schlickFresnel(f0.x, ndv), schlickFresnel(f0.y, ndv), schlickFresnel(f0.z, ndv));
  let diff = (1.0 - metalness) * baseColor * (1.0 / 3.14159265) * diffuse;
  return spec + diff;
}
// M2-2 (#143): baked SH2 probe irradiance, same basis/order as
// sh2Basis in probes.ts (Condon–Shortley). View-independent: no
// per-frame solve, the caller picks the nearest probe's coefficients.
fn probeIrradiance(coeffs: array<vec3f, 9>, nIn: vec3f) -> vec3f {
  let n = normalize(nIn);
  let basis = array<f32, 9>(
    0.28209479,
    0.48860252 * n.y,
    0.48860252 * n.z,
    0.48860252 * n.x,
    1.158825 * (n.x * n.x - n.y * n.y),
    2.31765 * n.x * n.y,
    2.31765 * n.z * n.x,
    2.31765 * n.y * n.z,
    0.15769568 * (3.0 * n.z * n.z - 1.0));
  var irr = vec3f(0.0);
  for (var i: i32 = 0; i < 9; i = i + 1) {
    irr += coeffs[i] * basis[i];
  }
  return irr;
}
// M2-3 (#144): cascaded shadow maps — cascade owning a light-space
// depth from the uniform+log boundary array (cascadeSplits in
// csm.ts), and PCF4 over a depth texture array. Same step(d-bias,
// stored) lit semantics as the CPU reference and the GLSL twin.
fn cascadeIndex(lightDepth: f32, splits: array<f32, 7>) -> i32 {
  for (var i: i32 = 0; i < 6; i = i + 1) {
    if (lightDepth < splits[i + 1]) { return i; }
  }
  return 5;
}
fn pcf4(depthMap: texture_2d<f32>, depthSampler: sampler, uv: vec2f,
        d: f32, texel: f32, bias: f32) -> f32 {
  var lit: f32 = 0.0;
  lit += select(0.0, 1.0, textureSample(depthMap, depthSampler, uv + vec2f(-texel, -texel)).r >= d - bias);
  lit += select(0.0, 1.0, textureSample(depthMap, depthSampler, uv + vec2f(texel, -texel)).r >= d - bias);
  lit += select(0.0, 1.0, textureSample(depthMap, depthSampler, uv + vec2f(-texel, texel)).r >= d - bias);
  lit += select(0.0, 1.0, textureSample(depthMap, depthSampler, uv + vec2f(texel, texel)).r >= d - bias);
  return lit * 0.25;
}
fn perturbNormal(tangent: vec3f, normal: vec3f, sampled: vec3f) -> vec3f {
  let n = normalize(sampled * 2.0 - vec3f(1.0));
  let t = normalize(tangent);
  let b = normalize(cross(normal, t));
  return normalize(t * n.x + b * n.y + normal * n.z);
}

@fragment
fn fs_main(in: VertexOutput,
           @group(0) @binding(2) baseColorTex: texture_2d<f32>,
           @group(0) @binding(3) normalTex: texture_2d<f32>,
           @group(0) @binding(4) roughnessTex: texture_2d<f32>,
           @group(0) @binding(5) metalnessTex: texture_2d<f32>,
           @group(0) @binding(6) aoTex: texture_2d<f32>,
           @group(0) @binding(7) texSampler: sampler,
           @group(0) @binding(8) material: Material,
           @group(0) @binding(9) lights: array<Light, MAX_LIGHTS>,
           @group(0) @binding(10) lightCount: i32,
           @group(0) @binding(11) cameraPos: vec3f,
           @group(0) @binding(12) envTex: texture_cube<f32>,
           @group(0) @binding(13) envSampler: sampler,
           @group(0) @binding(14) probeSH: array<vec3f, 9>) -> @location(0) vec4f {
  let baseColor = srgbToLinear(textureSampled(baseColorTex, texSampler, in.uv).rgb) * material.baseColorFactor.rgb;
  let normal = perturbNormal(in.worldTangent, normalize(in.worldNormal),
                             textureSampled(normalTex, texSampler, in.uv).rgb);
  let roughness = clamp(textureSampled(roughnessTex, texSampler, in.uv).r * material.roughnessFactor, 0.04, 1.0);
  let metalness = clamp(textureSampled(metalnessTex, texSampler, in.uv).r * material.metalnessFactor, 0.0, 1.0);
  let ao = textureSampled(aoTex, texSampler, in.uv).r * material.aoFactor;
  let viewDir = normalize(cameraPos - in.worldPos);
  let alpha = max(roughness * roughness, 0.0001);
  var radiance = vec3f(0.0);
  for (var i: i32 = 0; i < lightCount && i < MAX_LIGHTS; i = i + 1) {
    let l = normalize(lights[i].direction);
    let nDotL = dot(normal, l);
    if (nDotL <= 0.0) { continue; }
    let h = normalize(viewDir + l);
    let nDotH = max(dot(normal, h), 0.0);
    let vDotH = max(dot(viewDir, h), 0.0);
    let f0 = baseColor * metalness + vec3f(0.04) * (1.0 - metalness);
    let d = ggxDistribution(nDotH, alpha);
    let g = ggxSmithG1(max(dot(normal, viewDir), 0.0), alpha) * ggxSmithG1(nDotL, alpha);
    let denom = max(4.0 * max(dot(normal, viewDir), 0.0) * nDotL, 1e-6);
    var spec = vec3f(0.0);
    spec.x = (d * g * schlickFresnel(f0.x, vDotH)) / denom;
    spec.y = (d * g * schlickFresnel(f0.y, vDotH)) / denom;
    spec.z = (d * g * schlickFresnel(f0.z, vDotH)) / denom;
    let diffuse = (1.0 - metalness) * baseColor * (1.0 / 3.14159265);
    radiance += ao * (diffuse + spec) * lights[i].color * nDotL;
  }
  if (CANDELA_IBL) {
    radiance += ao * sampleIbl(envTex, envSampler, normal, viewDir, baseColor, metalness, roughness);
  }
  if (CANDELA_PROBES) {
    radiance += ao * (1.0 - metalness) * baseColor * (1.0 / 3.14159265) * probeIrradiance(probeSH, normal);
  }
  if (CANDELA_LDR_PLACEHOLDER) {
    return vec4f(linearToSrgb(applyTonemap(radiance)), 1.0);
  }
  return vec4f(radiance, 1.0); // HDR: linear, tonemap at display
}
`;

const GLSL_COMMON = `
#version 300 es
precision highp float;
precision highp sampler2D;
#ifndef CANDELA_IBL_MAX_LEVEL
#define CANDELA_IBL_MAX_LEVEL 0
#endif
const int MAX_LIGHTS = 16;

struct Light {
  vec3 direction; // toward the light source
  vec3 color;     // linear irradiance, includes intensity
  float intensity;
};
struct Material {
  vec4 baseColorFactor; // linear; alpha unused in M1
  float metalnessFactor;
  float roughnessFactor;
  float aoFactor;
};

layout(location = 0) out vec4 fragColor;
in vec3 vWorldPos;
in vec3 vWorldNormal;
in vec3 vWorldTangent;
in vec2 vUv;

uniform mat4 uViewProj;
uniform mat4 uModel;
uniform sampler2D uBaseColorTex;
uniform sampler2D uNormalTex;
uniform sampler2D uRoughnessTex;
uniform sampler2D uMetalnessTex;
uniform sampler2D uAoTex;
uniform samplerCube uEnvTex; // #42 prefiltered mip chain (M2-1 IBL)
uniform vec3 uProbeSH[9]; // #143 baked SH2 coefficients, sh2Basis order
uniform Material uMaterial;
uniform Light uLights[MAX_LIGHTS];
uniform int uLightCount;
uniform vec3 uCameraPos;

vec3 srgbToLinear(vec3 rgb) {
  vec3 c = vec3(0.0);
  c = mix(rgb / 12.92, pow((rgb + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), rgb));
  return c;
}
vec3 linearToSrgb(vec3 rgb) {
  vec3 c = vec3(0.0);
  c = mix(rgb * 12.92, 1.055 * pow(max(rgb, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), rgb));
  return c;
}
float acesFilm(float c) {
  float v = max(c, 0.0);
  return (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14);
}
float neutralTonemap(float c) {
  if (c <= 0.5) { return c; }
  return 0.5 + (c - 0.5) / (1.0 + (c - 0.5));
}
float agxTonemap(float c) {
  float t = clamp((log2(max(c, 0.0) + 0.0001) + 15.0) / 15.0, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
vec3 applyTonemap(vec3 rgb) {
  #if defined(CANDELA_TONEMAP_NEUTRAL)
    return vec3(neutralTonemap(rgb.x), neutralTonemap(rgb.y), neutralTonemap(rgb.z));
  #elif defined(CANDELA_TONEMAP_AGX)
    return vec3(agxTonemap(rgb.x), agxTonemap(rgb.y), agxTonemap(rgb.z));
  #else
    return vec3(acesFilm(rgb.x), acesFilm(rgb.y), acesFilm(rgb.z));
  #endif
}
float ggxDistribution(float nDotH, float alpha) {
  float a = max(alpha, 0.0001);
  float d = nDotH * nDotH * (a * a - 1.0) + 1.0;
  return (a * a) / (3.14159265 * d * d);
}
float ggxSmithG1(float nDotX, float alpha) {
  float a = max(alpha, 0.0001);
  return 1.0 / (nDotX + sqrt(a * a * (1.0 - nDotX * nDotX) + nDotX * nDotX));
}
float schlickFresnel(float f0, float vDotH) {
  return f0 + (1.0 - f0) * pow(1.0 - clamp(vDotH, 0.0, 1.0), 5.0);
}
// M2-1 (#142): roughness -> cube-mip LOD, inverse of lodToRoughness in
// env.ts (level 0 = mirror, maxLevel = roughness 1). Float LOD lets the
// GPU interpolate between mips; the CPU reference rounds the same map.
float roughnessToLod(float roughness) {
  return clamp(roughness, 0.0, 1.0) * float(CANDELA_IBL_MAX_LEVEL);
}
// IBL from the cached #42 prefiltered chain: specular reflects the view
// direction about the normal and samples by roughness; diffuse samples
// the roughest mip along the normal, scaled (1-metalness)*albedo/PI.
// Mirrors environmentRadiance() in env.ts (AO applied by the caller).
vec3 sampleIbl(vec3 normal, vec3 viewDir, vec3 baseColor, float metalness, float roughness) {
  float ndv = max(dot(normal, viewDir), 0.0);
  vec3 reflectDir = normalize(-viewDir + 2.0 * ndv * normal);
  vec3 specular = textureLod(uEnvTex, reflectDir, roughnessToLod(roughness)).rgb;
  vec3 diffuse = textureLod(uEnvTex, normal, float(CANDELA_IBL_MAX_LEVEL)).rgb;
  vec3 f0 = baseColor * metalness + vec3(0.04) * (1.0 - metalness);
  vec3 spec = specular * vec3(schlickFresnel(f0.x, ndv), schlickFresnel(f0.y, ndv), schlickFresnel(f0.z, ndv));
  vec3 diff = (1.0 - metalness) * baseColor * (1.0 / 3.14159265) * diffuse;
  return spec + diff;
}
// M2-2 (#143): baked SH2 probe irradiance, same basis/order as
// sh2Basis in probes.ts (Condon–Shortley). View-independent.
vec3 probeIrradiance(vec3 nIn) {
  vec3 n = normalize(nIn);
  vec3 irr = vec3(0.0);
  irr += uProbeSH[0] * 0.28209479;
  irr += uProbeSH[1] * (0.48860252 * n.y);
  irr += uProbeSH[2] * (0.48860252 * n.z);
  irr += uProbeSH[3] * (0.48860252 * n.x);
  irr += uProbeSH[4] * (1.158825 * (n.x * n.x - n.y * n.y));
  irr += uProbeSH[5] * (2.31765 * n.x * n.y);
  irr += uProbeSH[6] * (2.31765 * n.z * n.x);
  irr += uProbeSH[7] * (2.31765 * n.y * n.z);
  irr += uProbeSH[8] * (0.15769568 * (3.0 * n.z * n.z - 1.0));
  return irr;
}
#ifdef CANDELA_CSM
// M2-3 (#144): 6 depth-range cascades over the same ±5 ortho
// cross-section; boundaries from cascadeSplits() (uniform+log blend).
uniform mat4 uShadowView;
uniform mat4 uShadowVPs[6];
uniform sampler2D uShadowMaps[6];
uniform float uCascadeSplits[7];
int cascadeIndex(float lightDepth) {
  for (int i = 0; i < 6; i++) {
    if (lightDepth < uCascadeSplits[i + 1]) return i;
  }
  return 5;
}
float pcf4(sampler2D depthMap, vec2 uv, float d, float texel, float bias) {
  float lit = 0.0;
  lit += step(d - bias, texture2D(depthMap, uv + vec2(-texel, -texel)).r);
  lit += step(d - bias, texture2D(depthMap, uv + vec2(texel, -texel)).r);
  lit += step(d - bias, texture2D(depthMap, uv + vec2(-texel, texel)).r);
  lit += step(d - bias, texture2D(depthMap, uv + vec2(texel, texel)).r);
  return lit * 0.25;
}
#endif
vec3 perturbNormal(vec3 tangent, vec3 normal, vec3 sampled) {
  vec3 n = normalize(sampled * 2.0 - vec3(1.0));
  vec3 t = normalize(tangent);
  vec3 b = normalize(cross(normal, t));
  return normalize(t * n.x + b * n.y + normal * n.z);
}

void main() {
  vec3 baseColor = srgbToLinear(texture(uBaseColorTex, vUv).rgb) * uMaterial.baseColorFactor.rgb;
  vec3 normal = perturbNormal(vWorldTangent, normalize(vWorldNormal), texture(uNormalTex, vUv).rgb);
  float roughness = clamp(texture(uRoughnessTex, vUv).r * uMaterial.roughnessFactor, 0.04, 1.0);
  float metalness = clamp(texture(uMetalnessTex, vUv).r * uMaterial.metalnessFactor, 0.0, 1.0);
  float ao = texture(uAoTex, vUv).r * uMaterial.aoFactor;
  vec3 viewDir = normalize(uCameraPos - vWorldPos);
  float alpha = max(roughness * roughness, 0.0001);
  vec3 radiance = vec3(0.0);
  for (int i = 0; i < uLightCount && i < MAX_LIGHTS; i = i + 1) {
    vec3 l = normalize(uLights[i].direction);
    float nDotL = dot(normal, l);
    if (nDotL <= 0.0) { continue; }
    vec3 h = normalize(viewDir + l);
    float nDotH = max(dot(normal, h), 0.0);
    float vDotH = max(dot(viewDir, h), 0.0);
    vec3 f0 = baseColor * metalness + vec3(0.04) * (1.0 - metalness);
    float d = ggxDistribution(nDotH, alpha);
    float g = ggxSmithG1(max(dot(normal, viewDir), 0.0), alpha) * ggxSmithG1(nDotL, alpha);
    float denom = max(4.0 * max(dot(normal, viewDir), 0.0) * nDotL, 1e-6);
    vec3 spec = vec3(0.0);
    spec.x = (d * g * schlickFresnel(f0.x, vDotH)) / denom;
    spec.y = (d * g * schlickFresnel(f0.y, vDotH)) / denom;
    spec.z = (d * g * schlickFresnel(f0.z, vDotH)) / denom;
    vec3 diffuse = (1.0 - metalness) * baseColor * (1.0 / 3.14159265);
    radiance += ao * (diffuse + spec) * uLights[i].color * nDotL;
  }
#ifdef CANDELA_IBL
  radiance += ao * sampleIbl(normal, viewDir, baseColor, metalness, roughness);
#endif
#ifdef CANDELA_PROBES
  radiance += ao * (1.0 - metalness) * baseColor * (1.0 / 3.14159265) * probeIrradiance(normal);
#endif
#ifdef CANDELA_LDR
    fragColor = vec4(linearToSrgb(applyTonemap(radiance)), 1.0);
  #else
    fragColor = vec4(radiance, 1.0); // HDR: linear, tonemap at display
  #endif
}
`;

const tonemapToCode = (mode: ShaderTonemapMode): number =>
  mode === "aces" ? 0 : mode === "neutral" ? 1 : 2;

const tonemapDefine = (mode: ShaderTonemapMode): string =>
  mode === "aces"
    ? "/* CANDELA_TONEMAP_ACES (default) */"
    : mode === "neutral"
      ? "#define CANDELA_TONEMAP_NEUTRAL"
      : "#define CANDELA_TONEMAP_AGX";

/** WGSL PBR shader with LDR/HDR + tonemap + IBL defines baked in. */
export function wgslPbrFor(opts: PBRShaderOptions = { ldr: false }): string {
  return WGSL_COMMON.replace(
    "const CANDELA_LDR_PLACEHOLDER: bool = false;",
    `const CANDELA_LDR: bool = ${opts.ldr ? "true" : "false"};`,
  )
    .replace(
      "const CANDELA_TONEMAP_PLACEHOLDER: i32 = 0; // 0=ACES 1=Neutral 2=AgX",
      `const CANDELA_TONEMAP: i32 = ${tonemapToCode(opts.tonemap ?? "aces")}; // 0=ACES 1=Neutral 2=AgX`,
    )
    .replace(
      "const CANDELA_IBL_PLACEHOLDER: bool = false;",
      `const CANDELA_IBL: bool = ${opts.ibl ? "true" : "false"};`,
    )
    .replace(
      "const CANDELA_IBL_MAX_LEVEL_PLACEHOLDER: i32 = 0;",
      `const CANDELA_IBL_MAX_LEVEL: i32 = ${opts.ibl ? (opts.iblMaxLevel ?? 5) : 0};`,
    )
    .replace(
      "const CANDELA_PROBES_PLACEHOLDER: bool = false;",
      `const CANDELA_PROBES: bool = ${opts.probes ? "true" : "false"};`,
    )
    .replace(
      "const CANDELA_CSM_PLACEHOLDER: bool = false;",
      `const CANDELA_CSM: bool = ${opts.csm ? "true" : "false"};`,
    )
    .replaceAll("CANDELA_PROBES_PLACEHOLDER", "CANDELA_PROBES")
    .replaceAll("CANDELA_CSM_PLACEHOLDER", "CANDELA_CSM")
    .replaceAll("CANDELA_LDR_PLACEHOLDER", "CANDELA_LDR")
    .replaceAll("CANDELA_TONEMAP_PLACEHOLDER", "CANDELA_TONEMAP")
    .replaceAll("CANDELA_IBL_PLACEHOLDER", "CANDELA_IBL")
    .replaceAll("CANDELA_IBL_MAX_LEVEL_PLACEHOLDER", "CANDELA_IBL_MAX_LEVEL")
    .replaceAll("CANDELA_PROBES_PLACEHOLDER", "CANDELA_PROBES");
}

/** GLSL ES 3.0 PBR shader with LDR/HDR + tonemap + IBL defines baked in. */
export function glslPbrFor(opts: PBRShaderOptions = { ldr: false }): string {
  const iblPrefix = opts.ibl
    ? `#define CANDELA_IBL\n#define CANDELA_IBL_MAX_LEVEL ${opts.iblMaxLevel ?? 5}\n`
    : "";
  const probesPrefix = opts.probes ? "#define CANDELA_PROBES\n" : "";
  const csmPrefix = opts.csm ? "#define CANDELA_CSM\n" : "";
  const prefix = `${opts.ldr ? "#define CANDELA_LDR\n" : ""}${iblPrefix}${probesPrefix}${csmPrefix}${tonemapDefine(opts.tonemap ?? "aces")}\n`;
  return prefix + GLSL_COMMON;
}

/** Default exports: HDR path, ACES (production defaults). */
export const wgslPbr = wgslPbrFor({ ldr: false });
/** Prebuilt GLSL PBR shader (HDR, no tonemap bake). */
export const glslPbr = glslPbrFor({ ldr: false });
