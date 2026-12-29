// #244 S8: export-surface test (was version-regex only). The package
// entry re-exports 20 modules; a dropped re-export line silently
// shrinks the public API. Lock one representative symbol per module
// plus the version format.
import { describe, expect, it } from "vitest";
import * as engine from "./index";

describe("engine export surface (#244 S8)", () => {
  it("exposes a semver version", () => {
    expect(engine.ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("re-exports a representative symbol from every module", () => {
    const expected = [
      "bakeScene", // bake
      "OrbitCamera", // camera
      "createBoxGeometry", // primitives
      "createPlaneGeometry", // primitives
      "createEngineRenderer", // submission
      "packSubmissionUniforms", // submission
      "mat4Multiply", // math
      "mat4Perspective", // math
      "sh2Basis", // probes
      "ssaoKernel", // ssao
      "wgslPbr", // shaders
      "glslPbr", // shaders
      "environmentRadiance", // env
      "faceToDirection", // env
    ] as const;
    for (const name of expected) {
      expect(engine, name).toHaveProperty(name);
    }
  });
});
