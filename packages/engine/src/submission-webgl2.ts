/**
 * WebGL2 lane renderer for the submission layer (#256 slice 3).
 *
 * Boundary-neutral extraction from `submission.ts`: the `WebGL2Renderer`
 * class moved verbatim — buffers, texture caches, shadow maps, SSAO
 * pass, and submission — no behaviour, uniform layout, or draw order
 * changed. Depends only on `submission.ts` types (type-only), the
 * uniform packers in `submission-uniforms.ts`, the GLSL shader strings
 * in `submission-shaders.ts`, and `textures.ts`. `submission.ts`
 * imports it so `index.ts` / `apps/web/engine.js` consumers see no
 * change; `scripts/build-engine-web.mjs` concatenates this file before
 * `submission.ts` and strips the module statements, keeping the
 * generated artifact import-free.
 */

import { encodeSDFHalf } from "./sdf";
import type {
  EngineRenderer,
  SubmissionBackend,
  SubmissionGeometry,
  SubmissionGI,
  SubmissionSample,
  SubmissionScene,
  SubmissionSDF,
} from "./submission";
import {
  GLSL_FRAG,
  GLSL_VERT,
  GTAO_FRAG,
  GTAO_VERT,
  SSGI_COMPOSITE_FRAG,
  SSGI_FRAG,
  UPSAMPLE_FRAG,
} from "./submission-shaders";
import {
  packPointShadowUniforms,
  shadowDrawCalls,
  shadowPlan,
} from "./submission-shadow";
import {
  IDENTITY,
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packSubmissionUniforms,
  resolveAlphaMode,
} from "./submission-uniforms";
import type { SubmissionTexture } from "./textures";
import { generateMipChain, resolveTexture } from "./textures";
import { hashFloats, type PoolStats } from "./uniform-pool";

/** WebGL2 lane renderer: buffers, texture caches, shadow maps, SSAO pass, and submission for the submission layer. */
export class WebGL2Renderer implements EngineRenderer {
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
  private sdfTextures = new WeakMap<object, any>();
  private sdfVersions = new WeakMap<object, number>();
  private dummySdf: any;
  private materialTextures = new WeakMap<object, { tex: any; sampler: any }>();
  private fallbackTex: any;
  private dummyCube: any;
  private depthProgram: any;
  private depthUniforms = new Map<string, any>();
  private shadowMaps: { tex: any; fbo: any }[] = [];
  private shadowRes = 0;
  private gtaoProgram: any;
  private gtaoUniforms = new Map<string, any>();
  private upProgram: any;
  private upUniforms = new Map<string, any>();
  private sceneFBO: {
    tex: any;
    depthTex: any;
    fbo: any;
    w: number;
    h: number;
  } | null = null;
  private aoHalfFBO: { tex: any; fbo: any; w: number; h: number } | null = null;
  // #414 SSGI: march/composite programs, GI buffer ping-pong
  // (temporal history), composite intermediate when GTAO follows.
  private ssgiProgram: any;
  private ssgiUniforms = new Map<string, any>();
  private ssgiCompProgram: any;
  private ssgiCompUniforms = new Map<string, any>();
  private ssgiFBOs: { tex: any; fbo: any; w: number; h: number }[] = [];
  private ssgiIndex = 0;
  private ssgiHistoryValid = false;
  private ssgiLastViewProj = "";
  private postFBO: { tex: any; fbo: any; w: number; h: number } | null = null;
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
        // Alpha = visibility moment k (#252 L1); -1 sentinel
        // when absent (shaders then weight corners by 1).
        data[dst + 3] = gi.visibility?.[probe * 9 + k] ?? -1;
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

