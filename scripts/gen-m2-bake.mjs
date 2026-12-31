#!/usr/bin/env node
// M2-5 offline bake generator (#146): produces apps/web/data/m2-bake.json
// — versioned JSON manifest + base64 binary payload — from the IBL
// env gradient, 4 manually placed probes, and the CSM key light.
// JS twin of packages/engine/src/bake.ts (same probe layout, splits,
// lightmap rule); regenerate with: node scripts/gen-m2-bake.mjs
//   node scripts/gen-m2-bake.mjs --check  # fail if out of sync
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

// Same gradient env as the IBL/probes demos' equirectSample.
function envRadiance(dir) {
  const t = Math.min(1, Math.max(-1, dir[1]));
  const top = [1.0, 0.85, 0.55], horizon = [0.30, 0.45, 0.70], floor = [0.08, 0.08, 0.12];
  const c = t > 0 ? top.map((v, i) => v * t + horizon[i] * (1 - t))
                  : horizon.map((v, i) => v * (1 + t) + floor[i] * (-t));
  const sun = [-0.6, 0.35, -0.7], sl = Math.hypot(...sun);
  const spot = Math.max(0, (dir[0] * sun[0] + dir[1] * sun[1] + dir[2] * sun[2]) / sl);
  return c.map((v, i) => Math.min(2.2, v + spot * spot * [1.8, 1.4, 0.8][i]));
}
function sh2Basis(n) {
  const [x, y, z] = n;
  return [0.28209479, 0.48860252 * y, 0.48860252 * z, 0.48860252 * x,
    1.158825 * (x * x - y * y), 2.31765 * x * y, 2.31765 * z * x, 2.31765 * y * z,
    0.15769568 * (3 * z * z - 1)];
}
function fibonacci(count) {
  const out = [], golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2, r = Math.sqrt(Math.max(0, 1 - y * y));
    out.push([r * Math.cos(golden * i), y, r * Math.sin(golden * i)]);
  }
  return out;
}
// JS twin of bakeProbe (probes.ts): least squares vs cosine-hemisphere irradiance.
function bakeProbe(samples = 256, evals = 128) {
  const dirs = fibonacci(samples), ev = fibonacci(evals), dOmega = 4 * Math.PI / samples;
  const target = ev.map(n => {
    const acc = [0, 0, 0];
    for (const w of dirs) {
      const ndw = n[0] * w[0] + n[1] * w[1] + n[2] * w[2];
      if (ndw <= 0) continue;
      const l = envRadiance(w);
      for (let c = 0; c < 3; c++) acc[c] += l[c] * ndw * dOmega;
    }
    return acc;
  });
  const ata = Array.from({ length: 9 }, () => new Array(9).fill(0));
  const atb = Array.from({ length: 9 }, () => new Array(3).fill(0));
  for (let e = 0; e < ev.length; e++) {
    const basis = sh2Basis(ev[e]);
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 9; j++) ata[i][j] += basis[i] * basis[j];
      for (let c = 0; c < 3; c++) atb[i][c] += basis[i] * target[e][c];
    }
  }
  const aug = ata.map((row, i) => [...row, ...atb[i]]);
  for (let col = 0; col < 9; col++) {
    let pivot = col;
    for (let r = col + 1; r < 9; r++) if (Math.abs(aug[r][col]) > Math.abs(aug[pivot][col])) pivot = r;
    [aug[col], aug[pivot]] = [aug[pivot], aug[col]];
    for (let r = col + 1; r < 9; r++) {
      const f = aug[r][col] / aug[col][col];
      for (let k = col; k < 12; k++) aug[r][k] -= f * aug[col][k];
    }
  }
  const x = Array.from({ length: 9 }, () => new Array(3).fill(0));
  for (let c = 0; c < 3; c++) for (let k = 8; k >= 0; k--) {
    let s = aug[k][9 + c];
    for (let j = k + 1; j < 9; j++) s -= aug[k][j] * x[j][c];
    x[k][c] = s / aug[k][k];
  }
  const coeffs = new Float32Array(27);
  for (let i = 0; i < 9; i++) for (let c = 0; c < 3; c++) coeffs[i * 3 + c] = x[i][c];
  return coeffs;
}
function sampleSH2(coeffs, n) {
  const basis = sh2Basis(n), out = [0, 0, 0];
  for (let i = 0; i < 9; i++) for (let c = 0; c < 3; c++) out[c] += coeffs[i * 3 + c] * basis[i];
  return out;
}
function toHalfFloat(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  const bits = new Uint32Array(buffer)[0];
  const sign = (bits >> 16) & 0x8000;
  const exp = ((bits >> 23) & 0xff) - 112;
  const frac = bits & 0x7fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | (frac >> 13);
}
// Twin of cascadeSplits (csm.ts): mean of log and uniform positions.
function cascadeSplits(near, far, count) {
  const splits = [near];
  for (let i = 1; i < count; i++) {
    const t = i / count;
    splits.push((near * (far / near) ** t + (near + (far - near) * t)) / 2);
  }
  splits.push(far);
  return splits;
}
function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const b of bytes) { hash ^= b; hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash >>> 0;
}

