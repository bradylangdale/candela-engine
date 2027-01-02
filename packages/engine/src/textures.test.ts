import { describe, expect, it } from "vitest";
import {
  downsample2x,
  fallbackTexture,
  generateMipChain,
  mapGltfSampler,
  resolveTexture,
  TextureCache,
} from "./textures";

describe("mapGltfSampler", () => {
  it("maps glTF enums to lane sampler terms", () => {
    expect(
      mapGltfSampler({
        wrapS: 10071,
        wrapT: 10068,
        magFilter: 9728,
        minFilter: 9986,
      }),
    ).toEqual({
      wrap: "mirror",
      magFilter: "nearest",
      minFilter: "nearest-mipmap-nearest",
    });
    expect(mapGltfSampler({})).toEqual({
      wrap: "repeat",
      magFilter: "linear",
      minFilter: "linear-mipmap-linear",
    });
    expect(mapGltfSampler({ minFilter: 9985 })).toMatchObject({
      minFilter: "linear",
    });
  });
});

describe("generateMipChain", () => {
  it("checker 4x4 averages toward grey at the 1x1 level", () => {
    const data = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++) {
        const v = (x + y) % 2 === 0 ? 255 : 0;
        const i = (y * 4 + x) * 4;
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
        data[i + 3] = 255;
      }
    const chain = generateMipChain({ data, width: 4, height: 4 });
    expect(chain.map((l) => [l.width, l.height])).toEqual([
      [4, 4],
      [2, 2],
      [1, 1],
    ]);
    const px = chain[2]?.data[0] ?? 0;
    expect(px).toBe(128); // exact half of black/white checker
  });

  it("sRGB checker averages in linear space: 1x1 is ~188, not 128 (#435)", () => {
    // Encoded-space averaging gives 128, which hardware sRGB decode
    // turns into 0.216 linear — far darker than the true 0.5 mean.
    // Linear average 0.5 re-encodes to 188.
    const data = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++) {
        const v = (x + y) % 2 === 0 ? 255 : 0;
        const i = (y * 4 + x) * 4;
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
        data[i + 3] = x % 2 === 0 ? 255 : 0;
      }
    const chain = generateMipChain({ data, width: 4, height: 4, srgb: true });
    expect(chain[2]?.data[0]).toBe(188);
    expect(chain[2]?.data[3]).toBe(128); // alpha stays linear
    // A constant sRGB colour is a fixed point of every level.
    const flat = generateMipChain({
      data: new Uint8Array(2 * 2 * 4).fill(90),
      width: 2,
      height: 2,
      srgb: true,
    });
    expect(flat[1]?.data[0]).toBe(90);
  });

  it("1x1 source yields a single level", () => {
    const chain = generateMipChain(fallbackTexture());
    expect(chain).toHaveLength(1);
  });
});

describe("downsample2x", () => {
  it("clamps edges on odd dimensions", () => {
    const data = new Uint8Array(3 * 3 * 4).fill(200);
    const out = downsample2x(data, 3, 3);
    expect([out.width, out.height]).toEqual([1, 1]);
    expect(out.data[0]).toBe(200);
  });
});

describe("resolveTexture", () => {
  it("missing map falls back to 1x1 white, corrupt map warns", () => {
    expect(resolveTexture(undefined, "baseColor").texture.width).toBe(1);
    const bad = resolveTexture(
      { data: new Uint8Array(3), width: 2, height: 2 },
      "normal",
    );
    expect(bad.texture.width).toBe(1);
    expect(bad.warning).toMatch(/corrupt texture/);
    const ok = resolveTexture(
      { data: new Uint8Array(4), width: 1, height: 1 },
      "emissive",
    );
    expect(ok.warning).toBeUndefined();
  });
});

describe("TextureCache", () => {
  it("dedupe: same pixel buffer registered twice uploads once", () => {
    const cache = new TextureCache();
    const data = new Uint8Array([255, 0, 0, 255]);
    const a = cache.register({ data, width: 1, height: 1 });
    const b = cache.register({ data, width: 1, height: 1, srgb: true });
    expect(b).toBe(a);
    expect(cache.uploads).toBe(1);
    expect(cache.has(data)).toBe(true);
    cache.register({
      data: new Uint8Array([0, 255, 0, 255]),
      width: 1,
      height: 1,
    });
    expect(cache.uploads).toBe(2);
  });
});
