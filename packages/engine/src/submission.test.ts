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

  it("packs gi shading as mode 6 with probe-grid uniforms at 92-103", () => {
    const giScene = {
      ...scene,
      shading: "gi" as const,
      gi: {
        origin: [-1.75, 0.25, -1.75] as const,
        spacing: [0.5, 0.5, 0.5] as const,
        dims: [8, 6, 8] as const,
        coefficients: new Float32Array(8 * 6 * 8 * 27),
        intensity: 1.5,
      },
    };
    const u = packSubmissionUniforms(giScene, giScene.meshes[0]!);
    expect(u[35]).toBe(6); // gi mode
    expect([...u.subarray(92, 95)]).toEqual([-1.75, 0.25, -1.75]);
    expect(u[95]).toBe(1.5); // gi intensity
    expect([...u.subarray(96, 99)]).toEqual([0.5, 0.5, 0.5]);
    expect([...u.subarray(100, 103)]).toEqual([8, 6, 8]);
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
