/**
 * glTF 2.0 reader (issue #40 / M1-2, extended by #259 Sponza prep).
 *
 * `importGltf` is the original single-primitive entry point, kept for
 * callers that want the first primitive of the selected scene.
 * `importGltfScene` is the full loader: every node in the selected
 * scene, every mesh, every primitive, with world matrices, bounds,
 * tangents, and material texture references parsed.
 *
 * Scope:
 * - `asset.version` must be "2.0".
 * - Scene selection honoured (`doc.scene`, default 0). Depth-first,
 *   pre-order traversal; node `matrix` (column-major) takes precedence
 *   over TRS, and world matrices are parent * local.
 * - Buffers: embedded `data:application/octet-stream;base64,...` URIs,
 *   or caller-supplied `ArrayBuffer`s by buffer index for `.bin` assets.
 * - POSITION / NORMAL: float32 VEC3 (5126) or normalized integer
 *   VEC3, tightly packed or interleaved via `byteStride`. NORMAL is
 *   optional — face normals are computed flat when absent.
 *   TEXCOORD_0 (float32 or normalized integer) is optional; further
 *   TEXCOORD_n sets are counted and loudly reported.
 * - TANGENT (VEC4) is read when present; otherwise derivative-based
 *   tangents are generated (per-vertex, Lengyel) and `tangentSource`
 *   says so.
 * - Indices: optional, uint8 (5121) / uint16 (5123) / uint32 (5125)
 *   SCALAR; sequential when absent.
 * - Material: `pbrMetallicRoughness` factors plus texture references
 *   (baseColor / metallicRoughness / normal / emissive / occlusion),
 *   `alphaCutoff`, `doubleSided`, and sampler wrap/filter references.
 *   Defaults follow the spec.
 * - Unsupported features (skinning, morph targets, sparse accessors,
 *   extensions, extra attribute sets) produce loud named warnings —
 *   never silent partial loads.
 *
 * Output is `GeometryData` (#39 primitives layout) plus a factor-space
 * material, so the result uploads through the M1-1 `RenderDevice` on
 * WebGPU and WebGL2 alike and feeds the M1-3 PBR pair once it lands
 * (see `decodeBaseColor` for the sRGB -> linear step).
 */

import { type AABB, aabbFromPoints, transformAABB } from "./bounds";
import type { Vec3 } from "./math";
import { mat4Identity, mat4Multiply, mat4Scale, mat4Translation } from "./math";
import type { GeometryData } from "./primitives";

/** A texture reference inside a material (index into `doc.textures`). */
export interface GltfTextureRef {
  /** Index into the document's `textures` array. */
  index: number;
  /** `texCoord` set the texture samples (spec default 0). */
  texCoord: number;
  /** Resolved sampler index, when the texture references one. */
  sampler?: number;
  /** Image source / bufferView index, when present. */
  image?: number;
}

/** A glTF sampler: wrap and filter modes. */
export interface GltfSampler {
  /** wrapS (spec default 10497 = REPEAT). */
  wrapS: number;
  /** wrapT (spec default 10497 = REPEAT). */
  wrapT: number;
  /** magFilter (spec default 9729 = LINEAR). */
  magFilter: number;
  /** minFilter (spec default 9987 = LINEAR_MIPMAP_LINEAR). */
  minFilter: number;
}

/** PBR material fields parsed from a glTF material. */
export interface GltfPBRMaterial {
  /** sRGB base colour factor, 4 channels [r, g, b, a] (spec default [1,1,1,1]). */
  baseColorFactor: [number, number, number, number];
  /** Metalness factor, 0..1 (spec default 1). */
  metallicFactor: number;
  /** Roughness factor, 0..1 (spec default 1). */
  roughnessFactor: number;
  /** `alphaMode` string, e.g. "OPAQUE" (spec default "OPAQUE"). */
  alphaMode: string;
  /** `alphaCutoff` threshold (spec default 0.5). */
  alphaCutoff: number;
  /** Whether both faces are drawn (spec default false). */
  doubleSided: boolean;
  /** Emissive colour factor, 3 channels (spec default [0,0,0]). */
  emissiveFactor: [number, number, number];
  /** Normal map strength scale (spec default 1). */
  normalScale: number;
  /** Occlusion map strength (spec default 1). */
  occlusionStrength: number;
  /** Texture references by slot; absent when the material has no map. */
  textures: {
    baseColor?: GltfTextureRef;
    metallicRoughness?: GltfTextureRef;
    normal?: GltfTextureRef;
    emissive?: GltfTextureRef;
    occlusion?: GltfTextureRef;
  };
  /** Material name, when present. */
  name?: string;
}

/** A glTF node's transform (position, rotation, scale). */
export interface GltfNodeTransform {
  /** Node `translation` (default [0,0,0]). */
  position: [number, number, number];
  /** Node `rotation` quaternion [x, y, z, w] (default identity). */
  rotation: [number, number, number, number];
  /** Node `scale` (default [1,1,1]). */
  scale: [number, number, number];
}

