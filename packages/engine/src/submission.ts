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

/** Render backend actually in use. */
export type SubmissionBackend = "webgpu" | "webgl2";

/** Interleaved-ready mesh geometry: position/normal/colour + indices. */
export interface SubmissionGeometry {
  /** Interleaved vertex data, 9 floats per vertex (pos3, normal3, colour3). */
  data: Float32Array;
  /** Triangle indices (or line-segment indices for `lines` meshes). */
  indices: Uint16Array | Uint32Array;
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
  /** Geometry contents change every frame (debug lines); re-upload. */
  dynamic?: boolean;
}

/** Point light for the `lit` shading mode. */
export interface SubmissionLight {
  /** World-space light position. */
  position: readonly [number, number, number];
  /** Light colour. */
  color: readonly [number, number, number];
  /** Light intensity multiplier. */
  intensity: number;
}

/** Shading mode for a scene. */
export type SubmissionShading = "lit" | "unlit" | "sh2" | "ibl";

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
  /** Point light for `lit` mode. */
  light?: SubmissionLight;
  /** Ambient term for `lit` mode. */
  ambient?: number;
  /** SH2 probe coefficients, 27 floats, for `sh2` mode. */
  shCoefficients?: Float32Array;
  /** Prefiltered env cubemap mip chain [level][face] RGBA, for `ibl`. */
  envChain?: Uint8Array[][];
  /** Surface roughness 0..1 for `ibl` LOD selection. */
  roughness?: number;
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
  /** Frames successfully presented to the canvas (WebGPU: swapchain present() calls; WebGL2: renders). */
  readonly presentCount: number;
  /** Submit one frame; returns draw calls + triangles submitted, and whether it was presented. */
  render(scene: SubmissionScene): {
    drawCalls: number;
    triangles: number;
    presented: boolean;
  };
  /** Read back the last rendered scene's pixels. */
  sample(): Promise<SubmissionSample>;
  /** Last backend error string, or null. */
  error(): string | null;
}

const IDENTITY = new Float32Array([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);

function modeOf(scene: SubmissionScene): number {
  return scene.shading === "unlit"
    ? 1
    : scene.shading === "sh2"
      ? 2
      : scene.shading === "ibl"
        ? 3
        : 0;
}

const WGSL = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f, model: mat4x4f,
  cameraPos: vec3f, mode: f32,
  lightPos: vec3f, ambient: f32,
  lightColor: vec3f, intensity: f32,
  color: vec3f, pad0: f32,
  emissive: vec3f, pad1: f32,
  sh: array<vec4f, 9>,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var envTex: texture_cube<f32>;
@group(0) @binding(2) var envSamp: sampler;
struct VertexOut {
  @location(0) worldPos: vec3f, @location(1) normal: vec3f,
  @location(2) color: vec3f, @builtin(position) position: vec4f,
}
@vertex fn vs(@location(0) position: vec3f, @location(1) normal: vec3f,
              @location(2) color: vec3f) -> VertexOut {
  var o: VertexOut;
  let world = u.model * vec4f(position, 1.0);
  o.worldPos = world.xyz;
  o.normal = normalize((u.model * vec4f(normal, 0.0)).xyz);
  o.color = color;
  o.position = u.viewProj * world;
  return o;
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
@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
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
    rgb = base * (u.ambient + u.lightColor * diff * atten)
        + u.lightColor * spec * atten;
  } else if (u.mode > 2.5) {
    let n = normalize(in.normal);
    let viewDir = normalize(in.worldPos - u.cameraPos);
    let refl = reflect(viewDir, n);
    let spec = textureSampleLevel(envTex, envSamp, refl,
      clamp(u.pad0, 0.0, 1.0) * u.pad1).rgb;
    let diff = textureSampleLevel(envTex, envSamp, n, u.pad1).rgb;
    rgb = base * (0.15 + diff * 0.4 + spec * 1.2);
  } else if (u.mode > 1.5) {
    rgb = base * (0.15 + shIrradiance(in.normal) / 3.14159265);
  }
  return vec4f(rgb + u.emissive, 1.0);
}`;

const GLSL_VERT = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 color;
uniform mat4 uViewProj; uniform mat4 uModel;
out vec3 vWorld; out vec3 vNormal; out vec3 vColor;
void main() {
  vec4 world = uModel * vec4(position, 1.0);
  vWorld = world.xyz;
  vNormal = normalize(mat3(uModel) * normal);
  vColor = color;
  gl_Position = uViewProj * world;
}`;

