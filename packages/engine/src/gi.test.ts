import { describe, expect, it } from "vitest";
import type { GIBox } from "./gi";
import { bakeGIProbeGrid, packGIProbeTexture, sampleGIProbeGrid } from "./gi";

// Cornell box: room x[-2,2] y[0,3] z[-2,2], open front (+z),
// red left wall, green right wall, white elsewhere, two blocks.
const T = 0.1;
const white: [number, number, number] = [0.85, 0.85, 0.85];
const CORNELL_BOXES: GIBox[] = [
  { min: [-2 - T, -T, -2], max: [2 + T, 0, 2], albedo: white }, // floor
  { min: [-2 - T, 3, -2], max: [2 + T, 3 + T, 2], albedo: white }, // ceiling
  { min: [-2 - T, 0, -2 - T], max: [2 + T, 3, -2], albedo: white }, // back
  { min: [-2 - T, 0, -2], max: [-2, 3, 2], albedo: [0.75, 0.06, 0.06] }, // red
  { min: [2, 0, -2], max: [2 + T, 3, 2], albedo: [0.06, 0.65, 0.08] }, // green
  { min: [-1.25, 0, -1.1], max: [-0.45, 1.7, -0.3], albedo: white }, // tall
  { min: [0.45, 0, -0.55], max: [1.25, 0.8, 0.25], albedo: white }, // short
  {
    min: [-0.55, 2.94, -0.55],
    max: [0.55, 3, 0.55],
    albedo: white,
    emissive: [1.6, 1.6, 1.6],
  },
];
const LIGHT = {
  position: [0, 2.85, 0] as [number, number, number],
  color: [1, 1, 1] as [number, number, number],
  intensity: 2.4,
};

function bakeCornell(bounces = 3) {
  return bakeGIProbeGrid({
    boxes: CORNELL_BOXES,
    light: LIGHT,
    origin: [-1.75, 0.25, -1.75],
    spacing: [0.5, 0.5, 0.5],
    dims: [8, 6, 8],
    bounces,
    samples: 256,
  });
}

describe("scene-capture GI probe grid (#234)", () => {
  it("Cornell floor bleeds red near the red wall, green near the green wall", () => {
    const grid = bakeCornell();
    const nearRed = sampleGIProbeGrid(grid, [-1.7, 0.02, 0.6], [0, 1, 0]);
    const nearGreen = sampleGIProbeGrid(grid, [1.7, 0.02, 0.6], [0, 1, 0]);
    const centre = sampleGIProbeGrid(grid, [0, 0.02, 0.6], [0, 1, 0]);
    // Red bleed: R clearly above G/B near the red wall.
    expect(nearRed[0]).toBeGreaterThan(nearRed[1] * 1.25);
    expect(nearRed[0]).toBeGreaterThan(nearRed[2] * 1.25);
    // Green bleed mirrored.
    expect(nearGreen[1]).toBeGreaterThan(nearGreen[0] * 1.25);
    expect(nearGreen[1]).toBeGreaterThan(nearGreen[2] * 1.25);
    // Centre is far more neutral than either edge.
    const tint = (v: [number, number, number]) =>
      Math.max(...v) / Math.max(Math.min(...v), 1e-6);
    expect(tint(centre)).toBeLessThan(tint(nearRed));
    expect(tint(centre)).toBeLessThan(tint(nearGreen));
  });

  it("block side faces pick up the wall colour they face", () => {
    const grid = bakeCornell();
    // Tall block's left face (-x normal) faces the red wall.
    const leftFace = sampleGIProbeGrid(grid, [-1.26, 0.9, -0.7], [-1, 0, 0]);
    expect(leftFace[0]).toBeGreaterThan(leftFace[1] * 1.3);
    // Short cube's right face (+x) faces the green wall.
    const rightFace = sampleGIProbeGrid(grid, [1.26, 0.4, -0.15], [1, 0, 0]);
    expect(rightFace[1]).toBeGreaterThan(rightFace[0] * 1.3);
  });

  it("more bounces = more indirect energy (bleeding compounds)", () => {
    const one = bakeCornell(1);
    const three = bakeCornell(3);
    const p: [number, number, number] = [-1.7, 0.02, 0.6];
    const a = sampleGIProbeGrid(one, p, [0, 1, 0]);
    const b = sampleGIProbeGrid(three, p, [0, 1, 0]);
    expect(b[0]).toBeGreaterThan(a[0]);
    expect(b[0] + b[1] + b[2]).toBeGreaterThan(a[0] + a[1] + a[2]);
  });

  it("white room stays neutral (no invented tint)", () => {
    const boxes = CORNELL_BOXES.map((b) => ({ ...b, albedo: white }));
    const grid = bakeGIProbeGrid({
      boxes,
      light: LIGHT,
      origin: [-1.75, 0.25, -1.75],
      spacing: [0.5, 0.5, 0.5],
      dims: [8, 6, 8],
      bounces: 2,
      samples: 192,
    });
    const floor = sampleGIProbeGrid(grid, [-1.7, 0.02, 0.6], [0, 1, 0]);
    expect(Math.abs(floor[0] - floor[1])).toBeLessThan(0.02);
    expect(Math.abs(floor[1] - floor[2])).toBeLessThan(0.02);
    expect(floor[0]).toBeGreaterThan(0.05); // indirect light exists
  });

  it("packGIProbeTexture lays out 9 x probeCount RGBA", () => {
    const grid = bakeCornell(1);
    const data = packGIProbeTexture(grid);
    expect(data.length).toBe(9 * 8 * 6 * 8 * 4);
    expect(data[3]).toBe(1);
  });

  it("rejects degenerate grids loudly", () => {
    expect(() =>
      bakeGIProbeGrid({
        boxes: CORNELL_BOXES,
        light: LIGHT,
        origin: [0, 0, 0],
        spacing: [1, 1, 1],
        dims: [1, 2, 2],
      }),
    ).toThrow(/dims/);
    expect(() =>
      bakeGIProbeGrid({
        boxes: [],
        light: LIGHT,
        origin: [0, 0, 0],
        spacing: [1, 1, 1],
        dims: [2, 2, 2],
      }),
    ).toThrow(/no capture boxes/);
  });
});
