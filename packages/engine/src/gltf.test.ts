import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fixture from "../fixtures/pbr-quad.gltf?raw";
import suzanneFixture from "../fixtures/suzanne.gltf?raw";
import {
  decodeBaseColor,
  importGltf,
  importGltfScene,
  parseGltfJson,
  srgbChannelToLinear,
} from "./gltf";

describe("importGltf fixture (packages/engine/fixtures/pbr-quad.gltf)", () => {
  const imported = importGltf(fixture as string);

  it("parses the committed fixture as glTF 2.0", () => {
    expect(parseGltfJson(fixture as string).asset.version).toBe("2.0");
  });

  it("decodes the embedded base64 buffer into 4 vertices / 2 triangles", () => {
    expect(imported.geometry.vertexCount).toBe(4);
    expect(imported.geometry.triangleCount).toBe(2);
    expect(imported.geometry.positions.length).toBe(12);
    expect(imported.geometry.indices).toEqual(
      new Uint32Array([0, 1, 2, 0, 2, 3]),
    );
    expect(imported.geometry.positions[0]).toBe(-1);
    expect(imported.geometry.positions[3]).toBe(1);
  });

  it("returns face normals from the NORMAL accessor", () => {
    for (let v = 0; v < 4; v++) {
      expect(imported.geometry.normals[v * 3 + 2]).toBe(1);
    }
  });

  it("reads the PBR material factors (baseColor, metalness, roughness)", () => {
    expect(imported.material.baseColorFactor).toEqual([0.8, 0.2, 0.2, 1]);
    expect(imported.material.metallicFactor).toBe(0.9);
    expect(imported.material.roughnessFactor).toBe(0.3);
    expect(imported.material.alphaMode).toBe("OPAQUE");
    expect(imported.material.doubleSided).toBe(false);
  });

  it("reports mesh name and identity node transform", () => {
    expect(imported.name).toBe("pbr-quad");
    expect(imported.transform.position).toEqual([0, 0, 0]);
    expect(imported.transform.rotation).toEqual([0, 0, 0, 1]);
    expect(imported.transform.scale).toEqual([1, 1, 1]);
  });
});

describe("importGltf Suzanne fixture (#46 demo monkey)", () => {
  const bin = readFileSync(new URL("../fixtures/Suzanne.bin", import.meta.url));
  const imported = importGltf(suzanneFixture as string, { 0: bin.buffer });

  it("loads the Blender monkey from an external .bin buffer", () => {
    expect(imported.name).toBe("Suzanne");
    expect(imported.geometry.vertexCount).toBe(11808);
    expect(imported.geometry.triangleCount).toBe(3936);
    expect(imported.geometry.indices.length).toBe(11808);
    expect(imported.geometry.positions.length).toBe(11808 * 3);
    expect(imported.geometry.normals.length).toBe(11808 * 3);
  });

  it("falls back to spec-default factors (texture-only material)", () => {
    expect(imported.material.baseColorFactor).toEqual([1, 1, 1, 1]);
    expect(imported.material.metallicFactor).toBe(1);
    expect(imported.material.roughnessFactor).toBe(1);
  });
});

describe("importGltf error handling", () => {
  it("rejects non-2.0 assets and invalid JSON", () => {
    expect(() => parseGltfJson('{"asset":{"version":"1.0"}}')).toThrow(/2\.0/);
    expect(() => parseGltfJson("not json")).toThrow(/invalid JSON/);
  });

  it("rejects a document with no mesh-bearing node", () => {
    const doc = JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{}],
    });
    expect(() => importGltf(doc)).toThrow(/no node with a mesh/);
  });
});