const GLSL_FRAG = `#version 300 es
precision highp float;
in vec3 vWorld; in vec3 vNormal; in vec3 vColor;
uniform vec3 uCameraPos; uniform float uMode;
uniform vec3 uLightPos; uniform float uAmbient;
uniform vec3 uLightColor; uniform float uIntensity;
uniform vec3 uColor; uniform vec3 uEmissive;
uniform vec3 uSh[9];
uniform samplerCube uEnvTex; uniform float uRoughness; uniform float uMaxLevel;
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
void main() {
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
    rgb = base * (uAmbient + uLightColor * diff * atten)
        + uLightColor * spec * atten;
  } else if (uMode > 2.5) {
    vec3 n = normalize(vNormal);
    vec3 viewDir = normalize(vWorld - uCameraPos);
    vec3 refl = reflect(viewDir, n);
    vec3 spec = textureLod(uEnvTex, refl, clamp(uRoughness, 0.0, 1.0) * uMaxLevel).rgb;
    vec3 diff = textureLod(uEnvTex, n, uMaxLevel).rgb;
    rgb = base * (0.15 + diff * 0.4 + spec * 1.2);
  } else if (uMode > 1.5) {
    rgb = base * (0.15 + shIrradiance(vNormal) / 3.14159265);
  }
  fragColor = vec4(rgb + uEmissive, 1.0);
}`;

/** Uniform block layout shared by both lanes (float offsets). */
export const SUBMISSION_UNIFORM_FLOATS = 16 + 16 + 4 * 5 + 9 * 4;

/** Pack one mesh's uniforms into the shared lane layout. */
export function packSubmissionUniforms(
  scene: SubmissionScene,
  mesh: SubmissionMesh,
): Float32Array {
  const u = new Float32Array(SUBMISSION_UNIFORM_FLOATS);
  u.set(scene.viewProj.subarray(0, 16), 0);
  u.set((mesh.model ?? IDENTITY).subarray(0, 16), 16);
  u[32] = scene.cameraPosition[0];
  u[33] = scene.cameraPosition[1];
  u[34] = scene.cameraPosition[2];
  u[35] = modeOf(scene);
  const light = scene.light ?? {
    position: [2, 3, 2],
    color: [1, 1, 1],
    intensity: 1,
  };
  u[36] = light.position[0];
  u[37] = light.position[1];
  u[38] = light.position[2];
  u[39] = scene.ambient ?? 0.18;
  u[40] = light.color[0];
  u[41] = light.color[1];
  u[42] = light.color[2];
  u[43] = light.intensity;
  const color = mesh.color ?? [1, 1, 1];
  u[44] = color[0];
  u[45] = color[1];
  u[46] = color[2];
  u[47] = scene.roughness ?? 0.9;
  u[51] = scene.envChain ? scene.envChain.length - 1 : 0;
  const emissive = mesh.emissive ?? [0, 0, 0];
  u[48] = emissive[0];
  u[49] = emissive[1];
  u[50] = emissive[2];
  const sh = scene.shCoefficients;
  if (sh)
    for (let i = 0; i < 9; i++)
      u.set(sh.subarray(i * 3, i * 3 + 3), 52 + i * 4);
  return u;
}