/** A mesh imported from glTF: geometry plus its PBR material. */
export interface ImportedGltfMesh {
  /** Geometry in the same layout `createBoxGeometry` returns. */
  geometry: GeometryData;
  /** The primitive's material (or spec defaults when none is referenced). */
  material: GltfPBRMaterial;
  /** Name of the mesh / node the primitive came from. */
  name: string;
  /** Transform of the node carrying the mesh, untouched (apply via `Node`). */
  transform: GltfNodeTransform;
}

/** One primitive of a mesh, with world placement and bounds (#259). */
export interface ImportedGltfPrimitive {
  /** Geometry in the same layout `createBoxGeometry` returns. */
  geometry: GeometryData;
  /** The primitive's material (or spec defaults when none is referenced). */
  material: GltfPBRMaterial;
  /** Per-vertex tangents, 4 floats per vertex [x, y, z, w]. */
  tangents: Float32Array;
  /** Where `tangents` came from: the TANGENT accessor, or generated. */
  tangentSource: "accessor" | "generated";
  /** Name of the mesh / node the primitive came from. */
  name: string;
  /** Node index in `doc.nodes` that carries the mesh. */
  nodeIndex: number;
  /** Mesh index in `doc.meshes`. */
  meshIndex: number;
  /** Primitive index within the mesh. */
  primitiveIndex: number;
  /** Local TRS of the carrying node (identity when a `matrix` was used). */
  transform: GltfNodeTransform;
  /** World matrix (column-major `Mat4`): parent world * local. */
  worldMatrix: Float32Array;
  /** Tight AABB of the primitive's positions in local space. */
  bounds: import("./bounds").AABB;
  /** Tight AABB of the primitive's positions in world space. */
  worldBounds: import("./bounds").AABB;
  /** Count of extra TEXCOORD_n sets (n > 0) parsed, loudly reported. */
  extraTexcoordSets: number;
}

/** Result of a full-scene import (#259). */
export interface GltfSceneImport {
  /** Every primitive of every mesh in the selected scene, scene order. */
  meshes: ImportedGltfPrimitive[];
  /** Scene index honoured (`doc.scene`, default 0). */
  sceneIndex: number;
  /** Document counts, for parse reports. */
  counts: {
    nodes: number;
    meshes: number;
    primitives: number;
    materials: number;
    textures: number;
    samplers: number;
    images: number;
  };
  /** Loud named warnings: skipped features, fallbacks, unsupported bits. */
  warnings: string[];
  /** Parsed samplers, indexed as in `doc.samplers`. */
  samplers: GltfSampler[];
  /** World-space union of every primitive's world bounds (absent if empty). */
  bounds?: import("./bounds").AABB;
}

/** Decode one sRGB channel to linear (IEC 61966-2-1, D65). */
export function srgbChannelToLinear(c: number): number {
  if (c <= 0.04045) return c / 12.92;
  return ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * sRGB baseColorFactor -> linear RGB `Vec3` for the M1-3 PBR pair.
 * Alpha is dropped: the CPU reference works in RGB, opacity stays in
 * `alphaMode` / the factor's alpha channel.
 */
export function decodeBaseColor(
  factor: readonly [number, number, number, number],
): Vec3 {
  return [
    srgbChannelToLinear(factor[0]),
    srgbChannelToLinear(factor[1]),
    srgbChannelToLinear(factor[2]),
  ];
}

/* ------------------------------------------------------------------ */
/* glTF JSON shape (only the fields this reader touches)               */
/* ------------------------------------------------------------------ */

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
  sparse?: { count: number; values?: { bufferView?: number } };
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface GltfBuffer {
  uri?: string;
  byteLength: number;
}

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  targets?: Record<string, number>;
  /** Primitive mode (spec default 4 = TRIANGLES). */
  mode?: number;
}

interface GltfMesh {
  name?: string;
  primitives: GltfPrimitive[];
}

interface GltfNode {
  name?: string;
  mesh?: number;
  children?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  matrix?: number[];
  skin?: number;
}

interface GltfMaterial {
  name?: string;
  doubleSided?: boolean;
  alphaMode?: string;
  alphaCutoff?: number;
  emissiveFactor?: number[];
  pbrMetallicRoughness?: {
    baseColorFactor?: number[];
    metallicFactor?: number;
    roughnessFactor?: number;
    baseColorTexture?: { index: number; texCoord?: number };
    metallicRoughnessTexture?: { index: number; texCoord?: number };
  };
  normalTexture?: { index: number; texCoord?: number; scale?: number };
  emissiveTexture?: { index: number; texCoord?: number };
  occlusionTexture?: { index: number; texCoord?: number; strength?: number };
}

interface GltfTexture {
  sampler?: number;
  source?: number;
}

interface GltfSamplerDef {
  magFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
}

