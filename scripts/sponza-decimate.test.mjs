// #428 UV-error gate for the Sponza decimation pipeline (#440).
// The derivative pipeline must not smear UVs across seams: on a seam
// fixture (UV island jump u 0..1 -> 10..11 at interior column x=4,
// same fixture as the cluster-cut gate in meshlets.test.ts), the real
// scripts/sponza-decimate.mjs pass at the pipeline's TEXCOORD weight
// (2.0) keeps every output triangle's UV diameter within 1.05x the
// source worst diameter while still decimating. Negative control:
// the same pass with UV weight 0 (position-only in effect) inflates
// the diameter past the gate — measured 11.00 vs source 9.25 — so
// the gate can fail on the defect it guards.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function seamFixture() {
  const nx = 8;
  const ny = 4;
  const pos = [];
  const uv = [];
  for (let y = 0; y <= ny; y++)
    for (let x = 0; x <= nx; x++) {
      pos.push(x, y, 0);
      uv.push(x < 4 ? x / 4 : 10 + (x - 4) / 4, y / ny);
    }
  const indices = [];
  const id = (x, y) => y * (nx + 1) + x;
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      indices.push(id(x, y), id(x + 1, y), id(x + 1, y + 1));
      indices.push(id(x, y), id(x + 1, y + 1), id(x, y + 1));
    }
  return { pos, uv, indices };
}

function maxUvDiameter(indices, uv) {
  let max = 0;
  for (let t = 0; t < indices.length; t += 3)
    for (let a = 0; a < 3; a++)
      for (let b = a + 1; b < 3; b++) {
        const i = indices[t + a];
        const j = indices[t + b];
        max = Math.max(
          max,
          Math.hypot(uv[i * 2] - uv[j * 2], uv[i * 2 + 1] - uv[j * 2 + 1]),
        );
      }
  return max;
}

function decimate(uvWeight) {
  const { pos, uv, indices } = seamFixture();
  const p = new Float32Array(pos);
  const a = new Float32Array(uv);
  const ix = new Uint32Array(indices);
  const td = mkdtempSync(join(tmpdir(), "sponza-decimate-"));
  writeFileSync(
    join(td, "blob.bin"),
    Buffer.concat([Buffer.from(p.buffer), Buffer.from(a.buffer), Buffer.from(ix.buffer)]),
  );
  // Pipeline parameters (sponza-pipeline.py): TEXCOORD weight 2.0,
  // targetError min(0.01, 0.02/extent); scale 0.3 forces real collapse.
  writeFileSync(
    join(td, "meta.json"),
    JSON.stringify([
      {
        verts: pos.length / 3,
        tris: indices.length / 3,
        scale: 0.3,
        posOff: 0,
        attrOff: p.byteLength,
        idxOff: p.byteLength + a.byteLength,
        attrStride: 2,
        weights: [uvWeight, uvWeight],
        targetError: Math.min(0.01, 0.02 / 8),
      },
    ]),
  );
  execFileSync("node", [
    join(here, "sponza-decimate.mjs"),
    join(td, "meta.json"),
    join(td, "blob.bin"),
    join(td, "out.bin"),
    join(td, "out.json"),
  ]);
  const raw = readFileSync(join(td, "out.bin"));
  const out = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  return { indices, uv, out: [...out] };
}

test("attribute-aware decimation passes the UV-diameter gate", () => {
  const { indices, uv, out } = decimate(2.0);
  assert.ok(out.length < indices.length, "must still decimate");
  const sourceMax = maxUvDiameter(indices, uv);
  const simplifiedMax = maxUvDiameter(out, uv);
  assert.ok(
    simplifiedMax <= sourceMax * 1.05,
    `UV diameter ${simplifiedMax} > 1.05 x source ${sourceMax}`,
  );
});

test("negative control: zero UV weight fails the gate", () => {
  const { indices, uv, out } = decimate(0);
  assert.ok(out.length < indices.length, "control must decimate too");
  const sourceMax = maxUvDiameter(indices, uv);
  const simplifiedMax = maxUvDiameter(out, uv);
  assert.ok(
    simplifiedMax > sourceMax * 1.05,
    `control UV diameter ${simplifiedMax} should exceed 1.05 x source ${sourceMax}`,
  );
});