/** Build a minimal inline glTF with a caller-supplied binary buffer. */
function inlineDoc(opts: {
  positions: number[];
  normals?: number[];
  indices?: number[];
  indexType?: 5123 | 5125;
  material?: Record<string, unknown>;
}): { text: string; buffer: ArrayBuffer } {
  const parts: ArrayBuffer[] = [];
  const posBytes = new Uint8Array(
    Float32Array.from(opts.positions).buffer as ArrayBuffer,
  );
  parts.push(posBytes.buffer);
  let offset = posBytes.byteLength;
  const views: Record<string, number> = {};
  const accessors: Record<string, unknown>[] = [];
  views.POSITION = accessors.length;
  accessors.push({
    bufferView: 0,
    byteOffset: 0,
    componentType: 5126,
    count: opts.positions.length / 3,
    type: "VEC3",
  });
  const normalOffset = offset;
  if (opts.normals) {
    const n = new Uint8Array(
      Float32Array.from(opts.normals).buffer as ArrayBuffer,
    );
    parts.push(n.buffer);
    offset += n.byteLength;
    views.NORMAL = accessors.length;
    accessors.push({
      bufferView: 1,
      byteOffset: 0,
      componentType: 5126,
      count: opts.normals.length / 3,
      type: "VEC3",
    });
  }
  let indexView: number | undefined;
  if (opts.indices) {
    const type = opts.indexType ?? 5123;
    const arr =
      type === 5123
        ? new Uint16Array(opts.indices)
        : new Uint32Array(opts.indices);
    parts.push(arr.buffer);
    indexView = 2 + (opts.normals ? 0 : -1) + 1;
    // bufferView index: 0=positions, 1=normals (if any), last=indices
    const bufferViewIndex = opts.normals ? 2 : 1;
    accessors.push({
      bufferView: bufferViewIndex,
      byteOffset: 0,
      componentType: type,
      count: opts.indices.length,
      type: "SCALAR",
    });
    void indexView;
    void normalOffset;
  }
  const bufferViews: Record<string, unknown>[] = [
    { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength },
  ];
  if (opts.normals) {
    const nLen = opts.normals.length * 4;
    bufferViews.push({
      buffer: 0,
      byteOffset: posBytes.byteLength,
      byteLength: nLen,
    });
  }
  if (opts.indices) {
    const idxLen =
      opts.indices.length * ((opts.indexType ?? 5123) === 5123 ? 2 : 4);
    const idxOffset =
      posBytes.byteLength + (opts.normals ? opts.normals.length * 4 : 0);
    bufferViews.push({ buffer: 0, byteOffset: idxOffset, byteLength: idxLen });
  }
  const blob = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let cursor = 0;
  for (const p of parts) {
    blob.set(new Uint8Array(p), cursor);
    cursor += p.byteLength;
  }
  const primitive: Record<string, unknown> = { attributes: views };
  if (opts.indices) primitive.indices = accessors.length - 1;
  if (opts.material) primitive.material = 0;
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [primitive] }],
    buffers: [{ byteLength: blob.byteLength }],
    bufferViews,
    accessors,
  };
  if (opts.material) doc.materials = [opts.material];
  return { text: JSON.stringify(doc), buffer: blob.buffer };
}

describe("importGltf with supplied buffers", () => {
  const triPositions = [0, 0, 0, 1, 0, 0, 0, 1, 0];

  it("imports a non-indexed triangle and computes flat normals", () => {
    const { text, buffer } = inlineDoc({ positions: triPositions });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.geometry.vertexCount).toBe(3);
    expect(imported.geometry.triangleCount).toBe(1);
    expect(imported.geometry.indices).toEqual(new Uint32Array([0, 1, 2]));
    // CCW triangle in XY plane -> +Z face normal.
    expect(imported.geometry.normals[2]).toBeCloseTo(1);
  });

  it("defaults material factors per spec when no material is referenced", () => {
    const { text, buffer } = inlineDoc({ positions: triPositions });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.material.baseColorFactor).toEqual([1, 1, 1, 1]);
    expect(imported.material.metallicFactor).toBe(1);
    expect(imported.material.roughnessFactor).toBe(1);
  });

  it("reads uint32 indices", () => {
    const { text, buffer } = inlineDoc({
      positions: [...triPositions, 1, 1, 0],
      indices: [0, 1, 2, 0, 2, 3],
      indexType: 5125,
    });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.geometry.triangleCount).toBe(2);
    expect(imported.geometry.indices).toEqual(
      new Uint32Array([0, 1, 2, 0, 2, 3]),
    );
  });
});