interface GltfDocument {
  asset: { version?: string };
  scenes?: { nodes?: number[] }[];
  scene?: number;
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  materials?: GltfMaterial[];
  textures?: GltfTexture[];
  samplers?: GltfSamplerDef[];
  images?: { uri?: string; mimeType?: string; bufferView?: number }[];
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  accessors?: GltfAccessor[];
  extensionsUsed?: string[];
}

function fail(message: string): never {
  throw new Error(`gltf: ${message}`);
}

function asVec3(
  values: number[] | undefined,
  fallback: [number, number, number],
): [number, number, number] {
  if (!values || values.length < 3) return [...fallback];
  return [
    values[0] ?? fallback[0],
    values[1] ?? fallback[1],
    values[2] ?? fallback[2],
  ];
}

function asQuat(
  values: number[] | undefined,
): [number, number, number, number] {
  if (!values || values.length < 4) return [0, 0, 0, 1];
  return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 1];
}

/** Parse and validate the JSON header; returns the raw document. */
export function parseGltfJson(text: string): GltfDocument {
  let doc: GltfDocument;
  try {
    doc = JSON.parse(text) as GltfDocument;
  } catch (err) {
    fail(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (doc.asset?.version !== "2.0") {
    fail(
      `unsupported glTF version ${doc.asset?.version ?? "(missing)"} (need "2.0")`,
    );
  }
  return doc;
}

function decodeBase64Uri(uri: string): ArrayBuffer {
  const match = /^data:[^,]*;base64,(.*)$/.exec(uri);
  if (!match) fail(`buffer uri is not a base64 data URI: ${uri}`);
  const group = match[1];
  if (group === undefined) fail(`buffer uri is not a base64 data URI: ${uri}`);
  const binary = globalThis.atob(group);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function resolveBuffers(
  doc: GltfDocument,
  externalBuffers: Record<number, ArrayBuffer>,
): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (let i = 0; i < (doc.buffers?.length ?? 0); i++) {
    const buf = doc.buffers![i]!;
    if (buf.uri?.startsWith("data:")) {
      out.push(decodeBase64Uri(buf.uri));
    } else if (externalBuffers[i] !== undefined) {
      out.push(externalBuffers[i]!);
    } else if (buf.uri !== undefined) {
      fail(
        `buffer ${i} uri ${buf.uri} is not a data URI and no ArrayBuffer was supplied`,
      );
    } else {
      fail(`buffer ${i} has no uri and no supplied ArrayBuffer`);
    }
  }
  return out;
}

function accessorView(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): {
  view: ArrayBuffer;
  start: number;
  stride: number;
  accessor: GltfAccessor;
} {
  const accessor = doc.accessors?.[accessorIndex];
  if (!accessor) fail(`accessor ${accessorIndex} not found`);
  if (accessor.bufferView === undefined) {
    fail(`accessor ${accessorIndex} has no bufferView (sparse not supported)`);
  }
  const bufferView = doc.bufferViews?.[accessor.bufferView];
  if (!bufferView) fail(`bufferView ${accessor.bufferView} not found`);
  const buffer = buffers[bufferView.buffer];
  if (!buffer) fail(`buffer ${bufferView.buffer} not resolved`);
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  return { view: buffer, start, stride: bufferView.byteStride ?? 0, accessor };
}

/** Component byte sizes by glTF componentType. */
const COMPONENT_SIZES: Record<number, number> = {
  5120: 1, // signed byte
  5121: 1, // unsigned byte
  5122: 2, // signed short
  5123: 2, // unsigned short
  5125: 4, // unsigned int
  5126: 4, // float
};

const COMPONENT_MAX: Record<number, number> = {
  5120: 127,
  5121: 255,
  5122: 32767,
  5123: 65535,
  5125: 4294967295,
};

/**
 * Read any VEC2/VEC3/VEC4 accessor (float32, or normalized integer)
 * honouring byteStride / byteOffset. Returns `count * components`
 * floats; normalized integers are scaled to [0, 1].
 */
function readAccessorVec(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): { data: Float32Array; count: number; components: number } {
  const { view, start, stride, accessor } = accessorView(
    doc,
    buffers,
    accessorIndex,
  );
  if (accessor.sparse) {
    fail(`accessor ${accessorIndex} is sparse (unsupported)`);
  }
  const components =
    accessor.type === "VEC2"
      ? 2
      : accessor.type === "VEC3"
        ? 3
        : accessor.type === "VEC4"
          ? 4
          : fail(
              `accessor ${accessorIndex}: unsupported type ${accessor.type}`,
            );
  const size = COMPONENT_SIZES[accessor.componentType];
  if (!size) {
    fail(
      `accessor ${accessorIndex}: unsupported componentType ${accessor.componentType}`,
    );
  }
  const step = stride > 0 ? stride : size * components;
  const viewBytes = new DataView(view);
  const out = new Float32Array(accessor.count * components);
  for (let i = 0; i < accessor.count; i++) {
    const base = start + i * step;
    if (base + size * components > view.byteLength) {
      fail(`accessor ${accessorIndex}: out of bounds at vertex ${i}`);
    }
    for (let c = 0; c < components; c++) {
      const offset = base + c * size;
      let value: number;
      switch (accessor.componentType) {
        case 5126:
          value = viewBytes.getFloat32(offset, true);
          break;
        case 5121:
          value = viewBytes.getUint8(offset);
          break;
        case 5123:
          value = viewBytes.getUint16(offset, true);
          break;
        case 5125:
          value = viewBytes.getUint32(offset, true);
          break;
        case 5120:
          value = viewBytes.getInt8(offset);
          break;
        case 5122:
          value = viewBytes.getInt16(offset, true);
          break;
        default:
          fail(`accessor ${accessorIndex}: bad componentType`);
      }
      if (accessor.normalized && accessor.componentType !== 5126) {
        value /= COMPONENT_MAX[accessor.componentType]!;
      }
      out[i * components + c] = value;
    }
  }
  return { data: out, count: accessor.count, components };
}

/**
 * Derivative-based per-vertex tangents (Lengyel), w = sign of the
 * determinant. Falls back to a normal-perpendicular when no
 * TEXCOORD_0 exists. `tangents` are [x, y, z, w] per vertex.
 */
function computeGeneratedTangents(
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array | null,
  indices: Uint32Array,
): Float32Array {
  const vertexCount = positions.length / 3;
  const tangents = new Float32Array(vertexCount * 4);
  const tangentAcc = new Float32Array(vertexCount * 3);
  const bitangentAcc = new Float32Array(vertexCount * 3);
  if (uvs) {
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const a = indices[t]!,
        b = indices[t + 1]!,
        c = indices[t + 2]!;
      const ax = positions[a * 3]!,
        ay = positions[a * 3 + 1]!,
        az = positions[a * 3 + 2]!;
      const bx = positions[b * 3]!,
        by = positions[b * 3 + 1]!,
        bz = positions[b * 3 + 2]!;
      const cx = positions[c * 3]!,
        cy = positions[c * 3 + 1]!,
        cz = positions[c * 3 + 2]!;
      const u1 = uvs[a * 2]!,
        v1 = uvs[a * 2 + 1]!;
      const u2 = uvs[b * 2]!,
        v2 = uvs[b * 2 + 1]!;
      const u3 = uvs[c * 2]!,
        v3 = uvs[c * 2 + 1]!;
      const det = (u1 - u3) * (v2 - v3) - (u2 - u3) * (v1 - v3);
      if (det === 0) continue;
      const f = 1 / det;
      // Solve [du1 dv1; du2 dv2] * [s; t] = [a-c; b-c] for the UV basis:
      // s = ((v2-v3)*(a-c) - (v1-v3)*(b-c)) / det
      // t = ((u1-u3)*(b-c) - (u2-u3)*(a-c)) / det
      const sVec: [number, number, number] = [
        f * ((v2 - v3) * (ax - cx) - (v1 - v3) * (bx - cx)),
        f * ((v2 - v3) * (ay - cy) - (v1 - v3) * (by - cy)),
        f * ((v2 - v3) * (az - cz) - (v1 - v3) * (bz - cz)),
      ];
      const tVec: [number, number, number] = [
        f * ((u1 - u3) * (bx - cx) - (u2 - u3) * (ax - cx)),
        f * ((u1 - u3) * (by - cy) - (u2 - u3) * (ay - cy)),
        f * ((u1 - u3) * (bz - cz) - (u2 - u3) * (az - cz)),
      ];
      for (const idx of [a, b, c]) {
        tangentAcc[idx * 3] = (tangentAcc[idx * 3] ?? 0) + sVec[0]!;
        tangentAcc[idx * 3 + 1] = (tangentAcc[idx * 3 + 1] ?? 0) + sVec[1]!;
        tangentAcc[idx * 3 + 2] = (tangentAcc[idx * 3 + 2] ?? 0) + sVec[2]!;
        bitangentAcc[idx * 3] = (bitangentAcc[idx * 3] ?? 0) + tVec[0]!;
        bitangentAcc[idx * 3 + 1] = (bitangentAcc[idx * 3 + 1] ?? 0) + tVec[1]!;
        bitangentAcc[idx * 3 + 2] = (bitangentAcc[idx * 3 + 2] ?? 0) + tVec[2]!;
      }
    }
  }
  for (let v = 0; v < vertexCount; v++) {
    const nx = normals[v * 3]!,
      ny = normals[v * 3 + 1]!,
      nz = normals[v * 3 + 2]!;
    let tx = tangentAcc[v * 3]!,
      ty = tangentAcc[v * 3 + 1]!,
      tz = tangentAcc[v * 3 + 2]!;
    let w = 1;
    if (uvs) {
      const bx = bitangentAcc[v * 3]!,
        by = bitangentAcc[v * 3 + 1]!,
        bz = bitangentAcc[v * 3 + 2]!;
      // w = sign(dot(cross(normal, tangent), bitangent))
      const cx = ny * tz - nz * ty;
      const cy = nz * tx - nx * tz;
      const cz = nx * ty - ny * tx;
      w = cx * bx + cy * by + cz * bz >= 0 ? 1 : -1;
      // Gram-Schmidt: tangent = tangent - normal * dot(normal, tangent)
      const d = nx * tx + ny * ty + nz * tz;
      tx -= nx * d;
      ty -= ny * d;
      tz -= nz * d;
    }
    const len = Math.hypot(tx, ty, tz);
    if (len > 0) {
      tangents[v * 4] = tx / len;
      tangents[v * 4 + 1] = ty / len;
      tangents[v * 4 + 2] = tz / len;
      tangents[v * 4 + 3] = w;
    } else {
      // Normal-perpendicular fallback.
      const up: [number, number, number] =
        Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      const px = up[1] * nz - up[2] * ny;
      const py = up[2] * nx - up[0] * nz;
      const pz = up[0] * ny - up[1] * nx;
      const pl = Math.hypot(px, py, pz) || 1;
      tangents[v * 4] = px / pl;
      tangents[v * 4 + 1] = py / pl;
      tangents[v * 4 + 2] = pz / pl;
      tangents[v * 4 + 3] = 1;
    }
  }
  return tangents;
}

/** Build a column-major Mat4 from a glTF TRS node (quat rotation). */
function mat4FromQuatTRS(
  position: [number, number, number],
  rotation: [number, number, number, number],
  scale: [number, number, number],
): Float32Array {
  const [x, y, z, w] = rotation;
  const xx = x * x,
    yy = y * y,
    zz = z * z;
  const xy = x * y,
    xz = x * z,
    yz = y * z;
  const xw = x * w,
    yw = y * w,
    zw = z * w;
  // Rotation matrix (row-major values), then scale columns.
  const r00 = 1 - 2 * (yy + zz),
    r01 = 2 * (xy - zw),
    r02 = 2 * (xz + yw);
  const r10 = 2 * (xy + zw),
    r11 = 1 - 2 * (xx + zz),
    r12 = 2 * (yz - xw);
  const r20 = 2 * (xz - yw),
    r21 = 2 * (yz + xw),
    r22 = 1 - 2 * (xx + yy);
  const m = mat4Identity();
  // Column-major: column j scaled by scale[j].
  m[0] = r00 * scale[0];
  m[1] = r10 * scale[0];
  m[2] = r20 * scale[0];
  m[4] = r01 * scale[1];
  m[5] = r11 * scale[1];
  m[6] = r21 * scale[1];
  m[8] = r02 * scale[2];
  m[9] = r12 * scale[2];
  m[10] = r22 * scale[2];
  m[12] = position[0];
  m[13] = position[1];
  m[14] = position[2];
  return m;
}

/** Local matrix for a node; `matrix` wins over TRS (with a warning). */
function localMatrix(
  node: GltfNode,
  nodeIndex: number,
  warnings: string[],
): { matrix: Float32Array; transform: GltfNodeTransform } {
  const transform: GltfNodeTransform = {
    position: asVec3(node.translation, [0, 0, 0]),
    rotation: asQuat(node.rotation),
    scale: asVec3(node.scale, [1, 1, 1]),
  };
  if (node.matrix) {
    if (node.matrix.length !== 16) {
      fail(`node ${nodeIndex} matrix must have 16 elements`);
    }
    if (
      node.translation !== undefined ||
      node.rotation !== undefined ||
      node.scale !== undefined
    ) {
      warnings.push(
        `node ${nodeIndex} has both matrix and TRS — matrix wins, TRS ignored`,
      );
    }
    return {
      matrix: Float32Array.from(node.matrix),
      transform: {
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
      },
    };
  }
  return {
    matrix: mat4FromQuatTRS(
      transform.position,
      transform.rotation,
      transform.scale,
    ),
    transform,
  };
}

function readIndices(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): Uint32Array {
  const { view, start, accessor } = accessorView(doc, buffers, accessorIndex);
  if (accessor.type !== "SCALAR") {
    fail(
      `indices accessor ${accessorIndex}: expected SCALAR, got ${accessor.type}`,
    );
  }
  const out = new Uint32Array(accessor.count);
  if (accessor.componentType === 5121) {
    const src = new Uint8Array(view);
    for (let i = 0; i < accessor.count; i++) {
      const byteOffset = start + i;
      if (byteOffset + 1 > view.byteLength) {
        fail(`indices accessor ${accessorIndex}: out of bounds at index ${i}`);
      }
      out[i] = src[byteOffset]!;
    }
  } else if (accessor.componentType === 5123) {
    const src = new Uint16Array(view);
    for (let i = 0; i < accessor.count; i++) {
      const byteOffset = start + i * 2;
      if (byteOffset + 2 > view.byteLength) {
        fail(`indices accessor ${accessorIndex}: out of bounds at index ${i}`);
      }
      out[i] = src[byteOffset / 2]!;
    }
  } else if (accessor.componentType === 5125) {
    const src = new Uint32Array(view);
    for (let i = 0; i < accessor.count; i++) {
      const byteOffset = start + i * 4;
      if (byteOffset + 4 > view.byteLength) {
        fail(`indices accessor ${accessorIndex}: out of bounds at index ${i}`);
      }
      out[i] = src[byteOffset / 4]!;
    }
  } else {
    fail(
      `indices accessor ${accessorIndex}: unsupported componentType ${accessor.componentType} (need 5123 or 5125)`,
    );
  }
  return out;
}

function computeFlatNormals(
  positions: Float32Array,
  indices: Uint32Array,
): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t]! * 3;
    const b = indices[t + 1]! * 3;
    const c = indices[t + 2]! * 3;
    const ab: [number, number, number] = [
      positions[b]! - positions[a]!,
      positions[b + 1]! - positions[a + 1]!,
      positions[b + 2]! - positions[a + 2]!,
    ];
    const ac: [number, number, number] = [
      positions[c]! - positions[a]!,
      positions[c + 1]! - positions[a + 1]!,
      positions[c + 2]! - positions[a + 2]!,
    ];
    const n: [number, number, number] = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const len = Math.hypot(n[0], n[1], n[2]);
    const unit: [number, number, number] =
      len > 0 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 0, 0];
    for (const idx of [a, b, c]) {
      normals[idx] = unit[0];
      normals[idx + 1] = unit[1];
      normals[idx + 2] = unit[2];
    }
  }
  return normals;
}

