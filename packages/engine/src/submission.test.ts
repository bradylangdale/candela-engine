import { describe, expect, it } from "vitest";
import {
  createEngineRenderer,
  packSubmissionUniforms,
  SUBMISSION_UNIFORM_FLOATS,
} from "./submission";

const scene = {
  meshes: [
    { geometry: { data: new Float32Array(9), indices: new Uint16Array(3) } },
  ],
  viewProj: new Float32Array(16),
  cameraPosition: [0, 0, 5] as const,
  shading: "sh2" as const,
  shCoefficients: Float32Array.from({ length: 27 }, (_, i) => i),
};

describe("submission layer (#204)", () => {
  it("packs uniforms into the shared lane layout", () => {
    const u = packSubmissionUniforms(scene, scene.meshes[0]!);
    expect(u.length).toBe(SUBMISSION_UNIFORM_FLOATS);
    expect(u[35]).toBe(2); // sh2 mode
    expect(u[52]).toBe(0); // sh[0].x
    expect(u[56]).toBe(3); // sh[1].x, vec4 stride
    expect(u[44]).toBe(1); // default colour
  });

  it("forced WebGL2 lane throws honestly without a context", async () => {
    const canvas = { getContext: () => null, width: 4, height: 4 };
    await expect(
      createEngineRenderer(canvas, { api: "webgl2" }),
    ).rejects.toThrow("no webgl2");
  });

  it("forced WebGPU lane throws honestly without navigator.gpu", async () => {
    const canvas = { getContext: () => null, width: 4, height: 4 };
    await expect(
      createEngineRenderer(canvas, { api: "webgpu" }),
    ).rejects.toThrow(/navigator\.gpu|no adapter/);
  });
});