describe("decodeBaseColor / srgbChannelToLinear", () => {
  it("decodes sRGB to linear (0 -> 0, 1 -> 1, 0.5 above the linear value)", () => {
    expect(srgbChannelToLinear(0)).toBe(0);
    expect(srgbChannelToLinear(1)).toBeCloseTo(1);
    expect(srgbChannelToLinear(0.5)).toBeCloseTo(0.214, 3);
  });

  it("converts the fixture red factor to linear RGB", () => {
    const linear = decodeBaseColor([0.8, 0.2, 0.2, 1]);
    expect(linear[0]).toBeCloseTo(0.6, 1);
    expect(linear[1]).toBeCloseTo(0.033, 3);
    expect(linear[2]).toBeCloseTo(0.033, 3);
  });
});

/* ------------------------------------------------------------------ */
/* #259 synthetic scene builder                                        */
/* ------------------------------------------------------------------ */

/** One binary section: bytes + accessor definition (index = order). */
interface SecDef {
  bytes: Uint8Array;
  accessor: Record<string, unknown>;
  byteStride?: number;
}

function floatBytes(values: number[]): Uint8Array {
  return new Uint8Array(Float32Array.from(values).buffer as ArrayBuffer);
}
function u16Bytes(values: number[]): Uint8Array {
  return new Uint8Array(Uint16Array.from(values).buffer as ArrayBuffer);
}
function u32Bytes(values: number[]): Uint8Array {
  return new Uint8Array(Uint32Array.from(values).buffer as ArrayBuffer);
}
function u8Bytes(values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

function posSec(values: number[]): SecDef {
  return {
    bytes: floatBytes(values),
    accessor: { componentType: 5126, count: values.length / 3, type: "VEC3" },
  };
}
function normSec(values: number[]): SecDef {
  return {
    bytes: floatBytes(values),
    accessor: { componentType: 5126, count: values.length / 3, type: "VEC3" },
  };
}
function normU8Sec(values: number[]): SecDef {
  return {
    bytes: u8Bytes(values),
    accessor: {
      componentType: 5121,
      count: values.length / 3,
      type: "VEC3",
      normalized: true,
    },
  };
}
function uvSec(values: number[]): SecDef {
  return {
    bytes: floatBytes(values),
    accessor: { componentType: 5126, count: values.length / 2, type: "VEC2" },
  };
}
function tangentSec(values: number[]): SecDef {
  return {
    bytes: floatBytes(values),
    accessor: { componentType: 5126, count: values.length / 4, type: "VEC4" },
  };
}
function idxSec(values: number[], type: 5121 | 5123 | 5125): SecDef {
  return {
    bytes:
      type === 5121
        ? u8Bytes(values)
        : type === 5123
          ? u16Bytes(values)
          : u32Bytes(values),
    accessor: { componentType: type, count: values.length, type: "SCALAR" },
  };
}

/** Assemble sections into one external buffer + glTF JSON. */
function assemble(
  sections: SecDef[],
  extra: Record<string, unknown>,
): { text: string; buffer: ArrayBuffer } {
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const blob = new Uint8Array(
    sections.reduce((s, sec) => s + sec.bytes.byteLength, 0),
  );
  let cursor = 0;
  sections.forEach((sec, i) => {
    blob.set(sec.bytes, cursor);
    bufferViews.push({
      buffer: 0,
      byteOffset: cursor,
      byteLength: sec.bytes.byteLength,
      ...(sec.byteStride !== undefined ? { byteStride: sec.byteStride } : {}),
    });
    accessors.push({ bufferView: i, ...sec.accessor });
    cursor += sec.bytes.byteLength;
  });
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: blob.byteLength }],
    bufferViews,
    accessors,
    ...extra,
  };
  return { text: JSON.stringify(doc), buffer: blob.buffer };
}