  /** SDF volume texture (#415): R16F TEXTURE_3D on unit 21,
   *  cached per field object; dummy 1^3 without SDF. R16F is
   *  texture-filterable in WebGL2 core, so LINEAR trilinear. */
  private sdfTexture(sdf: SubmissionSDF | undefined) {
    const gl = this.gl;
    if (!this.dummySdf) {
      this.dummySdf = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, this.dummySdf);
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.R16F,
        1,
        1,
        1,
        0,
        gl.RED,
        gl.HALF_FLOAT,
        new Uint16Array([0x3c00]),
      );
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    }
    if (!sdf) return this.dummySdf;
    const field = sdf.field;
    let tex = this.sdfTextures.get(field);
    if (tex && this.sdfVersions.get(field) === (sdf.version ?? 0)) return tex;
    const res = field.resolution;
    if (!tex) tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.R16F,
      res,
      res,
      res,
      0,
      gl.RED,
      gl.HALF_FLOAT,
      encodeSDFHalf(field),
    );
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    this.sdfTextures.set(field, tex);
    this.sdfVersions.set(field, sdf.version ?? 0);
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
      "uNormalBias",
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
      "uTonemap",
      "uExposure",
      "uSdfTex",
      "uSdfOrigin",
      "uSdfEnabled",
      "uSdfExtent",
      "uSdfVoxel",
      "uSdfParams",
      "uExposure",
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
    // #314 GTAO post pass (full-res) + bilateral upsample (half-res).
    const mkProg = (frag: string) => {
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl.VERTEX_SHADER, GTAO_VERT));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, frag));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS))
        throw new Error(`gtao link: ${gl.getProgramInfoLog(p)}`);
      return p;
    };
    this.gtaoProgram = mkProg(GTAO_FRAG);
    for (const name of [
      "uInvVP",
      "uProj",
      "uResolution",
      "uRadius",
      "uBias",
      "uIntensity",
      "uMultiBounce",
      "uMode",
      "uDepthTex",
      "uColorTex",
    ])
      this.gtaoUniforms.set(
        name,
        gl.getUniformLocation(this.gtaoProgram, name),
      );
    this.upProgram = mkProg(UPSAMPLE_FRAG);
    for (const name of [
      "uResolution",
      "uHalfTexel",
      "uSigmaDepth",
      "uSigmaLum",
      "uAoHalfTex",
      "uDepthTex",
      "uColorTex",
    ])
      this.upUniforms.set(name, gl.getUniformLocation(this.upProgram, name));
    // #414 SSGI march + composite programs.
    this.ssgiProgram = mkProg(SSGI_FRAG);
    for (const name of [
      "uInvVP",
      "uProj",
      "uResolution",
      "uRadius",
      "uIntensity",
      "uTemporal",
      "uThickness",
      "uDepthTex",
      "uColorTex",
      "uHistoryTex",
    ])
      this.ssgiUniforms.set(
        name,
        gl.getUniformLocation(this.ssgiProgram, name),
      );
    this.ssgiCompProgram = mkProg(SSGI_COMPOSITE_FRAG);
    for (const name of ["uResolution", "uColorTex", "uGiTex"])
      this.ssgiCompUniforms.set(
        name,
        gl.getUniformLocation(this.ssgiCompProgram, name),
      );
  }

  /** Scene colour+depth FBO for the GTAO pass (#314). */
  private ensureSceneFBO(w: number, h: number) {
    const gl = this.gl;
    if (this.sceneFBO?.w === w && this.sceneFBO?.h === h) return this.sceneFBO;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      w,
      h,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const depthTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24 /* #314: 16-bit depth banded GTAO on grazing ground; match WebGPU depth24plus */,
      w,
      h,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      tex,
      0,
    );
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.DEPTH_ATTACHMENT,
      gl.TEXTURE_2D,
      depthTex,
      0,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.sceneFBO = { tex, depthTex, fbo, w, h };
    return this.sceneFBO;
  }

  /** Half-res AO factor FBO for the bilateral upsample (#314). */
  private ensureAoHalfFBO(w: number, h: number) {
    const gl = this.gl;
    if (this.aoHalfFBO?.w === w && this.aoHalfFBO?.h === h)
      return this.aoHalfFBO;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      w,
      h,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      tex,
      0,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.aoHalfFBO = { tex, fbo, w, h };
    return this.aoHalfFBO;
  }

  /** Colour-only FBO at (w,h) for SSGI buffers (#414). */
  private ensureColorFBO(
    slot: "post" | number,
    w: number,
    h: number,
  ): { tex: any; fbo: any; w: number; h: number } {
    const cur = slot === "post" ? this.postFBO : this.ssgiFBOs[slot];
    if (cur?.w === w && cur?.h === h) return cur;
    const gl = this.gl;
    if (cur) {
      gl.deleteTexture(cur.tex);
      gl.deleteFramebuffer(cur.fbo);
    }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      w,
      h,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      tex,
      0,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const made = { tex, fbo, w, h };
    if (slot === "post") this.postFBO = made;
    else this.ssgiFBOs[slot] = made;
    return made;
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
        gl.DEPTH_COMPONENT24 /* #314: 16-bit depth banded GTAO on grazing ground; match WebGPU depth24plus */,
        resolution,
        resolution,
        0,
        gl.DEPTH_COMPONENT,
        gl.UNSIGNED_INT,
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
    gl.clearDepth(1.0);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.DEPTH_TEST);
    const gtao = scene.gtao;
    const ssgi = scene.ssgi;
    if (!ssgi) this.ssgiHistoryValid = false;
    let fbo: ReturnType<WebGL2Renderer["ensureSceneFBO"]> | null = null;
    if (gtao || ssgi) {
      fbo = this.ensureSceneFBO(this.canvas.width, this.canvas.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo);
    }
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
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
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
      gl.uniform1f(loc("uTonemap"), u[107]); // #356 scene-level tonemap flag
      gl.uniform1f(loc("uExposure"), u[114]); // #436 exposure (shadowParams2.z)
      gl.uniform3fv(loc("uSdfOrigin"), u.subarray(116, 119));
      gl.uniform1f(loc("uSdfEnabled"), u[119]);
      gl.uniform3fv(loc("uSdfExtent"), u.subarray(120, 123));
      gl.uniform1f(loc("uSdfVoxel"), u[123]);
      gl.uniform4fv(loc("uSdfParams"), u.subarray(124, 128));
      gl.activeTexture(gl.TEXTURE21);
      gl.bindTexture(gl.TEXTURE_3D, this.sdfTexture(scene.sdf));
      gl.uniform1i(loc("uSdfTex"), 21);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1f(loc("uExposure"), u[114]); // #436 exposure (shadowParams2.z)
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
        gl.uniform1f(loc("uNormalBias"), c[135]);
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
    let aoDraws = 0;
    // #414 SSGI chain before GTAO: march into GI buffer
    // (temporal ping-pong), composite into postFBO when GTAO
    // follows or the default framebuffer otherwise.
    let colorTex = fbo?.tex;
    if (ssgi && fbo) {
      gl.disable(gl.DEPTH_TEST);
      const half = ssgi.halfRes !== false;
      const gw = half
        ? Math.max(1, Math.floor(this.canvas.width / 2))
        : this.canvas.width;
      const gh = half
        ? Math.max(1, Math.floor(this.canvas.height / 2))
        : this.canvas.height;
      const cur = this.ensureColorFBO(this.ssgiIndex, gw, gh);
      const prev = this.ensureColorFBO(1 - this.ssgiIndex, gw, gh);
      const vpKey = hashFloats(scene.viewProj);
      const temporal =
        this.ssgiHistoryValid && vpKey === this.ssgiLastViewProj
          ? Math.min(1, Math.max(0, ssgi.temporal ?? 0.85))
          : 0;
      this.ssgiLastViewProj = vpKey;
      gl.bindFramebuffer(gl.FRAMEBUFFER, cur.fbo);
      gl.viewport(0, 0, gw, gh);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.ssgiProgram);
      const su = (n: string) => this.ssgiUniforms.get(n);
      gl.uniformMatrix4fv(su("uInvVP"), false, ssgi.invProj);
      gl.uniformMatrix4fv(su("uProj"), false, ssgi.proj);
      gl.uniform2f(su("uResolution"), gw, gh);
      gl.uniform1f(su("uRadius"), ssgi.radius);
      gl.uniform1f(su("uIntensity"), ssgi.intensity ?? 1);
      gl.uniform1f(su("uTemporal"), temporal);
      gl.uniform1f(su("uThickness"), Math.max(0.05, ssgi.radius * 0.25));
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fbo.depthTex);
      gl.uniform1i(su("uDepthTex"), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fbo.tex);
      gl.uniform1i(su("uColorTex"), 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, prev.tex);
      gl.uniform1i(su("uHistoryTex"), 2);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      aoDraws += 1;
      const post = gtao
        ? this.ensureColorFBO("post", this.canvas.width, this.canvas.height)
        : null;
      gl.bindFramebuffer(gl.FRAMEBUFFER, post ? post.fbo : null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.ssgiCompProgram);
      const cu = (n: string) => this.ssgiCompUniforms.get(n);
      gl.uniform2f(cu("uResolution"), this.canvas.width, this.canvas.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fbo.tex);
      gl.uniform1i(cu("uColorTex"), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, cur.tex);
      gl.uniform1i(cu("uGiTex"), 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      aoDraws += 1;
      if (post) colorTex = post.tex;
      this.ssgiIndex = 1 - this.ssgiIndex;
      this.ssgiHistoryValid = true;
      if (!gtao) gl.enable(gl.DEPTH_TEST);
    }
    if (gtao && fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.DEPTH_TEST);
      const setGtao = (w: number, h: number, mode: number) => {
        gl.useProgram(this.gtaoProgram);
        gl.uniformMatrix4fv(
          this.gtaoUniforms.get("uInvVP"),
          false,
          gtao.invProj,
        );
        gl.uniformMatrix4fv(this.gtaoUniforms.get("uProj"), false, gtao.proj);
        gl.uniform2f(this.gtaoUniforms.get("uResolution"), w, h);
        gl.uniform1f(this.gtaoUniforms.get("uRadius"), gtao.radius);
        gl.uniform1f(this.gtaoUniforms.get("uBias"), gtao.bias);
        gl.uniform1f(this.gtaoUniforms.get("uIntensity"), gtao.intensity);
        gl.uniform1f(
          this.gtaoUniforms.get("uMultiBounce"),
          gtao.multiBounce === false ? 0 : 1,
        );
        gl.uniform1f(this.gtaoUniforms.get("uMode"), mode);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, fbo.depthTex);
        gl.uniform1i(this.gtaoUniforms.get("uDepthTex"), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, colorTex);
        gl.uniform1i(this.gtaoUniforms.get("uColorTex"), 1);
      };
      if (gtao.halfRes) {
        const hw = Math.max(1, Math.floor(this.canvas.width / 2));
        const hh = Math.max(1, Math.floor(this.canvas.height / 2));
        const half = this.ensureAoHalfFBO(hw, hh);
        gl.bindFramebuffer(gl.FRAMEBUFFER, half.fbo);
        gl.viewport(0, 0, hw, hh);
        gl.clearColor(1, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        setGtao(hw, hh, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        aoDraws += 1;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        gl.useProgram(this.upProgram);
        gl.uniform2f(
          this.upUniforms.get("uResolution"),
          this.canvas.width,
          this.canvas.height,
        );
        gl.uniform2f(this.upUniforms.get("uHalfTexel"), 1 / hw, 1 / hh);
        gl.uniform1f(this.upUniforms.get("uSigmaDepth"), 0.01);
        gl.uniform1f(this.upUniforms.get("uSigmaLum"), 0.1);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, half.tex);
        gl.uniform1i(this.upUniforms.get("uAoHalfTex"), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, fbo.depthTex);
        gl.uniform1i(this.upUniforms.get("uDepthTex"), 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, colorTex);
        gl.uniform1i(this.upUniforms.get("uColorTex"), 2);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        aoDraws += 1;
      } else {
        setGtao(this.canvas.width, this.canvas.height, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        aoDraws += 1;
      }
      gl.enable(gl.DEPTH_TEST);
    }
    const err = gl.getError();
    this.lastError = err === gl.NO_ERROR ? null : `0x${err.toString(16)}`;
    this.presentCount++;
    return {
      drawCalls: scene.meshes.length + shadowDrawCalls(plan) + aoDraws,
      triangles: triangles + shadowTriangles + aoDraws,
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

  releasePresentGate(): void {
    // WebGL2 presents every frame; there is no defer gate to release.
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