function textureRef(
  doc: GltfDocument,
  index: number,
  texCoord: number | undefined,
): GltfTextureRef {
  const tex = doc.textures?.[index];
  if (!tex) fail(`texture ${index} not found`);
  return {
    index,
    texCoord: texCoord ?? 0,
    ...(tex.sampler !== undefined ? { sampler: tex.sampler } : {}),
    ...(tex.source !== undefined ? { image: tex.source } : {}),
  };
}

function materialFromDoc(
  doc: GltfDocument,
  index: number | undefined,
): GltfPBRMaterial {
  const def: GltfPBRMaterial = {
    baseColorFactor: [1, 1, 1, 1],
    metallicFactor: 1,
    roughnessFactor: 1,
    alphaMode: "OPAQUE",
    alphaCutoff: 0.5,
    doubleSided: false,
    emissiveFactor: [0, 0, 0],
    normalScale: 1,
    occlusionStrength: 1,
    textures: {},
  };
  if (index === undefined) return def;
  const mat = doc.materials?.[index];
  if (!mat) fail(`material ${index} not found`);
  const pbr = mat.pbrMetallicRoughness;
  const factor = pbr?.baseColorFactor;
  const emissive = mat.emissiveFactor;
  return {
    baseColorFactor:
      factor && factor.length >= 4
        ? [factor[0]!, factor[1]!, factor[2]!, factor[3]!]
        : def.baseColorFactor,
    metallicFactor: pbr?.metallicFactor ?? 1,
    roughnessFactor: pbr?.roughnessFactor ?? 1,
    alphaMode: mat.alphaMode ?? "OPAQUE",
    alphaCutoff: mat.alphaCutoff ?? 0.5,
    doubleSided: mat.doubleSided ?? false,
    emissiveFactor:
      emissive && emissive.length >= 3
        ? [emissive[0]!, emissive[1]!, emissive[2]!]
        : def.emissiveFactor,
    normalScale: mat.normalTexture?.scale ?? 1,
    occlusionStrength: mat.occlusionTexture?.strength ?? 1,
    textures: {
      ...(pbr?.baseColorTexture
        ? {
            baseColor: textureRef(
              doc,
              pbr.baseColorTexture.index,
              pbr.baseColorTexture.texCoord,
            ),
          }
        : {}),
      ...(pbr?.metallicRoughnessTexture
        ? {
            metallicRoughness: textureRef(
              doc,
              pbr.metallicRoughnessTexture.index,
              pbr.metallicRoughnessTexture.texCoord,
            ),
          }
        : {}),
      ...(mat.normalTexture
        ? {
            normal: textureRef(
              doc,
              mat.normalTexture.index,
              mat.normalTexture.texCoord,
            ),
          }
        : {}),
      ...(mat.emissiveTexture
        ? {
            emissive: textureRef(
              doc,
              mat.emissiveTexture.index,
              mat.emissiveTexture.texCoord,
            ),
          }
        : {}),
      ...(mat.occlusionTexture
        ? {
            occlusion: textureRef(
              doc,
              mat.occlusionTexture.index,
              mat.occlusionTexture.texCoord,
            ),
          }
        : {}),
    },
    ...(mat.name !== undefined ? { name: mat.name } : {}),
  };
}