/** Single triangle, identity-ish, at positions given; normals +Z. */
const TRI_POS = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const TRI_NORM = [0, 0, 1, 0, 0, 1, 0, 0, 1];

describe("importGltfScene #259", () => {
  it("loads all meshes and all primitives, not first-primitive-only", () => {
    const sections: SecDef[] = [
      posSec(TRI_POS),
      normSec(TRI_NORM),
      posSec([5, 0, 0, 6, 0, 0, 5, 1, 0]),
      normSec(TRI_NORM),
      posSec([9, 0, 0, 10, 0, 0, 9, 1, 0]),
      normSec(TRI_NORM),
    ];
    const { text, buffer } = assemble(sections, {
      scenes: [{ nodes: [0] }],
      nodes: [
        { children: [1, 2] },
        { mesh: 0, translation: [10, 0, 0] },
        { mesh: 1 },
      ],
      meshes: [
        {
          name: "multi",
          primitives: [
            { attributes: { POSITION: 0, NORMAL: 1 } },
            { attributes: { POSITION: 2, NORMAL: 3 } },
          ],
        },
        {
          name: "second",
          primitives: [{ attributes: { POSITION: 4, NORMAL: 5 } }],
        },
      ],
    });
    const scene = importGltfScene(text, { 0: buffer });
    expect(scene.meshes).toHaveLength(3);
    expect(scene.meshes[0]!.meshIndex).toBe(0);
    expect(scene.meshes[0]!.primitiveIndex).toBe(0);
    expect(scene.meshes[1]!.meshIndex).toBe(0);
    expect(scene.meshes[1]!.primitiveIndex).toBe(1);
    expect(scene.meshes[2]!.meshIndex).toBe(1);
    expect(scene.counts.primitives).toBe(3);
    // Second primitive's position data (x=5) actually loaded.
    expect(scene.meshes[1]!.geometry.positions[0]).toBe(5);
    // Parent translation applied to child mesh node.
    expect(scene.meshes[0]!.worldMatrix[12]).toBe(10);
    expect(scene.meshes[0]!.worldBounds.min[0]).toBe(10);
    expect(scene.meshes[0]!.worldBounds.max[0]).toBe(11);
  });

  it("computes parent/child world matrices with non-uniform and negative scale", () => {
    const { text, buffer } = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [
        { children: [1], translation: [5, 0, 0], scale: [-2, 3, 1] },
        { mesh: 0, translation: [1, 0, 0] },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    const scene = importGltfScene(text, { 0: buffer });
    const prim = scene.meshes[0]!;
    // Child offset 1 scaled by -2 -> world translation 5 - 2 = 3.
    expect(prim.worldMatrix[12]).toBe(3);
    expect(prim.worldMatrix[0]).toBe(-2);
    expect(prim.worldMatrix[5]).toBe(3);
    // World matrix: parent T(5) * S(-2,3,1) * child T(1,0,0), so
    // combined translation is 5 - 2 = 3 and linear x scale is -2.
    // Local (0,0,0) -> world (3,0,0); local (1,0,0) -> world (1,0,0).
    expect(prim.worldBounds.min[0]).toBe(1);
    expect(prim.worldBounds.max[0]).toBe(3);
    expect(prim.worldBounds.min[1]).toBe(0);
    expect(prim.worldBounds.max[1]).toBe(3);
  });

  it("honours quaternion rotation in world matrices", () => {
    const half = Math.SQRT1_2; // 90 deg about Z
    const { text, buffer } = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [
        { children: [1], rotation: [0, 0, half, half] },
        { mesh: 0, translation: [1, 0, 0] },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    const prim = importGltfScene(text, { 0: buffer }).meshes[0]!;
    expect(prim.worldMatrix[12]).toBeCloseTo(0, 5);
    expect(prim.worldMatrix[13]).toBeCloseTo(1, 5);
  });

  it("prefers node.matrix over TRS and warns when both are present", () => {
    const matrix: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 8, 9, 1];
    const { text, buffer } = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, matrix, translation: [99, 99, 99] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    const scene = importGltfScene(text, { 0: buffer });
    expect(scene.meshes[0]!.worldMatrix[12]).toBe(7);
    expect(scene.meshes[0]!.worldMatrix[13]).toBe(8);
    expect(scene.warnings.some((w) => w.includes("matrix wins"))).toBe(true);
  });

  it("parses material texture refs, alphaCutoff, emissive, and samplers", () => {
    const { text, buffer } = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }],
        },
      ],
      materials: [
        {
          name: "leaf",
          alphaMode: "MASK",
          alphaCutoff: 0.6,
          doubleSided: true,
          emissiveFactor: [0.1, 0.2, 0.3],
          pbrMetallicRoughness: {
            baseColorTexture: { index: 0, texCoord: 1 },
          },
          normalTexture: { index: 1, scale: 0.5 },
          emissiveTexture: { index: 2 },
          occlusionTexture: { index: 3 },
        },
      ],
      textures: [
        { sampler: 0, source: 0 },
        { sampler: 0, source: 1 },
        { source: 2 },
        { source: 3 },
      ],
      samplers: [
        { wrapS: 33071, wrapT: 33069, magFilter: 9728, minFilter: 9728 },
      ],
      images: [
        { uri: "a.png" },
        { uri: "b.png" },
        { uri: "c.png" },
        { uri: "d.png" },
      ],
    });
    const scene = importGltfScene(text, { 0: buffer });
    const mat = scene.meshes[0]!.material;
    expect(mat.alphaMode).toBe("MASK");
    expect(mat.alphaCutoff).toBe(0.6);
    expect(mat.doubleSided).toBe(true);
    expect(mat.emissiveFactor).toEqual([0.1, 0.2, 0.3]);
    expect(mat.normalScale).toBe(0.5);
    expect(mat.textures.baseColor).toEqual({
      index: 0,
      texCoord: 1,
      sampler: 0,
      image: 0,
    });
    expect(mat.textures.normal).toEqual({
      index: 1,
      texCoord: 0,
      sampler: 0,
      image: 1,
    });
    expect(mat.textures.emissive).toEqual({ index: 2, texCoord: 0, image: 2 });
    expect(mat.textures.occlusion).toEqual({ index: 3, texCoord: 0, image: 3 });
    expect(scene.samplers[0]).toEqual({
      wrapS: 33071,
      wrapT: 33069,
      magFilter: 9728,
      minFilter: 9728,
    });
    expect(scene.counts).toMatchObject({
      materials: 1,
      textures: 4,
      samplers: 1,
      images: 4,
    });
  });

  it("reads TANGENT accessor exactly, generates derivative tangents when absent", () => {
    const tangentValues = [1, 0, 0, 1, 0, 1, 0, -1, 0, 0, 1, 1];
    const withTangent = assemble(
      [posSec(TRI_POS), normSec(TRI_NORM), tangentSec(tangentValues)],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [
          {
            primitives: [
              { attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2 } },
            ],
          },
        ],
      },
    );
    const primA = importGltfScene(withTangent.text, { 0: withTangent.buffer })
      .meshes[0]!;
    expect(primA.tangentSource).toBe("accessor");
    expect(Array.from(primA.tangents)).toEqual(tangentValues);

    const noTangent = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    const primB = importGltfScene(noTangent.text, { 0: noTangent.buffer })
      .meshes[0]!;
    expect(primB.tangentSource).toBe("generated");
    for (let v = 0; v < 3; v++) {
      const len = Math.hypot(
        primB.tangents[v * 4]!,
        primB.tangents[v * 4 + 1]!,
        primB.tangents[v * 4 + 2]!,
      );
      expect(len).toBeCloseTo(1, 5);
      expect(Math.abs(primB.tangents[v * 4 + 3]!)).toBe(1);
    }
  });

  it("generates derivative tangents aligned to UVs (X-dominant for axis-aligned UVs)", () => {
    const { text, buffer } = assemble(
      [posSec(TRI_POS), normSec(TRI_NORM), uvSec([0, 0, 1, 0, 0, 1])],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [
          {
            primitives: [
              { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 } },
            ],
          },
        ],
      },
    );
    const prim = importGltfScene(text, { 0: buffer }).meshes[0]!;
    expect(prim.tangentSource).toBe("generated");
    expect(prim.tangents[0]).toBeCloseTo(1, 5);
    expect(prim.tangents[1]).toBeCloseTo(0, 5);
  });

  it("computes exact local bounds", () => {
    const positions = [-1, 0, 0, 2, 0, 0, 0, 1, 0];
    const { text, buffer } = assemble([posSec(positions), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    const prim = importGltfScene(text, { 0: buffer }).meshes[0]!;
    expect(prim.bounds.min).toEqual([-1, 0, 0]);
    expect(prim.bounds.max).toEqual([2, 1, 0]);
  });

  it("honours scene selection", () => {
    const { text, buffer } = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scene: 1,
      scenes: [{ nodes: [0] }, { nodes: [1] }],
      nodes: [{ mesh: 0 }, { mesh: 0, translation: [3, 0, 0] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    const scene = importGltfScene(text, { 0: buffer });
    expect(scene.sceneIndex).toBe(1);
    expect(scene.meshes).toHaveLength(1);
    expect(scene.meshes[0]!.worldMatrix[12]).toBe(3);
  });

  it("reports skin, morphs, extra TEXCOORD sets, extensions, and sparse loudly", () => {
    const sparseDoc = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, skin: 0 }],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_1: 2 },
              targets: { POSITION: 0 },
            },
          ],
        },
      ],
      extensionsUsed: ["KHR_materials_x"],
    });
    // Add TEXCOORD_1 accessor (section 2) so the reference resolves.
    const sparseFull = assemble(
      [posSec(TRI_POS), normSec(TRI_NORM), uvSec([0, 0, 1, 0, 0, 1])],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0, skin: 0 }],
        meshes: [
          {
            primitives: [
              {
                attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_1: 2 },
                targets: { POSITION: 0 },
              },
            ],
          },
        ],
        extensionsUsed: ["KHR_materials_x"],
      },
    );
    void sparseDoc;
    const scene = importGltfScene(sparseFull.text, { 0: sparseFull.buffer });
    expect(scene.meshes[0]!.extraTexcoordSets).toBe(1);
    expect(scene.warnings.some((w) => w.includes("skin"))).toBe(true);
    expect(scene.warnings.some((w) => w.includes("morph"))).toBe(true);
    expect(scene.warnings.some((w) => w.includes("KHR_materials_x"))).toBe(
      true,
    );
    expect(scene.warnings.some((w) => w.includes("TEXCOORD_1"))).toBe(true);

    const sparseAccessor = assemble(
      [
        {
          bytes: floatBytes(TRI_POS),
          accessor: {
            componentType: 5126,
            count: 3,
            type: "VEC3",
            sparse: { count: 1 },
          },
        },
        normSec(TRI_NORM),
      ],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
      },
    );
    expect(() =>
      importGltfScene(sparseAccessor.text, { 0: sparseAccessor.buffer }),
    ).toThrow(/sparse/);
  });

  it("reads uint8 indices and normalized unsigned-byte normals", () => {
    const { text, buffer } = assemble(
      [
        posSec(TRI_POS),
        normU8Sec([0, 0, 255, 0, 0, 255, 0, 0, 255]),
        idxSec([0, 1, 2], 5121),
      ],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [
          {
            primitives: [
              { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 },
            ],
          },
        ],
      },
    );
    const prim = importGltfScene(text, { 0: buffer }).meshes[0]!;
    expect(prim.geometry.indices).toEqual(new Uint32Array([0, 1, 2]));
    expect(prim.geometry.normals[2]).toBe(1);
    expect(prim.geometry.normals[0]).toBe(0);
  });

  it("reads interleaved POSITION+NORMAL via byteStride", () => {
    // Interleave 12-byte position + 12-byte normal per vertex.
    const interleaved = new Uint8Array(3 * 24);
    const view = new DataView(interleaved.buffer);
    for (let v = 0; v < 3; v++) {
      for (let c = 0; c < 3; c++) {
        view.setFloat32(v * 24 + c * 4, TRI_POS[v * 3 + c]!, true);
        view.setFloat32(v * 24 + 12 + c * 4, TRI_NORM[v * 3 + c]!, true);
      }
    }
    const { text, buffer } = assemble(
      [
        {
          bytes: interleaved,
          accessor: { componentType: 5126, count: 3, type: "VEC3" },
          byteStride: 24,
        },
        {
          bytes: interleaved,
          accessor: {
            componentType: 5126,
            count: 3,
            type: "VEC3",
            byteOffset: 12,
          },
          byteStride: 24,
        },
      ],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
      },
    );
    const prim = importGltfScene(text, { 0: buffer }).meshes[0]!;
    expect(prim.geometry.positions[3]).toBe(1);
    expect(prim.geometry.normals[2]).toBe(1);
  });

  it("importGltf still returns only the first primitive (backward compat)", () => {
    const sections: SecDef[] = [
      posSec(TRI_POS),
      normSec(TRI_NORM),
      posSec([5, 0, 0, 6, 0, 0, 5, 1, 0]),
      normSec(TRI_NORM),
    ];
    const { text, buffer } = assemble(sections, {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0, NORMAL: 1 } },
            { attributes: { POSITION: 2, NORMAL: 3 } },
          ],
        },
      ],
    });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.geometry.vertexCount).toBe(3);
    expect(imported.geometry.triangleCount).toBe(1);
    expect(imported.geometry.positions[0]).toBe(0); // first primitive, not the x=5 one
  });

  it("defaults omitted sampler wrap to REPEAT (10497)", () => {
    const { text, buffer } = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
      samplers: [{}],
    });
    const scene = importGltfScene(text, { 0: buffer });
    expect(scene.samplers[0]).toEqual({
      wrapS: 10497,
      wrapT: 10497,
      magFilter: 9729,
      minFilter: 9987,
    });
  });

  it("parses occlusionTexture.strength, defaulting to 1", () => {
    const withStrength = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }],
        },
      ],
      materials: [{ occlusionTexture: { index: 0, strength: 0.25 } }],
      textures: [{ source: 0 }],
      images: [{ uri: "occ.png" }],
    });
    expect(
      importGltfScene(withStrength.text, { 0: withStrength.buffer }).meshes[0]!
        .material.occlusionStrength,
    ).toBe(0.25);

    const noMaterial = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    });
    expect(
      importGltfScene(noMaterial.text, { 0: noMaterial.buffer }).meshes[0]!
        .material.occlusionStrength,
    ).toBe(1);
  });

  it("warns loudly on COLOR_0 instead of dropping it silently", () => {
    const { text, buffer } = assemble(
      [
        posSec(TRI_POS),
        normSec(TRI_NORM),
        {
          bytes: floatBytes([1, 0, 0, 0, 1, 0, 0, 0, 1]),
          accessor: { componentType: 5126, count: 3, type: "VEC3" },
        },
      ],
      {
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [
          {
            primitives: [
              {
                attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
              },
            ],
          },
        ],
      },
    );
    const scene = importGltfScene(text, { 0: buffer });
    expect(scene.warnings.some((w) => w.includes("COLOR_0"))).toBe(true);
  });

  it("rejects non-TRIANGLES primitive mode instead of importing as triangles", () => {
    const lines = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, mode: 1 }],
        },
      ],
    });
    expect(() => importGltfScene(lines.text, { 0: lines.buffer })).toThrow(
      /mode 1/,
    );

    const triangles = assemble([posSec(TRI_POS), normSec(TRI_NORM)], {
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, mode: 4 }],
        },
      ],
    });
    expect(
      importGltfScene(triangles.text, { 0: triangles.buffer }).meshes,
    ).toHaveLength(1);
  });
});