class WebGL2Renderer implements EngineRenderer {
  readonly backend: SubmissionBackend = "webgl2";
  readonly format = "rgba8unorm";
  presentCount = 0;
  private gl: any;
  private canvas: any;
  private program: any;
  private uniforms = new Map<string, any>();
  private buffers = new WeakMap<object, { vbo: any; ibo: any }>();
  private envTextures = new WeakMap<object, any>();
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
    ])
      this.uniforms.set(name, gl.getUniformLocation(prog, name));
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
    entry = { vbo, ibo };
    this.buffers.set(geo, entry);
    return entry;
  }

  render(scene: SubmissionScene): {
    drawCalls: number;
    triangles: number;
    presented: boolean;
  } {
    const gl = this.gl;
    const clear = scene.clearColor ?? [0.02, 0.04, 0.12, 1];
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(clear[0], clear[1], clear[2], clear[3]);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.program);
    const loc = (n: string) => this.uniforms.get(n);
    let triangles = 0;
    for (const mesh of scene.meshes) {
      const u = packSubmissionUniforms(scene, mesh);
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
      const sh = new Float32Array(27);
      for (let i = 0; i < 9; i++)
        sh.set(u.subarray(52 + i * 4, 55 + i * 4), i * 3);
      gl.uniform3fv(loc("uSh"), sh);
      gl.uniform1f(loc("uRoughness"), u[47]);
      gl.uniform1f(loc("uMaxLevel"), u[51]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.envTexture(scene.envChain));
      gl.uniform1i(loc("uEnvTex"), 0);
      const { vbo, ibo } = this.bufferFor(mesh.geometry, mesh.dynamic);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      for (let a = 0; a < 3; a++) {
        gl.enableVertexAttribArray(a);
        gl.vertexAttribPointer(a, 3, gl.FLOAT, false, 36, a * 12);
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
    const err = gl.getError();
    this.lastError = err === gl.NO_ERROR ? null : `0x${err.toString(16)}`;
    this.presentCount++;
    return { drawCalls: scene.meshes.length, triangles, presented: true };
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

  error(): string | null {
    return this.lastError;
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
  private pipelines = new Map<string, any>();
  private layout: any;
  private depthTex: any;
  private frameTex: any;
  private buffers = new WeakMap<object, { vbo: any; ibo: any }>();
  private envTextures = new WeakMap<object, any>();
  private envSampler: any;
  private dummyEnv: any;
  private lastScene: SubmissionScene | null = null;
  private lastError: string | null = null;
  // Pauses render() while sample() copies/maps: Dawn on the
  // SwiftShader-Vulkan lane breaks every later mapAsync once
  // getCurrentTexture() is called, so a racing RAF render submit
  // aborts the map with "A valid external Instance reference no
  // longer exists".
  private sampling = false;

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
    // several seconds (the m2-ibl presented legs failed with
    // initError/init=adapter while the warmup's 3×500ms budget gave
    // up). Retry with capped backoff until a 60s deadline instead of
    // a fixed 3 attempts — a null adapter is cold start, not "no GPU".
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
      ],
    });
    const pipelineLayout = r.device.createPipelineLayout({
      bindGroupLayouts: [r.layout],
    });
    for (const topology of ["triangle-list", "line-list"]) {
      r.pipelines.set(
        topology,
        r.device.createRenderPipeline({
          layout: pipelineLayout,
          vertex: {
            module,
            entryPoint: "vs",
            buffers: [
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
            targets: [{ format: r.format }],
          },
          primitive: { topology },
          depthStencil: {
            format: "depth24plus",
            depthWriteEnabled: true,
            depthCompare: "less",
          },
        }),
      );
    }
    r.depthTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: "depth24plus",
      usage: 0x10, // RENDER_ATTACHMENT
    });
    r.frameTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: r.format,
      usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
    });
    return r;
  }

  private bufferFor(geo: SubmissionGeometry, dynamic = false) {
    let entry = this.buffers.get(geo);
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
    this.buffers.set(geo, entry);
    return entry;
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

  private draw(scene: SubmissionScene, target: any): any {
    const clear = scene.clearColor ?? [0.02, 0.04, 0.12, 1];
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          loadOp: "clear",
          clearValue: { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: this.depthTex.createView(),
        depthClearValue: 1.0,
        depthLoadOp: "clear",
        depthStoreOp: "discard",
      },
    });
    let triangles = 0;
    for (const mesh of scene.meshes) {
      const uniforms = packSubmissionUniforms(scene, mesh);
      const uniformBuffer = this.device.createBuffer({
        size: uniforms.byteLength,
        usage: 0x40 | 0x08, // UNIFORM | COPY_DST
      });
      this.device.queue.writeBuffer(uniformBuffer, 0, uniforms);
      const bindGroup = this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          {
            binding: 1,
            resource: this.envTexture(scene.envChain).createView({
              dimension: "cube",
            }),
          },
          { binding: 2, resource: this.envSampler },
        ],
      });
      const { vbo, ibo } = this.bufferFor(mesh.geometry, mesh.dynamic);
      pass.setPipeline(
        this.pipelines.get(mesh.lines ? "line-list" : "triangle-list"),
      );
      pass.setBindGroup(0, bindGroup);
      pass.setVertexBuffer(0, vbo);
      pass.setIndexBuffer(ibo, "uint32");
      pass.drawIndexed(mesh.geometry.indices.length, 1, 0);
      if (!mesh.lines) triangles += mesh.geometry.indices.length / 3;
    }
    pass.end();
    return { encoder, triangles };
  }

  render(scene: SubmissionScene): {
    drawCalls: number;
    triangles: number;
    presented: boolean;
  } {
    this.lastScene = scene;
    if (this.sampling) return { drawCalls: 0, triangles: 0, presented: false };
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
    const { encoder, triangles } = this.draw(
      scene,
      presentTarget ?? this.frameTex,
    );
    this.device.queue.submit([encoder.finish()]);
    if (presentTarget) this.presentCount++;
    return {
      drawCalls: scene.meshes.length,
      triangles,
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

  error(): string | null {
    return this.lastError;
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
  // Cold SwiftShader GPU process can return null on first probe
  // (the m4 webgpu-vulkan lane fell back to WebGL2 in CI); retry
  // like WebGPURenderer.create does before deciding fallback.
  let adapter = null;
  for (let attempt = 1; attempt <= 8 && nav?.gpu && !adapter; attempt++) {
    adapter = await nav.gpu.requestAdapter().catch(() => null);
    if (!adapter && attempt < 8) await new Promise((r) => setTimeout(r, 500));
  }
  if (!adapter) return new WebGL2Renderer(canvas);
  return WebGPURenderer.create(
    canvas,
    adapter,
    options.present ?? true,
    options.deferPresentUntilSample ?? false,
  );
}