function parseSamplers(doc: GltfDocument): GltfSampler[] {
  return (doc.samplers ?? []).map((s) => ({
    wrapS: s.wrapS ?? 10497,
    wrapT: s.wrapT ?? 10497,
    magFilter: s.magFilter ?? 9729,
    minFilter: s.minFilter ?? 9987,
  }));
}

function boundsFromPositions(positions: Float32Array): AABB {
  const points: [number, number, number][] = [];
  for (let i = 0; i < positions.length; i += 3) {
    points.push([positions[i]!, positions[i + 1]!, positions[i + 2]!]);
  }
  return aabbFromPoints(points);
}

function buildPrimitive(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  meshIndex: number,
  primitiveIndex: number,
  primitive: GltfPrimitive,
  nodeIndex: number,
  node: GltfNode,
  transform: GltfNodeTransform,
  worldMatrix: Float32Array,
  warnings: string[],
): ImportedGltfPrimitive {
  const mesh = doc.meshes?.[meshIndex];
  if (!mesh) fail(`mesh ${meshIndex} not found`);
  if (primitive.mode !== undefined && primitive.mode !== 4) {
    fail(
      `mesh ${meshIndex} primitive ${primitiveIndex}: mode ${primitive.mode} is not TRIANGLES (4) — only triangles are imported`,
    );
  }
  const positionAccessor = primitive.attributes.POSITION;
  if (positionAccessor === undefined)
    fail(
      `mesh ${meshIndex} primitive ${primitiveIndex} has no POSITION attribute`,
    );
  let positions: Float32Array;
  positions = readAccessorVec(doc, buffers, positionAccessor).data;
  const vertexCount = positions.length / 3;

  let indices: Uint32Array;
  if (primitive.indices !== undefined) {
    indices = readIndices(doc, buffers, primitive.indices);
    if (indices.length % 3 !== 0) {
      fail(
        `indexed primitive has ${indices.length} indices (not a multiple of 3)`,
      );
    }
  } else {
    indices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = i;
    if (vertexCount % 3 !== 0) {
      fail(
        `non-indexed primitive has ${vertexCount} vertices (not a multiple of 3)`,
      );
    }
  }

  let normals: Float32Array;
  const normalAccessor = primitive.attributes.NORMAL;
  if (normalAccessor !== undefined) {
    normals = readAccessorVec(doc, buffers, normalAccessor).data;
    if (normals.length !== positions.length) {
      fail("NORMAL count does not match POSITION count");
    }
  } else {
    normals = computeFlatNormals(positions, indices);
    warnings.push(
      `mesh ${meshIndex} primitive ${primitiveIndex}: no NORMAL accessor — flat face normals computed`,
    );
  }

  let uvs: Float32Array | null = null;
  const uvAccessor = primitive.attributes.TEXCOORD_0;
  if (uvAccessor !== undefined) {
    uvs = readAccessorVec(doc, buffers, uvAccessor).data;
    if (uvs.length !== vertexCount * 2) {
      fail("TEXCOORD_0 count does not match POSITION count");
    }
  }

  let extraTexcoordSets = 0;
  for (const key of Object.keys(primitive.attributes)) {
    const m = /^TEXCOORD_(\d+)$/.exec(key);
    if (m && Number(m[1]) > 0) {
      extraTexcoordSets++;
      warnings.push(
        `mesh ${meshIndex} primitive ${primitiveIndex}: ${key} parsed (count only) — only TEXCOORD_0 is used`,
      );
    }
  }
  for (const key of Object.keys(primitive.attributes)) {
    if (
      key !== "POSITION" &&
      key !== "NORMAL" &&
      key !== "TANGENT" &&
      !key.startsWith("TEXCOORD_")
    ) {
      warnings.push(
        `mesh ${meshIndex} primitive ${primitiveIndex}: unsupported attribute ${key} skipped`,
      );
    }
  }
  if (primitive.targets) {
    warnings.push(
      `mesh ${meshIndex} primitive ${primitiveIndex}: ${Object.keys(primitive.targets).length} morph target(s) skipped (morphs unsupported)`,
    );
  }

  let tangents: Float32Array;
  let tangentSource: "accessor" | "generated";
  const tangentAccessor = primitive.attributes.TANGENT;
  if (tangentAccessor !== undefined) {
    const read = readAccessorVec(doc, buffers, tangentAccessor);
    if (read.components !== 4) {
      fail(`TANGENT accessor must be VEC4, got ${read.components}`);
    }
    tangents = read.data;
    tangentSource = "accessor";
  } else {
    tangents = computeGeneratedTangents(positions, normals, uvs, indices);
    tangentSource = "generated";
  }

  const bounds = boundsFromPositions(positions);
  return {
    geometry: {
      positions,
      normals,
      uvs: uvs ?? new Float32Array(vertexCount * 2),
      indices,
      vertexCount,
      triangleCount: indices.length / 3,
    },
    material: materialFromDoc(doc, primitive.material),
    tangents,
    tangentSource,
    name: mesh.name ?? node.name ?? `mesh_${meshIndex}`,
    nodeIndex,
    meshIndex,
    primitiveIndex,
    transform,
    worldMatrix,
    bounds,
    worldBounds: transformAABB(bounds, worldMatrix),
    extraTexcoordSets,
  };
}