const PROBE_POSITIONS = [[0, 0, 0], [2, 0, 0], [-2, 0, 0], [0, 0, 2]];
const LIGHTMAP_SIZE = 4, LIGHTMAP_EXTENT = 4;
const baked = PROBE_POSITIONS.map((position) => ({ position, coefficients: bakeProbe() }));
const lightmapFloats = LIGHTMAP_SIZE * LIGHTMAP_SIZE * 3;
const payload = new Uint8Array(baked.length * 66 + lightmapFloats * 4);
const view = new DataView(payload.buffer);
let offset = 0;
for (const probe of baked) {
  for (let c = 0; c < 3; c++) view.setFloat32(offset + c * 4, probe.position[c], true);
  for (let i = 0; i < 27; i++) view.setUint16(offset + 12 + i * 2, toHalfFloat(probe.coefficients[i]), true);
  offset += 66;
}
for (let ty = 0; ty < LIGHTMAP_SIZE; ty++) for (let tx = 0; tx < LIGHTMAP_SIZE; tx++) {
  const x = -LIGHTMAP_EXTENT + ((tx + 0.5) / LIGHTMAP_SIZE) * LIGHTMAP_EXTENT * 2;
  const z = -LIGHTMAP_EXTENT + ((ty + 0.5) / LIGHTMAP_SIZE) * LIGHTMAP_EXTENT * 2;
  let nearest = baked[0];
  for (const p of baked) if (Math.hypot(p.position[0] - x, p.position[2] - z) < Math.hypot(nearest.position[0] - x, nearest.position[2] - z)) nearest = p;
  const irr = sampleSH2(nearest.coefficients, [0, 1, 0]);
  for (let c = 0; c < 3; c++) view.setFloat32(offset + c * 4, irr[c], true);
  offset += 12;
}
const manifest = {
  version: 1,
  probeCount: baked.length,
  probeCap: 2048,
  cascadeCount: 6,
  splits: cascadeSplits(0.1, 30, 6),
  bias: 0.003,
  resolution: 512,
  lightmap: { width: LIGHTMAP_SIZE, height: LIGHTMAP_SIZE, offset: baked.length * 66, floats: lightmapFloats },
  payloadBytes: payload.length,
  checksum: fnv1a(payload),
};
const out = resolve(root, 'apps/web/data/m2-bake.json');
const generated = JSON.stringify({ manifest, payloadBase64: Buffer.from(payload).toString('base64') }, null, 2) + '\n';
if (process.argv.includes('--check')) {
  const current = existsSync(out) ? readFileSync(out, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current !== generated) {
    console.error('gen-m2-bake: apps/web/data/m2-bake.json is out of sync — run node scripts/gen-m2-bake.mjs');
    process.exit(1);
  }
  console.log('gen-m2-bake: apps/web/data/m2-bake.json in sync');
} else {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, generated);
  console.log(`wrote ${out}: ${baked.length} probes, ${payload.length} payload bytes, checksum ${manifest.checksum}`);
}