/**
 * Import every mesh / primitive of the selected scene (#259).
 * `externalBuffers` supplies non-URI buffers by index; embedded
 * base64 buffers need none. Scene selection honoured via `doc.scene`.
 */
export function importGltfScene(
  jsonText: string,
  externalBuffers: Record<number, ArrayBuffer> = {},
): GltfSceneImport {
  const doc = parseGltfJson(jsonText);
  const buffers = resolveBuffers(doc, externalBuffers);
  const warnings: string[] = [];
  for (const ext of doc.extensionsUsed ?? []) {
    warnings.push(
      `extension "${ext}" used but not implemented (reported, not applied)`,
    );
  }
  const sceneIndex = doc.scene ?? 0;
  const scene = doc.scenes?.[sceneIndex];
  const rootIds: number[] = scene?.nodes ?? [];
  if (rootIds.length === 0 && doc.nodes) {
    doc.nodes.forEach((node, i) => {
      if (node.mesh !== undefined) rootIds.push(i);
    });
    if (rootIds.length > 0) {
      warnings.push(
        `scene ${sceneIndex} has no nodes — falling back to all mesh-bearing nodes`,
      );
    }
  }
  const meshes: ImportedGltfPrimitive[] = [];
  const visited = new Set<number>();
  const visit = (nodeIndex: number, parentWorld: Float32Array): void => {
    if (visited.has(nodeIndex)) {
      warnings.push(
        `node ${nodeIndex} visited twice — cycle or shared child, skipped`,
      );
      return;
    }
    visited.add(nodeIndex);
    const node = doc.nodes?.[nodeIndex];
    if (!node) {
      warnings.push(`node ${nodeIndex} not found — skipped`);
      return;
    }
    const { matrix, transform } = localMatrix(node, nodeIndex, warnings);
    const worldMatrix = mat4Multiply(parentWorld, matrix);
    if (node.skin !== undefined) {
      warnings.push(
        `node ${nodeIndex} references skin ${node.skin} — skinning unsupported, joints ignored`,
      );
    }
    if (node.mesh !== undefined) {
      const mesh = doc.meshes?.[node.mesh];
      if (!mesh) fail(`mesh ${node.mesh} not found`);
      if (mesh.primitives.length === 0) {
        warnings.push(`mesh ${node.mesh} has no primitives — skipped`);
      }
      mesh.primitives.forEach((primitive, primitiveIndex) => {
        meshes.push(
          buildPrimitive(
            doc,
            buffers,
            node.mesh!,
            primitiveIndex,
            primitive,
            nodeIndex,
            node,
            transform,
            worldMatrix,
            warnings,
          ),
        );
      });
    }
    for (const child of node.children ?? []) {
      visit(child, worldMatrix);
    }
  };
  for (const root of rootIds) visit(root, mat4Identity());

  let sceneBounds: AABB | undefined;
  if (meshes.length > 0) {
    const points: [number, number, number][] = [];
    for (const m of meshes) {
      for (const x of [m.worldBounds.min[0], m.worldBounds.max[0]]) {
        for (const y of [m.worldBounds.min[1], m.worldBounds.max[1]]) {
          for (const z of [m.worldBounds.min[2], m.worldBounds.max[2]]) {
            points.push([x, y, z]);
          }
        }
      }
    }
    sceneBounds = aabbFromPoints(points);
  }
  return {
    meshes,
    sceneIndex,
    counts: {
      nodes: doc.nodes?.length ?? 0,
      meshes: doc.meshes?.length ?? 0,
      primitives: (doc.meshes ?? []).reduce(
        (n, m) => n + m.primitives.length,
        0,
      ),
      materials: doc.materials?.length ?? 0,
      textures: doc.textures?.length ?? 0,
      samplers: doc.samplers?.length ?? 0,
      images: doc.images?.length ?? 0,
    },
    warnings,
    samplers: parseSamplers(doc),
    ...(sceneBounds ? { bounds: sceneBounds } : {}),
  };
}

/**
 * Import the first mesh / first primitive of a glTF 2.0 document
 * (original #40 entry point; full scene via `importGltfScene`).
 * `externalBuffers` supplies non-URI buffers by index (e.g. a `.bin`
 * file read with `fs` / `fetch`); embedded base64 buffers need none.
 */
export function importGltf(
  jsonText: string,
  externalBuffers: Record<number, ArrayBuffer> = {},
): ImportedGltfMesh {
  const scene = importGltfScene(jsonText, externalBuffers);
  const first = scene.meshes[0];
  if (!first) fail("no node with a mesh found in the scene");
  return {
    geometry: first.geometry,
    material: first.material,
    name: first.name,
    transform: first.transform,
  };
}
